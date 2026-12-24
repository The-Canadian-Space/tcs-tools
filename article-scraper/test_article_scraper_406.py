"""Tests for tcs-workflows#406: NASA Scientific Visualization Studio pages (NASA_SVS_DOWNLOADS_V1, NASA_SVS_CREDITS_V1).

Run:
    python working-files/python-scripts/test_article_scraper_406.py

Crawl4AI and lib_index (which lives only on the VPS) are stubbed, so this runs anywhere.

A studio page (science.nasa.gov/svs/) kept two parts that aren't its text (about 1,000 of 7,900 characters on a 2026-12
page):
- under each video, the "Show downloads" button, a "Downloads" line and the list of links to its files. They go; the
  video's own caption after them stays;
- the "## Credits" table at the end (producers, editors, the public affairs officer). It goes.
The page's own text stays: its summary, the interview details and questions, and each video's caption. Other NASA
Science pages lose a "Show downloads" list too, but keep everything else; nasa.gov pages are untouched.

The fixtures are cut down from a real studio page's markdown (NASA's text is public domain); the people's names and the
file names are made up. RealRunFilesTests reads copies of real scraper runs when TCS_SCRAPER_RUNS names a folder of
them, and is skipped otherwise.
"""
import glob
import os
import re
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

SVS_URL = 'https://science.nasa.gov/svs/a-made-up-studio-page/'
ASSETS = 'https://assets.science.nasa.gov/content/dam/science/cds/svs/a010000/a015100/a015123/'
BANNER = ('[![](https://assets.science.nasa.gov/dynamicimage/assets/science/cds/svs/a010000/a015100/a015123/'
          'a-made-up-banner.png?w=2048&h=1246&fit=clip)](' + ASSETS + 'a-made-up-banner.png)\n')
SUMMARY = ('**_Quick Summary:_**\n'
           '**Extraordinary new views: With its expansive field of view, Roman\u2019s new views are revealing the '
           'cosmos in breathtaking, never-before-seen panoramic detail.**\n'
           '**_Interview Details:_  \n'
           'One-on-one, remote interviews are available on:  \n'
           'Tuesday, Dec. 8, from 6 a.m. - 2 p.m. EST  \n'
           '  \n'
           '_Suggested Questions:_  \n'
           '1. NASA just unveiled the first images from the Roman Space Telescope. Can you start by showing us a few '
           'of these new views, and walk us through what we\u2019re seeing?  \n'
           '2. These are some of the largest images of space that NASA has ever put out. How do they compare with '
           'other images we\u2019ve seen of space?**\n')


def _downloads(*names):
    return ('Show downloads\nDownloads\n'
            + ''.join('  * [%s (Original)MP4](%s%s "%s \\(Original\\) \\(12.34 MB\\)")\n' % (n, ASSETS, n, n)
                      for n in names)
            + '\n\n')


DOWNLOADS = _downloads('a-made-up-broll.mp4')
CAPTION = ('**Cut b-roll for the live shots. Graphics are separated by a slate with the associated question. TRT 7:22. '
           'No audio. B-roll goes with the following questions.  \n'
           '  \n'
           '1. NASA just unveiled the first images from the Roman Space Telescope. Can you start by showing us a few '
           'of these new views, and walk us through what we\u2019re seeing?**\n')
PEOPLE = 'https://science.nasa.gov/svs/search/?people='
CREDITS = ('## Credits  \n'
           '| **Producer**  |  [A. Made-Up Producer ](' + PEOPLE + 'A.%20Made-Up%20Producer)(eMITS)  \n'
           '[B. Made-Up Producer ](' + PEOPLE + 'B.%20Made-Up%20Producer)(NASA/GSFC)  |  \n'
           '| --- | --- |  \n'
           '| **Technical Support**  |  [C. Made-Up Support ](' + PEOPLE + 'C.%20Made-Up%20Support)(ADNET Systems, '
           'Inc.)  \n'
           ' |  \n'
           '| **Editors**  |  [D. Made-Up Editor ](' + PEOPLE + 'D.%20Made-Up%20Editor)(eMITS)  |  \n'
           '| **Public affairs officer**  |  [E. Made-Up Officer ](' + PEOPLE + 'E.%20Made-Up%20Officer)'
           '(NASA/GSFC)  |  \n'
           '|   |   |')
# The video player's text, which NASA_VIDEO_PLAYER_V1 (tcs-workflows#394) cuts, sat between the list and the caption.
PLAYER = ('To view this video please enable JavaScript, and consider upgrading to a web browser that '
          '[supports HTML5 video](https://videojs.com/html5-video-support/)\n'
          'Video Player is loading.\n'
          'Play Video\n'
          'This is a modal window.\n'
          'Close Modal Dialog\n'
          'End of dialog window.\n')
CHROME_BITS = ('Show downloads', 'Downloads', '.mp4', 'MB', '## Credits', 'Producer', 'Made-Up', 'Public affairs',
               'people=', '| --- |')


def _post(body, url=SVS_URL):
    return A._site_post_process(url, body)


class SvsDownloadsTests(unittest.TestCase):
    def test_the_list_goes_and_the_caption_stays(self):
        self.assertEqual(_post(SUMMARY + DOWNLOADS + CAPTION), SUMMARY.rstrip() + '\n\n' + CAPTION)

    def test_with_the_video_player_between_them(self):
        self.assertEqual(_post(SUMMARY + DOWNLOADS + PLAYER + CAPTION), SUMMARY.rstrip() + '\n\n' + CAPTION)

    def test_a_list_of_several_files(self):
        body = SUMMARY + _downloads('a.mp4', 'b.mp4', 'c.gif') + CAPTION
        self.assertEqual(_post(body), SUMMARY.rstrip() + '\n\n' + CAPTION)

    def test_two_videos_keep_both_captions(self):
        second = 'A made-up caption of the second video.\n'
        body = SUMMARY + DOWNLOADS + CAPTION + _downloads('second.mp4') + second
        self.assertEqual(_post(body), SUMMARY.rstrip() + '\n\n' + CAPTION.rstrip() + '\n\n' + second)

    def test_a_list_at_the_end(self):
        self.assertEqual(_post(SUMMARY + DOWNLOADS), SUMMARY.rstrip())

    def test_a_text_line_after_the_list_stays(self):
        # The list is its link lines only: a line of text, even a bullet, is the caption's.
        body = SUMMARY + DOWNLOADS.rstrip('\n') + '\n  * A made-up bullet of the caption, with no link\n' + CAPTION
        self.assertEqual(_post(body), SUMMARY.rstrip() + '\n\n  * A made-up bullet of the caption, with no link\n'
                         + CAPTION)

    def test_a_downloads_line_alone_stays(self):
        # "Downloads" without the button is the page's own word.
        body = SUMMARY + 'Downloads\n  * [a.mp4](' + ASSETS + 'a.mp4)\n' + CAPTION
        self.assertEqual(_post(body), body)


class SvsCreditsTests(unittest.TestCase):
    def test_the_table_goes(self):
        self.assertEqual(_post(SUMMARY + CAPTION + CREDITS), SUMMARY + CAPTION.rstrip())

    def test_text_after_a_blank_line_stays(self):
        after = 'A made-up line after the table.'
        self.assertEqual(_post(SUMMARY + CAPTION + CREDITS + '\n\n' + after),
                         SUMMARY + CAPTION.rstrip() + '\n\n' + after)

    def test_a_credits_heading_without_a_table_stays(self):
        body = SUMMARY + '## Credits\nA made-up paragraph under a heading of that name.'
        self.assertEqual(_post(body), body)

    def test_the_word_in_a_sentence_stays(self):
        body = SUMMARY + 'The made-up credits table was long.\n| a | b |\n'
        self.assertEqual(_post(body), body)


class SvsPageTests(unittest.TestCase):
    PAGE = BANNER + SUMMARY + DOWNLOADS + PLAYER + CAPTION + CREDITS
    CLEAN = BANNER + SUMMARY.rstrip() + '\n\n' + CAPTION.rstrip()

    def test_the_whole_page(self):
        self.assertEqual(_post(self.PAGE), self.CLEAN)

    def test_nothing_of_the_downloads_or_credits_is_kept(self):
        out = _post(self.PAGE)
        for bit in CHROME_BITS:
            with self.subTest(bit=bit):
                self.assertNotIn(bit, out)

    def test_the_pages_text_is_kept(self):
        out = _post(self.PAGE)
        for bit in ('Quick Summary', 'Interview Details', 'Suggested Questions', 'Cut b-roll for the live shots',
                    'walk us through what', 'a-made-up-banner.png'):
            with self.subTest(bit=bit):
                self.assertIn(bit, out)

    def test_other_nasa_science_pages_lose_only_the_lists(self):
        body = SUMMARY + DOWNLOADS + CAPTION + CREDITS
        for url in ('https://science.nasa.gov/missions/a-made-up-mission/a-made-up-story/',
                    'https://science.nasa.gov/a-made-up-page-about-svs/'):
            with self.subTest(url=url):
                self.assertEqual(_post(body, url), SUMMARY.rstrip() + '\n\n' + CAPTION + CREDITS)

    def test_nasa_gov_pages_untouched(self):
        body = SUMMARY + DOWNLOADS + CAPTION + CREDITS
        self.assertEqual(_post(body, 'https://www.nasa.gov/image-article/a-made-up-story/'), body)

    def test_other_sites_untouched(self):
        body = SUMMARY + DOWNLOADS + CAPTION + CREDITS
        self.assertEqual(_post(body, 'https://spaceflightnow.com/2026/12/01/a-story/'), body)


RUNS = os.environ.get('TCS_SCRAPER_RUNS', '')


def _nasa_files():
    out = []
    for path in sorted(glob.glob(os.path.join(RUNS, '*', 'article-*.md'))):
        with open(path, encoding='utf-8') as f:
            text = f.read()
        if not re.search(r'^\*\*Source:\*\* NASA(?: Science)?$', text, re.M):
            continue
        out.append((re.search(r'^\*\*URL:\*\* (\S+)', text, re.M).group(1), text.split('\n---\n\n')[-1]))
    return out


@unittest.skipUnless(RUNS and os.path.isdir(RUNS), 'set TCS_SCRAPER_RUNS to a folder of copied scraper runs')
class RealRunFilesTests(unittest.TestCase):
    def test_studio_pages_lose_the_lists_and_the_credits_and_keep_their_text(self):
        n = 0
        for url, body in _nasa_files():
            if not A._nasa_svs_page(url):
                continue
            n += 1
            out = A._site_post_process(url, body)
            with self.subTest(url=url):
                self.assertNotRegex(out, r'(?m)^(?:Show downloads|Downloads|#+ *Credits)\b')
                self.assertNotRegex(out, r'\]\([^)\s]*\.mp4\b')
                self.assertNotIn('people=', out)
                # The text above the first list, and every line of text between it and the credits (the captions).
                self.assertTrue(out.startswith(body[: body.index('\nShow downloads')]))
            middle = A._VIDEO_PLAYER.sub('', body)
            middle = re.split(r'\n#+ *Credits', middle[middle.index('\nShow downloads'):])[0]
            for line in middle.split('\n'):
                if line.strip() and not re.match(r'\s*(?:Show downloads|Downloads|[*-] \[)', line):
                    with self.subTest(url=url, line=line[:40]):
                        self.assertIn(line.rstrip(), out)
        self.assertTrue(n)

    def test_other_nasa_files_lose_only_their_download_lists(self):
        # Outside the studio the rule cuts only a "Show downloads" list: a file without one is unchanged, and a file
        # with one keeps every other line.
        saved, n, lists = A._nasa_svs_chrome, 0, 0
        try:
            for url, body in _nasa_files():
                if A._nasa_svs_page(url):
                    continue
                n += 1
                with_rule = A._site_post_process(url, body)
                A._nasa_svs_chrome = lambda text, credits=True: text
                without = A._site_post_process(url, body)
                A._nasa_svs_chrome = saved
                with self.subTest(url=url):
                    if 'Show downloads' not in body:
                        self.assertEqual(with_rule, without)
                        continue
                    lists += 1
                    self.assertNotRegex(with_rule, r'(?m)^(?:Show downloads|Downloads)\s*$')
                    listed = re.findall(r'(?m)^[ \t]*[*-][ \t]+\[[^\n]*$', without[without.index('Show downloads'):])
                    for line in without.split('\n'):
                        if line.strip() and line not in listed and not re.match(r'\s*(?:Show downloads|Downloads)\s*$', line):
                            self.assertIn(line.rstrip(), with_rule)
        finally:
            A._nasa_svs_chrome = saved
        self.assertTrue(n and lists)


if __name__ == '__main__':
    unittest.main(verbosity=2)
