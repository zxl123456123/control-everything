"""Verify fixed-source extraction and retain distinct live capture evidence."""
import argparse
from datetime import datetime, timezone
from email.message import Message
import hashlib
import io
import json
from pathlib import Path
import socket
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

from control_everything.workspace import news_article as content
from importlib.util import find_spec

ROOT = Path(__file__).resolve().parent

def load_cached(data, directory, *, retry=False):
    def commit(identity, payload, html):
        root = Path(directory)
        root.mkdir(parents=True, exist_ok=True)
        if html is not None:
            (root / (identity + '.html')).write_bytes(html)
        (root / (identity + '.json')).write_bytes(payload)
        return True
    return content.load_article(data, directory, retry=retry, commit_cache=commit)


def item(source_id, url, summary='Source-provided summary.'):
    return {'id': hashlib.sha256((source_id + ':' + url).encode()).hexdigest()[:24],
            'source_id': source_id, 'url': url, 'title': 'Article test', 'summary': summary,
            'fetched_at': '2026-10-22T00:00:00+00:00'}


@unittest.skipUnless(find_spec('trafilatura'), 'Install the news extra to verify extraction')
class ArticleTests(unittest.TestCase):
    def image_html(self, inner):
        paragraph = 'Measured coding results are described alongside their methods and limitations. ' * 7
        return ('<html><body><article><h1>Research report</h1><p>' + paragraph + '</p>' +
                inner + '<p>' + paragraph + '</p></article></body></html>').encode()

    def test_article_images_preserve_figure_alt_caption_and_choose_readable_srcset(self):
        html = self.image_html('<figure><img src="/chart-small.webp" alt="Accuracy &amp; cost" '
                               'srcset="/chart-small.webp 400w, /chart-readable.webp 1200w, /chart-huge.webp 2400w">'
                               '<figcaption>Measured <em>results</em>, with confidence intervals.</figcaption></figure>')
        images = content.extract_images(html, 'https://blog.google/article')
        self.assertEqual(images, [{'url': 'https://blog.google/chart-readable.webp',
                                  'alt': 'Accuracy & cost',
                                  'caption': 'Measured results, with confidence intervals.', 'kind': 'body'}])

    def test_image_urls_reject_unsafe_schemes_hosts_ports_and_credentials(self):
        for value in ('javascript:alert(1)', 'data:image/png;base64,AAAA', 'file:///image.png',
                      'http://blog.google/chart.png', '//127.0.0.1/chart.png',
                      'https://localhost/chart.png', 'https://blog.google.evil.test/chart.png',
                      'https://blog.google:444/chart.png', 'https://u:p@blog.google/chart.png',
                      'https://storage.googleapis.com/another-bucket/chart.png',
                      'https://blog.google/chart.svg', 'https://blog.google/chart.png#fragment',
                      'https://blog.google/chart.png\nHeader'):
            with self.subTest(value=value):
                self.assertIsNone(content._image_url(value, 'https://blog.google/article'))
        self.assertEqual(content._image_url('../chart.png', 'https://blog.google/articles/one'),
                         'https://blog.google/chart.png')

    def test_images_ignore_decorations_hidden_navigation_tracking_and_duplicates(self):
        html = self.image_html('<nav><img src="/navigation.png"></nav>'
                               '<figure><img src="/chart.png" alt="Result chart"></figure>'
                               '<figure><img src="/chart.png" alt="Duplicate chart"></figure>'
                               '<img src="/logo.png"><img src="/tiny.png" width="1" height="1">'
                               '<div hidden><img src="/hidden.png"></div>'
                               '<div style="display:none"><img src="/invisible.png"></div>'
                               '<img src="https://127.0.0.1/private.png">'
                               '<img src="data:image/png;base64,AAAA">')
        images = content.extract_images(html, 'https://blog.google/article')
        self.assertEqual([row['url'] for row in images], ['https://blog.google/chart.png'])

    def test_text_only_article_has_no_invented_images(self):
        self.assertEqual(content.extract_images(self.image_html(''), 'https://blog.google/article'), [])

    def test_cover_urls_exclude_shared_brand_images_and_limit_infoq_cdn(self):
        qbitai = 'https://www.qbitai.com/article'
        for image in ('/images/qbitai-logo-1.png', '/qbitai_icon.png', '/image%2Dlogo.png'):
            self.assertIsNone(content.cover_image_url(image, qbitai))
        self.assertEqual(content.cover_image_url('/images/article.png', qbitai),
                         'https://www.qbitai.com/images/article.png')
        infoq = 'https://www.infoq.cn/article'
        path = '/resource/image/12/ab/' + 'a' * 32 + '.jpg'
        cdn = 'https://static001.infoq.cn' + path
        self.assertEqual(content.cover_image_url(cdn, infoq), cdn)
        self.assertIsNone(content._image_url(cdn, infoq))
        for image in ('https://static002.infoq.cn' + path, 'https://static001.infoq.cn' + path + '/extra',
                      cdn.replace('/ab/', '/xx/'), cdn.removesuffix('.jpg') + '.png', cdn + '#image'):
            with self.subTest(image=image):
                self.assertIsNone(content.cover_image_url(image, infoq))
        for original in (qbitai, 'https://www.infoq.cn:444/article', 'https://other.example/article'):
            with self.subTest(original=original):
                self.assertIsNone(content.cover_image_url(cdn, original))

    def test_article_cover_prefers_head_metadata_and_falls_back_after_invalid_og(self):
        url = 'https://www.qbitai.com/publication'
        data = (b'<html><head><meta property="og:image" content="/qbitai-logo-1.png">'
                b'<meta name="twitter:image" content="/publication.png"></head>'
                b'<body><meta property="og:image" content="/unrelated.png"><p>Short excerpt.</p></body></html>')
        self.assertEqual(content.article_cover(data, url), 'https://www.qbitai.com/publication.png')
        self.assertEqual(content.article_cover(data.replace(b'/qbitai-logo-1.png', b'/og-publication.png'), url),
                         'https://www.qbitai.com/og-publication.png')

    def test_head_cover_survives_insufficient_text_and_is_reused_during_summary_cooldown(self):
        data = item('aiera', 'https://aiera.com.cn/article')
        html = (b'<html><head><meta property="og:image" content="/publication.jpg"></head>'
                b'<body><article><p>Short source teaser.</p></article></body></html>')
        with tempfile.TemporaryDirectory() as directory, patch.object(content, '_fetch_html',
                return_value=(html, data['url'])) as fetch:
            result = load_cached(data, directory)
            self.assertEqual(result['content_kind'], 'summary')
            self.assertEqual(result['reason'], 'extraction_insufficient')
            self.assertEqual(result['blocks'], [{'type': 'p', 'text': data['summary']}])
            self.assertEqual(result['images'], [{'url': 'https://aiera.com.cn/publication.jpg',
                                                'alt': '', 'caption': '', 'kind': 'cover'}])
            self.assertEqual(load_cached(data, directory), result)
            fetch.assert_called_once_with(data['url'], 'aiera.com.cn')

    def test_full_text_legacy_cache_extracts_head_cover_without_changing_body(self):
        data = item('qbitai', 'https://www.qbitai.com/article')
        saved = {'id': data['id'], 'source_url': data['url'], 'content_kind': 'full_text', 'reason': None,
                 'blocks': [{'type': 'p', 'text': 'Publisher body from the older version.'}],
                 'images_version': 1, 'images': [], 'fetched_at': data['fetched_at']}
        html = (b'<html><head><meta property="og:image" content="/article.jpg"></head>'
                b'<body><article><p>Stored document body.</p></article></body></html>')
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / (data['id'] + '.json')
            cache.write_text(json.dumps(saved), encoding='utf-8')
            cache.with_suffix('.html').write_bytes(html)
            with patch.object(content, '_fetch_html') as fetch:
                updated = load_cached(data, directory)
            fetch.assert_not_called()
            self.assertEqual(updated['blocks'], saved['blocks'])
            self.assertEqual(updated['fetched_at'], saved['fetched_at'])
            self.assertEqual(updated['images'][0]['url'], 'https://www.qbitai.com/article.jpg')
            self.assertEqual(json.loads(cache.read_text(encoding='utf-8'))['images_version'],
                             content.IMAGE_EXTRACTION_VERSION)

    def test_images_do_not_promote_insufficient_text_to_full_article(self):
        data = item('google_ai', 'https://blog.google/article')
        html = b'<article><p>A short source-provided teaser.</p><figure><img src="/chart.png"></figure></article>'
        with tempfile.TemporaryDirectory() as directory, patch.object(content, '_fetch_html', return_value=(html, data['url'])):
            result = load_cached(data, directory)
            self.assertEqual(result['content_kind'], 'summary')
            self.assertEqual(result['reason'], 'extraction_insufficient')
            self.assertEqual(result['blocks'], [{'type': 'p', 'text': data['summary']}])

    def test_image_only_article_exposes_gallery_without_inventing_full_text(self):
        data = item('google_ai', 'https://blog.google/article', None)
        html = (b'<article><h1>Diagram</h1><figure><img src="/chart.png" alt="Useful diagram">'
                b'<figcaption>Workflow diagram.</figcaption></figure></article>')
        with tempfile.TemporaryDirectory() as directory, patch.object(content, '_fetch_html', return_value=(html, data['url'])):
            result = load_cached(data, directory)
            self.assertEqual(result['content_kind'], 'summary')
            self.assertEqual(result['reason'], 'extraction_insufficient')
            self.assertEqual(result['blocks'], [])
            self.assertEqual(result['images'], [{'url': 'https://blog.google/chart.png',
                                               'alt': 'Useful diagram', 'caption': 'Workflow diagram.', 'kind': 'body'}])

    def test_legacy_success_cache_enriches_images_without_fetch_or_timestamp_change(self):
        data = item('google_ai', 'https://blog.google/article')
        saved = {'id': data['id'], 'title': data['title'], 'source_url': data['url'],
                 'content_kind': 'full_text', 'reason': None, 'images': [],
                 'blocks': [{'type': 'p', 'text': 'Verified cached body.'}],
                 'fetched_at': '2026-10-22T11:59:11+00:00'}
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / (data['id'] + '.json')
            cache.write_text(json.dumps(saved), encoding='utf-8')
            cache.with_suffix('.html').write_bytes(self.image_html('<figure><img src="/chart.png"></figure>'))
            with patch.object(content, '_fetch_html') as fetch:
                first = load_cached(data, directory)
                self.assertEqual(first['fetched_at'], saved['fetched_at'])
                self.assertEqual(first['blocks'], saved['blocks'])
                self.assertEqual(first['images'][0]['url'], 'https://blog.google/chart.png')
                self.assertEqual(first['images_version'], content.IMAGE_EXTRACTION_VERSION)
                with patch.object(content, 'extract_images') as extract:
                    self.assertEqual(load_cached(data, directory), first)
                    extract.assert_not_called()
                fetch.assert_not_called()

    def test_extract_preserves_order_without_executable_or_navigation_content(self):
        paragraph = 'Useful research report describing the measured results and their limitations. ' * 7
        html = ('<html><body><nav>POISON_NAV</nav><article><h1>Title</h1><p>' + paragraph +
                '</p><h2>Second section</h2><p>' + paragraph + ' Ending marker.</p>' +
                '<script>POISON_SCRIPT</script><style>POISON_STYLE</style>' +
                '<p hidden>POISON_HIDDEN</p><p aria-hidden="true">POISON_ARIA</p>' +
                '<ul><li>First measured observation with sufficient specific information.</li>' +
                '<li>Second measured observation with sufficient specific information.</li></ul>' +
                '</article><footer>POISON_FOOTER</footer></body></html>').encode()
        blocks = content.extract_blocks(html, 'https://blog.google/article')
        text = '\n'.join(row['text'] for row in blocks)
        self.assertNotIn('POISON', text)
        self.assertLess(text.index('Useful research'), text.index('Second section'))
        self.assertTrue(any(row['type'] == 'h2' for row in blocks))
        self.assertTrue(any(row['type'] == 'li' for row in blocks))
        self.assertTrue(all(set(row) == {'type', 'text'} for row in blocks))

    def test_extraction_preserves_headings_quotes_and_indented_code_as_text(self):
        paragraph = 'Measured results include the method, observed outcomes, and limitations of the comparison. ' * 5
        code = 'def collect():\n    value = 1\n    if value:\n        return value'
        quote = 'Quoted observation: repeated measurements reveal limits and require independent confirmation.'
        html = ('<html><body><nav>POISON_NAV</nav><article><h1>Article title</h1><p>' + paragraph +
                '</p><h2>Measured research methods</h2><p>' + paragraph + ' Method ends.</p>' +
                '<h3>Independent reproduction process</h3><p>' + paragraph + ' Reproduction ends.</p>' +
                '<h4>Detailed command reference</h4><p>' + paragraph + ' Details end.</p>' +
                '<blockquote><p>' + quote + '</p></blockquote><pre><code>' + code + '</code></pre>' +
                '<ul><li>A measured observation with enough actual information to survive extraction.</li>' +
                '<li>A second independently measured observation with different actual information.</li></ul>' +
                '<script>POISON_SCRIPT</script><p hidden>POISON_HIDDEN</p><p>' + paragraph +
                ' End.</p></article><footer>POISON_FOOTER</footer></body></html>').encode()
        blocks = content.extract_blocks(html, 'https://blog.google/article')
        headings = [(row['type'], row['text']) for row in blocks if row['type'].startswith('h')]
        self.assertEqual(headings, [('h2', 'Article title'), ('h2', 'Measured research methods'),
                                    ('h3', 'Independent reproduction process'), ('h4', 'Detailed command reference')])
        self.assertEqual([row['text'] for row in blocks if row['type'] == 'quote'], [quote])
        self.assertEqual([row['text'] for row in blocks if row['type'] == 'code'], [code])
        self.assertEqual(len([row for row in blocks if row['type'] == 'li']), 2)
        self.assertLess(next(i for i, row in enumerate(blocks) if row['type'] == 'quote'),
                        next(i for i, row in enumerate(blocks) if row['type'] == 'code'))
        self.assertNotIn('POISON', '\n'.join(row['text'] for row in blocks))
        self.assertTrue(all(set(row) == {'type', 'text'} for row in blocks))

    def test_rejects_non_public_url_shapes(self):
        for url in ('http://blog.google/a', 'https://blog.google:444/a',
                    'https://user:pass@blog.google/a', 'https://127.0.0.1/a',
                    'https://blog.google.evil.test/a', 'file:///local/file',
                    'https://blog.google/a\nHeader', 'https://blog.google/a#fragment'):
            with self.subTest(url=url), self.assertRaises(ValueError):
                content._validate_url(url, 'blog.google')

    def test_rejects_private_dns(self):
        row = (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('127.0.0.1', 443))
        with patch.object(socket, 'getaddrinfo', return_value=[row]), self.assertRaisesRegex(ValueError, 'private_address'):
            content._public_addresses('blog.google')

    def test_dns_timeout_is_bounded(self):
        def slow(*args, **kwargs):
            time.sleep(.2)
            return []
        start = time.monotonic()
        with patch.object(socket, 'getaddrinfo', side_effect=slow), self.assertRaises(TimeoutError):
            content._public_addresses('blog.google', timeout=.01)
        self.assertLess(time.monotonic() - start, .1)

    def test_cross_host_redirect_never_connects_to_other_host(self):
        class Redirect:
            status = 302
            def getheader(self, key):
                return 'https://openai.com/article'
        class Connection:
            def __init__(self, host, **kwargs):
                self.host = host
            def request(self, *args, **kwargs):
                pass
            def getresponse(self):
                return Redirect()
            def close(self):
                pass
        with patch.object(content, '_PinnedHTTPSConnection', side_effect=Connection) as connection:
            with self.assertRaisesRegex(ValueError, 'redirect_rejected'):
                content._fetch_html('https://blog.google/article', 'blog.google')
            self.assertEqual(connection.call_count, 1)

    def test_read_deadline_is_enforced(self):
        response = io.BytesIO(b'<html/>')
        response.headers = Message()
        response.headers['Content-Type'] = 'text/html'
        connection = type('Connection', (), {'sock': None})()
        with self.assertRaises(TimeoutError):
            content._read_response(response, connection, time.monotonic() - 1)

    def test_explicit_deadline_expires_before_starting_a_connection(self):
        with patch.object(content, '_PinnedHTTPSConnection') as connection, self.assertRaises(TimeoutError):
            content._fetch_html('https://blog.google/article', 'blog.google', deadline=time.monotonic() - 1)
        connection.assert_not_called()

    def test_tls_uses_remaining_connect_budget(self):
        clock = [0.0]
        transport = Mock()
        transport.connect.side_effect = lambda _: clock.__setitem__(0, 0.75)
        tls = Mock()
        address = (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('192.0.2.1', 443))
        connection = content._PinnedHTTPSConnection('blog.google', timeout=4, context=tls, deadline=1.0)
        with patch.object(content.time, 'monotonic', side_effect=lambda: clock[0]), \
             patch.object(content, '_public_addresses', return_value=[address]) as resolve, \
             patch.object(content.socket, 'socket', return_value=transport):
            connection.connect()
        resolve.assert_called_once_with('blog.google', 1.0)
        self.assertEqual([call.args[0] for call in transport.settimeout.call_args_list], [1.0, 0.25])
        tls.wrap_socket.assert_called_once_with(transport, server_hostname='blog.google')

    def test_rejects_oversize_html(self):
        with self.assertRaisesRegex(ValueError, 'oversize'):
            content.extract_blocks(b'x' * (content.MAX_BYTES + 1), 'https://blog.google/article')

    def test_rejects_oversize_stream_without_content_length(self):
        response = io.BytesIO(b'x' * (content.MAX_BYTES + 1))
        response.headers = Message()
        response.headers['Content-Type'] = 'text/html'
        connection = type('Connection', (), {'sock': None})()
        with self.assertRaisesRegex(ValueError, 'oversize'):
            content._read_response(response, connection, time.monotonic() + 4)

    def test_insufficient_text_is_not_full_text(self):
        with self.assertRaisesRegex(ValueError, 'extraction_insufficient'):
            content.extract_blocks(b'<article><p>Short teaser.</p></article>', 'https://blog.google/article')

    def test_hn_server_selected_link_attempts_public_body_extraction(self):
        data = item('hn', 'https://unknown.example/article', None)
        html = self.image_html('')
        with tempfile.TemporaryDirectory() as directory, patch.object(content, '_fetch_html', return_value=(html, data['url'])) as fetch:
            result = load_cached(data, directory)
            self.assertEqual(result['content_kind'], 'full_text')
            fetch.assert_called_once_with(data['url'], 'unknown.example')

    def test_failed_page_retains_inline_feed_body_and_explicit_retry_bypasses_cooldown(self):
        data = {**item('openai', 'https://openai.com/article', None),
                'feed_content': 'First publisher paragraph.\n\nSecond publisher paragraph.', 'feed_content_truncated': True}
        with tempfile.TemporaryDirectory() as directory, patch.object(content, '_fetch_html', side_effect=TimeoutError) as fetch:
            first = load_cached(data, directory)
            self.assertTrue(first['feed_content'])
            self.assertTrue(first['feed_content_truncated'])
            self.assertEqual([row['text'] for row in first['blocks']], data['feed_content'].split('\n\n'))
            load_cached(data, directory)
            self.assertEqual(fetch.call_count, 1)
            load_cached(data, directory, retry=True)
            self.assertEqual(fetch.call_count, 2)

    def test_hn_private_dns_is_rejected_before_connecting(self):
        data = item('hn', 'https://attacker.example/article', None)
        private = (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('127.0.0.1', 443))
        with tempfile.TemporaryDirectory() as directory, patch.object(socket, 'getaddrinfo', return_value=[private]):
            with patch.object(socket.socket, 'connect') as connect:
                result = load_cached(data, directory)
                self.assertEqual(result['reason'], 'private_address')
                connect.assert_not_called()

    def test_fallback_retains_summary_and_timestamp_and_cached_result(self):
        data = item('google_ai', 'https://blog.google/article')
        with tempfile.TemporaryDirectory() as directory, patch.object(content, '_fetch_html', side_effect=TimeoutError):
            result = load_cached(data, directory)
            self.assertEqual(result['content_kind'], 'summary')
            self.assertEqual(result['reason'], 'timeout')
            self.assertEqual(result['blocks'][0]['text'], data['summary'])
            self.assertEqual(result['feed_fetched_at'], data['fetched_at'])
            self.assertIsNotNone(datetime.fromisoformat(result['fetched_at']).tzinfo)

    def test_cache_reuses_same_source_without_second_fetch(self):
        data = item('google_ai', 'https://blog.google/article')
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(content, '_fetch_html', side_effect=TimeoutError):
                first = load_cached(data, directory)
            with patch.object(content, '_fetch_html') as fetch:
                second = load_cached(data, directory)
                self.assertEqual(first, second)
                fetch.assert_not_called()

    def test_changed_feed_replaces_cached_fallback_during_retry_cooldown(self):
        data = item('google_ai', 'https://blog.google/article', 'Earlier source summary.')
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(content, '_now', return_value='2026-10-22T12:00:00+00:00'):
                with patch.object(content, '_fetch_html', side_effect=TimeoutError):
                    first = load_cached(data, directory)
            data.update(title='Updated source title', summary='Updated source summary.',
                        fetched_at='2026-10-22T12:00:20+00:00')
            with patch.object(content, '_now', return_value='2026-10-22T12:00:20+00:00'):
                with patch.object(content, '_fetch_html') as fetch:
                    second = load_cached(data, directory)
                    self.assertEqual(second['title'], data['title'])
                    self.assertEqual(second['blocks'], [{'type': 'p', 'text': data['summary']}])
                    self.assertEqual(second['feed_fetched_at'], data['fetched_at'])
                    self.assertEqual(second['fetched_at'], first['fetched_at'])
                    fetch.assert_not_called()

    def test_removed_feed_summary_does_not_keep_old_cached_text(self):
        data = item('hn', 'https://unknown.example/article', 'Earlier source summary.')
        with tempfile.TemporaryDirectory() as directory:
            load_cached(data, directory)
            data['summary'] = None
            with patch.object(content, '_fetch_html') as fetch:
                result = load_cached(data, directory)
                self.assertEqual(result['blocks'], [])
                fetch.assert_not_called()

    def test_expired_failure_retries_despite_more_recent_feed_sampling(self):
        data = item('google_ai', 'https://blog.google/article')
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(content, '_now', return_value='2026-10-22T12:00:00+00:00'):
                with patch.object(content, '_fetch_html', side_effect=TimeoutError):
                    load_cached(data, directory)
            data['fetched_at'] = '2026-10-22T12:00:59+00:00'
            with patch.object(content, '_now', return_value='2026-10-22T12:01:01+00:00'):
                with patch.object(content, '_fetch_html', side_effect=TimeoutError) as fetch:
                    result = load_cached(data, directory)
                    fetch.assert_called_once()
                    self.assertEqual(result['fetched_at'], '2026-10-22T12:01:01+00:00')

    def test_retry_failure_starts_new_cooldown(self):
        data = item('google_ai', 'https://blog.google/article')
        with tempfile.TemporaryDirectory() as directory:
            for current_time in ('2026-10-22T12:00:00+00:00', '2026-10-22T12:01:01+00:00'):
                with patch.object(content, '_now', return_value=current_time):
                    with patch.object(content, '_fetch_html', side_effect=TimeoutError):
                        load_cached(data, directory)
            with patch.object(content, '_now', return_value='2026-10-22T12:01:02+00:00'):
                with patch.object(content, '_fetch_html') as fetch:
                    load_cached(data, directory)
                    fetch.assert_not_called()

    def test_invalid_or_future_attempt_timestamp_cannot_pin_failure_cache(self):
        data = item('google_ai', 'https://blog.google/article')
        for timestamp in (None, 'invalid-time', '2026-10-22T13:00:00+00:00', '2026-10-22T11:59:59'):
            with self.subTest(timestamp=timestamp), tempfile.TemporaryDirectory() as directory:
                with patch.object(content, '_fetch_html', side_effect=TimeoutError):
                    saved = load_cached(data, directory)
                saved['fetched_at'] = timestamp
                (Path(directory) / (data['id'] + '.json')).write_text(json.dumps(saved), encoding='utf-8')
                with patch.object(content, '_now', return_value='2026-10-22T12:00:00+00:00'):
                    with patch.object(content, '_fetch_html', side_effect=TimeoutError) as fetch:
                        load_cached(data, directory)
                        fetch.assert_called_once()

    def test_expired_failure_can_recover_to_full_text(self):
        data = item('google_ai', 'https://blog.google/article')
        expected_blocks = [{'type': 'p', 'text': 'Recovered article body.'}]
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(content, '_now', return_value='2026-10-22T12:00:00+00:00'):
                with patch.object(content, '_fetch_html', side_effect=TimeoutError):
                    load_cached(data, directory)
            with patch.object(content, '_now', return_value='2026-10-22T12:01:00+00:00'):
                with patch.object(content, '_fetch_html', return_value=(b'<article/>', data['url'])) as fetch:
                    with patch.object(content, 'extract_blocks', return_value=expected_blocks):
                        result = load_cached(data, directory)
                        self.assertEqual(result['content_kind'], 'full_text')
                        self.assertIsNone(result['reason'])
                        self.assertEqual(result['blocks'], expected_blocks)
                        fetch.assert_called_once()

    def test_success_cache_is_reused_after_feed_updates_and_time_passes(self):
        data = item('google_ai', 'https://blog.google/article')
        expected_blocks = [{'type': 'p', 'text': 'Verified full article body.'}]
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(content, '_fetch_html', return_value=(b'<article/>', data['url'])):
                with patch.object(content, 'extract_blocks', return_value=expected_blocks):
                    first = load_cached(data, directory)
            data.update(title='Current feed title', summary='Current source summary.',
                        fetched_at='2026-10-23T12:00:00+00:00')
            with patch.object(content, '_now', return_value='2026-10-23T12:01:00+00:00'):
                with patch.object(content, '_fetch_html') as fetch:
                    second = load_cached(data, directory)
                    self.assertEqual(second['content_kind'], 'full_text')
                    self.assertEqual(second['blocks'], expected_blocks)
                    self.assertEqual(second['title'], data['title'])
                    self.assertEqual(second['fetched_at'], first['fetched_at'])
                    fetch.assert_not_called()

    def test_item_id_url_mismatch_rejected(self):
        data = item('google_ai', 'https://blog.google/article')
        data['url'] = 'https://blog.google/other'
        with tempfile.TemporaryDirectory() as directory, self.assertRaisesRegex(ValueError, 'invalid_item'):
            load_cached(data, directory)



if __name__ == "__main__":
    unittest.main()
