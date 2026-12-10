"""Local item comparison controls and identified preview windows."""

from html import escape
import re
from string import Template
from urllib.parse import parse_qs, urlsplit

from control_everything.http.workbench_remote import local_control_allowed
from control_everything.input_validation import ProfileError
from control_everything.integrations.workbench_runtime import WorkbenchUnavailable
from control_everything.paths import web_root
from control_everything.sessions.source import canonical_uuid
from control_everything.workspace.store import WorkspaceError


API = re.compile(r'/api/workspace/tasks/([^/]+)/candidates(?:/(selection|feedback|([AB])/start))?\Z')
PREVIEW = re.compile(r'/candidate-preview/([^/]+)/([AB])\Z')
STATUS = re.compile(r'/api/workspace/tasks/([^/]+)/candidates/([AB])/preview-status\Z')
DOCUMENT = web_root() / 'workspace' / 'task-candidate-preview.html'


def _preview(handler, path, title, slot, pages):
    port = urlsplit(handler.server.local_origin).port
    pages = [page for page in pages if page['port'] != port]
    query = parse_qs(path.query, keep_blank_values=True)
    if path.query and (set(query) != {'port'} or len(query['port']) != 1):
        raise ValueError('invalid_query')
    selected = next((page for page in pages if query.get('port') == [str(page['port'])]), None)
    if not query and len(pages) == 1:
        selected = pages[0]
    links = ''.join(f'<li><a href="?port={page["port"]}">{escape(page["title"] or "页面")} · '
                    f'{page["port"]}</a></li>' for page in pages)
    origin = selected['origin'] if selected else None
    blocked = selected and selected.get('embeddingRestricted')
    body = Template(DOCUMENT.read_text(encoding='utf-8')).substitute(
        title=escape(title), slot=slot, origin=escape(origin or ''), external='' if selected else 'hidden',
        frame=f'src="{escape(origin)}"' if selected and not blocked else 'hidden',
        restricted='' if blocked else 'hidden', chooser='' if pages and not selected else 'hidden',
        empty='hidden' if pages else '', services=links)
    frame = origin or "'none'"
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
            pages = service.adapter.candidate_pages(directory, scope, exclude_port=urlsplit(handler.server.local_origin).port)
            title, current_dir, current_scope = service.preview_target(task_id, slot)
            if current_dir != directory or current_scope != scope:
                raise WorkbenchUnavailable('candidate_binding_changed')
            if status:
                handler.reply(200, {'ready': any(not page.get('embeddingRestricted') for page in pages)})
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
