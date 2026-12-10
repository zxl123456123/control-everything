"""Profile-local observations used to assemble a daily hot edition."""
from contextlib import closing
from datetime import timedelta, timezone
import json
from pathlib import Path
import sqlite3
import unicodedata

from .news_hot import _key, _utc
from .news_hot_covers import feed_cover
from .news_settings import legacy_source_id

DB = 'hot-history.sqlite3'
_SCHEMA = """
CREATE TABLE IF NOT EXISTS links (
    link TEXT PRIMARY KEY, first_seen TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS links_by_time ON links(first_seen);
CREATE TABLE IF NOT EXISTS observations (
    link TEXT NOT NULL, source TEXT NOT NULL, feed_url TEXT NOT NULL,
    seen TEXT NOT NULL, item TEXT NOT NULL, PRIMARY KEY (link, source, feed_url)
);
CREATE TABLE IF NOT EXISTS successes (
    seen TEXT NOT NULL, source TEXT NOT NULL, feed_url TEXT NOT NULL,
    PRIMARY KEY (seen, source, feed_url)
);
"""


def _stamp(value):
    if value.utcoffset() is None:
        raise ValueError('aware_time_required')
    return value.astimezone(timezone.utc).isoformat(timespec='microseconds')


def _payload(item):
    # Keep only the fields consumed by the ranking and cover pipelines.
    row = {key: item.get(key) for key in ('url', 'title', 'summary', 'published_at', 'submitted_at', 'updated_at')}
    row['feed_content'] = (item.get('feed_content') or '')[:1200]
    row['body_blocks'] = [{'type': 'p', 'text': block['text'][:600]}
                          for block in item.get('body_blocks', ()) if block.get('type') == 'p'][:4]
    row['subscription_text'] = _subscription_text(item)
    if cover := feed_cover(item):
        row['cover_candidate'] = cover
    return json.dumps(row, ensure_ascii=False)


def _fold(text):
    return unicodedata.normalize('NFKC', text).lower()


def _subscription_text(item):
    blocks = [block.get('text', '') for block in item.get('body_blocks', ())]
    return _fold(' '.join([item.get('title') or '', item.get('summary') or '', *blocks]))


def subscription_matches(item, include, exclude):
    if not include and not exclude:
        return True
    text = item.get('subscription_text')
    if text is None:
        text = _subscription_text(item)
    return (not any(_fold(word) in text for word in exclude)
            and (not include or any(_fold(word) in text for word in include)))


def _cached_texts(streams):
    texts = {}
    for stream in (streams or {}).values():
        subscriptions = {src['id']: src.get('url') for src in stream.get('sources', ())}
        for item in stream.get('items', ()):
            sid = item.get('source_id')
            key, fetched_at = _key(item.get('url')), _utc(item.get('fetched_at'))
            if key and fetched_at and subscriptions.get(sid):
                texts[sid, subscriptions[sid], key[0], _stamp(fetched_at)] = _subscription_text(item)
    return texts


def record_frames(root, sources, frames):
    """Record validated live worker frames with their request-time subscription identities."""
    selected = {s['id']: s for s in sources if s['enabled']}
    path = Path(root) / DB
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=15)) as db, db:
        db.executescript('BEGIN IMMEDIATE;\n' + _SCHEMA)
        for frame in frames:
            source = selected.get(frame['source_id'])
            result = frame.get('result')
            if not source or frame.get('reason') or not result or result.get('reason') not in (None, 'filtered_all'):
                continue
            instant = _utc(frame.get('fetched_at'))
            if instant is None:
                continue
            seen = _stamp(instant)
            sid, url = source['id'], source['url']
            db.execute('INSERT OR IGNORE INTO successes VALUES (?, ?, ?)', (seen, sid, url))
            for item in result['items']:
                key = _key(item.get('url'))
                if not key:
                    continue
                link = key[0]
                db.execute('''INSERT INTO links VALUES (?, ?) ON CONFLICT(link)
                              DO UPDATE SET first_seen=excluded.first_seen
                              WHERE excluded.first_seen < links.first_seen''', (link, seen))
                db.execute('''INSERT INTO observations VALUES (?, ?, ?, ?, ?)
                              ON CONFLICT(link,source,feed_url) DO UPDATE SET seen=excluded.seen, item=excluded.item
                              WHERE excluded.seen < observations.seen''',
                           (link, sid, url, seen, _payload(item)))


def _subscriptions(sources):
    selected = {(s['id'], s['url']): s for s in sources if s['enabled']}
    selected.update({(alias, url): source for (sid, url), source in list(selected.items())
                     if (alias := legacy_source_id(sid, url))})
    return selected


def last_success(root, sources, now):
    """Find the newest confirmed fetch of a currently configured feed in the last day."""
    path = (Path(root) / DB).absolute()
    selected = _subscriptions(sources)
    if not selected or not path.is_file():
        return None
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='successes'").fetchone():
            return None
        rows = db.execute('SELECT source, feed_url, MAX(seen) FROM successes WHERE seen>? AND seen<=? '
                          'GROUP BY source,feed_url', (_stamp(now - timedelta(days=1)), _stamp(now)))
        return max((_utc(seen) for sid, url, seen in rows if (sid, url) in selected), default=None)


def window(root, sources, cutoff, *, start=None, live=False, cached_feeds=None):
    """Daily windows are left-closed. Live windows include the completed fetch at cutoff."""
    if cutoff.utcoffset() is None:
        raise ValueError('aware_time_required')
    end_time = cutoff.astimezone(timezone.utc)
    # Observations have microsecond precision, so both windows can use one indexed query.
    if live:
        end_time += timedelta(microseconds=1)
    begin, end = _stamp(start if start is not None else end_time - timedelta(days=1)), _stamp(end_time)
    path = (Path(root) / DB).absolute()
    selected = _subscriptions(sources)
    if not selected or not path.is_file():
        return [], set()
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=15)) as db:
        db.execute('BEGIN')
        # A concurrent first writer can own the file before its schema is committed.
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='successes'").fetchone():
            return [], set()
        successes = {selected[sid, url]['id'] for sid, url in db.execute(
            'SELECT DISTINCT source,feed_url FROM successes WHERE seen>=? AND seen<?', (begin, end))
                     if (sid, url) in selected}
        rows = db.execute('''SELECT l.link, l.first_seen, o.source, o.feed_url, o.seen, o.item
                             FROM links l JOIN observations o ON l.link=o.link
                             WHERE l.first_seen>=? AND l.first_seen<? AND o.seen<?
                             ORDER BY l.first_seen, l.link, o.seen, o.source, o.feed_url''', (begin, end, end))
        items = {}
        cached = None
        for link, first, sid, url, seen, payload in rows:
            source = selected.get((sid, url))
            if source and link not in items:
                row = json.loads(payload)
                row.update(first_observed_at=first, source_id=source['id'], source_name=source['name'])
                if 'subscription_text' not in row and (source['include'] or source['exclude']):
                    if cached is None:
                        cached = _cached_texts(cached_feeds)
                    old_text = cached.get((source['id'], url, link, seen))
                    if old_text is None:
                        # Older observations retained only an excerpt and the first paragraph blocks.
                        old_text = _subscription_text(row) + ' ' + _fold(row.get('feed_content') or '')
                    row['subscription_text'] = old_text
                if subscription_matches(row, source['include'], source['exclude']):
                    row.pop('subscription_text', None)
                    items[link] = row
    return list(items.values()), successes
