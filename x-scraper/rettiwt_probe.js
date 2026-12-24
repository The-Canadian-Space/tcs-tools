#!/usr/bin/env node
/**
 * Rettiwt burner-account diagnostic — v3 (tcs-workflows#296, 2026-11-21).
 *
 * Tries each call the X scraper depends on and prints one line per call:
 * ok + a small summary, or the error chain (name, message, code, HTTP status,
 * method, URL, the first 300 characters of the body). Read-only.
 *
 * v3: also probes search (what x_scraper.js tries first) and
 * UserTweetsAndReplies (its fallback since #296); looks up the NASAAdmin id
 * instead of hardcoding it (the old id had become another account); never
 * prints response headers, which can carry cookies.
 *
 * v4 (tcs-workflows#411, 2026-12-24): the first line is a verdict,
 * `account: suspended|ok|unknown|refused`, from the same checks x_scraper.js
 * runs: the burner's own handle looked up as a guest (ACCOUNT_CHECK_V1) and
 * the error X puts next to search's answer (SEARCH_GATE_V1). A from:NASA
 * search with 0 tweets in 3 days now counts as a failure: NASA posts daily,
 * and our suspended burner got exactly that answer. X's error codes count as
 * in the scraper (X_CODES_V1): 64 on any call = suspended, 326 = locked,
 * 32/89/215 = dead key (both refused). When X refuses even the own-account
 * lookup, the handle comes from the scraper's .burner-handle (read only).
 *
 * How to read it:
 *   - account: suspended                             -> make a new burner
 *     account; a new key won't help
 *   - account: refused (search and the timeline 401/403) -> the key is dead or
 *     the account is locked: a new key, then a new account
 *   - every call FAILS, the own-account one too      -> the burner session (auth)
 *   - only search fails, the timelines work          -> X search is down; the
 *     scraper falls back to timelines (#296), the Healthcheck shows yellow
 *   - only some calls fail with 404                  -> X retired those
 *     operations: check `npm view rettiwt-api version` for a fix
 */
import { Rettiwt, TweetFilter } from 'rettiwt-api';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSearchGate, checkAccount, accountVerdict, createXCodes, fileHandleStore, HANDLE_PATH, makeGuestClient,
} from './x_scraper.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const AUTH_PATH = join(__dirname, '.rettiwt-auth');

const ACCOUNT = 'NASAAdmin';
const TWEET_ID = '2079372476409082042';

// X_CODES_V1 (tcs-workflows#411): the X error codes of every failed call,
// classified as in x_scraper.js (64 = suspended, 326 = locked, 32/89/215 =
// dead key). At 14:21Z on 12-24 every call of the suspended burner got 403
// with code 64.
const xCodes = createXCodes();

function walkError(e) {
  const chain = [];
  let cur = e;
  let depth = 0;
  while (cur && depth < 6) {
    const node = { name: cur.name, message: cur.message, code: cur.code };
    // rettiwt's own errors carry the HTTP status and X's codes here (tcs-workflows#411).
    if (typeof cur.status === 'number') node.status = cur.status;
    if (Array.isArray(cur.details)) {
      const codes = cur.details.map((d) => d && d.code).filter((c) => c !== undefined && c !== null);
      if (codes.length > 0) node.x_codes = codes;
    }
    if (cur.response) {
      node.response = {
        status: cur.response.status,
        statusText: cur.response.statusText,
        data: (() => {
          try {
            if (typeof cur.response.data === 'string') return cur.response.data.slice(0, 300);
            return JSON.stringify(cur.response.data).slice(0, 300);
          } catch { return '<unserializable>'; }
        })(),
      };
    }
    if (cur.config) node.request = { method: cur.config.method, url: String(cur.config.url || '').slice(0, 200) };
    if (cur.request && !cur.response) node.transport = 'request-made-no-response';
    chain.push(node);
    cur = cur.cause;
    depth++;
  }
  return chain;
}

function summarize(result) {
  if (result === null || result === undefined) return { type: 'nullish' };
  if (Array.isArray(result)) return { type: 'array', length: result.length };
  if (result.list) return { type: 'CursoredData', list_length: result.list.length, has_next: Boolean(result.next) };
  if (result.id && result.userName) return { type: 'User', id: result.id, userName: result.userName };
  if (result.id && result.fullText !== undefined) return { type: 'Tweet', id: result.id };
  return { type: 'other', keys: Object.keys(result).slice(0, 10) };
}

async function probe(label, op) {
  const start = Date.now();
  try {
    const result = await op();
    return { label, ok: true, ms: Date.now() - start, summary: summarize(result), result };
  } catch (e) {
    xCodes.record(e);
    return { label, ok: false, ms: Date.now() - start, errorChain: walkError(e) };
  }
}

// The 401/403 a failed probe got (from its status or its messages), else null.
function refusedStatus(r) {
  if (!r || r.ok) return null;
  for (const n of r.errorChain || []) {
    for (const s of [n.status, n.response && n.response.status]) if (s === 401 || s === 403) return s;
    const msg = String(n.message || '');
    const m = msg.match(/\b(401|403)\b/);
    if (m) return Number(m[1]);
    if (/unauthorized/i.test(msg)) return 401;
    if (/forbidden/i.test(msg)) return 403;
  }
  return null;
}

async function main() {
  const apiKey = readFileSync(AUTH_PATH, 'utf-8').trim();
  // SEARCH_GATE_V1 (tcs-workflows#411): keeps the errors X sends next to a
  // partial answer, which rettiwt drops. Reads only response.data.
  const gate = createSearchGate();
  const rettiwt = new Rettiwt({ apiKey, responseMiddleware: gate.middleware });
  const results = [];

  const user = await probe(`user.details("${ACCOUNT}")`, () => rettiwt.user.details(ACCOUNT));
  results.push(user);
  const id = user.ok && user.result ? user.result.id : null;
  let replies = null;
  if (id) {
    results.push(await probe('user.timeline(id) [UserTweets]', () => rettiwt.user.timeline(id, 10)));
    replies = await probe('user.replies(id) [UserTweetsAndReplies, the #296 fallback]', () => rettiwt.user.replies(id, 10));
    results.push(replies);
  }
  const filter = new TweetFilter({ fromUsers: ['NASA'], startDate: new Date(Date.now() - 3 * 86400 * 1000) });
  const search = await probe('tweet.search(from:NASA, 3 days) [what x_scraper.js tries first]', async () => {
    const r = await rettiwt.tweet.search(filter, 5);
    // tcs-workflows#411: NASA posts every day. 0 tweets is what the
    // suspended burner got (HTTP 200, the gate error dropped by rettiwt).
    if (!r || !Array.isArray(r.list) || r.list.length === 0) {
      throw new Error('0 tweets from:NASA in 3 days: search is not working for this account');
    }
    return r;
  });
  results.push(search);
  results.push(await probe(`tweet.details(${TWEET_ID})`, () => rettiwt.tweet.details(TWEET_ID)));
  results.push(await probe('user.details() OWN', () => rettiwt.user.details()));

  // ACCOUNT_CHECK_V1 (tcs-workflows#411): our own handle, looked up as a guest.
  // When X refuses even the own lookup, the scraper's last known handle
  // (.burner-handle) stands in. The probe only reads that file.
  // The guest client has rettiwt's own request timeout, as in x_scraper.js.
  const handleFile = fileHandleStore(HANDLE_PATH);
  const acct = await checkAccount(rettiwt, makeGuestClient, {
    xCodes,
    handleStore: { read: () => handleFile.read(), write: () => {} },
  });
  const guestSummary = { handle: acct.handle, guest: acct.guest };
  if (acct.handle_cached) guestSummary.handle_cached = true;
  if (acct.guest_error) guestSummary.guest_error = acct.guest_error;
  if (acct.own_error) guestSummary.own_error = acct.own_error;
  results.push({ label: 'guest USER_DETAILS_BY_USERNAME(own handle) [the #411 account check]', ok: acct.guest === 'User', summary: guestSummary });

  // refused, as in x_scraper.js: 401/403 on search and on the timeline (or
  // on the account lookup the timeline needs, when that failed first).
  const searchRefused = refusedStatus(search);
  const timelineRefused = refusedStatus(replies || user);
  const verdict = accountVerdict({
    acct,
    gate,
    authFailed: searchRefused !== null && timelineRefused !== null,
    searchRefusedStatus: searchRefused,
    xCodes: xCodes.list(),
  });
  let state = verdict.state;
  let reason = verdict.reason;
  // ok also needs search to find NASA's tweets.
  if (state === 'ok' && !search.ok) {
    state = 'unknown';
    const why = (search.errorChain && search.errorChain[0] && search.errorChain[0].message) || 'no answer';
    reason = `Couldn't check the X burner's account (search failed: ${String(why).slice(0, 200)}).`;
  }

  for (const r of results) delete r.result;
  console.log(`account: ${state}`);
  console.log(JSON.stringify({
    probed_at: new Date().toISOString(),
    account_state: state,
    account_handle: acct.handle,
    account_reason: reason,
    account_check: verdict.check,
    results,
  }, null, 2));
}

main().catch((e) => {
  console.log('account: unknown');
  console.log(JSON.stringify({ fatal: e.message, chain: walkError(e) }, null, 2));
  process.exit(1);
});
