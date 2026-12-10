"""Exact live snapshots, subscription matches and run receipts."""

from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from control_everything.workspace import news_hot, news_hot_history as history, news_hot_live as live


class LiveEditionsTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.now = datetime(2026, 12, 10, 12, tzinfo=timezone.utc)
        self.src = dict(
            id='feed', name='Wire', url='https://wire.example/rss', enabled=True, include=[], exclude=[]
        )

    def record(self, source, at, **fields):
        item = {'url': 'https://wire.example/news', 'title': 'Qwen releases AI model', **fields}
        history.record_frames(
            self.root,
            [source],
            [dict(source_id=source['id'], reason=None, fetched_at=at.isoformat(), result={'items': [item]})],
        )
        return item

    def test_subscription_fixture(self):
        path = Path(__file__).parents[1] / 'fixtures/news/subscription-keywords.json'
        for case in json.loads(path.read_text('utf-8')):
            with self.subTest(case['name']):
                self.assertEqual(
                    history.subscription_matches(case['item'], case['include'], case['exclude']), case['expected']
                )

    def test_exclusive_start_inclusive_end_and_daily_url_is_still_live(self):
        self.record(self.src, self.now - timedelta(days=1))
        self.assertEqual(live.rank(self.root, [self.src], self.now), [])
        self.now -= timedelta(hours=1)
        stories = live.rank(self.root, [self.src], self.now)
        self.assertEqual(len(stories), 1)
        self.assertFalse((self.root / news_hot.DB).exists())
        items, _ = history.window(self.root, [self.src], self.now)
        daily = news_hot.publish(self.root, items, self.now)
        same = live.rank(self.root, [self.src], self.now)
        self.assertEqual(same[0]['id'], daily['stories'][0]['id'])
        self.assertEqual(same[0]['score'], daily['stories'][0]['score'])
        self.assertEqual(news_hot.current(self.root), daily)
        other = dict(self.src, id='other', name='Other', url='https://other.example/rss')
        self.record(other, self.now, body_blocks=[{'type': 'li', 'text': 'ＢＥＴＡ'}])
        picked = live.rank(self.root, [dict(self.src, exclude=['qwen']), dict(other, include=['beta'])], self.now)
        self.assertEqual(picked[0]['sources'], ['Other'])
        self.assertEqual(len(picked[0]['reports']), 1)

    def test_immutable_versions_and_run_recovery(self):
        r = self.root
        self.assertIsNone(live.latest(r)['current'])
        self.assertIsNone(live.operation(r, 'missing'))
        self.assertIsNone(live.edition(r, 'missing'))
        self.assertEqual(list(r.iterdir()), [])
        source = {'id': 'feed', 'name': 'Wire', 'state': 'success', 'reason': None}
        data = [{'id': '1', 'title': 'One'}, {'id': '2', 'title': 'Two'}]
        live.begin(r, 'original', self.now, 1, [self.src], operation_id='click')
        live.link(r, 'other', 'original', self.now)
        live.finish(r, 'original', self.now, 'ready', None, [source], stories=data)
        live.begin(r, 'empty', self.now, 1, [self.src])
        live.finish(r, 'empty', self.now, 'ready', None, [source], stories=[])
        live.begin(r, 'lost', self.now, 1, [self.src], operation_id='pending')
        live.interrupt(r, self.now)
        live.reject(r, 'busy', 'worker_busy', self.now)
        self.assertEqual(live.operation(r, 'busy')['state'], 'rejected')
        self.assertEqual(live.operation(r, 'pending')['state'], 'interrupted')
        self.assertEqual(live.operation(r, 'other')['snapshot_id'], 'original')
        self.assertEqual(live.latest(r)['current']['snapshot_id'], 'empty')
        self.assertEqual(live.latest(r)['last_nonempty']['snapshot_id'], 'original')
        self.assertEqual(live.edition(r, 'original')['stories'], data)
        self.assertEqual(live.run(r, 'original')['successful_sources'], 1)

    def test_daily_exact_and_last_nonempty(self):
        item = self.record(self.src, self.now)
        first = news_hot.publish(self.root, [item], self.now)
        empty = news_hot.publish(self.root, [], self.now + timedelta(days=1))
        self.assertEqual(news_hot.last_nonempty_date(self.root), first['date'])
        self.assertEqual(news_hot.edition(self.root, first['date']), first)
        self.assertEqual(news_hot.edition(self.root, empty['date']), empty)

    def test_legacy_body_requires_same_fetch_feed_and_article(self):
        item = self.record(self.src, self.now)
        with closing(sqlite3.connect(self.root / history.DB)) as db, db:
            payload = json.loads(db.execute('SELECT item FROM observations').fetchone()[0])
            del payload['subscription_text']
            db.execute('UPDATE observations SET item=?', (json.dumps(payload),))
        include = [dict(self.src, include=['last block'])]
        cached = {
            **item,
            'source_id': 'feed',
            'fetched_at': self.now.isoformat(),
            'body_blocks': [{'type': 'li', 'text': 'Last block'}],
        }

        def read(source, article):
            streams = {'ai': {'sources': [source], 'items': [article]}}
            return live.rank(self.root, include, self.now, cached_feeds=streams)

        self.assertEqual(len(read(self.src, cached)), 1)
        self.assertEqual(read(dict(self.src, url='https://wire.example/other'), cached), [])
        self.assertEqual(read(self.src, dict(cached, url='https://wire.example/other')), [])
        self.assertEqual(
            read(self.src, dict(cached, fetched_at=(self.now - timedelta(minutes=1)).isoformat())), []
        )

    def test_seed_preserves_actual_as_of_without_reconstructing_a_batch(self):
        self.assertIsNone(live.seed_candidate(self.root, [self.src], self.now))
        earlier = self.now - timedelta(hours=7)
        self.record(self.src, earlier)
        as_of, stories = live.seed_candidate(self.root, [self.src], self.now)
        self.assertEqual(as_of, earlier)
        live.store_seed(self.root, 11, as_of, stories, self.now)
        latest = live.latest(self.root)
        self.assertEqual(datetime.fromisoformat(latest['current']['as_of']), earlier)
        self.assertEqual(latest['current']['story_count'], 1)
        self.assertIsNone(latest['last_attempt'])
        self.assertIsNone(live.seed_candidate(self.root, [self.src], self.now))
        live.store_seed(self.root, 12, self.now, [], self.now)
        self.assertEqual(live.latest(self.root), latest)

    def test_active_event_cannot_absorb_older_first_discoveries_in_rank_or_seed(self):
        for hours, name in [(30, 'old'), (24, 'boundary'), (0, 'current')]:
            observed = self.now - timedelta(hours=hours)
            self.record(self.src, observed, url='https://' + name + '.example/ai', published_at=observed.isoformat())
        ranked = live.rank(self.root, [self.src], self.now)
        as_of, seeded = live.seed_candidate(self.root, [self.src], self.now)
        self.assertEqual(seeded, ranked)
        self.assertEqual(as_of, self.now)
        self.assertEqual(len(ranked), 1)
        self.assertEqual([r['url'] for r in ranked[0]['reports']], ['https://current.example/ai'])
        self.assertEqual(ranked[0]['score'], 1)

    def test_finish_failure_rolls_back_snapshot_and_recoverable_receipt(self):
        live.begin(self.root, 'batch', self.now, 1, [self.src], operation_id='click')
        with closing(sqlite3.connect(self.root / live.DB)) as db, db:
            db.execute(
                'CREATE TRIGGER simulate_failed_write BEFORE UPDATE ON runs '
                "BEGIN SELECT RAISE(ABORT,'cannot commit'); END"
            )
        with self.assertRaises(sqlite3.IntegrityError):
            live.finish(self.root, 'batch', self.now, 'ready', None, [], stories=[])
        self.assertIsNone(live.edition(self.root, 'batch'))
        self.assertEqual(live.operation(self.root, 'click')['state'], 'running')

    def test_expired_version_removed_but_pinned_versions_and_receipts_survive(self):
        for run_id, stories in [('first', [{}]), ('older', []), ('empty', [])]:
            live.begin(self.root, run_id, self.now, 1, [self.src], operation_id=run_id)
            live.finish(self.root, run_id, self.now, 'ready', None, [], stories=stories)
        later = self.now + timedelta(hours=25)
        live.begin(self.root, 'running', later, 1, [self.src])
        self.assertIsNone(live.operation(self.root, 'first'))
        self.assertIsNone(live.edition(self.root, 'older'))
        self.assertIsNone(live.run(self.root, 'older'))
        self.assertIsNotNone(live.edition(self.root, 'first'))
        self.assertEqual(live.run(self.root, 'first')['state'], 'ready')
        self.assertIsNotNone(live.edition(self.root, 'empty'))
        self.assertEqual(live.latest(self.root)['current']['snapshot_id'], 'empty')

    def test_manual_daily_expands_the_official_window_and_keeps_its_history(self):
        early = datetime.fromisoformat('2026-12-10T06:31:00+08:00')
        first = early - timedelta(hours=20)
        self.record(self.src, first, url='https://wire.example/yesterday')
        self.record(self.src, early + timedelta(hours=3), url='https://wire.example/today')
        _, without_official = live.rank_daily(self.root, [self.src], '2026-12-10', early + timedelta(hours=6))
        self.assertEqual({r['url'] for s in without_official for r in s['reports']}, {'https://wire.example/today'})
        candidates, _ = history.window(self.root, [self.src], early)
        official = news_hot.publish(self.root, candidates, early)
        cutoff, manual = live.rank_daily(self.root, [self.src], '2026-12-10', early + timedelta(hours=6))
        self.assertEqual(cutoff, early + timedelta(hours=6))
        self.assertEqual({r['url'] for s in manual for r in s['reports']},
                         {'https://wire.example/yesterday', 'https://wire.example/today'})
        self.assertEqual(news_hot.edition(self.root, '2026-12-10'), official)
        self.assertEqual(live.rank_daily(self.root, [dict(self.src, exclude=['qwen'])], '2026-12-10', cutoff)[1], [])

    def test_daily_storage_and_live_receipts_survive_different_target_failures(self):
        day = '2026-12-10'
        for run_id in ('a', 'b'):
            live.begin(self.root, run_id, self.now, 1, [self.src], operation_id='daily' + run_id, daily_date=day)
            live.link(self.root, 'latest' + run_id, run_id, self.now)
        with patch.object(live, '_snapshot', side_effect=sqlite3.OperationalError('full')):
            sources = [{'id': 'feed', 'state': 'success'}, {'id': 'other', 'state': 'failed', 'reason': 'timeout'}]
            live.finish(self.root, 'a', self.now, 'ready', None, sources, stories=[], daily={day: (self.now, [])})
        a = live.operation(self.root, 'dailya')
        self.assertEqual((a['kind'], a['date'], a['state']), ('daily', day, 'ready'))
        self.assertEqual(live.operation(self.root, 'latesta')['state'], 'failed')
        self.assertEqual(live.current_daily(self.root, day), live.daily_edition(self.root, a['snapshot_id']))
        saved_receipt = live.current_daily(self.root, day)['receipt']
        for field in ('run_id', 'finished_at', 'kind', 'date', 'state', 'reason', 'snapshot_id', 'as_of'):
            self.assertEqual(saved_receipt[field], a[field])
        self.assertEqual((saved_receipt['successful_sources'], saved_receipt['failed_sources'], saved_receipt['sources']),
                         (1, 1, sources))
        with closing(sqlite3.connect(self.root / live.DB)) as db, db:
            db.execute("CREATE TRIGGER fail_daily BEFORE INSERT ON daily_snapshots BEGIN SELECT RAISE(ABORT,'full'); END")
        live.finish(self.root, 'b', self.now, 'ready', None, [], stories=[], daily={day: (self.now, [])})
        self.assertEqual(live.operation(self.root, 'latestb')['state'], 'ready')
        b = live.operation(self.root, 'dailyb')
        self.assertEqual((b['state'], b['snapshot_id'], b['reason']), ('failed', None, 'snapshot_write_failed'))
        self.assertEqual(live.current_daily(self.root, day)['version'], a['snapshot_id'])

    def test_daily_only_preserves_latest_and_pins_the_last_manual_edition_of_each_day(self):
        live.begin(self.root, 'live', self.now, 2, [self.src])
        live.finish(self.root, 'live', self.now, 'ready', None, [], stories=[])
        previous = live.latest(self.root)
        for n in range(3):
            at = self.now + timedelta(hours=n)
            name = str(n) * 32
            day = at.astimezone(news_hot.BEIJING).date().isoformat()
            live.begin(self.root, name, at, 2, [self.src], operation_id=name, daily_date=day)
            live.finish(self.root, name, at, 'ready', None, [], daily={day: (at, [])})
            if n == 0:
                first = live.operation(self.root, name)['snapshot_id']
        last = live.current_daily(self.root, day)
        self.assertEqual(live.latest(self.root), previous)
        later = self.now + timedelta(days=3)
        live.begin(self.root, 'other', later, 3, [self.src])
        self.assertIsNone(live.daily_edition(self.root, first))
        self.assertEqual(live.daily_edition(self.root, last['version']), last)
        self.assertEqual(live.daily_edition(self.root, last['version'])['receipt']['run_id'], name)
        self.assertIsNone(live.operation(self.root, name))
        # Editions retained by an earlier version may already have outlived their run.
        with closing(sqlite3.connect(self.root / live.DB)) as db, db:
            db.execute('DELETE FROM runs WHERE run_id=?', (name,))
        self.assertIsNone(live.daily_edition(self.root, last['version'])['receipt'])

    def test_legacy_snapshot_reads_and_pending_daily_restart(self):
        live.begin(self.root, 'older', self.now, 1, [self.src], operation_id='old-click')
        live.finish(self.root, 'older', self.now, 'ready', None, [], stories=[])
        with closing(sqlite3.connect(self.root / live.DB)) as db, db:
            for table in ('daily_operations', 'daily_snapshots', 'daily_only_runs'):
                db.execute('DROP TABLE ' + table)
        self.assertIsNone(live.current_daily(self.root, '2026-12-10'))
        self.assertEqual(live.operation(self.root, 'old-click')['snapshot_id'], 'older')
        self.assertEqual(live.latest(self.root)['current']['snapshot_id'], 'older')
        live.begin(self.root, 'daily', self.now, 2, [self.src], operation_id='new', daily_date='2026-12-10')
        live.interrupt(self.root, self.now)
        interrupted = live.operation(self.root, 'new')
        self.assertEqual((interrupted['kind'], interrupted['snapshot_id'], interrupted['state']),
                         ('daily', None, 'interrupted'))
        self.assertEqual(live.latest(self.root)['last_attempt']['run_id'], 'older')

    def test_mixed_clicks_share_one_cross_midnight_fetch_and_use_their_own_cutoffs(self):
        from control_everything.workspace.news_reader import NewsReader
        from control_everything.workspace.news_runtime import NewsRuntime
        from tests.backend.test_news_runtime import Owner, SubscriptionBatch

        after = datetime.fromisoformat('2026-12-11T00:01:00+08:00')
        batch = SubscriptionBatch(after)
        batch.resume.clear()
        now = [after - timedelta(minutes=2)]
        reader = NewsReader(self.root, None, runtime_factory=lambda r: NewsRuntime(
            r, owner=Owner(), clock=lambda: now[0], feed_runner=batch))
        self.addCleanup(reader.close)
        first = reader.runtime.request_hot_refresh('a' * 32, 'daily')
        try:
            self.assertTrue(batch.started.wait(2))
            now[0] = after
            second = reader.runtime.request_hot_refresh('b' * 32, 'latest')
            third = reader.runtime.request_hot_refresh('c' * 32, 'daily')
            self.assertEqual({op['run_id'] for op in (first, second, third)}, {first['run_id']})
        finally:
            batch.resume.set()
        reader.runtime.worker.join(3)
        a, b, c = [live.operation(self.root, name * 32) for name in 'abc']
        self.assertEqual((batch.calls, a['date'], c['date']), (1, '2026-12-10', '2026-12-11'))
        self.assertTrue(all(op['state'] == 'ready' for op in (a, b, c)))
        self.assertEqual(len({op['snapshot_id'] for op in (a, b, c)}), 3)
        self.assertEqual(live.daily_edition(self.root, a['snapshot_id'])['stories'], [])
        self.assertEqual(len(live.daily_edition(self.root, c['snapshot_id'])['stories']), 1)
        self.assertEqual(len(live.edition(self.root, b['snapshot_id'])['stories']), 1)
        self.assertEqual(reader.runtime.request_hot_refresh('a' * 32, 'daily'), a)
