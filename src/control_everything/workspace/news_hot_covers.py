"""Choose one trusted image for each story using the edition's admitted reports."""
from collections import Counter
import hashlib
import http.client
from itertools import repeat, zip_longest
import time
from urllib.parse import urlsplit

from . import news_article
from .news_parse import article_id
from .news_settings import default_settings, legacy_source_id

BUDGET = 30
_REQUEST_BUDGET = 4
_REQUEST_LIMIT = 10
# Leave time to commit successful earlier covers if the last request uses its budget.
_COMMIT_RESERVE = 1
_SOURCES = {host: source_id for source_id, host in news_article.HOSTS.items()}
_CACHE_IDS = {alias: source['id'] for source in default_settings()['sources']
              if (alias := legacy_source_id(source['id'], source['url']))}


def feed_cover(item):
    images = item.get('images')
    if not isinstance(images, (list, tuple)):
        return None
    source_url = item.get('url')
    return next((url for image in images if isinstance(image, dict)
                 if (url := news_article.cover_image_url(image.get('url'), source_url))), None)


def _publisher(url):
    if not isinstance(url, str):
        return None
    try:
        host = urlsplit(url).hostname
        if host in _SOURCES:
            news_article._validate_url(url, host)
            return host
    except (TypeError, ValueError):
        pass
    return None


def _read_cached(root, host, url):
    source_id = _SOURCES[host]
    item = {'id': article_id(_CACHE_IDS.get(source_id, source_id), url), 'url': url,
            'legacy_id': article_id(source_id, url)}
    try:
        saved, path = news_article.read_article_cache(item, root / 'article-cache')
        if not saved:
            return None, None, None
        image = feed_cover({**saved, 'url': url})
        if image:
            return image, None, None
        resolved = saved.get('resolved_url') or url
        expected_hash = saved.get('html_sha256')
        if expected_hash and _publisher(resolved) == host:
            with path.with_suffix('.html').open('rb') as cache:
                raw = cache.read(news_article.MAX_BYTES + 1)
            if len(raw) <= news_article.MAX_BYTES and hashlib.sha256(raw).hexdigest() == expected_hash:
                return None, raw, resolved
    except (OSError, ValueError):
        pass
    return None, None, None


def _image_reference(url, source_url):
    return {'url': url, 'source_url': source_url}


def collect(root, edition, deadline, *, active, read_profile):
    """Inspect cached and live sources without holding the profile owner gate."""
    covers = {}
    pending = {}
    for story in edition['stories']:
        if not active():
            return {}
        if 'cover' in story:
            continue
        event_id = story['id']
        covers[event_id] = None
        main = story['representative']['url']
        reports = sorted(story['reports'], key=lambda report: report['url'] != main)
        candidates = [(report, host) for report in reports if (host := _publisher(report['url']))]
        pending[event_id] = [(report['url'], host) for report, host in candidates]
        for report, _ in candidates:
            if not active():
                return {}
            if time.monotonic() >= deadline:
                break
            url = news_article.cover_image_url(report.get('cover_candidate'), report['url'])
            if url:
                covers[event_id] = _image_reference(url, report['url'])
                break
        if covers[event_id]:
            continue
        for source_url, host in pending[event_id]:
            if not active():
                return {}
            if time.monotonic() >= deadline:
                break
            cached = read_profile(_read_cached, root, host, source_url)
            if cached is None or not active():
                return {}
            url, raw, resolved = cached
            if not url and raw is not None:
                url = news_article.article_cover(raw, resolved)
            if url:
                covers[event_id] = _image_reference(url, source_url)
                break

    requests = 0
    lookup_deadline = deadline - _COMMIT_RESERVE
    # Give each ranked event one opportunity before trying its alternate reports.
    candidates = zip_longest(*(zip(repeat(event_id), reports)
                               for event_id, reports in pending.items() if not covers[event_id]))
    for row in candidates:
        for candidate in row:
            if not active():
                return {}
            if time.monotonic() >= lookup_deadline or requests >= _REQUEST_LIMIT:
                return _unique(edition, covers)
            if candidate is None:
                continue
            event_id, (source_url, host) = candidate
            if covers[event_id]:
                continue
            requests += 1
            request_deadline = min(lookup_deadline, time.monotonic() + _REQUEST_BUDGET)
            try:
                raw, resolved = news_article._fetch_html(source_url, host, deadline=request_deadline)
                if not active():
                    return {}
                if time.monotonic() >= request_deadline:
                    continue
                url = news_article.article_cover(raw, resolved)
            except (OSError, http.client.HTTPException, ValueError):
                continue
            if url and time.monotonic() < lookup_deadline:
                covers[event_id] = _image_reference(url, source_url)
    return _unique(edition, covers)


def _unique(edition, pending):
    existing = [story['cover']['url'] for story in edition['stories'] if story.get('cover')]
    uses = Counter(existing + [cover['url'] for cover in pending.values() if cover])
    return {event_id: cover if cover and uses[cover['url']] == 1 else None for event_id, cover in pending.items()}
