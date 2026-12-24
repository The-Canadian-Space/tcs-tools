// Tests for x_scraper.js (tcs-workflows#296: the timeline fallback; #318: every tweet in the window, up to max_per_feed;
// #411: the account check, the search gate and 401/403 from search). No network: a fake client stands in for
// rettiwt-api. Run next to an installed rettiwt-api (x_scraper.js imports it):
//   node --test x_scraper.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Rettiwt } from 'rettiwt-api';
import {
  compileAnyWords,
  runFeeds,
  buildFeedMarkdown,
  createSearchGate,
  readGuestAnswer,
  accountVerdict,
  createXCodes,
  fileHandleStore,
  makeGuestClient,
  sessionUserId,
  ACCOUNT_CHECK_TIMEOUT_MS,
  PAGE_SIZE,
  TIMELINE_MAX_PAGES,
  BURNER_DOCS,
} from './x_scraper.js';

const HOUR = 3600 * 1000;
const ago = (hours) => new Date(Date.now() - hours * HOUR).toISOString();
const ACC = { id: '100', userName: 'Acct' };
const OTHER = { id: '200', userName: 'Someone' };
let seq = 0;
const tw = (hours, extra = {}) => ({
  id: String(++seq),
  createdAt: ago(hours),
  tweetBy: ACC,
  fullText: `post ${seq}`,
  media: [],
  ...extra,
});

// A fake rettiwt: search() is a function or an Error to throw; pages = the timeline pages, page i has cursor `c<i+1>`.
// me (#411) = what user.details() with no handle gives: an object, an Error to throw, or a function to call.
// detailsError (#411) = an Error every user.details(<handle>) throws; a users entry that is an Error is thrown too.
// userId (#411) = the session's own id, as rettiwt keeps it in user.config.userId.
function fake({ search, users = { Acct: ACC, Other2: { id: '300', userName: 'Other2' } }, pages = {}, repliesError, me, detailsError, userId } = {}) {
  const calls = { search: 0, details: 0, replies: 0, cursors: [] };
  return {
    calls,
    tweet: {
      search: async (filter, count, cursor) => {
        calls.search++;
        if (search instanceof Error) throw search;
        return search(filter, count, cursor);
      },
    },
    user: {
      config: { userId },
      details: async (name) => {
        calls.details++;
        if (name === undefined && me !== undefined) {
          if (me instanceof Error) throw me;
          return typeof me === 'function' ? me() : me;
        }
        if (name !== undefined && detailsError) throw detailsError;
        if (users[name] instanceof Error) throw users[name];
        return users[name] || null;
      },
      replies: async (id, count, cursor) => {
        calls.replies++;
        calls.cursors.push(cursor ?? null);
        if (repliesError) throw repliesError;
        const list = pages[id] || [];
        const i = cursor ? Number(String(cursor).slice(1)) : 0;
        const page = list[i] || [];
        return { list: page, next: i + 1 < list.length ? `c${i + 1}` : '' };
      },
    },
  };
}
const feedOf = (extra = {}) => ({ username: 'Acct', display_name: 'Account', key: 'acct', ...extra });
const cfgOf = (feeds, extra = {}) => ({ feeds, since_days: 7, max_per_feed: 200, ...extra });
// Not one of the transient messages, so the search retries don't sleep in tests.
const SEARCH_DOWN = new Error('Request failed with status code 400');

test('compileAnyWords: words and phrases stand alone, any case, with # @ and punctuation around them', () => {
  const re = compileAnyWords(['spacex', 'super heavy', 'IFT-12']);
  for (const s of ['SpaceX launches', '#SpaceX', 'thanks @SpaceX!', 'see spacex.com', 'Super  Heavy booster', 'IFT-12 soon', '(spacex)']) {
    assert.ok(re.test(s), s);
  }
  for (const s of ['spacexplorer', 'superheavy', 'xspacex', 'IFT-123']) assert.ok(!re.test(s), s);
  assert.equal(compileAnyWords([]), null);
  assert.equal(compileAnyWords(undefined), null);
  assert.equal(compileAnyWords(['', '  ']), null);
  assert.ok(compileAnyWords(['a+b']).test('try a+b now'), 'regex characters are escaped');
});

test('search works: feed read by search, timeline never called, old fields kept', async () => {
  const t1 = tw(2);
  const rt = fake({ search: async () => ({ list: [t1], next: '' }) });
  const out = await runFeeds(rt, cfgOf([feedOf()]));
  assert.equal(rt.calls.replies, 0);
  assert.equal(rt.calls.details, 0);
  for (const k of ['run_id', 'since_days', 'feed_count', 'auth_failed', 'suspected_auth_issue', 'error_count', 'error_ratio', 'feeds', 'index']) {
    assert.ok(k in out, `top-level ${k}`);
  }
  assert.equal(out.search_down, false);
  assert.equal(out.search_error, null);
  assert.equal(out.timeline_feeds, 0);
  const f = out.feeds[0];
  assert.equal(f.via, 'search');
  assert.equal(f.error, null);
  assert.equal(f.tweet_count, 1);
  assert.ok(!('coverage_partial' in f));
  for (const k of ['username', 'key', 'display_name', 'source_description', 'tweet_count', 'word_count', 'markdown_field', 'error', 'markdown']) {
    assert.ok(k in f, `feed ${k}`);
  }
});

test('search 404 (the 11-21 failure): the timeline is read with the search rules', async () => {
  const pinnedOld = tw(24 * 20); // pinned, 20 days old, first on page 1
  const own1 = tw(1);
  const retweet = tw(2, { retweetedTweet: { id: 'x' } });
  const parent = tw(3, { tweetBy: OTHER }); // the post being replied to
  const reply = tw(3.5, { replyTo: parent.id, fullText: '@Someone yes, on schedule' });
  const selfThread = tw(4, { replyTo: own1.id, fullText: 'and part two' });
  const own2 = tw(30);
  const old = tw(24 * 8); // outside the 7-day window, on page 2
  const rt = fake({
    search: new Error('Request failed with status code 404'),
    pages: { 100: [[pinnedOld, own1, retweet, parent, reply, selfThread], [own2, old]] },
  });
  const out = await runFeeds(rt, cfgOf([feedOf()]));
  const f = out.feeds[0];
  assert.equal(f.error, null);
  assert.equal(f.via, 'timeline');
  assert.equal(f.coverage_partial, false);
  assert.equal(f.covered_since, null);
  assert.equal(f.timeline_pages, 2);
  assert.equal(out.search_down, true);
  assert.match(out.search_error, /^Search failed on page 1: .*404/);
  assert.equal(out.timeline_feeds, 1);
  assert.equal(out.error_count, 0);
  assert.equal(out.suspected_auth_issue, false);
  assert.equal(out.auth_failed, false);
  // newest first; no retweet, no other author, no old posts; replies kept (exclude_replies is off)
  const ids = f.markdown.match(/status\/(\d+)\)/g).map((s) => s.replace(/\D/g, ''));
  assert.deepEqual(ids, [own1.id, reply.id, selfThread.id, own2.id]);
  assert.equal(f.tweet_count, 4);
  assert.ok(!f.markdown.includes('Coverage note'));
});

test('search answers an empty success but the timeline has posts (seen 11-21): the timeline wins, later feeds skip search', async () => {
  const rt = fake({
    search: async () => ({ list: [], next: '' }),
    users: { Acct: ACC, Two: { id: '300', userName: 'Two' } },
    pages: { 100: [[tw(1), tw(2)]], 300: [[tw(3, { tweetBy: { id: '300', userName: 'Two' } })]] },
  });
  const out = await runFeeds(rt, cfgOf([feedOf(), { username: 'Two', display_name: 'Two', key: 'two' }]));
  const [a, b] = out.feeds;
  assert.equal(a.via, 'timeline');
  assert.equal(a.search_empty, true);
  assert.equal(a.tweet_count, 2);
  assert.equal(b.via, 'timeline');
  assert.equal(rt.calls.search, 1, 'the second feed skips search');
  assert.equal(out.search_down, true);
  assert.match(out.search_error, /^Search returned no tweets for @Acct; its timeline has 2$/);
  assert.equal(out.error_count, 0);
});

test('search empty and the timeline empty too: search\'s answer stands', async () => {
  const rt = fake({ search: async () => ({ list: [], next: '' }), pages: { 100: [[tw(24 * 9)]] } });
  const out = await runFeeds(rt, cfgOf([feedOf()]));
  const f = out.feeds[0];
  assert.equal(f.via, 'search');
  assert.equal(f.timeline_checked, true);
  assert.equal(f.tweet_count, 0);
  assert.equal(out.search_down, false);
  assert.equal(out.search_error, null);
  assert.match(f.markdown, /No tweets from Account in the past week\./);
});

test('search empty and the timeline check fails: search\'s answer stands, the reason is kept', async () => {
  const rt = fake({ search: async () => ({ list: [], next: '' }), users: {} });
  const out = await runFeeds(rt, cfgOf([feedOf()]));
  const f = out.feeds[0];
  assert.equal(f.via, 'search');
  assert.equal(f.error, null);
  assert.equal(f.timeline_checked, false);
  assert.match(f.timeline_check_error, /account @Acct not found/);
  assert.equal(out.error_count, 0);
});

test('a retweet rettiwt did not link (text "RT @...") is still dropped', async () => {
  const unlinked = tw(1, { fullText: 'RT @NASA: Liftoff! The crew is on its way' });
  const own = tw(2, { fullText: 'Great day. RT @NASA: is how people used to quote' });
  const rt = fake({ search: SEARCH_DOWN, pages: { 100: [[unlinked, own]] } });
  const out = await runFeeds(rt, cfgOf([feedOf()]));
  assert.equal(out.feeds[0].tweet_count, 1);
  assert.ok(!out.feeds[0].markdown.includes('Liftoff'));
});

test('exclude_replies drops replies to others but keeps self-threads, as the search path does', async () => {
  const own1 = tw(1);
  const reply = tw(2, { replyTo: 'p', fullText: '@Someone thanks' });
  const selfThread = tw(3, { replyTo: own1.id, fullText: 'part two' });
  const rt = fake({ search: SEARCH_DOWN, pages: { 100: [[own1, reply, selfThread]] } });
  const out = await runFeeds(rt, cfgOf([feedOf({ exclude_replies: true })]));
  assert.equal(out.feeds[0].tweet_count, 2);
  assert.ok(!out.feeds[0].markdown.includes('@Someone thanks'));
});

test('any_words filters the timeline like search did', async () => {
  const a = tw(1, { fullText: 'Starship flight 12 is next week' });
  const b = tw(2, { fullText: 'Lunch was great' });
  const c = tw(3, { fullText: 'Watch the #Falcon9 launch' });
  const rt = fake({ search: SEARCH_DOWN, pages: { 100: [[a, b, c]] } });
  const out = await runFeeds(rt, cfgOf([feedOf({ any_words: ['starship', 'falcon9'] })]));
  assert.equal(out.feeds[0].tweet_count, 2);
  assert.ok(!out.feeds[0].markdown.includes('Lunch'));
});

test('every tweet in the window, across pages, newest first, up to max_per_feed (#318)', async () => {
  const page1 = Array.from({ length: 15 }, (_, i) => tw(1 + i));
  const page2 = Array.from({ length: 15 }, (_, i) => tw(20 + i));
  const rt = fake({ search: SEARCH_DOWN, pages: { 100: [page1, page2, [tw(40)]] } });
  const out = await runFeeds(rt, cfgOf([feedOf()]));
  const f = out.feeds[0];
  assert.equal(f.tweet_count, 31, 'all 31, not the old 20');
  assert.equal(f.timeline_pages, 3);
  assert.equal(f.coverage_partial, false);
  const ids = f.markdown.match(/status\/(\d+)\)/g).map((s) => Number(s.replace(/\D/g, '')));
  assert.deepEqual(ids, [...ids].sort((x, y) => x - y), 'newest first');
  assert.equal(ids[0], Number(page1[0].id));
});

test('max_per_feed above PAGE_SIZE caps the timeline, and the read stops once it has them (#318)', async () => {
  const pages = Array.from({ length: 3 }, (_, p) => Array.from({ length: 15 }, (_, i) => tw(p * 15 + i + 1)));
  const rt = fake({ search: SEARCH_DOWN, pages: { 100: pages } });
  const out = await runFeeds(rt, cfgOf([feedOf()], { max_per_feed: 30 }));
  const f = out.feeds[0];
  assert.equal(f.tweet_count, 30);
  assert.equal(f.timeline_pages, 2);
  assert.equal(f.coverage_partial, false, 'a full list is not partial');
  const ids = f.markdown.match(/status\/(\d+)\)/g).map((s) => s.replace(/\D/g, ''));
  assert.deepEqual(ids, [...pages[0], ...pages[1]].map((t) => t.id));
});

test('max_per_feed below PAGE_SIZE still caps the timeline', async () => {
  const rt = fake({ search: SEARCH_DOWN, pages: { 100: [Array.from({ length: 12 }, (_, i) => tw(1 + i))] } });
  const out = await runFeeds(rt, cfgOf([feedOf()], { max_per_feed: 5 }));
  assert.equal(out.feeds[0].tweet_count, 5);
});

test('the page cap stops a busy account: partial, covered_since from the LAST page, and a note', async () => {
  // Every page is inside the window but nothing matches any_words, so it would page forever.
  // Half an hour apart, so all the pages stay inside the 7-day window (40 pages x 5 posts = 100 hours).
  const pages = Array.from({ length: TIMELINE_MAX_PAGES + 5 }, (_, p) => Array.from({ length: 5 }, (_, i) => tw((p * 5 + i + 1) / 2, { fullText: 'nothing to see' })));
  pages[0].unshift(tw(24 * 30, { fullText: 'pinned, a month old' }));
  const rt = fake({ search: SEARCH_DOWN, pages: { 100: pages } });
  const out = await runFeeds(rt, cfgOf([feedOf({ any_words: ['starship'] })]));
  const f = out.feeds[0];
  assert.equal(f.timeline_pages, TIMELINE_MAX_PAGES);
  assert.equal(rt.calls.replies, TIMELINE_MAX_PAGES);
  assert.equal(f.tweet_count, 0);
  assert.equal(f.coverage_partial, true);
  const lastPage = pages[TIMELINE_MAX_PAGES - 1];
  const oldestOnLast = lastPage.map((t) => t.createdAt).sort()[0];
  assert.equal(f.covered_since, oldestOnLast);
  assert.match(f.markdown, /Coverage note: X search was unavailable/);
  assert.match(f.markdown, /No tweets from Account since /);
  assert.ok(!f.markdown.includes('in the past week'));
  assert.equal(f.error, null);
});

test('a page with none of the account\'s posts in the window ends the read', async () => {
  const rt = fake({ search: SEARCH_DOWN, pages: { 100: [[tw(1)], [tw(24 * 9), tw(24 * 10)], [tw(2)]] } });
  const out = await runFeeds(rt, cfgOf([feedOf()]));
  assert.equal(out.feeds[0].timeline_pages, 2);
  assert.equal(out.feeds[0].tweet_count, 1);
  assert.equal(out.feeds[0].coverage_partial, false);
});

test('an old pinned post at the top of page 1 does not end the read early, and is not listed', async () => {
  const rt = fake({ search: SEARCH_DOWN, pages: { 100: [[tw(24 * 40), tw(5)], [tw(6)], [tw(24 * 9)]] } });
  const out = await runFeeds(rt, cfgOf([feedOf()]));
  assert.equal(out.feeds[0].tweet_count, 2);
  assert.equal(out.feeds[0].timeline_pages, 3);
});

test('a pinned post inside the window is listed by its date, and the cap keeps the newest', async () => {
  const pinned = tw(100); // 4 days old, pinned at the top
  const newer = Array.from({ length: PAGE_SIZE }, (_, i) => tw(1 + i));
  const rt = fake({ search: SEARCH_DOWN, pages: { 100: [[pinned, ...newer]] } });
  const out = await runFeeds(rt, cfgOf([feedOf()], { max_per_feed: PAGE_SIZE }));
  const ids = out.feeds[0].markdown.match(/status\/(\d+)\)/g).map((s) => s.replace(/\D/g, ''));
  assert.equal(ids.length, PAGE_SIZE);
  assert.ok(!ids.includes(pinned.id), 'the 20 newest win over an older pinned post');
  const rtAll = fake({ search: SEARCH_DOWN, pages: { 100: [[pinned, ...newer]] } });
  const all = (await runFeeds(rtAll, cfgOf([feedOf()]))).feeds[0].markdown.match(/status\/(\d+)\)/g).map((s) => s.replace(/\D/g, ''));
  assert.deepEqual(all, [...newer.map((t) => t.id), pinned.id], 'under max_per_feed: all 21, the pinned post by its date');
  const rt2 = fake({ search: SEARCH_DOWN, pages: { 100: [[pinned, newer[0], newer[1]]] } });
  const out2 = await runFeeds(rt2, cfgOf([feedOf()]));
  const ids2 = out2.feeds[0].markdown.match(/status\/(\d+)\)/g).map((s) => s.replace(/\D/g, ''));
  assert.deepEqual(ids2, [newer[0].id, newer[1].id, pinned.id]);
});

// A search that answers page i for cursor i; next is a string (rettiwt 7.x) or { value } (older).
const pagedSearch = (pages, shape) => async (filter, count, cursor) => {
  const raw = cursor == null ? 0 : Number(String(cursor).replace(/\D/g, ''));
  const i = Number.isNaN(raw) ? 0 : raw;
  const next = i + 1 < pages.length ? `s${i + 1}` : '';
  return { list: pages[i] || [], next: shape === 'object' ? { value: next } : next };
};

test('search follows the string cursor of rettiwt 7.x past page 1, up to the window (#318)', async () => {
  const pages = [Array.from({ length: 20 }, (_, i) => tw(1 + i)), Array.from({ length: 20 }, (_, i) => tw(30 + i)), [tw(60), tw(61)]];
  const rt = fake({ search: pagedSearch(pages, 'string') });
  const f = (await runFeeds(rt, cfgOf([feedOf()]))).feeds[0];
  assert.equal(rt.calls.search, 3);
  assert.equal(f.via, 'search');
  assert.equal(f.tweet_count, 42, 'all 42, not the old 20');
  assert.equal(rt.calls.replies, 0);
});

test('search still follows an object cursor ({ value }), and max_per_feed stops it (#318)', async () => {
  const pages = [Array.from({ length: 20 }, (_, i) => tw(1 + i)), Array.from({ length: 20 }, (_, i) => tw(30 + i)), [tw(60)]];
  const rt = fake({ search: pagedSearch(pages, 'object') });
  const f = (await runFeeds(rt, cfgOf([feedOf()], { max_per_feed: 25 }))).feeds[0];
  assert.equal(rt.calls.search, 2, 'stops once it has 25');
  assert.equal(f.tweet_count, 25);
});

test('a feed under 20 tweets reads the same as before (#318)', async () => {
  const rt = fake({ search: SEARCH_DOWN, pages: { 100: [[tw(1), tw(2), tw(3)], [tw(24 * 9)]] } });
  const f = (await runFeeds(rt, cfgOf([feedOf()]))).feeds[0];
  assert.equal(f.tweet_count, 3);
  assert.equal(f.timeline_pages, 2);
  const rt2 = fake({ search: pagedSearch([[tw(1), tw(2)]], 'string') });
  assert.equal((await runFeeds(rt2, cfgOf([feedOf()]))).feeds[0].tweet_count, 2);
  assert.equal(rt2.calls.search, 1);
});

test('once search fails, later feeds in the run skip it', async () => {
  const rt = fake({
    search: SEARCH_DOWN,
    users: { Acct: ACC, Two: { id: '300', userName: 'Two' } },
    pages: { 100: [[tw(1)]], 300: [[tw(2, { tweetBy: { id: '300', userName: 'Two' } })]] },
  });
  const out = await runFeeds(rt, cfgOf([feedOf(), { username: 'Two', display_name: 'Two', key: 'two' }]));
  assert.equal(rt.calls.search, 1, 'search tried once, for the first feed only');
  assert.deepEqual(out.feeds.map((f) => f.via), ['timeline', 'timeline']);
  assert.equal(out.timeline_feeds, 2);
  assert.equal(out.error_count, 0);
});

// #411 reverses the old rule here ("a 401/403 from search stays an auth failure: no fallback"): a suspended
// burner got 403 from search while its timelines read, and auth_failed made the blogs drop every tweet.
test('a 401 from search: the timeline is still tried, and when it reads the feed is OK (#411)', async () => {
  const rt = fake({ search: new Error('Request failed with status code 401'), pages: { 100: [[tw(1), tw(2)]] } });
  const out = await runFeeds(rt, cfgOf([feedOf()]));
  assert.equal(rt.calls.search, 1, 'auth errors are not retried');
  const f = out.feeds[0];
  assert.equal(f.error, null);
  assert.equal(f.via, 'timeline');
  assert.equal(f.tweet_count, 2);
  assert.equal(f.search_refused, true);
  assert.equal(f.search_refused_status, 401);
  assert.equal(out.auth_failed, false);
  assert.equal(out.search_down, true);
  assert.match(out.search_error, /^Search failed on page 1: .*401/);
});

test('a 403 from the timeline after search failed still trips auth_failed', async () => {
  const rt = fake({ search: SEARCH_DOWN, repliesError: new Error('Request failed with status code 403') });
  const out = await runFeeds(rt, cfgOf([feedOf()]));
  assert.equal(out.auth_failed, true);
  assert.match(out.feeds[0].error, /^Search failed on page 1: .*; timeline fallback failed: .*403/);
});

test('when the fallback fails too, the feed errors as before (suspected_auth_issue by ratio)', async () => {
  const rt = fake({ search: SEARCH_DOWN, users: {} });
  const out = await runFeeds(rt, cfgOf([feedOf()]));
  const f = out.feeds[0];
  assert.match(f.error, /^Search failed on page 1: .*; timeline fallback failed: account @Acct not found$/);
  assert.equal(f.tweet_count, 0);
  assert.equal(out.error_count, 1);
  assert.equal(out.error_ratio, 1);
  assert.equal(out.suspected_auth_issue, true);
  assert.equal(out.auth_failed, false);
});

test('buildFeedMarkdown: unchanged without a partial coverage', () => {
  const feed = feedOf({ source_description: 'desc', header_note: 'note' });
  const t = { id: '9', createdAt: '2026-11-20T15:00:00.000Z', fullText: 'Hello &amp; welcome', media: [] };
  const when = new Date(t.createdAt).toLocaleString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'UTC',
  }) + ' UTC';
  assert.match(when, /^Fri, Nov 20, 2026, 3:00\s?PM UTC$/u);
  const expected =
    `### Account — desc (Past Week)\n\n> note\n\n#### Tweet from ${when}\n\n` +
    '**Summary:** Hello & welcome\n\n**Source URL:** [View Tweet](https://x.com/Acct/status/9)\n\n---\n\n';
  assert.equal(buildFeedMarkdown(feed, [t]), expected);
  assert.equal(buildFeedMarkdown(feed, [t], { partial: false, coveredSince: null }), expected);
  assert.equal(buildFeedMarkdown(feed, []), '### Account — desc (Past Week)\n\n> note\n\nNo tweets from Account in the past week.\n');
});

// ── tcs-workflows#411: the account check (ACCOUNT_CHECK_V1), the search gate (SEARCH_GATE_V1), 401/403 from search ──
const ME = { id: '900', userName: 'Burner' };
const SECRET = 'auth_token=SECRET-COOKIE';
const GATE_MSG = 'InvalidArgument: ProductDisabled: Closed gate stopped execution of the pipeline (LatestTabSrpDenySuspendedUsers)';
const SUSPENDED_BODY = { data: { user: { result: { __typename: 'UserUnavailable', reason: 'Suspended', message: 'User is suspended' } } } };
const USER_BODY = { data: { user: { result: { __typename: 'User', rest_id: '900' } } } };
const NOT_FOUND_BODY = { data: {} };
const okSearch = async () => ({ list: [tw(1)], next: '' });
const err403 = () => Object.assign(new Error('Request failed with status code 403'), { status: 403 });

// An AxiosResponse-like answer whose headers and config would leak cookies: `touched` lists every read of them.
function axiosLike(body, touched) {
  return {
    data: body,
    status: 200,
    get headers() { touched.push('headers'); return { 'set-cookie': SECRET }; },
    get config() { touched.push('config'); return { headers: { cookie: SECRET } }; },
    get request() { touched.push('request'); return {}; },
  };
}
// A fake guest client (no apiKey): answer = the body X gives, an Error to throw, or a function returning a promise.
function fakeGuest(answer, order) {
  const g = {
    calls: [],
    touched: [],
    user: {
      request: async (resource, args) => {
        g.calls.push({ resource, args });
        if (order) order.push('guest');
        if (answer instanceof Error) throw answer;
        if (typeof answer === 'function') return answer();
        return axiosLike(answer, g.touched);
      },
    },
  };
  return g;
}
// A search that hands the gate X's answer, as rettiwt's responseMiddleware does, then gives rettiwt's empty list.
const gatedSearch = (gate, touched = []) => async () => {
  gate.middleware(axiosLike({
    data: { search_by_raw_query: { search_timeline: { timeline: {} } } },
    errors: [{ name: 'InvalidArgument', kind: 'Validation', message: GATE_MSG, path: ['search_by_raw_query', 'search_timeline', 'timeline'] }],
  }, touched));
  return { list: [], next: '' };
};
const noSecrets = (out) => assert.ok(!JSON.stringify(out).includes('SECRET'), 'no cookie in the output');

test('account check, guest says Suspended: suspended, the feeds still read, auth_failed stays false (#411)', async () => {
  const guest = fakeGuest(SUSPENDED_BODY);
  const rt = fake({ me: ME, search: async () => ({ list: [], next: '' }), pages: { 100: [[tw(1), tw(2), tw(3)]] } });
  const out = await runFeeds(rt, cfgOf([feedOf()]), { gate: createSearchGate(), guest });
  assert.deepEqual(guest.calls, [{ resource: 'USER_DETAILS_BY_USERNAME', args: { id: 'Burner' } }]);
  assert.deepEqual(guest.touched, [], 'only .data is read');
  assert.equal(out.account_state, 'suspended');
  assert.equal(out.account_handle, 'Burner');
  assert.deepEqual(out.account_check, { guest: 'Suspended' });
  assert.equal(out.account_reason,
    `X burner @Burner is suspended (X says "User is suspended"). A new key won't help: make a new burner account. ${BURNER_DOCS} This run still got 3 tweets from timelines.`);
  assert.equal(out.auth_failed, false, 'the blogs drop every tweet on auth_failed');
  assert.equal(out.suspected_auth_issue, false);
  assert.equal(out.error_count, 0);
  assert.equal(out.feeds[0].tweet_count, 3);
  noSecrets(out);
});

test('account check, guest says User and search works: ok, no reason, checked before the feeds (#411)', async () => {
  const order = [];
  const guest = fakeGuest(USER_BODY, order);
  const rt = fake({
    me: () => { order.push('me'); return ME; },
    search: async () => { order.push('search'); return { list: [tw(1)], next: '' }; },
  });
  const out = await runFeeds(rt, cfgOf([feedOf()]), { gate: createSearchGate(), guest });
  assert.deepEqual(order, ['me', 'guest', 'search']);
  assert.equal(out.account_state, 'ok');
  assert.equal(out.account_reason, null);
  assert.equal(out.account_handle, 'Burner');
  assert.deepEqual(out.account_check, { guest: 'User' });
  assert.equal(out.auth_failed, false);
  assert.equal(out.feeds[0].via, 'search');
  assert.ok(!('search_refused' in out.feeds[0]));
});

test('account check, guest finds no such handle ({ data: {} }): unknown (#411)', async () => {
  const out = await runFeeds(fake({ me: ME, search: okSearch }), cfgOf([feedOf()]), { guest: fakeGuest(NOT_FOUND_BODY) });
  assert.equal(out.account_state, 'unknown');
  assert.deepEqual(out.account_check, { guest: 'not_found' });
  assert.equal(out.account_reason, "Couldn't check the X burner's account (@Burner was not found as guest).");
  assert.equal(out.feeds[0].tweet_count, 1);
});

test('account check, the guest lookup throws: unknown with the status and X codes, never the headers (#411)', async () => {
  const e = Object.assign(new Error('Request failed with status code 429'), {
    name: 'TWITTER_ERROR',
    status: 429,
    details: [{ code: 88, message: 'Rate limit exceeded' }],
    config: { headers: { cookie: SECRET } },
    response: { status: 429, headers: { 'set-cookie': SECRET } },
  });
  const out = await runFeeds(fake({ me: ME, search: okSearch }), cfgOf([feedOf()]), { guest: fakeGuest(e) });
  assert.equal(out.account_state, 'unknown');
  assert.deepEqual(out.account_check, { guest: 'error', guest_error: 'Request failed with status code 429; X code 88' });
  assert.equal(out.account_reason, "Couldn't check the X burner's account (the guest lookup failed: Request failed with status code 429; X code 88).");
  assert.equal(out.feeds[0].tweet_count, 1, 'the feeds are still read');
  noSecrets(out);
  // A status the message doesn't name is added; a guest client that can't be made is an error too.
  const e2 = Object.assign(new Error('Unknown error'), { status: 503 });
  const out2 = await runFeeds(fake({ me: ME, search: okSearch }), cfgOf([feedOf()]), { guest: fakeGuest(e2) });
  assert.equal(out2.account_check.guest_error, 'Unknown error; HTTP 503');
  const out3 = await runFeeds(fake({ me: ME, search: okSearch }), cfgOf([feedOf()]), { guest: () => { throw new Error('no guest token'); } });
  assert.deepEqual(out3.account_check, { guest: 'error', guest_error: 'no guest token' });
  assert.equal(out3.account_state, 'unknown');
  // main() passes a function that makes the guest client
  const out4 = await runFeeds(fake({ me: ME, search: okSearch }), cfgOf([feedOf()]), { guest: () => fakeGuest(USER_BODY) });
  assert.equal(out4.account_state, 'ok');
});

test('describeError: the 500 rettiwt gives an answerless failure is not a status; a real 500 is (#411 review)', async () => {
  const guestError = async (e) => (await runFeeds(fake({ me: ME, search: okSearch }), cfgOf([feedOf()]), { guest: fakeGuest(e) })).account_check.guest_error;
  // TwitterError for a timeout: status defaults to 500, one empty detail.
  const timedOut = Object.assign(new Error('timeout of 20000ms exceeded'), { status: 500, details: [{ code: undefined, message: undefined, name: undefined }] });
  assert.equal(await guestError(timedOut), 'timeout of 20000ms exceeded');
  assert.equal(await guestError(Object.assign(new Error('Unknown error'), { status: 500 })), 'Unknown error');
  const real500 = Object.assign(new Error('Request failed'), { status: 500, details: [{ code: 131, message: 'Internal error' }] });
  assert.equal(await guestError(real500), 'Request failed; HTTP 500; X code 131');
  const real500NoCode = Object.assign(new Error('Request failed'), { status: 500, details: [{ message: 'Internal error' }] });
  assert.equal(await guestError(real500NoCode), 'Request failed; HTTP 500');
});

test('account check, its own details fail: unknown, the guest is not asked, the feeds still read (#411)', async () => {
  const guest = fakeGuest(USER_BODY);
  const rt = fake({ me: Object.assign(new Error('Request failed with status code 401'), { status: 401 }), search: okSearch });
  const out = await runFeeds(rt, cfgOf([feedOf()]), { guest });
  assert.equal(guest.calls.length, 0);
  assert.equal(out.account_state, 'unknown');
  assert.equal(out.account_handle, null);
  assert.deepEqual(out.account_check, { guest: 'skipped', own_error: 'Request failed with status code 401' });
  assert.equal(out.account_reason, "Couldn't check the X burner's account (its own account lookup failed: Request failed with status code 401).");
  assert.equal(out.feeds[0].tweet_count, 1);
  assert.equal(out.auth_failed, false, 'the account check never sets auth_failed');
  const out2 = await runFeeds(fake({ me: null, search: okSearch }), cfgOf([feedOf()]), { guest });
  assert.deepEqual(out2.account_check, { guest: 'skipped', own_error: 'no handle in the answer' });
});

test('account check, a call that never answers times out and the feeds are still read (#411)', async () => {
  const hang = () => new Promise(() => {});
  const out = await runFeeds(fake({ me: hang, search: okSearch }), cfgOf([feedOf()]), { guest: fakeGuest(USER_BODY), accountCheckTimeoutMs: 30 });
  assert.equal(out.account_check.own_error, 'its own account lookup timed out after 30 ms');
  assert.equal(out.account_state, 'unknown');
  assert.equal(out.feeds[0].tweet_count, 1);
  const out2 = await runFeeds(fake({ me: ME, search: okSearch }), cfgOf([feedOf()]), { guest: fakeGuest(hang), accountCheckTimeoutMs: 30 });
  assert.deepEqual(out2.account_check, { guest: 'error', guest_error: 'the guest lookup timed out after 30 ms' });
});

test('without a guest client the account check is skipped: no own-account call, state unknown (#411)', async () => {
  const rt = fake({ me: ME, search: okSearch });
  const out = await runFeeds(rt, cfgOf([feedOf()]));
  assert.equal(rt.calls.details, 0);
  assert.equal(out.account_state, 'unknown');
  assert.equal(out.account_handle, null);
  assert.deepEqual(out.account_check, { guest: 'skipped' });
  assert.equal(out.account_reason, "Couldn't check the X burner's account (no guest client).");
});

test('search gate: X closes search to a suspended account; suspended even when the guest check is unknown (#411)', async () => {
  const gate = createSearchGate();
  const touched = [];
  const rt = fake({ me: ME, search: gatedSearch(gate, touched), pages: { 100: [[tw(1), tw(2)]] } });
  const out = await runFeeds(rt, cfgOf([feedOf()]), { gate, guest: fakeGuest(NOT_FOUND_BODY) });
  assert.deepEqual(touched, [], 'only response.data is read');
  assert.equal(out.account_state, 'suspended');
  assert.equal(out.account_check.guest, 'not_found');
  assert.equal(out.account_check.search_gate, GATE_MSG);
  assert.deepEqual(out.account_check.x_errors, [GATE_MSG]);
  assert.equal(out.account_reason,
    `X burner @Burner is suspended (X search turns it away as a suspended account: LatestTabSrpDenySuspendedUsers). A new key won't help: make a new burner account. ${BURNER_DOCS} This run still got 2 tweets from timelines.`);
  assert.equal(out.auth_failed, false);
  assert.equal(out.feeds[0].via, 'timeline');
  assert.equal(out.feeds[0].tweet_count, 2);
  noSecrets(out);
});

test('search gate with no handle known; a thrown search error never feeds the gate (#411)', async () => {
  const gate = createSearchGate();
  const out = await runFeeds(fake({ search: gatedSearch(gate), pages: { 100: [[tw(1)]] } }), cfgOf([feedOf()]), { gate });
  assert.equal(out.account_state, 'suspended');
  assert.equal(out.account_check.search_gate, GATE_MSG);
  assert.match(out.account_reason, /^X burner is suspended \(X search turns it away/);
  assert.match(out.account_reason, /This run still got 1 tweet from timelines\.$/);
  assert.equal(out.feeds[0].via, 'timeline');
  // rettiwt 7.2.1 turns a gate with no data into a bare Error('Unknown error'): nothing is left to read
  // (the review of #411 dropped the code that read thrown errors). An ordinary failure isn't kept either.
  for (const thrown of [new Error('Unknown error'), SEARCH_DOWN]) {
    const out2 = await runFeeds(fake({ search: thrown, pages: { 100: [[tw(1)]] } }), cfgOf([feedOf()]));
    assert.deepEqual(out2.account_check, { guest: 'skipped' }, thrown.message);
  }
});

test('search 403, then the timeline reads: the feed is OK with search_refused, auth_failed false, not ok (#411)', async () => {
  const rt = fake({ me: ME, search: err403(), pages: { 100: [[tw(1), tw(2)]] } });
  const out = await runFeeds(rt, cfgOf([feedOf()]), { guest: fakeGuest(USER_BODY) });
  const f = out.feeds[0];
  assert.equal(f.error, null);
  assert.equal(f.via, 'timeline');
  assert.equal(f.tweet_count, 2);
  assert.equal(f.search_refused, true);
  assert.equal(f.search_refused_status, 403);
  assert.equal(out.auth_failed, false);
  assert.equal(out.error_count, 0);
  assert.equal(out.search_down, true);
  assert.equal(out.account_state, 'unknown', 'ok needs no refusal');
  assert.equal(out.account_reason,
    "Couldn't check the X burner's account (X search refused the session (HTTP 403); the timelines read and the public profile looks normal).");
});

test('a search 403 does not taint later feeds: their own failures decide auth_failed (#411 review)', async () => {
  const feeds = [feedOf(), { username: 'Gone', display_name: 'Gone', key: 'gone' }];
  for (const [users, why] of [
    [{ Acct: ACC }, /account @Gone not found$/],
    [{ Acct: ACC, Gone: new Error('Request failed with status code 404') }, /status code 404$/],
  ]) {
    const rt = fake({ me: ME, search: err403(), users, pages: { 100: [[tw(1), tw(2)]] } });
    const out = await runFeeds(rt, cfgOf(feeds), { guest: fakeGuest(USER_BODY) });
    const [a, b] = out.feeds;
    assert.equal(a.error, null);
    assert.equal(a.search_refused, true);
    assert.equal(rt.calls.search, 1, 'the later feed skips search');
    assert.match(b.error, /^Search skipped: X refused it earlier in this run; timeline fallback failed: /);
    assert.match(b.error, why);
    assert.doesNotMatch(b.error, /401|403|unauthorized|forbidden/i);
    assert.equal(out.auth_failed, false);
    assert.notEqual(out.account_state, 'refused');
    assert.doesNotMatch(out.account_reason, /key is dead/);
    assert.equal(out.search_error.includes('403'), true, 'search_error still names the first error');
  }
  // The same feed's own non-auth timeline failure after a search 403: that feed's error only, without the 403, so
  // the run's tweets aren't all dropped; search_error keeps the 403, and the account isn't called ok or refused.
  const rt = fake({ me: ME, search: err403(), users: { Acct: new Error('Request failed with status code 404') } });
  const out = await runFeeds(rt, cfgOf([feedOf()]), { guest: fakeGuest(USER_BODY) });
  assert.match(out.feeds[0].error, /^Search failed on page 1: X refused it; timeline fallback failed: .*404$/);
  assert.doesNotMatch(out.feeds[0].error, /401|403|unauthorized|forbidden/i);
  assert.equal(out.auth_failed, false);
  assert.equal(out.account_state, 'unknown');
  assert.equal(out.account_reason, "Couldn't check the X burner's account (X search refused the session (HTTP 403); the public profile looks normal).");
  assert.equal(out.search_error.includes('403'), true);
});

test('feed order does not matter: [Gone, Acct] with a search 403 keeps Acct\'s tweets, auth_failed false (#411 review)', async () => {
  const feeds = [{ username: 'Gone', display_name: 'Gone', key: 'gone' }, feedOf()];
  const rt = fake({ me: ME, search: err403(), users: { Acct: ACC, Gone: new Error('Request failed with status code 404') }, pages: { 100: [[tw(1), tw(2)]] } });
  const out = await runFeeds(rt, cfgOf(feeds), { guest: fakeGuest(USER_BODY) });
  const [g, a] = out.feeds;
  assert.match(g.error, /^Search failed on page 1: X refused it; timeline fallback failed: .*404$/);
  assert.equal(a.error, null);
  assert.equal(a.tweet_count, 2);
  assert.equal(rt.calls.search, 1, 'the later feed skips search');
  assert.equal(out.auth_failed, false);
  assert.equal(out.account_state, 'unknown');
  assert.match(out.account_reason, /X search refused the session \(HTTP 403\); the timelines read and the public profile looks normal/);
});

test('search 403, then the timeline 403 too: the feed errors as before, auth_failed, refused (#411)', async () => {
  const rt = fake({ me: ME, search: err403(), repliesError: err403() });
  const out = await runFeeds(rt, cfgOf([feedOf()]), { guest: fakeGuest(USER_BODY) });
  const f = out.feeds[0];
  assert.match(f.error, /^Search failed on page 1: X refused it; timeline fallback failed: .*403/);
  assert.ok(!('search_refused' in f));
  assert.equal(f.tweet_count, 0);
  assert.equal(out.auth_failed, true);
  assert.equal(out.search_down, false, 'search_down keeps its meaning: the timelines did not read');
  assert.equal(out.account_state, 'refused');
  assert.equal(out.account_reason,
    `X refused the burner's session (401/403) on search and the timeline: the key is dead or the account is locked. Run rettiwt_probe.js, then a new key or a new account: ${BURNER_DOCS}`);
});

test('precedence in a run: suspended beats refused (auth_failed kept), refused beats unknown (#411)', async () => {
  const out = await runFeeds(fake({ me: ME, search: err403(), repliesError: err403() }), cfgOf([feedOf()]), { guest: fakeGuest(SUSPENDED_BODY) });
  assert.equal(out.account_state, 'suspended');
  assert.equal(out.auth_failed, true, 'auth_failed keeps its meaning');
  assert.match(out.account_reason, /This run still got 0 tweets from timelines\.$/);
  const out2 = await runFeeds(fake({ me: ME, search: err403(), repliesError: err403() }), cfgOf([feedOf()]), { guest: fakeGuest(new Error('boom')) });
  assert.equal(out2.account_state, 'refused');
  const OTHER_GATE = 'InvalidArgument: ProductDisabled: Closed gate stopped execution of the pipeline (SomeOtherGate)';
  const gate = createSearchGate();
  gate.record({ errors: [{ message: OTHER_GATE, path: ['search_by_raw_query', 'search_timeline', 'timeline'] }] });
  const out3 = await runFeeds(fake({ me: ME, search: okSearch }), cfgOf([feedOf()]), { gate, guest: fakeGuest(USER_BODY) });
  assert.equal(out3.account_state, 'unknown', 'another closed gate on search: not ok');
  assert.match(out3.account_reason, /X search said: .*SomeOtherGate/);
  // The same gate next to a timeline answer (#411 review): only in x_errors.
  const gate2 = createSearchGate();
  gate2.record({ errors: [{ message: OTHER_GATE, path: ['user', 'result', 'timeline'] }] });
  const out4 = await runFeeds(fake({ me: ME, search: okSearch }), cfgOf([feedOf()]), { gate: gate2, guest: fakeGuest(USER_BODY) });
  assert.equal(out4.account_state, 'ok');
  assert.deepEqual(out4.account_check, { guest: 'User', x_errors: [OTHER_GATE] });
});

test('accountVerdict: suspended > refused > unknown; ok only with User, no closed gate, no refusal (#411)', () => {
  // A message, or [message, path].
  const gateOf = (msgs = []) => {
    const g = createSearchGate();
    g.record({ errors: msgs.map((m) => (Array.isArray(m) ? { message: m[0], path: m[1] } : { message: m })) });
    return g;
  };
  const acct = (guest, extra = {}) => ({ handle: 'Burner', guest, guest_error: null, guest_message: null, own_error: null, why: null, ...extra });
  const state = (a, g, authFailed, searchRefusedStatus = null) => accountVerdict({ acct: a, gate: g, authFailed, searchRefusedStatus }).state;
  assert.equal(state(acct('User'), gateOf(), false), 'ok');
  assert.equal(state(acct('Suspended'), gateOf(), true), 'suspended');
  assert.equal(state(acct('User'), gateOf([GATE_MSG]), true), 'suspended');
  assert.equal(state(acct('error', { why: 'x' }), gateOf([GATE_MSG]), false), 'suspended');
  assert.equal(state(acct('User'), gateOf(), true), 'refused');
  assert.equal(state(acct('not_found', { why: 'x' }), gateOf(), true), 'refused');
  assert.equal(state(acct('not_found', { why: 'x' }), gateOf(), false), 'unknown');
  assert.equal(state(acct('skipped', { handle: null, why: 'no guest client' }), gateOf(), false), 'unknown');
  assert.equal(state(acct('User'), gateOf(), false, 403), 'unknown');
  const other = 'InvalidArgument: ProductDisabled: Closed gate stopped execution of the pipeline (SomeOtherGate)';
  assert.equal(state(acct('User'), gateOf([[other, ['search_by_raw_query', 'search_timeline', 'timeline']]]), false), 'unknown');
  assert.equal(state(acct('User'), gateOf([[other, ['search_timeline']]]), false), 'unknown');
  assert.equal(state(acct('User'), gateOf([other]), false), 'ok', 'a gate without a search path does not block ok');
  assert.equal(state(acct('User'), gateOf([[GATE_MSG, ['user', 'result']]]), false), 'suspended', 'the suspended gate counts anywhere');
  assert.equal(state(acct('User'), gateOf(['_Missing: No status found with that ID.']), false), 'ok', 'an ordinary partial error is not a gate');
  const v = accountVerdict({ acct: acct('Suspended', { guest_message: 'User is suspended' }), gate: gateOf(), authFailed: false });
  assert.ok(v.reason.endsWith(BURNER_DOCS), 'no tweet count when none is given');
  assert.equal(accountVerdict({ acct: acct('User'), gate: gateOf(), authFailed: false }).reason, null);
});

test('readGuestAnswer maps what X gives a guest (#411)', () => {
  assert.deepEqual(readGuestAnswer(SUSPENDED_BODY), { guest: 'Suspended', message: 'User is suspended' });
  assert.deepEqual(readGuestAnswer(USER_BODY), { guest: 'User' });
  assert.deepEqual(readGuestAnswer(NOT_FOUND_BODY), { guest: 'not_found' });
  assert.deepEqual(readGuestAnswer({ data: { user: {} } }), { guest: 'not_found' });
  assert.deepEqual(readGuestAnswer({ data: { user: { result: { __typename: 'UserUnavailable', reason: 'Deactivated' } } } }),
    { guest: 'error', error: 'unexpected answer: UserUnavailable (Deactivated)' });
  for (const junk of [undefined, null, '', '<html>', {}, { data: 'x' }]) {
    assert.deepEqual(readGuestAnswer(junk), { guest: 'error', error: "X's answer had no data" }, String(junk));
  }
});

test('the gate middleware reads only response.data, never throws, keeps 200 characters and 10 messages (#411)', () => {
  const g = createSearchGate();
  const junk = [undefined, null, {}, { data: null }, { data: { errors: 'nope' } }, { data: { errors: [null, {}, { message: '' }] } }, { get data() { throw new Error('boom'); } }];
  for (const j of junk) assert.doesNotThrow(() => g.middleware(j));
  assert.deepEqual(g.messages, []);
  assert.equal(g.suspendedMessage, null);
  const touched = [];
  const long = 'x'.repeat(300) + ' (LatestTabSrpDenySuspendedUsers)';
  g.middleware(axiosLike({ data: {}, errors: [{ message: long }] }, touched));
  assert.deepEqual(touched, []);
  assert.equal(g.suspendedMessage, long.slice(0, 200), 'the marker counts even past 200 characters');
  for (let i = 0; i < 15; i++) g.middleware({ data: { errors: [{ message: `e${i}` }, { message: 'e0' }] } });
  assert.equal(g.messages.length, 10);
  assert.equal(new Set(g.messages).size, 10, 'no repeats');
  assert.doesNotThrow(() => g.middleware({ data: { errors: [{ message: 'Closed gate x', path: 'not an array' }, { message: 'Closed gate y', path: [null, {}] }] } }));
  assert.equal(g.closedMessage, null, 'no search path, no closed search gate');
});

// ── tcs-workflows#411 follow-up: X's error codes (X_CODES_V1) and the last known handle (.burner-handle) ──
const CODE64_TEXT = 'Your account is suspended and is not permitted to access this feature.';
// rettiwt's TwitterError: HTTP status, plus X's codes in details (its toJSON puts the message in `name` too).
const xErr = (status, code, text = `X error ${code}`) => Object.assign(new Error(`Request failed with status code ${status}`), {
  name: 'TWITTER_ERROR',
  status,
  details: [{ code, message: text, name: text, type: undefined }],
  config: { headers: { cookie: SECRET } },
});
const storeOf = (cached, writes = []) => ({ read: () => cached, write: (h) => { writes.push(h); } });
// .burner-handle's text since the #411 review: the handle and the session's user id.
const cacheOf = (handle, userId) => JSON.stringify({ handle, user_id: userId });
const reason64 = (who) => `${who} is suspended: X says "Your account is suspended and is not permitted to access this feature" (code 64).`;

test('the 14:21Z shape: every session call 403 with code 64, the guest says Suspended via the cached handle: suspended (#411)', async () => {
  const e64 = xErr(403, 64, CODE64_TEXT);
  const writes = [];
  const guest = fakeGuest(SUSPENDED_BODY);
  const rt = fake({ me: e64, search: e64, detailsError: e64, repliesError: e64, userId: '900' });
  const out = await runFeeds(rt, cfgOf([feedOf(), { username: 'Two', display_name: 'Two', key: 'two' }]), { guest, handleStore: storeOf(cacheOf('RedRocketDad', '900'), writes) });
  assert.deepEqual(guest.calls, [{ resource: 'USER_DETAILS_BY_USERNAME', args: { id: 'RedRocketDad' } }]);
  assert.deepEqual(writes, [], 'nothing new to write');
  assert.equal(out.account_state, 'suspended');
  assert.equal(out.account_handle, 'RedRocketDad');
  assert.deepEqual(out.account_check, {
    guest: 'Suspended',
    handle_cached: true,
    own_error: 'Request failed with status code 403; X code 64',
    x_codes: [64],
  });
  assert.equal(out.account_reason,
    `${reason64('X burner @RedRocketDad')} A new key won't help: make a new burner account. ${BURNER_DOCS} This run still got 0 tweets from timelines.`);
  assert.equal(out.auth_failed, true, 'no feed read: auth_failed keeps its meaning');
  assert.equal(out.error_count, 2);
  for (const f of out.feeds) assert.match(f.error, /403/);
  noSecrets(out);
});

test('the 14:21Z shape with no cached handle: suspended from code 64 alone (#411)', async () => {
  const e64 = xErr(403, 64, CODE64_TEXT);
  const guest = fakeGuest(SUSPENDED_BODY);
  const out = await runFeeds(fake({ me: e64, search: e64, detailsError: e64, repliesError: e64 }), cfgOf([feedOf()]), { guest, handleStore: storeOf(null) });
  assert.equal(guest.calls.length, 0, 'no handle, so no guest check');
  assert.equal(out.account_state, 'suspended');
  assert.equal(out.account_handle, null);
  assert.deepEqual(out.account_check, { guest: 'skipped', own_error: 'Request failed with status code 403; X code 64', x_codes: [64] });
  assert.match(out.account_reason, new RegExp(`^${reason64('X burner').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} A new key won't help`));
});

test('code 64 counts wherever the session sees it: own lookup, search, either timeline path (#411)', async () => {
  const e64 = () => xErr(403, 64, CODE64_TEXT);
  const tl = { 100: [[tw(1)]] };
  const runs = {
    'own lookup only': fake({ me: e64(), search: okSearch }),
    'search only (the timeline reads)': fake({ me: ME, search: e64(), pages: tl }),
    'the timeline after a refused search': fake({ me: ME, search: err403(), detailsError: e64() }),
    'the timeline after a failed search': fake({ me: ME, search: SEARCH_DOWN, repliesError: e64() }),
    'the timeline check after an empty search': fake({ me: ME, search: async () => ({ list: [], next: '' }), repliesError: e64() }),
  };
  for (const [name, rt] of Object.entries(runs)) {
    const out = await runFeeds(rt, cfgOf([feedOf()]), { guest: fakeGuest(NOT_FOUND_BODY) });
    assert.equal(out.account_state, 'suspended', name);
    assert.deepEqual(out.account_check.x_codes, [64], name);
  }
});

test('code 326: refused, the account is locked, even when the timelines read (#411)', async () => {
  const e326 = () => xErr(403, 326, 'To protect our users from spam and other malicious activity, this account is temporarily locked.');
  const out = await runFeeds(fake({ me: ME, search: e326(), repliesError: e326() }), cfgOf([feedOf()]), { guest: fakeGuest(USER_BODY) });
  assert.equal(out.account_state, 'refused');
  assert.equal(out.auth_failed, true);
  assert.deepEqual(out.account_check, { guest: 'User', x_codes: [326] });
  assert.equal(out.account_reason,
    `X refused the burner's session: the account is locked (X code 326). Chris unlocks it in the browser, or makes a new account: ${BURNER_DOCS}`);
  const out2 = await runFeeds(fake({ me: ME, search: e326(), pages: { 100: [[tw(1)]] } }), cfgOf([feedOf()]), { guest: fakeGuest(USER_BODY) });
  assert.equal(out2.auth_failed, false, 'the timeline read');
  assert.equal(out2.account_state, 'refused');
  assert.match(out2.account_reason, /locked \(X code 326\)/);
});

test('code 32 (and 89, 215): refused, the key is dead (#411)', async () => {
  const e32 = () => xErr(401, 32, 'Could not authenticate you.');
  const out = await runFeeds(fake({ me: e32(), search: e32(), detailsError: e32(), repliesError: e32() }), cfgOf([feedOf()]), { guest: fakeGuest(USER_BODY) });
  assert.equal(out.account_state, 'refused');
  assert.deepEqual(out.account_check.x_codes, [32]);
  assert.equal(out.account_reason,
    `X refused the burner's session: the key is dead (X code 32, bad or expired authentication). Run rettiwt_probe.js, then a new key or a new account: ${BURNER_DOCS}`);
  for (const code of [89, 215]) {
    const o = await runFeeds(fake({ me: ME, search: xErr(401, code), pages: { 100: [[tw(1)]] } }), cfgOf([feedOf()]), { guest: fakeGuest(USER_BODY) });
    assert.equal(o.account_state, 'refused', String(code));
    assert.match(o.account_reason, new RegExp(`the key is dead \\(X code ${code},`));
  }
});

test('X codes: 64 beats the refused codes; other codes and the guest\'s own codes change nothing (#411)', () => {
  const acct = (guest, extra = {}) => ({ handle: 'Burner', handle_cached: false, guest, guest_error: null, guest_message: null, own_error: null, why: null, ...extra });
  const g = createSearchGate();
  const v = (a, xCodes, authFailed = false) => accountVerdict({ acct: a, gate: g, authFailed, xCodes });
  assert.equal(v(acct('User'), [326, 64, 32]).state, 'suspended');
  assert.deepEqual(v(acct('User'), [326, 64, 32, 64]).check.x_codes, [32, 64, 326], 'unique, sorted');
  assert.equal(v(acct('User'), [326]).state, 'refused');
  assert.equal(v(acct('User'), [215]).state, 'refused');
  assert.equal(v(acct('User'), [88]).state, 'ok', 'a rate limit is not a refusal');
  assert.ok(!('x_codes' in v(acct('User'), []).check));
  assert.equal(v(acct('User', { own_error: 'Request failed with status code 403', why: 'its own account lookup failed: x' }), []).state, 'unknown', 'ok needs the own lookup');
  const c = createXCodes();
  for (const junk of [undefined, null, {}, { details: 'x' }, { details: [null, {}, { code: 'abc' }, { code: -1 }] }]) assert.doesNotThrow(() => c.record(junk));
  c.record({ details: [{ code: 64 }, { code: '326' }] });
  assert.deepEqual(c.list(), [64, 326]);
});

test('the handle cache: written only when it changed, never fails the run, junk ignored (#411)', async () => {
  const writes = [];
  const ok = (store, userId = '900') => runFeeds(fake({ me: ME, search: okSearch, userId }), cfgOf([feedOf()]), { guest: fakeGuest(USER_BODY), handleStore: store });
  await ok(storeOf(cacheOf('Burner', '900'), writes));
  assert.deepEqual(writes, [], 'the same handle and id are not written again');
  await ok(storeOf(cacheOf('OldBurner', '900'), writes));
  await ok(storeOf('Burner', writes));
  await ok(storeOf(null, writes), undefined);
  assert.deepEqual(writes, [cacheOf('Burner', '900'), cacheOf('Burner', '900'), cacheOf('Burner', '900')],
    'a new handle, the old plain-text cache, and (no session id) the id from the own lookup');
  const broken = { read: () => { throw new Error('EACCES'); }, write: () => { throw new Error('EROFS'); } };
  const out = await ok(broken);
  assert.equal(out.account_state, 'ok');
  assert.equal(out.feeds[0].tweet_count, 1);
  const failing = (store, userId = '900') => {
    const guest = fakeGuest(USER_BODY);
    return runFeeds(fake({ me: new Error('boom'), search: okSearch, userId }), cfgOf([feedOf()]), { guest, handleStore: store })
      .then((o) => ({ o, guest }));
  };
  for (const junk of ['not a handle!', '{"handle":"Burner"}', '{"handle":"bad handle!","user_id":"900"}', '{nope']) {
    const { o, guest } = await failing(storeOf(junk));
    assert.equal(guest.calls.length, 0, `a junk cache is not used: ${junk}`);
    assert.equal(o.account_check.guest, 'skipped');
  }
  const { o: out3 } = await failing(storeOf(cacheOf('@Burner', '900')));
  assert.equal(out3.account_handle, 'Burner');
  assert.equal(out3.account_check.handle_cached, true);
  assert.equal(out3.account_state, 'unknown', 'guest User, but the own lookup failed');
  assert.match(out3.account_reason, /its own account lookup failed: boom/);
});

test('after an account swap the old cached handle is not used: its user id must be this key\'s (#411 review)', async () => {
  // A new account whose first own lookups fail (here code 326) must not be blamed for the old one's suspension.
  const e326 = xErr(403, 326);
  const run = (cache, userId) => {
    const guest = fakeGuest(SUSPENDED_BODY);
    return runFeeds(fake({ me: e326, search: okSearch, userId }), cfgOf([feedOf()]), { guest, handleStore: storeOf(cache) })
      .then((out) => ({ out, guest }));
  };
  const cases = [
    ['another account\'s cache', cacheOf('RedRocketDad', '111'), '900'],
    ['the session id can\'t be read', cacheOf('RedRocketDad', '900'), undefined],
    ['the plain-text cache of 48b8ebd', 'RedRocketDad', '900'],
  ];
  for (const [name, cache, userId] of cases) {
    const { out, guest } = await run(cache, userId);
    assert.equal(guest.calls.length, 0, name);
    assert.equal(out.account_handle, null, name);
    assert.notEqual(out.account_state, 'suspended', name);
    assert.equal(out.account_state, 'refused', `${name}: the new account's own code 326`);
  }
  const { out, guest } = await run(cacheOf('RedRocketDad', '900'), '900');
  assert.equal(guest.calls.length, 1, 'the same key: the cache is used');
  assert.equal(out.account_state, 'suspended');
});

test('sessionUserId reads the key\'s twid with the real rettiwt (no call to X); the guest client has the timeout (#411 review)', () => {
  const key = Buffer.from('auth_token=dummy;ct0=dummy;twid="u=1234567890";').toString('base64');
  assert.equal(sessionUserId(new Rettiwt({ apiKey: key })), '1234567890');
  const guest = makeGuestClient();
  assert.equal(sessionUserId(guest), null, 'a guest has no id');
  assert.equal(guest.user.config.instance.defaults.timeout, ACCOUNT_CHECK_TIMEOUT_MS);
  for (const junk of [undefined, null, {}, { user: {} }, { user: { config: { userId: 'abc' } } }, { get user() { throw new Error('boom'); } }]) {
    assert.equal(sessionUserId(junk), null);
  }
});

test('fileHandleStore: reads, writes, and never throws (a temp folder, not the real .burner-handle) (#411)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'x411-'));
  try {
    const file = join(dir, '.burner-handle');
    const store = fileHandleStore(file);
    assert.equal(store.read(), null);
    store.write('RedRocketDad');
    assert.equal(readFileSync(file, 'utf-8'), 'RedRocketDad\n');
    assert.equal(store.read(), 'RedRocketDad');
    const bad = fileHandleStore(join(dir, 'no-such-folder', '.burner-handle'));
    assert.doesNotThrow(() => bad.write('x'));
    assert.equal(bad.read(), null);
    assert.equal(fileHandleStore(dir).read(), null, 'a folder is not a handle');
    assert.ok(!existsSync(join(dir, 'no-such-folder')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
