"""Read task ownership in the caller's transaction and project public automation records."""

import json


def automation_control_state(db, task_id):
    """Match the active-task index and the existing native/legacy execution slots."""
    row = db.execute(
        """SELECT f.id, f.status, f.phase, d.id AS delivery_id,
                  EXISTS(SELECT 1 FROM task_native_runs WHERE task_id=i.id AND active_slot=1)
                  OR EXISTS(SELECT 1 FROM agent_runs WHERE task_id=i.id
                            AND status IN ('claimed','running','waiting_review'))
                  OR EXISTS(SELECT 1 FROM task_dispatches WHERE task_id=i.id AND delivery_mode='auto'
                            AND run_id IS NULL AND delivery_state IN ('previewed','sent','delivered')) AS occupied
           FROM task_items i
           LEFT JOIN automation_flows f ON f.task_id=i.id AND f.status NOT IN ('completed','failed','cancelled')
           LEFT JOIN task_deliveries d ON d.task_id=i.id AND d.id=i.current_delivery_id
                  AND d.source='automation_verify'
                  AND d.id=json_extract(f.attention_json,'$.delivery_id')
           WHERE i.id=?""", (task_id,)
    ).fetchone()
    if not row:
        return {'occupied': False, 'managed': False, 'frozen': False, 'delivery_id': None}
    return {'occupied': bool(row['occupied']), 'managed': row['id'] is not None,
            'frozen': row['status'] == 'awaiting_acceptance' or row['phase'] == 'integration',
            'delivery_id': row['delivery_id']}


def _fields(record, fields):
    return {key: record[key] for key in fields if key in record}


def public_review(row, audience='workspace'):
    """Manual review evidence is an array of user-entered strings."""
    if row is None:
        return None
    record = dict(row)
    result = _fields(record, ('id', 'task_id', 'run_id', 'verdict', 'reason', 'created_at',
                              'delivery_id', 'native_run_id'))
    evidence = record.get('evidence')
    if 'evidence_json' in record:
        evidence = json.loads(record['evidence_json'] or '[]')
    if isinstance(evidence, dict):
        result['evidence'] = _fields(evidence, ('flow_id', 'verify_step_id', 'receipt_sha256', 'identity_scope'))
        result['reviewer'] = None
    else:
        result['evidence'] = list(evidence or [])
        result['reviewer'] = record.get('reviewer')
    return result


def public_delivery(row, audience='workspace'):
    """Historical verification materials may contain full prompts, identities and private paths."""
    if row is None:
        return None
    record = dict(row)
    if 'material_json' in record:
        record['material'] = json.loads(record.pop('material_json'))
    if record.get('source') != 'automation_verify':
        return record
    material = record.get('material') or {}
    summary = _fields(material, ('flow_id', 'verify_step_id', 'implement_step_id', 'plan_step_id',
                                 'review_step_id', 'code_review_step_id', 'identity_scope'))
    if isinstance(material.get('receipt'), dict):
        summary['receipt'] = _fields(material['receipt'], ('exit_code', 'source_before', 'source_after'))
    record['material'] = summary
    return record


def public_result(value):
    """Shape legacy write and replay responses without mutating the records used by the consumer."""
    result = dict(value)
    if 'source_event_id' in result:
        # The local initiator checks this echo against its own submission.
        return _fields(result, ('id', 'task_id', 'project_id', 'source_event_id', 'received_at', 'flow_id'))
    if 'review' in result:
        result['review'] = public_review(result['review'])
    for key in ('delivery', 'current_delivery'):
        if key in result:
            result[key] = public_delivery(result[key])
    if result.get('flow'):
        result['flow'] = _fields(result['flow'], ('id', 'task_id', 'project_id', 'status', 'phase',
                                                   'revision', 'created_at', 'updated_at'))
    if result.get('step'):
        result['step'] = _fields(result['step'], ('id', 'flow_id', 'kind', 'ordinal', 'status', 'attempt',
                                                   'flow_revision', 'created_at', 'updated_at'))
    if result.get('integration_target'):
        result['integration_target'] = _fields(result['integration_target'],
                                               ('delivery_id', 'review_id', 'verify_step_id', 'recorded_at',
                                                'accepted_control_revision', 'accepted_progress_revision',
                                                'accepted_flow_revision'))
    return result
