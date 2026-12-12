"""Read the bounded evidence files declared by one verification step."""

from collections import Counter
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path, PureWindowsPath
import re
import stat
import struct
import zlib

from PIL import Image

MAX_CHECKS = 32
TEXT_LIMIT = 128 * 1024
PNG_LIMIT = 4 * 1024 * 1024
PNG_PIXEL_LIMIT = 8192 * 4096
MISSING_EVIDENCE = '本次交付缺少可核对的证据。'
_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.(png|txt)\Z')


def _unlinked(path):
    for part in (path, *path.parents):
        if part.is_symlink() or part.is_junction():
            raise ValueError('linked_evidence')
    return path


def _read_file(output_dir, name, limit):
    path = Path(output_dir).absolute() / 'evidence' / name
    flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    try:
        before = _unlinked(path).lstat()
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or not 0 < before.st_size <= limit:
            raise ValueError('invalid_evidence_file')
        with os.fdopen(os.open(path, flags), 'rb') as stream:
            opened = os.fstat(stream.fileno())
            if not os.path.samestat(before, opened):
                raise ValueError('evidence_changed')
            data = stream.read(limit + 1)
            after = _unlinked(path).lstat()
            if (not os.path.samestat(after, opened) or after.st_nlink != 1 or len(data) != after.st_size
                    or len(data) > limit or opened.st_mtime_ns != after.st_mtime_ns):
                raise ValueError('evidence_changed')
    except OSError:
        raise ValueError('evidence_unavailable') from None
    return data


def _artifact(output_dir, name):
    if not isinstance(name, str) or not _NAME.fullmatch(name) or PureWindowsPath(name).is_reserved():
        raise ValueError('invalid_evidence_name')
    if name.endswith('.png'):
        kind = 'screenshot'
        data = _read_file(output_dir, name, PNG_LIMIT)
        if not _complete_png(data):
            raise ValueError('invalid_evidence_png')
        try:
            with Image.open(BytesIO(data), formats=('PNG',)) as screenshot:
                if screenshot.width * screenshot.height > PNG_PIXEL_LIMIT:
                    raise ValueError('evidence_png_too_large')
                screenshot.load()
        except (OSError, EOFError, IndexError, SyntaxError, struct.error, zlib.error, Image.DecompressionBombError):
            raise ValueError('invalid_evidence_png') from None
    else:
        kind = 'record'
        data = _read_file(output_dir, name, TEXT_LIMIT)
        if b'\x00' in data or not data.decode('utf-8').strip():
            raise ValueError('invalid_evidence_text')
    return data, {'file': name, 'kind': kind, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()}


def _complete_png(data):
    if not data.startswith(b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR'):
        return False
    offset = 8
    pixels = False
    view = memoryview(data)
    while offset + 12 <= len(view):
        size = int.from_bytes(view[offset:offset + 4], 'big')
        kind = view[offset + 4:offset + 8]
        end = offset + 8 + size
        if end + 4 > len(view) or zlib.crc32(view[offset + 4:end]) != int.from_bytes(view[end:end + 4], 'big'):
            return False
        if kind == b'IHDR':
            if size != 13:
                return False
            compression, _, interlace = view[end - 3:end]
            if compression != 0 or interlace not in (0, 1):
                return False
        offset = end + 4
        if kind == b'IDAT' and size:
            pixels = True
        if kind == b'IEND':
            return pixels and not size and offset == len(view)
    return False


def read_artifact(output_dir, artifact):
    """Return only bytes matching the attachment identity frozen in the delivery."""
    if not isinstance(artifact, dict) or type(artifact.get('bytes')) is not int:
        raise ValueError('invalid_evidence_identity')
    data, identity = _artifact(output_dir, artifact.get('file'))
    if identity != artifact:
        raise ValueError('evidence_changed')
    return data


def _label(value, limit):
    if isinstance(value, str) and 0 < len(value.strip()) <= limit:
        value = value.strip()
        if '\0' not in value and not re.search(r'[\ud800-\udfff]', value):
            return value
    return ''


def collect_evidence(output_dir, step_id):
    """Snapshot independent checks without changing the fixed command's outcome."""
    try:
        manifest = json.loads(_read_file(output_dir, 'evidence.json', TEXT_LIMIT).decode('utf-8-sig'))
    except (ValueError, RecursionError):
        return []
    if not isinstance(manifest, dict) or manifest.get('step_id') != step_id:
        return []
    checks = manifest.get('checks')
    if not isinstance(checks, list) or len(checks) > MAX_CHECKS:
        return []
    names = Counter(_label(row.get('requirement'), 1000) for row in checks if isinstance(row, dict))
    result = []
    for row in checks:
        if not isinstance(row, dict):
            continue
        name = _label(row.get('requirement'), 1000)
        actual = _label(row.get('actual'), 2000)
        status = row.get('status')
        if not name or names[name] != 1 or not actual or status not in ('passed', 'failed', 'unverified'):
            continue
        check = {'requirement': name, 'actual': actual, 'status': status}
        if 'file' in row:
            try:
                _, check['artifact'] = _artifact(output_dir, row['file'])
            except ValueError:
                pass
        if status == 'passed' and 'artifact' not in check:
            check.update(status='unverified', actual=MISSING_EVIDENCE)
        result.append(check)
    return result
