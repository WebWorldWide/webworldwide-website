// @ts-check
/**
 * bluesky-crosspost.js — Phase 9 publish-time orchestrator.
 *
 * Wraps the lower-level `bluesky.js` service with the business rules
 * specific to the publish hook:
 *
 *   - Read the changed post files from disk, parse front-matter.
 *   - Skip drafts.
 *   - Skip posts that already have `bluesky_uri` set (idempotency).
 *   - Skip posts whose `date` is more than `MAX_AGE_MS` in the past
 *     so re-publishing a years-old post doesn't spray a stale link
 *     into Bluesky.
 *   - Post the title and link.
 *   - Write the resulting `bluesky_uri` back into the post's
 *     front-matter.
 *
 * Rate-limit: at most `MAX_PER_RUN` cross-posts per publish call.
 * Bulk publishes (typically 1, sometimes a handful) are fine; this
 * caps the blast radius if someone bulk-republishes 200 old drafts.
 *
 * The whole flow is best-effort — a failed Bluesky call is logged and
 * the post is left without a `bluesky_uri` (so the NEXT publish will
 * retry naturally once it's edited).
 */

import { join } from 'path';
import { readFileSync, existsSync } from 'fs';

import { parsePost, serializePost } from '../utils/frontmatter.js';
import { writeFileAtomic } from '../utils/atomicWrite.js';
import * as bluesky from './bluesky.js';
import { logActivity } from './activity.js';
import { claimSyndication, recordSyndication, releaseSyndication } from './syndication-log.js';

const SITE_DIR_DEFAULT = '..';

// Defaults — actual values are resolved per-call from env so test
// overrides take effect without re-importing the module.
// 30 days. The already-cross-posted dedup (bluesky_uri) runs FIRST and fully
// handles "don't re-spam on a content refresh", so this age guard only ever
// gates FIRST-TIME cross-posts — a 1-hour window silently dropped any post a
// writer drafted/reviewed over more than an hour. 30 days still blocks genuine
// back-catalog (e.g. 2020-dated) posts from being sprayed on first publish.
const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_PER_RUN = 5;

export function getMaxAgeMs() {
  const v = Number(process.env.BLUESKY_MAX_AGE_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_MAX_AGE_MS;
}

function getMaxPerRun() {
  const v = Number(process.env.BLUESKY_MAX_PER_RUN);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_MAX_PER_RUN;
}

/**
 * Cross-post the given list of changed post filenames to Bluesky.
 * Returns a report of what happened — never throws.
 *
 * @param {string[]} changedPosts — filenames under site/content/posts/
 * @param {{ siteDir?: string, baseUrl?: string }} [opts]
 * @returns {Promise<{ posted: { filename: string, uri: string }[], skipped: { filename: string, reason: string }[], errors: { filename: string, error: string }[] }>}
 */
export async function crossPostChangedPosts(
  changedPosts,
  opts: { siteDir?: string; baseUrl?: string } = {},
) {
  const report = { posted: [], skipped: [], errors: [] };
  if (!Array.isArray(changedPosts) || changedPosts.length === 0) {
    return report;
  }
  if (!bluesky.isConfigured()) {
    for (const f of changedPosts) report.skipped.push({ filename: f, reason: 'not_configured' });
    return report;
  }

  const siteDir = opts.siteDir || process.env.SITE_DIR || SITE_DIR_DEFAULT;
  const baseUrl = opts.baseUrl || process.env.PUBLIC_BASE_URL || 'https://webworldwide.online';
  const postsDir = join(siteDir, 'content', 'posts');

  // Authenticate once for the whole batch.
  let agent;
  try {
    agent = await bluesky.signIn();
  } catch (err) {
    for (const f of changedPosts) {
      report.errors.push({ filename: f, error: `signin_failed: ${err.message}` });
    }
    logActivity({
      user: 'system',
      action: 'bluesky.signin_failed',
      meta: { error: err.message },
    });
    return report;
  }

  const maxAgeMs = getMaxAgeMs();
  const maxPerRun = getMaxPerRun();

  let posted = 0;
  for (const filename of changedPosts) {
    if (posted >= maxPerRun) {
      report.skipped.push({ filename, reason: 'rate_limit' });
      continue;
    }
    const fullPath = join(postsDir, filename);
    if (!existsSync(fullPath)) {
      report.skipped.push({ filename, reason: 'not_found' });
      continue;
    }
    let raw, parsed;
    try {
      raw = readFileSync(fullPath, 'utf-8');
      parsed = parsePost(raw);
    } catch (err) {
      report.errors.push({ filename, error: `parse_failed: ${err.message}` });
      continue;
    }
    const data = parsed.data || {};

    // Drafts → skip (matches `publish` semantics in posts.js).
    if (data.draft === true) {
      report.skipped.push({ filename, reason: 'draft' });
      continue;
    }
    // Already cross-posted → skip (idempotency).
    if (data.bluesky_uri) {
      report.skipped.push({ filename, reason: 'already_posted' });
      continue;
    }
    // Stale post → skip (don't re-spam Bluesky on a content refresh
    // of an old post).
    const postDate = parseDate(data.date);
    if (postDate && Date.now() - postDate > maxAgeMs) {
      report.skipped.push({ filename, reason: 'too_old' });
      continue;
    }

    const slug = String(data.slug || filename.replace(/\.md$/, ''));
    // Atomically claim the slug — durable (survives a failed front-matter write)
    // AND concurrency-safe: skips if already posted OR if another process (the
    // cron scheduler) is mid-post on the same slug, closing the dup-post race.
    if (!claimSyndication(slug, 'bluesky')) {
      report.skipped.push({ filename, reason: 'already_posted' });
      continue;
    }
    // Posts live at /blog/<slug>/ (site.toml [blog] permalink). The bare
    // /<slug>/ path only 302s via a legacy redirect stub with no og tags, so
    // sharing it yields a blank link-preview card — use the canonical URL.
    const url = `${baseUrl.replace(/\/+$/, '')}/blog/${slug}/`;
    const title = String(data.title || slug);
    try {
      const cover = typeof data.cover === 'string' && data.cover.trim();
      const coverImageUrl = new URL(cover || '/og-image.png', baseUrl).href;
      const result = await bluesky.postLink(agent, { title, url, coverImageUrl });
      // Save the URI before writing front-matter so a retry can reuse the post.
      recordSyndication(slug, 'bluesky', result.uri);
      data.bluesky_uri = result.uri;
      const serialized = serializePost(data, parsed.content || '');
      // Atomic + durable: this rewrites the published source-of-truth post.
      // A torn write here would corrupt the post; a lost write would re-post
      // a duplicate thread on the next run.
      writeFileAtomic(fullPath, serialized);
      report.posted.push({ filename, uri: result.uri });
      logActivity({
        user: 'system',
        action: 'bluesky.crosspost',
        target: slug,
        meta: { uri: result.uri, url },
      });
      posted++;
    } catch (err) {
      releaseSyndication(slug, 'bluesky'); // free the claim so a later run can retry
      report.errors.push({ filename, error: err.message });
      logActivity({
        user: 'system',
        action: 'bluesky.crosspost_failed',
        target: slug,
        meta: { error: err.message },
      });
    }
  }

  return report;
}

/**
 * Parse a front-matter date into a UTC millisecond timestamp. Accepts
 * ISO strings, Date objects, or anything `new Date()` understands.
 * Returns null when the date is missing or unparseable.
 *
 * @param {any} d
 * @returns {number | null}
 */
export function parseDate(d) {
  if (!d) return null;
  if (d instanceof Date) {
    const t = d.getTime();
    return Number.isFinite(t) ? t : null;
  }
  try {
    const t = new Date(String(d)).getTime();
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

export const __test = {
  DEFAULT_MAX_AGE_MS,
  DEFAULT_MAX_PER_RUN,
  getMaxAgeMs,
  getMaxPerRun,
  parseDate,
};

export default { crossPostChangedPosts };
