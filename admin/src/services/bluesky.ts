// @ts-nocheck
/**
 * bluesky.js — Phase 9 AT Protocol / Bluesky cross-post service.
 *
 * Wraps `@atproto/api` (the official BskyAgent) so the rest of the
 * admin CMS never has to think about session management, post-record
 * shapes, or the AT URI / web URL split. The publish flow calls
 * `postLink()` after a successful deploy; the comments-reply
 * handler calls `replyToPost()` when an admin replies to a webmention
 * whose source lives on bsky.app.
 *
 * Configuration (env vars)
 * ------------------------
 *   BLUESKY_HANDLE        — full handle of the posting account.
 *                           e.g. `blog.webworldwide.online`.
 *   BLUESKY_APP_PASSWORD  — app-password generated at
 *                           https://bsky.app/settings/app-passwords —
 *                           NOT the main account password.
 *   BLUESKY_SERVICE       — PDS to talk to. Default
 *                           `https://bsky.social`. Override for
 *                           self-hosted PDS deployments.
 *
 * Test seam
 * ---------
 * `setAgentFactory(fn)` swaps the BskyAgent constructor for tests so
 * we never make a real network call in CI. Every public method also
 * accepts an injected `agent` argument so the publish flow can hand a
 * pre-authenticated session to a sequence of cross-posts.
 *
 */

import { getSecret } from './app-secrets.js';
import { socialPostText } from './social-post-text.js';
import { screenedFetch } from '../utils/ssrf.js';

const DEFAULT_SERVICE = 'https://bsky.social';

/**
 * Resolve Bluesky config. UI-entered values (encrypted in the `app_secrets` DB
 * table via the admin Settings → Syndication panel) take precedence; the
 * docker/.env `BLUESKY_*` vars are the fallback. So the operator can configure
 * it either way and the UI is the source of truth when both are set.
 *
 * @returns {{ handle: string, appPassword: string, service: string }}
 */
export function getBlueskyConfig() {
  return {
    handle: getSecret('bluesky_handle') || process.env.BLUESKY_HANDLE || '',
    appPassword: getSecret('bluesky_app_password') || process.env.BLUESKY_APP_PASSWORD || '',
    service: getSecret('bluesky_service') || process.env.BLUESKY_SERVICE || DEFAULT_SERVICE,
  };
}

// Bluesky's hard limit is 300 graphemes (per richtext); we leave a few
// chars of headroom for the link suffix to dodge grapheme miscounts.
const MAX_POST_CHARS = 300;
const MAX_CARD_IMAGE_BYTES = 1_000_000;

/**
 * Factory that returns a BskyAgent-shaped object. Tests can swap this
 * with `setAgentFactory()`; production resolves to the real `@atproto/api`
 * import lazily so a missing package doesn't crash boot when the admin
 * is dev-mode (BLUESKY_* unset).
 *
 * @type {() => Promise<any>}
 */
let agentFactory = async () => {
  const mod = /** @type {any} */ await import('@atproto/api');
  const Ctor = mod.BskyAgent || mod.AtpAgent || mod.default?.BskyAgent;
  if (!Ctor) {
    throw new Error('@atproto/api: no BskyAgent / AtpAgent export found');
  }
  return new Ctor({ service: getBlueskyConfig().service });
};

/**
 * Swap the agent factory used by every call below. Pass `null` to reset
 * to the real `@atproto/api` constructor.
 *
 * @param {(() => Promise<any>) | null | undefined} fn
 */
export function setAgentFactory(fn) {
  agentFactory =
    fn ||
    (async () => {
      const mod = /** @type {any} */ await import('@atproto/api');
      const Ctor = mod.BskyAgent || mod.AtpAgent || mod.default?.BskyAgent;
      if (!Ctor) throw new Error('@atproto/api: no BskyAgent / AtpAgent export found');
      return new Ctor({ service: getBlueskyConfig().service });
    });
}

/**
 * Are the env vars set? Callers use this to short-circuit on dev
 * machines without credentials.
 *
 * @returns {boolean}
 */
export function isConfigured() {
  const { handle, appPassword } = getBlueskyConfig();
  return Boolean(handle && appPassword);
}

/**
 * Authenticate against the configured PDS. Returns the agent ready for
 * a sequence of writes. Throws on a missing config or a failed login —
 * the publish hook is responsible for catching.
 *
 * @returns {Promise<any>}
 */
export async function signIn() {
  if (!isConfigured()) {
    throw new Error('BLUESKY_HANDLE / BLUESKY_APP_PASSWORD not set');
  }
  const { handle, appPassword } = getBlueskyConfig();
  const agent = await agentFactory();
  await agent.login({
    identifier: handle,
    password: appPassword,
  });
  return agent;
}

/**
 * Convert a `bsky.app/profile/<handle>/post/<rkey>` web URL into an
 * `at://<did-or-handle>/app.bsky.feed.post/<rkey>` AT URI. Tolerant of
 * trailing slashes, query strings, and the rare `web+bsky` scheme.
 *
 * Returns `null` if the input doesn't match the expected shape.
 *
 * @param {string} webUrl
 * @returns {string | null}
 */
export function webUrlToAtUri(webUrl) {
  if (!webUrl) return null;
  let u;
  try {
    u = new URL(String(webUrl).trim());
  } catch {
    return null;
  }
  // Exact host or a real subdomain only — a bare `bsky\.app$` regex also
  // matches look-alike registrable domains like `notbsky.app`.
  const host = u.hostname.toLowerCase();
  if (host !== 'bsky.app' && !host.endsWith('.bsky.app')) return null;
  // Expected path: /profile/<handle>/post/<rkey>
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length < 4) return null;
  if (parts[0] !== 'profile' || parts[2] !== 'post') return null;
  const handle = parts[1];
  const rkey = parts[3];
  if (!handle || !rkey) return null;
  return `at://${handle}/app.bsky.feed.post/${rkey}`;
}

/**
 * Inverse of `webUrlToAtUri`: turn an `at://` URI into its public
 * bsky.app web URL. Returns null if the URI isn't a Bluesky post.
 *
 * @param {string} atUri
 * @returns {string | null}
 */
export function atUriToWebUrl(atUri) {
  const parts = parseAtUri(atUri);
  if (!parts) return null;
  if (parts.collection !== 'app.bsky.feed.post') return null;
  return `https://bsky.app/profile/${parts.repo}/post/${parts.rkey}`;
}

/**
 * Decompose an AT URI into its components. Returns null on malformed
 * input. Public so the Hugo partial / embed loader can share the same
 * parser as the service.
 *
 * @param {string} atUri
 * @returns {{ repo: string, collection: string, rkey: string } | null}
 */
export function parseAtUri(atUri) {
  if (!atUri) return null;
  const s = String(atUri).trim();
  if (!s.startsWith('at://')) return null;
  const tail = s.slice('at://'.length);
  const parts = tail.split('/');
  if (parts.length < 3) return null;
  const [repo, collection, rkey] = parts;
  if (!repo || !collection || !rkey) return null;
  return { repo, collection, rkey };
}

/** Build the separate preview card without adding a description or excerpt. */
async function buildLinkCard(agent, { title, url, coverImageUrl }) {
  const card = {
    $type: 'app.bsky.embed.external',
    external: { uri: url, title: title.trim().slice(0, 300), description: '' },
  };
  if (!coverImageUrl || typeof agent.uploadBlob !== 'function') return card;

  try {
    const response = await screenedFetch(coverImageUrl, {
      init: { signal: AbortSignal.timeout(5000) },
      maxRedirects: 2,
    });
    const type = response.headers.get('content-type')?.split(';')[0];
    if (!response.ok || !response.body || !/^image\/(?:png|jpeg|webp)$/i.test(type || '')) {
      await response.body?.cancel();
      return card;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_CARD_IMAGE_BYTES) return card;
      chunks.push(chunk);
    }
    if (size) {
      const uploaded = await agent.uploadBlob(Buffer.concat(chunks), { encoding: type });
      if (uploaded.data?.blob) card.external.thumb = uploaded.data.blob;
    }
  } catch {
    // A thumbnail failure can still leave a clickable preview card.
  }
  return card;
}

/** Post an article title and a clickable URL with a separate preview card. */
export async function postLink(agent, { title, url, coverImageUrl }) {
  const uri = url.trim();
  const text = socialPostText(title, uri, MAX_POST_CHARS);
  const byteEnd = Buffer.byteLength(text);
  const result = await agent.post({
    $type: 'app.bsky.feed.post',
    text,
    createdAt: new Date().toISOString(),
    embed: await buildLinkCard(agent, { title, url: uri, coverImageUrl }),
    facets: [
      {
        index: { byteStart: byteEnd - Buffer.byteLength(uri), byteEnd },
        features: [{ $type: 'app.bsky.richtext.facet#link', uri }],
      },
    ],
  });
  if (!result?.uri || !result?.cid) throw new Error('Bluesky did not return a post URI and CID.');
  return result;
}

/**
 * Post a reply to an existing Bluesky post given its AT URI. Looks up
 * the root + parent CIDs via `getPosts` so the reply chains correctly.
 *
 * @param {any} agent
 * @param {string} atUri — the parent post we're replying to
 * @param {string} text
 * @returns {Promise<{ uri: string, cid: string }>}
 */
export async function replyToPost(agent, atUri, text) {
  if (!agent) throw new Error('replyToPost: agent required');
  if (!atUri) throw new Error('replyToPost: atUri required');
  const parsed = parseAtUri(atUri);
  if (!parsed) throw new Error(`replyToPost: invalid AT URI: ${atUri}`);
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('replyToPost: text required');

  // Look up the parent record so we can populate the reply.root.
  const got = await agent.getPosts({ uris: [atUri] });
  const parent = got?.data?.posts?.[0];
  if (!parent) throw new Error(`replyToPost: parent ${atUri} not found`);
  const parentCid = parent.cid;
  // If the parent is itself a reply, walk to the root; otherwise the
  // parent IS the root.
  const rootRef = parent.record?.reply?.root || { uri: atUri, cid: parentCid };
  const truncated =
    trimmed.length > MAX_POST_CHARS ? trimmed.slice(0, MAX_POST_CHARS - 1) + '…' : trimmed;
  const res = await agent.post({
    $type: 'app.bsky.feed.post',
    text: truncated,
    createdAt: new Date().toISOString(),
    reply: {
      root: rootRef,
      parent: { uri: atUri, cid: parentCid },
    },
  });
  return { uri: res?.uri, cid: res?.cid };
}

/**
 * Fetch a Bluesky thread by AT URI. Returned shape mirrors the
 * `app.bsky.feed.getPostThread` response. Used by the Hugo build to
 * pre-warm metadata; the official embed script handles rendering on the
 * client.
 *
 * @param {any} agent
 * @param {string} atUri
 * @returns {Promise<any>}
 */
export async function getThread(agent, atUri) {
  if (!agent) throw new Error('getThread: agent required');
  if (!atUri) throw new Error('getThread: atUri required');
  const res = await agent.getPostThread({ uri: atUri, depth: 6 });
  return res?.data?.thread || null;
}

// ── Test seam ────────────────────────────────────────────────────────

export const __test = {
  reset() {
    // Reset agentFactory to the default lazy importer.
    setAgentFactory(null);
  },
  MAX_POST_CHARS,
};

export default {
  isConfigured,
  signIn,
  postLink,
  replyToPost,
  getThread,
  webUrlToAtUri,
  atUriToWebUrl,
  parseAtUri,
  setAgentFactory,
};
