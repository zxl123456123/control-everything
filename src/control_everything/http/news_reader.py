"""Authenticated news-reader routes; browser and extraction work stays in workspace."""
import json
from datetime import date, datetime
from html import escape
import re
import sqlite3
import threading
from urllib.parse import parse_qs

from control_everything.paths import web_root
from control_everything.workspace import news_catalog, news_feeds, news_hot, news_hot_live
from control_everything.workspace.news_reader import NewsReader, daily_catalog, reader_identity
from control_everything.workspace.news_sections import SectionError
from control_everything.workspace.news_runtime import NewsBusy, NewsUnavailable, RevisionConflict

PREFIX = '/api/workspace/news/'
ASSETS = {'/news': ('hot.html', 'text/html; charset=utf-8'),
          '/hot-story-data.json': ('hot-story-data.json', 'application/json; charset=utf-8'),
          '/hot-story-data.js': ('hot-story-data.js', 'text/javascript; charset=utf-8'),
          '/hot-story.js': ('hot-story.js', 'text/javascript; charset=utf-8'),
          '/hot-story.css': ('hot-story.css', 'text/css; charset=utf-8'),
          '/hot.css': ('hot.css', 'text/css; charset=utf-8'),
          '/hot-cards.css': ('hot-cards.css', 'text/css; charset=utf-8'),
          '/hot-data.js': ('hot-data.js', 'text/javascript; charset=utf-8'),
          '/hot-daily.js': ('hot-daily.js', 'text/javascript; charset=utf-8'),
          '/hot-source-settings.js': ('hot-source-settings.js', 'text/javascript; charset=utf-8'),
          '/hot-source-settings.css': ('hot-source-settings.css', 'text/css; charset=utf-8'),
          '/hot.js': ('hot.js', 'text/javascript; charset=utf-8'),
          '/news-reader.js': ('news-reader.js', 'text/javascript; charset=utf-8'),
          '/news-reader.css': ('news-reader.css', 'text/css; charset=utf-8'),
          '/news-collection-progress.css': ('news-collection-progress.css', 'text/css; charset=utf-8'),
          '/news-sections.css': ('news-sections.css', 'text/css; charset=utf-8'),
          '/news-sections.js': ('news-sections.js', 'text/javascript; charset=utf-8'),
          '/news-section-editor.js': ('news-section-editor.js', 'text/javascript; charset=utf-8'),
          '/news-search.js': ('news-search.js', 'text/javascript; charset=utf-8'),
          '/news-spider.js': ('news-spider.js', 'text/javascript; charset=utf-8'),
          '/news-pets.js': ('news-pets.js', 'text/javascript; charset=utf-8'),
          '/news-pet-dial.js': ('news-pet-dial.js', 'text/javascript; charset=utf-8'),
          '/news-pet-wheel.js': ('news-pet-wheel.js', 'text/javascript; charset=utf-8'),
          '/news-pet-prefs.js': ('news-pet-prefs.js', 'text/javascript; charset=utf-8'),
          '/news-pet-director.js': ('news-pet-director.js', 'text/javascript; charset=utf-8'),
          '/news-pet-status.js': ('news-pet-status.js', 'text/javascript; charset=utf-8'),
          '/news-naidragon.js': ('news-naidragon.js', 'text/javascript; charset=utf-8'),
          '/news-tabbycat.js': ('news-tabbycat.js', 'text/javascript; charset=utf-8')}
ASSETS['/news-settings.js'] = ('news-settings.js', 'text/javascript; charset=utf-8')
CSP = ("default-src 'self'; img-src 'self' https: blob:; style-src 'self' 'unsafe-inline'; "
       "script-src 'self'; connect-src 'self'; object-src 'none'; frame-src 'none'; "
       "frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
EMBEDDED_CSP = CSP.replace("frame-ancestors 'none'", "frame-ancestors 'self'")
EVENT_ID = re.compile(r'[0-9a-f]{24}')
UPDATE_ID = re.compile(r'[0-9a-f]{32}')


_PROBES = threading.BoundedSemaphore(2)


def _source_test(url):
    """Fetch-test one feed URL for the add-source dialog; at most two tests run at once."""
    if not _PROBES.acquire(blocking=False):
        return 429, {'error': 'busy'}
    if url[:7].lower() == 'http://':
        url = 'https://' + url[7:]  # sections only store https feeds; try the secure address first
    try:
        result = news_feeds.probe(url)
    finally:
        _PROBES.release()
    host = news_catalog.host_of(url) or ''
    if any(host == bad or host.endswith('.' + bad) for bad in news_catalog.UNREACHABLE_HOSTS):
        result['china_warning'] = '该站点在中国大陆通常无法直接访问，部分网络下会读取失败。'
    return 200, result


def _reader(server):
    with server._news_reader_lock:
        if server._news_reader_closed:
            raise OSError('news_reader_closed')
        if server.news_reader is None:
            server.news_reader = NewsReader(server.news_reader_root, server.news_source,
                                            runtime=getattr(server, 'news_runtime', None))
            server.news_reader.runtime.start()
        return server.news_reader


def _params(query, keys):
    values = parse_qs(query, keep_blank_values=True, strict_parsing=True)
    if set(values) != set(keys) or any(len(rows) != 1 for rows in values.values()):
        raise ValueError('invalid_query')
    return {key: rows[0] for key, rows in values.items()}


def _valid_version(kind, version):
    if UPDATE_ID.fullmatch(version):
        return kind in ('latest', 'daily')
    if kind != 'daily':
        return False
    try:
        return date.fromisoformat(version).isoformat() == version
    except ValueError:
        return False


def _hot_document(handler, *, daily, embedded, event_id=None, kind=None, version=None):
    try:
        root = web_root() / 'workspace'
        if event_id is not None and version is None:
            if daily:
                exists = news_hot.story(handler.server.news_reader_root, event_id) is not None
            else:
                exists = event_id in json.loads((root / 'hot-story-data.json').read_bytes())['events']
            if not exists:
                return False
        name, mime = ASSETS['/news']
        marker = b'<html'
        if daily:
            marker += b' data-daily-hot'
        if embedded:
            marker += b' data-hot-embedded'
        if version is not None:
            marker += f' data-hot-kind="{kind}" data-hot-version="{version}"'.encode('ascii')
        if event_id is not None:
            # Daily IDs are validated and preview IDs are restricted to the bundled snapshot.
            marker += b' data-hot-event="' + escape(event_id).encode('utf-8') + b'"'
        handler.reply(200, (root / name).read_bytes().replace(b'<html ', marker + b' ', 1),
                      mime, csp=EMBEDDED_CSP if embedded else CSP)
    except (OSError, ValueError, KeyError, sqlite3.Error):
        handler.reject(503, 'hot_stories_unavailable')
    return True


def _hot_query(query):
    keys = set(parse_qs(query, keep_blank_values=True))
    values = _params(query, keys)
    embedded = 'embedded' in keys
    expected = {'embedded', 'view'} if embedded else set()
    if embedded and (values['embedded'] != '1' or values.get('view') != 'hot'):
        raise ValueError('invalid_query')
    if 'kind' in keys or 'version' in keys:
        expected.update(('kind', 'version'))
        if not _valid_version(values.get('kind'), values.get('version', '')):
            raise ValueError('invalid_version')
    elif not embedded:
        raise ValueError('invalid_query')
    if 'event' in keys:
        expected.add('event')
        if not EVENT_ID.fullmatch(values['event']):
            raise ValueError('invalid_event')
    if keys != expected:
        raise ValueError('invalid_query')
    return embedded, values


def _read_hot(server, route):
    # A GET can read a cold profile without admitting a worker or starting its scheduler.
    with server._news_reader_lock:
        if server._news_reader_closed:
            raise OSError('news_reader_closed')
        reader = server.news_reader
    root = server.news_reader_root
    if route == 'hot/schedule':
        if reader is None:
            return 200, news_hot.read_hot_schedule(root, datetime.now(news_hot.BEIJING))
        return 200, reader.runtime.hot_schedule_snapshot()
    if route == 'hot':
        if reader is None:
            return 200, {**daily_catalog(root, datetime.now(news_hot.BEIJING)),
                         'status': {'state': 'blocked', 'reason': 'reader_unavailable'}}
        with reader.runtime.lock:
            return 200, {**daily_catalog(root, reader.runtime.clock()), 'status': reader.runtime.hot_snapshot()}
    if route == 'hot/latest':
        latest = news_hot_live.latest(root)
        now = reader.runtime.clock() if reader is not None else datetime.now(news_hot.BEIJING)
        latest['last_attempt'] = _observed_receipt(latest['last_attempt'], reader)
        revision = reader.runtime.settings['revision'] if reader is not None else None
        try:
            previous_day = news_hot.last_nonempty_date(root)
        except (OSError, sqlite3.Error):
            # The live edition remains readable when only the daily archive is unavailable.
            previous_day = None
            latest['daily_archive_unavailable'] = True
        return 200, {**latest, 'today': now.astimezone(news_hot.BEIJING).date().isoformat(), 'settings_revision': revision,
                     'reader_id': reader_identity(root), 'last_nonempty_daily': previous_day}
    parts = route.split('/')
    if len(parts) == 3 and parts[1] in ('operations', 'runs'):
        if not UPDATE_ID.fullmatch(parts[2]):
            return 400, {'error': 'invalid_update_id'}
        lookup = news_hot_live.operation if parts[1] == 'operations' else news_hot_live.run
        receipt = _observed_receipt(lookup(root, parts[2]), reader)
        return (200, receipt) if receipt else (404, {'error': 'unknown_update'})
    if len(parts) in (4, 6) and parts[1] == 'editions':
        kind, version = parts[2:4]
        if not _valid_version(kind, version):
            return 400, {'error': 'invalid_version'}
        if len(parts) == 6 and (parts[4] != 'events' or not EVENT_ID.fullmatch(parts[5])):
            return 400, {'error': 'invalid_event'}
        if kind == 'latest':
            load = news_hot_live.edition
        else:
            load = news_hot_live.daily_edition if UPDATE_ID.fullmatch(version) else news_hot.edition
        edition = load(root, version)
        if edition is None:
            return 404, {'error': 'edition_unavailable'}
        if len(parts) == 4:
            return 200, {'edition': edition}
        story = next((item for item in edition['stories'] if item['id'] == parts[5]), None)
    else:
        event_id = route.removeprefix('hot/')
        story = news_hot.story(root, event_id) if EVENT_ID.fullmatch(event_id) else None
    return (200, {'story': story}) if story else (404, {'error': 'unknown_event'})


def _observed_receipt(receipt, reader):
    if receipt and receipt.get('state') == 'running' and (reader is None or reader.runtime.live_uncertain):
        return {**receipt, 'state': 'unconfirmed', 'reason': 'runtime_unavailable'}
    return receipt


def handle_get(handler, path):
    if path.path == '/favicon.ico':
        # The standalone page has no icon file; answer with an empty success so the browser stops logging a 404.
        handler.reply(204, b'', 'image/x-icon')
        return True
    if path.path == '/news':
        if path.query in ('', 'embedded=1'):
            return _hot_document(handler, daily=True, embedded=bool(path.query))
        try:
            embedded, values = _hot_query(path.query)
        except ValueError:
            handler.reject(400, 'invalid_query')
        else:
            if not _hot_document(handler, daily=True, embedded=embedded, event_id=values.get('event'),
                                 kind=values.get('kind'), version=values.get('version')):
                handler.reject(404, 'unknown_event')
        return True
    if path.path == '/hot':
        if path.query not in ('', 'embedded=1'):
            handler.reject(400, 'invalid_query')
            return True
        embedded = path.query == 'embedded=1'
        handler.send_response(302)
        handler.send_header('Location', '/news?embedded=1' if embedded else '/news')
        handler.send_header('Content-Length', '0')
        handler.send_header('Cache-Control', 'no-store')
        handler.send_header('Content-Security-Policy', EMBEDDED_CSP if embedded else CSP)
        handler.end_headers()
        return True
    if path.path.startswith('/hot/story/'):
        event_id = path.path.removeprefix('/hot/story/')
        daily = EVENT_ID.fullmatch(event_id) is not None
        return _hot_document(handler, daily=daily, embedded=path.query == 'embedded=1', event_id=event_id)
    if path.path in ASSETS:
        if path.query:
            handler.reject(400, 'invalid_query')
        else:
            name, mime = ASSETS[path.path]
            body = (web_root() / 'workspace' / name).read_bytes()
            handler.reply(200, body, mime, csp=CSP)
        return True
    route = path.path.removeprefix(PREFIX)
    if path.path.startswith(PREFIX) and (route == 'hot' or route.startswith('hot/')):
        if path.query:
            handler.reject(400, 'invalid_query')
            return True
        try:
            status, result = _read_hot(handler.server, route)
            handler.reply(status, result)
        except ConnectionError:
            pass
        except (ValueError, KeyError, OSError, sqlite3.Error):
            handler.reject(503, 'hot_stories_unavailable')
        return True
    if not path.path.startswith(PREFIX) or route not in {'settings', 'reader', 'article', 'research', 'research/latest', 'research-frame', 'catalog'}:
        return False
    try:
        reader = _reader(handler.server)
        if route == 'settings':
            _params(path.query, ())
            handler.reply(200, reader.runtime.envelope())
        elif route == 'reader':
            _params(path.query, ())
            handler.reply(200, reader.sample())
        elif route == 'catalog':
            _params(path.query, ())
            handler.reply(200, {'categories': news_catalog.categories(), 'sources': list(news_catalog.CATALOG)})
        elif route == 'article':
            params = _params(path.query, ('id', 'retry') if 'retry' in parse_qs(path.query) else ('id',))
            identity = params['id']
            if not re.fullmatch('[a-f0-9]{24}', identity):
                raise ValueError('invalid_article')
            if 'retry' in params and params['retry'] != '1':
                raise ValueError('invalid_retry')
            doc = reader.article(identity, retry=True) if 'retry' in params else reader.article(identity)
            handler.reply(200 if doc else 404, doc or {'error': 'unknown_article'})
        elif route == 'research/latest':
            _params(path.query, ())
            handler.reply(200, {'job': reader.jobs.latest()})
        elif route == 'research':
            job = reader.jobs.snapshot(_params(path.query, ('id',))['id'])
            handler.reply(200 if job else 404, job or {'error': 'unknown_job'})
        else:
            params = _params(path.query, ('job', 'name'))
            file = reader.jobs.frame_path(params['job'], params['name'])
            if file:
                handler.reply(200, file.read_bytes(), 'image/jpeg')
            else:
                handler.reject(404, 'unknown_frame')
    except ConnectionError:
        pass
    except (ValueError, TypeError):
        handler.reject(400, 'invalid_request')
    except OSError:
        handler.reject(503, 'news_reader_unavailable')
    return True


def handle_post(handler, path):
    route = path.path.removeprefix(PREFIX)
    if not path.path.startswith(PREFIX) or route not in {'settings', 'reader/refresh', 'hot/refresh', 'hot/schedule', 'research', 'translate', 'sections', 'source-test'}:
        return False
    if path.query:
        handler.reject(400, 'invalid_query')
        return True
    body = handler.read_json_body(max_bytes={'translate': 150000, 'sections': 60000, 'settings': 65536}.get(route, 2048), strict=True)
    try:
        if route == 'hot/refresh':
            if (not isinstance(body, dict) or set(body) not in ({'operation_id'}, {'operation_id', 'kind'})
                    or body.get('kind', 'latest') not in ('daily', 'latest')
                    or not isinstance(body['operation_id'], str) or not UPDATE_ID.fullmatch(body['operation_id'])):
                raise ValueError('invalid_operation_id')
            receipt = _reader(handler.server).runtime.request_hot_refresh(body['operation_id'], body.get('kind', 'latest'))
            status = {'running': 202, 'rejected': 409}.get(receipt['state'], 200)
            handler.reply(status, receipt)
            return True
        reader = _reader(handler.server)
        if route == 'hot/schedule':
            handler.reply(200, reader.runtime.save_hot_schedule(body))
        elif route == 'settings':
            handler.reply(200, reader.runtime.save_settings(body))
        elif route == 'reader/refresh':
            if body != {}:
                raise ValueError('invalid_body')
            handler.reply(200, reader.sample(refresh=True))
        elif route == 'sections':
            if not isinstance(body, dict) or set(body) not in ({'sections'}, {'restore'}) or body.get('restore', True) is not True:
                raise ValueError('invalid_body')
            handler.reply(200, reader.restore_sections() if 'restore' in body else reader.save_sections(body['sections']))
        elif route == 'source-test':
            if not isinstance(body, dict) or set(body) != {'url'} or not isinstance(body['url'], str) or len(body['url']) > 500:
                raise ValueError('invalid_body')
            status, result = _source_test(body['url'].strip())
            handler.reply(status, result)
        elif route == 'research':
            if (not isinstance(body, dict) or set(body) not in ({'query', 'topic'}, {'query', 'topic', 'capture_frames'})
                    or type(body.get('capture_frames', False)) is not bool):
                raise ValueError('invalid_body')
            handler.reply(202, reader.runtime.request_research(body['query'], body['topic'], capture_frames=body.get('capture_frames', False)))
        else:
            if (not isinstance(body, dict) or set(body) != {'texts', 'source', 'target'}
                    or body['source'] != 'en' or body['target'] != 'zh'
                    or not isinstance(body['texts'], list) or not 1 <= len(body['texts']) <= 32
                    or any(not isinstance(text, str) or len(text) > 6000 for text in body['texts'])
                    or sum(map(len, body['texts'])) > 20000):
                raise ValueError('invalid_body')
            from control_everything.workspace.news_translation import translate_texts
            handler.reply(200, {'translations': translate_texts(body['texts']), 'provider': 'local'})
    except ConnectionError:
        pass
    except SectionError as error:
        handler.reply(400, {'error': error.code})
    except RevisionConflict:
        if route == 'hot/schedule':
            handler.reply(409, {'error': 'revision_conflict', **reader.runtime.hot_schedule_snapshot()})
        else:
            handler.reply(409, {'error': 'revision_conflict', 'revision': reader.runtime.settings['revision'], **reader.runtime.envelope()})
    except NewsBusy:
        if route == 'hot/refresh':
            handler.reject(409, 'worker_busy')
        else:
            handler.reply(409, {**(reader.jobs.latest() or {}), 'error': 'worker_busy', 'runtime': reader.runtime.snapshot()})
    except NewsUnavailable as error:
        if route in ('hot/refresh', 'hot/schedule'):
            handler.reject(503, str(error))
        else:
            handler.reply(503, {'error': str(error), 'runtime': reader.runtime.snapshot()})
    except ValueError as error:
        if route == 'settings':
            field = str(error)
            handler.reply(400, {'error': 'invalid_request', 'field': field, 'message': '设置无效，请检查：' + field})
        else:
            handler.reject(400, 'invalid_request')
    except RuntimeError:
        if route == 'research':
            handler.reply(409, reader.jobs.latest())
        elif route == 'hot/refresh':
            handler.reject(503, 'hot_update_unavailable')
        else:
            handler.reject(503, 'local_translation_unavailable')
    except (OSError, ImportError, sqlite3.Error):
        error = {'translate': 'local_translation_unavailable', 'hot/refresh': 'hot_update_unavailable',
                 'hot/schedule': 'hot_schedule_unavailable'}
        handler.reject(503, error.get(route, 'news_browser_unavailable'))
    return True
