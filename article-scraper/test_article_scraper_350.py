"""Tests for tcs-workflows#350: BetaKit and Substack pages (BETAKIT_V1, SUBSTACK_V1).

Run:
    python article-scraper/test_article_scraper_350.py

Crawl4AI and lib_index (which lives only on the VPS) are stubbed, so this runs anywhere. The selection tests need
beautifulsoup4 (as the image-scope code does) and are skipped without it.

The fixtures copy the STRUCTURE of one BetaKit story page and one Substack podcast post, checked on 2026-12-25: class
names and nesting. All the text, names and picture addresses are made up.
"""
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
    from bs4 import BeautifulSoup
except ImportError:  # pragma: no cover
    BeautifulSoup = None

BK_URL = 'https://betakit.com/a-made-up-startup-opens-a-lab/'
SS_URL = 'https://madeupshow.substack.com/p/a-made-up-episode'

BK_HTML = """<html><head>
<meta property="og:title" content="A made-up startup opens a lab | BetaKit">
<meta property="og:image" content="https://cdn.example.org/wp-content/uploads/2026/10/lab-opening.webp">
<meta property="article:published_time" content="2026-10-01T11:30:15-04:00"></head><body>
<header class="bk-site-header"><nav><a href="/">Home</a></nav></header>
<main id="content" class="bk-article-page">
 <header class="bk-shell bk-article-header"><h1>A made-up startup opens a lab</h1></header>
 <div class="bk-shell bk-article-layout">
  <div class="bk-article-main">
   <div class="bk-article-media"><figure><img src="https://cdn.example.org/wp-content/uploads/2026/10/lab-opening.webp" width="1050" height="700" alt="Staff at the lab opening.">
    <figcaption>Image courtesy of Example Labs</figcaption></figure></div>
   <article class="single-box entry-content bk-story-complete post-1 post hentry">
    <p class="wp-block-paragraph">Example Labs has opened a made-up test lab in a made-up town.</p>
    <p class="wp-block-paragraph"><strong>RELATED:</strong> <a href="https://betakit.com/another-story/"><strong>Another made-up headline</strong></a></p>
    <p class="wp-block-paragraph">The lab will employ twelve invented people.</p>
    <p class="wp-block-paragraph"><em>Feature image courtesy Example Labs.</em></p>
   </article>
   <section class="bk-access-card">Keep reading. It's free. Enter your email.</section>
   <div class="single-box post-sponsor-box"><img src="https://cdn.example.org/wp-content/uploads/2025/05/sponsor-ad.jpg" width="300" height="250">Sponsored by a made-up brand</div>
   <div class="bk-article-end-links">Explore this topic Deep Tech</div>
  </div>
  <aside class="bk-article-rail">
   <article class="bk-story bk-story--rail"><img src="https://cdn.example.org/wp-content/uploads/2026/12/other-story.webp" width="600" height="400"><h3>Some other made-up story</h3></article>
  </aside>
 </div>
 <section class="bk-shell bk-related"><h2>Latest Posts</h2>
  <article class="bk-story"><img src="https://cdn.example.org/wp-content/uploads/2026/12/latest.webp" width="600" height="400">Latest made-up post</article></section>
</main></body></html>"""

SS_HTML = """<html><head>
<meta property="og:title" content="A made-up episode with a made-up guest">
<meta property="og:image" content="https://substackcdn.example.org/image/fetch/w_1200,h_600/cover.jpg"></head><body>
<div class="single-post"><article class="typography podcast-post post shows-post">
 <div class="shows-video-player-container"><div class="playerRoot"></div></div>
 <div class="main-content-and-sidebar">
  <div class="main-content">
   <div class="pubTheme"><h2 class="title">A made-up episode with a made-up guest</h2>
    <img class="img-avatar" src="https://substackcdn.example.org/image/fetch/w_36,h_36/avatar.png" alt="Made Up Show's avatar"></div>
   <div class="available-content"><div class="body markup">
    <div class="captioned-image-container"><figure><a class="image-link image2"><div class="image2-inset"><picture>
     <img class="sizing-normal" src="https://substackcdn.example.org/image/fetch/w_1456/https%3A%2F%2Fmedia.example.org%2Fepisode-cover.jpeg" width="1080" height="1080" alt="">
    </picture></div></a></figure></div>
    <p>In this made-up episode, the host talks with a made-up guest about made-up rockets.</p>
    <div><hr></div>
    <p class="button-wrapper"><a class="button primary" href="https://video.example.org/x"><span>Watch it on Video</span></a></p>
    <div class="youtube-wrap" id="youtube2-abc"><div class="youtube-inner"><iframe src="https://video.example.org/embed/abc"></iframe></div></div>
    <h3 class="header-anchor-post"><strong>Part one (02:13)</strong>
     <div class="pencraft header-anchor-parent"><button aria-label="Link" type="button">link</button></div></h3>
    <ul><li><p>The guest explains an invented plan.</p></li></ul>
    <div class="subscription-widget-wrap"><div class="subscription-widget">Subscribe to Made Up Show</div></div>
    <p><span>Visit the made-up site: </span><a href="https://example.org/">https://example.org/</a></p>
   </div></div>
  </div>
  <div class="sidebar"><div>Made Up Show: join the host, a made-up person.
   <img class="image-small" src="https://substackcdn.example.org/image/fetch/w_150,h_150/other-episode.jpeg" width="150" height="150"></div></div>
 </div></article></div></body></html>"""


def _select(html, url):
    """What Crawl4AI hands the markdown step: the elements the site's selector matches, minus its exclude list."""
    soup = BeautifulSoup(html, 'html.parser')
    site = A.config_for(url)
    for el in soup.select(site.get('exclude') or 'x-nothing'):
        el.decompose()
    return soup.select(site['selector'])


def _text(blocks):
    return re.sub(r'\s+', ' ', ' '.join(b.get_text(' ', strip=True) for b in blocks)).strip()


class ConfigTests(unittest.TestCase):
    def test_config_for_picks_the_entries(self):
        for url, key in ((BK_URL, 'betakit.com'),
                         ('https://www.betakit.com/a-made-up-story/', 'betakit.com'),
                         (SS_URL, 'substack.com'),
                         ('https://another-made-up-show.substack.com/p/x', 'substack.com'),
                         ('https://substack.com/home/post/p-1', 'substack.com')):
            with self.subTest(url=url):
                self.assertIs(A.config_for(url), A.SITE_CONFIG[key])

    def test_source_names(self):
        self.assertEqual(A.detect_source(BK_URL), 'BetaKit')
        self.assertEqual(A.detect_source('https://www.betakit.com/x/'), 'BetaKit')
        self.assertEqual(A.detect_source(SS_URL), 'Substack')
        self.assertEqual(A.detect_source('https://substack.com/p/x'), 'Substack')

    def test_lookalike_hosts_are_not_matched(self):
        for url in ('https://notbetakit.com/x', 'https://betakit.com.example.org/x', 'https://notsubstack.com/x'):
            with self.subTest(url=url):
                self.assertEqual(A.config_for(url), {})

    def test_selectors_are_safe_inside_crawl4ais_js_string(self):
        for key in ('betakit.com', 'substack.com'):
            site = A.SITE_CONFIG[key]
            for opt in ('selector', 'exclude', 'image_scope'):
                with self.subTest(site=key, option=opt):
                    self.assertNotIn('"', site.get(opt, ''))

    def test_run_config(self):
        bk = A.run_config_for(BK_URL).kwargs
        self.assertEqual(bk['target_elements'], ['article.entry-content'])
        self.assertNotIn('css_selector', bk)
        self.assertNotIn('excluded_selector', bk)
        ss = A.run_config_for(SS_URL).kwargs
        self.assertEqual(ss['target_elements'], ['div.body.markup'])
        self.assertEqual(ss['excluded_selector'], A.SITE_CONFIG['substack.com']['exclude'])
        self.assertNotIn('css_selector', ss)
        self.assertTrue(ss['remove_overlay_elements'])


@unittest.skipIf(BeautifulSoup is None, 'beautifulsoup4 is not installed')
class BetaKitSelectionTests(unittest.TestCase):
    def test_the_selector_is_the_story_alone(self):
        blocks = _select(BK_HTML, BK_URL)
        self.assertEqual(len(blocks), 1)
        text = _text(blocks)
        self.assertTrue(text.startswith('Example Labs has opened'))
        self.assertIn('twelve invented people', text)
        for chrome in ('Keep reading', 'Sponsored by', 'Explore this topic', 'Latest', 'other made-up story',
                       'Image courtesy of'):
            self.assertNotIn(chrome, text)

    def test_the_old_planned_selector_matches_nothing(self):
        # The class is on an <article>. The 2026-09-05 plan, div.entry-content, would have matched nothing.
        self.assertEqual(BeautifulSoup(BK_HTML, 'html.parser').select('div.entry-content'), [])

    def _images(self, html=BK_HTML):
        site = A.SITE_CONFIG['betakit.com']
        urls = re.findall(r'<img[^>]*src="([^"]+)"', html)
        images = [{'url': u, 'alt': ''} for u in urls]
        return [i['url'] for i in A._images_in_article(images, html, site['image_scope'], BK_URL,
                                                       keep_hero=site['image_scope_hero'])]

    def test_image_list_is_the_lead_photo_only(self):
        self.assertEqual(self._images(), ['https://cdn.example.org/wp-content/uploads/2026/10/lab-opening.webp'])

    def test_a_picture_inside_the_story_stays(self):
        html = BK_HTML.replace('<p class="wp-block-paragraph">The lab will',
                               '<figure><img src="https://cdn.example.org/wp-content/uploads/2026/10/inside.webp" '
                               'width="800" height="500"></figure><p class="wp-block-paragraph">The lab will')
        self.assertIn('https://cdn.example.org/wp-content/uploads/2026/10/inside.webp', self._images(html))
        self.assertEqual(len(self._images(html)), 2)


class BetaKitTextTests(unittest.TestCase):
    def test_related_line_is_cut(self):
        md = ('Example Labs has opened a lab.\n\n**RELATED:** [**Another made-up headline**](https://betakit.com/x/)\n\n'
              'The lab will employ twelve people.\n')
        out = A._site_post_process(BK_URL, md)
        self.assertNotIn('RELATED', out)
        self.assertNotIn('Another made-up headline', out)
        self.assertEqual(out, 'Example Labs has opened a lab.\n\nThe lab will employ twelve people.')

    def test_the_word_related_inside_a_sentence_stays(self):
        md = 'The firm said the delay was **related** to supply.\n\nRELATED parts arrived late.'
        self.assertEqual(A._site_post_process(BK_URL, md), md)

    def test_other_sites_are_untouched(self):
        md = '**RELATED:** [Headline](https://example.org/x)\n\nText.'
        self.assertEqual(A._site_post_process('https://spacenews.com/x/', md), md)


@unittest.skipIf(BeautifulSoup is None, 'beautifulsoup4 is not installed')
class SubstackSelectionTests(unittest.TestCase):
    def test_the_selector_is_the_post_text(self):
        blocks = _select(SS_HTML, SS_URL)
        self.assertEqual(len(blocks), 1)
        text = _text(blocks)
        self.assertTrue(text.startswith('In this made-up episode'))
        self.assertTrue(text.endswith('https://example.org/'))
        self.assertIn('The guest explains an invented plan.', text)
        self.assertIn('Part one (02:13)', text)

    def test_player_buttons_and_subscribe_box_are_excluded(self):
        text = _text(_select(SS_HTML, SS_URL))
        for chrome in ('Watch it on Video', 'video.example.org', 'Subscribe to Made Up Show', 'link'):
            self.assertNotIn(chrome, text)

    def test_page_chrome_is_outside_the_selector(self):
        text = _text(_select(SS_HTML, SS_URL))
        for chrome in ('join the host', "avatar", 'A made-up episode with a made-up guest'):
            self.assertNotIn(chrome, text)

    def test_available_content_is_not_selected_as_well(self):
        # Selecting both div.body.markup and div.available-content would give the post twice.
        self.assertNotIn('available-content', A.SITE_CONFIG['substack.com']['selector'])

    def test_image_list_is_the_episode_cover_only(self):
        site = A.SITE_CONFIG['substack.com']
        urls = re.findall(r'<img[^>]*src="([^"]+)"', SS_HTML)
        self.assertEqual(len(urls), 3)
        kept = [i['url'] for i in A._images_in_scope([{'url': u, 'alt': ''} for u in urls], SS_HTML,
                                                     site['image_scope'], SS_URL)]
        self.assertEqual(kept, [urls[1]])
        self.assertIn('episode-cover', kept[0])


QUOTE = 'Until now, a company working at this made-up scale would have had to go abroad to countries with older space programs.'


class BetaKitPullQuoteTests(unittest.TestCase):
    def _md(self, quote_block, para):
        return ('Example Labs has opened a made-up lab.\n\n' + quote_block + '\n\n' + para + '\n\nThe lab will employ twelve people.')

    def test_a_pull_quote_that_repeats_goes(self):
        block = '> \u201c' + QUOTE + '\u201d\n>\n> A Made-Up Person,  \n> Example Labs'
        para = '\u201c' + QUOTE[:-1] + ',\u201d the CEO told the outlet over email. \u201cBuilding it here keeps it here.\u201d'
        out = A._site_post_process(BK_URL, self._md(block, para))
        self.assertNotIn('A Made-Up Person', out)
        self.assertEqual(out.count('older space programs'), 1)
        self.assertIn('the CEO told the outlet', out)
        self.assertIn('twelve people', out)

    def test_a_quote_on_one_line_with_its_cite(self):
        block = '> \u201c' + QUOTE + '\u201d A Made-Up Person, Example Labs'
        out = A._site_post_process(BK_URL, self._md(block, '\u201c' + QUOTE + '\u201d the CEO said.'))
        self.assertNotIn('A Made-Up Person', out)

    def test_a_quote_that_does_not_repeat_stays(self):
        block = '> \u201c' + QUOTE + '\u201d\n>\n> A Made-Up Person'
        out = A._site_post_process(BK_URL, self._md(block, 'The CEO said something else entirely about the made-up plan.'))
        self.assertIn(block, out)

    def test_only_the_repeating_one_goes(self):
        other = 'A different made-up quote that is said once, and only once, in this whole story.'
        text = ('> ' + QUOTE + '\n\n> ' + other + '\n\nThe CEO said: ' + QUOTE + ' Then more text.')
        out = A._site_post_process(BK_URL, text)
        self.assertIn('> ' + other, out)
        self.assertNotIn('> ' + QUOTE, out)

    def test_a_short_blockquote_is_never_dropped(self):
        text = '> Yes.\n\nShe said so. Yes.'
        self.assertEqual(A._site_post_process(BK_URL, text), text)

    def test_other_sites_untouched(self):
        text = '> ' + QUOTE + '\n\n' + QUOTE
        self.assertEqual(A._site_post_process('https://spacenews.com/x/', text), text)


class SubstackTextTests(unittest.TestCase):
    NOTES = ('In this made-up episode, the host talks with a made-up guest.\n\n'
             '### About the guest\n\nThe guest founded a made-up firm.\n\n'
             'Connect with the Guest on LinkedIn: <https://www.linkedin.example/in/made-up-guest/?originalSubdomain=ca>\n'
            'Visit the Example Labs website: <https://www.example.org/>\n\n'
             '* * *\n\n'
             'Connect with the Host on LinkedIn: <https://linkedin.example/in/made-up-host>\n'
             'Visit the Made Up Capital website: [https://www.example.net/](https://www.example.net/)')

    def test_link_lists_and_the_rule_after_them_go(self):
        out = A._site_post_process(SS_URL, self.NOTES)
        self.assertNotIn('LinkedIn', out)
        self.assertNotIn('website', out)
        self.assertFalse(out.rstrip().endswith('* * *'))
        self.assertTrue(out.endswith('The guest founded a made-up firm.'))
        self.assertTrue(out.startswith('In this made-up episode'))

    def test_a_rule_with_text_after_it_stays(self):
        text = 'Intro.\n\n* * *\n\nMore of the notes.\n\nVisit the Example Labs website: <https://www.example.org/>'
        out = A._site_post_process(SS_URL, text)
        self.assertEqual(out, 'Intro.\n\n* * *\n\nMore of the notes.')

    def test_sentences_with_links_or_colons_stay(self):
        text = ('The host noted: [the report](https://example.org/r) was out, and it said a lot.\n\n'
                'Chapter two: the guest explains why the lab moved to a made-up town.\n\n'
                'Read it at https://example.org/r: it is short.\n\n'
                'Notes: see [the made-up page](https://example.org/p) for the details.')
        self.assertEqual(A._site_post_process(SS_URL, text), text)

    def test_other_sites_untouched(self):
        text = 'Visit the Example Labs website: <https://www.example.org/>'
        self.assertEqual(A._site_post_process('https://spacenews.com/x/', text), text)


class SubstackCutImageUrlTests(unittest.TestCase):
    FULL = ('https://substackcdn.com/image/fetch/$s_!4j3h!,w_1456,c_limit,f_auto,q_auto:good,fl_progressive:steep/'
            'https%3A%2F%2Fmedia.example.org%2Fpublic%2Fimages%2F42a5c425_3000x3000.jpeg')
    CUT = 'https://substackcdn.com/image/fetch/$s_!4j3h!'

    def _list(self, urls, page_url=SS_URL):
        media = {'images': [{'src': u, 'alt': '', 'width': 1080, 'height': 1080} for u in urls]}
        res = types.SimpleNamespace(media=media, url=page_url, html='', markdown='')
        return [i['url'] for i in A.collect_images(res, '')]

    def test_the_cut_off_form_is_dropped(self):
        out = self._list([self.FULL, self.CUT, self.CUT + ','])
        self.assertEqual(len(out), 1)
        self.assertIn('media.example.org', out[0])

    def test_the_full_url_alone_is_kept(self):
        self.assertEqual(len(self._list([self.FULL])), 1)

    def test_other_hosts_are_not_touched(self):
        other = 'https://cdn.example.org/image/fetch/abc'
        self.assertEqual(self._list([other], 'https://example.org/x'), [other])


if __name__ == '__main__':
    unittest.main(verbosity=2)
