"""Tests for tcs-workflows#392: an error page is a failure, never content (ERROR_PAGE_V1).

Run:
    python working-files/python-scripts/test_article_scraper_392.py

Crawl4AI and lib_index (which lives only on the VPS) are stubbed, so this runs anywhere.

On 2026-12-12 a NASA story's URL gave NASA's "page not found" page. The scoped pass found no article, the unscoped
retry took the whole page, and the scraper kept it: menus, no date, and pictures from other stories, indexed with
has_content true. Now a result is a failure when the server says the page is missing (HTTP 404 or 410) and the site's
selector found no article, or when its text is an error page's, read only in a whole-page result or a short body.

The fixtures are made up apart from the one sentence of NASA's 404 page the rule needs. RealRunFilesTests reads copies
of real scraper runs when TCS_SCRAPER_RUNS names a folder of them, and is skipped otherwise.
"""
import asyncio
import contextlib
import glob
import io
import json
import os
import sys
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

NASA_URL = 'https://www.nasa.gov/general/a-made-up-story-that-moved/'
# NASA is a strict_scope site: with no div.entry-content on the page, the scoped pass returns the head tags only.
NASA_SCOPED_NOTHING = ("<div class='crawl4ai-result'>\n"
                       '<meta property="og:image" content="https://www.nasa.gov/wp-content/themes/nasa/404-bg.jpg">\n'
                       '</div>')
NASA_404_WHOLE_PAGE = ('[ ![NASA Logo](https://www.nasa.gov/logo.png) ](https://www.nasa.gov/)\n'
                       '  * Explore\n'
                       '  * News & Events ### [News & Events ](https://www.nasa.gov/news/)\n'
                       '    * [ News Releases ](https://www.nasa.gov/news-releases/)\n'
                       '## Suggested Searches\n'
                       '  * [ Artemis ](https://www.nasa.gov/?search=Artemis)\n'
                       + '  * [ A menu item ](https://www.nasa.gov/a-page/)\n' * 300 +
                       '# 404\n'
                       'The cosmic object you were looking for has disappeared beyond the event horizon.\n'
                       '![404](https://www.nasa.gov/wp-content/themes/nasa/assets/images/404-bg.jpg)\n')
ARTICLE = '\n\n'.join('A made-up paragraph of a real article, number %d, about a launch and its payload.' % i
                      for i in range(60))
SPN_URL = 'https://spacenews.com/a-made-up-story/'


def _result(url, html='', markdown='', status=None):
    r = types.SimpleNamespace(url=url, html=html, markdown=markdown, success=True, media={'images': []})
    if status is not None:
        r.status_code = status
    return r


def _scrape(url, *results, title='A made-up headline'):
    queue = list(results)
    calls = []

    async def fake_fetch(crawler, u, cfg):
        calls.append(cfg.kwargs)
        return queue.pop(0), None, 1

    saved = A._fetch_with_retry
    A._fetch_with_retry = fake_fetch
    err = io.StringIO()
    try:
        with contextlib.redirect_stderr(err):
            item = asyncio.run(A.scrape_one(None, {'url': url, 'title': title}))
    finally:
        A._fetch_with_retry = saved
    return item, [json.loads(line) for line in err.getvalue().splitlines() if line.strip()], calls


class ErrorPageScrapeTests(unittest.TestCase):
    def test_nasas_404_through_the_whole_page_retry_is_a_failure(self):
        item, events, calls = _scrape(NASA_URL, _result(NASA_URL, NASA_SCOPED_NOTHING, ''),
                                      _result(NASA_URL, NASA_SCOPED_NOTHING, NASA_404_WHOLE_PAGE))
        self.assertEqual(len(calls), 2)
        self.assertFalse(item['has_content'])
        self.assertTrue(item['error'].startswith('Error page: the page says'))
        self.assertEqual((item['content'], item['images']), ('', []))
        self.assertIn('scrape_error_page', [e['event'] for e in events])

    def test_a_404_status_with_no_article_skips_the_whole_page_retry(self):
        item, events, calls = _scrape(NASA_URL, _result(NASA_URL, NASA_SCOPED_NOTHING, '', status=404))
        self.assertEqual(len(calls), 1)
        self.assertFalse(item['has_content'])
        self.assertEqual(item['error'], 'Error page: HTTP 404, page not found')
        self.assertEqual([e['event'] for e in events], ['scrape_error_page'])

    def test_a_410_status_too(self):
        item, _, _ = _scrape(NASA_URL, _result(NASA_URL, NASA_SCOPED_NOTHING, '', status=410))
        self.assertEqual(item['error'], 'Error page: HTTP 410, page gone')

    def test_a_404_status_on_a_whole_page_is_a_failure(self):
        url = 'https://spaceflightnow.com/2026/12/01/a-made-up-story/'
        item, _, _ = _scrape(url, _result(url, '<p>x</p>', ''),
                             _result(url, '<p>x</p>', 'Menus and a footer, no error wording.', status=404))
        self.assertFalse(item['has_content'])
        self.assertEqual(item['error'], 'Error page: HTTP 404, page not found')

    def test_an_article_the_selector_found_is_kept_whatever_the_status(self):
        page = '<div class="entry-content"><p>x</p></div>'
        item, _, _ = _scrape(SPN_URL, _result(SPN_URL, page, ARTICLE, status=404))
        self.assertTrue(item['has_content'])
        self.assertEqual(item['content'], ARTICLE)

    def test_a_200_status_changes_nothing(self):
        page = '<div class="entry-content"><p>x</p></div>'
        item, events, _ = _scrape(SPN_URL, _result(SPN_URL, page, ARTICLE, status=200))
        self.assertTrue(item['has_content'])
        self.assertNotIn('scrape_error_page', [e['event'] for e in events])

    def test_a_themes_short_not_found_body_is_a_failure(self):
        page = '<div class="entry-content"><p>x</p></div>'
        for text in ('Oops! That page can\u2019t be found.\nIt looks like nothing was found at this location.',
                     '## Page not found\nTry a search.',
                     '# 404 - Page Not Found\nTry a search.',
                     'Sorry, the page you are looking for does not exist.'):
            with self.subTest(text=text):
                item, _, _ = _scrape(SPN_URL, _result(SPN_URL, page, text))
                self.assertFalse(item['has_content'])
                self.assertTrue(item['error'].startswith('Error page: the page says'))

    def test_a_long_article_quoting_the_words_keeps_its_text(self):
        page = '<div class="entry-content"><p>x</p></div>'
        text = ARTICLE + '\n\nThe agency said the page you were looking for does not exist any more, and moved it.'
        item, _, _ = _scrape(SPN_URL, _result(SPN_URL, page, text))
        self.assertTrue(item['has_content'])

    def test_a_heading_that_starts_with_404_isnt_an_error(self):
        page = '<div class="entry-content"><p>x</p></div>'
        text = '## 404 days in orbit\nA made-up short story about a satellite.'
        item, _, _ = _scrape(SPN_URL, _result(SPN_URL, page, text))
        self.assertTrue(item['has_content'])

    def test_black_hole_wording_isnt_nasas_404(self):
        page = '<div class="entry-content"><p>x</p></div>'
        text = 'Gas that has disappeared beyond the event horizon cannot be seen again, the made-up paper says.'
        item, _, _ = _scrape(SPN_URL, _result(SPN_URL, page, text))
        self.assertTrue(item['has_content'])


class WholePageTests(unittest.TestCase):
    """WHOLE_PAGE_FAIL_V1: authors get only the article, so a whole page from any site is a failure, not content."""
    SFN = 'https://spaceflightnow.com/2026/12/01/a-made-up-story/'

    def test_a_whole_page_with_no_error_wording_is_a_failure(self):
        item, events, calls = _scrape(self.SFN, _result(self.SFN, '<p>x</p>', ''),
                                      _result(self.SFN, '<p>x</p>', 'A menu.\n\n' + ARTICLE + '\n\nA footer.'))
        self.assertEqual(len(calls), 2)
        self.assertFalse(item['has_content'])
        self.assertEqual((item['content'], item['images'], item['word_count']), ('', [], 0))
        self.assertEqual((item['scope'], item['scope_reason']), ('whole_page', 'unscoped_retry'))
        self.assertTrue(item['error'].endswith('Fix the selector in SITE_CONFIG'))
        self.assertEqual([e['event'] for e in events], ['scrape_recovered', 'scrape_whole_page', 'scrape_no_article'])

    def test_the_error_fits_the_healthchecks_reason(self):
        # The Healthcheck shows a failed scrape's error cut to 140 characters.
        for url in (self.SFN, 'https://spaceq.ca/a-made-up-story/'):
            item, _, _ = _scrape(url, _result(url, '<p>x</p>', ''), _result(url, '<p>x</p>', 'Whole page text.'))
            self.assertLessEqual(len(item['error']), 140, item['error'])
        item, _, _ = _scrape(SPN_URL, _result(SPN_URL, '<p>No entry-content here.</p>', 'Whole page text.'))
        self.assertLessEqual(len(item['error']), 140, item['error'])

    def test_an_error_page_keeps_its_own_reason(self):
        item, events, _ = _scrape(NASA_URL, _result(NASA_URL, NASA_SCOPED_NOTHING, ''),
                                  _result(NASA_URL, NASA_SCOPED_NOTHING, NASA_404_WHOLE_PAGE))
        self.assertTrue(item['error'].startswith('Error page:'))
        self.assertNotIn('scrape_no_article', [e['event'] for e in events])

    def test_the_article_the_selector_found_is_kept(self):
        page = '<div class="entry-content"><p>x</p></div>'
        item, events, _ = _scrape(SPN_URL, _result(SPN_URL, page, ARTICLE))
        self.assertTrue(item['has_content'])
        self.assertEqual(item['scope'], 'article')
        self.assertNotIn('scrape_no_article', [e['event'] for e in events])


class ErrorPageReasonTests(unittest.TestCase):
    def test_nothing_for_an_ordinary_result(self):
        self.assertEqual(A._error_page_reason(None, ARTICLE), '')
        self.assertEqual(A._error_page_reason(200, ''), '')

    def test_nasas_sentence_alone_is_enough(self):
        text = 'Menus.\nThe cosmic object you were looking for has disappeared beyond the event horizon.\nFooter.'
        self.assertIn('event horizon', A._error_page_reason(None, text, whole_page=True))

    def test_the_text_of_a_long_whole_page_is_read(self):
        self.assertTrue(A._error_page_reason(None, NASA_404_WHOLE_PAGE, whole_page=True))
        self.assertGreater(len(NASA_404_WHOLE_PAGE), A.ERROR_PAGE_TEXT_MAX_CHARS)
        self.assertEqual(A._error_page_reason(None, NASA_404_WHOLE_PAGE, whole_page=False), '')


RUNS = os.environ.get('TCS_SCRAPER_RUNS', '')


def _indexed_files():
    """(entry, body) for each article file in the copied runs that has an index entry."""
    out = []
    for ix in sorted(glob.glob(os.path.join(RUNS, '*', 'index.json'))):
        with open(ix, encoding='utf-8') as f:
            data = json.load(f)
        for entry in (data.get('articles', []) if isinstance(data, dict) else data):
            name = os.path.basename(entry.get('content_file') or '')
            path = os.path.join(os.path.dirname(ix), name)
            if name and os.path.isfile(path):
                with open(path, encoding='utf-8') as f:
                    out.append((entry, f.read().split('\n---\n\n')[-1]))
    return out


@unittest.skipUnless(RUNS and os.path.isdir(RUNS), 'set TCS_SCRAPER_RUNS to a folder of copied scraper runs')
class RealRunFilesTests(unittest.TestCase):
    def test_only_error_pages_are_caught(self):
        caught = []
        for entry, body in _indexed_files():
            if A._error_page_reason(None, body, whole_page=entry.get('scope') == 'whole_page'):
                caught.append(entry)
        self.assertTrue(caught)
        for entry in caught:
            with self.subTest(url=entry['url']):
                self.assertEqual(entry.get('scope'), 'whole_page')
                self.assertEqual(entry.get('source'), 'NASA')


if __name__ == '__main__':
    unittest.main(verbosity=2)
