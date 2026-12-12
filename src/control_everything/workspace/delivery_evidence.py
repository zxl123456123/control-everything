"""Read one published delivery's requirement snapshot and its checked evidence."""

import json

from control_everything.input_validation import ProfileError
from control_everything.workspace.delivery_evidence_files import read_artifact


def _delivery(profile, task_id, delivery_id):
    with profile.store.connection() as connection:
        row = connection.execute(
            """SELECT d.material_json, s.id AS step_id, f.id AS flow_id,
                      json_extract(f.context_json, '$.input.brief.acceptance_text') AS requirements
                 FROM task_deliveries d
                 JOIN task_items t ON t.id=d.task_id AND t.origin='task'
                 JOIN automation_steps s ON s.id=d.source_key AND s.kind='verify'
                 JOIN automation_flows f ON f.id=s.flow_id AND f.task_id=d.task_id
                WHERE d.task_id=? AND d.id=? AND d.source='automation_verify'""",
            (task_id, delivery_id),
        ).fetchone()
    if row is None:
        raise ProfileError('delivery_not_found', status=404)
    material = json.loads(row['material_json'])
    receipt = material['receipt']
    if (material['verify_step_id'] != row['step_id'] or material['flow_id'] != row['flow_id']
            or (receipt.get('task_id'), receipt.get('flow_id'), receipt.get('step_id'))
            != (task_id, row['flow_id'], row['step_id'])):
        raise ProfileError('delivery_evidence_mismatch', status=409)
    directory = profile.data_dir / 'automation-verification' / row['flow_id'] / row['step_id']
    entries = {check['requirement']: check for check in receipt.get('evidence', [])}
    requirements = [line.strip() for line in (row['requirements'] or '').splitlines() if line.strip()]
    if not requirements:
        return directory, list(entries.values())
    checks = [entries.get(text, {
        'requirement': text, 'actual': '本次交付缺少这项要求的实测材料。', 'status': 'unverified',
    }) for text in requirements]
    return directory, checks


def delivery_evidence(profile, task_id, delivery_id):
    directory, checks = _delivery(profile, task_id, delivery_id)
    result = []
    for check in checks:
        row = {key: check[key] for key in ('requirement', 'actual', 'status')}
        row['kind'] = None
        if artifact := check.get('artifact'):
            try:
                read_artifact(directory, artifact)
            except ValueError:
                if row['status'] == 'passed':
                    row['status'] = 'unverified'
                row['actual'] = (check['actual'] + ' ' if row['status'] == 'failed' else '') + '本版证据缺失或内容已变化，请重新验证。'
            else:
                row['kind'] = artifact['kind']
        result.append(row)
    return {'delivery_id': delivery_id, 'checks': result}


def delivery_attachment(profile, task_id, delivery_id, index):
    directory, checks = _delivery(profile, task_id, delivery_id)
    if index >= len(checks) or not (artifact := checks[index].get('artifact')):
        raise ProfileError('delivery_evidence_missing', status=404)
    try:
        data = read_artifact(directory, artifact)
    except ValueError:
        raise ProfileError('delivery_evidence_missing', status=404) from None
    mime = 'image/png' if artifact['kind'] == 'screenshot' else 'text/plain; charset=utf-8'
    return data, mime
