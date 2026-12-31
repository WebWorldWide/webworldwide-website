import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parsePost, serializePost } from '../utils/frontmatter.js';
import { writeFileAtomic } from '../utils/atomicWrite.js';
import { getPostAtCommit, getPublishedRevision, publishChanges } from '../utils/git.js';
import { getDeployStatus } from './deploy-status.js';
import { getSyndicationUri } from './syndication-log.js';
import * as bluesky from './bluesky.js';
import * as mastodon from './mastodon.js';
import * as blueskyPosts from './bluesky-crosspost.js';
import * as mastodonPosts from './mastodon-crosspost.js';

const platforms = [
  { name: 'bluesky', account: bluesky, publisher: blueskyPosts },
  { name: 'mastodon', account: mastodon, publisher: mastodonPosts },
] as const;

type Platform = (typeof platforms)[number]['name'];

function socialLink(data: ReturnType<typeof parsePost>['data'], platform: Platform) {
  return platform === 'bluesky' ? data.bluesky_uri : data.mastodon_uri;
}

function editorialContent(raw: string) {
  const { data, content } = parsePost(raw);
  delete data.bluesky_uri;
  delete data.mastodon_uri;
  return serializePost(data, content);
}

/** Retry recent, deployed articles and persist any links already sent. */
export async function syndicatePosts({ dryRun = false } = {}) {
  const postsDir = join(process.env.SITE_DIR || '../site', 'content', 'posts');
  const revision = await getPublishedRevision();
  const now = Date.now();
  const configured = platforms.filter(({ account }) => account.isConfigured());
  const candidates: Array<{
    filename: string;
    slug: string;
    raw: string;
    date: number;
    pending: Platform[];
  }> = [];

  for (const { name: filename } of readdirSync(postsDir, { withFileTypes: true }).filter(
    (entry) => entry.isFile() && entry.name.endsWith('.md'),
  )) {
    const local = readFileSync(join(postsDir, filename), 'utf8');
    const { data } = parsePost(local);
    const date = blueskyPosts.parseDate(data.date);
    if (data.draft || !date || date > now || (blueskyPosts.parseDate(data.publish_at) ?? 0) > now)
      continue;
    const slug = String(data.slug || filename.slice(0, -3));
    const possible = platforms.filter(
      ({ name, publisher }) =>
        getSyndicationUri(slug, name) ||
        (!socialLink(data, name) && now - date <= publisher.getMaxAgeMs()),
    );
    if (!possible.length) continue;

    const raw = await getPostAtCommit(filename, revision);
    if (!raw || editorialContent(local) !== editorialContent(raw)) continue;
    const published = parsePost(raw).data;
    const pending = possible.filter(
      ({ name }) =>
        !socialLink(published, name) &&
        (getSyndicationUri(slug, name) ||
          (!socialLink(data, name) &&
            (dryRun || configured.some((platform) => platform.name === name)))),
    );
    if (pending.length)
      candidates.push({ filename, slug, raw, date, pending: pending.map(({ name }) => name) });
  }
  candidates.sort((a, b) => a.date - b.date);
  if (dryRun) {
    console.log(JSON.stringify(candidates.map(({ filename, pending }) => ({ filename, pending }))));
    return 0;
  }
  if (!candidates.length) return 0;

  const deployment = await getDeployStatus(revision);
  if (deployment.status !== 'completed' || deployment.conclusion !== 'success') {
    console.log(`[syndication] waiting for a successful Pages deploy of ${revision.slice(0, 12)}`);
    return 0;
  }

  // The clients use the deployed versions, even if an editor saves a new draft
  // while a social request is in flight. They write links to the scratch copy
  // and record them in SQLite for the follow-up Git push below.
  const snapshot = mkdtempSync(join(tmpdir(), 'wwwide-social-'));
  let failures = 0;
  try {
    const snapshotPosts = join(snapshot, 'content', 'posts');
    mkdirSync(snapshotPosts, { recursive: true });
    for (const { filename, raw } of candidates) writeFileSync(join(snapshotPosts, filename), raw);
    for (const { name, publisher } of configured) {
      const files = candidates
        .filter((post) => post.pending.includes(name) && !getSyndicationUri(post.slug, name))
        .map(({ filename }) => filename);
      if (!files.length) continue;
      try {
        const report = await publisher.crossPostChangedPosts(files, { siteDir: snapshot });
        failures += report.errors.length;
        console.log(
          `[syndication] ${name}: ${report.posted.length} posted, ${report.errors.length} errors`,
        );
      } catch (err) {
        failures++;
        console.error(`[syndication] ${name} failed:`, err instanceof Error ? err.message : err);
      }
    }

    const expectedFiles = new Map<string, string>();
    for (const { filename, slug, raw, pending } of candidates) {
      const filePath = join(postsDir, filename);
      const local = readFileSync(filePath, 'utf8');
      if (editorialContent(local) !== editorialContent(raw)) continue;
      const { data, content } = parsePost(local);
      let hasLink = false;
      for (const name of pending) {
        const uri = getSyndicationUri(slug, name);
        const current = socialLink(data, name);
        if (!uri || (current && current !== uri)) continue;
        if (name === 'bluesky') data.bluesky_uri = uri;
        else data.mastodon_uri = uri;
        hasLink = true;
      }
      if (!hasLink) continue;
      const expected = serializePost(data, content);
      if (local !== expected) writeFileAtomic(filePath, expected);
      expectedFiles.set(`site/content/posts/${filename}`, expected);
    }
    if (expectedFiles.size) {
      await publishChanges({
        message: 'Link syndicated posts',
        paths: [...expectedFiles.keys()],
        expectedFiles,
        baseRevision: revision,
      });
    }
  } finally {
    rmSync(snapshot, { recursive: true, force: true });
  }
  return failures ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await syndicatePosts({ dryRun: process.argv.includes('--dry-run') });
  } catch (err) {
    console.error('[syndication]', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
}
