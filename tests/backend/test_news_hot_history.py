"""The daily edition reads only successful observations from its 24-hour window."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest

from control_everything.workspace import news_hot_history as history
from control_everything.workspace.news_settings import default_settings


class HotHistoryTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.cutoff = datetime(2026, 12, 7, 6, 31, tzinfo=timezone(timedelta(hours=8)))
        self.a = dict(id='a', url='https://a.example/feed', enabled=True, name='A', include=[], exclude=[])
        self.b = dict(self.a, id='b', url='https://b.example/feed', name='B')
        self.sources = [self.a, self.b]

    def frame(self, sid, when, *items, reason=None):
        return dict(source_id=sid, fetched_at=when.isoformat(), reason=reason,
                    result={'reason': None, 'items': items} if reason is None else None)

    def article(self, slug, **attrs):
        return dict({'url': 'https://news.example/' + slug, 'title': 'AI ' + slug}, **attrs)

    def record(self, *frames):
        history.record_frames(self.root, self.sources, frames)

    def read(self, cutoff=None, sources=None):
        return history.window(self.root, self.sources if sources is None else sources, cutoff or self.cutoff)

    def test_exact_window_and_repeated_old_headline(self):
        day = timedelta(days=1)
        tick = timedelta(microseconds=1)
        early = self.cutoff - day
        old, included, almost, late = [self.article(key) for key in ('old', 'start', 'near-end', 'late')]
        self.record(self.frame('a', early-tick, old), self.frame('a', early, old, included),
                    self.frame('b', self.cutoff-tick, almost), self.frame('a', self.cutoff, late))
        rows, success = self.read()
        self.assertEqual([r['title'] for r in rows], ['AI start', 'AI near-end'])
        self.assertEqual(success, {'a', 'b'})
        self.assertEqual([r['title'] for r in self.read(self.cutoff+day)[0]], ['AI late'])

    def test_retries_out_of_order_canonical_identity_and_source_selection(self):
        old = self.cutoff - timedelta(hours=9)
        new = self.cutoff - timedelta(hours=2)
        first = self.frame('b', old, self.article('story?utm_source=b', title='First title'))
        repeated = self.frame('a', new, self.article('story#more', title='Later title'))
        self.record(repeated, first, repeated, first)
        rows, success = self.read()
        self.assertEqual((len(rows), success), (1, {'a','b'}))
        self.assertEqual(rows[0]['title'], 'First title')
        self.assertEqual(datetime.fromisoformat(rows[0]['first_observed_at']), old)
        [second], _ = self.read(sources=[self.a, {**self.b, 'enabled': False}])
        self.assertEqual(second['title'], 'Later title')
        self.assertEqual(datetime.fromisoformat(second['first_observed_at']), old)
        with closing(sqlite3.connect(self.root / history.DB)) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM observations').fetchone()[0], 2)

    def test_preview_and_normal_sources_count_once_and_use_earliest_observation(self):
        source = default_settings()['sources'][5]
        preview = {**source, 'id': 'openai'}
        old = self.cutoff - timedelta(hours=2)
        new = self.cutoff - timedelta(hours=1)
        history.record_frames(self.root, [preview], [self.frame('openai', old, self.article('shared'))])
        self.assertEqual(self.read(sources=[source])[1], {source['id']})
        history.record_frames(self.root, [source], [
            self.frame(source['id'], new, self.article('shared', title='Newer title'), self.article('latest'))])
        rows, covered = self.read(sources=[source])
        self.assertEqual(covered, {source['id']})
        self.assertEqual([(item['title'], item['source_id']) for item in rows],
                         [('AI shared', source['id']), ('AI latest', source['id'])])
        self.assertEqual(datetime.fromisoformat(rows[0]['first_observed_at']), old)
        self.assertEqual(self.read(sources=[{**source, 'url': 'https://openai.com/another.xml'}]), ([], set()))
        self.assertEqual(self.read(sources=[{**source, 'enabled': False}]), ([], set()))

    def test_url_and_keyword_edits_are_applied_at_publication(self):
        now = self.cutoff - timedelta(hours=1)
        self.record(self.frame('a', now, self.article('model', summary='public beta')),
                    self.frame('b', now, self.article('other')))
        rows, ok = self.read(sources=[{**self.a, 'name':'Renamed', 'include':['BETA']},
                                      {**self.b, 'url':'https://b.example/new-feed'}])
        self.assertEqual([(r['source_name'], r['title']) for r in rows], [('Renamed', 'AI model')])
        self.assertEqual(ok, {'a'})
        self.assertEqual(self.read(sources=[{**self.a, 'exclude':['beta']}]), ([], {'a'}))

    def test_first_observation_retains_only_one_eligible_image(self):
        first = self.cutoff - timedelta(hours=2)
        later = self.cutoff - timedelta(hours=1)
        source_url = 'https://aiera.com.cn/2026/earliest'
        cover_url = 'https://aiera.com.cn/uploads/earliest.jpg'
        item = dict(self.article('earliest'), url=source_url, images=[
            {'url': 'https://unregistered.example/unrelated.jpg'},
            {'url': 'https://aiera.com.cn/uploads/logo.png'},
            {'url': cover_url},
            {'url': 'https://aiera.com.cn/uploads/extra.jpg'},
        ])
        self.record(self.frame('a', first, item),
                    self.frame('a', later, {**item, 'title': 'Later title',
                                            'images': [{'url': 'https://aiera.com.cn/uploads/later.jpg'}]}))
        [saved], _ = self.read()
        self.assertEqual(saved['title'], item['title'])
        self.assertEqual(datetime.fromisoformat(saved['first_observed_at']), first)
        self.assertEqual(saved['cover_candidate'], cover_url)
        self.assertNotIn('images', saved)

    def test_failed_fetch_does_not_count_as_coverage_or_refresh_a_link(self):
        now = self.cutoff - timedelta(hours=1)
        frame = self.frame('a', now, self.article('cached'))
        self.record({**frame, 'reason':'timeout'}, {**frame, 'result':{**frame['result'],'reason':'invalid_feed'}},
                    self.frame('b', now))
        self.assertEqual(self.read(), ([], {'b'}))

    def test_store_initialization_and_changed_sources(self):
        self.assertEqual(self.read(), ([], set()))
        (self.root / history.DB).touch()
        self.assertEqual(self.read(), ([], set()))
        frame = self.frame('a', self.cutoff-timedelta(minutes=1), self.article('ignored'))
        history.record_frames(self.root, [self.b], [frame])
        self.assertEqual(self.read(), ([], set()))

    def test_prior_round_survives_restart_and_does_not_leak_later_source_details(self):
        self.record(self.frame('a', self.cutoff-timedelta(hours=4), self.article('off-front-page')),
                    self.frame('a', self.cutoff-timedelta(minutes=1)),
                    self.frame('b', self.cutoff, self.article('off-front-page', title='After cutoff')))
        items, success = history.window(Path(str(self.root)), self.sources, self.cutoff)
        self.assertEqual(([r['title'] for r in items], success), (['AI off-front-page'], {'a'}))
        self.assertEqual(self.read(sources=[self.b]), ([], set()))

    def test_concurrent_retry_and_rollback(self):
        when = self.cutoff - timedelta(minutes=1)
        frame = self.frame('a', when, self.article('story'))
        with ThreadPoolExecutor(max_workers=3) as pool:
            list(pool.map(lambda _: self.record(frame), range(6)))
        broken = self.frame('b', when, self.article('broken', title=object()))
        with self.assertRaises(TypeError):
            self.record(self.frame('b', when, self.article('rolled-back')), broken)
        rows, ok = self.read()
        self.assertEqual(([r['title'] for r in rows], ok), (['AI story'], {'a'}))
