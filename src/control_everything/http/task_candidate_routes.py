"""Local item comparison controls and identified preview windows."""

from html import escape
import re
from string import Template
from urllib.parse import parse_qs, urlencode, urlsplit

from control_everything.http.workbench_remote import local_control_allowed
from control_everything.input_validation import ProfileError
from control_everything.integrations.workbench_runtime import WorkbenchUnavailable
from control_everything.paths import web_root
from control_everything.sessions.source import canonical_uuid
from control_everything.workspace.store import WorkspaceError


API = re.compile(r'/api/workspace/tasks/([^/]+)/candidates(?:/(selection|feedback|feedback/status|([AB])/start))?\Z')
PREVIEW = re.compile(r'/candidate-preview/([^/]+)/([AB])\Z')
STATUS = re.compile(r'/api/workspace/tasks/([^/]+)/candidates/([AB])/preview-status\Z')
DOCUMENT = web_root() / 'workspace' / 'task-candidate-preview.html'


def _external_reason(page):
    if page.get('embeddingRestricted'):
        return '此页面禁止嵌入当前工作台。'
    # Browsers discard literal IPv6 hosts in frame-src. Keep the frame allowlist exact.
    if urlsplit(page['origin']).hostname == '::1':
        return '浏览器无法在此预览窗口内显示 IPv6 地址。'
    return ''


def _preview(handler, path, title, slot, pages):
    port = urlsplit(handler.server.local_origin).port
    pages = [page for page in pages if page['port'] != port]
    query = parse_qs(path.query, keep_blank_values=True)
    matches = pages
    if path.query:
        if set(query) == {'service'} and len(query['service']) == 1:
            matches = [page for page in pages if page['origin'] == query['service'][0]]
        elif set(query) == {'port'} and len(query['port']) == 1:
            matches = [page for page in pages if str(page['port']) == query['port'][0]]
        else:
            raise ValueError('invalid_query')
    selected = matches[0] if len(matches) == 1 else None
    links = ''.join(
        f'<li><a href="?{urlencode({"service": page["origin"]})}">{escape(page["title"] or "页面")}'
        f' · {escape(page["origin"])}</a>{" · 仅可外部打开" if _external_reason(page) else ""}</li>'
        for page in pages)
    origin = selected['origin'] if selected else None
    reason = _external_reason(selected) if selected else ''
    embedded = origin if not reason else None
    body = Template(DOCUMENT.read_text(encoding='utf-8')).substitute(
        title=escape(title), slot=slot, origin=escape(origin or ''), external='' if selected else 'hidden',
        frame=f'src="{escape(embedded)}"' if embedded else 'hidden',
        restricted='' if reason else 'hidden', reason=reason, chooser='' if pages and not selected else 'hidden',
        switch='' if selected and len(pages) > 1 else 'hidden', list_path=escape(path.path),
        empty='hidden' if pages else '', services=links)
    frame = embedded or "'none'"
    handler.reply(200, body.encode(), 'text/html; charset=utf-8',
                  csp=f"default-src 'none'; style-src 'unsafe-inline'; frame-src {frame}; "
                      "frame-ancestors 'none'; base-uri 'none'; form-action 'none'")


def handle(handler, path, *, write=False):
    match = API.fullmatch(path.path)
    preview = PREVIEW.fullmatch(path.path)
    status = STATUS.fullmatch(path.path)
    if not (match or preview or status):
        return False
    if not local_control_allowed(handler, write=write):
        handler.reject(403, 'local_control_required')
        return True
    if not handler.server.workspace or handler.profile() is None:
        handler.reject(503, 'workspace_unavailable')
        return True
    service = handler.server.workspace.task_candidates
    try:
        task_id = canonical_uuid((match or preview or status)[1])
        if status and path.query:
            handler.reject(400, 'invalid_query')
        elif (preview or status) and not write:
            slot = (preview or status)[2]
            title, directory, scope = service.preview_target(task_id, slot)
            if service.adapter is None:
                raise WorkbenchUnavailable()
            pages = service.adapter.candidate_pages(directory, scope, studio_origin=handler.server.local_origin)
            title, current_dir, current_scope = service.preview_target(task_id, slot)
            if current_dir != directory or current_scope != scope:
                raise WorkbenchUnavailable('candidate_binding_changed')
            if status:
                ready = any(not _external_reason(page) for page in pages)
                handler.reply(200, {'ready': ready, 'externalOnly': bool(pages) and not ready})
            else:
                _preview(handler, path, title, slot, pages)
        elif preview or status or not write and match[2]:
            handler.reject(405, 'method_not_allowed')
        elif path.query:
            handler.reject(400, 'invalid_query')
        elif not write:
            handler.reply(200, service.get(task_id))
        else:
            body = handler.read_json_body(max_bytes=65536, strict=True)
            if not match[2]:
                result = service.create(task_id, body)
            elif match[3]:
                if body != {}:
                    raise ValueError('invalid_request')
                result = service.start(task_id, match[3])
            elif match[2] == 'selection':
                result = service.select(task_id, body)
            elif match[2] == 'feedback/status':
                result = service.feedback_status(task_id, body)
            else:
                result = service.feedback(task_id, body)
            handler.reply(200, result)
    except WorkbenchUnavailable as error:
        if preview and not write:
            _preview(handler, path, '工作树预览暂不可用', preview[2], [])
        else:
            handler.reject(503, error.code)
    except (ProfileError, WorkspaceError) as error:
        handler.profile_error(error)
    except (UnicodeError, TypeError, ValueError):
        handler.reject(400, 'invalid_request')
    return True
