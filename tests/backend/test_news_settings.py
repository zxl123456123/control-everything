"""Profile settings: stable identities, strict limits and atomic persistence."""
import copy
from contextlib import closing
import json
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from control_everything.workspace import news_settings as settings
from control_everything.workspace.news_feed import ProfileFeedFrames
from control_everything.workspace.news_parse import article_id, parse_feed_result
from control_everything.workspace.news_reader import NewsReader
from tests.backend import test_execution_http


def body(current):
    return {'expected_revision': current['revision'], **{k: copy.deepcopy(current[k]) for k in ('sources', 'view', 'schedule')}}


class SettingsTests(unittest.TestCase):
    def setUp(self):
        self.current = settings.default_settings()

    def test_default_is_memory_only_and_preserves_builtin_ids(self):
        with tempfile.TemporaryDirectory() as folder:
            self.assertEqual(settings.load(folder), self.current)
            self.assertEqual(list(Path(folder).iterdir()), [])
        self.assertEqual([s['id'] for s in self.current['sources'][:5]], ['qbitai', 'aiera', 'infoq_cn', 'msr', 'hn'])
        self.assertEqual([s['name'] for s in self.current['sources'][5:]],
                         ['OpenAI News', 'Google DeepMind', 'Hugging Face Blog'])
        for source in self.current['sources'][5:]:
            self.assertRegex(source['id'], r'^feed_[a-f0-9]{32}$')

    def test_existing_profile_keeps_custom_feed_and_disable_choices_on_upgrade(self):
        with tempfile.TemporaryDirectory() as folder:
            saved = copy.deepcopy(self.current)
            saved['revision'] = 7
            saved['sources'] = saved['sources'][:5] + [
                {**saved['sources'][5], 'id': 'feed_' + 'a' * 32, 'include': ['研究']}]
            for source in saved['sources']:
                source['enabled'] = False
            settings.save(folder, saved)
            upgraded = settings.load(folder)
            self.assertEqual(upgraded['revision'], 7)
            self.assertEqual(upgraded['sources'][:6], saved['sources'])
            self.assertEqual([s['id'] for s in upgraded['sources'][6:]],
                             [s['id'] for s in self.current['sources'][6:]])
            self.assertFalse(any(s['enabled'] for s in upgraded['sources']))
            self.assertEqual(settings.validate_settings(body(upgraded), upgraded)['sources'], upgraded['sources'])

    def test_new_identity_stable_on_rename_url_and_disable(self):
        candidate = body(self.current)
        candidate['sources'].append({**copy.deepcopy(candidate['sources'][0]), 'id': None, 'name': 'Feed', 'url': 'https://example.org/rss'})
        saved = settings.validate_settings(candidate, self.current)
        key = saved['sources'][-1]['id']
        self.assertTrue(key.startswith('feed_'))
        changed = body(saved)
        changed['sources'][-1].update(name='Renamed', url='https://example.org/atom', enabled=False, group='New')
        self.assertEqual(settings.validate_settings(changed, saved)['sources'][-1]['id'], key)

    def test_preview_alias_is_mapped_only_with_the_expected_url(self):
        with tempfile.TemporaryDirectory() as folder:
            saved = copy.deepcopy(self.current)
            saved['revision'] = 8
            canonical = saved['sources'][5]['id']
            saved['sources'][5].update(id='openai', enabled=False, group='Research', include=['models'])
            saved['view']['source_id'] = 'openai'
            settings.save(folder, saved)
            upgraded = settings.load(folder)
            self.assertEqual(upgraded['view']['source_id'], canonical)
            self.assertEqual(upgraded['sources'][5], {**saved['sources'][5], 'id': canonical})
            with self.subTest('wrong feed URL'):
                invalid = copy.deepcopy(saved)
                invalid['sources'][5]['url'] = 'https://example.org/rss'
                settings.save(folder, invalid)
                with self.assertRaisesRegex(ValueError, 'sources.id'):
                    settings.load(folder)
            with self.subTest('duplicate canonical identity'):
                saved['sources'].append(upgraded['sources'][5])
                settings.save(folder, saved)
                with self.assertRaisesRegex(ValueError, 'sources.enabled'):
                    settings.load(folder)

    def test_existing_profile_preserves_all_twenty_four_sources(self):
        with tempfile.TemporaryDirectory() as folder:
            saved = copy.deepcopy(self.current)
            saved['revision'] = 7
            saved['sources'] = saved['sources'][:5] + [
                {**saved['sources'][5], 'id': f'feed_{idx:032x}', 'url': f'https://example.org/{idx}'}
                for idx in range(19)]
            settings.save(folder, saved)
            self.assertEqual(settings.load(folder), saved)

    def test_multibyte_near_limit_profile_can_save_and_reload_without_adding_seeds(self):
        def at_size(total):
            value = {'schema': 1, 'revision': 9, **{k: copy.deepcopy(self.current[k]) for k in ('view', 'schedule')}}
            value['sources'] = copy.deepcopy(self.current['sources'][:5])
            for index in range(8):
                source = {**self.current['sources'][5], 'id': f'feed_{index:032x}', 'url': f'https://example.org/{index}'}
                for field in ('include', 'exclude'):
                    words = []
                    for _ in range(20):
                        if total <= 0:
                            break
                        length = min(total, 80)
                        words.append('界' * length)
                        total -= length
                    source[field] = words
                value['sources'].append(source)
            return value

        def disk_size(value):
            return len((json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode('utf-8'))

        lo, hi = 0, 8 * 40 * 80
        while lo + 1 < hi:
            mid = (lo + hi) // 2
            if disk_size(at_size(mid)) <= settings.MAX_BYTES - 32:
                lo = mid
            else:
                hi = mid
        saved = at_size(lo)
        self.assertGreater(disk_size(saved), settings.MAX_BYTES - 40)
        with tempfile.TemporaryDirectory() as folder:
            settings.save(folder, saved)
            path = Path(folder) / 'settings.json'
            self.assertLessEqual(path.stat().st_size, settings.MAX_BYTES)
            loaded = settings.load(folder)
            self.assertEqual(loaded, saved)
            updated = settings.validate_settings(body(loaded), loaded)
            settings.save(folder, updated)
            self.assertEqual(settings.load(folder), updated)
            before = path.read_bytes()
            oversized = at_size(lo + 100)
            with self.assertRaisesRegex(ValueError, 'settings_too_large'):
                settings.save(folder, oversized)
            with self.assertRaisesRegex(ValueError, 'settings_too_large'):
                settings.validate_settings(body(oversized), updated)
            self.assertEqual(path.read_bytes(), before)
            old_legal_bytes = json.dumps(oversized, ensure_ascii=False).encode('utf-8')
            self.assertLessEqual(len(old_legal_bytes), settings.MAX_BYTES)
            path.write_bytes(old_legal_bytes)
            self.assertEqual(settings.load(folder), oversized)

    def test_unknown_fields_ids_removal_and_builtin_changes_rejected(self):
        for change in ('unknown', 'id', 'kind', 'url', 'remove'):
            value = body(self.current)
            if change == 'unknown': value['extra'] = 1
            elif change == 'remove': value['sources'].pop()
            else: value['sources'][0][change] = {'id': 'forged', 'kind': 'hn', 'url': 'https://example.org/rss'}[change]
            with self.subTest(change=change), self.assertRaises(ValueError):
                settings.validate_settings(value, self.current)

    def test_public_urls_and_duplicate_normalization(self):
        for url in ('http://example.org/rss', 'https://127.0.0.1/rss', 'https://[::1]/rss', 'https://example.org:444/rss',
                    'https://u:p@example.org/rss', 'https://example.org/rss#x', 'https://site.local/rss', 'https://example.org/\n'):
            with self.subTest(url=url), self.assertRaises(ValueError):
                settings.normalize_url(url)
        self.assertEqual(settings.normalize_url('https://EXAMPLE.org:443'), 'https://example.org/')

    def test_persistence_roundtrip_and_replace_failure_preserves_file(self):
        with tempfile.TemporaryDirectory() as folder:
            saved = settings.validate_settings(body(self.current), self.current)
            settings.save(folder, saved)
            self.assertEqual(settings.load(folder), saved)
            original = (Path(folder) / 'settings.json').read_bytes()
            with patch.object(Path, 'replace', side_effect=OSError('disk')):
                with self.assertRaises(OSError): settings.save(folder, {**saved, 'revision': 2})
            self.assertEqual((Path(folder) / 'settings.json').read_bytes(), original)
            self.assertEqual(list(Path(folder).glob('*.tmp')), [])

    def test_corruption_unknown_schema_duplicate_fields_do_not_default(self):
        for data in (b'{', b'{"schema":2}', b'{"x":1,"x":2}'):
            with tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / 'settings.json'
                path.write_bytes(data)
                with self.assertRaises(ValueError): settings.load(folder)
                self.assertEqual(path.read_bytes(), data)

    def test_limits_keywords_and_whole_document(self):
        for field, invalid in (('name', ''), ('name', 'x'*81), ('group', 'x'*41), ('include', ['x']*21), ('exclude', [''])):
            value = body(self.current)
            value['sources'][0][field] = invalid
            with self.subTest(field=field), self.assertRaises(ValueError): settings.validate_settings(value, self.current)
        with self.assertRaises(ValueError): settings.strict_json(b' '*65537)

    def test_unhashable_view_source_id_is_a_validation_error(self):
        value = body(self.current)
        value['view']['source_id'] = {}
        with self.assertRaisesRegex(ValueError, 'view'):
            settings.validate_settings(value, self.current)


class PreviewCacheTests(unittest.TestCase):
    request = test_execution_http.ExecutionHTTPTests.request

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        settings_value = settings.default_settings()
        settings_value['revision'] = 3
        self.source = {**settings_value['sources'][5]}
        settings_value['sources'][5]['id'] = 'openai'
        settings.save(self.root, settings_value)
        self.url = 'https://openai.com/example-release'
        self.stamp = '2026-12-06T08:00:00+00:00'
        self.legacy = article_id('openai', self.url)
        self.identity = article_id(self.source['id'], self.url)
        self.preview = {'id': self.legacy, 'source_id': 'openai', 'source_name': 'OpenAI News', 'title': 'Preview',
                        'url': self.url, 'summary': 'Preview summary', 'published_at': self.stamp, 'fetched_at': self.stamp}

    def seed(self, feed_url=None):
        state = {'id': 'openai', 'name': 'OpenAI News', 'url': feed_url}
        payload = {'ai': {'items': [self.preview], 'sources': [state], 'refresh': {'state': 'idle'}}}
        (self.root / 'feeds.json').write_text(json.dumps(payload), encoding='utf-8')

    def serve(self, reader):
        self.server = SimpleNamespace(news_reader=reader, _news_reader_lock=threading.Lock(),
                                      _news_reader_closed=False, expected_host='127.0.0.1:1234',
                                      origin='http://127.0.0.1:1234', csrf_token='token')

    def read_feed(self):
        status, envelope = self.request('/api/workspace/news/reader')
        self.assertEqual(status, 200)
        return envelope['sample']['streams']['ai']['items']

    def test_cached_preview_keeps_body_and_identity_through_validated_refresh_and_restart(self):
        self.seed(self.source['url'])
        full_text = [{'type': 'p', 'text': 'Preserved preview article body.'}]
        cache = self.root / 'article-cache'
        cache.mkdir()
        preview_document = {'id': self.legacy, 'source_url': self.url, 'content_kind': 'full_text',
                            'blocks': full_text, 'fetched_at': self.stamp}
        cache_path = cache / (self.legacy + '.json')
        cache_path.write_text(json.dumps(preview_document), encoding='utf-8')
        article_route = '/api/workspace/news/article?id=' + self.identity

        with closing(NewsReader(self.root, None)) as reader:
            self.serve(reader)
            [article] = self.read_feed()
            self.assertEqual((article['id'], article['source_id'], article['legacy_id']),
                             (self.identity, self.source['id'], self.legacy))
            status, document = self.request(article_route)
            self.assertEqual((status, document['id'], document['blocks']), (200, self.identity, full_text))
            xml = f'<rss version="2.0"><channel><title>OpenAI</title><item><title>New title</title><link>{self.url}</link><description>Summary</description></item></channel></rss>'
            parsed = parse_feed_result(xml.encode(), self.source['id'], self.source['name'], self.stamp,
                                       feed_url=self.source['url'], include_content=True)
            frames = ProfileFeedFrames([self.source], 'a' * 32, 3)
            frames.accept({'schema': 1, 'type': 'source', 'token': 'a' * 32, 'revision': 3,
                           'source_id': self.source['id'], 'url': self.source['url'], 'mime': 'application/rss+xml',
                           'fetched_at': self.stamp, 'result': parsed, 'reason': None})
            reader.accept_feeds([self.source], frames.frames, None)
            [article] = self.read_feed()
            self.assertEqual((article['id'], article['legacy_id'], article['title']),
                             (self.identity, self.legacy, 'New title'))
        with closing(NewsReader(self.root, None)) as reader:
            self.serve(reader)
            [article] = self.read_feed()
            self.assertEqual((article['id'], article['legacy_id']), (self.identity, self.legacy))
            status, document = self.request(article_route)
            self.assertEqual((status, document['id'], document['blocks']), (200, self.identity, full_text))
            with closing(NewsReader(self.root, None)) as secondary:
                self.assertEqual(secondary.article(self.identity)['blocks'], full_text)
        self.assertEqual(json.loads(cache_path.read_text(encoding='utf-8')), preview_document)
        self.assertFalse((cache / (self.identity + '.json')).exists())

    def test_unverified_preview_cache_is_retained_without_migration(self):
        self.seed('https://example.org/other.xml')
        path = self.root / 'feeds.json'
        cached = json.loads(path.read_text(encoding='utf-8'))
        cached['ai']['items'][0]['legacy_id'] = self.identity
        path.write_text(json.dumps(cached), encoding='utf-8')
        with closing(NewsReader(self.root, None)) as reader:
            self.serve(reader)
            [article] = self.read_feed()
            self.assertEqual(article['id'], self.legacy)
            self.assertNotIn('legacy_id', article)

    def test_saved_url_edit_revokes_legacy_metadata_for_cached_items(self):
        self.seed(self.source['url'])
        with closing(NewsReader(self.root, None)) as reader:
            self.serve(reader)
            source = reader.runtime.settings['sources'][5]
            frame = {'source_id': source['id'], 'reason': None, 'fetched_at': self.stamp,
                     'result': {'items': [{**self.preview, 'source_id': source['id'], 'id': self.identity}]}}
            reader.accept_feeds([source], [frame], None)
            [before] = self.read_feed()
            self.assertEqual(before['legacy_id'], self.legacy)
            update = body(reader.runtime.settings)
            update['sources'][5]['url'] = 'https://example.org/changed.xml'
            reader.runtime.save_settings(update)
            with patch('control_everything.workspace.news_reader.load_article') as read:
                reader.article(self.identity)
                self.assertNotIn('legacy_id', read.call_args.args[0])
                self.assertNotIn('source_alias', read.call_args.kwargs)
            [after] = self.read_feed()
            self.assertEqual(after['id'], self.identity)
            self.assertNotIn('legacy_id', after)

    def test_fixed_seed_can_extract_its_original_host_without_expanding_custom_source_access(self):
        folder = self.root / 'custom'
        original = settings.load(self.root)
        user_source = {**self.source, 'id': 'feed_' + 'a' * 32}
        settings.save(folder, {**original, 'sources': [*original['sources'][:5], user_source, *original['sources'][6:]]})
        blocks = [{'type': 'p', 'text': 'Original article body.'}]
        for root, source, expected in ((self.root, self.source, 'full_text'), (folder, user_source, 'summary')):
            with self.subTest(source=source['id']), closing(NewsReader(root, None)) as reader:
                identity = article_id(source['id'], self.url)
                row = {**self.preview, 'id': identity, 'source_id': source['id']}
                frame = {'source_id': source['id'], 'reason': None, 'fetched_at': self.stamp,
                         'result': {'items': [row]}}
                reader.accept_feeds([source], [frame], None)
                self.serve(reader)
                self.read_feed()
                with patch('control_everything.workspace.news_article._fetch_html', return_value=(b'', self.url)) as fetch, \
                     patch('control_everything.workspace.news_article.extract_images', return_value=[]), \
                     patch('control_everything.workspace.news_article.extract_blocks', return_value=blocks):
                    status, result = self.request('/api/workspace/news/article?id=' + identity)
                self.assertEqual((status, result['content_kind']), (200, expected))
                if expected == 'full_text':
                    fetch.assert_called_once_with(self.url, 'openai.com')
                else:
                    fetch.assert_not_called()
