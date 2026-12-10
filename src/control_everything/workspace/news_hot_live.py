"""Profile-scoped live rankings and receipts for the subscription part of a news run."""
from contextlib import closing, contextmanager
from datetime import datetime, timedelta
import json
from pathlib import Path
import sqlite3
import uuid

from . import news_hot, news_hot_history

DB = 'hot-live.sqlite3'
_SCHEMA = """
CREATE TABLE IF NOT EXISTS operations (
    operation_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, run_id TEXT, reason TEXT
);
CREATE INDEX IF NOT EXISTS operations_by_run ON operations(run_id);
CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, finished_at TEXT, settings_revision INTEGER NOT NULL,
    state TEXT NOT NULL, reason TEXT, snapshot_id TEXT, sources TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshots (
    snapshot_id TEXT PRIMARY KEY, as_of TEXT NOT NULL, settings_revision INTEGER NOT NULL,
    story_count INTEGER NOT NULL, stories TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS daily_operations (
    operation_id TEXT PRIMARY KEY, day TEXT NOT NULL, failure TEXT
);
CREATE TABLE IF NOT EXISTS daily_only_runs (run_id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS daily_snapshots (
    version TEXT PRIMARY KEY, run_id TEXT NOT NULL, date TEXT NOT NULL, as_of TEXT NOT NULL,
    settings_revision INTEGER NOT NULL, story_count INTEGER NOT NULL, stories TEXT NOT NULL,
    UNIQUE (run_id, date)
);
CREATE INDEX IF NOT EXISTS daily_snapshots_by_date ON daily_snapshots(date, as_of);
"""
_REF_COLUMNS = 'snapshot_id, as_of, settings_revision, story_count'


def _dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


@contextmanager
def _write(root):
    path = Path(root) / DB
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=5)) as db, db:
        db.row_factory = sqlite3.Row
        db.executescript('BEGIN IMMEDIATE;\n' + _SCHEMA)
        yield db


@contextmanager
def _read(root):
    path = (Path(root) / DB).absolute()
    if not path.is_file():
        yield None
        return
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.execute('BEGIN')
        ready = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").fetchone()
        yield db if ready else None


def _ref(db, *, nonempty=False):
    condition = ' WHERE story_count>0' if nonempty else ''
    row = db.execute('SELECT ' + _REF_COLUMNS + ' FROM snapshots' + condition + ' ORDER BY rowid DESC LIMIT 1').fetchone()
    return dict(row) if row else None


def _receipt(row):
    if row is None:
        return None
    record = dict(row)
    sources = json.loads(record['sources'])
    record.update(sources=sources,
                  successful_sources=sum(s['state'] == 'success' for s in sources),
                  failed_sources=sum(s['state'] == 'failed' for s in sources))
    return record


def _has_daily(db):
    return db is not None and db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='daily_operations'").fetchone() is not None


def latest(root):
    with _read(root) as db:
        if db is None:
            return {'current': None, 'last_nonempty': None, 'last_attempt': None}
        condition = ' WHERE run_id NOT IN (SELECT run_id FROM daily_only_runs)' if _has_daily(db) else ''
        last = db.execute('SELECT * FROM runs' + condition + ' ORDER BY rowid DESC LIMIT 1').fetchone()
        return {'current': _ref(db), 'last_nonempty': _ref(db, nonempty=True), 'last_attempt': _receipt(last)}


def edition(root, version):
    with _read(root) as db:
        row = db.execute('SELECT * FROM snapshots WHERE snapshot_id=?', (version,)).fetchone() if db else None
        if row is None:
            return None
        return {**dict(row), 'stories': json.loads(row['stories'])}


def _published_daily(version):
    return {'kind': 'daily', 'date': version['date'], 'state': 'ready', 'reason': None,
            'snapshot_id': version['version'], 'as_of': version['as_of']}


def _daily_document(db, row):
    if row is None:
        return None
    receipt = _receipt(db.execute('SELECT run_id,started_at,finished_at,settings_revision,sources FROM runs '
                                  'WHERE run_id=?', (row['run_id'],)).fetchone())
    if receipt is not None:
        receipt.update(_published_daily(row))
    return {**dict(row), 'stories': json.loads(row['stories']), 'receipt': receipt}


def current_daily(root, day):
    with _read(root) as db:
        if _has_daily(db):
            row = db.execute('SELECT * FROM daily_snapshots WHERE date=? '
                             'ORDER BY as_of DESC,rowid DESC LIMIT 1', (day,)).fetchone()
            return _daily_document(db, row)


def daily_edition(root, version):
    with _read(root) as db:
        if _has_daily(db):
            row = db.execute('SELECT * FROM daily_snapshots WHERE version=?', (version,)).fetchone()
            return _daily_document(db, row)


def run(root, run_id):
    with _read(root) as db:
        return _receipt(db.execute('SELECT * FROM runs WHERE run_id=?', (run_id,)).fetchone()) if db else None


def operation(root, operation_id):
    with _read(root) as db:
        op = db.execute('SELECT * FROM operations WHERE operation_id=?', (operation_id,)).fetchone() if db else None
        if op is None:
            return None
        daily = db.execute('SELECT day,failure FROM daily_operations WHERE operation_id=?',
                           (operation_id,)).fetchone() if _has_daily(db) else None
        day = daily['day'] if daily else datetime.fromisoformat(op['created_at']).astimezone(news_hot.BEIJING).date().isoformat()
        target = {'kind': 'daily' if daily else 'latest', 'date': day}
        if op['run_id'] is None:
            return {**dict(op), **target, 'state': 'rejected', 'snapshot_id': None, 'sources': [],
                    'successful_sources': 0, 'failed_sources': 0, 'finished_at': op['created_at']}
        row = db.execute('SELECT * FROM runs WHERE run_id=?', (op['run_id'],)).fetchone()
        receipt = {**_receipt(row), **target, 'operation_id': operation_id, 'created_at': op['created_at']}
        if daily:
            version = db.execute('SELECT version,as_of,date FROM daily_snapshots WHERE run_id=? AND date=?',
                                 (op['run_id'], day)).fetchone()
            receipt['snapshot_id'] = None
            if version:
                receipt.update(_published_daily(version))
            elif daily['failure'] or receipt['state'] == 'ready':
                receipt.update(state='failed', reason=daily['failure'] or 'snapshot_write_failed')
        return receipt


def _prune(db, now):
    limit = news_hot_history._stamp(now - timedelta(days=1))
    db.execute('DELETE FROM operations WHERE created_at<? AND NOT EXISTS '
               "(SELECT 1 FROM runs WHERE runs.run_id=operations.run_id AND state='running')", (limit,))
    db.execute('DELETE FROM daily_operations WHERE operation_id NOT IN (SELECT operation_id FROM operations)')
    db.execute('DELETE FROM daily_snapshots WHERE as_of<? AND rowid<>(SELECT newer.rowid FROM daily_snapshots newer '
               'WHERE newer.date=daily_snapshots.date ORDER BY newer.as_of DESC,newer.rowid DESC LIMIT 1) '
               'AND run_id NOT IN (SELECT run_id FROM operations WHERE run_id IS NOT NULL)', (limit,))
    db.execute('DELETE FROM snapshots WHERE as_of<? '
               'AND rowid<>(SELECT max(rowid) FROM snapshots) '
               'AND rowid<>coalesce((SELECT max(rowid) FROM snapshots WHERE story_count>0),0) '
               'AND snapshot_id NOT IN (SELECT run_id FROM operations WHERE run_id IS NOT NULL)', (limit,))
    db.execute("DELETE FROM runs WHERE finished_at<? AND state<>'running' "
               'AND run_id NOT IN (SELECT run_id FROM operations WHERE run_id IS NOT NULL) '
               'AND run_id NOT IN (SELECT snapshot_id FROM snapshots) '
               'AND run_id NOT IN (SELECT run_id FROM daily_snapshots)', (limit,))
    db.execute('DELETE FROM daily_only_runs WHERE run_id NOT IN (SELECT run_id FROM runs)')


def begin(root, run_id, started_at, settings_revision, sources, *, operation_id=None, daily_date=None):
    stamp = news_hot_history._stamp(started_at)
    planned = [{'id': s['id'], 'name': s['name'], 'state': 'pending', 'reason': None} for s in sources]
    with _write(root) as db:
        db.execute('INSERT INTO runs(run_id,started_at,settings_revision,state,sources) VALUES (?,?,?,?,?)',
                   (run_id, stamp, settings_revision, 'running', _dump(planned)))
        if operation_id is not None:
            db.execute('INSERT INTO operations VALUES (?,?,?,NULL)', (operation_id, stamp, run_id))
            if daily_date:
                db.execute('INSERT INTO daily_operations(operation_id,day) VALUES (?,?)', (operation_id, daily_date))
                db.execute('INSERT INTO daily_only_runs VALUES (?)', (run_id,))
        _prune(db, started_at)


def link(root, operation_id, run_id, now, *, daily_date=None):
    with _write(root) as db:
        inserted = db.execute("INSERT INTO operations SELECT ?,?,run_id,NULL FROM runs "
                              "WHERE run_id=? AND state='running'",
                              (operation_id, news_hot_history._stamp(now), run_id))
        if not inserted.rowcount:
            raise ValueError('unknown_or_completed_hot_run')
        if daily_date:
            db.execute('INSERT INTO daily_operations(operation_id,day) VALUES (?,?)', (operation_id, daily_date))
        else:
            db.execute('DELETE FROM daily_only_runs WHERE run_id=?', (run_id,))


def reject(root, operation_id, reason, now, *, daily_date=None):
    with _write(root) as db:
        db.execute('INSERT INTO operations VALUES (?,?,NULL,?)', (operation_id, news_hot_history._stamp(now), reason))
        if daily_date:
            db.execute('INSERT INTO daily_operations(operation_id,day) VALUES (?,?)', (operation_id, daily_date))
        _prune(db, now)


def _snapshot(db, version, stamp, revision, stories):
    db.execute('INSERT INTO snapshots VALUES (?,?,?,?,?)', (version, stamp, revision, len(stories), _dump(stories)))


def finish(root, run_id, finished_at, state, reason, sources, *, stories=None, daily=None):
    if (state not in ('ready', 'failed', 'interrupted') or (state != 'ready' and stories is not None)
            or (state == 'ready' and stories is None and not daily)):
        raise ValueError('invalid_hot_result')
    stamp = news_hot_history._stamp(finished_at)
    with _write(root) as db:
        row = db.execute('SELECT state, settings_revision FROM runs WHERE run_id=?', (run_id,)).fetchone()
        if row is None:
            raise ValueError('unknown_hot_run')
        if row['state'] != 'running':
            return
        version = None
        if stories is not None:
            try:
                _snapshot(db, run_id, stamp, row['settings_revision'], stories)
                version = run_id
            except (OSError, ValueError, sqlite3.Error):
                if not db.in_transaction:
                    raise
                state, reason = 'failed', 'snapshot_write_failed'
        for day, (cutoff, daily_stories) in (daily or {}).items():
            if daily_stories is not None:
                try:
                    db.execute('INSERT INTO daily_snapshots VALUES (?,?,?,?,?,?,?)',
                               (uuid.uuid4().hex, run_id, day, news_hot_history._stamp(cutoff),
                                row['settings_revision'], len(daily_stories), _dump(daily_stories)))
                    continue
                except (OSError, ValueError, sqlite3.Error):
                    if not db.in_transaction:
                        raise
            db.execute("UPDATE daily_operations SET failure='snapshot_write_failed' WHERE day=? AND "
                       'operation_id IN (SELECT operation_id FROM operations WHERE run_id=?)', (day, run_id))
        db.execute('UPDATE runs SET finished_at=?,state=?,reason=?,sources=?,snapshot_id=? WHERE run_id=?',
                   (stamp, state, reason, _dump(sources), version, run_id))
        _prune(db, finished_at)


def interrupt(root, now):
    if not (Path(root) / DB).is_file():
        return
    with _write(root) as db:
        for row in db.execute("SELECT run_id,sources FROM runs WHERE state='running'").fetchall():
            sources = json.loads(row['sources'])
            for source in sources:
                if source['state'] == 'pending':
                    source.update(state='unknown', reason='service_interrupted')
            db.execute("UPDATE runs SET state='interrupted',reason='service_interrupted',finished_at=?,sources=? "
                       'WHERE run_id=?', (news_hot_history._stamp(now), _dump(sources), row['run_id']))
        _prune(db, now)


def rank(root, sources, as_of, *, cached_feeds=None):
    items, _ = news_hot_history.window(root, sources, as_of, live=True,
                                       cached_feeds=cached_feeds)
    return news_hot.live_stories(root, items, as_of)


def rank_daily(root, sources, day, finished, *, cached_feeds=None):
    midnight = datetime.fromisoformat(day).replace(tzinfo=news_hot.BEIJING)
    cutoff = min(finished, midnight + timedelta(days=1) - timedelta(microseconds=1))
    official = news_hot.edition(root, day)
    start = datetime.fromisoformat(official['window_start']) if official else midnight
    items, _ = news_hot_history.window(root, sources, cutoff, start=start, live=True, cached_feeds=cached_feeds)
    return cutoff, news_hot.live_stories(root, items, cutoff)


def seed_candidate(root, sources, now, *, cached_feeds=None):
    """Project only a real, recent fetch from before the live snapshot store existed."""
    current = latest(root)
    if current['current'] or current['last_attempt']:
        return None
    as_of = news_hot_history.last_success(root, sources, now)
    if as_of is None:
        return None
    return as_of, rank(root, sources, as_of, cached_feeds=cached_feeds)


def store_seed(root, settings_revision, as_of, stories, now):
    with _write(root) as db:
        if db.execute('SELECT 1 FROM snapshots UNION ALL SELECT 1 FROM runs LIMIT 1').fetchone():
            return
        _snapshot(db, uuid.uuid4().hex, news_hot_history._stamp(as_of), settings_revision, stories)
        _prune(db, now)
