"""One profile owner, collection slot and service-owned schedule lifecycle."""
import copy
from datetime import date, datetime, timezone
import hashlib
import json
import os
import sqlite3
import sys
import threading
import time
import uuid

from . import news_hot, news_hot_covers, news_hot_history, news_hot_live, news_settings
from .news_schedule import (HOT_PLAN_FILE, HOT_RETRY_DELAYS, HOT_ZONE, HotSchedule,
                            next_due, poll_slot, validate_hot_time)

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


def _hot_sources(settings):
    return [source for source in settings['sources'] if source['enabled']]


def _hot_source_rules(sources):
    return {source['id']: (source['url'], source['name'], source['include'], source['exclude'])
            for source in sources}


def _source_results(sources, frames, missing_reason, missing_state='unknown'):
    received = {frame['source_id']: frame for frame in frames}
    result = []
    for source in sources:
        row = {'id': source['id'], 'name': source['name']}
        frame = received.get(source['id'])
        if frame is None:
            row.update(state=missing_state, reason=missing_reason or 'missing_frame')
        else:
            row.update(state='failed' if frame['reason'] else 'success', reason=frame['reason'],
                       fetched_at=frame['fetched_at'])
        result.append(row)
    return result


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
        self.live_reconciled = False
        self._unconfirmed_live = None
        self.last_poll_slot = None
        self.settings = news_settings.default_settings()
        self.settings_error = None
        self.hot = {'state': 'idle', 'date': None, 'last_attempt_at': None, 'last_success_at': None,
                    'source_count': 0, 'successful_sources': 0, 'reason': None,
                    'attempts': 0, 'retry_at': None, 'collection_reason': None,
                    'window_start': None, 'cutoff': None}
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
        self.hot_plan = None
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
            value = dict(self.hot, next_run_at=None)
            try:
                value['next_run_at'] = self._hot_schedule().snapshot(now)['next_run_at']
            except NewsUnavailable:
                value.update(state='blocked', reason='hot_schedule_unavailable')
                return value
            if self.closed or self.blocked or self.owner != 'owned':
                value.update(state='blocked', reason=self.settings_error or self.status['reason'] or 'reader_unavailable')
            elif self.started and self._due_hot(now):
                value.update(state='pending', reason=None)
            return value

    def _hot_schedule(self):
        if self.owner != 'owned' or self.hot_plan is None:
            try:
                self.hot_plan = news_hot.publication_schedule(self.reader.root)
            except (OSError, ValueError, sqlite3.Error) as error:
                raise NewsUnavailable('hot_schedule_unavailable') from error
        return self.hot_plan

    def hot_schedule_snapshot(self):
        with self.lock:
            return self._hot_schedule().snapshot(self.clock())

    def save_hot_schedule(self, body):
        with self.lock:
            self.require_owner_open()
            if (not isinstance(body, dict) or set(body) != {'time', 'revision'}
                    or type(body['revision']) is not int or body['revision'] < 0):
                raise ValueError('hot_schedule.fields')
            value = validate_hot_time(body['time'])
            plan = self._hot_schedule()
            if body['revision'] != plan.revision:
                raise RevisionConflict('revision_conflict')
            now = self.clock()
            if value == plan.time:
                return plan.snapshot(now)
            today = now.astimezone(HOT_ZONE).date().isoformat()
            if self.hot['date'] == today:
                started_cutoff = self._started_hot_window()[1]
            else:
                edition = news_hot.edition(self.reader.root, today)
                started_cutoff = datetime.fromisoformat(edition['as_of']) if edition else None
            updated = plan.change(now, value, started_cutoff)
            news_settings.atomic_bytes(self.reader.root / HOT_PLAN_FILE, json.dumps(updated.payload()).encode())
            self.hot_plan = updated
            self.wake.set()
            return updated.snapshot(now)

    def _started_hot_window(self):
        if self.hot['window_start'] and self.hot['cutoff']:
            return datetime.fromisoformat(self.hot['window_start']), datetime.fromisoformat(self.hot['cutoff'])
        # Legacy running/retry records predate the editable schedule.
        return HotSchedule().window(date.fromisoformat(self.hot['date']))

    def _due_hot(self, now, *, manual=False):
        if self.hot['state'] == 'running':
            return None
        try:
            plan = self._hot_schedule()
        except NewsUnavailable:
            return None
        today = now.astimezone(HOT_ZONE).date()
        if self.hot['state'] == 'retry_wait':
            if now >= datetime.fromisoformat(self.hot['retry_at']):
                return self._started_hot_window()
            return None
        if self.hot['date'] and self.hot['date'] >= today.isoformat():
            attempts = self.hot['attempts']
            if (manual and self.hot['date'] == today.isoformat() and self.hot['state'] == 'failed'
                    and self.hot['reason'] in ('no_window_observations', 'no_enabled_sources', 'partial_no_eligible_articles')
                    and 1 <= attempts <= len(HOT_RETRY_DELAYS)
                    and now >= datetime.fromisoformat(self.hot['last_attempt_at']) + HOT_RETRY_DELAYS[attempts - 1]):
                return self._started_hot_window()
            return None
        # An explicitly scheduled first edition can have a longer transition window.
        # Recover that exact obligation if the service slept past it, before later periods.
        target = today
        first = plan.first_day
        if first and first < today and (not self.hot['date'] or self.hot['date'] < first.isoformat()):
            target = first
        window = plan.window(target)
        return window if window and window[1] <= now else None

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
            if self.slot and self.slot.get('accepting_hot'):
                if _hot_source_rules(_hot_sources(candidate)) != _hot_source_rules(_hot_sources(self.settings)):
                    self.slot['hot_settings_changed'] = True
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
            try:
                self._recover_live()
            except NewsUnavailable:
                # The fixed daily edition remains independent of the live receipt store.
                pass
            self.thread = threading.Thread(target=self._loop, name='news-schedule', daemon=True)
            self.thread.start()

    def _loop(self):
        self._seed_latest()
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

    @property
    def live_uncertain(self):
        return self._unconfirmed_live is not None or not self.live_reconciled

    def _recover_live(self):
        try:
            if self._unconfirmed_live:
                news_hot_live.finish(self.reader.root, *self._unconfirmed_live)
                self._unconfirmed_live = None
            if not self.live_reconciled:
                news_hot_live.interrupt(self.reader.root, self.clock())
                self.live_reconciled = True
        except (OSError, sqlite3.Error, ValueError) as error:
            raise NewsUnavailable('hot_store_unavailable') from error

    def _seed_latest(self):
        # Upgrade existing observations only from the owning service's background loop.
        try:
            with self.lock:
                self.require_owner_open()
                self._recover_live()
                now = self.clock()
                if self.slot is None and (window := self._due_hot(now)):
                    self._publish_hot(now, window)
                generation = self.owner_generation
                sources = _hot_sources(self.settings)
                revision = self.settings['revision']
                cache = self.reader._compatible_feeds()
            candidate = news_hot_live.seed_candidate(self.reader.root, sources, now, cached_feeds=cache)
            if candidate is None:
                return
            with self.lock:
                if self.can_commit_article(generation) and _hot_source_rules(sources) == _hot_source_rules(_hot_sources(self.settings)):
                    as_of, stories = candidate
                    news_hot_live.store_seed(self.reader.root, revision, as_of, stories, self.clock())
        except (OSError, ValueError, sqlite3.Error):
            # The next real subscription batch can populate the live view.
            return

    def tick(self, now=None):
        with self.lock:
            if self.closed or self.blocked or self.owner != 'owned':
                return
            now = now or self.clock()
            self._advance_schedule(now)
            if self.slot is None:
                if self.started and self.hot['state'] == 'running' and self._reconcile_hot(now):
                    self._persist_hot()
                if self.started and (window := self._due_hot(now)):
                    self._publish_hot(now, window)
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
                if window := self._due_hot(now, manual=True):
                    self._publish_hot(now, window)
            trigger = 'scheduled' if self.started and self.status['pending_due'] else 'manual'
            self._begin(trigger, 'feed', None)
        self.reader.refresh_sections()
        return self.reader.sample()

    def request_hot_refresh(self, operation_id, kind='latest'):
        if kind not in ('daily', 'latest'):
            raise ValueError('invalid_hot_kind')
        root = self.reader.root
        with self.lock:
            self.require_owner_open()
            try:
                self._recover_live()
                prior = news_hot_live.operation(root, operation_id)
                if prior:
                    return prior
                now = self.clock()
                daily_date = now.astimezone(news_hot.BEIJING).date().isoformat() if kind == 'daily' else None
                sources = _hot_sources(self.settings)
                if not sources:
                    news_hot_live.reject(root, operation_id, 'no_enabled_sources', now, daily_date=daily_date)
                elif self.slot is not None:
                    observed_day = self.slot.get('feed_finished_day')
                    if (self.slot.get('accepting_hot') and not self.slot.get('hot_settings_changed')
                            and not (daily_date and observed_day and daily_date > observed_day)):
                        news_hot_live.link(root, operation_id, self.slot['id'], now, daily_date=daily_date)
                        self.slot['hot_targets'].add(daily_date)
                    else:
                        news_hot_live.reject(root, operation_id, 'worker_busy', now, daily_date=daily_date)
                else:
                    if self.started and (window := self._due_hot(now)):
                        self._publish_hot(now, window)
                    self._begin('hot', 'feed', None, operation_id=operation_id, daily_date=daily_date)
                receipt = news_hot_live.operation(root, operation_id)
                if receipt is None:
                    raise NewsUnavailable('hot_store_unavailable')
                return receipt
            except NewsUnavailable:
                raise
            except (OSError, sqlite3.Error, ValueError) as error:
                raise NewsUnavailable('hot_store_unavailable') from error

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

    def _begin(self, trigger, kind, payload, *, operation_id=None, daily_date=None):
        self.require_owner_open()
        if self.slot is not None:
            raise NewsBusy('worker_busy')
        run = {'id': uuid.uuid4().hex, 'trigger': trigger, 'kind': kind, 'payload': payload,
               'generation': self.owner_generation, 'accepting_hot': False, 'hot_targets': {daily_date},
               'settings': copy.deepcopy(self.settings), 'schedule_key': _schedule_key(self.settings['schedule'])}
        started = self.clock()
        now = started.isoformat()
        sources = _hot_sources(run['settings']) if kind == 'feed' else []
        if sources:
            try:
                self._recover_live()
                news_hot_live.begin(self.reader.root, run['id'], started, self.settings['revision'], sources,
                                    operation_id=operation_id, daily_date=daily_date)
            except (OSError, sqlite3.Error, ValueError) as error:
                self.live_reconciled = False
                if operation_id is not None:
                    raise NewsUnavailable('hot_store_unavailable') from error
                # Independent daily/reader subscriptions still record their observations.
            else:
                run['accepting_hot'] = True
        self.slot = run
        if kind == 'feed' and self.started:
            self.last_poll_slot = poll_slot(started)
        pending = trigger == 'hot' and self.status['pending_due']
        self.status.update(state='running', run_id=run['id'], trigger=trigger, pending_due=pending, started_at=now,
                           scheduled_for=self.status['scheduled_for'] if trigger == 'scheduled' or pending else None,
                           finished_at=None, last_attempt_at=now, settings_revision=self.settings['revision'], result=None, reason=None)
        try:
            self._persist()
            job = self.reader.jobs.begin(**payload) if kind == 'browser' else None
        except Exception:
            if run['accepting_hot']:
                self._finish_live(run, self.clock(), 'failed', 'start_failed', _source_results(sources, [], 'start_failed', 'not_attempted'))
            self.slot = None
            self.status.update(state='idle', result='failed', reason='start_failed', finished_at=self.clock().isoformat())
            self._persist()
            raise
        self.worker = threading.Thread(target=self._run, args=(run, job), name='news-run', daemon=True)
        try:
            self.worker.start()
        except RuntimeError:
            self.worker = None
            if run['accepting_hot']:
                self._finish_live(run, self.clock(), 'failed', 'worker_start_failed',
                                  _source_results(sources, [], 'worker_start_failed', 'not_attempted'))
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

    def _publish_hot(self, now, window=None):
        start, cutoff = window or self._hot_schedule().window(now.astimezone(HOT_ZONE).date())
        date = cutoff.date().isoformat()
        attempts = self.hot['attempts'] + 1 if self.hot['date'] == date else 1
        sources = [s for s in self.settings['sources'] if s['enabled']]
        self.hot.update(state='running', date=date, window_start=start.isoformat(), cutoff=cutoff.isoformat(),
                        last_attempt_at=now.isoformat(), attempts=attempts,
                        retry_at=None, reason=None, source_count=len(sources), successful_sources=0)
        self._persist_hot()
        self._attempt_hot(now, cutoff, sources)
        self._persist_hot()

    def _attempt_hot(self, now, cutoff, sources):
        try:
            start = datetime.fromisoformat(self.hot['window_start'])
            items, successful = news_hot_history.window(self.reader.root, sources, cutoff, start=start,
                                                       cached_feeds=self.reader._compatible_feeds())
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
            edition = news_hot.publish(self.reader.root, items, cutoff, generated_at=now, window_start=start,
                                       allow_empty=len(successful) == len(sources))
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
            self.hot.update(state='retry_wait', reason=reason, retry_at=retry_at.isoformat())
            return
        self.hot.update(state='failed', reason=terminal_reason, retry_at=None)

    def _complete_hot(self, edition):
        # Older running records lacked a persisted coverage checkpoint.
        partial = self.hot['attempts'] > 0 and self.hot['successful_sources'] < self.hot['source_count']
        self.hot.update(state='partial' if partial else 'published', last_success_at=edition['generated_at'],
                        window_start=edition['window_start'], cutoff=edition['as_of'],
                        reason='partial_sources' if partial else None, retry_at=None)
        if any('cover' not in story for story in edition['stories']):
            self.cover_needed = True
            self.wake.set()

    def _reconcile_hot(self, now):
        try:
            edition = news_hot.edition(self.reader.root, self.hot['date'])
        except (OSError, sqlite3.Error, ValueError) as error:
            self._hot_publish_error(error, now)
        else:
            if edition and edition['date'] == self.hot['date']:
                self._complete_hot(edition)
            else:
                self.hot['attempts'] = max(1, self.hot['attempts'])
                self._wait_for_hot_retry(now, 'service_interrupted', 'service_interrupted')
        return True

    def _finish_live(self, run, finished, state, reason, rows, *, stories=None, daily=None):
        # This is the subscription terminal point, even if a scheduled browser still owns the slot.
        root = self.reader.root
        try:
            news_hot_live.finish(root, run['id'], finished, state, reason, rows, stories=stories, daily=daily)
        except (OSError, ValueError, sqlite3.Error):
            fallback = (run['id'], finished, 'failed', 'snapshot_write_failed' if state == 'ready' else reason, rows)
            try:
                saved = news_hot_live.run(root, run['id'])
                if saved and saved['state'] == 'running':
                    news_hot_live.finish(root, *fallback)
                elif not saved:
                    self._unconfirmed_live = fallback
            except (OSError, ValueError, sqlite3.Error):
                # Prevent further admissions while the durable outcome cannot be established.
                self._unconfirmed_live = fallback
        finally:
            run['accepting_hot'] = False

    def _accept_subscription(self, run, sources, frames, reason, cleaned):
        rows = _source_results(sources, frames if cleaned else [], reason if cleaned else 'cleanup_unverified')
        cache_error = None
        failure = None
        with self.lock:
            if self.slot is not run or not self.can_commit_article(run['generation']):
                return
            finished = self.clock()
            run['feed_finished_day'] = finished.astimezone(news_hot.BEIJING).date().isoformat()
            if not cleaned:
                if run['accepting_hot']:
                    self._finish_live(run, finished, 'failed', 'cleanup_unverified', rows)
                return
            current = _hot_sources(self.settings)
            enabled = {(source['id'], source['url']) for source in current}
            eligible = [source for source in sources if (source['id'], source['url']) in enabled]
            cached_feeds = self.reader._compatible_feeds()
            try:
                news_hot_history.record_frames(self.reader.root, eligible, frames)
            except (OSError, sqlite3.Error, ValueError):
                self.hot['collection_reason'] = 'hot_history_write_failed'
                failure = 'snapshot_write_failed'
            else:
                self.hot['collection_reason'] = None
            try:
                self.reader.accept_feeds(sources, frames, reason)
            except OSError as error:
                cache_error = error
            if not run['accepting_hot']:
                if cache_error:
                    raise cache_error
                return
            if run.get('hot_settings_changed'):
                failure = 'settings_changed'
            elif not any(row['state'] == 'success' for row in rows):
                failure = reason or ('all_sources_failed' if all(row['state'] == 'failed' for row in rows)
                                     else 'collection_unconfirmed')

        # A second target can join while the first ranking is calculated outside the reader lock.
        products = {}
        while True:
            with self.lock:
                if self.slot is not run or not self.can_commit_article(run['generation']):
                    break
                if failure or run.get('hot_settings_changed'):
                    self._finish_live(run, finished, 'failed', failure or 'settings_changed', rows)
                    break
                pending = run['hot_targets'].difference(products)
                if not pending:
                    stories = products.pop(None)[1] if None in products else None
                    if None in run['hot_targets'] and stories is None:
                        self._finish_live(run, finished, 'failed', 'snapshot_write_failed', rows, daily=products)
                    else:
                        self._finish_live(run, finished, 'ready', None, rows, stories=stories, daily=products)
                    break
            for day in pending:
                try:
                    if day is None:
                        products[day] = finished, news_hot_live.rank(self.reader.root, sources, finished,
                                                                    cached_feeds=cached_feeds)
                    else:
                        products[day] = news_hot_live.rank_daily(self.reader.root, sources, day, finished,
                                                                cached_feeds=cached_feeds)
                except (OSError, ValueError, sqlite3.Error):
                    products[day] = finished, None
        if cache_error:
            raise cache_error

    def _run(self, run, job):
        results, reason, cleaned = [], None, True
        try:
            sources = _hot_sources(run['settings'])
            if run['kind'] == 'feed' and sources:
                from .news_feed import ProfileFeedBatch
                runner = self.feed_runner or ProfileFeedBatch
                self.batch = runner(self.reader.root, sources, run['id'], run['settings']['revision'], time.monotonic() + 120, self.stop)
                frames, reason, cleaned = self.batch.run()
                self._accept_subscription(run, sources, frames, reason, cleaned)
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
                if run['accepting_hot'] and self.slot is run and self.can_commit_article(run['generation']):
                    failure = 'worker_failed' if cleaned else 'cleanup_unverified'
                    self._finish_live(run, self.clock(), 'failed', failure, _source_results(sources, [], failure))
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
                if self.live_reconciled or self._unconfirmed_live:
                    try:
                        self._recover_live()
                        news_hot_live.interrupt(self.reader.root, self.clock())
                    except (OSError, ValueError, sqlite3.Error):
                        # A new owner reconciles durable running rows before admitting a batch.
                        self.live_reconciled = False
                try:
                    news_settings.atomic_bytes(self.reader.root / 'runtime.json', (json.dumps({**self.status, 'hot': self.hot, 'last_poll_slot': self.last_poll_slot}) + '\n').encode())
                except OSError:
                    self.blocked = True
                    _RETAINED_OWNERS.append(self.owner_lock)
                    raise
                self.owner_lock.release()
                self.owner = 'closed'
