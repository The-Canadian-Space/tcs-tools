"""Tests for tcs-workflows#405: SpaceNews's paywall prompt (SPN_PAYWALL_PROMPT_V1).

Run:
    python working-files/python-scripts/test_article_scraper_405.py

Crawl4AI and lib_index (which lives only on the VPS) are stubbed, so this runs anywhere.

A paywalled SpaceNews stub was flagged (PAYWALL_MARKER on top, "paywalled": true in the index), but SpaceNews's own
prompt stayed under the free paragraphs: "### To continue reading this article:", "Register for a SpaceNews.com
account or [sign in] to your existing account.", "Or get unlimited access to this and every article on
SpaceNews.com..." and a yearly price with "Subscribe now". Now:
- a flagged stub keeps its free paragraphs under the marker, and the prompt never reaches the body;
- the flag is the same as before: the check still reads the text with the prompt in it;
- a stub with no free paragraphs is a failure, as SpaceQ's is;
- a whole SpaceNews article is untouched.

No kept run held a paywalled SpaceNews page, so the fixtures are made up, in the shape the scraper's paywall comment
gives. RealRunFilesTests reads copies of real scraper runs when TCS_SCRAPER_RUNS names a folder of them
(scraper-runs/<run>/article-*.md), and is skipped otherwise.
"""
import asyncio
import contextlib
import glob
import io
import json
import os
import re
import sys
import tempfile
import types
import unittest

_crawl4ai = types.ModuleType('crawl4ai')


class _Config:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        for k, v in kwargs.items():
            setattr(self, k, v)


_crawl4ai.AsyncWebCrawler = object
_crawl4ai.BrowserConfig = _Config
_crawl4ai.CrawlerRunConfig = _Config
_crawl4ai.CacheMode = types.SimpleNamespace(BYPASS='bypass')
sys.modules.setdefault('crawl4ai', _crawl4ai)
_lib_index = types.ModuleType('lib_index')
_lib_index.upsert_entries = lambda *a, **k: None
sys.modules.setdefault('lib_index', _lib_index)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import article_scraper as A  # noqa: E402

SPN_URL = 'https://spacenews.com/a-made-up-story-for-tests/'
PARA_1 = ('A made-up launch company said Tuesday it had won a contract to fly a made-up payload in 2027, its first '
          'order from a government customer.')
PARA_2 = ('The company did not say what the contract was worth. Its chief executive said in an interview that the '
          'first flight would come from a made-up spaceport.')
TEASER = PARA_1 + '\n\n' + PARA_2
# SpaceNews's prompt, in the shape the scraper's paywall comment gives it. The price is a placeholder.
PROMPT = ('### To continue reading this article:\n'
          'Register for a SpaceNews.com account or [sign in](https://spacenews.com/a-made-up-sign-in/) to your '
          'existing account.\n'
          '  * A made-up line about what a free account gives\n'
          '  * Another made-up line about newsletters\n'
          '[Register](https://spacenews.com/a-made-up-register/)\n'
          'Or get unlimited access to this and every article on SpaceNews.com, with a made-up extra.\n'
          '$X /year  Subscribe now')
PROMPT_BITS = ('To continue reading', 'Register for a SpaceNews.com account', 'sign in', 'free account', 'Register',
               'unlimited access', '/year', 'Subscribe now')
# About 5,000 characters: a whole article, with no prompt.
FULL_ARTICLE = '\n\n'.join([PARA_1] + ['A made-up paragraph of the whole article, number %d, with no prompt after it.'
                                       % i for i in range(64)])

SPN_PAGE = ('<html><head><meta property="og:title" content="A made-up headline">'
            '<meta property="article:published_time" content="2026-12-16T18:31:57+00:00"></head>'
            '<body><div class="entry-content"><p>' + PARA_1 + '</p></div></body></html>')


def _result(url, html='', markdown='', images=None):
    return types.SimpleNamespace(url=url, html=html, markdown=markdown, success=True,
                                 media={'images': list(images or [])})


def _scrape(url, *results, title='A made-up headline'):
    queue = list(results)

    async def fake_fetch(crawler, u, cfg):
        return queue.pop(0), None, 1

    saved = A._fetch_with_retry
    A._fetch_with_retry = fake_fetch
    err = io.StringIO()
    try:
        with contextlib.redirect_stderr(err):
            item = asyncio.run(A.scrape_one(None, {'url': url, 'title': title}))
    finally:
        A._fetch_with_retry = saved
    return item, [json.loads(line) for line in err.getvalue().splitlines() if line.strip()]


class SpaceNewsPromptTests(unittest.TestCase):
    def test_a_stub_keeps_its_teaser_under_the_marker_and_loses_the_prompt(self):
        out = A._site_post_process(SPN_URL, TEASER + '\n' + PROMPT)
        self.assertEqual(out, A.PAYWALL_MARKER + '\n\n' + TEASER)

    def test_no_bit_of_the_prompt_is_kept(self):
        out = A._site_post_process(SPN_URL, TEASER + '\n' + PROMPT)
        for bit in PROMPT_BITS:
            with self.subTest(bit=bit):
                self.assertNotIn(bit, out)

    def test_the_marker_is_unchanged(self):
        self.assertEqual(A.PAYWALL_MARKER, '[PAYWALL_BLOCKED]')
        self.assertTrue(A._site_post_process(SPN_URL, TEASER + '\n' + PROMPT).startswith('[PAYWALL_BLOCKED]\n\n'))

    def test_the_flag_is_read_before_the_cut(self):
        # The paywall phrases are all in the prompt: read after the cut, the stub would not be flagged.
        self.assertEqual(A._site_post_process(SPN_URL, TEASER), TEASER)
        self.assertTrue(A._site_post_process(SPN_URL, TEASER + '\n' + PROMPT).startswith(A.PAYWALL_MARKER))

    def test_a_whole_article_is_untouched(self):
        self.assertEqual(A._site_post_process(SPN_URL, FULL_ARTICLE), FULL_ARTICLE)

    def test_a_page_over_the_size_limit_is_left_as_before(self):
        # The flag needs a page under 2,500 characters, as before #405. A page over it isn't flagged, so its text isn't
        # cut either: an author never gets a cut-off article with nothing to say so.
        text = FULL_ARTICLE + '\n' + PROMPT
        self.assertEqual(A._site_post_process(SPN_URL, text), text)

    def test_blank_lines_and_a_rule_above_the_prompt_go(self):
        out = A._site_post_process(SPN_URL, TEASER + '\n\n* * *\n\n' + PROMPT)
        self.assertEqual(out, A.PAYWALL_MARKER + '\n\n' + TEASER)

    def test_a_bold_heading_counts(self):
        prompt = PROMPT.replace('### To continue reading this article:', '**To continue reading this article:**')
        self.assertEqual(A._site_post_process(SPN_URL, TEASER + '\n' + prompt), A.PAYWALL_MARKER + '\n\n' + TEASER)

    def test_a_reworded_heading_goes_with_the_register_line(self):
        # A change of wording in the heading: the register line starts the cut, and the heading right above it goes.
        prompt = PROMPT.replace('To continue reading this article:', 'Keep reading SpaceNews')
        self.assertEqual(A._site_post_process(SPN_URL, TEASER + '\n' + prompt), A.PAYWALL_MARKER + '\n\n' + TEASER)

    def test_the_phrase_inside_a_sentence_isnt_the_prompt(self):
        first = 'A made-up teaser line, where a source said readers want to continue reading this article later.'
        out = A._site_post_process(SPN_URL, first + '\n' + PROMPT)
        self.assertEqual(out, A.PAYWALL_MARKER + '\n\n' + first)

    def test_other_sites_untouched(self):
        url = 'https://www.nasaspaceflight.com/2026/12/a-story/'
        text = TEASER + '\n' + PROMPT
        self.assertEqual(A._site_post_process(url, text), text)


class SpaceNewsScrapeTests(unittest.TestCase):
    def test_a_stub_is_flagged_with_its_teaser_and_no_prompt(self):
        item, _ = _scrape(SPN_URL, _result(SPN_URL, SPN_PAGE, TEASER + '\n' + PROMPT))
        self.assertTrue(item['has_content'])
        self.assertTrue(item['paywalled'])
        self.assertEqual(item['content'], A.PAYWALL_MARKER + '\n\n' + TEASER)

    def test_a_prompt_with_no_free_text_is_a_failure(self):
        item, _ = _scrape(SPN_URL, _result(SPN_URL, SPN_PAGE, PROMPT))
        self.assertFalse(item['has_content'])
        self.assertTrue(item['paywalled'])
        self.assertTrue(item['error'].startswith('Paywalled'))
        self.assertEqual(item['content'], '')

    def test_a_whole_article_has_no_flag(self):
        item, _ = _scrape(SPN_URL, _result(SPN_URL, SPN_PAGE, FULL_ARTICLE))
        self.assertTrue(item['has_content'])
        self.assertNotIn('paywalled', item)
        self.assertEqual(item['content'], FULL_ARTICLE)


class SpaceNewsFileTests(unittest.TestCase):
    """The article file an author reads: the marker, the free paragraphs, and nothing of the prompt."""

    def test_the_file_has_the_marker_and_no_prompt(self):
        item, _ = _scrape(SPN_URL, _result(SPN_URL, SPN_PAGE, TEASER + '\n' + PROMPT))
        saved = A.SCRAPER_RUNS_ROOT
        with tempfile.TemporaryDirectory() as root:
            A.SCRAPER_RUNS_ROOT = root
            try:
                A._write_file_output([item], 'test-run', index_prefix='spn')
                with open(os.path.join(root, 'test-run', 'article-spn-0.md'), encoding='utf-8') as f:
                    text = f.read()
            finally:
                A.SCRAPER_RUNS_ROOT = saved
        body = text.split('\n---\n\n')[-1]
        self.assertEqual(body.rstrip('\n'), A.PAYWALL_MARKER + '\n\n' + TEASER)
        for bit in PROMPT_BITS:
            with self.subTest(bit=bit):
                self.assertNotIn(bit, text)


RUNS = os.environ.get('TCS_SCRAPER_RUNS', '')


def _article_files(source):
    """(url, body) for each article file from this source in the copied runs."""
    out = []
    for path in sorted(glob.glob(os.path.join(RUNS, '*', 'article-*.md'))):
        with open(path, encoding='utf-8') as f:
            text = f.read()
        if '\n**Source:** ' + source + '\n' not in text:
            continue
        url = re.search(r'^\*\*URL:\*\* (\S+)', text, re.M)
        parts = text.split('\n---\n\n')
        if url and len(parts) >= 2:
            out.append((url.group(1), parts[-1]))
    return out


@unittest.skipUnless(RUNS and os.path.isdir(RUNS), 'set TCS_SCRAPER_RUNS to a folder of copied scraper runs')
class RealRunFilesTests(unittest.TestCase):
    def test_no_spacenews_file_is_changed_by_the_rule(self):
        files = _article_files('SpaceNews')
        self.assertTrue(files)
        for url, body in files:
            with self.subTest(url=url):
                self.assertIsNone(A._SPN_PROMPT_LINE.search(body))
                self.assertEqual(A._spn_paywall_prompt(body), body)


if __name__ == '__main__':
    unittest.main(verbosity=2)
