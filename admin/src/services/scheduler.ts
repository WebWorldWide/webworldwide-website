// @ts-check
/**
 * scheduler.js — Phase 5e scheduled-publish promoter.
 *
 * Cron entry-point (invoked by scripts/promote-scheduled.sh every 5
 * minutes on the Pi). Walks `site/content/posts/*.md`, finds rows
 * where `draft: true` AND `publish_at <= now()`, flips `draft: false`,
 * writes the file and publishes it through GitHub Pages. Failed pushes are
 * retried on the next tick, even after the post has left draft state.
 *
 * Designed to be safe to run repeatedly:
 *   - idempotent: a published post is only revisited if its push is pending
 *   - per-file: a parse error on one file logs + continues; the rest
 *     still get promoted
 *   - dry-run mode: `--dry-run` lists what would change without
 *     touching disk
 *
 * Exit codes:
 *   0  success (promoted ≥0 posts cleanly)
 *   1  fatal error (couldn't read content dir, e.g. site missing)
 *   2  one or more posts could not be published
 */

import { readdirSync, readFileSync, existsSync } from 'fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { parsePost, serializePost } from '../utils/frontmatter.js';
import { writeFileAtomic } from '../utils/atomicWrite.js';
import { logActivity } from './activity.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

type SchedulerOptions = {
  siteDir?: string;
  dryRun?: boolean;
  now?: number;
  commit?: (filenames: string[]) => Promise<void>;
  pendingPath?: string;
};

const defaultSiteDir = () => process.env.SITE_DIR || join(__dirname, '..', '..', '..', 'site');
const fingerprint = (content: string) => createHash('sha256').update(content).digest('hex');

/** Promote due posts and retry any scheduled push that did not complete. */
export async function promoteScheduledPosts(opts: SchedulerOptions = {}) {
  const now = opts.now ?? Date.now();
  const siteDir = opts.siteDir || defaultSiteDir();
  const postsDir = join(siteDir, 'content', 'posts');
  if (!existsSync(postsDir)) {
    throw new Error(`posts directory not found: ${postsDir}`);
  }

  /** @type {string[]} */ const promoted = [];
  const retrying: string[] = [];
  /** @type {{ filename: string, error: string }[]} */ const errors = [];
  const { pendingPath } = opts;
  const pending = new Map<string, string>(
    pendingPath && existsSync(pendingPath) ? JSON.parse(readFileSync(pendingPath, 'utf-8')) : [],
  );
  let savedPending = JSON.stringify([...pending]);
  const savePending = () => {
    if (!pendingPath || opts.dryRun) return;
    const state = JSON.stringify([...pending]);
    if (state !== savedPending) {
      writeFileAtomic(pendingPath, state);
      savedPending = state;
    }
  };

  const files = readdirSync(postsDir).filter((f) => f.endsWith('.md'));
  for (const file of pending.keys()) {
    if (!files.includes(file)) pending.delete(file);
  }
  for (const file of files) {
    const filePath = join(postsDir, file);
    try {
      const raw = readFileSync(filePath, 'utf-8');
      const { data, content } = parsePost(raw);
      if (data.draft !== true) {
        if (pending.has(file)) {
          if (pending.get(file) === fingerprint(raw)) {
            retrying.push(file);
          } else {
            pending.delete(file);
            errors.push({
              filename: file,
              error:
                'edited after scheduled promotion; publish from the CMS to send the new version',
            });
          }
        }
        continue;
      }
      // A post put back into draft can be unscheduled, rescheduled, or due again.
      pending.delete(file);
      if (!data.publish_at) continue;
      const ts = new Date(/** @type {string} */ data.publish_at).getTime();
      if (Number.isNaN(ts)) {
        errors.push({ filename: file, error: 'invalid publish_at' });
        continue;
      }
      if (ts > now) continue; // not yet

      data.draft = false;
      // Drop the consumed publish_at. Keeping a PAST publish_at meant that
      // flipping the post back to Draft later (editor or bulk unpublish) left
      // `draft: true` + past `publish_at`, and the next 5-min tick silently
      // re-published it. `date` remains the published-on record.
      delete data.publish_at;
      const serialized = serializePost(data, content || '');
      if (!opts.dryRun && serialized !== raw) {
        // Record the exact version before the draft flag changes. If the
        // process exits or GitHub is unavailable, the next tick can retry it.
        pending.set(file, fingerprint(serialized));
        savePending();
        writeFileAtomic(filePath, serialized);
      }
      promoted.push(file);
    } catch (err) {
      errors.push({ filename: file, error: err.message || String(err) });
    }
  }

  if (promoted.length && !opts.dryRun) {
    logActivity({
      user: 'system',
      action: 'scheduler.promote',
      target: null,
      meta: { count: promoted.length, filenames: promoted },
    });
  }
  const toPublish = [...retrying, ...promoted];
  if (toPublish.length && opts.commit && !opts.dryRun) {
    try {
      await opts.commit(toPublish);
      for (const file of toPublish) pending.delete(file);
    } catch (err) {
      errors.push({ filename: '(git)', error: err.message || String(err) });
    }
  }
  savePending();

  return { promoted, retrying, errors, dryRun: Boolean(opts.dryRun) };
}

/**
 * Default committer: stages the promoted post files, makes a commit
 * with a descriptive message, and pushes to origin. Imported lazily so
 * test runs that don't want a real git operation can pass a no-op
 * `commit` instead.
 *
 * @param {string[]} filenames
 */
export async function defaultCommit(filenames) {
  if (!filenames.length) return;
  // Publish onto the latest origin/main using the same transaction as the CMS.
  const { publishChanges } = await import('../utils/git.js');
  // Ship ONLY the promoted posts (+ media, which they may reference) — never
  // unrelated saved-but-unpublished edits like a half-finished homepage change.
  const postPaths = filenames.map((f) => `site/content/posts/${f}`);
  const result = await publishChanges({
    message: `Publish scheduled post${filenames.length === 1 ? '' : 's'}: ${filenames.join(', ')}`,
    paths: [...postPaths, 'site/public'],
  });

  if (!result.changed || !result.changedPosts.length) return;
  const [bluesky, mastodon] = await Promise.all([import('./bluesky.js'), import('./mastodon.js')]);
  const postToBluesky = bluesky.isConfigured();
  const postToMastodon = mastodon.isConfigured();
  if (!postToBluesky && !postToMastodon) return;

  // Wait for live pages only when a social account will announce them.
  const { waitForDeploy } = await import('./deploy-status.js');
  if (!(await waitForDeploy(result.commitHash))) {
    console.warn('[scheduler] deploy not confirmed live — skipping cross-posts');
    return;
  }

  // Bluesky cross-post — best-effort; mirrors the manual /publish route. Without
  // it a SCHEDULED post goes live but is never syndicated to Bluesky (the manual
  // route does crossPostChangedPosts; the scheduler historically did not, and as
  // a host cron it lacked the BLUESKY_* env anyway). Now that promote-scheduled.sh
  // runs this INSIDE the cms container, isConfigured() can be true here. Wrapped
  // so a syndication hiccup NEVER fails the promotion.
  try {
    if (postToBluesky) {
      const { crossPostChangedPosts } = await import('./bluesky-crosspost.js');
      const report = await crossPostChangedPosts(result.changedPosts);
      if (report.posted.length > 0) {
        // Persist the bluesky_uri values written back into front-matter.
        const { commitAndPush } = await import('../utils/git.js');
        await commitAndPush(
          `Update Bluesky URIs (${report.posted.length} post${report.posted.length === 1 ? '' : 's'})`,
          postPaths,
        );
      }
    }
  } catch (err) {
    console.warn(
      '[scheduler] Bluesky cross-post skipped:',
      err instanceof Error ? err.message : err,
    );
  }

  // Mastodon cross-post — same best-effort contract as Bluesky above.
  try {
    if (postToMastodon) {
      const { crossPostChangedPosts } = await import('./mastodon-crosspost.js');
      const report = await crossPostChangedPosts(result.changedPosts);
      if (report.posted.length > 0) {
        const { commitAndPush } = await import('../utils/git.js');
        await commitAndPush(
          `Update Mastodon URIs (${report.posted.length} post${report.posted.length === 1 ? '' : 's'})`,
          postPaths,
        );
      }
    }
  } catch (err) {
    console.warn(
      '[scheduler] Mastodon cross-post skipped:',
      err instanceof Error ? err.message : err,
    );
  }
}

// CLI shim: `node admin/src/services/scheduler.js [--dry-run] [--no-commit]`
if (import.meta.url === `file://${process.argv[1]}`) {
  const dryRun = process.argv.includes('--dry-run');
  const noCommit = process.argv.includes('--no-commit') || dryRun;
  const pendingPath = join(defaultSiteDir(), '..', '.git', 'wwwide-scheduled-posts.json');
  (async () => {
    try {
      const result = await promoteScheduledPosts({
        dryRun,
        commit: noCommit ? undefined : defaultCommit,
        pendingPath: noCommit && !dryRun ? undefined : pendingPath,
      });
      const tag = dryRun ? '[scheduler:dry-run]' : '[scheduler]';
      console.log(`${tag} promoted=${result.promoted.length} errors=${result.errors.length}`);
      if (result.promoted.length) {
        console.log(`${tag} files: ${result.promoted.join(', ')}`);
      }
      if (result.retrying.length) console.log(`${tag} pending push: ${result.retrying.join(', ')}`);
      for (const e of result.errors) {
        console.warn(`${tag} ERROR ${e.filename}: ${e.error}`);
      }
      process.exitCode = result.errors.length ? 2 : 0;
    } catch (err) {
      console.error('[scheduler] fatal:', err.message || err);
      process.exit(1);
    }
  })();
}
