// @ts-check
/**
 * publish.js — Git publish trigger.
 *
 * The scheduled syndication worker handles live posts after deployment.
 */

import { getDeployStatus } from '../services/deploy-status.js';
import { Router } from 'express';
import { publishChanges, getGitStatus, getPublishState, PublishError } from '../utils/git.js';
import { logActivity } from '../services/activity.js';

const router = Router();

/**
 * Map a raw git/publish error to a SAFE, actionable client code + message.
 * Never echoes the raw git output (it can carry absolute Pi paths / tokens);
 * the full detail is console.error'd by the caller. Each branch covers a
 * real failure mode we've actually hit on the Pi.
 *
 * @param {unknown} err
 * @returns {{ code: string, message: string }}
 */
const PUBLISH_ERROR_MESSAGES: Record<string, string> = {
  merge_conflict:
    'Your changes conflict with newer changes on GitHub. Reload the editor to see the latest version, then re-apply your edit.',
  non_site_changes:
    'The server checkout has code changes that are not on main, so publishing was stopped to avoid shipping them. The server needs to be realigned with main.',
  forbidden_paths:
    'Publishing was stopped because build or dependency files were about to be committed. This is a server setup issue (site/.gitignore).',
  checkout_diverged:
    "The server's copy of the site is on a different branch or has its own commits, so publishing was stopped to avoid losing edits. The server checkout needs to be realigned with main.",
  push_unverified:
    'GitHub did not confirm the update, so the site was NOT published. Try again; if it repeats, check the server logs.',
};

function classifyPublishError(err) {
  if (err instanceof PublishError) {
    return {
      code: err.code,
      message:
        PUBLISH_ERROR_MESSAGES[err.code] ||
        (err.code === 'network_error'
          ? "Couldn't reach GitHub — check the server's internet connection and try again."
          : err.code === 'push_rejected'
            ? 'GitHub kept changing while publishing. Try again in a moment.'
            : err.message),
    };
  }
  const e = /** @type {any} */ err;
  const raw = `${(e && e.message) || ''} ${(e && e.cause && e.cause.message) || ''}`;
  const m = raw.toLowerCase();
  if (m.includes('dubious ownership') || m.includes('safe.directory')) {
    return {
      code: 'git_ownership',
      message:
        'The server lost access to the repository. This is a server setup issue — try again in a moment or contact your hosting provider.',
    };
  }
  if (m.includes('insufficient permission') || m.includes('failed to insert into database')) {
    return {
      code: 'git_permission',
      message:
        "The server can't write to the repository. This is a server setup issue — contact your hosting provider.",
    };
  }
  if (m.includes('certificate') || m.includes('ssl') || m.includes('cafile')) {
    return {
      code: 'tls_error',
      message:
        "Couldn't establish a secure connection to GitHub. This is a server setup issue — contact your hosting provider.",
    };
  }
  if (
    m.includes('authentication failed') ||
    m.includes('could not read username') ||
    m.includes('invalid username or password') ||
    m.includes('403') ||
    m.includes('permission denied')
  ) {
    return {
      code: 'auth_failed',
      message:
        "GitHub rejected the publish. The server's credentials may have expired — contact your hosting provider.",
    };
  }
  if (m.includes('non-fast-forward') || m.includes('rejected') || m.includes('fetch first')) {
    return {
      code: 'push_rejected',
      message: 'Publish was blocked because the site was updated elsewhere. Try publishing again.',
    };
  }
  if (m.includes('another cms backup, deploy, or publish operation is active')) {
    return {
      code: 'operation_locked',
      message:
        'Another CMS operation (backup, deploy, or scheduled publish) was running. Try publishing again in a minute.',
    };
  }
  if (
    m.includes('timeout') ||
    m.includes('could not resolve host') ||
    m.includes('connection') ||
    m.includes('network')
  ) {
    return {
      code: 'network_error',
      message: "Couldn't reach GitHub — check your internet connection and try again.",
    };
  }
  return {
    code: 'internal_error',
    message:
      'Publish failed. Try again in a moment; if it keeps happening, contact your hosting provider.',
  };
}

// Trigger publish (commit + push)
router.post('/', async (req, res) => {
  try {
    const result = await publishChanges();
    logActivity({
      req,
      action: result.changed ? 'site.publish' : 'site.publish_noop',
      target: result.commitHash ? result.commitHash.slice(0, 12) : null,
      meta: result.changed
        ? { files: (result.files || []).slice(0, 50).map((f) => `${f.status} ${f.path}`) }
        : undefined,
    });

    const syndicate = result.changed && result.changedPosts.length > 0;
    res.json({ ...result, syndication: syndicate ? 'after_deploy' : null });
  } catch (err) {
    // Don't leak git/fs internals (absolute Pi paths, library detail) to
    // the client — log the detail, return a SAFE, actionable code + message
    // so the editor can tell the user what actually went wrong.
    console.error('[publish] publish failed:', err);
    const { code, message } = classifyPublishError(err);
    logActivity({ req, action: 'site.publish_failed', meta: { code } });
    res.status(code === 'merge_conflict' ? 409 : 500).json({ error: code, message });
  }
});

/**
 * Live deploy status for a pushed commit — lets the editor show "Building…
 * → Live ✓" after a publish so the user can see the GitHub Action actually
 * fire. Read-only proxy to the Actions API (behind the /api auth gate).
 * Node's fetch uses Node's own bundled CA, so this works even when the
 * system trust store is missing (unlike git over HTTPS).
 */
router.get('/deploy/:sha', async (req, res) => {
  const sha = String(req.params.sha || '');
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) return res.status(400).json({ error: 'bad_sha' });
  res.json(await getDeployStatus(sha));
});

/**
 * What would be published right now + whether the server checkout is healthy
 * (on main). Drives the "unpublished changes" badge in every editor view.
 */
router.get('/state', async (_req, res) => {
  res.json(await getPublishState());
});

// Get publish status (uncommitted changes, etc.)
router.get('/status', async (req, res) => {
  try {
    const status = await getGitStatus();
    res.json(status);
  } catch (err) {
    console.error('[publish] status failed:', err);
    res.status(500).json({ error: 'internal_error' });
  }
});

export default router;
