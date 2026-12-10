from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from control_everything.workspace import news_hot, news_hot_history, news_settings
from control_everything.workspace.news_reader import NewsReader
from control_everything.workspace.news_runtime import NewsRuntime, RevisionConflict
from control_everything.workspace.news_hot import read_hot_schedule
from control_everything.workspace.news_schedule import HOT_ZONE


def local(day, hour, minute, second=0):
    return datetime(2026, 12, day, hour, minute, second, tzinfo=HOT_ZONE)


class DailyScheduleTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.now = local(10, 5, 0)

    def open_reader(self):
        reader = NewsReader(self.root, None, runtime_factory=lambda r: NewsRuntime(r, clock=lambda: self.now))
        self.addCleanup(reader.close)
        with patch.object(reader.runtime, '_loop'):
            reader.runtime.start()
        return reader

    def tick(self, runtime):
        with patch.object(runtime, '_begin'), patch.object(runtime, '_start_cover_worker'):
            runtime.tick()

    def test_edit_and_restart_keep_cancelled_boundary_out_of_the_next_edition(self):
        self.assertEqual(read_hot_schedule(self.root, self.now)['time'], '06:31')
        self.assertEqual(list(self.root.iterdir()), [])
        reader = self.open_reader()
        runtime = reader.runtime
        settings_before = runtime.envelope()['settings']
        first = runtime.save_hot_schedule({'revision': 0, 'time': '04:00'})
        self.assertEqual(datetime.fromisoformat(first['next_run_at']), local(11, 4, 0))
        self.assertEqual(runtime.save_hot_schedule({'revision': 1, 'time': '04:00'}), first)
        with self.assertRaises(RevisionConflict):
            runtime.save_hot_schedule({'revision': 0, 'time': '10:00'})
        for invalid in ('4:00', '24:00', None):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                runtime.save_hot_schedule({'revision': 1, 'time': invalid})
        with patch.object(news_settings, 'atomic_bytes', side_effect=OSError('disk')), self.assertRaises(OSError):
            runtime.save_hot_schedule({'revision': 1, 'time': '08:10'})
        self.assertEqual(runtime.hot_schedule_snapshot(), first)
        self.assertEqual(runtime.envelope()['settings'], settings_before)
        self.now = local(10, 10, 0)
        runtime.save_hot_schedule({'revision': 1, 'time': '04:15'})
        self.tick(runtime)
        self.assertIsNone(news_hot.current(self.root))
        reader.close()
        reader = self.open_reader()
        runtime = reader.runtime
        self.assertEqual(runtime.hot_schedule_snapshot(), read_hot_schedule(self.root, self.now))
        source = runtime.settings['sources'][0]
        times = [local(9, 6, 30), local(9, 6, 31), local(10, 3, 0), local(11, 4, 15)]
        news_hot_history.record_frames(self.root, [source], [
            {'source_id': source['id'], 'fetched_at': stamp.isoformat(), 'reason': None,
             'result': {'items': [{'url': f'https://example.org/model-{n}', 'title': f'OpenAI announces model {n}'}]}}
            for n, stamp in enumerate(times)])
        self.now = times[-1]
        self.tick(runtime)
        edition = news_hot.current(self.root)
        self.assertEqual(datetime.fromisoformat(edition['window_start']), times[1])
        self.assertEqual(datetime.fromisoformat(edition['as_of']), times[3])
        urls = {r['url'] for story in edition['stories'] for r in story['reports']}
        self.assertEqual(urls, {'https://example.org/model-1', 'https://example.org/model-2'})
        runtime.save_hot_schedule({'revision': 2, 'time': '08:00'})
        self.assertEqual(datetime.fromisoformat(runtime.hot_schedule_snapshot()['next_run_at']), local(12, 8, 0))
        self.assertEqual(news_hot.edition(self.root, '2026-12-11'), edition)

    def test_adjacent_midnight_editions_survive_a_retry_restart_and_time_edit(self):
        reader = self.open_reader()
        runtime = reader.runtime
        result = runtime.save_hot_schedule({'revision': 0, 'time': '23:59'})
        self.assertEqual(datetime.fromisoformat(result['next_run_at']), local(10, 23, 59))
        self.now = local(10, 23, 59, 40)
        error = sqlite3.OperationalError('busy')
        error.sqlite_errorcode = sqlite3.SQLITE_BUSY
        with patch.object(news_hot_history, 'window', side_effect=error):
            self.tick(runtime)
        self.assertEqual(datetime.fromisoformat(runtime.hot_snapshot()['retry_at']), local(11, 0, 0, 10))
        runtime.save_hot_schedule({'revision': 1, 'time': '00:00'})
        reader.close()
        self.now = local(11, 0, 0)
        reader = self.open_reader()
        runtime = reader.runtime
        sources = runtime.settings['sources']
        frames = [{'source_id': src['id'], 'fetched_at': stamp.isoformat(), 'reason': None, 'result': {'items': []}}
                  for src in sources for stamp in [local(10, 16, 30), local(10, 23, 59, 10)]]
        news_hot_history.record_frames(self.root, sources, frames)
        self.tick(runtime)
        self.assertIsNone(news_hot.current(self.root))
        self.now += timedelta(seconds=10)
        for _ in range(3):
            self.tick(runtime)
        old = news_hot.edition(self.root, '2026-12-10')
        new = news_hot.edition(self.root, '2026-12-11')
        self.assertEqual(datetime.fromisoformat(old['as_of']), local(10, 23, 59))
        self.assertEqual(datetime.fromisoformat(new['as_of']), local(11, 0, 0))
        self.assertEqual(old['as_of'], new['window_start'])
        with closing(sqlite3.connect(self.root / news_hot.DB)) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM editions').fetchone()[0], 2)

    def test_old_writer_keeps_its_two_column_contract_and_original_cutoff(self):
        news_hot.publish(self.root, [], local(9, 8, 0))
        with closing(sqlite3.connect(self.root / news_hot.DB)) as db, db:
            db.execute('INSERT INTO editions VALUES (?,?)', ('2026-12-10', local(10, 11, 0).isoformat()))
        old = news_hot.edition(self.root, '2026-12-10')
        self.assertEqual(datetime.fromisoformat(old['as_of']), local(10, 6, 31))
        self.assertEqual(datetime.fromisoformat(old['generated_at']), local(10, 11, 0))

    def test_first_editable_edition_recovers_after_its_date_passes_offline(self):
        reader = self.open_reader()
        reader.runtime.save_hot_schedule({'revision': 0, 'time': '04:00'})
        sources = reader.runtime.settings['sources']
        news_hot_history.record_frames(self.root, sources, [
            {'source_id': src['id'], 'fetched_at': local(10, 9, 0).isoformat(), 'reason': None,
             'result': {'items': []}} for src in sources])
        reader.close()
        self.now = local(12, 3, 45)
        runtime = self.open_reader().runtime
        self.tick(runtime)
        self.assertEqual(news_hot.current(self.root)['date'], '2026-12-11')
        self.assertEqual(datetime.fromisoformat(runtime.hot_schedule_snapshot()['next_run_at']), local(12, 4, 0))

    def test_rollback_writer_seals_today_and_anchors_tomorrows_publication(self):
        reader = self.open_reader()
        reader.runtime.save_hot_schedule({'revision': 0, 'time': '12:00'})
        reader.close()
        # The older application never writes window metadata or updates the custom plan.
        news_hot.publish(self.root, [], local(9, 6, 31))
        with closing(sqlite3.connect(self.root / news_hot.DB)) as db, db:
            db.execute('INSERT INTO editions VALUES (?,?)', ('2026-12-10', local(10, 6, 40).isoformat()))
        self.now = local(10, 9, 0)
        expected = local(11, 12, 0)
        self.assertEqual(datetime.fromisoformat(read_hot_schedule(self.root, self.now)['next_run_at']), expected)
        runtime = self.open_reader().runtime
        for snapshot in (runtime.hot_schedule_snapshot(), runtime.hot_snapshot(),
                         runtime.save_hot_schedule({'revision': 1, 'time': '12:00'})):
            self.assertEqual(datetime.fromisoformat(snapshot['next_run_at']), expected)
        self.now = local(10, 12, 0)
        with patch.object(runtime, '_publish_hot') as publish:
            self.tick(runtime)
            publish.assert_not_called()
        source = runtime.settings['sources'][0]
        news_hot_history.record_frames(self.root, [source], [{
            'source_id': source['id'], 'fetched_at': local(10, 8, 0).isoformat(), 'reason': None,
            'result': {'items': [{'url': 'https://example.org/boundary', 'title': 'OpenAI 发布模型'}]}}])
        self.now = expected
        self.tick(runtime)
        edition = news_hot.current(self.root)
        self.assertEqual(edition['date'], '2026-12-11')
        self.assertEqual(datetime.fromisoformat(edition['window_start']), local(10, 6, 31))
        self.assertEqual(edition['stories'][0]['title'], 'OpenAI 发布模型')
