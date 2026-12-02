"""Bounded local reads of explicitly indexed Markdown task materials."""

from collections import Counter
import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import re
import stat

from control_everything.input_validation import ProfileError
from control_everything.integrations.workbench_runtime import MAX_MESSAGE, WorkbenchUnavailable, safe_path

INDEX_NAME = '.workspace-markdown-tasks.json'
DOCUMENT_LIMIT = 10 * 1024 * 1024


def _text(value):
    return isinstance(value, str) and bool(value.strip()) and all(ord(ch) >= 32 for ch in value)


def _relative(value, *, markdown=True):
    if not _text(value) or len(value) > 4096 or any(ch in value for ch in '\\:<>"|?*'):
        return False
    for part in value.split('/'):
        if (not part or part.endswith(('.', ' ')) or PureWindowsPath(part).is_reserved()
                or part.casefold() == '.git'):
            return False
    return not markdown or Path(value).suffix.lower() in {'.md', '.markdown', '.mdx'}


def _read_file(root, relative, limit, missing):
    try:
        path = safe_path(root / relative)
        before = path.lstat()
        if not (path.is_relative_to(root) and stat.S_ISREG(before.st_mode) and before.st_nlink == 1):
            raise ProfileError('material_forbidden', status=403)
        flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
        with os.fdopen(os.open(path, flags), 'rb') as stream:
            opened = os.fstat(stream.fileno())
            if not os.path.samestat(before, opened) or not stat.S_ISREG(opened.st_mode):
                raise ProfileError('material_scope_changed', status=409)
            if opened.st_size > limit:
                raise ProfileError('material_too_large', status=413)
            raw = stream.read(limit + 1)
            if len(raw) > limit:
                raise ProfileError('material_too_large', status=413)
            after = safe_path(root / relative).lstat()
            if (not os.path.samestat(after, opened) or after.st_nlink != 1 or len(raw) != after.st_size
                    or after.st_mtime_ns != opened.st_mtime_ns):
                raise ProfileError('material_scope_changed', status=409)
            return raw
    except (FileNotFoundError, NotADirectoryError):
        raise ProfileError(missing, status=409 if missing == 'task_index_changed' else 404) from None
    except (OSError, WorkbenchUnavailable, UnicodeError):
        raise ProfileError('material_forbidden', status=403) from None


def _unique_keys(pairs):
    result = {}
    for name, value in pairs:
        if name in result:
            raise ValueError('duplicate JSON key')
        result[name] = value
    return result


def _unique_rows(rows, location, diagnostics):
    if not isinstance(rows, list):
        diagnostics.append(f'{location} 应为数组')
        return
    ids = Counter(row['id'] for row in rows if isinstance(row, dict) and _text(row.get('id')))
    for index, row in enumerate(rows):
        name = f'{location}[{index}]'
        if not isinstance(row, dict) or not _text(row.get('id')) or ids[row['id']] != 1:
            diagnostics.append(f'{name} 缺少有效的唯一 ID')
        else:
            yield row, name


def _materials(rows, steps, location, diagnostics):
    materials, locations = {}, {}
    for row, name in _unique_rows(rows, location, diagnostics):
        if (not _text(row.get('stepId')) or row['stepId'] not in steps or not _relative(row.get('path'))
                or not _text(row.get('role')) or any(key in row and not _text(row[key])
                                                    for key in ('version', 'verdict', 'reviewOf'))
                or ('sha256' in row and not (isinstance(row['sha256'], str) and re.fullmatch('[a-fA-F0-9]{64}', row['sha256'])))
                or ('evidencePath' in row and not _relative(row['evidencePath'], markdown=False))):
            diagnostics.append(f'{name} 的步骤、材料字段或相对路径无效')
            continue
        keys = ('id', 'stepId', 'role', 'path', 'version', 'reviewOf', 'verdict', 'sha256', 'evidencePath')
        materials[row['id']] = {key: row[key] for key in keys if key in row}
        locations[row['id']] = name
    # Each review has at most one target. Memoize chains so a long review history stays linear.
    resolved = {}
    for identity in materials:
        chain = set()
        target = identity
        while target in materials and target not in resolved and target not in chain:
            chain.add(target)
            target = materials[target].get('reviewOf')
        valid = target is None or resolved.get(target, False)
        for member in chain:
            resolved[member] = valid
            if not valid:
                diagnostics.append(f'{locations[member]}.reviewOf 引用了无效材料或形成循环')
    return [row for key, row in materials.items() if resolved[key]]


def _index(raw, digest):
    try:
        index = json.loads(raw.decode('utf-8-sig'), object_pairs_hook=_unique_keys)
    except (ValueError, RecursionError):
        raise ProfileError('task_index_invalid', status=422) from None
    if not isinstance(index, dict) or type(index.get('schemaVersion')) is not int:
        raise ProfileError('task_index_invalid', status=422)
    if index['schemaVersion'] != 1:
        raise ProfileError('task_index_unsupported', status=422)
    if not isinstance(index.get('tasks'), list):
        raise ProfileError('task_index_invalid', status=422)
    tasks, diagnostics = [], []
    for row, name in _unique_rows(index['tasks'], 'tasks', diagnostics):
        if (not _text(row.get('title')) or not _text(row.get('processKind')) or not _relative(row.get('entryPath'))
                or not isinstance(row.get('steps'), list) or not isinstance(row.get('materials'), list)):
            diagnostics.append(f'{name} 的任务字段或入口路径无效')
            continue
        steps = {}
        for step, step_name in _unique_rows(row['steps'], name + '.steps', diagnostics):
            if (not _text(step.get('stage')) or type(step.get('attempt')) is not int or step['attempt'] < 1
                    or ('label' in step and not _text(step['label']))):
                diagnostics.append(f'{step_name} 的阶段或轮次无效')
                continue
            steps[step['id']] = {key: step[key] for key in ('id', 'stage', 'attempt', 'label') if key in step}
        task = {key: row[key] for key in ('id', 'title', 'processKind', 'entryPath')}
        if 'currentStepId' in row:
            if _text(row['currentStepId']) and row['currentStepId'] in steps:
                task['currentStepId'] = row['currentStepId']
            else:
                diagnostics.append(f'{name}.currentStepId 引用了无效步骤')
        task['steps'] = list(steps.values())
        task['materials'] = _materials(row['materials'], steps, name + '.materials', diagnostics)
        tasks.append(task)
    return {'tasks': tasks, 'indexDigest': digest, 'diagnostics': diagnostics}


def confirm_material_index(root, digest):
    current = _read_file(root, INDEX_NAME, MAX_MESSAGE, 'task_index_changed')
    if hashlib.sha256(current).hexdigest() != digest:
        raise ProfileError('task_index_changed', status=409)


def query_materials(root, request):
    raw = _read_file(root, INDEX_NAME, MAX_MESSAGE, 'task_index_missing')
    digest = hashlib.sha256(raw).hexdigest()
    if 'index_digest' in request and digest != request['index_digest']:
        raise ProfileError('task_index_changed', status=409)
    index = _index(raw, digest)
    if 'material_id' not in request:
        return index
    material = next((item for task in index['tasks'] if task['id'] == request['task_id']
                     for item in task['materials'] if item['id'] == request['material_id']), None)
    if material is None:
        raise ProfileError('material_missing', status=404)
    content = _read_file(root, material['path'], DOCUMENT_LIMIT, 'material_missing')
    try:
        text = content.decode('utf-8')
    except UnicodeDecodeError:
        raise ProfileError('material_encoding_unsupported', status=422) from None
    return {'text': text, 'sha256': hashlib.sha256(content).hexdigest(), 'indexDigest': index['indexDigest'],
            'relativePath': material['path']}
