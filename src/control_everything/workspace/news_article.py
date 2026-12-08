"""Plain-text reading for server-selected public news sources."""
from datetime import datetime, timezone
import hashlib
import http.client
import ipaddress
import json
from pathlib import Path
from queue import Empty, Queue
import re
import socket
import ssl
import threading
import time
from urllib.parse import unquote, urljoin, urlsplit

from .news_parse import article_id

HOSTS = {'google_ai': 'blog.google', 'openai': 'openai.com', 'huggingface': 'huggingface.co', 'qbitai': 'www.qbitai.com', 'aiera': 'aiera.com.cn', 'infoq_cn': 'www.infoq.cn', 'msr': 'www.microsoft.com'}
MAX_BYTES = 3 * 1024 * 1024
TIMEOUT = 12
FAILURE_RETRY_SECONDS = 60
IMAGE_EXTRACTION_VERSION = 2
_DECORATIVE_MEDIA = re.compile(r'(?:^|[-_./\s])(logo|icon|avatar|tracking|pixel|spacer)(?:[-_./\s]|$)', re.I)
_INFOQ_COVER_PATH = re.compile(r'/resource/image/[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{32}\.jpg')
PRUNE_XPATH = ['//script', '//style', '//noscript', '//nav', '//footer', '//form',
               '//iframe', '//*[@hidden]', '//*[@aria-hidden="true"]']


def _now():
    return datetime.now(timezone.utc).isoformat()


def _validate_url(url, host):
    try:
        parsed = urlsplit(url)
        if (not isinstance(url, str) or len(url) > 2048 or any(ord(c) <= 32 for c in url)
                or '\\' in url or parsed.scheme != 'https' or parsed.hostname != host
                or parsed.username is not None or parsed.password is not None
                or parsed.port not in (None, 443) or parsed.fragment):
            raise ValueError('unsupported_url')
        return parsed
    except (TypeError, ValueError):
        raise ValueError('unsupported_url') from None


def _public_addresses(host, timeout=4):
    resolved = Queue(maxsize=1)
    def resolve():
        try:
            resolved.put(socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM))
        except OSError as error:
            resolved.put(error)
    threading.Thread(target=resolve, daemon=True).start()
    try:
        addresses = resolved.get(timeout=timeout)
    except Empty:
        raise TimeoutError() from None
    if isinstance(addresses, OSError):
        raise addresses
    if not addresses or any(not ipaddress.ip_address(row[4][0]).is_global for row in addresses):
        raise ValueError('private_address')
    return addresses


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """Connect to a checked address while retaining hostname-based TLS verification."""
    def __init__(self, host, *, timeout, context, deadline=None):
        super().__init__(host, timeout=timeout, context=context)
        self.deadline = deadline

    def connect(self):
        deadline = time.monotonic() + self.timeout
        if self.deadline is not None:
            deadline = min(deadline, self.deadline)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError()
        last_error = None
        for family, kind, protocol, _, address in _public_addresses(self.host, remaining):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError()
            raw = socket.socket(family, kind, protocol)
            raw.settimeout(remaining)
            try:
                raw.connect(address)
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError()
                raw.settimeout(remaining)
                self.sock = self._context.wrap_socket(raw, server_hostname=self.host)
                return
            except OSError as error:
                raw.close()
                last_error = error
        raise last_error or OSError('connection_failed')


def _read_response(response, connection, deadline):
    if response.headers.get('Content-Encoding', 'identity').lower() not in ('', 'identity'):
        raise ValueError('encoding_unsupported')
    if response.headers.get_content_type() not in ('text/html', 'application/xhtml+xml'):
        raise ValueError('unsupported_content_type')
    length = response.headers.get('Content-Length')
    if length is not None and int(length) > MAX_BYTES:
        raise ValueError('oversize')
    data = bytearray()
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError()
        transport = connection.sock or getattr(getattr(getattr(response, 'fp', None), 'raw', None), '_sock', None)
        if transport:
            transport.settimeout(min(4, remaining))
        chunk = response.read1(min(65536, MAX_BYTES + 1 - len(data)))
        if time.monotonic() >= deadline:
            raise TimeoutError()
        if not chunk:
            return bytes(data)
        data.extend(chunk)
        if len(data) > MAX_BYTES:
            raise ValueError('oversize')


def _fetch_html(url, host, *, deadline=None):
    ceiling = time.monotonic() + TIMEOUT
    deadline = min(ceiling, deadline) if deadline is not None else ceiling
    for hop in range(4):
        parsed = _validate_url(url, host)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError()
        connection = _PinnedHTTPSConnection(host, timeout=min(4, remaining), context=ssl.create_default_context(),
                                             deadline=deadline)
        try:
            target = parsed.path or '/'
            if parsed.query:
                target += '?' + parsed.query
            connection.request('GET', target, headers={'User-Agent': 'MianbanWorkspace/1.0',
                                'Accept': 'text/html', 'Accept-Encoding': 'identity'})
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError()
            if transport := getattr(connection, 'sock', None):
                transport.settimeout(min(4, remaining))
            response = connection.getresponse()
            if time.monotonic() >= deadline:
                raise TimeoutError()
            if response.status in (301, 302, 303, 307, 308):
                location = response.getheader('Location')
                if not location or hop == 3 or '\\' in location or any(ord(c) <= 32 for c in location):
                    raise ValueError('redirect_rejected')
                url = urljoin(url, location)
                try:
                    _validate_url(url, host)
                except ValueError:
                    raise ValueError('redirect_rejected') from None
                continue
            if response.status != 200:
                raise ValueError('http_' + str(response.status))
            return _read_response(response, connection, deadline), url
        finally:
            connection.close()
    raise ValueError('redirect_rejected')


def _extract_tree(html, source_url, include_images=False):
    if len(html) > MAX_BYTES:
        raise ValueError('oversize')
    try:
        from trafilatura import bare_extraction
    except ImportError:
        raise ValueError('extractor_unavailable') from None
    article = bare_extraction(html, url=source_url, favor_precision=True,
                              include_comments=False, include_tables=True,
                              include_images=include_images, include_links=False,
                              include_formatting=True, with_metadata=False,
                              prune_xpath=PRUNE_XPATH)
    if article is None or article.body is None:
        raise ValueError('extraction_insufficient')
    return article.body


def extract_blocks(html, source_url):
    """Use the mature extractor, then expose text only rather than source HTML."""
    body = _extract_tree(html, source_url)
    blocks = []
    for node in body.iter():
        if node.tag not in ('p', 'head', 'item', 'cell', 'quote', 'code'):
            continue
        if any(parent.tag in ('p', 'head', 'item', 'cell', 'quote', 'code') for parent in node.iterancestors()):
            continue
        text = ''.join(node.itertext())
        text = text.replace('\r\n', '\n').replace('\r', '\n').strip('\n') if node.tag == 'code' else re.sub(r'\s+', ' ', text).strip()
        kind = {'head': {'h3': 'h3', 'h4': 'h4', 'h5': 'h4', 'h6': 'h4'}.get(node.get('rend'), 'h2'),
                'item': 'li', 'quote': 'quote', 'code': 'code'}.get(node.tag, 'p')
        if text.strip():
            blocks.append({'type': kind, 'text': text})
    if sum(len(row['text']) for row in blocks) < 350 or len(blocks) < 2:
        raise ValueError('extraction_insufficient')
    return blocks


def _image_url(value, source_url, *, infoq_cover=False):
    """Return source-owned HTTPS image URLs without making image requests."""
    if not isinstance(value, str) or not value or len(value) > 2048:
        return None
    if '\\' in value or any(ord(char) <= 32 for char in value):
        return None
    try:
        url = urljoin(source_url, value)
        parsed = urlsplit(url)
        source_host = urlsplit(source_url).hostname
        permitted = parsed.hostname == source_host and source_host in HOSTS.values()
        if (source_host == 'blog.google' and parsed.hostname == 'storage.googleapis.com'
                and parsed.path.startswith('/gweb-uniblog-publish-prod/images/')):
            permitted = True
        if (infoq_cover and source_host == 'www.infoq.cn' and parsed.hostname == 'static001.infoq.cn'
                and _INFOQ_COVER_PATH.fullmatch(parsed.path)):
            permitted = True
        if (len(url) > 2048 or not permitted or parsed.scheme != 'https' or parsed.username is not None
                or parsed.password is not None or parsed.port not in (None, 443)
                or parsed.fragment or not re.search(r'\.(?:avif|gif|jpe?g|png|webp)$', parsed.path, re.I)):
            return None
        return url
    except ValueError:
        return None


def cover_image_url(value, source_url):
    """Validate a publisher-owned cover candidate without loading the image."""
    if not isinstance(source_url, str):
        return None
    try:
        host = urlsplit(source_url).hostname
        if host not in HOSTS.values():
            return None
        _validate_url(source_url, host)
        url = _image_url(value, source_url, infoq_cover=True)
        if url and not _DECORATIVE_MEDIA.search(unquote(urlsplit(url).path)):
            return url
    except ValueError:
        pass
    return None


def article_cover(html, source_url):
    """Return the first eligible share image from the publisher's document head."""
    if len(html) > MAX_BYTES:
        return None
    try:
        from trafilatura.utils import load_html
    except ImportError:
        return None
    tree = load_html(html)
    if tree is None:
        return None
    fields = (
        './head/meta[@property="og:image" or @property="og:image:secure_url"]/@content',
        './head/meta[@name="twitter:image" or @property="twitter:image"]/@content',
    )
    for selector in fields:
        for value in tree.xpath(selector):
            if url := cover_image_url(value, source_url):
                return url
    return None


def _image_candidates(node, source_url):
    candidates = []
    for attr in ('data-src', 'src'):
        if url := _image_url(node.get(attr), source_url):
            candidates.append((0, url))
    for attr in ('data-srcset', 'srcset'):
        for part in node.get(attr, '').split(','):
            fields = part.split()
            if len(fields) == 2 and re.fullmatch(r'[1-9]\d*w', fields[1]):
                if url := _image_url(fields[0], source_url):
                    candidates.append((int(fields[1][:-1]), url))
    return candidates


def extract_images(html, source_url):
    """Keep article images selected by Trafilatura and enrich from their source nodes."""
    body = _extract_tree(html, source_url, include_images=True)
    from trafilatura.utils import load_html
    tree = load_html(html)
    if tree is None:
        return []
    originals = {}
    for node in tree.iter('img'):
        for _, url in _image_candidates(node, source_url):
            originals.setdefault(url, node)
    og_images = {_image_url(node.get('content'), source_url)
                 for node in tree.xpath('//meta[@property="og:image"]')}
    images, seen = [], set()
    for graphic in body.iter('graphic'):
        source = _image_url(graphic.get('src'), source_url)
        if not source:
            continue
        node = originals.get(source)
        if node is None:
            continue
        lineage = [node, *node.iterancestors()]
        if any(parent.tag in ('nav', 'header', 'footer', 'aside', 'form')
               or parent.get('hidden') is not None or parent.get('aria-hidden') == 'true'
               or re.search(r'(?:display\s*:\s*none|visibility\s*:\s*hidden)', parent.get('style', ''), re.I)
               for parent in lineage):
            continue
        decorative = ' '.join([node.get('class', ''), node.get('id', ''), urlsplit(source).path])
        if _DECORATIVE_MEDIA.search(decorative):
            continue
        if any(re.fullmatch(r'\d+(?:px)?', node.get(attr, ''))
               and int(node.get(attr).removesuffix('px')) < 80 for attr in ('width', 'height')):
            continue
        candidates = _image_candidates(node, source_url)
        wide = [row for row in candidates if row[0] >= 1200]
        url = min(wide)[1] if wide else max(candidates, key=lambda row: row[0])[1]
        if url in seen:
            continue
        seen.add(url)
        figures = node.xpath('ancestor::figure[1]//figcaption')
        caption = ' '.join(''.join(part.itertext()) for part in figures)
        context = ' '.join(parent.get('class', '') for parent in lineage[:6])
        is_cover = source in og_images or re.search(r'(?:^|[-_\s])hero(?:[-_\s]|$)', context)
        images.append({'url': url, 'alt': re.sub(r'\s+', ' ', node.get('alt', '')).strip(),
                       'caption': re.sub(r'\s+', ' ', caption).strip(),
                       'kind': 'cover' if is_cover else 'body'})
    return images


def read_article_cache(item, cache_root):
    cache = Path(cache_root) / (item['id'] + '.json')
    identity = item['id']
    legacy = item.get('legacy_id')
    if not cache.is_file() and isinstance(legacy, str) and re.fullmatch('[a-f0-9]{24}', legacy):
        identity = legacy
        cache = cache.with_name(legacy + '.json')
    if cache.is_file():
        saved = json.loads(cache.read_text(encoding='utf-8'))
        if isinstance(saved, dict) and saved.get('source_url') == item['url'] and saved.get('id') == identity:
            return {**saved, 'id': item['id']}, cache
    return None, cache


def _article_url(item):
    if not isinstance(item, dict) or not re.fullmatch('[a-f0-9]{24}', str(item.get('id', ''))):
        raise ValueError('invalid_item')
    source_url = item.get('url', '')
    if not isinstance(source_url, str):
        raise ValueError('invalid_item')
    expected = article_id(str(item.get('source_id')), source_url)
    if item['id'] != expected or not isinstance(item.get('title'), str):
        raise ValueError('invalid_item')
    return source_url


def _cover_entry(url):
    return [{'url': url, 'alt': '', 'caption': '', 'kind': 'cover'}] if url else []


def _article_images(html, source_url, publisher_host):
    try:
        images = extract_images(html, source_url)
    except ValueError:
        images = []
    if images or not publisher_host or urlsplit(source_url).hostname != publisher_host:
        return images
    return _cover_entry(article_cover(html, source_url))


def _fresh(attempted_at):
    try:
        age = (datetime.fromisoformat(_now()) - datetime.fromisoformat(attempted_at)).total_seconds()
    except (TypeError, ValueError):
        return False
    return 0 <= age < FAILURE_RETRY_SECONDS


def load_article_cover(item, cache_root, host, *, retry=False, commit_cache=None):
    """Retrieve an optional image without replacing the publisher's RSS body."""
    if host not in HOSTS.values():
        return []
    try:
        source_url = _article_url(item)
        _validate_url(source_url, host)
        saved, cache = read_article_cache(item, cache_root)
        saved = saved or {}
        cached_images = saved.get('images')
        cached_images = [image for image in cached_images if isinstance(image, dict)] if isinstance(cached_images, list) else []
        for image in cached_images:
            if url := cover_image_url(image.get('url'), source_url):
                return [{**image, 'url': url, 'kind': 'cover'}]
        if commit_cache is None or not retry and _fresh(saved.get('cover_checked_at')):
            return []
        cached_html = cache.with_suffix('.html')
        if cached_html.is_file():
            resolved_url = saved.get('resolved_url', source_url)
            _validate_url(resolved_url, host)
            cover = article_cover(cached_html.read_bytes(), resolved_url)
        else:
            if not retry and _fresh(saved.get('cover_checked_at', saved.get('fetched_at'))):
                return []
            try:
                html, resolved_url = _fetch_html(source_url, host)
                cover = article_cover(html, resolved_url)
            except (OSError, ValueError, http.client.HTTPException):
                cover = None
        images = _cover_entry(cover)
        result = saved or {
            'id': item['id'], 'source_url': source_url, 'title': item['title'],
            'blocks': item.get('body_blocks', []), 'content_kind': 'summary',
            'reason': None, 'fetched_at': item['fetched_at'], 'feed_content': True, 'cover_only': True,
        }
        result = {**result, 'cover_checked_at': _now(), 'images': [*cached_images, *images]}
        return images if commit_cache(item['id'], (json.dumps(result, ensure_ascii=False) + '\n').encode('utf-8'), None) else []
    except (OSError, ValueError):
        return []


def load_article(item, cache_root, *, retry=False, source_alias=None, commit_cache):
    """Accept a server-selected feed item, never a user-submitted URL parameter."""
    source_url = _article_url(item)
    publisher_host = HOSTS.get(source_alias or item.get('source_id'))
    cover_host = None if item.get('images') else publisher_host
    summary = item.get('summary')
    summary_blocks = [{'type': 'p', 'text': summary}] if isinstance(summary, str) and summary else []
    feed_blocks = [{'type': 'p', 'text': text} for text in item.get('feed_content', '').split('\n\n') if text.strip()]
    fallback_blocks = feed_blocks or summary_blocks
    saved, cache = read_article_cache(item, cache_root)
    if saved is not None and not saved.get('cover_only'):
        # Feed metadata can change without changing the source URL or article ID.
        current = {**saved, 'title': item['title'], 'feed_fetched_at': item.get('fetched_at')}
        if saved.get('content_kind') == 'full_text':
            html_cache = cache.with_suffix('.html')
            if saved.get('images_version') != IMAGE_EXTRACTION_VERSION and html_cache.is_file():
                try:
                    current['images'] = saved.get('images') or _article_images(
                        html_cache.read_bytes(), saved.get('resolved_url', source_url), cover_host)
                    current['images_version'] = IMAGE_EXTRACTION_VERSION
                    if cache.stem == item['id'] and not commit_cache(
                            item['id'], (json.dumps(current, ensure_ascii=False) + '\n').encode('utf-8'), None):
                        return {**current, 'reason': 'reader_closed'}
                except (OSError, ValueError):
                    pass
            return current
        if not retry and (saved.get('reason') == 'unsupported_source' and item.get('source_id') != 'hn'
                          or saved.get('reason') != 'unsupported_source' and _fresh(saved.get('fetched_at'))):
            # Keep the attempt time; a new feed sample must not extend the cooldown.
            return {**current, 'blocks': fallback_blocks, 'feed_content': bool(feed_blocks),
                    'feed_content_truncated': item.get('feed_content_truncated', False)}
    result = {'id': item['id'], 'title': item['title'],
              'blocks': fallback_blocks, 'feed_content': bool(feed_blocks),
              'feed_content_truncated': item.get('feed_content_truncated', False),
              'images': [], 'content_kind': 'summary', 'reason': None,
              'source_url': source_url, 'fetched_at': _now()}
    host = publisher_host
    if item.get('source_id') == 'hn':
        host = urlsplit(source_url).hostname
    html_candidate = None
    try:
        if host is None:
            raise ValueError('unsupported_source')
        _validate_url(source_url, host)
        html, resolved_url = _fetch_html(source_url, host)
        result['images'] = _article_images(html, resolved_url, cover_host)
        result['images_version'] = IMAGE_EXTRACTION_VERSION
        result['blocks'] = extract_blocks(html, resolved_url)
        result['content_kind'] = 'full_text'
        result['resolved_url'] = resolved_url
        result['html_sha256'] = hashlib.sha256(html).hexdigest()
        html_candidate = html
    except TimeoutError:
        result['reason'] = 'timeout'
    except (OSError, http.client.HTTPException):
        result['reason'] = 'network_error'
    except ValueError as error:
        known = {'unsupported_source', 'unsupported_url', 'private_address', 'redirect_rejected',
                 'oversize', 'encoding_unsupported', 'unsupported_content_type',
                 'extraction_insufficient', 'extractor_unavailable'}
        result['reason'] = str(error) if str(error) in known or re.fullmatch(r'http_\d{3}', str(error)) else 'extraction_failed'
    result['fetched_at'] = _now()
    result['feed_fetched_at'] = item.get('fetched_at')
    if not commit_cache(item['id'], (json.dumps(result, ensure_ascii=False, indent=2) + '\n').encode('utf-8'), html_candidate):
        return {**result, 'blocks': summary_blocks, 'images': [], 'content_kind': 'summary', 'reason': 'reader_closed'}
    return result
