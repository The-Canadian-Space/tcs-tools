// tcs-workflows#296: mutation check for x_scraper.test.mjs. Each mutant breaks one rule of the timeline fallback
// (and, since #411, of the account check, the search gate and 401/403 from search); the tests must fail for every
// one. Run in a folder holding x_scraper.js, x_scraper.test.mjs, package.json and a node_modules with rettiwt-api:
//   node mutants296.cjs
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const SRC = fs.readFileSync('x_scraper.js', 'utf8');
const MUTANTS = [
  ['keeps native retweets', "      if (t.retweetedTweet || /^RT @\\w{1,15}:/.test(t.fullText || '')) continue;\n", ''],
  ['keeps other authors (reply parents)', "      if (!t.tweetBy || String(t.tweetBy.id) !== String(user.id)) continue;\n", ''],
  ['no date window', '      if (created < startDate) continue;\n', ''],
  ['no end-of-window stop', 'batch.length === 0 || ownInWindow === 0 || !next', 'batch.length === 0 || !next'],
  ['later feeds still search', '  if (ctx.searchDown || ctx.searchRefused) return fromTimeline(rettiwt, feed, startDate, maxPerFeed, ctx);\n', ''],
  ['#411 review: later feeds search again after a refusal', 'if (ctx.searchDown || ctx.searchRefused) return fromTimeline', 'if (ctx.searchDown) return fromTimeline'],
  // #411 reversed the old 'falls back on auth errors' rule: now the mutant is skipping the timeline on 401/403.
  ['#411 auth errors skip the timeline again', '      if (page === 1 && collected.length === 0 && isAuthError(e.message)) {\n', "      if (page === 1 && collected.length === 0 && isAuthError(e.message)) {\n        return { tweets: collected, error: searchError, via: 'search' };\n"],
  ['no newest-first sort', '  collected.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));\n', ''],
  ['never partial', '  const partial = !reachedEnd && collected.length < cap;', '  const partial = false;'],
  ['covered_since from page 1', '    if (pageOldest) lastPageOldest = pageOldest;', '    if (pageOldest && !lastPageOldest) lastPageOldest = pageOldest;'],
  ['no any_words filter', "      if (words && !words.test(t.fullText || '')) continue;\n", ''],
  ['no exclude_replies in fallback', "      if (feed.exclude_replies && t.replyTo && /^@\\w/.test((t.fullText || '').trim())) continue;\n      if (words", '      if (words'],
  ['cap is max_per_feed', '  const cap = Math.min(PAGE_SIZE, maxPerFeed);', '  const cap = maxPerFeed;'],
  ['no word boundary', '(?:^|[^\\\\p{L}\\\\p{N}_])(?:${parts.join', '(?:${parts.join'],
  ['phrases need exact spaces', ".replace(/\\s+/g, '\\\\s+'));", '));'],
  ['runs main() on import', 'if (isMainModule()) {', 'if (true) {'],
  ['no coverage note', "    md += `> Coverage note:", "    md += ``; void `"],
  ['search_down never set', '        ctx.searchDown = true;\n        ctx.searchError = ctx.searchError || searchError;\n        return fromTimeline(', '        ctx.searchError = ctx.searchError || searchError;\n        return fromTimeline('],
  ['no empty-search check', '  if (collected.length === 0) {\n    try {\n      const fb = await timelineFallback', '  if (false) {\n    try {\n      const fb = await timelineFallback'],
  ['empty search does not mark search down', '        ctx.searchDown = true;\n        ctx.searchError = ctx.searchError ||\n          `Search returned', '        ctx.searchError = ctx.searchError ||\n          `Search returned'],
  ['no RT-text check', "      if (t.retweetedTweet || /^RT @\\w{1,15}:/.test(t.fullText || '')) continue;", '      if (t.retweetedTweet) continue;'],
  ['page cap ignored', 'while (collected.length < cap && pages < TIMELINE_MAX_PAGES) {', 'while (collected.length < cap && pages < TIMELINE_MAX_PAGES + 3) {'],
  // tcs-workflows#411
  ['#411 search_refused not kept', 'return { ...fb, search_refused: true', 'return { ...fb, search_refused: false'],
  ['#411 a refused timeline still counts as read', '        if (fb.error) return fb;\n', ''],
  ['#411 refused search never marks search_down', "        ctx.searchDown = true;\n        return { ...fb, search_refused: true", "        return { ...fb, search_refused: true"],
  ['#411 gate ignores the suspended marker', 'if (full.includes(SUSPENDED_GATE) && !gate.suspendedMessage)', 'if (false && !gate.suspendedMessage)'],
  ['#411 middleware can throw', '      try {\n        gate.record(response && response.data);\n      } catch { /* the check is extra */ }', '      gate.record(response.data);'],
  ['#411 middleware reads the headers', 'gate.record(response && response.data);', 'gate.record(response && (response.headers, response.data));'],
  ['#411 guest lookup reads the headers', 'readGuestAnswer(res ? res.data : undefined)', 'readGuestAnswer(res ? (res.headers, res.data) : undefined)'],
  ['#411 guest Suspended ignored', "if (type === 'UserUnavailable' && /^suspended$/i", "if (false && /^suspended$/i"],
  ['#411 refused beats suspended', "  if (authFailed || locked || deadKeyCode !== null) state = 'refused';\n  if (suspended) state = 'suspended';", "  if (suspended) state = 'suspended';\n  if (authFailed || locked || deadKeyCode !== null) state = 'refused';"],
  ['#411 ok despite a search refusal', " && !searchRefusedStatus) state = 'ok';", ") state = 'ok';"],
  ['#411 ok despite a closed gate', "&& !gateClosed && ", '&& '],
  ['#411 ok without the guest saying User', "if (acct.guest === 'User' && !acct.own_error", "if (acct.guest !== 'Suspended' && !acct.own_error"],
  ['#411 suspended sets auth_failed', '    out.account_state = verdict.state;\n', "    out.account_state = verdict.state;\n    if (verdict.state === 'suspended') out.auth_failed = true;\n"],
  ['#411 no timeout on the account check', 'Promise.race([Promise.resolve().then(op), limit])', 'Promise.resolve().then(op)'],
  // tcs-workflows#411 follow-up: X's error codes (X_CODES_V1) and the cached handle
  ['#411 code 64 ignored', "|| !!gate.suspendedMessage || code64;", '|| !!gate.suspendedMessage;'],
  ['#411 locked (326) not refused', "if (authFailed || locked || deadKeyCode !== null) state = 'refused';", "if (authFailed || deadKeyCode !== null) state = 'refused';"],
  ['#411 dead-key codes not refused', "if (authFailed || locked || deadKeyCode !== null) state = 'refused';", "if (authFailed || locked) state = 'refused';"],
  ['#411 own-lookup codes not kept', '    if (xCodes) xCodes.record(e);\n', ''],
  ['#411 search codes not kept', '      if (ctx.xCodes) ctx.xCodes.record(e);\n      // SEARCH_REFUSED_V1', '      // SEARCH_REFUSED_V1'],
  ['#411 fromTimeline codes not kept', '    if (ctx && ctx.xCodes) ctx.xCodes.record(e);\n', ''],
  ['#411 timeline-check codes not kept', '      if (ctx.xCodes) ctx.xCodes.record(e);\n      // The check is extra', '      // The check is extra'],
  ['#411 refused-search timeline loses the codes', '{ searchError: `Search failed on page ${page}: X refused it`, xCodes: ctx.xCodes }', '{ searchError: `Search failed on page ${page}: X refused it` }'],
  ['#411 review: a refused search puts its 403 in the feed error again', '{ searchError: `Search failed on page ${page}: X refused it`, xCodes: ctx.xCodes }', '{ searchError, xCodes: ctx.xCodes }'],
  ['#411 cached handle ignored', '  if (!acct.handle && cached && sessionId', '  if (false && sessionId'],
  ['#411 handle written every run', '      !(cached && cached.handle === entry.handle && cached.user_id === entry.user_id)) {', '      true) {'],
  // tcs-workflows#411 review fixes
  ['#411 later feeds inherit the 403 text', "    const prefix = ctx.searchRefused\n      ? 'Search skipped: X refused it earlier in this run'\n      : (ctx.searchError || 'Search skipped');", "    const prefix = ctx.searchError || 'Search skipped';"],
  ['#411 searchRefused never set', "        ctx.searchRefused = ctx.searchRefused || authStatus(e) || '401/403';\n", ''],
  ['#411 cache used for any account', ' && sessionId && cached.user_id === sessionId) {', ') {'],
  ['#411 cache used without a session id', 'cached && sessionId && cached.user_id === sessionId', 'cached && (!sessionId || cached.user_id === sessionId)'],
  ['#411 old plain-text cache still trusted', '      cached = parseHandleCache(await handleStore.read());', "      const raw = await handleStore.read();\n      cached = parseHandleCache(raw) || (cleanHandle(raw) ? { handle: cleanHandle(raw), user_id: sessionId } : null);"],
  ['#411 closed gate counted from any path', 'if (fromSearch && /closed gate/i', 'if (/closed gate/i'],
  ['#411 default 500 shown as a status', 'const realStatus = status && !(Number(status) === 500 && !answered);', 'const realStatus = status;'],
  ['#411 guest client without a timeout', 'return new Rettiwt({ timeout: ACCOUNT_CHECK_TIMEOUT_MS });', 'return new Rettiwt();'],
  ['#411 ok despite an own-lookup failure', "=== 'User' && !acct.own_error", "=== 'User'"],
];
const dir = fs.mkdtempSync(path.join(process.cwd(), 'mut-'));
for (const f of ['x_scraper.test.mjs', 'package.json']) fs.copyFileSync(f, path.join(dir, f));
// 'junction': a plain symlink needs admin rights on Windows; other systems ignore the type (#411).
fs.symlinkSync(fs.realpathSync('node_modules'), path.join(dir, 'node_modules'), 'junction');
let caught = 0;
for (const [name, from, to] of MUTANTS) {
  const n = SRC.split(from).length - 1;
  if (n !== 1) { console.log(`SKIP (pattern found ${n}x): ${name}`); continue; }
  fs.writeFileSync(path.join(dir, 'x_scraper.js'), SRC.replace(from, to));
  const r = spawnSync(process.execPath, ['--test', 'x_scraper.test.mjs'], { cwd: dir, encoding: 'utf8', timeout: 120000 });
  const fails = (r.stdout.match(/^# fail (\d+)/m) || [])[1];
  const ok = r.status !== 0;
  if (ok) caught++;
  console.log(`${ok ? 'caught' : 'MISSED'}: ${name} (exit ${r.status}, failing tests ${fails ?? '?'})`);
}
fs.rmSync(dir, { recursive: true, force: true });
console.log(`mutants caught: ${caught}/${MUTANTS.length}`);
