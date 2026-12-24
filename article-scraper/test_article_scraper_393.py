"""Tests for tcs-workflows#393: NASASpaceFlight's promo pictures (NSF_IMAGE_SCOPE_V1, NSF_PROMOS_V1) and SpaceNews's
podcast sponsor blocks (SPN_SPONSOR_V1).

Run:
    python working-files/python-scripts/test_article_scraper_393.py

Crawl4AI and lib_index (which lives only on the VPS) are stubbed, so this runs anywhere. The tests that act out the
image scope need BeautifulSoup, and are skipped without it.

- NSF's own shop, forum and holiday banners reached the image list ("These belong to this story only") in 28 of 41 NSF
  files in a 2026-12 audit, and one reached a body. The list now keeps the pictures inside the article's elements and
  the og:image hero, and drops NSF's campaign banners by name, shape or alt.
- A Space Minds episode page ends with its sponsor's block (a bold "sponsored by" line, the logo, the ad copy). It's cut
  from the body, and its logo leaves the image list; the episode's og:image picture takes its place.

The fixtures are made up. RealRunFilesTests reads copies of real scraper runs when TCS_SCRAPER_RUNS names a folder of
them, and is skipped otherwise.
"""
import asyncio
import contextlib
import glob
import io
import json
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

try:
    import bs4  # noqa: F401
    HAVE_BS4 = True
except Exception:
    HAVE_BS4 = False

NSF_URL = 'https://www.nasaspaceflight.com/2026/12/a-made-up-story/'
UP = 'https://www.nasaspaceflight.com/wp-content/uploads/2026/12/'
HERO = UP + 'made-up-hero-photo-1170x780.jpg'
BODY_1 = UP + 'Made-Up-Booster-On-The-Pad-1920x1281.jpg'
BODY_2 = UP + 'NSF-2026-12-01-10-00-00-000-1170x770.jpg'
SHOP = UP + 'shop-nsf-mission-holidays-600.jpg'
SITE_BANNER = UP + 'website_banner_holidays.webp'
FORUM = UP + 'forum_holidays-1920x410.jpg'
NEXT_CAMPAIGN = UP + 'spring_launch_party_3840x820-1920x410.jpg'   # a name with no promo word, but a banner's shape
PARA = 'A made-up paragraph about a booster rolling to the pad for a test, with nothing else in it.'


def _nsf_page():
    """NSF's shape: the hero above the article, the article in div.inner-post-entry.entry-content (a size variant of
    one picture in its srcset), and the promo banners in the header and sidebar, outside it."""
    return ('<html><head><meta property="og:image" content="' + HERO.replace('-1170x780', '') + '"></head><body>'
            '<header><a href="https://shop.nasaspaceflight.com/"><img src="' + SITE_BANNER + '"></a></header>'
            '<div class="post-image"><img src="' + HERO + '"></div>'
            '<div class="inner-post-entry entry-content"><p>' + PARA + '</p>'
            '<figure><img src="' + BODY_1.replace('-1920x1281', '-1170x780') + '" srcset="'
            + BODY_1 + ' 1920w, ' + BODY_1.replace('-1920x1281', '-768x512') + ' 768w"></figure>'
            '<p>' + PARA + '</p><img src="' + BODY_2 + '"></div>'
            '<aside><a href="https://shop.nasaspaceflight.com/"><img src="' + SHOP + '" alt="Shop NSF: Mission Holidays">'
            '</a><a href="https://forum.nasaspaceflight.com/"><img src="' + FORUM + '"></a>'
            '<img src="' + NEXT_CAMPAIGN + '"></aside></body></html>')


def _media(*urls):
    return [{'src': u, 'alt': '', 'width': 800, 'height': 450} for u in urls]


def _result(url, html='', markdown='', images=None):
    return types.SimpleNamespace(url=url, html=html, markdown=markdown, success=True,
                                 media={'images': list(images or [])})


def _scrape(url, res, title='A made-up headline'):
    async def fake_fetch(crawler, u, cfg):
        return res, None, 1

    saved = A._fetch_with_retry
    A._fetch_with_retry = fake_fetch
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            return asyncio.run(A.scrape_one(None, {'url': url, 'title': title}))
    finally:
        A._fetch_with_retry = saved


def _urls(images):
    return [i['url'] for i in images]


class NsfImageScopeTests(unittest.TestCase):
    def test_the_config(self):
        cfg = A.config_for(NSF_URL)
        self.assertEqual(cfg['image_scope'], cfg['selector'])
        self.assertTrue(cfg['image_scope_every'] and cfg['image_scope_hero'])

    @unittest.skipUnless(HAVE_BS4, 'needs BeautifulSoup')
    def test_only_the_article_and_its_hero_stay(self):
        images = [{'url': u, 'alt': ''} for u in (SITE_BANNER, HERO, BODY_1, BODY_2, SHOP, FORUM, NEXT_CAMPAIGN)]
        out = A._images_in_article(images, _nsf_page(), A.config_for(NSF_URL)['image_scope'], NSF_URL, keep_hero=True)
        self.assertEqual(_urls(out), [HERO, BODY_1, BODY_2])

    @unittest.skipUnless(HAVE_BS4, 'needs BeautifulSoup')
    def test_without_the_hero_rule_the_hero_goes(self):
        images = [{'url': HERO, 'alt': ''}, {'url': BODY_2, 'alt': ''}]
        out = A._images_in_article(images, _nsf_page(), 'div.entry-content', NSF_URL)
        self.assertEqual(_urls(out), [BODY_2])

    @unittest.skipUnless(HAVE_BS4, 'needs BeautifulSoup')
    def test_every_matching_element_counts(self):
        # target_elements reads every match, so a picture in a second matching element is the article's too.
        html = ('<div class="entry-content"><p>One.</p></div><div class="ad"><img src="' + SHOP + '"></div>'
                '<div class="entry-content"><img src="' + BODY_2 + '"></div>')
        out = A._images_in_article([{'url': BODY_2, 'alt': ''}, {'url': SHOP, 'alt': ''}], html, 'div.entry-content')
        self.assertEqual(_urls(out), [BODY_2])

    @unittest.skipUnless(HAVE_BS4, 'needs BeautifulSoup')
    def test_a_selector_that_matches_nothing_leaves_the_list(self):
        images = [{'url': SHOP, 'alt': ''}]
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            out = A._images_in_article(images, '<main><img src="x.jpg"></main>', 'div.entry-content', NSF_URL)
        self.assertEqual(out, images)
        self.assertEqual([json.loads(line)['event'] for line in err.getvalue().splitlines()], ['image_scope_unmatched'])

    @unittest.skipUnless(HAVE_BS4, 'needs BeautifulSoup')
    def test_the_scrape_lists_no_promo(self):
        media = _media(SITE_BANNER, HERO, BODY_1, BODY_2, SHOP, FORUM, NEXT_CAMPAIGN)
        item = _scrape(NSF_URL, _result(NSF_URL, _nsf_page(), PARA + '\n\n' + PARA, media))
        self.assertEqual(_urls(item['images']), [HERO, BODY_1, BODY_2])

    def test_other_scoped_sites_keep_their_rule(self):
        for url in ('https://www.stokespace.com/news/x', 'https://europeanspaceflight.com/x/'):
            with self.subTest(url=url):
                self.assertFalse(A.config_for(url).get('image_scope_every'))


class NsfPromoTests(unittest.TestCase):
    """The promo rule alone: what the scope keeps inside the article, and a crawl without bs4."""

    def test_campaign_pictures_are_promos(self):
        for u, alt in ((SHOP, ''), (SITE_BANNER, ''), (FORUM, ''), (NEXT_CAMPAIGN, ''),
                       (UP + 'desktop_shop_BFCM.webp', ''), (UP + 'Starship_Flight_16_Patch_v2_Forum_Banner-1920x410.png', ''),
                       (UP + 'Starship_Flight_15_v2_Desktop_Shop_Header.webp', ''),
                       (UP + 'any-picture.jpg', 'Shop NSF: Mission Holidays')):
            with self.subTest(u=u):
                self.assertTrue(A._nsf_promo(u, alt))

    def test_article_photos_are_not(self):
        for u in (HERO, BODY_1, BODY_2, UP + 'Workshop-at-the-launch-site-1920x1080.jpg', UP + 'IMG_2988.jpeg',
                  UP + 'Ship-44-Rolling-to-the-Pad-scaled.jpg', UP + 'forumla-one-car.jpg'):
            with self.subTest(u=u):
                self.assertFalse(A._nsf_promo(u, 'A booster on the pad'))

    def test_the_list_filter_drops_them(self):
        images = [{'url': u, 'alt': ''} for u in (HERO, SITE_BANNER, BODY_2, FORUM, NEXT_CAMPAIGN)]
        images.append({'url': SHOP, 'alt': 'Shop NSF: Mission Holidays'})
        self.assertEqual(_urls(A._filter_cruft_images(NSF_URL, images)), [HERO, BODY_2])

    def test_the_body_loses_them_linked_or_not(self):
        body = (PARA + '\n![](' + BODY_2 + ')\n' + PARA + '\n[![Shop NSF: Mission Holidays](' + SHOP
                + ')](https://shop.nasaspaceflight.com/)\n![](' + UP + 'desktop_shop_BFCM.webp)\n')
        self.assertEqual(A._site_post_process(NSF_URL, body), PARA + '\n![](' + BODY_2 + ')\n' + PARA + '\n')

    def test_other_sites_keep_a_banner_named_picture(self):
        url = 'https://spaceflightnow.com/2026/12/01/x/'
        images = [{'url': 'https://spaceflightnow.com/wp-content/uploads/2026/12/mission_banner-1920x410.jpg', 'alt': ''}]
        self.assertEqual(A._filter_cruft_images(url, images), images)
        body = 'Text.\n![](https://spaceflightnow.com/wp-content/uploads/2026/12/mission_banner-1920x410.jpg)\n'
        self.assertEqual(A._site_post_process(url, body), body)


SPN_URL = 'https://spacenews.com/a-made-up-episode/'
SPN_PHOTO = 'https://spacenews.com/wp-content/uploads/2026/12/space-minds-made-up-guest-2000-1500.jpg'
SPN_LOGO = 'https://i0.wp.com/spacenews.com/wp-content/uploads/2026/11/Made_Up_Sponsor_Wordmark-2.png'
EPISODE = ('In this episode of Space Minds, a made-up host speaks with a made-up guest about small satellite '
           'constellations and what governments buy.')
SPONSOR_LINKED = ('**This episode is sponsored by A Made-Up Sponsor**\n'
                  '[![](' + SPN_LOGO + '?resize=780%2C234&ssl=1)](https://example.org/sponsor/)\n'
                  'A made-up sponsor builds made-up satellites for every made-up mission, from modules to fleets.')
SPONSOR_PLAIN = ('**Sponsored by**\n'
                 '![](https://i0.wp.com/spacenews.com/wp-content/uploads/2026/08/image001.jpg?resize=578%2C72&ssl=1)\n'
                 'A made-up company has supported every made-up mission since 1969.\n'
                 '* * *')


class SpaceMindsSponsorTests(unittest.TestCase):
    def test_the_sponsor_block_is_cut(self):
        for block in (SPONSOR_LINKED, SPONSOR_PLAIN):
            with self.subTest(block=block[:30]):
                self.assertEqual(A._site_post_process(SPN_URL, EPISODE + '\n' + block), EPISODE)

    def test_a_trailing_period_variant(self):
        block = SPONSOR_LINKED.replace('Sponsor**', 'Sponsor.**')
        self.assertEqual(A._site_post_process(SPN_URL, EPISODE + '\n' + block), EPISODE)

    def test_a_page_that_isnt_an_episode_keeps_its_text(self):
        text = 'A made-up report.\n**Sponsored by A Made-Up Company**\nThe report itself, which is the article.'
        self.assertEqual(A._site_post_process(SPN_URL, text), text)

    def test_its_logo_leaves_the_list(self):
        images = [{'url': SPN_LOGO + '?ssl=1', 'alt': ''}, {'url': SPN_PHOTO, 'alt': ''}]
        out = A._drop_sponsor_images(SPN_URL, EPISODE + '\n' + SPONSOR_LINKED, images)
        self.assertEqual(_urls(out), [SPN_PHOTO])

    def test_the_scrape_lists_the_episodes_picture_not_the_logo(self):
        html = ('<html><head><meta property="og:image" content="' + SPN_PHOTO + '"></head>'
                '<body><div class="entry-content"><p>x</p></div></body></html>')
        item = _scrape(SPN_URL, _result(SPN_URL, html, EPISODE + '\n' + SPONSOR_LINKED, _media(SPN_LOGO + '?ssl=1')))
        self.assertEqual(item['content'], EPISODE)
        self.assertEqual(_urls(item['images']), [SPN_PHOTO])

    def test_other_sites_untouched(self):
        url = 'https://spacepolicyonline.com/news/x/'
        self.assertEqual(A._site_post_process(url, EPISODE + '\n' + SPONSOR_LINKED), EPISODE + '\n' + SPONSOR_LINKED)
        images = [{'url': SPN_LOGO, 'alt': ''}]
        self.assertEqual(A._drop_sponsor_images(url, EPISODE + '\n' + SPONSOR_LINKED, images), images)


RUNS = os.environ.get('TCS_SCRAPER_RUNS', '')


def _files(source):
    """(url, image list, body) for each article file from this source in the copied runs."""
    out = []
    for path in sorted(glob.glob(os.path.join(RUNS, '*', 'article-*.md'))):
        with open(path, encoding='utf-8') as f:
            text = f.read()
        if '\n**Source:** ' + source + '\n' not in text:
            continue
        url = re.search(r'^\*\*URL:\*\* (\S+)', text, re.M).group(1)
        m = re.search(r'## Images available in this article\n(.*?)\n---\n', text, re.S)
        images = [{'url': u, 'alt': a} for a, u in re.findall(r'!\[([^\]\n]*)\]\(([^)\s]+)\)', m.group(1))] if m else []
        out.append((url, images, text.split('\n---\n\n')[-1]))
    return out


@unittest.skipUnless(RUNS and os.path.isdir(RUNS), 'set TCS_SCRAPER_RUNS to a folder of copied scraper runs')
class RealRunFilesTests(unittest.TestCase):
    def test_no_nsf_list_or_body_keeps_a_promo(self):
        files = _files('NASASpaceFlight')
        self.assertTrue(files)
        for url, images, body in files:
            with self.subTest(url=url):
                self.assertFalse([i for i in A._filter_cruft_images(url, images) if A._nsf_promo(i['url'], i['alt'])])
                pics = re.findall(r'!\[([^\]\n]*)\]\(([^)\s]+)', A._site_post_process(url, body))
                self.assertFalse([u for a, u in pics if A._nsf_promo(u, a)])

    def test_nsf_keeps_every_other_picture(self):
        for url, images, body in _files('NASASpaceFlight'):
            with self.subTest(url=url):
                self.assertEqual(A._filter_cruft_images(url, images),
                                 [i for i in images if not A._nsf_promo(i['url'], i['alt'])])

    def test_no_episode_keeps_its_sponsor(self):
        n = 0
        for url, images, body in _files('SpaceNews'):
            if A._spn_sponsor_start(body) < 0:
                continue
            n += 1
            with self.subTest(url=url):
                out = A._site_post_process(url, body)
                self.assertNotRegex(out, r'(?i)\*\*\s*(?:this episode is )?sponsored by')
                self.assertTrue(out.startswith('In this episode'))
                logos = {A._image_key(u) for u in re.findall(r'!\[[^\]\n]*\]\(([^)\s]+)', body[A._spn_sponsor_start(body):])}
                self.assertFalse([i for i in A._drop_sponsor_images(url, body, images)
                                  if A._image_key(i['url']) in logos])
        self.assertTrue(n)


if __name__ == '__main__':
    unittest.main(verbosity=2)
