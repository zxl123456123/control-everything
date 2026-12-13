"""Compute planning advice from completed, independently bound step records."""

import json
import re

from control_everything.workspace.automation_identities import trusted_context
from control_everything.workspace.native_progress import digest, fail

PLAN_RELEASE = '按已审方案实现'


def stored_plan_release(raw):
    try:
        payload = json.loads(raw)
    except (TypeError, ValueError):
        return None
    if type(payload) is not dict:
        return None
    release = payload.get('plan_release')
    actor = payload.get('actor_open_id')
    if (payload.get('kind') != 'feishu_plan_release' or type(release) is not dict
            or release.get('namespace') != 'control-everything.automation.v1' or release.get('text') != PLAN_RELEASE
            or type(release.get('flow_id')) is not str or not release['flow_id']
            or type(release.get('requirement_revision')) is not int or type(actor) is not str or not actor
            or trusted_context(payload) is None):
        return None
    if 'decision_id' in release and (not isinstance(release['decision_id'], str) or not release['decision_id']):
        return None
    return {'flow_id': release['flow_id'], 'requirement_revision': release['requirement_revision'],
            'decision_id': release.get('decision_id'), 'actor_id': actor, 'trusted': trusted_context(payload)}

KINDS = ('small', 'feature', 'permission', 'complex')
PLAN_DECISION_PROMPT = (
    'Optional "decision":{"question":"one concrete question","options":[{"id":"first",'
    '"label":"short choice","impact":"Recommendation and concrete consequence"},{"id":"second",'
    '"label":"distinct choice","impact":"distinct concrete consequence"}]}. '
    'Put the recommended option first and explain the recommendation in its impact. '
    'Ask only about unresolved choices the answer would materially change; ask dependent questions in later rounds. '
    'Use questions for blockers that cannot be expressed as choices.'
)
IMPLEMENT_DECISION_MARKER = 'AUTOMATION_IMPLEMENT_DECISION_V1'
IMPLEMENT_DECISION_PROMPT = (
    '\nIf a concrete implementation trade-off remains inside the reviewed plan, stop at the end of this turn '
    'and return only ' + IMPLEMENT_DECISION_MARKER + ' on the first line, followed by JSON '
    '{"decision":{"question":"specific decision","options":[{"id":"first","label":"short choice",'
    '"impact":"concrete consequence"},{"id":"second","label":"distinct choice","impact":"distinct consequence"}]}}. '
    'Only ask about choices within the frozen scope. Neither option may change behavior, permissions or requirements. '
    'If work requires a scope change, return the same marker followed by {"scope_change_required":true}, '
    'and do not make the change. Otherwise return the usual implementation summary.'
)


def _read(step, kind):
    if step.get('kind') != kind or step.get('status') != 'completed':
        fail('invalid_planning_result')
    try:
        value = json.loads(step['result']['text'])
    except (KeyError, TypeError, ValueError):
        fail('invalid_planning_result')
    fields = {'kind', 'questions'} | ({'plan', 'needs_human'} if kind == 'plan' else {'verdict', 'rationale'})
    optional = {'decision', 'shareable_summary' if kind == 'plan' else 'shareable_summary_checked'}
    if (type(value) is not dict or not fields <= set(value) <= fields | optional or value['kind'] not in KINDS
            or type(value['questions']) is not list
            or any(type(question) is not str or not question.strip() for question in value['questions'])):
        fail('invalid_planning_result')
    text = value['plan' if kind == 'plan' else 'rationale']
    if type(text) is not str or not text.strip():
        fail('invalid_planning_result')
    if kind == 'plan':
        if type(value['needs_human']) is not bool:
            fail('invalid_planning_result')
    elif value['verdict'] not in ('approve', 'revise', 'discuss'):
        fail('invalid_planning_result')
    if 'decision' in value:
        asks_human = (value['needs_human'] and value['kind'] != 'small' if kind == 'plan'
                      else value['verdict'] == 'discuss')
        if not asks_human or not _valid_decision(value['decision']):
            fail('invalid_planning_result')
    return value


def group_excerpt(value, limit):
    """Use one prose line on the project card. Technical excerpts stay in the original record."""
    if not isinstance(value, str) or not value.strip() or len(value.splitlines()) != 1:
        return None
    value = value.strip()
    punctuation = " ，。！？、；：（）「」『』“”‘’《》…,.!?;:()'\"-–—"
    if (any(not (char.isalnum() or char in punctuation) for char in value)
            or re.search(r'\b(?:bearer|traceback|stderr|stdout|password|secret|token)\b', value, re.I)):
        return None
    return value if len(value) <= limit else value[:limit - 1] + '…'


def _valid_decision(decision):
    def valid_text(text, limit):
        return type(text) is str and bool(text.strip()) and len(text) <= limit

    if (type(decision) is not dict or set(decision) != {'question', 'options'}
            or not valid_text(decision['question'], 300)
            or type(decision['options']) is not list or len(decision['options']) != 2):
        return False
    first, second = decision['options']
    return (all(type(option) is dict and set(option) == {'id', 'label', 'impact'}
                and type(option['id']) is str and re.fullmatch(r'[a-z][a-z0-9_-]{0,31}', option['id'])
                and valid_text(option['label'], 60) and valid_text(option['impact'], 400)
                for option in (first, second))
            and all(first[key].strip().casefold() != second[key].strip().casefold()
                    for key in ('id', 'label', 'impact')))


def read_plan(step):
    return _read(step, 'plan')


def implementation_decision(text):
    if IMPLEMENT_DECISION_MARKER not in text:
        return None
    marker, _, body = text.strip().partition('\n')
    if marker.strip() == IMPLEMENT_DECISION_MARKER:
        try:
            value = json.loads(body)
        except (TypeError, ValueError):
            value = None
        if type(value) is dict:
            if set(value) == {'scope_change_required'} and value['scope_change_required'] is True:
                fail('automation_plan_changed')
            if set(value) == {'decision'} and _valid_decision(value['decision']):
                return value['decision']
    fail('invalid_implementation_decision')


def _session(step):
    binding = step.get('binding') or {}
    session = binding.get('providerSession') or {}
    identity = (binding.get('agent'), session.get('key'), session.get('id'))
    if any(type(part) is not str or not part.strip() for part in identity):
        fail('independent_review_required')
    return identity


def planning_outcome(plan_step, review_step):
    plan, review = read_plan(plan_step), _read(review_step, 'plan_review')
    request = plan_step.get('request') or {}
    review_request = review_step.get('request') or {}
    target = review_request.get('review_of') or {}
    context, review_context = request.get('context') or {}, review_request.get('context') or {}
    if (not plan_step.get('flow_id') or plan_step['flow_id'] != review_step.get('flow_id')
            or not plan_step.get('id') or target.get('step_id') != plan_step['id']
            or target.get('text_sha256') != digest(plan_step['result']['text'])
            or request.get('plan_clarifications') != review_request.get('plan_clarifications')
            or any(context.get(key) is None or context[key] != review_context.get(key)
                   for key in ('requirement_revision', 'brief_revision', 'policy_version'))):
        fail('automation_plan_changed')
    if _session(plan_step) == _session(review_step):
        fail('independent_review_required')
    attempt = request.get('plan_attempt')
    if type(attempt) is not int or attempt < 0:
        fail('invalid_planning_result')
    questions = list(dict.fromkeys(plan['questions'] + review['questions']))
    clarified = bool(request.get('plan_clarifications'))
    replan = context.get('requires_explicit_release') is True
    result = {'action': 'wait_for_user', 'questions': questions,
              'requires_code_review': replan or clarified or plan['kind'] != 'small' or review['kind'] != 'small'}
    if review['verdict'] == 'revise' and ('decision' in plan or not (plan['needs_human'] or questions)):
        if attempt < 2:
            result.update(action='revise_plan', next_attempt=attempt + 1)
        else:
            result['reason'] = 'plan_revision_limit'
        return result
    decision = review.get('decision', plan.get('decision'))
    if decision:
        result['decision'] = {'decision_id': review_step['id'], **decision}
    if plan['needs_human'] or questions or review['verdict'] == 'discuss':
        if questions and not decision:
            result['clarification_step_id'] = review_step['id']
        return result
    if not result['requires_code_review']:
        result['action'] = 'implement'
    else:
        result['release_ready'] = True
        if replan or clarified:
            result['release_decision_id'] = review_step['id']
            clarifications = request.get('plan_clarifications', [])
            result['clarification_count'] = len(clarifications)
            if clarifications:
                result['last_answer_excerpt'] = group_excerpt(clarifications[-1]['text'], 100)
        if review.get('shareable_summary_checked') is True:
            summary = plan.get('shareable_summary')
            result['reviewed_summary'] = (group_excerpt(summary, 200)
                                          if isinstance(summary, str) and len(summary) <= 200 else None)
    return result
