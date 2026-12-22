"""Tests for tcs-workflows#394: NASA galleries (NASA_GALLERY_V1) and the NASA Science video player (NASA_VIDEO_PLAYER_V1).

Run:
    python working-files/python-scripts/test_article_scraper_394.py

Crawl4AI and lib_index (which lives only on the VPS) are stubbed, so this runs anywhere.

- A NASA gallery is a looping slider: its markdown held every slide, the slider's copies of them (each slide a picture,
  "Start", "End" and its caption) and a pager, so a page with five galleries had 57 Start lines.
  Each slide now appears once, with no Start/End lines or pager.
- A NASA Science video's Video.js player came through as text ("This is a modal window.", the caption colour menu,
  "Audio Track"). It's cut.

The fixtures are made up. RealRunFilesTests reads copies of real scraper runs when TCS_SCRAPER_RUNS names a folder of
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

NASA_URL = 'https://www.nasa.gov/centers-and-facilities/a-made-up-center/a-made-up-anniversary/'
SCI_URL = 'https://science.nasa.gov/missions/a-made-up-mission/a-made-up-story/'
UP = 'https://www.nasa.gov/wp-content/uploads/2026/11/'
INTRO = 'A made-up paragraph before the gallery.'
OUTRO = '### A made-up next section\nA made-up paragraph after the gallery.'


def _slide(name, caption, alt=''):
    return '![' + alt + '](' + UP + name + '?w=1024)\nStart\nEnd\n' + caption + '\n'


SLIDES = [('a.jpg', 'Caption of the first made-up picture.'), ('b.jpg', 'Caption of the second made-up picture.'),
          ('c.jpg', 'Caption of the third made-up picture.')]


def _gallery(order, pager=3):
    return ''.join(_slide(*SLIDES[i]) for i in order) + ''.join('  * %d\n' % (n + 1) for n in range(pager))


# The slider's order: the slides, their copies, and the first one again.
LOOPED = [0, 1, 2, 0, 1, 2, 0]
ONCE = ''.join('![](' + UP + n + '?w=1024)\n' + c + '\n' for n, c in SLIDES)

PLAYER = ('To view this video please enable JavaScript, and consider upgrading to a web browser that '
          '[supports HTML5 video](https://videojs.com/html5-video-support/)\n'
          '[no audio]\n'
          'Video Player is loading.\n'
          'Play Video\n'
          'Current Time 0:00\n'
          '/\n'
          'Duration 0:08\n'
          'Captions\n'
          '  * captions settings, opens captions settings dialog\n'
          '  * captions off\n'
          '\n\n'
          'Audio Track\n'
          '\n\n'
          'Picture-in-PictureFullscreen\n'
          'This is a modal window.\n'
          'Beginning of dialog window. Escape will cancel and close the window.\n'
          'Text ColorWhite Black Red Green Blue Yellow Magenta CyanOpacityOpaque Semi-Transparent\n'
          'Reset restore all settings to the default valuesDone\n'
          'Close Modal Dialog\n'
          'End of dialog window.\n')
CAPTION_AFTER = 'A made-up caption of the video, which stays.\n'


class NasaGalleryTests(unittest.TestCase):
    def test_each_slide_once_without_start_end_or_pager(self):
        body = INTRO + '\n' + _gallery(LOOPED) + '\n\n' + OUTRO
        self.assertEqual(A._site_post_process(NASA_URL, body), INTRO + '\n' + ONCE + '\n\n' + OUTRO)

    def test_nasa_science_too(self):
        body = INTRO + '\n' + _gallery(LOOPED) + '\n\n' + OUTRO
        self.assertEqual(A._site_post_process(SCI_URL, body), INTRO + '\n' + ONCE + '\n\n' + OUTRO)

    def test_a_copy_of_the_last_slide_first_keeps_the_first_seen_order(self):
        body = _gallery([2, 0, 1, 2, 0, 1, 2])
        out = A._site_post_process(NASA_URL, body)
        self.assertEqual([m for m in re.findall(r'/(\w)\.jpg', out)], ['c', 'a', 'b'])
        self.assertNotRegex(out, r'(?m)^(?:Start|End)$')

    def test_pictures_that_share_a_caption_stay_apart(self):
        body = ''.join(_slide(n, 'One made-up caption for three photos.') for n in ('a.jpg', 'b.jpg', 'c.jpg') * 2)
        out = A._site_post_process(NASA_URL, body)
        self.assertEqual(re.findall(r'/(\w)\.jpg', out), ['a', 'b', 'c'])
        self.assertEqual(out.count('One made-up caption'), 3)

    def test_a_caption_of_several_lines_stays_whole(self):
        caption = 'A made-up title\nA made-up description of the picture.\nMADE-UP CREDIT'
        body = _slide('a.jpg', caption) + _slide('b.jpg', 'Another.') + _slide('a.jpg', caption) + '  * 1\n  * 2\n'
        out = A._site_post_process(NASA_URL, body)
        self.assertEqual(out, '![](' + UP + 'a.jpg?w=1024)\n' + caption + '\n![](' + UP + 'b.jpg?w=1024)\nAnother.\n')

    def test_linked_slide_pictures(self):
        slide = '[![](' + UP + 'a.jpg?w=1024)](' + UP + 'a.jpg)\nStart\nEnd\nA made-up caption.\n'
        out = A._site_post_process(NASA_URL, slide * 3)
        self.assertEqual(out, '[![](' + UP + 'a.jpg?w=1024)](' + UP + 'a.jpg)\nA made-up caption.\n')

    def test_two_galleries(self):
        second = (_slide('d.jpg', 'Caption D.') + _slide('e.jpg', 'Caption E.')) * 2 + '  * 1\n  * 2\n'
        body = INTRO + '\n' + _gallery(LOOPED) + '\n\n' + OUTRO + '\n' + second + '\nEnd text.'
        out = A._site_post_process(NASA_URL, body)
        self.assertEqual(out, INTRO + '\n' + ONCE + '\n\n' + OUTRO + '\n![](' + UP + 'd.jpg?w=1024)\nCaption D.\n'
                         '![](' + UP + 'e.jpg?w=1024)\nCaption E.\n\nEnd text.')

    def test_start_and_end_words_in_text_stay(self):
        body = 'Start\nEnd\nA made-up list of words, not a gallery.\n  * 1\n  * 2'
        self.assertEqual(A._site_post_process(NASA_URL, body), body)

    def test_other_sites_untouched(self):
        url = 'https://www.nasaspaceflight.com/2026/12/a-story/'
        body = _gallery(LOOPED)
        self.assertEqual(A._site_post_process(url, body), body)


class NasaVideoPlayerTests(unittest.TestCase):
    def test_the_player_text_goes(self):
        body = INTRO + '\n\n' + PLAYER + CAPTION_AFTER + OUTRO
        self.assertEqual(A._site_post_process(SCI_URL, body), INTRO + '\n\n' + CAPTION_AFTER + OUTRO)

    def test_starting_at_the_loading_line(self):
        player = PLAYER.split('[no audio]\n', 1)[1]
        body = INTRO + '\n' + player + CAPTION_AFTER
        self.assertEqual(A._site_post_process(SCI_URL, body), INTRO + '\n' + CAPTION_AFTER)

    def test_without_the_dialogs_end_nothing_is_cut(self):
        body = INTRO + '\n' + PLAYER.replace('End of dialog window.\n', '') + CAPTION_AFTER
        self.assertEqual(A._site_post_process(SCI_URL, body), body)

    def test_an_end_far_away_isnt_this_players(self):
        body = 'Video Player is loading.\n' + ('A made-up long paragraph. ' * 300) + '\nEnd of dialog window.\nMore.'
        self.assertEqual(A._site_post_process(SCI_URL, body), body)

    def test_other_sites_untouched(self):
        url = 'https://spaceflightnow.com/2026/12/01/a-story/'
        body = INTRO + '\n' + PLAYER + CAPTION_AFTER
        self.assertEqual(A._site_post_process(url, body), body)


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
    def test_galleries_once_and_no_player(self):
        galleries = players = 0
        for url, body in _nasa_files():
            out = A._site_post_process(url, body)
            galleries += bool(re.search(r'(?m)^Start\nEnd$', body))
            players += 'End of dialog window.' in body
            # Each slide once: the pictures left are the ones outside the galleries, plus one per distinct slide.
            slides = re.findall(r'(?m)^[ \t]*\[?[ \t]*!\[[^\]\n]*\]\(([^)\s]+)[^)\n]*\)(?:[ \t]*\]\([^)\n]*\))?[ \t]*\n'
                                r'Start\nEnd\n([^\n]*)', body)
            expected = body.count('![') - len(slides) + len({(A._image_key(u), c) for u, c in slides})
            with self.subTest(url=url):
                self.assertNotRegex(out, r'(?m)^Start\nEnd$')
                self.assertNotIn('This is a modal window.', out)
                self.assertEqual(out.count('!['), expected)
        self.assertTrue(galleries and players)

    def test_files_without_either_are_unchanged_by_these_rules(self):
        for url, body in _nasa_files():
            if not re.search(r'(?m)^Start\nEnd$', body) and 'End of dialog window.' not in body:
                with self.subTest(url=url):
                    self.assertEqual(A._VIDEO_PLAYER.sub('', A._nasa_gallery_once(body)), body)


if __name__ == '__main__':
    unittest.main(verbosity=2)
