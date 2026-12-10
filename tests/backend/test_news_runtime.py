"""No listener or child process: owner, cache generation and schedule contracts."""
from contextlib import closing
from datetime import datetime, timezone, timedelta
import copy
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch
from control_everything.workspace import news_hot_live
from control_everything.workspace.news_reader import NewsReader
from control_everything.workspace.news_runtime import NewsRuntime, NewsBusy, NewsUnavailable, RevisionConflict
from tests.backend.test_news_settings import body


class Owner:
    def __init__(self, allowed=True):
        self.allowed, self.released = allowed, False
    def acquire(self): return self.allowed
    def release(self): self.released = True


class SubscriptionBatch:
    """Exercise the real runtime and SQLite paths with a controlled subscription worker."""
    def __init__(self, now):
        self.now = now
        self.started = threading.Event()
        self.resume = threading.Event()
        self.resume.set()
        self.calls = 0
        self.outcomes = ['success']
        self.title = 'OpenAI 发布编程模型'

    def __call__(self, root, sources, *args):
        self.sources = sources
        self.calls += 1
        return self

    def run(self):
        self.started.set()
        if not self.resume.wait(4):
            raise TimeoutError('fixture release')
        frames = []
        for source, result in zip(self.sources, self.outcomes):
            frame = {'source_id': source['id'], 'fetched_at': self.now.isoformat(), 'reason': None, 'result': None}
            if result == 'success':
                item = {'id': '1' * 24, 'url': 'https://example.org/model', 'source_id': source['id'],
                        'source_name': source['name'], 'title': self.title, 'fetched_at': frame['fetched_at']}
                frame['result'] = {'items': [item] if self.title else []}
            else:
                frame['reason'] = result
            frames.append(frame)
        return frames, None, True

    def cleanup(self):
        return True


class RuntimeTests(unittest.TestCase):
    def make_reader(self, root, owner=None, clock=None, runner=None):
        reader = NewsReader(root, None, runtime_factory=lambda r: NewsRuntime(r, owner=owner or Owner(), clock=clock, feed_runner=runner))
        self.addCleanup(lambda: reader.close() if not reader.runtime.closed else None)
        return reader

    def test_snapshot_never_fetches_or_writes_and_preserves_old_reader_id(self):
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder)
            self.assertEqual(reader.reader_id, hashlib.sha256(str(Path(folder).resolve()).encode()).hexdigest()[:32])
            self.assertEqual(reader.sample()['sample']['streams']['ai']['items'], [])
            self.assertEqual(list(Path(folder).iterdir()), [])
            reader.close()

    def test_cas_and_replace_failure_do_not_publish(self):
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder)
            first = reader.runtime.save_settings(body(reader.runtime.settings))
            self.assertEqual(first['settings']['revision'], 1)
            with self.assertRaises(RevisionConflict): reader.runtime.save_settings(body({**reader.runtime.settings, 'revision': 0}))
            before = copy.deepcopy(reader.runtime.settings)
            with patch('control_everything.workspace.news_settings.save', side_effect=OSError('disk')):
                with self.assertRaises(OSError): reader.runtime.save_settings(body(before))
            self.assertEqual(reader.runtime.settings, before)
            reader.close()

    def test_hot_refresh_rejections_remain_bound_to_original_click(self):
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder)
            runtime = reader.runtime
            value = body(runtime.settings)
            for source in value['sources']:
                source['enabled'] = False
            runtime.save_settings(value)
            with patch.object(runtime, '_begin') as begin:
                off = runtime.request_hot_refresh('a' * 32)
                self.assertEqual((off['state'], off['reason']), ('rejected', 'no_enabled_sources'))
                value = body(runtime.settings)
                value['sources'][0]['enabled'] = True
                runtime.save_settings(value)
                runtime.slot = {'kind': 'browser'}
                busy = runtime.request_hot_refresh('b' * 32)
                self.assertEqual((busy['state'], busy['reason']), ('rejected', 'worker_busy'))
                runtime.slot = None
                self.assertEqual(runtime.request_hot_refresh('a' * 32), off)
                self.assertEqual(runtime.request_hot_refresh('b' * 32), busy)
                begin.assert_not_called()
            reader.close()

    def test_hot_clicks_share_one_batch_and_keep_pending_plan(self):
        now = datetime.fromisoformat('2026-12-10T13:40:00+08:00')
        batch = SubscriptionBatch(now)
        batch.outcomes.append('timeout')
        batch.resume.clear()
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, runner=batch, clock=lambda: now)
            runtime = reader.runtime
            runtime.status.update(pending_due=True, scheduled_for=now.isoformat())
            with patch.object(reader, 'refresh_sections') as sections, patch.object(reader.jobs, 'begin') as browser:
                first = runtime.request_hot_refresh('a' * 32)
                self.assertTrue(batch.started.wait(2))
                self.assertEqual(first, runtime.request_hot_refresh('a' * 32))
                second = runtime.request_hot_refresh('b' * 32)
                self.assertEqual((second['state'], second['run_id']), ('running', first['run_id']))
                batch.resume.set()
                runtime.worker.join(3)
                ready = runtime.request_hot_refresh('a' * 32)
                self.assertEqual((ready['state'], ready['successful_sources'], ready['failed_sources']), ('ready', 1, 1))
                self.assertTrue(all(row['state'] == 'unknown' for row in ready['sources'][2:]))
                self.assertEqual(ready['snapshot_id'], news_hot_live.operation(reader.root, 'b' * 32)['snapshot_id'])
                version = news_hot_live.edition(reader.root, ready['snapshot_id'])
                self.assertEqual(version['stories'][0]['title'], batch.title)
                self.assertEqual(datetime.fromisoformat(version['as_of']), now)
                self.assertEqual(batch.calls, 1)
                self.assertTrue(runtime.status['pending_due'])
                self.assertEqual(runtime.status['scheduled_for'], now.isoformat())
                sections.assert_not_called()
                browser.assert_not_called()
            reader.close()

    def test_live_empty_success_reopens_and_all_failure_keeps_its_time(self):
        stamp = datetime.fromisoformat('2026-12-10T14:00:00+08:00')
        batch = SubscriptionBatch(stamp)
        batch.title = ''
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, runner=batch, clock=lambda: batch.now)
            total = sum(source['enabled'] for source in reader.runtime.settings['sources'])
            for op, outcomes in [('a', ['success'] * total), ('b', ['success'] + ['timeout'] * (total - 1))]:
                batch.outcomes = outcomes
                batch.now += timedelta(minutes=1)
                reader.runtime.request_hot_refresh(op * 32)
                reader.runtime.worker.join(3)
                saved = news_hot_live.operation(reader.root, op * 32)
                self.assertEqual((saved['state'], saved['successful_sources']), ('ready', outcomes.count('success')))
                self.assertEqual(news_hot_live.edition(reader.root, saved['snapshot_id'])['stories'], [])
            before = news_hot_live.latest(reader.root)['current']
            batch.now += timedelta(minutes=1)
            batch.outcomes = ['timeout'] * total
            reader.runtime.request_hot_refresh('c' * 32)
            reader.runtime.worker.join(3)
            failed = news_hot_live.operation(reader.root, 'c' * 32)
            self.assertEqual((failed['state'], failed['reason'], failed['failed_sources']), ('failed', 'all_sources_failed', total))
            self.assertIsNone(failed['snapshot_id'])
            self.assertEqual(news_hot_live.latest(reader.root)['current'], before)
            reader.close()

    def test_hot_snapshot_does_not_wait_for_scheduled_browser_and_new_click_is_busy(self):
        now = datetime.fromisoformat('2026-12-10T14:05:00+08:00')
        batch = SubscriptionBatch(now)
        batch.resume.clear()
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, runner=batch, clock=lambda: now)
            runtime = reader.runtime
            # The synthetic browser exercises the runtime hand-off on every platform.
            runtime.settings['schedule'].update(enabled=True, interval_minutes=15)
            runtime.settings['schedule']['browser'].update(enabled=True, query='AI models', topic='models')
            browser_started, browser_done = threading.Event(), threading.Event()
            thread = threading.Thread(target=lambda: browser_done.wait(4))

            def open_browser(*args):
                reader.jobs.thread = thread
                thread.start()
                browser_started.set()
                return {'job_id': 'fixture'}
            with (patch.object(reader.jobs, 'begin', side_effect=open_browser),
                  patch.object(reader.jobs, 'snapshot', return_value={'state': 'failed'})):
                with runtime.lock:
                    runtime._begin('scheduled', 'feed', None)
                self.assertTrue(batch.started.wait(2))
                follow = runtime.request_hot_refresh('a' * 32)
                batch.resume.set()
                try:
                    self.assertTrue(browser_started.wait(2))
                    before = news_hot_live.run(reader.root, follow['run_id'])
                    self.assertEqual(before['state'], 'ready')
                    self.assertEqual(runtime.request_hot_refresh('b' * 32)['reason'], 'worker_busy')
                finally:
                    browser_done.set()
                runtime.worker.join(3)
                self.assertEqual(news_hot_live.run(reader.root, follow['run_id']), before)
                self.assertEqual(runtime.status['result'], 'partial')
                self.assertEqual(batch.calls, 1)
            reader.close()

    def test_live_rank_allows_readers_and_checks_source_changes_before_commit(self):
        now = datetime.fromisoformat('2026-12-10T15:00:00+08:00')
        for change_source in (False, True):
            with self.subTest(change_source=change_source), tempfile.TemporaryDirectory() as folder:
                batch = SubscriptionBatch(now)
                reader = self.make_reader(folder, runner=batch, clock=lambda: now)
                runtime = reader.runtime
                ranking, resume = threading.Event(), threading.Event()
                original = news_hot_live.rank

                def rank(*args, **kwargs):
                    ranking.set()
                    if not resume.wait(4):
                        raise TimeoutError('fixture rank')
                    return original(*args, **kwargs)

                with patch.object(news_hot_live, 'rank', side_effect=rank):
                    first = runtime.request_hot_refresh('a' * 32)
                    try:
                        self.assertTrue(ranking.wait(2))
                        update = body(runtime.settings)
                        if change_source:
                            update['sources'][0]['exclude'] = ['OpenAI']
                        else:
                            update['view']['group'] = 'other'
                        runtime.save_settings(update)
                        follow = runtime.request_hot_refresh('b' * 32)
                        self.assertEqual(follow['state'], 'rejected' if change_source else 'running')
                    finally:
                        resume.set()
                    runtime.worker.join(3)
                receipt = news_hot_live.run(reader.root, first['run_id'])
                if change_source:
                    self.assertEqual((receipt['state'], receipt['reason']), ('failed', 'settings_changed'))
                    self.assertIsNone(news_hot_live.latest(reader.root)['current'])
                else:
                    self.assertEqual(receipt['state'], 'ready')
                reader.close()

    def test_live_admission_start_failure_and_snapshot_commit_failure_are_distinct(self):
        now = datetime.fromisoformat('2026-12-10T15:15:00+08:00')
        batch = SubscriptionBatch(now)
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, runner=batch, clock=lambda: now)
            runtime = reader.runtime
            with patch.object(news_hot_live, 'begin', side_effect=sqlite3.OperationalError('locked')):
                with self.assertRaisesRegex(NewsUnavailable, 'hot_store_unavailable'):
                    runtime.request_hot_refresh('a' * 32)
            self.assertEqual(batch.calls, 0)
            self.assertIsNone(news_hot_live.operation(reader.root, 'a' * 32))
            with patch('threading.Thread.start', side_effect=RuntimeError('cannot start')):
                with self.assertRaisesRegex(NewsUnavailable, 'worker_start_failed'):
                    runtime.request_hot_refresh('b' * 32)
            start_error = news_hot_live.operation(reader.root, 'b' * 32)
            self.assertEqual(start_error['state'], 'failed')
            self.assertTrue(all(s['state'] == 'not_attempted' for s in start_error['sources']))
            self.assertEqual(batch.calls, 0)
            with patch.object(news_hot_live, '_snapshot', side_effect=sqlite3.OperationalError('disk')):
                runtime.request_hot_refresh('c' * 32)
                runtime.worker.join(3)
            save_error = news_hot_live.operation(reader.root, 'c' * 32)
            self.assertEqual((save_error['state'], save_error['reason'], save_error['successful_sources']),
                             ('failed', 'snapshot_write_failed', 1))
            self.assertIsNone(news_hot_live.latest(reader.root)['current'])
            self.assertTrue(any(stream['items'] for stream in reader.feeds.values()))
            reader.close()

    def test_restart_interrupts_unfinished_clicks_and_preserves_terminal_result(self):
        now = datetime.fromisoformat('2026-12-10T15:30:00+08:00')
        batch = SubscriptionBatch(now)
        with tempfile.TemporaryDirectory() as folder:
            first = self.make_reader(folder, runner=batch, clock=lambda: now)
            first.runtime.request_hot_refresh('a' * 32)
            first.runtime.worker.join(3)
            prior = news_hot_live.operation(first.root, 'a' * 32)
            sources = first.runtime.settings['sources']
            first.close()
            news_hot_live.begin(first.root, '2' * 32, now, 0, sources, operation_id='b' * 32)
            reader = self.make_reader(folder, runner=batch, clock=lambda: now)
            with patch.object(reader.runtime, '_loop'):
                reader.runtime.start()
            interrupted = reader.runtime.request_hot_refresh('b' * 32)
            self.assertEqual((interrupted['state'], interrupted['reason']), ('interrupted', 'service_interrupted'))
            self.assertEqual(reader.runtime.request_hot_refresh('a' * 32), prior)
            self.assertEqual(batch.calls, 1)
            reader.close()

    def test_background_upgrade_uses_actual_observation_time_without_a_network_run(self):
        from control_everything.workspace import news_hot_history

        now = datetime.fromisoformat('2026-12-10T05:30:00+08:00')
        observed = now - timedelta(hours=1)
        with tempfile.TemporaryDirectory() as folder:
            batch = SubscriptionBatch(observed)
            reader = self.make_reader(folder, runner=batch, clock=lambda: now)
            sources = [s for s in reader.runtime.settings['sources'] if s['enabled']]
            batch.sources = sources
            news_hot_history.record_frames(reader.root, sources, batch.run()[0])
            def stop_after_upgrade():
                reader.runtime.stop.set()
                reader.runtime.wake.set()

            with patch.object(reader.runtime, 'tick', side_effect=stop_after_upgrade):
                reader.runtime.start()
                reader.runtime.thread.join(3)
                self.assertFalse(reader.runtime.thread.is_alive())
            current = news_hot_live.latest(reader.root)
            self.assertIsNone(current['last_attempt'])
            self.assertEqual(datetime.fromisoformat(current['current']['as_of']), observed)
            self.assertEqual(current['current']['story_count'], 1)
            self.assertEqual(batch.calls, 0)
            reader.close()

    def test_unreadable_live_store_blocks_click_but_preserves_existing_feed_history(self):
        from control_everything.workspace import news_hot_history

        now = datetime.fromisoformat('2026-12-10T05:30:00+08:00')
        batch = SubscriptionBatch(now)
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, runner=batch, clock=lambda: now)
            path = reader.root / news_hot_live.DB
            path.write_bytes(b'invalid SQLite fixture')
            with self.assertRaisesRegex(NewsUnavailable, 'hot_store_unavailable'):
                reader.runtime.request_hot_refresh('a' * 32)
            self.assertEqual(batch.calls, 0)
            reader.runtime.request_feed()
            reader.runtime.worker.join(3)
            self.assertEqual(batch.calls, 1)
            self.assertEqual(path.read_bytes(), b'invalid SQLite fixture')
            rows, covered = news_hot_history.window(reader.root, reader.runtime.settings['sources'], now + timedelta(minutes=1))
            self.assertEqual(([row['title'] for row in rows], len(covered)), ([batch.title], 1))
            reader.close()

    def test_unconfirmed_live_write_does_not_admit_another_click_until_reconciled(self):
        now = datetime.fromisoformat('2026-12-10T05:30:00+08:00')
        batch = SubscriptionBatch(now)
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, runner=batch, clock=lambda: now)
            runtime = reader.runtime
            with patch.object(news_hot_live, 'finish', side_effect=sqlite3.OperationalError('disk')):
                runtime.request_hot_refresh('a' * 32)
                runtime.worker.join(3)
                self.assertTrue(runtime.live_uncertain)
                self.assertEqual(news_hot_live.operation(reader.root, 'a' * 32)['state'], 'running')
                with self.assertRaisesRegex(NewsUnavailable, 'hot_store_unavailable'):
                    runtime.request_hot_refresh('b' * 32)
                self.assertEqual(batch.calls, 1)
            recovered = runtime.request_hot_refresh('a' * 32)
            self.assertEqual((recovered['state'], recovered['reason']), ('failed', 'snapshot_write_failed'))
            self.assertFalse(runtime.live_uncertain)
            self.assertEqual(batch.calls, 1)
            self.assertIsNone(news_hot_live.operation(reader.root, 'b' * 32))
            reader.close()

    def test_closing_during_ranking_cannot_publish_and_interrupts_original_click(self):
        now = datetime.fromisoformat('2026-12-10T15:31:00+08:00')
        batch = SubscriptionBatch(now)
        with tempfile.TemporaryDirectory() as folder:
            owner = Owner()
            reader = self.make_reader(folder, runner=batch, clock=lambda: now, owner=owner)
            ranking, resume = threading.Event(), threading.Event()

            def rank(*args, **kwargs):
                ranking.set()
                resume.wait(3)
                return []

            with patch.object(news_hot_live, 'rank', side_effect=rank):
                reader.runtime.request_hot_refresh('a' * 32)
                self.assertTrue(ranking.wait(2))
                closing = threading.Thread(target=reader.close)
                closing.start()
                try:
                    self.assertTrue(reader.runtime.stop.wait(2))
                    self.assertFalse(owner.released)
                finally:
                    resume.set()
                    closing.join(3)
            self.assertTrue(owner.released)
            self.assertEqual(news_hot_live.operation(reader.root, 'a' * 32)['state'], 'interrupted')
            self.assertIsNone(news_hot_live.latest(reader.root)['current'])

    def test_non_owner_reads_without_writes_or_start(self):
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, owner=Owner(False))
            reader.runtime.start()
            self.assertEqual(reader.runtime.snapshot()['owner'], 'owner_elsewhere')
            with self.assertRaises(NewsUnavailable): reader.runtime.save_settings(body(reader.runtime.settings))
            with self.assertRaises(NewsUnavailable): reader.runtime.request_feed()
            self.assertEqual(list(Path(folder).iterdir()), [])
            reader.close()

    def test_invalid_settings_preserved_and_read_only(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'settings.json'
            path.write_bytes(b'{broken')
            reader = self.make_reader(folder)
            self.assertEqual(reader.runtime.snapshot()['reason'], 'settings_invalid')
            with self.assertRaises(NewsUnavailable): reader.runtime.request_feed()
            self.assertEqual(path.read_bytes(), b'{broken')
            # Blocked owner intentionally retained until this simulated process exits.
            with self.assertRaises(NewsUnavailable): reader.close()

    def test_manual_busy_never_queues_and_due_merges(self):
        with tempfile.TemporaryDirectory() as folder:
            now = datetime.fromisoformat('2026-10-25T00:00:00+00:00')
            reader = self.make_reader(folder, clock=lambda: now)
            value = body(reader.runtime.settings)
            value['schedule'].update(enabled=True, interval_minutes=15)
            reader.runtime.save_settings(value)
            reader.runtime.slot = {'id': 'busy'}
            with self.assertRaises(NewsBusy): reader.runtime.request_feed()
            self.assertFalse(reader.runtime.status['pending_due'])
            reader.runtime.tick(now + timedelta(hours=2))
            self.assertTrue(reader.runtime.status['pending_due'])
            self.assertEqual(reader.runtime.status['next_run_at'], '2026-10-25T02:15:00+00:00')
            reader.runtime.tick(now + timedelta(hours=3))
            self.assertTrue(reader.runtime.status['pending_due'])
            value = body(reader.runtime.settings)
            value['schedule']['enabled'] = False
            reader.runtime.save_settings(value)
            self.assertFalse(reader.runtime.status['pending_due'])
            reader.runtime.slot = None
            reader.close()

    def test_display_change_does_not_reanchor_schedule(self):
        with tempfile.TemporaryDirectory() as folder:
            now = datetime.fromisoformat('2026-10-25T00:00:00+00:00')
            reader = self.make_reader(folder, clock=lambda: now)
            value = body(reader.runtime.settings)
            value['schedule'].update(enabled=True, interval_minutes=15)
            reader.runtime.save_settings(value)
            due = reader.runtime.status['next_run_at']
            now += timedelta(minutes=5)
            value = body(reader.runtime.settings)
            value['sources'][0]['name'] = 'Renamed'
            reader.runtime.save_settings(value)
            self.assertEqual(reader.runtime.status['next_run_at'], due)
            reader.close()

    def test_half_hour_history_survives_restart_and_supplies_0631_edition(self):
        from control_everything.workspace.news_hot import current
        now = datetime.fromisoformat('2026-11-29T06:00:00+08:00')
        calls = []

        class Batch:
            def __init__(self, root, sources, *args):
                self.sources = sources

            def run(self):
                calls.append(now)
                frames = []
                for source in self.sources:
                    items = []
                    if len(calls) == 1 and source == self.sources[0]:
                        items.append({'id': 'a'*24, 'source_id': source['id'], 'source_name': source['name'],
                                      'title': 'Qwen 发布编程模型', 'url': 'https://example.org/early',
                                      'fetched_at': now.isoformat()})
                    frames.append({'source_id': source['id'], 'reason': None, 'fetched_at': now.isoformat(),
                                   'result': {'items': items}})
                return frames, None, True

        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, clock=lambda: now, runner=Batch)
            with patch.object(reader.runtime, '_loop'):
                reader.runtime.start()
            reader.runtime.tick()
            reader.runtime.worker.join(3)
            self.assertEqual(len(calls), 1)
            self.assertIsNone(current(reader.root))
            self.assertEqual(reader.runtime.hot_snapshot()['next_run_at'], '2026-11-28T22:31:00+00:00')
            now += timedelta(minutes=30)
            reader.runtime.tick()
            reader.runtime.worker.join(3)
            self.assertEqual(len(calls), 2)
            self.assertIsNone(current(reader.root))
            reader.close()

            reader = self.make_reader(folder, clock=lambda: now, runner=Batch)
            with patch.object(reader.runtime, '_loop'):
                reader.runtime.start()
            now += timedelta(minutes=1)
            reader.runtime.tick()
            edition = current(reader.root)
            self.assertEqual(edition['date'], '2026-11-29')
            self.assertEqual(edition['stories'][0]['title'], 'Qwen 发布编程模型')
            self.assertEqual(reader.runtime.hot_snapshot()['state'], 'published')
            reader.runtime.tick()
            self.assertEqual(len(calls), 2)
            actual = current(reader.root)
            for version in (edition, actual):
                for story in version['stories']:
                    story.pop('cover', None)
            self.assertEqual(actual, edition)
            reader.close()

    def test_late_start_uses_historical_window_and_preserves_previous_edition_on_failure(self):
        from control_everything.workspace import news_hot, news_hot_history
        now = datetime.fromisoformat('2026-11-29T23:59:00+08:00')
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, clock=lambda: now)
            sources = reader.runtime.settings['sources']
            prior = news_hot.publish(reader.root, [], now - timedelta(days=1))
            with patch.object(reader.runtime, '_loop'):
                reader.runtime.start()
            with patch.object(reader.runtime, '_begin') as begin:
                reader.runtime.tick()
                self.assertEqual(news_hot.current(reader.root), prior)
                self.assertEqual(reader.runtime.hot_snapshot()['reason'], 'no_window_observations')
                first_attempt = reader.runtime.hot_snapshot()['last_attempt_at']
                now += timedelta(seconds=10)
                reader.runtime.tick()
                self.assertEqual(reader.runtime.hot_snapshot()['last_attempt_at'], first_attempt)
                self.assertTrue(all(call.args[0] == 'poll' for call in begin.call_args_list))
            observed = now.replace(hour=5).isoformat()
            news_hot_history.record_frames(reader.root, sources, [
                {'source_id': sources[0]['id'], 'fetched_at': observed, 'reason': None,
                 'result': {'items': [{**self.item(), 'url':'https://example.org/early', 'title':'新款 AI 模型'}]}},
                {'source_id': sources[1]['id'], 'fetched_at': now.isoformat(), 'reason': None,
                 'result': {'items': [{**self.item(), 'url':'https://example.org/late', 'title':'OpenAI 发布新工具'}]}}])
            with patch.object(reader.runtime, '_begin'):
                reader.runtime.request_feed()
                self.assertEqual(news_hot.current(reader.root), prior)
                now += timedelta(seconds=20)
                reader.runtime.request_feed()
            edition = news_hot.current(reader.root)
            self.assertEqual([s['title'] for s in edition['stories']], ['新款 AI 模型'])
            self.assertEqual(datetime.fromisoformat(edition['generated_at']), now)
            self.assertEqual(reader.runtime.hot_snapshot()['successful_sources'], 1)
            self.assertEqual(reader.runtime.hot_snapshot()['state'], 'partial')
            reader.close()

    def test_0630_feed_in_flight_defers_publication_and_keeps_cutoff(self):
        from control_everything.workspace.news_hot import current
        now = datetime.fromisoformat('2026-11-29T06:30:00+08:00')
        entered, resume = threading.Event(), threading.Event()

        class Batch:
            def __init__(self, root, sources, *args):
                self.sources = sources

            def run(self):
                first_stamp = now.isoformat()
                entered.set()
                if not resume.wait(3):
                    raise RuntimeError('test worker timed out')
                frames = []
                for index, source in enumerate(self.sources):
                    observed = first_stamp if index == 0 else now.isoformat()
                    row = {'id': source['id'], 'source_id': source['id'], 'source_name': source['name'],
                           'title': 'Qwen 芯片编号 ' + str(index), 'url': 'https://example.org/' + str(index),
                           'fetched_at': observed}
                    frames.append({'source_id': source['id'], 'reason': None, 'fetched_at': observed,
                                   'result': {'items': [row]}})
                return frames, None, True

        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, clock=lambda: now, runner=Batch)
            with patch.object(reader.runtime, '_loop'):
                reader.runtime.start()
            reader.runtime.request_feed()
            self.assertTrue(entered.wait(3))
            now += timedelta(minutes=1)
            reader.runtime.tick()
            self.assertIsNone(current(reader.root))
            with self.assertRaises(NewsBusy):
                reader.runtime.request_feed()
            resume.set()
            reader.runtime.worker.join(3)
            reader.runtime.tick()
            self.assertEqual([s['title'] for s in current(reader.root)['stories']], ['Qwen 芯片编号 0'])
            now += timedelta(days=1)
            with patch.object(reader.runtime, '_begin'):
                reader.runtime.tick()
            self.assertEqual({s['title'] for s in current(reader.root)['stories']},
                             {'Qwen 芯片编号 ' + str(i) for i in range(1, len(reader.runtime.settings['sources']))})
            reader.close()

    def test_restart_after_edition_commit_reconciles_published_state(self):
        from control_everything.workspace.news_hot import publish
        now = datetime.fromisoformat('2026-11-30T06:45:00+08:00')
        with tempfile.TemporaryDirectory() as folder:
            first = self.make_reader(folder, clock=lambda: now)
            first.runtime.hot.update(state='running', date='2026-11-30', last_attempt_at=now.isoformat())
            publish(first.root, [], now)
            first.close()
            path = first.root / 'runtime.json'
            legacy = json.loads(path.read_text(encoding='utf-8'))
            for key in ('attempts', 'retry_at', 'collection_reason'):
                del legacy['hot'][key]
            path.write_text(json.dumps(legacy), encoding='utf-8')
            reader = self.make_reader(folder, clock=lambda: now)
            with patch.object(reader.runtime, '_loop'):
                reader.runtime.start()
            with patch.object(reader.runtime, '_publish_hot') as publish_again, patch.object(reader.runtime, '_begin'):
                reader.runtime.tick()
                publish_again.assert_not_called()
            self.assertEqual(reader.runtime.hot_snapshot()['state'], 'published')
            self.assertFalse(reader.runtime.status['pending_due'])
            reader.close()

    def sqlite_busy(self, root):
        path = root / 'lock-fixture.sqlite3'
        with closing(sqlite3.connect(path)) as owner, closing(sqlite3.connect(path, timeout=0)) as blocked:
            owner.execute('BEGIN IMMEDIATE')
            with self.assertRaises(sqlite3.OperationalError) as failure:
                blocked.execute('BEGIN IMMEDIATE')
        self.assertEqual(failure.exception.sqlite_errorcode, sqlite3.SQLITE_BUSY)
        return failure.exception

    def test_hot_retry_wait_uses_original_cutoff_after_restart(self):
        from control_everything.workspace import news_hot, news_hot_history

        cutoff = now = datetime.fromisoformat('2026-11-30T06:31:00+08:00')
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, clock=lambda: now)
            coverage = {source['id'] for source in reader.runtime.settings['sources']}
            with patch.object(reader.runtime, '_loop'):
                reader.runtime.start()
            with patch.object(reader.runtime, '_begin'), patch.object(news_hot_history, 'window', side_effect=self.sqlite_busy(reader.root)):
                reader.runtime.tick()
            state = reader.runtime.hot_snapshot()
            self.assertEqual((state['state'], state['attempts'], state['reason']), ('retry_wait', 1, 'publish_busy'))
            self.assertEqual(datetime.fromisoformat(state['retry_at']), cutoff + timedelta(seconds=30))
            self.assertEqual(datetime.fromisoformat(state['next_run_at']), cutoff + timedelta(days=1))
            reader.close()

            now += timedelta(seconds=29)
            reader = self.make_reader(folder, clock=lambda: now)
            with patch.object(reader.runtime, '_loop'):
                reader.runtime.start()
            with patch.object(reader.runtime, '_begin'), patch.object(news_hot_history, 'window', return_value=([], coverage)) as window:
                reader.runtime.tick()
                reader.runtime.request_feed()
                window.assert_not_called()
                now += timedelta(seconds=1)
                reader.runtime.tick()
                reader.runtime.tick()
                reader.runtime.request_feed()
                window.assert_called_once()
                self.assertEqual(window.call_args.args[2], cutoff)
            state = reader.runtime.hot_snapshot()
            self.assertEqual((state['state'], state['attempts'], state['retry_at']), ('published', 2, None))
            self.assertEqual(datetime.fromisoformat(news_hot.current(reader.root)['generated_at']), now)
            reader.close()

    def test_hot_publish_retry_budget_and_new_date(self):
        from control_everything.workspace import news_hot, news_hot_history

        now = datetime.fromisoformat('2026-11-30T06:31:00+08:00')
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, clock=lambda: now)
            coverage = {source['id'] for source in reader.runtime.settings['sources']}
            error = sqlite3.OperationalError('database table is locked')
            error.sqlite_errorcode = sqlite3.SQLITE_LOCKED | (1 << 8)
            with patch.object(reader.runtime, '_loop'):
                reader.runtime.start()
            with (patch.object(reader.runtime, '_begin'),
                  patch.object(news_hot_history, 'window', return_value=([], coverage)),
                  patch.object(news_hot, 'publish', side_effect=error) as publish):
                reader.runtime.tick()
                now += timedelta(seconds=30)
                reader.runtime.request_feed()
                self.assertEqual(datetime.fromisoformat(reader.runtime.hot_snapshot()['retry_at']), now + timedelta(seconds=60))
                now += timedelta(seconds=59)
                reader.runtime.tick()
                self.assertEqual(publish.call_count, 2)
                now += timedelta(seconds=1)
                reader.runtime.tick()
                now = datetime.fromisoformat('2026-12-01T00:00:00+08:00')
                reader.runtime.tick()
                reader.runtime.request_feed()
                self.assertEqual(publish.call_count, 3)
                state = reader.runtime.hot_snapshot()
                self.assertEqual((state['state'], state['attempts'], state['reason'], state['retry_at']),
                                 ('failed', 3, 'publish_failed', None))
                now = datetime.fromisoformat('2026-12-01T06:31:00+08:00')
                reader.runtime.tick()
                self.assertEqual(publish.call_count, 4)
                state = reader.runtime.hot_snapshot()
                self.assertEqual((state['date'], state['attempts']), ('2026-12-01', 1))
            reader.close()

    def test_hot_permanent_failure_cannot_be_retried_by_manual_refresh(self):
        from control_everything.workspace import news_hot, news_hot_history

        now = datetime.fromisoformat('2026-11-30T06:31:00+08:00')
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, clock=lambda: now)
            previous = news_hot.publish(reader.root, [], now - timedelta(days=1))
            with patch.object(reader.runtime, '_loop'):
                reader.runtime.start()
            with patch.object(reader.runtime, '_begin'), patch.object(news_hot_history, 'window', side_effect=OSError('disk')) as window:
                reader.runtime.tick()
                now += timedelta(minutes=5)
                reader.runtime.tick()
                reader.runtime.request_feed()
                window.assert_called_once()
            state = reader.runtime.hot_snapshot()
            self.assertEqual((state['state'], state['attempts'], state['reason'], state['retry_at']),
                             ('failed', 1, 'publish_failed', None))
            self.assertEqual(news_hot.current(reader.root), previous)
            reader.close()

    def test_hot_pending_retry_keeps_its_original_date_after_midnight(self):
        from control_everything.workspace import news_hot_history

        now = datetime.fromisoformat('2026-11-30T23:59:20+08:00')
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, clock=lambda: now)
            with patch.object(reader.runtime, '_loop'):
                reader.runtime.start()
            error = self.sqlite_busy(reader.root)
            with patch.object(reader.runtime, '_begin'), patch.object(news_hot_history, 'window', side_effect=error) as window:
                reader.runtime.tick()
                self.assertEqual(reader.runtime.hot_snapshot()['state'], 'retry_wait')
                now += timedelta(minutes=1)
                reader.runtime.tick()
                reader.runtime.request_feed()
                self.assertEqual(window.call_count, 2)
                self.assertEqual(window.call_args_list[0].args[2], window.call_args_list[1].args[2])
                state = reader.runtime.hot_snapshot()
                self.assertEqual((state['state'], state['reason'], state['date']), ('retry_wait', 'publish_busy', '2026-11-30'))
            reader.close()

    def test_hot_coverage_checkpoint_failure_prevents_publication(self):
        from control_everything.workspace import news_hot, news_hot_history

        now = datetime.fromisoformat('2026-11-30T06:45:00+08:00')
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, clock=lambda: now)
            coverage = {source['id'] for source in reader.runtime.settings['sources']}
            persist = reader.runtime._persist

            def interrupted_write():
                if reader.runtime.hot['successful_sources']:
                    raise OSError('interrupted before committing edition')
                persist()

            with (patch.object(reader.runtime, '_persist', side_effect=interrupted_write),
                  patch.object(news_hot_history, 'window', return_value=([], coverage)),
                  patch.object(news_hot, 'publish') as publish):
                with self.assertRaises(OSError):
                    reader.runtime._publish_hot(now)
                publish.assert_not_called()
            self.assertTrue(reader.runtime.blocked)
            self.assertEqual(reader.runtime.hot_snapshot()['reason'], 'runtime_write_failed')
            self.assertIsNone(news_hot.current(reader.root))
            with self.assertRaises(NewsUnavailable):
                reader.close()

    def test_restart_recovers_partial_edition_after_final_runtime_write_fails(self):
        from control_everything.workspace import news_hot, news_hot_history

        now = datetime.fromisoformat('2026-11-30T06:45:00+08:00')
        with tempfile.TemporaryDirectory() as folder:
            first = self.make_reader(folder, clock=lambda: now)
            source = first.runtime.settings['sources'][0]
            observed = (now - timedelta(hours=1)).isoformat()
            item = {'title': 'OpenAI releases GPT-5', 'url': 'https://example.org/release', 'published_at': observed}
            frames = [{'source_id': source['id'], 'reason': None, 'fetched_at': observed, 'result': {'items': [item]}}]
            news_hot_history.record_frames(first.root, [source], frames)
            persist = first.runtime._persist

            def interrupted_write():
                if first.runtime.hot['state'] == 'partial':
                    raise OSError('interrupted after committing edition')
                persist()

            with patch.object(first.runtime, '_persist', side_effect=interrupted_write):
                with self.assertRaises(OSError):
                    first.runtime._publish_hot(now)
            self.assertTrue(first.runtime.blocked)
            saved = first._read('runtime.json', {})['hot']
            self.assertEqual((saved['state'], saved['successful_sources'], saved['attempts']), ('running', 1, 1))
            edition = news_hot.current(first.root)
            self.assertEqual(len(edition['stories']), 1)
            first.runtime.closed = True

            reader = self.make_reader(folder, clock=lambda: now)
            with patch.object(reader.runtime, '_loop'):
                reader.runtime.start()
            with patch.object(reader.runtime, '_begin'), patch.object(reader.runtime, '_publish_hot') as publish:
                reader.runtime.tick()
                publish.assert_not_called()
            state = reader.runtime.hot_snapshot()
            self.assertEqual((state['state'], state['reason'], state['successful_sources'], state['attempts']),
                             ('partial', 'partial_sources', 1, 1))
            self.assertEqual(state['last_success_at'], edition['generated_at'])
            with closing(sqlite3.connect(reader.root / news_hot.DB)) as database:
                self.assertEqual(database.execute('SELECT count(*) FROM editions').fetchone()[0], 1)
            reader.close()

    def test_interrupted_hot_attempt_without_edition_uses_remaining_budget(self):
        from control_everything.workspace import news_hot_history

        now = datetime.fromisoformat('2026-11-30T06:31:00+08:00')
        with tempfile.TemporaryDirectory() as folder:
            first = self.make_reader(folder, clock=lambda: now)
            first.runtime.hot.update(state='running', date='2026-11-30', attempts=2, last_attempt_at=now.isoformat())
            first.close()
            reader = self.make_reader(folder, clock=lambda: now)
            with patch.object(reader.runtime, '_loop'):
                reader.runtime.start()
            state = reader.runtime.hot_snapshot()
            self.assertEqual((state['state'], state['attempts'], state['reason']), ('retry_wait', 2, 'service_interrupted'))
            self.assertEqual(datetime.fromisoformat(state['retry_at']), now + timedelta(seconds=60))
            coverage = {source['id'] for source in reader.runtime.settings['sources']}
            with patch.object(reader.runtime, '_begin'), patch.object(news_hot_history, 'window', return_value=([], coverage)):
                now += timedelta(seconds=60)
                reader.runtime.tick()
            state = reader.runtime.hot_snapshot()
            self.assertEqual((state['state'], state['attempts']), ('published', 3))
            reader.close()

    def test_delayed_cover_does_not_block_next_publication_or_update_older_edition(self):
        from control_everything.workspace import news_article, news_hot, news_hot_history

        now = datetime.fromisoformat('2026-12-01T06:30:59+08:00')
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, clock=lambda: now)
            runtime = reader.runtime
            source_url = 'https://aiera.com.cn/old'
            old = news_hot.publish(reader.root, [dict(url=source_url, title='OpenAI 发布向量数据库')], now - timedelta(days=1))
            entered, release = threading.Event(), threading.Event()

            def fetch(url, host, *, deadline):
                self.assertEqual(url, source_url)
                entered.set()
                release.wait(5)
                return b'<html><head><meta property="og:image" content="/old.jpg"></head></html>', url

            with patch.object(runtime, '_loop'):
                runtime.start()
            with patch.object(runtime, '_begin'), patch.object(news_article, '_fetch_html', side_effect=fetch) as fetcher:
                with runtime.lock:
                    runtime.tick()
                    delayed = runtime.cover_worker
                try:
                    self.assertTrue(entered.wait(2))
                    self.assertEqual(news_hot.current(reader.root), old)
                    source = next(s for s in runtime.settings['sources'] if s['id'] == 'aiera')
                    new_url = 'https://aiera.com.cn/new'
                    cover = {'url': 'https://aiera.com.cn/new.jpg', 'source_url': new_url}
                    news_hot_history.record_frames(reader.root, [source], [{
                        'source_id': 'aiera', 'fetched_at': now.isoformat(), 'reason': None,
                        'result': {'items': [dict(url=new_url, title='Claude 推出全新音频模型',
                                                  images=[{'url': cover['url']}])]},
                    }])
                    now += timedelta(seconds=1)
                    runtime.tick()
                    latest = news_hot.current(reader.root)
                    self.assertEqual(latest['date'], '2026-12-01')
                    self.assertNotIn('cover', latest['stories'][0])
                    self.assertEqual(runtime.hot_snapshot()['state'], 'partial')
                    self.assertTrue(delayed.is_alive())
                finally:
                    release.set()
                    delayed.join(3)
                self.assertFalse(delayed.is_alive())
                with runtime.lock:
                    runtime.tick()
                    current = runtime.cover_worker
                current.join(3)
                row = news_hot.current(reader.root)['stories'][0]
                self.assertEqual(row, {**latest['stories'][0], 'cover': cover})
                self.assertEqual(news_hot.story(reader.root, old['stories'][0]['id']), old['stories'][0])
                fetcher.assert_called_once()

    def test_cover_request_in_flight_cannot_hold_or_write_after_close(self):
        from control_everything.workspace import news_article, news_hot, news_hot_covers

        now = datetime.fromisoformat('2026-12-01T06:30:59+08:00')
        with tempfile.TemporaryDirectory() as folder:
            owner = Owner()
            reader = self.make_reader(folder, owner=owner, clock=lambda: now)
            runtime = reader.runtime
            edition = news_hot.publish(reader.root, [dict(url='https://aiera.com.cn/old', title='OpenAI 发布向量数据库')],
                                       now - timedelta(days=1))
            entered, release = threading.Event(), threading.Event()

            def fetch(url, host, *, deadline):
                entered.set()
                release.wait(5)
                return b'<html><head><meta property="og:image" content="/old.jpg"></head></html>', url

            with patch.object(runtime, '_loop'):
                runtime.start()
            runtime.slot = {'id': 'collection_in_progress'}
            with patch.object(news_article, '_fetch_html', side_effect=fetch), \
                    patch.object(news_hot_covers, '_read_cached', wraps=news_hot_covers._read_cached) as cache:
                with runtime.lock:
                    runtime.tick()
                    worker = runtime.cover_worker
                try:
                    self.assertTrue(entered.wait(2))
                    reader.close()
                    self.assertTrue(owner.released)
                    self.assertTrue(worker.is_alive())
                finally:
                    release.set()
                    worker.join(3)
                self.assertFalse(worker.is_alive())
                cache.assert_called_once()
                self.assertEqual(news_hot.current(reader.root), edition)

    def test_malformed_old_article_cache_does_not_abort_edition_cover_work(self):
        from control_everything.workspace import news_article, news_hot
        from control_everything.workspace.news_parse import article_id

        now = datetime.fromisoformat('2026-12-01T06:30:59+08:00')
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, clock=lambda: now)
            runtime = reader.runtime
            old_url = 'https://aiera.com.cn/broken-cache'
            other_url = 'https://aiera.com.cn/second'
            other_image = 'https://aiera.com.cn/other.jpg'
            edition = news_hot.publish(reader.root, [
                dict(url=old_url, title='OpenAI 发布向量数据库'),
                dict(url=other_url, title='Claude 推出全新音频模型', images=[{'url': other_image}]),
            ], now - timedelta(days=1))
            cache = reader.root / 'article-cache'
            cache.mkdir()
            identity = article_id('aiera', old_url)
            (cache / (identity + '.json')).write_text(json.dumps({
                'id': identity, 'source_url': old_url, 'images': 1, 'resolved_url': 1,
                'html_sha256': 'invalid',
            }), encoding='utf-8')

            with patch.object(runtime, '_loop'):
                runtime.start()
            runtime.slot = {'id': 'collection_in_progress'}
            html = b'<html><head><meta property="og:image" content="/fallback.jpg"></head></html>'
            with patch.object(news_article, '_fetch_html', return_value=(html, old_url)) as fetch:
                with runtime.lock:
                    runtime.tick()
                    worker = runtime.cover_worker
                worker.join(3)
                self.assertFalse(worker.is_alive())
                self.assertEqual(fetch.call_count, 1)
                self.assertEqual(fetch.call_args.args[0], old_url)

            completed = news_hot.current(reader.root)
            self.assertEqual(completed['generated_at'], edition['generated_at'])
            covers = {story['cover']['source_url']: story['cover']['url'] for story in completed['stories']}
            self.assertEqual(covers, {old_url: 'https://aiera.com.cn/fallback.jpg', other_url: other_image})

    def test_cover_busy_transaction_retries_same_result_once(self):
        from control_everything.workspace import news_hot, news_hot_covers

        now = datetime.fromisoformat('2026-12-01T06:30:59+08:00')
        for release_before_retry in (True, False):
            with self.subTest(releases_lock=release_before_retry), tempfile.TemporaryDirectory() as folder:
                reader = self.make_reader(folder, clock=lambda: now)
                runtime = reader.runtime
                source_url = 'https://aiera.com.cn/release'
                image_url = 'https://aiera.com.cn/feature.jpg'
                edition = news_hot.publish(reader.root, [dict(url=source_url, title='OpenAI 发布向量数据库',
                                                               images=[{'url': image_url}])], now - timedelta(days=1))
                cover = {'url': image_url, 'source_url': source_url}
                with patch.object(runtime, '_loop'):
                    runtime.start()
                runtime.slot = {'id': 'collection_in_progress'}
                with closing(sqlite3.connect(reader.root / news_hot.DB)) as database, \
                        patch.object(news_hot_covers, 'collect', wraps=news_hot_covers.collect) as collect, \
                        patch.object(news_hot, 'store_covers', wraps=news_hot.store_covers) as write:
                    database.execute('BEGIN IMMEDIATE')
                    with runtime.lock:
                        runtime.tick()
                        first = runtime.cover_worker
                    first.join(3)
                    self.assertFalse(first.is_alive())
                    self.assertIsNotNone(runtime.cover_retry)
                    self.assertEqual(news_hot.current(reader.root), edition)
                    if release_before_retry:
                        database.rollback()
                    with runtime.lock:
                        runtime.tick()
                        retry = runtime.cover_worker
                    retry.join(3)
                    self.assertFalse(retry.is_alive())
                    database.rollback()
                    runtime.tick()
                    collect.assert_called_once()
                    self.assertEqual(write.call_count, 2)
                    self.assertIsNone(runtime.cover_retry)
                    row = news_hot.current(reader.root)['stories'][0]
                    self.assertEqual(row.get('cover'), cover if release_before_retry else None)
                reader.close()

    def test_failed_hot_history_write_does_not_discard_reader_feeds(self):
        from control_everything.workspace import news_hot_history

        now = datetime.fromisoformat('2026-11-30T06:30:00+08:00')

        class Batch:
            def __init__(self, root, sources, *args):
                self.sources = sources

            def run(self):
                frames = []
                for i, source in enumerate(self.sources):
                    item = {'title': 'ChatGPT AI news', 'url': 'https://example.org/' + str(i),
                            'id': str(i) * 24, 'source_id': source['id'], 'source_name': source['name'],
                            'fetched_at': now.isoformat()}
                    frames.append({'source_id': source['id'], 'reason': None, 'fetched_at': now.isoformat(),
                                   'result': {'items': [item]}})
                return frames, None, True

            def cleanup(self):
                return True

        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, clock=lambda: now, runner=Batch)
            history_path = reader.root / news_hot_history.DB
            history_path.write_bytes(b'Not a SQLite database')
            reader.runtime.request_feed()
            reader.runtime.worker.join(3)
            self.assertEqual(reader.runtime.snapshot()['result'], 'success')
            self.assertEqual(reader.runtime.hot_snapshot()['collection_reason'], 'hot_history_write_failed')
            live_attempt = news_hot_live.latest(reader.root)['last_attempt']
            self.assertEqual(live_attempt['reason'], 'snapshot_write_failed')
            self.assertGreater(live_attempt['successful_sources'], 0)
            self.assertIsNone(live_attempt['snapshot_id'])
            self.assertEqual(reader._read('runtime.json', {})['hot']['collection_reason'], 'hot_history_write_failed')
            self.assertEqual(reader._read('feeds.json', {})['ai']['items'][0]['url'], 'https://example.org/0')
            self.assertFalse(reader.runtime.blocked)

            history_path.unlink()
            reader.runtime.request_feed()
            reader.runtime.worker.join(3)
            self.assertIsNone(reader.runtime.hot_snapshot()['collection_reason'])
            self.assertIsNone(reader._read('runtime.json', {})['hot']['collection_reason'])
            self.assertTrue(news_hot_history.window(reader.root, reader.runtime.settings['sources'], now + timedelta(minutes=1))[0])
            reader.close()

    def test_partial_window_without_ranked_events_preserves_prior_complete_window_can_publish_empty(self):
        from control_everything.workspace import news_hot, news_hot_history
        now = datetime.fromisoformat('2026-11-29T06:31:00+08:00')
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, clock=lambda: now)
            sources = reader.runtime.settings['sources']
            prior = news_hot.publish(reader.root, [], now - timedelta(days=1))
            frames = [{'source_id': s['id'], 'reason': None, 'result': {'items': []},
                       'fetched_at': (now - timedelta(minutes=1)).isoformat()} for s in sources]
            news_hot_history.record_frames(reader.root, sources, frames[:1])
            reader.runtime._publish_hot(now)
            self.assertEqual(reader.runtime.hot_snapshot()['reason'], 'partial_no_eligible_articles')
            self.assertEqual(news_hot.current(reader.root), prior)
            news_hot_history.record_frames(reader.root, sources, frames[1:])
            reader.runtime._publish_hot(now)
            self.assertEqual(reader.runtime.hot_snapshot()['state'], 'published')
            self.assertEqual(news_hot.current(reader.root)['date'], '2026-11-29')
            self.assertEqual(news_hot.current(reader.root)['stories'], [])
            reader.close()

    def item(self):
        url = 'https://openai.com/index/sample'
        return {'id': hashlib.sha256(('openai:' + url).encode()).hexdigest()[:24], 'source_id': 'openai',
                'source_name': 'OpenAI', 'title': 'Sample', 'url': url, 'summary': 'Summary',
                'fetched_at': '2026-10-25T00:00:00+00:00', 'content_origin': 'publisher_feed',
                'body_blocks': [{'type': 'p', 'text': 'Summary'}], 'content_kind': 'summary'}

    def test_delayed_article_cannot_write_after_close_or_overwrite_new_owner(self):
        with tempfile.TemporaryDirectory() as folder:
            owner = Owner()
            reader = self.make_reader(folder, owner=owner)
            item = self.item()
            reader.known[item['id']] = item
            entered, resume = threading.Event(), threading.Event()
            outcome = []
            def delayed(item, root, *, commit_cache):
                entered.set()
                self.assertTrue(resume.wait(3))
                outcome.append(commit_cache(item['id'], b'{"old":true}', b'old'))
                return {'reason': 'reader_closed'}
            with patch('control_everything.workspace.news_reader.load_article', side_effect=delayed):
                thread = threading.Thread(target=reader.article, args=(item['id'],))
                thread.start()
                self.assertTrue(entered.wait(3))
                reader.close()
                self.assertTrue(owner.released)
                cache = Path(folder) / 'article-cache'
                cache.mkdir()
                new = cache / (item['id'] + '.json')
                new.write_bytes(b'new-owner')
                resume.set()
                thread.join(3)
            self.assertFalse(thread.is_alive())
            self.assertEqual(outcome, [False])
            self.assertEqual(new.read_bytes(), b'new-owner')
            self.assertFalse(new.with_suffix('.html').exists())
            self.assertTrue(reader.article_lock.acquire(False))
            reader.article_lock.release()
            reader.close()

    def test_close_waits_for_commit_gate_before_owner_release(self):
        with tempfile.TemporaryDirectory() as folder:
            owner = Owner()
            reader = self.make_reader(folder, owner=owner)
            entered, resume = threading.Event(), threading.Event()
            actual = __import__('control_everything.workspace.news_reader', fromlist=['atomic_bytes']).atomic_bytes
            def held(path, data):
                if str(path).endswith('.html'):
                    entered.set()
                    self.assertTrue(resume.wait(3))
                actual(path, data)
            with patch('control_everything.workspace.news_reader.atomic_bytes', side_effect=held):
                commit = threading.Thread(target=reader._commit_article, args=(reader.runtime.owner_generation, 'a'*24, b'{}', b'html'))
                commit.start()
                self.assertTrue(entered.wait(3))
                closed = threading.Thread(target=reader.close)
                closed.start()
                self.assertFalse(owner.released)
                resume.set()
                commit.join(3)
                closed.join(3)
            self.assertFalse(commit.is_alive() or closed.is_alive())
            self.assertTrue(owner.released)

    def test_write_failure_keeps_owner_and_releases_article_lock(self):
        with tempfile.TemporaryDirectory() as folder:
            owner = Owner()
            reader = self.make_reader(folder, owner=owner)
            with patch('control_everything.workspace.news_reader.atomic_bytes', side_effect=OSError('disk')):
                with self.assertRaises(OSError): reader._commit_article(reader.runtime.owner_generation, 'a'*24, b'{}', None)
            with self.assertRaises(NewsUnavailable): reader.close()
            self.assertFalse(owner.released)

    def test_fixed_summary_still_loads_fulltext_custom_summary_never_fetches(self):
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder)
            item = self.item()
            reader.known[item['id']] = item
            with patch('control_everything.workspace.news_reader.load_article', return_value={'content_kind': 'full_text'}) as load:
                self.assertEqual(reader.article(item['id'])['content_kind'], 'full_text')
                load.assert_called_once()
            item = {**item, 'source_id': 'feed_' + 'a'*32, 'url': 'https://example.org/article'}
            item['id'] = hashlib.sha256((item['source_id'] + ':' + item['url']).encode()).hexdigest()[:24]
            reader.known[item['id']] = item
            with patch('control_everything.workspace.news_article._fetch_html') as fetch:
                self.assertEqual(reader.article(item['id'])['reason'], 'unsupported_source')
                fetch.assert_not_called()
            reader.close()

    def test_close_terminal_write_failure_keeps_owner(self):
        with tempfile.TemporaryDirectory() as folder:
            owner = Owner()
            reader = self.make_reader(folder, owner=owner)
            with patch('control_everything.workspace.news_settings.atomic_bytes', side_effect=OSError('disk')):
                with self.assertRaises(OSError): reader.close()
            self.assertFalse(owner.released)

    def test_restart_missed_and_interrupted_merge_once_without_reanchoring(self):
        with tempfile.TemporaryDirectory() as folder:
            now = datetime.fromisoformat('2026-10-25T00:00:00+00:00')
            first = self.make_reader(folder, clock=lambda: now)
            value = body(first.runtime.settings)
            value['schedule'].update(enabled=True, interval_minutes=15)
            first.runtime.save_settings(value)
            first.runtime.status.update(state='running', result=None)
            first.runtime._persist()
            # Simulated crash: preserve persisted running, no real process.
            first.runtime.closed = True
            second = self.make_reader(folder, clock=lambda: now + timedelta(hours=4))
            with patch('control_everything.workspace.news_runtime.threading.Thread'):
                second.runtime.start()
            self.assertEqual(second.runtime.status['result'], 'interrupted')
            self.assertTrue(second.runtime.status['pending_due'])
            with patch.object(second.runtime, '_begin') as begin:
                second.runtime.tick()
                begin.assert_called_once_with('scheduled', 'feed', None)
            self.assertEqual(second.runtime.status['next_run_at'], '2026-10-25T04:15:00+00:00')
            second.runtime.thread = None
            second.close()

    def test_fake_feed_runner_uses_single_slot_and_no_browser_for_manual(self):
        class Runner:
            def __init__(self, *args): pass
            def run(self): return [], 'timeout', True
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder, runner=Runner)
            with patch.object(reader.jobs, 'begin') as browser:
                reader.runtime.request_feed()
                reader.runtime.worker.join(3)
                self.assertIsNone(reader.runtime.slot)
                self.assertEqual(reader.runtime.status['result'], 'failed')
                browser.assert_not_called()
            reader.close()

    def test_cleanup_failure_holds_slot_blocks_next_and_keeps_owner(self):
        class Runner:
            def __init__(self, *args): pass
            def run(self): return [], 'timeout', False
        with tempfile.TemporaryDirectory() as folder:
            owner = Owner()
            reader = self.make_reader(folder, owner=owner, runner=Runner)
            reader.runtime.request_feed()
            reader.runtime.worker.join(3)
            self.assertTrue(reader.runtime.blocked)
            self.assertIsNotNone(reader.runtime.slot)
            with self.assertRaises(NewsUnavailable): reader.runtime.request_feed()
            with self.assertRaises(NewsUnavailable): reader.close()
            self.assertFalse(owner.released)

    def test_feed_failure_disable_and_profiles_preserve_old_items(self):
        with tempfile.TemporaryDirectory() as folder:
            a = self.make_reader(Path(folder) / 'a')
            b = self.make_reader(Path(folder) / 'b')
            item = self.item()
            source = a.runtime.settings['sources'][1]
            item = {**item, 'source_id': source['id']}
            a.accept_feeds([source], [{'source_id': source['id'], 'reason': None, 'result': {'items': [item]},
                                     'fetched_at': item['fetched_at']}], None)
            before = a.sample()['sample']['streams']['ai']['items']
            self.assertEqual(before, [item])
            value = body(a.runtime.settings)
            value['sources'][1]['enabled'] = False
            a.runtime.save_settings(value)
            a.accept_feeds([], [], 'timeout')
            self.assertEqual(a.sample()['sample']['streams']['ai']['items'], before)
            self.assertEqual(b.sample()['sample']['streams']['ai']['items'], [])
            a.close()
            b.close()

    def test_browser_inner_thread_start_failure_is_terminal_and_close_safe(self):
        from control_everything.workspace.news_research import ResearchJobs
        import os
        with tempfile.TemporaryDirectory() as folder:
            jobs = ResearchJobs(folder, lambda _: None)
            failed_thread = __import__('unittest.mock', fromlist=['Mock']).Mock()
            failed_thread.start.side_effect = RuntimeError('cannot start thread')
            with patch.dict(os.environ, {'CONTROL_EVERYTHING_NEWS_NODE': __file__}), patch('control_everything.workspace.news_research.threading.Thread', return_value=failed_thread):
                with self.assertRaisesRegex(OSError, 'news_browser_start_failed'):
                    jobs.begin('AI', 'coding')
            self.assertIsNone(jobs.thread)
            self.assertEqual(jobs.latest()['state'], 'failed')
            self.assertEqual(jobs.latest()['reason'], 'worker_start_failed')
            self.assertIsNone(jobs.process)
            jobs.close()
            failed_thread.join.assert_not_called()

    def test_browser_outer_start_failure_holds_slot_until_cleanup_then_recovers(self):
        from unittest.mock import Mock
        with tempfile.TemporaryDirectory() as folder:
            reader = self.make_reader(folder)
            admitted, cleanup = Mock(), Mock()
            admitted.return_value = {'job_id': 'a'*32, 'state': 'running'}
            def confirm_cleanup():
                self.assertIsNotNone(reader.runtime.slot)
                self.assertTrue(reader.runtime.blocked)
                self.assertTrue(reader.jobs.stop.is_set())
                # Joining here must happen after the caller released reader.lock.
                acquired = []
                def other():
                    with reader.lock: acquired.append(True)
                check = threading.Thread(target=other)
                check.start()
                check.join(2)
                self.assertEqual(acquired, [True])
                return True
            failed = Mock()
            failed.start.side_effect = RuntimeError('cannot start outer thread')
            original_thread = threading.Thread
            def factory(*args, **kwargs):
                return failed if kwargs.get('name') == 'news-run' else original_thread(*args, **kwargs)
            with patch.object(reader.jobs, 'begin', admitted), patch.object(reader.jobs, 'cancel_current', side_effect=confirm_cleanup) as cancel, patch('control_everything.workspace.news_runtime.threading.Thread', side_effect=factory):
                with self.assertRaisesRegex(NewsUnavailable, 'worker_start_failed'):
                    reader.runtime.request_research('AI', 'coding')
                cancel.assert_called_once()
            admitted.assert_called_once()
            self.assertIsNone(reader.runtime.slot)
            self.assertIsNone(reader.runtime.worker)
            self.assertFalse(reader.runtime.blocked)
            self.assertEqual(reader.runtime.status['result'], 'failed')
            reader.close()

    def test_browser_outer_start_failure_unconfirmed_cleanup_retains_slot_and_owner(self):
        from unittest.mock import Mock
        with tempfile.TemporaryDirectory() as folder:
            owner = Owner()
            reader = self.make_reader(folder, owner=owner)
            failed = Mock()
            failed.start.side_effect = RuntimeError('cannot start outer thread')
            with patch.object(reader.jobs, 'begin', return_value={'job_id': 'a'*32, 'state': 'running'}), patch.object(reader.jobs, 'cancel_current', return_value=False) as cancel, patch('control_everything.workspace.news_runtime.threading.Thread', return_value=failed):
                with self.assertRaises(NewsUnavailable): reader.runtime.request_research('AI', 'coding')
                cancel.assert_called_once()
            self.assertTrue(reader.runtime.blocked)
            self.assertIsNotNone(reader.runtime.slot)
            with self.assertRaises(NewsUnavailable): reader.runtime.request_feed()
            with self.assertRaises(NewsUnavailable): reader.close()
            self.assertFalse(owner.released)

    def test_research_close_failure_uses_owner_retention_gate(self):
        from control_everything.workspace.news_runtime import _RETAINED_OWNERS
        for failure in ('cancel_false', 'close_exception'):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as folder:
                owner = Owner()
                reader = self.make_reader(folder, owner=owner)
                target = patch.object(reader.jobs, 'cancel_current', return_value=False) if failure == 'cancel_false' else patch.object(reader.jobs, 'close', side_effect=OSError('cleanup_unverified'))
                with target:
                    with self.assertRaisesRegex(NewsUnavailable, 'cleanup_unverified'):
                        reader.close()
                self.assertIn(owner, _RETAINED_OWNERS)
                self.assertFalse(owner.released)
                self.assertTrue(reader.runtime.blocked)
                with self.assertRaises(NewsUnavailable): reader.runtime.request_feed()
                reader.close()
