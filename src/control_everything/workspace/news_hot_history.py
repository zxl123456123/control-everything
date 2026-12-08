"""Profile-local observations used to assemble a daily hot edition."""
from contextlib import closing
from datetime import timedelta, timezone
import json
from pathlib import Path
import sqlite3

from .news_hot import _key, _utc
from .news_hot_covers import feed_cover
from .news_sections import keep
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
    if cover := feed_cover(item):
        row['cover_candidate'] = cover
    return json.dumps(row, ensure_ascii=False)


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


def window(root, sources, cutoff):
    """Return eligible first discoveries in [cutoff - 24h, cutoff) and covered subscriptions."""
    end = _stamp(cutoff)
    begin = _stamp(cutoff.astimezone(timezone.utc) - timedelta(days=1))
    path = (Path(root) / DB).absolute()
    selected = {(s['id'], s['url']): s for s in sources if s['enabled']}
    selected.update({(alias, url): source for (sid, url), source in list(selected.items())
                     if (alias := legacy_source_id(sid, url))})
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
        rows = db.execute('''SELECT l.link, l.first_seen, o.source, o.feed_url, o.item
                             FROM links l JOIN observations o ON l.link=o.link
                             WHERE l.first_seen>=? AND l.first_seen<? AND o.seen<?
                             ORDER BY l.first_seen, l.link, o.seen, o.source, o.feed_url''', (begin, end, end))
        items = {}
        for link, first, sid, url, payload in rows:
            source = selected.get((sid, url))
            if source and link not in items:
                row = json.loads(payload)
                row.update(first_observed_at=first, source_id=source['id'], source_name=source['name'])
                if keep(row, source['include'], source['exclude']):
                    items[link] = row
    return list(items.values()), successes
