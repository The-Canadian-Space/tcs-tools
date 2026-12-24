#!/usr/bin/env node
/**
 * TCS X (Twitter) scraper — replaces twitterapi.io.
 *
 * Called from n8n SSH node:
 *   node /opt/tcs/scripts/x-scraper/x_scraper.js <BASE64_JSON>
 *
 * Input JSON shape:
 *   {
 *     "feeds": [
 *       {
 *         "username":     "elonmusk",       // required, no @
 *         "display_name": "Elon Musk",      // for markdown header
 *         "key":          "elon_musk",      // suffix for markdown_<key>_tweets field
 *         "any_words":    ["Starship","Falcon"],  // optional: OR keyword filter
 *         "exclude_retweets": true          // post-filter retweets
 *       },
 *       ...
 *     ],
 *     "since_days":   7,                    // 7-day rolling window
 *     "max_per_feed": 200,                  // safety cap; effective only if window doesn't bound first
 *     "run_id":       "568"                 // optional. set => FILE mode
 *   }
 *
 * Two output modes (matching article_scraper.py pattern):
 *
 *   1) INLINE (no run_id): emits JSON with full markdown bodies inline.
 *   2) FILE   (with run_id): writes tweets-<key>.md per feed under
 *      /opt/tcs/n8n/local_files/scraper-runs/<run_id>/ and emits a slim
 *      index.json on stdout.
 *
 * In FILE mode the index.json shape mirrors article_scraper.py for easy
 * agent integration:
 *   {
 *     "run_id": "568",
 *     "feed_count": 5,
 *     "feeds": [
 *       {
 *         "key": "elon_musk", "username": "elonmusk",
 *         "display_name": "Elon Musk", "tweet_count": 42,
 *         "content_file": "/opt/tcs/n8n/local_files/scraper-runs/568/tweets-elon_musk.md",
 *         "markdown_field": "markdown_elon_musk_tweets",
 *         "error": null
 *       },
 *       ...
 *     ]
 *   }
 *
 * Reads ./rettiwt-auth (relative to this script's directory, chmod 600) for
 * the apiKey.
 */
import { Rettiwt, TweetFilter } from 'rettiwt-api';
import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const AUTH_PATH = join(__dirname, '.rettiwt-auth');

// Twitter search caps at 20 tweets per page for user-timeline-style queries.
// We page until empty or older-than-window or safety cap is hit.
const PAGE_SIZE = 20;
const DEFAULT_MAX_PER_FEED = 200;

// X_SCRAPER_TIMELINE_FALLBACK_V1 (tcs-workflows#296, 2026-11-21).
// X moved its web app to a new client and retired the old search operation
// that rettiwt-api 7.2.0 calls (SearchTimeline M1jEez78PEfVfbQLvlWMvQ now
// answers 404; the new SearchByRawQuery answers "Internal server error" to
// rettiwt's requests). The account, timeline and tweet operations still work.
// So when search fails with anything but an auth error, the feed is read from
// the account's own timeline instead, with the rules search applied:
//   - UserTweetsAndReplies: the account's tweets AND replies, like `from:`
//     search (500 calls per 15 min; UserTweets has only 50);
//   - the same date window, exclude_replies and any_words rules;
//   - no native retweets: X search leaves them out by default (0 of the 936
//     tweets kept in scraper-runs/ on 11-21 were retweets);
//   - newest first, up to max_per_feed (see X_SCRAPER_PAGING_V1 below).
// Once search fails in a run, the run's later feeds skip it.
//
// X_SCRAPER_PAGING_V1 (tcs-workflows#318, 2026-12-03). Both routes now read
// every tweet in the window, up to max_per_feed. Before, each feed stopped at
// 20: search read one page, because rettiwt 7.x gives `next` as a string and
// the loop read `next.value`, and the timeline copied that cap.
// TIMELINE_MAX_PAGES: on 11-23 and 11-30, 20 pages of @elonmusk (the busiest
// feed; his replies fill the pages) stopped short of the 7-day window. 40
// pages cover it. UserTweetsAndReplies allows 500 calls per 15 minutes; the
// largest run (the SpaceX Report) reads 6 feeds, so at most 240 pages.
const TIMELINE_MAX_PAGES = 40;
const TIMELINE_MAX_ATTEMPTS = 3;

// ─────────────────────────────────────────────────────────────────
// CLI parsing
// ─────────────────────────────────────────────────────────────────

function parseInput() {
  const arg = process.argv[2];
  if (!arg) die('Missing base64-encoded JSON argument');

  let raw;
  try {
    raw = Buffer.from(arg, 'base64').toString('utf-8');
  } catch (e) {
    die(`Could not base64-decode argv[2]: ${e.message}`);
  }

  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch (e) {
    die(`Could not JSON.parse input: ${e.message}`);
  }

  if (!Array.isArray(cfg.feeds) || cfg.feeds.length === 0) {
    die('Input must include a non-empty "feeds" array');
  }
  cfg.since_days = cfg.since_days ?? 7;
  cfg.max_per_feed = cfg.max_per_feed ?? DEFAULT_MAX_PER_FEED;
  return cfg;
}

function die(msg) {
  console.log(JSON.stringify({ error: msg }));
  process.exit(1);
}

function loadApiKey() {
  if (!existsSync(AUTH_PATH)) {
    die(`Auth file not found at ${AUTH_PATH}`);
  }
  return readFileSync(AUTH_PATH, 'utf-8').trim();
}

// ─────────────────────────────────────────────────────────────────
// Per-feed scrape
// ─────────────────────────────────────────────────────────────────

// Retry transient Twitter errors (404/429/5xx/network). Auth errors (401/403)
// fail-fast because they almost always mean the cookie has been invalidated.
async function searchWithRetry(rettiwt, filter, count, cursor, maxAttempts = 5) {
  // X_SCRAPER_RETRY_V2 (2026-06-27 after NASA V3 run 1950 partial-failure)
  // Expanded transient-error regex to include 'unknown error' / 'search failed'
  // (Rettiwt wraps some 5xx/timeout responses as 'Unknown error'). Bumped
  // attempts 3 -> 5. Exponential backoff with jitter to spread retries.
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await rettiwt.tweet.search(filter, count, cursor);
    } catch (e) {
      lastErr = e;
      const msg = String(e.message || '').toLowerCase();
      // Auth errors — bail immediately, do not retry.
      if (/401|403|unauthorized|forbidden/.test(msg)) throw e;
      const transient = /404|429|5\d\d|timeout|network|econnreset|socket hang up|unknown error|unknown|search failed/i.test(msg);
      if (!transient || attempt === maxAttempts) throw e;
      const delay = Math.min(8000, 500 * Math.pow(2, attempt - 1)) + Math.random() * 200;
      await new Promise(r => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

function isAuthError(message) {
  return /401|403|unauthorized|forbidden/i.test(String(message || ''));
}

// The HTTP status of an auth error: rettiwt's e.status, else the one in the
// message ("Request failed with status code 403"). null when neither says.
function authStatus(e) {
  const s = Number(e && e.status);
  if (s === 401 || s === 403) return s;
  const m = String((e && e.message) || '').match(/\b(401|403)\b/);
  return m ? Number(m[1]) : null;
}

// Same retry rules as searchWithRetry, fewer attempts.
async function timelineWithRetry(rettiwt, userId, count, cursor, maxAttempts = TIMELINE_MAX_ATTEMPTS) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await rettiwt.user.replies(userId, count, cursor);
    } catch (e) {
      lastErr = e;
      const msg = String(e.message || '').toLowerCase();
      if (isAuthError(msg)) throw e;
      const transient = /404|429|5\d\d|timeout|network|econnreset|socket hang up|unknown error|unknown/i.test(msg);
      if (!transient || attempt === maxAttempts) throw e;
      const delay = Math.min(8000, 500 * Math.pow(2, attempt - 1)) + Math.random() * 200;
      await new Promise(r => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

// any_words as one case-insensitive test, like search's (w1 OR w2 ...): each
// word or quoted phrase must stand alone, so "spacex" matches "SpaceX",
// "#SpaceX", "@SpaceX" and "spacex.com" but not "spacexplorer".
function compileAnyWords(words) {
  if (!Array.isArray(words)) return null;
  const parts = words
    .map(w => String(w ?? '').trim())
    .filter(Boolean)
    .map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'));
  if (parts.length === 0) return null;
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_])(?:${parts.join('|')})(?=$|[^\\p{L}\\p{N}_])`, 'iu');
}

// Reads one feed from the account's timeline (see the note at the top).
// Returns { tweets, pages, partial, coveredSince }. partial = the page cap
// stopped it before it reached the start of the window; coveredSince = the
// oldest of the account's own posts on the last page read (ISO), set only
// when partial. (Not the oldest overall: page 1 can open with an old pinned
// post.)
async function timelineFallback(rettiwt, feed, startDate, cap) {
  const user = await rettiwt.user.details(feed.username);
  if (!user || !user.id) throw new Error(`account @${feed.username} not found`);
  const words = compileAnyWords(feed.any_words);
  const collected = [];
  const seen = new Set();
  let cursor;
  let pages = 0;
  let lastPageOldest = null;
  let reachedEnd = false;

  while (collected.length < cap && pages < TIMELINE_MAX_PAGES) {
    pages++;
    const result = await timelineWithRetry(rettiwt, user.id, PAGE_SIZE, cursor);
    const batch = result?.list || [];
    let ownInWindow = 0;
    let pageOldest = null;
    for (const t of batch) {
      if (!t || !t.id || seen.has(t.id)) continue;
      // Reply threads also carry the posts being replied to: keep the account's own.
      if (!t.tweetBy || String(t.tweetBy.id) !== String(user.id)) continue;
      seen.add(t.id);
      const created = new Date(t.createdAt);
      if (Number.isNaN(created.getTime())) continue;
      if (pageOldest === null || created < pageOldest) pageOldest = created;
      // The timeline can start with an old pinned post: skip it, keep paging.
      if (created < startDate) continue;
      ownInWindow++;
      // rettiwt can miss the retweet link on these timelines; the text still says it.
      if (t.retweetedTweet || /^RT @\w{1,15}:/.test(t.fullText || '')) continue;
      if (feed.exclude_replies && t.replyTo && /^@\w/.test((t.fullText || '').trim())) continue;
      if (words && !words.test(t.fullText || '')) continue;
      collected.push(t);
    }
    if (pageOldest) lastPageOldest = pageOldest;
    const next = typeof result?.next === 'string' ? result.next : result?.next?.value;
    // A page with none of the account's posts inside the window means the
    // window is done (the timeline is newest first).
    if (batch.length === 0 || ownInWindow === 0 || !next || next === cursor) {
      reachedEnd = true;
      break;
    }
    cursor = next;
  }

  collected.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const partial = !reachedEnd && collected.length < cap;
  return {
    tweets: collected.slice(0, cap),
    pages,
    partial,
    coveredSince: partial && lastPageOldest ? lastPageOldest.toISOString() : null,
  };
}

// ctx is shared across one run's feeds: { searchDown, searchError }.
async function scrapeFeed(rettiwt, feed, startDate, maxPerFeed, ctx = {}) {
  // tcs-workflows#411 review: after X refused search (401/403) in this run, later feeds skip it too, even when that
  // feed's timeline failed: asking again only gets the same refusal, and search volume is what X watches.
  if (ctx.searchDown || ctx.searchRefused) return fromTimeline(rettiwt, feed, startDate, maxPerFeed, ctx);

  const filter = new TweetFilter({
    fromUsers: [feed.username],
    startDate,
    ...(Array.isArray(feed.any_words) && feed.any_words.length > 0
      ? { optionalWords: feed.any_words }
      : {}),
  });

  const collected = [];
  let cursor;
  let page = 0;

  while (collected.length < maxPerFeed) {
    page++;
    let result;
    try {
      result = await searchWithRetry(rettiwt, filter, PAGE_SIZE, cursor);
    } catch (e) {
      const searchError = `Search failed on page ${page}: ${e.message}`;
      // X_CODES_V1 (tcs-workflows#411): keep X's error codes (64 = suspended).
      if (ctx.xCodes) ctx.xCodes.record(e);
      // SEARCH_REFUSED_V1 (tcs-workflows#411, 2026-12-24). Auth errors used to
      // stay errors ("the timeline needs the same session"). But on some days
      // search answered our suspended burner with 403 while its timelines
      // still read, so auth_failed went true and the blogs said the apiKey was
      // dead: the wrong fix. Now the timeline is tried here too. If it reads,
      // the feed is OK and keeps search_refused.
      if (page === 1 && collected.length === 0 && isAuthError(e.message)) {
        // The refusal is kept in ctx (searchRefused, and search_error keeps the
        // full text), never in a feed's error text: the run's auth_failed reads
        // the feeds' errors for 401/403, and a search refusal alone must not
        // drop every tweet of the run (tcs-workflows#411 review: with feeds
        // [Gone, Acct] it did, so the result hung on the feed order).
        ctx.searchRefused = ctx.searchRefused || authStatus(e) || '401/403';
        ctx.searchError = ctx.searchError || searchError;
        const fb = await fromTimeline(rettiwt, feed, startDate, maxPerFeed, { searchError: `Search failed on page ${page}: X refused it`, xCodes: ctx.xCodes });
        // The timeline failed too. Its own error decides: refused as well
        // (401/403) means its text says so and auth_failed goes true; any other
        // failure (the account missing, 5xx after retries) is this feed's
        // error only, as for any feed.
        if (fb.error) return fb;
        // Later feeds skip search, and say so without the 401/403.
        ctx.searchDown = true;
        return { ...fb, search_refused: true, search_refused_status: authStatus(e) };
      }
      if (page === 1 && collected.length === 0) {
        ctx.searchDown = true;
        ctx.searchError = ctx.searchError || searchError;
        return fromTimeline(rettiwt, feed, startDate, maxPerFeed, ctx);
      }
      // Rate-limit, auth, or transient error — bail out with what we have
      return { tweets: collected, error: searchError, via: 'search' };
    }

    const batch = result.list || [];
    if (batch.length === 0) break;

    let oldestInBatch = null;
    for (const t of batch) {
      // Post-filter retweets if requested
      if (feed.exclude_retweets && t.retweetedTweet) continue;
      // Post-filter conversational replies if requested. Twitter sets replyTo
      // even on author self-threads, so we additionally require the text to
      // start with an @-mention — that distinguishes "reply to someone else"
      // from "next post in my own thread".
      if (feed.exclude_replies && t.replyTo && /^@\w/.test((t.fullText || '').trim())) continue;
      collected.push(t);
      const created = new Date(t.createdAt);
      if (oldestInBatch === null || created < oldestInBatch) oldestInBatch = created;
    }

    // If we paged into tweets older than the window, stop.
    if (oldestInBatch && oldestInBatch < startDate) break;

    // rettiwt 7.x gives `next` as a string; older versions gave { value }.
    const nextCursor = typeof result.next === 'string' ? result.next : result.next?.value;
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }

  // Search said "no tweets". On 11-21 X also answered the retired search with
  // an empty success now and then, which looks the same, so check the
  // account's timeline before believing it.
  if (collected.length === 0) {
    try {
      const fb = await timelineFallback(rettiwt, feed, startDate, maxPerFeed);
      if (fb.tweets.length > 0) {
        ctx.searchDown = true;
        ctx.searchError = ctx.searchError ||
          `Search returned no tweets for @${feed.username}; its timeline has ${fb.tweets.length}`;
        return {
          tweets: fb.tweets,
          error: null,
          via: 'timeline',
          search_empty: true,
          timeline_pages: fb.pages,
          coverage_partial: fb.partial,
          covered_since: fb.coveredSince,
        };
      }
      return { tweets: [], error: null, via: 'search', timeline_checked: true };
    } catch (e) {
      // X_CODES_V1 (tcs-workflows#411): keep X's error codes.
      if (ctx.xCodes) ctx.xCodes.record(e);
      // The check is extra: search's answer stands, the reason is kept.
      return {
        tweets: [],
        error: null,
        via: 'search',
        timeline_checked: false,
        timeline_check_error: String(e.message || e).slice(0, 200),
      };
    }
  }

  return { tweets: collected.slice(0, maxPerFeed), error: null, via: 'search' };
}

async function fromTimeline(rettiwt, feed, startDate, maxPerFeed, ctx) {
  try {
    const fb = await timelineFallback(rettiwt, feed, startDate, maxPerFeed);
    return {
      tweets: fb.tweets,
      error: null,
      via: 'timeline',
      timeline_pages: fb.pages,
      coverage_partial: fb.partial,
      covered_since: fb.coveredSince,
    };
  } catch (e) {
    // X_CODES_V1 (tcs-workflows#411): keep X's error codes.
    if (ctx && ctx.xCodes) ctx.xCodes.record(e);
    // Keeps the search error first, so "Search failed" readers still match
    // and a 401/403 here still trips auth_failed below. After an earlier
    // feed's search was refused (tcs-workflows#411), the prefix says so
    // without the 401/403: this feed's own failure decides auth_failed.
    const prefix = ctx.searchRefused
      ? 'Search skipped: X refused it earlier in this run'
      : (ctx.searchError || 'Search skipped');
    return {
      tweets: [],
      error: `${prefix}; timeline fallback failed: ${e.message}`,
      via: 'timeline',
    };
  }
}

// ─────────────────────────────────────────────────────────────────
// Account check (tcs-workflows#411)
// ─────────────────────────────────────────────────────────────────

// tcs-workflows#411 (2026-12-24): the burner account was suspended, and no run
// said it was. Search answered it with 0 tweets (or, some days, 403) while the
// timelines still read; the 403 days set auth_failed and the blogs said "the
// apiKey is dead", which a new key doesn't fix. Two checks now name it:
// ACCOUNT_CHECK_V1 asks X about the burner as a guest, and SEARCH_GATE_V1
// keeps the error X puts next to search's answer.
const BURNER_DOCS = 'https://docs.thecanadian.space/infrastructure/burner-accounts/';
// X's name for the gate that turns suspended accounts away from search (12-24).
const SUSPENDED_GATE = 'LatestTabSrpDenySuspendedUsers';
const GATE_MAX_MESSAGES = 10;
// Each account-check call gets this long: the check must not hold up the feeds.
const ACCOUNT_CHECK_TIMEOUT_MS = 20000;

// X_CODES_V1 (tcs-workflows#411, 2026-12-24). The staged run at 14:21Z showed
// X refusing EVERY session call of the suspended burner (its own details too)
// with HTTP 403 and code 64, "Your account is suspended and is not permitted
// to access this feature". At 13:54Z the same session still read: X flips the
// account between read-only and fully refused. So X's error codes are kept
// from every session error the run sees (the own-account lookup, search, and
// the timeline reads) and classified in accountVerdict:
//   64            suspended (X says so directly)
//   326           locked: refused (Chris unlocks it in the browser, or a new account)
//   32, 89, 215   bad or expired authentication: refused (the key is dead)
const X_CODE_SUSPENDED = 64;
const X_CODE_SUSPENDED_TEXT = 'Your account is suspended and is not permitted to access this feature';
const X_CODE_LOCKED = 326;
const X_CODES_DEAD_KEY = [32, 89, 215];

// A run-level collector of X's error codes. Reads only e.details[].code (from
// rettiwt's TwitterError), never the headers or config. Never throws.
function createXCodes() {
  const seen = new Set();
  return {
    record(e) {
      try {
        if (!e || !Array.isArray(e.details)) return;
        for (const d of e.details) {
          const code = Number(d && d.code);
          if (Number.isInteger(code) && code > 0) seen.add(code);
        }
      } catch { /* the check is extra */ }
    },
    list() {
      return [...seen].sort((a, b) => a - b);
    },
  };
}

// ACCOUNT_CHECK_V1, the handle when X refuses even the own-account lookup
// (14:21Z): the last handle that lookup gave, kept in .burner-handle next to
// .rettiwt-auth as {"handle": ..., "user_id": ...}. It is used only when its
// user_id is the current key's: after an account swap, a new account whose
// first lookups fail must not be blamed for the old one's suspension. Not a
// secret (the handle is in the public docs, the id is public on X). A read or
// write error never fails the run.
const HANDLE_PATH = join(dirname(AUTH_PATH), '.burner-handle');

// A real X handle (up to 15 letters, digits or _), else null.
function cleanHandle(h) {
  const s = String(h ?? '').trim().replace(/^@/, '');
  return /^\w{1,15}$/.test(s) ? s : null;
}

// An X user id (digits only), else null.
function cleanUserId(id) {
  const s = String(id ?? '').trim();
  return /^\d{1,25}$/.test(s) ? s : null;
}

// The session's own user id. rettiwt 7.2.1 reads it from the key's twid
// cookie when the client is made (AuthService.getUserId, no call to X) and
// keeps it as config.userId. Only that id is read, no other cookie field.
// null when it can't be read: then the cache isn't used.
function sessionUserId(rettiwt) {
  try {
    return cleanUserId(rettiwt && rettiwt.user && rettiwt.user.config && rettiwt.user.config.userId);
  } catch {
    return null;
  }
}

// The guest client (no apiKey) for ACCOUNT_CHECK_V1, with rettiwt's own
// request timeout: every one of its requests uses it, the guest token too.
// withTimeout only stops waiting, and a hung request would keep the process
// alive after stdout is written (the n8n SSH node waits for the exit).
function makeGuestClient() {
  return new Rettiwt({ timeout: ACCOUNT_CHECK_TIMEOUT_MS });
}

// .burner-handle's text, read. Anything but {"handle", "user_id"} (the plain
// handle 48b8ebd wrote, or junk) is unusable: null.
function parseHandleCache(text) {
  try {
    const j = JSON.parse(String(text ?? ''));
    const handle = cleanHandle(j && j.handle);
    const userId = cleanUserId(j && j.user_id);
    return handle && userId ? { handle, user_id: userId } : null;
  } catch {
    return null;
  }
}

function fileHandleStore(path) {
  return {
    read() {
      try {
        return existsSync(path) ? readFileSync(path, 'utf-8').trim() : null;
      } catch {
        return null;
      }
    },
    write(text) {
      try {
        writeFileSync(path, `${text}\n`, 'utf-8');
      } catch { /* never fails the run */ }
    },
  };
}

// SEARCH_GATE_V1 (tcs-workflows#411, 2026-12-24). As the suspended burner,
// search answers HTTP 200 with a partial `data` and
//   errors: [{ message: "InvalidArgument: ProductDisabled: Closed gate stopped
//   execution of the pipeline (LatestTabSrpDenySuspendedUsers)", ... }]
// rettiwt-api 7.2.1 throws only when `data` is empty, so tweet.search returns
// an empty list and the error is lost. rettiwt calls `responseMiddleware` with
// each successful response, so the session client gets `middleware` below and
// this run-level collector keeps the messages. It reads only `response.data`:
// the headers and config carry the session's cookies. It never throws: a throw
// there would turn a good answer into an error inside rettiwt.
// Only a gate on search's own answer (its `path` includes search_timeline or
// search_by_raw_query), or the suspended gate, counts against `ok`: another
// "Closed gate" next to a healthy timeline answer goes to x_errors only.
// Not seen: a 200 with errors and NO data. rettiwt 7.2.1 throws that as a
// TwitterError, which its default ErrorService then replaces with a bare
// Error('Unknown error'), so the message is gone. That ErrorService isn't in
// rettiwt's public exports, so there's no safe way to wrap it; only the
// partial-data answer (the case measured on 12-24) reaches the gate.
const SEARCH_PATHS = ['search_timeline', 'search_by_raw_query'];
function createSearchGate() {
  const gate = {
    messages: [],
    suspendedMessage: null,
    closedMessage: null,
    record(data) {
      const errors = data && Array.isArray(data.errors) ? data.errors : [];
      for (const err of errors) {
        const full = String((err && err.message) || '');
        if (!full) continue;
        const msg = full.slice(0, 200);
        const fromSearch = Array.isArray(err.path) && err.path.some((p) => SEARCH_PATHS.includes(String(p)));
        if (full.includes(SUSPENDED_GATE) && !gate.suspendedMessage) gate.suspendedMessage = msg;
        if (fromSearch && /closed gate/i.test(full) && !gate.closedMessage) gate.closedMessage = msg;
        if (!gate.messages.includes(msg) && gate.messages.length < GATE_MAX_MESSAGES) gate.messages.push(msg);
      }
    },
    middleware(response) {
      try {
        gate.record(response && response.data);
      } catch { /* the check is extra */ }
    },
  };
  return gate;
}

// An error as one short line: its message, e.status and X's error codes from
// e.details. Never the headers or config (cookies).
function describeError(e) {
  const msg = String((e && e.message) || e || 'unknown error').slice(0, 200);
  const parts = [];
  const status = e && e.status;
  const details = e && Array.isArray(e.details) ? e.details : [];
  const codes = details.map((d) => d && d.code).filter((c) => c !== undefined && c !== null);
  // rettiwt's TwitterError says 500 when there was no answer at all (a
  // timeout, a refused connection), with an empty detail: that's no status.
  const answered = details.some((d) => d && ((d.code !== undefined && d.code !== null) || d.message));
  const realStatus = status && !(Number(status) === 500 && !answered);
  if (realStatus && !msg.includes(String(status))) parts.push(`HTTP ${status}`);
  if (codes.length > 0) parts.push(`X code${codes.length > 1 ? 's' : ''} ${codes.join(', ')}`);
  return parts.length > 0 ? `${msg}; ${parts.join('; ')}` : msg;
}

function withTimeout(op, ms, what) {
  let timer;
  const limit = new Promise((_, reject) => {
    const after = ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`;
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${after}`)), ms);
    // Not unref'd (tcs-workflows#411, found by the deploy kit's test run on the VPS): an unref'd timer let Node 22 on
    // Linux end the event loop while a call hung with no I/O handle open, so the timeout never fired. The finally()
    // below clears the timer as soon as the call settles, so it never keeps the process alive longer than `ms`.
  });
  return Promise.race([Promise.resolve().then(op), limit]).finally(() => clearTimeout(timer));
}

// The guest lookup's body, mapped. Tested 12-24: a suspended account gives
// { data: { user: { result: { __typename: "UserUnavailable", reason:
// "Suspended", message: "User is suspended" } } } }, a healthy one
// __typename "User", and a handle that doesn't exist { data: {} }.
function readGuestAnswer(body) {
  if (!body || typeof body !== 'object' || !body.data || typeof body.data !== 'object') {
    return { guest: 'error', error: "X's answer had no data" };
  }
  const result = body.data.user && body.data.user.result;
  if (!result) return { guest: 'not_found' };
  const type = String(result.__typename || '');
  if (type === 'User') return { guest: 'User' };
  if (type === 'UserUnavailable' && /^suspended$/i.test(String(result.reason || ''))) {
    return { guest: 'Suspended', message: String(result.message || '').slice(0, 200) || null };
  }
  const reason = result.reason ? ` (${String(result.reason).slice(0, 80)})` : '';
  return { guest: 'error', error: `unexpected answer: ${type || 'no type'}${reason}` };
}

// ACCOUNT_CHECK_V1 (tcs-workflows#411, 2026-12-24). Once per run, before the
// feeds: the burner's handle from its own session, then the same handle
// looked up as a guest (no apiKey), which is how X shows the account to
// everyone. On its read-only days a suspended account still reads its own
// details and timelines, so the guest view is what says "Suspended" (on its
// fully refused days X says code 64: see X_CODES_V1). `user.details(handle)` gives
// undefined for both suspended and missing accounts, so this uses the raw
// request and reads only its `.data` (headers and config carry cookies).
// guestSource: a guest client, or a function that makes one (main passes
// `() => new Rettiwt()`); none = no check. Never throws.
// options: timeoutMs per call; xCodes, the run's X_CODES_V1 collector (the own
// lookup's codes go in it; the guest's don't, it isn't our session);
// handleStore, { read(), write(handle) } for the last known handle (main
// passes fileHandleStore(HANDLE_PATH); none = no cache, as in the tests).
async function checkAccount(rettiwt, guestSource, { timeoutMs = ACCOUNT_CHECK_TIMEOUT_MS, xCodes = null, handleStore = null } = {}) {
  const acct = { handle: null, handle_cached: false, guest: 'skipped', guest_error: null, guest_message: null, own_error: null, why: null };
  if (!guestSource) {
    acct.why = 'no guest client';
    return acct;
  }
  const sessionId = sessionUserId(rettiwt);
  let cached = null;
  if (handleStore) {
    try {
      cached = parseHandleCache(await handleStore.read());
    } catch { /* no cache, then */ }
  }
  let ownId = null;
  try {
    const me = await withTimeout(() => rettiwt.user.details(), timeoutMs, 'its own account lookup');
    acct.handle = cleanHandle(me && me.userName);
    ownId = cleanUserId(me && me.id);
    if (!acct.handle) acct.own_error = 'no handle in the answer';
  } catch (e) {
    if (xCodes) xCodes.record(e);
    acct.own_error = describeError(e);
  }
  const whys = [];
  if (acct.own_error) whys.push(`its own account lookup failed: ${acct.own_error}`);
  // Written only when it changed, so most runs don't write at all.
  const entry = { handle: acct.handle, user_id: sessionId || ownId };
  if (acct.handle && entry.user_id && handleStore &&
      !(cached && cached.handle === entry.handle && cached.user_id === entry.user_id)) {
    try {
      await handleStore.write(JSON.stringify(entry));
    } catch { /* never fails the run */ }
  }
  // Only this key's own cached handle (see HANDLE_PATH).
  if (!acct.handle && cached && sessionId && cached.user_id === sessionId) {
    acct.handle = cached.handle;
    acct.handle_cached = true;
  }
  if (!acct.handle) {
    acct.why = whys.join('; ');
    return acct;
  }
  try {
    const res = await withTimeout(() => {
      const guest = typeof guestSource === 'function' ? guestSource() : guestSource;
      return guest.user.request('USER_DETAILS_BY_USERNAME', { id: acct.handle });
    }, timeoutMs, 'the guest lookup');
    const answer = readGuestAnswer(res ? res.data : undefined);
    acct.guest = answer.guest;
    if (answer.message) acct.guest_message = answer.message;
    if (answer.error) acct.guest_error = answer.error;
  } catch (e) {
    acct.guest = 'error';
    acct.guest_error = describeError(e);
  }
  if (acct.guest === 'not_found') whys.push(`@${acct.handle} was not found as guest`);
  if (acct.guest === 'error') whys.push(`the guest lookup failed: ${acct.guest_error}`);
  acct.why = whys.join('; ') || null;
  return acct;
}

// The run's account_state, account_reason and account_check. Precedence:
// suspended beats refused, refused beats unknown, and ok only when the guest
// check says User, the own lookup worked, no search gate closed and nothing
// was refused.
//   suspended = the guest says Suspended, search's gate, or X code 64.
//   refused = auth_failed (401/403 on search and the timeline), or X code 326
//     (locked) or 32/89/215 (the key is dead).
//   searchRefusedStatus = a 401/403 from search in this run;
//   searchRefusedTimelineRead = whether any feed's timeline read in this run.
//   timelineTweets = tweets this run still read from timelines (null: say nothing).
//   xCodes = the X error codes the run's session saw (X_CODES_V1).
function accountVerdict({ acct, gate, authFailed, searchRefusedStatus = null, searchRefusedTimelineRead = true, timelineTweets = null, xCodes = [] }) {
  const codes = [...new Set(xCodes)].sort((a, b) => a - b);
  const code64 = codes.includes(X_CODE_SUSPENDED);
  const locked = codes.includes(X_CODE_LOCKED);
  const deadKeyCode = X_CODES_DEAD_KEY.find((c) => codes.includes(c)) ?? null;
  const suspended = acct.guest === 'Suspended' || !!gate.suspendedMessage || code64;
  const gateClosed = !!(gate.suspendedMessage || gate.closedMessage);
  let state = 'unknown';
  if (acct.guest === 'User' && !acct.own_error && !gateClosed && !searchRefusedStatus) state = 'ok';
  if (authFailed || locked || deadKeyCode !== null) state = 'refused';
  if (suspended) state = 'suspended';

  let reason = null;
  if (state === 'suspended') {
    const who = acct.handle ? `X burner @${acct.handle}` : 'X burner';
    if (code64) {
      reason = `${who} is suspended: X says "${X_CODE_SUSPENDED_TEXT}" (code ${X_CODE_SUSPENDED}).`;
    } else {
      const evidence = acct.guest === 'Suspended'
        ? `X says "${acct.guest_message || 'Suspended'}"`
        : `X search turns it away as a suspended account: ${SUSPENDED_GATE}`;
      reason = `${who} is suspended (${evidence}).`;
    }
    reason += ` A new key won't help: make a new burner account. ${BURNER_DOCS}`;
    if (timelineTweets !== null) {
      reason += ` This run still got ${timelineTweets} tweet${timelineTweets === 1 ? '' : 's'} from timelines.`;
    }
  } else if (state === 'refused' && locked) {
    reason = `X refused the burner's session: the account is locked (X code ${X_CODE_LOCKED}). ` +
      `Chris unlocks it in the browser, or makes a new account: ${BURNER_DOCS}`;
  } else if (state === 'refused' && deadKeyCode !== null) {
    reason = `X refused the burner's session: the key is dead (X code ${deadKeyCode}, bad or expired authentication). ` +
      `Run rettiwt_probe.js, then a new key or a new account: ${BURNER_DOCS}`;
  } else if (state === 'refused') {
    reason = "X refused the burner's session (401/403) on search and the timeline: the key is dead or the account is locked. " +
      `Run rettiwt_probe.js, then a new key or a new account: ${BURNER_DOCS}`;
  } else if (state === 'unknown') {
    const whys = [];
    if (acct.why) whys.push(acct.why);
    if (gateClosed) whys.push(`X search said: ${gate.closedMessage}`);
    if (searchRefusedStatus) {
      whys.push(`X search refused the session (HTTP ${searchRefusedStatus})` +
        (searchRefusedTimelineRead ? '; the timelines read' : '') +
        (acct.guest === 'User' ? (searchRefusedTimelineRead ? ' and' : ';') + ' the public profile looks normal' : ''));
    }
    reason = `Couldn't check the X burner's account (${whys.join('; ') || 'no clear answer'}).`;
  }

  const check = { guest: acct.guest };
  if (acct.handle_cached) check.handle_cached = true;
  if (acct.guest_error) check.guest_error = acct.guest_error;
  if (acct.own_error) check.own_error = acct.own_error;
  if (codes.length > 0) check.x_codes = codes;
  if (gate.suspendedMessage || gate.closedMessage) check.search_gate = gate.suspendedMessage || gate.closedMessage;
  if (gate.messages.length > 0) check.x_errors = [...gate.messages];
  return { state, reason, handle: acct.handle, check };
}

// ─────────────────────────────────────────────────────────────────
// Markdown formatting (matches existing per-feed format)
// ─────────────────────────────────────────────────────────────────

function formatDate(iso) {
  if (!iso) return 'Unknown Date';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Unknown Date';
  return d.toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'UTC',
  }) + ' UTC';
}

function tweetMediaUrls(tweet) {
  const urls = new Set();
  const media = tweet.media || [];
  for (const m of media) {
    // Rettiwt's TweetMedia: { type, url, thumbnailUrl? }
    if (m.url) urls.add(m.url);
    if (m.thumbnailUrl) urls.add(m.thumbnailUrl);
  }
  return Array.from(urls);
}

function decodeEntities(s) {
  if (!s) return s;
  return String(s)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function tweetWordCount(t) {
  const text = (t.fullText || '').trim();
  if (!text) return 0;
  return text.split(/\s+/).filter(Boolean).length;
}

// coverage (optional): { partial, coveredSince } from the timeline fallback.
// When the fallback stopped before the start of the window, say how far back
// it read, so the writer doesn't take "no tweets" or a short list as the
// whole window.
function buildFeedMarkdown(feed, tweets, coverage = null) {
  const desc = feed.source_description ? ` — ${feed.source_description}` : '';
  let md = `### ${feed.display_name}${desc} (Past Week)\n\n`;
  if (feed.header_note) {
    // Render as a blockquote so the LLM treats it as authoritative guidance
    // rather than article body text.
    const lines = String(feed.header_note).split('\n').map(l => `> ${l}`).join('\n');
    md += lines + '\n\n';
  }
  const partialSince = coverage && coverage.partial && coverage.coveredSince ? formatDate(coverage.coveredSince) : null;
  if (partialSince) {
    md += `> Coverage note: X search was unavailable, so these posts come from the account's timeline, which was only read back to ${partialSince}. Posts before then are not listed.\n\n`;
  }
  if (tweets.length === 0) {
    md += partialSince
      ? `No tweets from ${feed.display_name} since ${partialSince}.\n`
      : `No tweets from ${feed.display_name} in the past week.\n`;
    return md;
  }

  for (const t of tweets) {
    md += `#### Tweet from ${formatDate(t.createdAt)}\n\n`;
    md += `**Summary:** ${decodeEntities(t.fullText) || 'No text available'}\n\n`;

    const mediaUrls = tweetMediaUrls(t);
    if (mediaUrls.length > 0) {
      md += '**Media Images:**\n';
      mediaUrls.forEach((u, i) => {
        md += `- Image ${i + 1}: ${u}\n`;
      });
      md += '\n';
    }

    md += `**Source URL:** [View Tweet](https://x.com/${feed.username}/status/${t.id})\n\n---\n\n`;
  }
  return md;
}

// ─────────────────────────────────────────────────────────────────
// File-mode output helpers
// ─────────────────────────────────────────────────────────────────

function runDirFor(runId) {
  return `/opt/tcs/n8n/local_files/scraper-runs/${runId}`;
}

function writeFeedFile(runId, key, markdown) {
  const dir = runDirFor(runId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const path = `${dir}/article-tweets-${key}.md`;
  writeFileSync(path, markdown, 'utf-8');
  return path;
}

// ─────────────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────────────

async function main() {
  const cfg = parseInput();
  const apiKey = loadApiKey();

  // SEARCH_GATE_V1 (tcs-workflows#411): the session client hands every
  // successful answer to the gate, which keeps X's error messages.
  const gate = createSearchGate();
  let rettiwt;
  try {
    rettiwt = new Rettiwt({ apiKey, responseMiddleware: gate.middleware });
  } catch (e) {
    // apiKey malformed or rejected at construction time — burner is dead.
    const out = {
      run_id: cfg.run_id || null,
      since_days: cfg.since_days,
      feed_count: 0,
      auth_failed: true,
      suspected_auth_issue: false,
      error_count: 1,
      error: `Rettiwt init failed: ${e.message}`,
      // tcs-workflows#411, additive. No call was made, so X wasn't asked.
      account_state: 'refused',
      account_handle: null,
      account_reason: `Rettiwt couldn't start with the burner's apiKey (${String(e.message).slice(0, 200)}): the key is broken. ` +
        `Run rettiwt_probe.js, then a new key or a new account: ${BURNER_DOCS}`,
      account_check: { guest: 'skipped' },
      feeds: [],
    };
    process.stdout.write(JSON.stringify(out));
    return;
  }

  // ACCOUNT_CHECK_V1 (tcs-workflows#411): the guest client is made inside the
  // check, so a failure there only makes the account state unknown.
  const out = await runFeeds(rettiwt, cfg, {
    gate,
    guest: makeGuestClient,
    handleStore: fileHandleStore(HANDLE_PATH),
  });
  const results = out.feeds;
  const fileMode = !!cfg.run_id;
  const authFailed = out.auth_failed;

  // Upsert per-feed BAI entries into the run's shared index.json so
  // downstream parsing + the read_article tool both work uniformly
  // alongside Pattern A articles, events, and SD.
  if (fileMode && !authFailed) {
    const baiEntries = results
      .filter(r => r.key && !r.error)
      .map(r => ({
        index: `tweets-${r.key}`,
        title: `${r.tweet_count} tweet${r.tweet_count === 1 ? '' : 's'} (Past Week)`,
        url: '',
        date: '',
        thumbnail: '',
        images: [],
        source: `X — ${r.display_name}${r.source_description ? ' (' + r.source_description + ')' : ''}`,
        word_count: r.word_count || 0,
        character_count: 0,
        has_content: (r.tweet_count || 0) > 0,
        content_file: r.content_file || null,
        scrape_path: 'twitter',
        category: 'context',
        username: r.username,
        key: r.key,
        display_name: r.display_name,
        source_description: r.source_description || null,
        tweet_count: r.tweet_count,
      }));
    if (baiEntries.length > 0) {
      const b64 = Buffer.from(JSON.stringify(baiEntries)).toString('base64');
      try {
        const stdout = execFileSync('python3', [
          '/opt/tcs/scripts/append_to_index.py',
          String(cfg.run_id),
          b64,
        ], { encoding: 'utf-8' });
        out.index = JSON.parse(stdout);
      } catch (e) {
        out.index_error = `append_to_index failed: ${e.message}`;
      }
    }
  }

  process.stdout.write(JSON.stringify(out));
}

// Scrapes every feed and builds the stdout object (everything but the index
// upsert). Split out of main() so the tests can drive it with a fake client.
// opts (tcs-workflows#411, all optional):
//   gate:  the createSearchGate() whose middleware the session client was
//          built with (none = a fresh one that only sees thrown gate errors);
//   guest: a guest client, or a function that makes one, for ACCOUNT_CHECK_V1
//          (none = the account check is skipped, as in the older tests);
//   accountCheckTimeoutMs: per account-check call;
//   handleStore: { read(), write(handle) } for the last known handle (main
//          passes the .burner-handle file; none = no cache, nothing written);
//   xCodes: a createXCodes() collector (none = a fresh one).
async function runFeeds(rettiwt, cfg, opts = {}) {
  const startDate = new Date(Date.now() - cfg.since_days * 24 * 60 * 60 * 1000);
  const fileMode = !!cfg.run_id;
  const gate = opts.gate || createSearchGate();
  // X_CODES_V1 (tcs-workflows#411): every session error's X codes, run-wide.
  const xCodes = opts.xCodes || createXCodes();
  const ctx = { searchDown: false, searchError: null, searchRefused: null, gate, xCodes };

  // ACCOUNT_CHECK_V1 (tcs-workflows#411): once, before the feeds. It never
  // throws and never stops them being read.
  let acct;
  try {
    acct = await checkAccount(rettiwt, opts.guest, {
      timeoutMs: opts.accountCheckTimeoutMs,
      xCodes,
      handleStore: opts.handleStore || null,
    });
  } catch (e) {
    acct = { handle: null, handle_cached: false, guest: 'error', guest_error: describeError(e), guest_message: null, own_error: null, why: `the account check failed: ${describeError(e)}` };
  }

  const results = [];
  for (const feed of cfg.feeds) {
    if (!feed.username || !feed.key || !feed.display_name) {
      results.push({
        username: feed.username || null,
        key: feed.key || null,
        display_name: feed.display_name || null,
        tweet_count: 0,
        error: 'Missing username/key/display_name',
      });
      continue;
    }

    const scraped = await scrapeFeed(rettiwt, feed, startDate, cfg.max_per_feed, ctx);
    const { tweets, error } = scraped;
    const markdownField = `markdown_${feed.key}_tweets`;
    const markdown = buildFeedMarkdown(feed, tweets, {
      partial: scraped.coverage_partial === true,
      coveredSince: scraped.covered_since || null,
    });
    const wordCount = tweets.reduce((s, t) => s + tweetWordCount(t), 0);

    const entry = {
      username: feed.username,
      key: feed.key,
      display_name: feed.display_name,
      source_description: feed.source_description || null,
      tweet_count: tweets.length,
      word_count: wordCount,
      markdown_field: markdownField,
      error,
      // tcs-workflows#296, additive: how this feed was read.
      via: scraped.via || 'search',
    };
    if (entry.via === 'timeline') {
      entry.timeline_pages = scraped.timeline_pages ?? null;
      entry.coverage_partial = scraped.coverage_partial === true;
      entry.covered_since = scraped.covered_since || null;
    }
    if (scraped.search_empty) entry.search_empty = true;
    // tcs-workflows#411, additive: search said 401/403 and the timeline read.
    if (scraped.search_refused) {
      entry.search_refused = true;
      entry.search_refused_status = scraped.search_refused_status ?? null;
    }
    if ('timeline_checked' in scraped) entry.timeline_checked = scraped.timeline_checked;
    if (scraped.timeline_check_error) entry.timeline_check_error = scraped.timeline_check_error;

    // Always include markdown inline so n8n can use it directly without a
    // separate file read. In file mode we also write it to disk for the
    // agent's read tool.
    entry.markdown = markdown;
    if (fileMode) {
      entry.content_file = writeFeedFile(cfg.run_id, feed.key, markdown);
    }

    results.push(entry);
  }

  // Burned-account / soft-ban detection.
  // Hard signal: any feed got 401/403 -> apiKey is dead.
  // Soft signal: half or more of the feeds errored after retries.
  //
  // tcs-workflows#104 — this used to be `errCount >= 3`, an absolute count
  // written when the feed list was ~10 accounts, where "3 of 10 failed" is a
  // real signal. That assumption stopped holding as lists shrank (tcs-docs#14
  // trimmed NASA 10 -> 7) and broke outright for the single-feed NASAAdmin
  // pipe (tcs-docs#11): Daily Broadcast runs ONE feed, so `>= 3` was
  // unreachable and on 2026-09-26 this reported suspected_auth_issue:false
  // while 100% of feeds were failing. The whole point of the flag is to fire
  // in exactly that situation.
  //
  // A ratio holds at any list size: 1/1, 2/3 and 5/10 all trip; 1/10 does not.
  // The `errCount >= 1` floor is what stops a zero-feed run (0/0 -> ratio 0,
  // but be explicit) from being read as a failure.
  const authFailed = results.some(r =>
    typeof r.error === 'string' && /401|403|unauthorized|forbidden/i.test(r.error)
  );
  const errCount = results.filter(r => r.error).length;
  const errRatio = results.length > 0 ? errCount / results.length : 0;
  // OR, not replace: the ratio adds coverage for short lists, it must not
  // REMOVE coverage for long ones. 3-of-10 tripped the original rule and
  // still should; a pure ratio would have quietly desensitised big lists
  // while fixing small ones.
  const suspectedAuthIssue =
    !authFailed && (errCount >= 3 || (errCount >= 1 && errRatio >= 0.5));

  const out = {
    run_id: cfg.run_id || null,
    since_days: cfg.since_days,
    feed_count: results.length,
    auth_failed: authFailed,
    suspected_auth_issue: suspectedAuthIssue,
    error_count: errCount,
    // tcs-workflows#105: downstream reports "N/M feeds errored" rather than
    // asserting a cause it cannot know. Additive - nothing reads it yet.
    error_ratio: Number(errRatio.toFixed(3)),
    // tcs-workflows#296, additive: search failed in this run and the feeds
    // after it were read from timelines. The Healthcheck shows it as yellow.
    search_down: ctx.searchDown,
    search_error: ctx.searchError,
    timeline_feeds: results.filter(r => r.via === 'timeline').length,
    feeds: results,
    index: null,
  };

  // tcs-workflows#411, additive: what state the burner account is in, and
  // what to do about it. auth_failed keeps its meaning: a suspended burner
  // whose timelines read does not set it (the blogs drop every tweet on it).
  try {
    // ctx.searchRefused: search said 401/403 in this run, whether or not that
    // feed's timeline then read (tcs-workflows#411 review).
    const refusedFeed = results.find(r => r.search_refused);
    const verdict = accountVerdict({
      acct,
      gate,
      authFailed,
      searchRefusedStatus: ctx.searchRefused || (refusedFeed ? (refusedFeed.search_refused_status || '401/403') : null),
      searchRefusedTimelineRead: results.some(r => r.via === 'timeline' && !r.error),
      xCodes: xCodes.list(),
      timelineTweets: results
        .filter(r => r.via === 'timeline' && !r.error)
        .reduce((s, r) => s + (r.tweet_count || 0), 0),
    });
    out.account_state = verdict.state;
    out.account_handle = verdict.handle;
    out.account_reason = verdict.reason;
    out.account_check = verdict.check;
  } catch (e) {
    out.account_state = 'unknown';
    out.account_handle = acct.handle || null;
    out.account_reason = `Couldn't check the X burner's account (${describeError(e)}).`;
    out.account_check = { guest: acct.guest || 'error' };
  }
  return out;
}

export {
  compileAnyWords,
  timelineFallback,
  scrapeFeed,
  buildFeedMarkdown,
  runFeeds,
  createSearchGate,
  checkAccount,
  readGuestAnswer,
  accountVerdict,
  createXCodes,
  fileHandleStore,
  HANDLE_PATH,
  ACCOUNT_CHECK_TIMEOUT_MS,
  makeGuestClient,
  sessionUserId,
  PAGE_SIZE,
  TIMELINE_MAX_PAGES,
  BURNER_DOCS,
};

// Run only as a script (`node x_scraper.js <b64>`), not when the tests import it.
function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}
if (isMainModule()) {
  main().catch((e) => {
    console.log(JSON.stringify({ error: `Top-level: ${e.message}`, stack: e.stack }));
    process.exit(1);
  });
}
