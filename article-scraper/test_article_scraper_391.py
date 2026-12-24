"""Tests for tcs-workflows#391: SpaceQ's paywall (SPACEQ_PAYWALL_V1) and its pages with no article (SPACEQ_NO_BODY_V1).

Run:
    python working-files/python-scripts/test_article_scraper_391.py

Crawl4AI and lib_index (which lives only on the VPS) are stubbed, so this runs anywhere.

From late 2026-11 SpaceQ's metered paywall cut some articles after two or three paragraphs and put its prompt in their
place: "You've read all free articles for the month", discount codes, a "Register now" offer and sign-in links. The
scraper indexed each as a whole article. Its subscriber-only briefing pages had no article at all, and the whole-page
fallback took the menus, the prices and the sign-in form. Now:
- the prompt never reaches the body;
- a cut-off article opens with PAYWALL_MARKER, as SpaceNews's paywalled stubs do, and its index entry says
  "paywalled": true. SPACEQ_PAYWALL_MODE (the project owner's decision, the TODO) can make it a failure instead;
- a SpaceQ page whose article element is missing or empty is a failure.

The fixtures are made up; the discount codes are fake. RealRunFilesTests reads copies of real scraper runs when
TCS_SCRAPER_RUNS names a folder of them (scraper-runs/<run>/article-*.md), and is skipped otherwise.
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

SQ_URL = 'https://spaceq.ca/a-made-up-story-for-tests/'
PARA_1 = ('A made-up Canadian company said Tuesday it had hired a new executive to lead its fundraising, for its rockets, '
          'its satellites and its planned spaceport.')
PARA_2 = ('The new hire ran a regional development agency for a decade, and the company said the work would start in '
          'January. The rest of this sentence is cut off by the paywall and its [link to a report](https://example.org/r')
TEASER = PARA_1 + '\n' + PARA_2
# SpaceQ's prompt, in the shape Crawl4AI gave it on 2026-12 pages. The codes are fake.
PROMPT = ('* * *\n'
          '### You\u2019ve read all free articles for the month  \n'
          '  \n'
          'Summer Discount Offers\n'
          '**Monthly subscription:** Use code **SAMPLE10** during checkout to try our monthly option.  \n'
          '  \n'
          '**Annual subscription:** Use code **SAMPLE20** during checkout for 10% off an annual subscription.\n'
          '* * *\n'
          'Register now and get  \n'
          '**3 free articles per month.**\n'
          'You\u2019ll get the **Short Cuts** and **Weekly Roundup** newsletters. Opt-out at any time.\n'
          '[ Register for free ](https://spaceq.ca/a-made-up-story-for-tests/#register_modal)\n'
          'Unlimited access to our  \n'
          '**daily news content**.\n'
          'See our monthly, annual and student offers. Support independent journalism.\n'
          'Subscribe\n'
          '[ Sign in to an existing account ](https://spaceq.ca/a-made-up-story-for-tests/#signin_modal)')
PROMPT_BITS = ('SAMPLE10', 'SAMPLE20', 'Use code', 'free articles', 'Discount Offers', 'Register now', 'Register for free',
               '#register_modal', '#signin_modal', 'Sign in to an existing account', 'Subscribe')
# About 5,000 characters, SpaceQ's usual length (its median is about 820 words).
FULL_ARTICLE = '\n'.join([PARA_1] + ['A made-up paragraph of the whole article, number %d, with no prompt after it.' % i
                                     for i in range(64)])

SQ_PAGE = ('<html><head><meta property="og:title" content="A made-up headline">'
           '<meta property="article:published_time" content="2026-12-16T18:31:57+00:00"></head>'
           '<body><div class="entry-content"><p>' + PARA_1 + '</p></div></body></html>')
# A briefing page: no div.entry-content, and the whole page is the site's chrome.
BRIEFING_PAGE = '<html><head><meta property="og:title" content="A briefing"></head><body><nav>Menu</nav></body></html>'
BRIEFING_WHOLE_PAGE = ('[![SpaceQ Media Inc.](https://spaceq.ca/wp-content/uploads/logo.png)](https://spaceq.ca/)\n'
                       '  * [Sign up for our Newsletters](https://spaceq.ca/newsletter-signup/)\n'
                       '  * [News](https://spaceq.ca/category/news/)\n'
                       '### Canada needs independent journalism.\n'
                       'Summer discount offers:  \n'
                       '**Monthly subscription:** Use code **SAMPLE10** during checkout.\n'
                       '## Monthly\n$1 per month\nSUBSCRIBE\n'
                       '## Sign in or register\nClose\nEmail address\nContinue with Google\n')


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


class SpaceQPromptTests(unittest.TestCase):
    def test_a_cut_off_article_is_marked_and_the_prompt_is_gone(self):
        out = A._site_post_process(SQ_URL, TEASER + '\n' + PROMPT)
        self.assertEqual(out, A.PAYWALL_MARKER + '\n\n' + TEASER)

    def test_no_bit_of_the_prompt_is_kept(self):
        out = A._site_post_process(SQ_URL, TEASER + '\n' + PROMPT)
        for bit in PROMPT_BITS:
            with self.subTest(bit=bit):
                self.assertNotIn(bit, out)

    def test_the_marker_is_the_same_as_spacenews(self):
        self.assertEqual(A.PAYWALL_MARKER, '[PAYWALL_BLOCKED]')
        spn = A._site_post_process('https://spacenews.com/x/', 'Teaser.\n### To continue reading this article:\nRegister.')
        self.assertTrue(spn.startswith(A.PAYWALL_MARKER + '\n\n'))

    def test_a_whole_article_is_untouched(self):
        self.assertEqual(A._site_post_process(SQ_URL, FULL_ARTICLE), FULL_ARTICLE)

    def test_the_related_heading_still_goes(self):
        self.assertEqual(A._site_post_process(SQ_URL, FULL_ARTICLE + '\n\n### _Related_'), FULL_ARTICLE)

    def test_without_the_meters_heading_a_short_text_is_still_cut_off(self):
        # A change of wording in the heading: the register and sign-in links after a short text are enough.
        prompt = PROMPT.replace('You\u2019ve read all free articles for the month', 'Keep reading SpaceQ')
        out = A._site_post_process(SQ_URL, TEASER + '\n' + prompt)
        self.assertEqual(out, A.PAYWALL_MARKER + '\n\n' + TEASER)

    def test_without_the_meters_heading_a_long_text_is_cleaned_not_marked(self):
        prompt = '\n'.join(line for line in PROMPT.split('\n') if 'free articles for the month' not in line)
        out = A._site_post_process(SQ_URL, FULL_ARTICLE + '\n' + prompt)
        self.assertEqual(out, FULL_ARTICLE)

    def test_a_straight_apostrophe_heading_counts(self):
        out = A._site_post_process(SQ_URL, FULL_ARTICLE + '\n' + PROMPT.replace('\u2019ve', "'ve"))
        self.assertEqual(out, A.PAYWALL_MARKER + '\n\n' + FULL_ARTICLE)

    def test_an_article_about_discounts_keeps_its_text(self):
        # Words from the prompt inside a sentence aren't the prompt.
        text = (FULL_ARTICLE + '\nThe agency said its discount offers for students would end, and readers could '
                'register now and get updates.\nMore text.')
        self.assertEqual(A._site_post_process(SQ_URL, text), text)

    def test_other_sites_untouched(self):
        url = 'https://www.nasaspaceflight.com/2026/12/a-story/'
        text = TEASER + '\n' + PROMPT
        self.assertNotIn(A.PAYWALL_MARKER, A._site_post_process(url, text))


class SpaceQScrapeTests(unittest.TestCase):
    def setUp(self):
        self._mode = A.SPACEQ_PAYWALL_MODE

    def tearDown(self):
        A.SPACEQ_PAYWALL_MODE = self._mode

    def test_the_default_is_the_teaser_as_for_spacenews(self):
        # The project owner's decision on tcs-workflows#391 (2026-12-22): a paywalled SpaceQ story comes through as
        # SpaceNews's do, the free part opened by the marker.
        self.assertEqual(A.SPACEQ_PAYWALL_MODE, 'teaser')

    def test_teaser_mode_keeps_the_free_paragraphs_marked(self):
        item, events = _scrape(SQ_URL, _result(SQ_URL, SQ_PAGE, TEASER + '\n' + PROMPT))
        self.assertTrue(item['has_content'])
        self.assertTrue(item['paywalled'])
        self.assertEqual(item['content'], A.PAYWALL_MARKER + '\n\n' + TEASER)
        self.assertEqual(item['scope'], 'article')
        self.assertIn('scrape_paywalled', [e['event'] for e in events])

    def test_drop_mode_makes_it_a_failure(self):
        A.SPACEQ_PAYWALL_MODE = 'drop'
        item, _ = _scrape(SQ_URL, _result(SQ_URL, SQ_PAGE, TEASER + '\n' + PROMPT))
        self.assertFalse(item['has_content'])
        self.assertTrue(item['paywalled'])
        self.assertTrue(item['error'].startswith('Paywalled'))
        self.assertEqual(item['content'], '')

    def test_a_prompt_with_no_free_text_is_a_failure_in_either_mode(self):
        for mode in ('teaser', 'drop'):
            with self.subTest(mode=mode):
                A.SPACEQ_PAYWALL_MODE = mode
                item, _ = _scrape(SQ_URL, _result(SQ_URL, SQ_PAGE, PROMPT))
                self.assertFalse(item['has_content'])
                self.assertTrue(item['error'].startswith('Paywalled'))

    def test_a_whole_article_has_no_flag(self):
        item, events = _scrape(SQ_URL, _result(SQ_URL, SQ_PAGE, FULL_ARTICLE))
        self.assertTrue(item['has_content'])
        self.assertNotIn('paywalled', item)
        self.assertEqual(item['content'], FULL_ARTICLE)
        self.assertNotIn('scrape_paywalled', [e['event'] for e in events])

    def test_a_paywalled_spacenews_stub_is_flagged_too(self):
        url = 'https://spacenews.com/a-made-up-story/'
        md = 'A made-up teaser.\n### To continue reading this article:\nRegister for a SpaceNews.com account.'
        item, _ = _scrape(url, _result(url, '<div class="entry-content"><p>x</p></div>', md))
        self.assertTrue(item['has_content'])
        self.assertTrue(item['paywalled'])
        self.assertTrue(item['content'].startswith(A.PAYWALL_MARKER))

    def test_a_briefing_page_with_no_article_is_a_failure(self):
        # The scoped pass finds nothing, and the unscoped retry gets the whole page.
        item, events = _scrape(SQ_URL, _result(SQ_URL, BRIEFING_PAGE, ''),
                               _result(SQ_URL, BRIEFING_PAGE, BRIEFING_WHOLE_PAGE))
        self.assertFalse(item['has_content'])
        self.assertTrue(item['error'].startswith('No article body'))
        self.assertEqual(item['content'], '')
        self.assertIn('scrape_no_article', [e['event'] for e in events])

    def test_a_first_pass_whole_page_is_a_failure_too(self):
        # WHOLE_PAGE_FAIL_V1 (tcs-workflows#392): a first-pass body on a page where the selector matched nothing
        # (selector_matched_nothing, when bs4 can count) is the whole page too, so it's a failure as well.
        item, events = _scrape(SQ_URL, _result(SQ_URL, BRIEFING_PAGE, FULL_ARTICLE))
        self.assertFalse(item['has_content'])
        self.assertTrue(item['error'].startswith("No article body: SpaceQ's article element"))
        self.assertEqual((item['scope'], item['scope_reason']), ('whole_page', 'selector_matched_nothing'))
        self.assertIn('scrape_no_article', [e['event'] for e in events])

    def test_another_sites_whole_page_is_a_failure_too(self):
        # WHOLE_PAGE_FAIL_V1 (tcs-workflows#392): authors get no whole page from any site (the project owner,
        # 2026-12-22). Other sites' error names the selector, the thing to fix.
        url = 'https://spaceflightnow.com/2026/12/01/a-story/'
        item, _ = _scrape(url, _result(url, '<p>Page.</p>', ''), _result(url, '<p>Page.</p>', 'Whole page text.'))
        self.assertFalse(item['has_content'])
        self.assertEqual(item['content'], '')
        self.assertTrue(item['error'].startswith('No article body: the selector found nothing (unscoped_retry)'))
        self.assertEqual(item['scope'], 'whole_page')


class SpaceQFileTests(unittest.TestCase):
    """The article file an author reads: the marker, the free paragraphs, and nothing of the prompt."""

    def test_the_file_has_the_marker_and_no_prompt(self):
        item, _ = _scrape(SQ_URL, _result(SQ_URL, SQ_PAGE, TEASER + '\n' + PROMPT))
        saved = A.SCRAPER_RUNS_ROOT
        with tempfile.TemporaryDirectory() as root:
            A.SCRAPER_RUNS_ROOT = root
            try:
                A._write_file_output([item], 'test-run', index_prefix='sq')
                with open(os.path.join(root, 'test-run', 'article-sq-0.md'), encoding='utf-8') as f:
                    text = f.read()
            finally:
                A.SCRAPER_RUNS_ROOT = saved
        body = text.split('\n---\n\n', 1)[1]
        self.assertTrue(body.startswith(A.PAYWALL_MARKER + '\n\n'))
        for bit in PROMPT_BITS:
            with self.subTest(bit=bit):
                self.assertNotIn(bit, text)


RUNS = os.environ.get('TCS_SCRAPER_RUNS', '')


def _article_files(source):
    """(url, body) for each article file from this source in the copied runs: the body is the text after the header
    and the image list, as the scraper wrote it."""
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
    def test_no_spaceq_body_keeps_the_prompt(self):
        files = _article_files('SpaceQ')
        self.assertTrue(files)
        for url, body in files:
            out = A._site_post_process(url, body)
            with self.subTest(url=url):
                self.assertIsNone(A._SPACEQ_PROMPT_LINE.search(out))
                self.assertNotRegex(out, r'Use code \*\*|#(?:register|signin)_modal')

    def test_every_cut_off_article_is_marked(self):
        n = 0
        for url, body in _article_files('SpaceQ'):
            if A._SPACEQ_METER.search(body) and A._spaceq_paywall(body)[0].strip():
                n += 1
                with self.subTest(url=url):
                    self.assertTrue(A._site_post_process(url, body).startswith(A.PAYWALL_MARKER + '\n\n'))
        self.assertTrue(n)

    def test_spaceq_bodies_without_the_prompt_are_unchanged(self):
        for url, body in _article_files('SpaceQ'):
            if not A._SPACEQ_PROMPT_LINE.search(body):
                with self.subTest(url=url):
                    self.assertEqual(A._site_post_process(url, body), body)


if __name__ == '__main__':
    unittest.main(verbosity=2)
