"""One profile owner, collection slot and service-owned schedule lifecycle."""
import copy
from datetime import datetime, timezone
import hashlib
import json
import os
import sqlite3
import sys
import threading
import time
import uuid

from . import news_hot, news_hot_covers, news_hot_history, news_settings
from .news_schedule import HOT_RETRY_DELAYS, HOT_SCHEDULE, due_hot_date, hot_cutoff, next_due, poll_slot

# Failed cleanup must retain the OS owner handle even after server disposal/GC.
_RETAINED_OWNERS = []


class NewsUnavailable(OSError):
    pass


class NewsBusy(RuntimeError):
    pass


class RevisionConflict(ValueError):
    pass


class ProfileOwner:
    def __init__(self, root):
        self.root, self.handle = root, None

    def acquire(self):
        self.root.mkdir(parents=True, exist_ok=True)
        handle = (self.root / '.owner.lock').open('a+b')
        try:
            handle.seek(0)
            if sys.platform == 'win32':
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            elif os.name == 'posix':
                import fcntl
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            else:
                raise OSError('platform_unsupported')
        except OSError:
            handle.close()
            return False
        self.handle = handle
        return True

    def release(self):
        if self.handle:
            self.handle.close()
            self.handle = None


def _schedule_key(schedule):
    return hashlib.sha256(json.dumps(schedule, sort_keys=True).encode()).hexdigest()


def _sqlite_busy(error):
    code = getattr(error, 'sqlite_errorcode', None)
    return (isinstance(error, sqlite3.Error) and code is not None
            and (code & 0xff) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED))


class NewsRuntime:
    def __init__(self, reader, *, clock=None, owner=None, feed_runner=None):
        self.reader, self.lock = reader, reader.lock
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self.owner_lock = owner or ProfileOwner(reader.root)
        self.feed_runner = feed_runner
        self.closed = self.blocked = self.started = False
        self.owner_generation = 0
        self.owner = 'owner_elsewhere'
        self.wake, self.stop = threading.Event(), threading.Event()
        self.thread = self.worker = self.batch = None
        self.cover_worker = self.cover_retry = None
        self.cover_needed = False
        self.cover_read_lock = threading.Lock()
        self.slot = None
        self.last_poll_slot = None
        self.settings = news_settings.default_settings()
        self.settings_error = None
        self.hot = {'state': 'idle', 'date': None, 'last_attempt_at': None, 'last_success_at': None,
                    'source_count': 0, 'successful_sources': 0, 'reason': None,
                    'attempts': 0, 'retry_at': None, 'collection_reason': None}
        self.status = {'schema': 1, 'state': 'disabled', 'run_id': None, 'trigger': None, 'scheduled_for': None,
                       'settings_revision': 0, 'started_at': None, 'finished_at': None, 'last_attempt_at': None,
                       'last_success_at': None, 'next_run_at': None, 'pending_due': False, 'result': None, 'reason': None}
        try:
            self.settings = news_settings.load(reader.root)
        except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
            self.settings_error = 'settings_invalid'
        if self.owner_lock.acquire():
            self.owner = 'owned'
            self.owner_generation += 1
        if self.settings_error:
            self.blocked = True
            self.status.update(state='blocked', reason=self.settings_error)

    def require_owner_open(self):
        if self.closed or self.blocked or self.owner != 'owned':
            raise NewsUnavailable(self.settings_error or ('reader_closed' if self.closed else 'cleanup_unverified' if self.blocked else 'owner_elsewhere'))

    def can_commit_article(self, generation):
        return self.owner == 'owned' and not self.closed and not self.blocked and generation == self.owner_generation

    def snapshot(self):
        with self.lock:
            value = copy.deepcopy(self.status)
            value.pop('schema', None)
            value.pop('schedule_key', None)
            value['owner'] = 'closed' if self.closed and not self.blocked else 'blocked' if self.blocked else self.owner
            if self.owner != 'owned':
                value.update(state='blocked', reason='owner_elsewhere')
            return value

    def envelope(self):
        with self.lock:
            if self.owner != 'owned' and not self.settings_error:
                try:
                    self.settings = news_settings.load(self.reader.root)
                except (OSError, ValueError, TypeError, KeyError, AttributeError):
                    self.settings_error = 'settings_invalid'
            return {'reader_id': self.reader.reader_id, 'settings': copy.deepcopy(self.settings), 'runtime': self.snapshot()}

    def hot_snapshot(self):
        with self.lock:
            now = self.clock()
            value = dict(self.hot, next_run_at=next_due(HOT_SCHEDULE, now).isoformat())
            if self.closed or self.blocked or self.owner != 'owned':
                value.update(state='blocked', reason=self.settings_error or self.status['reason'] or 'reader_unavailable')
            elif self.started and due_hot_date(now, self.hot):
                value.update(state='pending', reason=None)
            elif self.hot['state'] == 'retry_wait' and self.hot['date'] < hot_cutoff(now).date().isoformat():
                reason = 'publish_failed' if self.hot['reason'] == 'publish_busy' else self.hot['reason']
                value.update(state='failed', reason=reason, retry_at=None)
            return value

    def _persist(self):
        self.require_owner_open()
        news_settings.atomic_bytes(self.reader.root / 'runtime.json', (json.dumps({**self.status, 'hot': self.hot, 'last_poll_slot': self.last_poll_slot}, ensure_ascii=False, indent=2) + '\n').encode())

    def _persist_hot(self):
        try:
            self._persist()
        except OSError:
            self.blocked = True
            self.status.update(state='blocked', reason='runtime_write_failed')
            raise

    def save_settings(self, body):
        with self.lock:
            self.require_owner_open()
            candidate = news_settings.validate_settings(body, self.settings)
            if body['expected_revision'] != self.settings['revision']:
                raise RevisionConflict('revision_conflict')
            news_settings.save(self.reader.root, candidate)
            changed = candidate['schedule'] != self.settings['schedule']
            self.settings = candidate
            if changed:
                due = next_due(candidate['schedule'], self.clock())
                self.status.update(schedule_key=_schedule_key(candidate['schedule']), pending_due=False,
                                   next_run_at=due.isoformat() if due else None)
            self.status['settings_revision'] = candidate['revision']
            if self.slot is None:
                self.status['state'] = 'idle' if candidate['schedule']['enabled'] else 'disabled'
            try:
                self._persist()
            except OSError:
                self.blocked = True
                self.status.update(state='blocked', reason='runtime_write_failed')
                raise
            self.wake.set()
            return self.envelope()

    def start(self):
        with self.lock:
            if self.started or self.closed or self.owner != 'owned' or self.blocked:
                return
            self.started = True
            schedule = self.settings['schedule']
            prior = self.reader._read('runtime.json', {})
            if not isinstance(prior, dict):
                prior = {}
            self.last_poll_slot = prior.get('last_poll_slot')
            prior_hot = prior.get('hot')
            if isinstance(prior_hot, dict):
                self.hot.update({k: prior_hot[k] for k in self.hot if k in prior_hot})
                if 'attempts' not in prior_hot and self.hot['state'] == 'failed':
                    self.hot['attempts'] = 1
                if self.hot['state'] == 'running':
                    self._reconcile_hot(self.clock())
            key = _schedule_key(schedule)
            if prior.get('schema') == 1 and prior.get('schedule_key') == key:
                self.status.update({k: prior[k] for k in self.status if k in prior})
                if self.status['state'] == 'running':
                    pending = self.status['pending_due'] or self.status['trigger'] in (None, 'scheduled')
                    self.status.update(result='interrupted', reason='service_interrupted', pending_due=schedule['enabled'] and pending)
            else:
                due = next_due(schedule, self.clock())
                self.status.update(next_run_at=due.isoformat() if due else None, pending_due=False)
            self.status.update(schedule_key=key, settings_revision=self.settings['revision'],
                               state='idle' if schedule['enabled'] else 'disabled')
            try:
                self._persist()
            except OSError:
                self.blocked = True
                self.status.update(state='blocked', reason='runtime_write_failed')
                return
            self.cover_needed = True
            self.thread = threading.Thread(target=self._loop, name='news-schedule', daemon=True)
            self.thread.start()

    def _loop(self):
        while not self.stop.is_set():
            self.wake.clear()
            try:
                self.tick()
            except (OSError, ValueError):
                with self.lock:
                    if not self.blocked:
                        self.blocked = True
                        self.status.update(state='blocked', reason='runtime_failed')
            self.wake.wait(30)

    def tick(self, now=None):
        with self.lock:
            if self.closed or self.blocked or self.owner != 'owned':
                return
            now = now or self.clock()
            self._advance_schedule(now)
            if self.slot is None:
                if self.started and self.hot['state'] == 'running' and self._reconcile_hot(now):
                    self._persist_hot()
                if self.started and due_hot_date(now, self.hot):
                    self._publish_hot(now)
                if self.status['pending_due']:
                    self._begin('scheduled', 'feed', None)
                elif self.started and self.last_poll_slot != poll_slot(now):
                    self._begin('poll', 'feed', None)
            if self.started:
                self._start_cover_worker()

    def _start_cover_worker(self):
        if self.cover_worker is not None or not (self.cover_needed or self.cover_retry):
            return
        retry = None if self.cover_needed else self.cover_retry
        self.cover_needed, self.cover_retry = False, None
        self.cover_worker = threading.Thread(target=self._run_hot_covers, args=(self.owner_generation, retry),
                                             name='news-hot-covers', daemon=True)
        try:
            self.cover_worker.start()
        except RuntimeError:
            self.cover_worker = None

    def _run_hot_covers(self, generation, retry):
        deadline, day, covers = retry or (time.monotonic() + news_hot_covers.BUDGET, None, None)

        def active():
            return not self.stop.is_set() and self.can_commit_article(generation)

        def read_profile(func, *args, **kwargs):
            with self.cover_read_lock:
                if active() and time.monotonic() < deadline:
                    return func(*args, **kwargs)

        again = None
        try:
            if day is None:
                edition = read_profile(news_hot.current, self.reader.root, timeout=0)
                if not edition or not active():
                    return
                day = edition['date']
                covers = news_hot_covers.collect(self.reader.root, edition, deadline,
                                                 active=active, read_profile=read_profile)
            if covers:
                with self.lock:
                    if active() and time.monotonic() < deadline:
                        news_hot.store_covers(self.reader.root, day, covers)
        except (OSError, sqlite3.Error, ValueError) as error:
            if retry is None and _sqlite_busy(error):
                again = (deadline, day, covers)
        finally:
            with self.lock:
                self.cover_worker = None
                if active() and not self.cover_needed and time.monotonic() < deadline:
                    self.cover_retry = again
                if active() and (self.cover_needed or self.cover_retry):
                    self.wake.set()

    def _advance_schedule(self, now):
        stamp = self.status['next_run_at']
        due = datetime.fromisoformat(stamp) if stamp else None
        if self.settings['schedule']['enabled'] and due and due <= now:
            future = next_due(self.settings['schedule'], now, anchor=due)
            self.status.update(pending_due=True, scheduled_for=stamp, next_run_at=future.isoformat())
            if self.slot:
                self.status['state'] = 'pending'
            self._persist()

    def request_feed(self):
        with self.lock:
            self.require_owner_open()
            if self.started and self.slot is None:
                now = self.clock()
                self._advance_schedule(now)
                if due_hot_date(now, self.hot, manual=True):
                    self._publish_hot(now)
            trigger = 'scheduled' if self.started and self.status['pending_due'] else 'manual'
            self._begin(trigger, 'feed', None)
        self.reader.refresh_sections()
        return self.reader.sample()

    def request_research(self, query, topic, *, capture_frames=False):
        from .news_schedule import TOPICS
        if (not isinstance(query, str) or not 1 <= len(query.strip()) <= 240 or not isinstance(topic, str)
                or topic not in TOPICS or type(capture_frames) is not bool):
            raise ValueError('invalid_research_request')
        try:
            with self.lock:
                payload = {'query': query, 'topic': topic}
                if capture_frames:
                    payload['capture_frames'] = True
                return self._begin('manual', 'browser', payload)
        except OSError:
            with self.lock:
                cleanup = self.status['reason'] == 'worker_start_failed' and self.slot is not None
            if cleanup:
                # Browser merge needs reader.lock, so never join under that gate.
                cleaned = self.reader.jobs.cancel_current()
                with self.lock:
                    if cleaned:
                        self.blocked = False
                        self.slot = None
                        self.status.update(state='idle' if self.settings['schedule']['enabled'] else 'disabled')
                        try:
                            self._persist()
                        except OSError:
                            self.blocked = True
                            self.status.update(state='blocked', reason='runtime_write_failed')
            raise

    def _begin(self, trigger, kind, payload):
        self.require_owner_open()
        if self.slot is not None:
            raise NewsBusy('worker_busy')
        run = {'id': uuid.uuid4().hex, 'trigger': trigger, 'kind': kind, 'payload': payload,
               'settings': copy.deepcopy(self.settings), 'schedule_key': _schedule_key(self.settings['schedule'])}
        self.slot = run
        started = self.clock()
        now = started.isoformat()
        if kind == 'feed' and self.started:
            self.last_poll_slot = poll_slot(started)
        self.status.update(state='running', run_id=run['id'], trigger=trigger, pending_due=False, started_at=now,
                           scheduled_for=self.status['scheduled_for'] if trigger == 'scheduled' else None,
                           finished_at=None, last_attempt_at=now, settings_revision=self.settings['revision'], result=None, reason=None)
        try:
            self._persist()
            job = self.reader.jobs.begin(**payload) if kind == 'browser' else None
        except Exception:
            self.slot = None
            self.status.update(state='idle', result='failed', reason='start_failed', finished_at=self.clock().isoformat())
            self._persist()
            raise
        self.worker = threading.Thread(target=self._run, args=(run, job), name='news-run', daemon=True)
        try:
            self.worker.start()
        except RuntimeError:
            self.worker = None
            self.status.update(state='blocked' if job else 'idle', result='failed', reason='worker_start_failed', finished_at=self.clock().isoformat())
            try:
                self._persist()
            finally:
                if job:
                    # Keep the slot until request_research drains this admitted browser.
                    self.blocked = True
                    self.reader.jobs.stop.set()
                else:
                    self.slot = None
            raise NewsUnavailable('worker_start_failed') from None
        return job

    def _publish_hot(self, now):
        cutoff = hot_cutoff(now)
        date = cutoff.date().isoformat()
        attempts = self.hot['attempts'] + 1 if self.hot['date'] == date else 1
        sources = [s for s in self.settings['sources'] if s['enabled']]
        self.hot.update(state='running', date=date, last_attempt_at=now.isoformat(), attempts=attempts,
                        retry_at=None, reason=None, source_count=len(sources), successful_sources=0)
        self._persist_hot()
        self._attempt_hot(now, cutoff, sources)
        self._persist_hot()

    def _attempt_hot(self, now, cutoff, sources):
        try:
            items, successful = news_hot_history.window(self.reader.root, sources, cutoff)
        except (OSError, sqlite3.Error, ValueError) as error:
            self._hot_publish_error(error, now)
            return
        if not successful:
            self.hot.update(state='failed', reason='no_window_observations' if sources else 'no_enabled_sources')
            return
        self.hot['successful_sources'] = len(successful)
        # Keep coverage if SQLite commits before the terminal runtime status is saved.
        self._persist_hot()
        try:
            edition = news_hot.publish(self.reader.root, items, cutoff, generated_at=now, allow_empty=len(successful) == len(sources))
        except (OSError, sqlite3.Error, ValueError) as error:
            self._hot_publish_error(error, now)
            return
        if edition is None:
            self.hot.update(state='failed', reason='partial_no_eligible_articles')
        else:
            self._complete_hot(edition)

    def _hot_publish_error(self, error, now):
        if _sqlite_busy(error):
            self._wait_for_hot_retry(max(now, self.clock()), 'publish_busy', 'publish_failed')
        else:
            self.hot.update(state='failed', reason='publish_failed')

    def _wait_for_hot_retry(self, now, reason, terminal_reason):
        attempts = self.hot['attempts']
        if 1 <= attempts <= len(HOT_RETRY_DELAYS):
            retry_at = now + HOT_RETRY_DELAYS[attempts - 1]
            if hot_cutoff(retry_at).date().isoformat() == self.hot['date']:
                self.hot.update(state='retry_wait', reason=reason, retry_at=retry_at.isoformat())
                return
        self.hot.update(state='failed', reason=terminal_reason, retry_at=None)

    def _complete_hot(self, edition):
        # Older running records lacked a persisted coverage checkpoint.
        partial = self.hot['attempts'] > 0 and self.hot['successful_sources'] < self.hot['source_count']
        self.hot.update(state='partial' if partial else 'published', last_success_at=edition['generated_at'],
                        reason='partial_sources' if partial else None, retry_at=None)
        if any('cover' not in story for story in edition['stories']):
            self.cover_needed = True
            self.wake.set()

    def _reconcile_hot(self, now):
        try:
            edition = news_hot.current(self.reader.root)
        except (OSError, sqlite3.Error, ValueError) as error:
            if _sqlite_busy(error) and self.hot['date'] == hot_cutoff(now).date().isoformat():
                return False
            self.hot.update(state='failed', reason='publish_failed', retry_at=None)
        else:
            if edition and edition['date'] == self.hot['date']:
                self._complete_hot(edition)
            else:
                self.hot['attempts'] = max(1, self.hot['attempts'])
                self._wait_for_hot_retry(now, 'service_interrupted', 'service_interrupted')
        return True

    def _run(self, run, job):
        results, reason, cleaned = [], None, True
        try:
            sources = [s for s in run['settings']['sources'] if s['enabled']]
            if run['kind'] == 'feed' and sources:
                from .news_feed import ProfileFeedBatch
                runner = self.feed_runner or ProfileFeedBatch
                self.batch = runner(self.reader.root, sources, run['id'], run['settings']['revision'], time.monotonic() + 120, self.stop)
                frames, reason, cleaned = self.batch.run()
                with self.lock:
                    if not self.closed and not self.blocked and cleaned:
                        enabled = {(s['id'], s['url']) for s in self.settings['sources'] if s['enabled']}
                        eligible = [s for s in sources if (s['id'], s['url']) in enabled]
                        try:
                            news_hot_history.record_frames(self.reader.root, eligible, frames)
                        except (OSError, sqlite3.Error):
                            self.hot['collection_reason'] = 'hot_history_write_failed'
                        else:
                            self.hot['collection_reason'] = None
                        self.reader.accept_feeds(sources, frames, reason)
                results.extend('success' if f['reason'] is None else 'failed' for f in frames)
                if len(frames) != len(sources) or reason:
                    results.append('failed')
            browser = run['settings']['schedule']['browser']
            with self.lock:
                run_browser = (run['trigger'] == 'scheduled' and browser['enabled'] and not self.closed and not self.blocked
                               and self.settings['schedule']['enabled'] and run['schedule_key'] == _schedule_key(self.settings['schedule']) and cleaned)
                if run_browser:
                    job = self.reader.jobs.begin(browser['query'], browser['topic'])
            if job:
                thread = self.reader.jobs.thread
                if thread:
                    thread.join(155)
                cleaned = cleaned and not (thread and thread.is_alive()) and not self.reader.jobs.blocked
                current = self.reader.jobs.snapshot(job['job_id'])
                results.append('success' if current and current['state'] == 'complete' else 'failed')
        except Exception:
            reason = 'worker_failed'
            results.append('failed')
            if self.batch:
                cleaned = self.batch.cleanup()
        finally:
            with self.lock:
                self.batch = None
                if not cleaned:
                    self.blocked = True
                    self.status.update(state='blocked', reason='cleanup_unverified', result='failed')
                    return
                self.slot = None
                if self.closed:
                    return
                result = 'skipped' if not results else 'success' if all(r == 'success' for r in results) else 'partial' if 'success' in results else 'failed'
                now = self.clock().isoformat()
                self.status.update(state='idle' if self.settings['schedule']['enabled'] else 'disabled', result=result,
                                   reason=reason or ('no_enabled_sources' if not results else None), finished_at=now)
                if result == 'success':
                    self.status['last_success_at'] = now
                try:
                    self._persist()
                except OSError:
                    self.blocked = True
                    self.status.update(state='blocked', reason='runtime_write_failed')
                self.wake.set()

    def close(self):
        with self.lock:
            if self.closed:
                return
            self.closed = True
            self.owner_generation += 1
            self.stop.set()
            self.wake.set()
        try:
            self.reader.jobs.close()
        except (OSError, RuntimeError):
            with self.lock:
                self.blocked = True
        for thread in (self.thread, self.worker):
            if thread and thread.ident is not None and thread is not threading.current_thread():
                thread.join(5)
        # In-flight publisher requests need no owner handle. Wait only for admitted local reads.
        with self.cover_read_lock:
            pass
        with self.lock:
            if self.blocked or self.reader.jobs.blocked or any(t and t.is_alive() for t in (self.thread, self.worker)):
                self.blocked = True
                if self.owner == 'owned' and self.owner_lock not in _RETAINED_OWNERS:
                    _RETAINED_OWNERS.append(self.owner_lock)
                self.status.update(state='blocked', reason='cleanup_unverified')
                raise NewsUnavailable('cleanup_unverified')
            if self.owner == 'owned':
                self.status.update(state='disabled', pending_due=False)
                try:
                    news_settings.atomic_bytes(self.reader.root / 'runtime.json', (json.dumps({**self.status, 'hot': self.hot, 'last_poll_slot': self.last_poll_slot}) + '\n').encode())
                except OSError:
                    self.blocked = True
                    _RETAINED_OWNERS.append(self.owner_lock)
                    raise
                self.owner_lock.release()
                self.owner = 'closed'
