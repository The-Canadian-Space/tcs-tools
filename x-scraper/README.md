# X Scraper

Node.js scraper for X (Twitter) feeds, invoked over SSH from the V3 blog
workflows. Replaces the old paid `twitterapi.io` integration.

## Where it runs

**Not this repo.** This folder mirrors what actually runs on the OVH VPS at:

```
/opt/tcs/scripts/x-scraper/
├── x_scraper.js           # main entry point
├── package.json           # dependencies (rettiwt-api only)
├── package-lock.json
├── node_modules/
├── .rettiwt-auth          # chmod 600, holds the Rettiwt apiKey
└── .burner-handle         # the burner's last known handle (not a secret; see the account check)
```

Sync this repo copy after any prod edit.

## How it's called

The Daily Broadcast V3 workflow (and any V3 workflow that pulls X posts) hits
it via an n8n SSH node with:

```
node /opt/tcs/scripts/x-scraper/x_scraper.js <BASE64_JSON>
```

Input JSON shape:

```json
{
  "feeds": [
    {
      "username":     "elonmusk",
      "display_name": "Elon Musk",
      "key":          "elon_musk",
      "any_words":    ["Starship","Falcon"],
      "exclude_retweets": true
    }
  ],
  "since_days":   7,
  "max_per_feed": 200,
  "run_id":       "568"
}
```

Two output modes matching `article_scraper.py`'s pattern:

- **INLINE** (no `run_id`): full markdown bodies inline in stdout JSON
- **FILE** (with `run_id`): per-feed `tweets-<key>.md` under
  `/opt/tcs/n8n/local_files/scraper-runs/<run_id>/`, slim `index.json` on
  stdout

## Stack

- **[Rettiwt-API](https://github.com/Rishikant181/Rettiwt-API)** 7.2.1 —
  self-hosted Node library that speaks X's undocumented internal API using an
  authenticated session (no paid tier, no rate-limit quota to buy)

That's the entire dependency graph. `package.json` (the VPS copy, 7.2.1 since
tcs-workflows#389; this copy caught up in tcs-workflows#411):

```json
{
  "name": "tcs-x-scraper",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "description": "TCS X (Twitter) scraper via Rettiwt-API. Replaces twitterapi.io.",
  "dependencies": {
    "rettiwt-api": "^7.2.1"
  }
}
```

## Auth

The `.rettiwt-auth` file (chmod 600, not committed) holds the Rettiwt session
apiKey. Regenerate via `rettiwt auth login` on the VPS if X invalidates the
session.

`rettiwt_probe.js` (here and on the VPS) checks every call the scraper needs,
read-only: account lookup, both timelines, search, a tweet, and the burner's
own account. Since tcs-workflows#411 it also runs the scraper's account check
(below): the burner's own handle looked up as a guest, and the error X puts
next to search's answer. Run it with
`node /opt/tcs/scripts/x-scraper/rettiwt_probe.js`. It needs `x_scraper.js`
next to it. The first line is the verdict, then the details as JSON:

```
account: suspended
```

- **`account: suspended`:** X has suspended the burner. A new key won't help:
  make a new burner account
  ([burner accounts](https://docs.thecanadian.space/infrastructure/burner-accounts/)).
- **`account: refused`:** search and the timeline both answer 401/403, or X
  sends code 326 (locked: unlock it in the browser) or 32/89/215 (the key is
  dead). Otherwise try a new key, then a new account. Code 64 on any call
  means `account: suspended`. The probe reads `.burner-handle` but never
  writes it.
- **Everything fails, the own-account call too:** the session is dead.
- **Only search fails:** X search is down. The scraper falls back to timelines.
  A `from:NASA` search with 0 tweets in 3 days counts as a failure (NASA posts
  every day; the suspended burner got exactly that).
- **Some calls give 404:** X retired them. Look for a rettiwt-api release.

It never prints response headers, which can carry cookies.

## Search, and the timeline fallback (tcs-workflows#296)

Each feed is a search first: `(from:<user>) since:<start>`, plus
`(w1 OR w2 ...)` when the feed has `any_words`.

**Search reads only one page.** rettiwt 7.x gives the next-page cursor as a
string, and the loop reads `next.value`. So every feed has at most 20 tweets
(X's page size) and stops there, whatever `max_per_feed` says. This is left
as it is on purpose: changing it would change what every blog gets.

**X search leaves native retweets out by default.** On 2026-11-21, 0 of the
936 tweets kept in `scraper-runs/` were retweets, even for feeds with
`exclude_retweets: false`.

**On 2026-11-21 X retired the search operation rettiwt-api 7.2.0 calls.** Its
new web client uses a new one, which rettiwt can't call yet. Since then:
- **When search fails** with anything but an auth error, the feed is read from
  the account's own tweets-and-replies timeline (UserTweetsAndReplies). The
  run's later feeds skip search.
- **When search answers 401/403** (since tcs-workflows#411), the timeline is
  tried too. If it reads, the feed is OK and carries `search_refused`. Either
  way the run's later feeds skip search: asking again only gets the same
  refusal. Before #411 a 401/403 skipped the timeline, so a suspended burner
  that search refused set `auth_failed` while its timelines still worked.
  The refusal itself never goes into a feed's `error`, because `auth_failed`
  reads the feeds' errors for 401/403 (#411 review: one refused search made
  every tweet of the run drop, depending on the feed order). A feed whose
  timeline then fails says `Search failed on page 1: X refused it; timeline
  fallback failed: ...` (that feed) or `Search skipped: X refused it earlier
  in this run; timeline fallback failed: ...` (later feeds). So only a
  timeline that is itself refused (401/403) sets `auth_failed`; a missing
  account or a 5xx there is that feed's error only. `search_error` holds the
  first search error, with its status.
- **When search returns no tweets,** the timeline is checked before the empty
  answer is believed. X has also answered the retired search with an empty
  success.
- **The timeline gets search's rules:**
  - the same window;
  - `exclude_replies` and `any_words` (whole words and quoted phrases, any
    case, also inside `#tags` and `@names`);
  - no native retweets;
  - at most 20 tweets, newest first;
  - posts by other accounts in a reply thread are dropped.
- **It reads up to 20 pages a feed.** That was about a week of @elonmusk, the
  busiest feed. If the cap stops it before the start of the window, the
  feed's markdown says how far back it read (a "Coverage note" line).
- **Rate limits per 15 minutes** (2026-11-21): 500 for UserTweetsAndReplies,
  50 for UserTweets, 150 for account lookups, 50 for search.

**New output fields** (added; nothing is renamed or removed):

| Field | Where | Meaning |
|---|---|---|
| `via` | each feed | `search` or `timeline` |
| `timeline_pages`, `coverage_partial`, `covered_since` | each feed read from the timeline | pages read; whether the page cap stopped it early; how far back it got, when it did |
| `search_empty` | each feed | search said 0, and the timeline had tweets |
| `timeline_checked`, `timeline_check_error` | each feed | search said 0, and whether the check ran |
| `search_down`, `search_error`, `timeline_feeds` | the run | search failed in this run, the first error, and how many feeds used the timeline |

The Healthcheck's X row shows yellow while `search_down` is true. When
rettiwt-api can search again, nothing needs changing: the scraper uses search
first on every run.

## The account check (tcs-workflows#411)

By 2026-12-24 X had suspended the burner account, and no run said it was
suspended. Search answered it with 0 tweets (some days with 403) while its
own details and timelines still read. On the 403 days `auth_failed` went true and the blogs
said the apiKey was dead, but a new key doesn't fix a suspended account. So
every run now says what state the account is in.

**Before the feeds, once per run** (`ACCOUNT_CHECK_V1`):

1. The burner's handle, from its own session (`user.details()`).
2. That handle looked up as a guest, with no apiKey, which is how everyone
   else sees the account. On its read-only days a suspended account still
   reads its own details, so the guest view is what says so. X answers
   `__typename: "UserUnavailable", reason: "Suspended"` for a suspended
   account, `"User"` for a healthy one, and an empty `data` for a handle that
   doesn't exist.

The check never stops the feeds and never fails the run. Each call gets 20
seconds; the guest client also has rettiwt's own 20-second request timeout,
so a hung guest request can't keep the process alive after the output is
written. It reads only the answer's body: the headers and request config
carry the session's cookies.

**The last known handle (`.burner-handle`).** X flips a suspended account
between read-only and fully refused: at 13:54Z on 2026-12-24 the burner's
session still read, and at 14:21Z every call failed, its own details too. So
each successful own lookup writes `{"handle": ..., "user_id": ...}` to
`.burner-handle`, next to `.rettiwt-auth`, but only when it changed. When the
own lookup fails, the guest check uses that handle
(`account_check.handle_cached: true`), but only when its `user_id` is the
current key's. rettiwt reads that id from the key's `twid` cookie, without
calling X. After an account swap, the new account's failed first lookups
are then never blamed on the old account's suspension. The file isn't used
when it isn't the JSON above, as with the plain handle an earlier build
wrote, or when the key's id can't be read. Without a usable handle, the
guest check is skipped. A read or write error never fails the run. Neither
value is a secret: the handle is in the public docs, and the id is public on X.

**X's error codes** (`X_CODES_V1`). Every error the burner's session gets (its
own lookup, search, the timeline reads) can carry X's error codes. The run
keeps them all in `account_check.x_codes`:

| Code | X says | Means |
|---|---|---|
| 64 | "Your account is suspended and is not permitted to access this feature" | `suspended` (X says so directly) |
| 326 | the account is temporarily locked | `refused`: locked. Chris unlocks it in the browser, or a new account |
| 32, 89, 215 | bad or expired authentication | `refused`: the key is dead |

Any other code (88 is a rate limit, for example) only shows in `x_codes`.
The guest lookup's codes don't count: they aren't the burner's session.

**During the feeds** (`SEARCH_GATE_V1`): as a suspended account, search
answers HTTP 200 with an error next to a partial answer:
`Closed gate stopped execution of the pipeline (LatestTabSrpDenySuspendedUsers)`.
rettiwt-api drops that error and returns an empty list, so the scraper reads
every answer's body through rettiwt's `responseMiddleware` and keeps X's
error messages. That gate means suspended, even when the guest check couldn't
tell. Another "Closed gate" counts against `ok` only when it is on search's
own answer (its `path` includes `search_timeline` or `search_by_raw_query`);
next to a timeline answer it only shows in `x_errors`.
The gate isn't seen when X sends it with no data at all: rettiwt 7.2.1 throws
that as a bare `Unknown error`, and the message is gone.

**`account_state`**, by precedence:

| State | When | What to do |
|---|---|---|
| `suspended` | the guest lookup says Suspended, search's gate says so, or X code 64 | make a new burner account; a new key won't help |
| `refused` | `auth_failed` (401/403 on search and on the timeline), or X code 326 (locked) or 32/89/215 (dead key) | locked: unlock it in the browser or a new account; otherwise run `rettiwt_probe.js`, then a new key or a new account |
| `unknown` | the check couldn't tell (a lookup failed, the handle wasn't found as guest, another gate on search, or search refused while the timelines read) | read `account_reason` |
| `ok` | the guest lookup says User, the own lookup worked, no search gate, nothing refused | nothing |

`auth_failed` keeps its meaning. A suspended account whose timelines still
read does not set it, because the blogs drop every tweet when it is true.

**New output fields** (added; nothing is renamed or removed):

| Field | Where | Meaning |
|---|---|---|
| `account_state` | the run | `ok`, `suspended`, `refused` or `unknown` (above) |
| `account_handle` | the run | the burner's handle: from its own lookup, else from `.burner-handle` (`handle_cached`), else `null` |
| `account_reason` | the run | one plain sentence on what is wrong and what to do; `null` when `ok`. For `suspended` it also says how many tweets the run still got from timelines |
| `account_check.guest` | the run | `User`, `Suspended`, `not_found`, `error`, or `skipped` (the own-handle lookup failed and no handle was cached, so the guest wasn't asked) |
| `account_check.handle_cached` | the run, when used | the own lookup failed, so the guest check used `.burner-handle` |
| `account_check.x_codes` | the run, when any | X's error codes the burner's session got, unique and sorted (table above) |
| `account_check.guest_error` | the run, when the guest lookup failed | the error, with its HTTP status and X's error codes |
| `account_check.own_error` | the run, when the own-handle lookup failed | the error, the same way |
| `account_check.search_gate` | the run, when search's gate closed | X's message (up to 200 characters) |
| `account_check.x_errors` | the run, when X put errors next to any answer | X's messages, each up to 200 characters, at most 10 |
| `search_refused`, `search_refused_status` | each feed | search answered 401/403 and the timeline read the feed |

The run that can't start Rettiwt at all (a broken apiKey) has
`account_state: "refused"` and `account_check.guest: "skipped"`.

## Tests

`x_scraper.test.mjs` drives the scraper with a fake X client (no network).
The #411 tests also fake the guest client and call the search gate the way
rettiwt's `responseMiddleware` does. It needs rettiwt-api installed next to
it, because `x_scraper.js` imports it.
`mutants296.cjs` breaks one rule at a time and checks that the tests catch it.

```
node --test x_scraper.test.mjs      # 51 tests
node mutants296.cjs                 # 54 mutants (one, "cap is max_per_feed", is skipped since #318)
```

On the VPS, run them in a scratch copy that links `node_modules` to
`/opt/tcs/scripts/x-scraper/node_modules`.

## Editing

Edit prod directly on the VPS, test with a manual run, then `cat` back into
this repo. `package.json` diffs should be treated the same way — bump on the
VPS, sync back.
