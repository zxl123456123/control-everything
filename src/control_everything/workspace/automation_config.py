"""Fixed automation roles. A caller cannot choose the agent, model, or directory."""

from datetime import datetime, timezone


AGENT = 'codex'
PLAN_MODEL = 'gpt-6-astra'
IMPLEMENT_MODEL = 'gpt-6.1-sol'

# An owner-configured verification command may run this long. The consumer renews
# its owner lease for the duration, so the cap is not tied to the 60s lease.
MAX_VERIFICATION_TIMEOUT_SECONDS = 600

# Wall clock for one agent stage after it enters dispatching or running.
STAGE_TIMEOUT_SECONDS = 30 * 60

# Consecutive consumer failures at or above this count are an alert, not a one-off log.
CONSUMER_ALERT_AFTER = 3
CONSUMER_BACKOFF_CAP_SECONDS = 30


def stage_age_seconds(step, *, now=None):
    """Elapsed stage time, including an interruption in observation."""
    raw = ((step or {}).get('result') or {}).get('stage_started_at') or (step or {}).get('updated_at')
    if not isinstance(raw, str) or not raw:
        return 0
    try:
        started = datetime.fromisoformat(raw)
    except ValueError:
        return 0
    if started.tzinfo is None:
        started = started.replace(tzinfo=timezone.utc)
    current = now or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    return max(0.0, (current - started).total_seconds())
