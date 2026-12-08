"""Validated news schedules and pure UTC deadline calculation."""
from datetime import datetime, timedelta, timezone
import re
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

TOPICS = {'coding', 'agents', 'claude', 'models', 'tibo'}
HOT_SCHEDULE = {'enabled': True, 'mode': 'daily', 'times': ['06:31'], 'timezone': 'Asia/Shanghai'}
HOT_RETRY_DELAYS = (timedelta(seconds=30), timedelta(seconds=60))


def hot_cutoff(now):
    local = now.astimezone(ZoneInfo(HOT_SCHEDULE['timezone']))
    return datetime.combine(local.date(), datetime.strptime(HOT_SCHEDULE['times'][0], '%H:%M').time(), local.tzinfo)


def poll_slot(now):
    utc = now.astimezone(timezone.utc)
    return utc.replace(minute=(utc.minute // 30) * 30, second=0, microsecond=0).isoformat()


def due_hot_date(now, status, *, manual=False):
    cutoff = hot_cutoff(now)
    date = cutoff.date().isoformat()
    if now < cutoff or (status['date'] and status['date'] > date):
        return None
    if status['date'] == date:
        attempts = status['attempts']
        if not 1 <= attempts <= len(HOT_RETRY_DELAYS):
            return None
        if status['state'] == 'retry_wait':
            retry_at = datetime.fromisoformat(status['retry_at'])
        elif (manual and status['state'] == 'failed'
              and status['reason'] in ('no_window_observations', 'no_enabled_sources', 'partial_no_eligible_articles')):
            # An explicit refresh can use newly available historical observations.
            retry_at = datetime.fromisoformat(status['last_attempt_at']) + HOT_RETRY_DELAYS[attempts - 1]
        else:
            return None
        if now < retry_at:
            return None
    return date


def validate_schedule(value):
    if not isinstance(value, dict) or set(value) != {'enabled', 'mode', 'interval_minutes', 'times', 'timezone', 'browser'}:
        raise ValueError('schedule.fields')
    if type(value['enabled']) is not bool or value['mode'] not in ('interval', 'daily'):
        raise ValueError('schedule.mode')
    zone = value['timezone']
    if not isinstance(zone, str) or not 1 <= len(zone) <= 64:
        raise ValueError('schedule.timezone')
    try:
        ZoneInfo(zone)
    except (ZoneInfoNotFoundError, ValueError):
        raise ValueError('schedule.timezone') from None
    interval, times = value['interval_minutes'], value['times']
    if interval is not None and (type(interval) is not int or not 15 <= interval <= 10080):
        raise ValueError('schedule.interval_minutes')
    if (not isinstance(times, list) or len(times) > 8 or any(not isinstance(t, str) or not re.fullmatch(r'(?:[01]\d|2[0-3]):[0-5]\d', t) for t in times)
            or len(set(times)) != len(times)):
        raise ValueError('schedule.times')
    if value['enabled'] and (value['mode'] == 'interval' and interval is None or value['mode'] == 'daily' and not times):
        raise ValueError('schedule.time_required')
    browser = value['browser']
    if (not isinstance(browser, dict) or set(browser) != {'enabled', 'topic', 'query'}
            or type(browser['enabled']) is not bool or not isinstance(browser['query'], str) or len(browser['query']) > 240
            or browser['topic'] is not None and (not isinstance(browser['topic'], str) or browser['topic'] not in TOPICS)):
        raise ValueError('schedule.browser')
    if browser['enabled'] and (browser['topic'] not in TOPICS or not browser['query'].strip()):
        raise ValueError('schedule.browser_required')
    return {**value, 'times': sorted(times), 'browser': {**browser, 'query': browser['query'].strip()}}


def next_due(schedule, now, *, anchor=None):
    """Return a strictly future aware UTC time; skip DST gaps and second folds."""
    if now.tzinfo is None or anchor is not None and anchor.tzinfo is None:
        raise ValueError('aware_time_required')
    now = now.astimezone(timezone.utc)
    if not schedule['enabled']:
        return None
    if schedule['mode'] == 'interval':
        step = timedelta(minutes=schedule['interval_minutes'])
        anchor = (anchor or now).astimezone(timezone.utc)
        return anchor + step * max(1, (now - anchor) // step + 1)
    zone = ZoneInfo(schedule['timezone'])
    day = now.astimezone(zone).date()
    for offset in range(370):
        candidates = []
        for text in schedule['times']:
            local = datetime.combine(day + timedelta(days=offset), datetime.strptime(text, '%H:%M').time()).replace(tzinfo=zone, fold=0)
            utc = local.astimezone(timezone.utc)
            if utc > now and utc.astimezone(zone).replace(tzinfo=None) == local.replace(tzinfo=None):
                candidates.append(utc)
        if candidates:
            return min(candidates)
    raise ValueError('schedule.no_future_time')
