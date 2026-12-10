"""News collection schedules and profile-local daily edition deadlines."""
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone
import json
from pathlib import Path
import re
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

TOPICS = {'coding', 'agents', 'claude', 'models', 'tibo'}
HOT_ZONE = ZoneInfo('Asia/Shanghai')
DEFAULT_HOT_TIME = '06:31'
HOT_PLAN_FILE = 'hot-schedule.json'
HOT_RETRY_DELAYS = (timedelta(seconds=30), timedelta(seconds=60))


def validate_hot_time(value):
    if not isinstance(value, str) or not re.fullmatch(r'(?:[01][0-9]|2[0-3]):[0-5][0-9]', value):
        raise ValueError('hot_schedule.time')
    return value


@dataclass(frozen=True)
class HotSchedule:
    time: str = DEFAULT_HOT_TIME
    revision: int = 0
    first_day: date | None = None
    previous_cutoff: datetime | None = None

    def cutoff(self, day):
        return datetime.combine(day, time.fromisoformat(self.time), HOT_ZONE)

    def window(self, day):
        if self.first_day and day < self.first_day:
            return None
        end = self.cutoff(day)
        start = self.previous_cutoff if day == self.first_day else end - timedelta(days=1)
        return start, end

    def change(self, now, value, started_cutoff):
        today = now.astimezone(HOT_ZONE).date()
        next_cutoff = datetime.combine(today, time.fromisoformat(value), HOT_ZONE)
        if started_cutoff or next_cutoff <= now:
            next_cutoff += timedelta(days=1)
        old_window = self.window(today)
        previous = started_cutoff or (old_window[0] if old_window else self.previous_cutoff)
        return HotSchedule(value, self.revision + 1, next_cutoff.date(), previous)

    def payload(self):
        return {'time': self.time, 'revision': self.revision, 'first_day': self.first_day.isoformat(),
                'previous_cutoff': self.previous_cutoff.isoformat()}

    def snapshot(self, now):
        day = now.astimezone(HOT_ZONE).date()
        cutoff = self.cutoff(max(day, self.first_day or day))
        if cutoff <= now:
            cutoff += timedelta(days=1)
        return {'time': self.time, 'revision': self.revision, 'timezone': HOT_ZONE.key,
                'next_run_at': cutoff.astimezone(timezone.utc).isoformat()}


def load_hot_schedule(root):
    try:
        data = json.loads((Path(root) / HOT_PLAN_FILE).read_bytes())
    except FileNotFoundError:
        return HotSchedule()
    try:
        value = validate_hot_time(data['time'])
        revision = data['revision']
        day = date.fromisoformat(data['first_day'])
        previous = datetime.fromisoformat(data['previous_cutoff'])
        plan = HotSchedule(value, revision, day, previous)
        if type(revision) is not int or revision < 1 or previous.utcoffset() is None or previous >= plan.cutoff(day):
            raise ValueError('hot_schedule.invalid')
        return plan
    except (TypeError, KeyError, ValueError) as error:
        raise ValueError('hot_schedule.invalid') from error


def poll_slot(now):
    utc = now.astimezone(timezone.utc)
    return utc.replace(minute=(utc.minute // 30) * 30, second=0, microsecond=0).isoformat()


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
