"""Daily AI event editions, published atomically in one reader profile."""
from collections import Counter, defaultdict
from contextlib import closing
from datetime import datetime, timedelta, timezone
from difflib import SequenceMatcher
import hashlib
import json
import math
from pathlib import Path
import re
import sqlite3
from typing import NamedTuple
import unicodedata
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from zoneinfo import ZoneInfo

from .news_article import cover_image_url
from .news_hot_covers import feed_cover
from .news_parse import safe_news_url
from .news_schedule import HotSchedule, load_hot_schedule

BEIJING = ZoneInfo('Asia/Shanghai')
WINDOW = timedelta(hours=48)
DB = 'hot-editions.sqlite3'
AI = re.compile(
    r'人工智能|生成式|机器学习|深度学习|神经网络|大模型|语言模型|多模态|智能体|具身|'
    r'扩散模型|推理模型|世界模型|模型训练|模型微调|模型推理|计算机视觉|智能机器人|'
    r'自动驾驶|知识蒸馏|强化学习|算力芯片|智谱|通义千问|豆包|'
    r'(?<![a-z0-9])(?:ai|aigc|agi|llms?|artificial intelligence|machine learning|'
    r'deep learning|neural networks?|language models?|reinforcement learning|generative ai|'
    r'diffusion models?|openai|chatgpt|deepmind|anthropic|claude|gemini|gpt|codex|copilot|'
    r'deepseek|qwen|llama|vllm|ollama|hugging face|langchain)(?![a-z])', re.I)
# Even very similar release headlines may describe different products or actions.
ACTIONS = (
    r'发布|推出|上线|揭晓|问世|launch(?:es|ed)?|announc(?:es?|ed)|releas(?:es?|ed)',
    r'起诉|诉讼|\bsues?\b|lawsuit', r'反诉|countersu(?:es?|ed)', r'收购|并购|acqui(?:res?|red|sition)',
    r'开源|open[- ]sources?', r'融资|筹资|funding|raises?',
    r'澄清|否认|辟谣|并未|不会|尚未|\bnot\b|den(?:ies|ied)', r'取消|cancel(?:led|s)?',
    r'下架|下线|停用|关停|shuts? down|discontinu(?:ed|es)',
    r'据传|传言|计划|即将|预告|将于|拟|rumou?r|plans? to|expected to',
    r'续签|续约|renew(?:al|s|ed)?', r'签署|签订|签约|sign(?:ed|s)? (?:a |the )?deal',
    r'股价|市值|shares?|stock price', r'评论|解读|社论|观点|commentary|opinion',
    r'\bapi\b|接口', r'\bsdk\b|开发工具包', r'企业版|enterprise edition',
    r'降价|降费|price cut', r'涨价|提价|price hike',
)
ROUNDUP = re.compile(r'早报|晚报|周报|一周回顾|今日速览|daily digest|weekly roundup', re.I)
READ_MORE = re.compile(r'(?:[\s…>»→｜|]*(?:(?:点击|点此)?(?:查看|阅读)(?:原文|全文|更多)|'
                       r'read (?:more|the full (?:article|story)))\s*[>»→。.！!…]*\s*)+$', re.I)
PRIMARY_DOMAINS = {'openai.com', 'anthropic.com', 'deepmind.google', 'ai.google.dev', 'ollama.com',
                   'qwen.ai', 'deepseek.com', 'research.google', 'ai.meta.com', 'mistral.ai'}
STOP = {'the', 'new', 'with', 'and', 'for', 'from', 'has', 'its', 'to', 'of', 'in', 'on', 'a', 'an', 'is'}


# Match complete announcement headlines so qualifiers and other events cannot use this shortcut.
_RELEASE_PUBLISHER = r'(?P<publisher>openai|anthropic|google(?: deepmind)?|deepseek|alibaba|meta|mistral ai)'
_RELEASE_MODEL = (r'(?P<model>gpt|claude(?: (?:opus|sonnet|haiku))?|gemini|deepseek|qwen|llama|mistral)'
                  r'[ -](?P<version>[0-9]+(?:\.[0-9]+)*(?:[a-z][0-9]*)?)')
_RELEASE_HEADLINES = (
    ('zh', re.compile(_RELEASE_PUBLISHER + r'\s*发布\s*' + _RELEASE_MODEL + r'(?:\s*模型)?[。.！!]?$')),
    ('en', re.compile(_RELEASE_PUBLISHER + r' (?:releases?|released|launches?|launched) ' + _RELEASE_MODEL
                      + r'(?: model)?[.!]?$')),
)


class _Headline(NamedTuple):
    compact: str
    terms: set[str]
    numbers: list[str]
    actions: set[int]
    roundup: bool
    release: tuple[str, str, str] | None
    language: str | None

    def exact_keys(self):
        yield ('headline', self.compact)
        if self.release:
            yield ('release', self.release)


def _utc(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value)
        return parsed.astimezone(timezone.utc) if parsed.utcoffset() is not None else None
    except (ValueError, OverflowError):
        return None


def _key(url):
    if not safe_news_url(url):
        return None
    parsed = urlsplit(url)
    try:
        if parsed.port not in (None, 443):
            return None
        host = parsed.hostname.encode('idna').decode().lower().removeprefix('www.')
        authority = '[' + host + ']' if ':' in host else host
        params = [(k, v) for k, v in parse_qsl(parsed.query, keep_blank_values=True)
                  if not k.lower().startswith('utm_') and k.lower() not in {'fbclid', 'gclid'}]
        return urlunsplit(('https', authority, parsed.path or '/', urlencode(params), '')), host
    except (ValueError, UnicodeError):
        return None


def _words(text):
    return re.findall(r'[a-z0-9]+|[\u3400-\u9fff]+', unicodedata.normalize('NFKC', text).casefold())


def _terms(words):
    tokens = Counter()
    for word in words:
        if word[0].isascii():
            if word not in STOP:
                tokens[word] += 1
        else:
            tokens.update(word[i:i+2] for i in range(max(1, len(word)-1)))
    return tokens


def _features(title):
    text = unicodedata.normalize('NFKC', title).casefold()
    text = re.sub(r'正式(?:发布|推出)|推出', '发布', text)
    words = _words(text)
    release, language = None, None
    for lang, pattern in _RELEASE_HEADLINES:
        if match := pattern.fullmatch(text):
            release, language = match.group('publisher', 'model', 'version'), lang
            break
    return _Headline(''.join(words), set(_terms(words)), re.findall(r'[0-9]+(?:\.[0-9]+)*', text),
                     {i for i, pattern in enumerate(ACTIONS) if re.search(pattern, text)},
                     bool(ROUNDUP.search(text)), release, language)


def _same(a, b):
    if min(len(a.terms), len(b.terms)) < 3 or a.roundup or b.roundup or a.numbers != b.numbers:
        return False
    if a.compact == b.compact:
        return True
    if a.release and a.release == b.release and a.language != b.language and a.actions == b.actions == {0}:
        return True
    # Avoid chaining distinct events through a generic company, subject, or version.
    shared = a.terms & b.terms
    if not a.actions or a.actions != b.actions or len(shared) < 4:
        return False
    overlap = len(shared) / len(a.terms | b.terms)
    if overlap < .62:
        return False
    # Replacing a name in a near-identical announcement often changes its subject.
    comparison = SequenceMatcher(None, a.compact, b.compact, autojunk=False)
    edits = {op for op, *_ in comparison.get_opcodes()} - {'equal'}
    return edits in ({'insert'}, {'delete'}) and comparison.ratio() >= .78


def _document_terms(report):
    counts = _terms(_words(report['summary']))
    for word, count in _terms(_words(report['title'])).items():
        counts[word] += 4 * count
    return counts


class _CandidateIndex:
    """Retrieve plausible groups by sparse title/summary TF-IDF cosine before checking facts."""
    def __init__(self, documents):
        frequency = Counter()
        self.terms = {key: _document_terms(report) for key, report in documents.items()}
        for counts in self.terms.values():
            frequency.update(counts.keys())
        self.idf = {term: 1 + math.log((1 + len(documents)) / (1 + total)) for term, total in frequency.items()}
        self.postings = defaultdict(list)
        self.exact = defaultdict(set)

    def vector(self, key):
        weights = {term: (1 + math.log(count)) * self.idf[term] for term, count in self.terms[key].items()}
        length = math.sqrt(sum(w * w for w in weights.values()))
        return {term: weight / length for term, weight in weights.items()}

    def add(self, group, key, headline, vector):
        for match_key in headline.exact_keys():
            self.exact[match_key].add(group)
        for term, weight in vector.items():
            self.postings[term].append((group, key, weight))

    def candidates(self, headline, vector):
        dots = Counter()
        for term, weight in vector.items():
            for group, key, other in self.postings.get(term, ()):
                dots[group, key] += weight * other
        best = {}
        for (group, _), score in dots.items():
            if score >= .18:
                best[group] = max(best.get(group, 0), score)
        exact = set().union(*(self.exact.get(key, ()) for key in headline.exact_keys()))
        return exact.union(sorted(best, key=lambda g: (-best[g], g))[:12])


def _report(item, now):
    key = _key(item.get('url'))
    title = ' '.join((item.get('title') or '').split())[:300]
    # Some feeds use only an invitation to click through as their RSS description.
    excerpts = [item.get('summary'), item.get('feed_content')]
    excerpts.extend(b.get('text') for b in item.get('body_blocks', []) if b.get('type') == 'p')
    summary = ''
    for excerpt in excerpts:
        if excerpt:
            cleaned = READ_MORE.sub('', ' '.join(excerpt.split())).strip()
            if cleaned and cleaned != title:
                summary = cleaned[:600]
                break
    # A roundup can name several unrelated stories. Mentions buried deep in an
    # otherwise unrelated article also make poor evidence of its main subject.
    headlines = [part for part in re.split(r'[;；]', title) if len(part.strip()) >= 6]
    if (not key or not title or len(headlines) >= 3 or ROUNDUP.search(title)
            or not AI.search(unicodedata.normalize('NFKC', title + ' ' + summary[:140]))):
        return None
    observed = _utc(item.get('first_observed_at')) or now
    for field, kind in [('published_at', 'published'), ('submitted_at', 'submitted'), ('updated_at', 'updated')]:
        stamp = _utc(item.get(field))
        if stamp:
            break
    else:
        stamp, kind = observed, 'collected'
    if not now - WINDOW <= stamp <= now:
        return None
    url_key, host = key
    source = host if item.get('source_id') == 'hn' else item.get('source_name') or host
    report = {'url': item['url'], 'title': title, 'summary': summary, 'source': source, 'site': host,
              'activityAt': stamp.isoformat(), 'timeKind': kind, 'observedAt': observed.isoformat(),
              'publishedAt': stamp.isoformat() if kind == 'published' else None}
    cover = cover_image_url(item.get('cover_candidate'), report['url']) or feed_cover(item)
    if cover:
        report['cover_candidate'] = cover
    return url_key, report


def _primary(report):
    host = report['site']
    return host in PRIMARY_DOMAINS or (host == 'microsoft.com' and
                                      urlsplit(report['url']).path.startswith('/en-us/research/'))


def _article_quality(report):
    return _primary(report), min(len(report['summary']), 220), report['activityAt'], report['url']


def _candidates(items, now):
    candidates = {}
    for item in items:
        result = _report(item, now)
        if result:
            key, report = result
            if key not in candidates or _article_quality(report) > _article_quality(candidates[key]):
                candidates[key] = report
    return candidates


def _group_reports(candidates, prior, already_registered):
    groups, features = defaultdict(list), defaultdict(list)
    assignments = {}
    index = _CandidateIndex({**candidates, **{key: report for key, (_, report) in prior.items()}})
    for key, (group, report) in prior.items():
        shape = _features(report['title'])
        groups[group].append(report)
        features[group].append(shape)
        index.add(group, key, shape, index.vector(key))
    for key, report in sorted(candidates.items()):
        if key in already_registered:
            continue
        shape = _features(report['title'])
        vector = index.vector(key)
        matches = [group for group in index.candidates(shape, vector) if all(_same(shape, v) for v in features[group])]
        event_id = matches[0] if len(matches) == 1 else hashlib.sha256(key.encode()).hexdigest()[:24]
        groups[event_id].append(report)
        features[event_id].append(shape)
        index.add(event_id, key, shape, vector)
        assignments[key] = event_id
    return groups, assignments


def _rank(groups, active, now):
    ranked = []
    for event_id in active:
        reports = sorted(groups[event_id], key=lambda r: (r['activityAt'], r['url']), reverse=True)
        sites = {}
        for report in reports:
            sites.setdefault(report['site'], report)
        score = sum(2 ** (-(now - _utc(r['activityAt'])).total_seconds() / 86400) for r in sites.values())
        main = max(reports, key=_article_quality)
        reason = ('来自发布方或研究机构的原始来源' if _primary(main) else
                  '本事件目前收录的一篇报道' if len(reports) == 1 else '同一事件中优先选取摘要信息较完整的报道')
        sources = [r['source'] for r in sites.values()]
        ranked.append({'id': event_id, 'title': main['title'], 'summary': main['summary'],
                       'score': round(score, 3), 'reports': reports, 'sources': sources,
                       'representative': {**{k: main[k] for k in ('title', 'url', 'source')}, 'reason': reason}})
    return sorted(ranked, key=lambda s: (-s['score'], -_utc(s['reports'][0]['activityAt']).timestamp(), s['id']))[:10]


def _stories(db, items, now):
    snapshot = db.execute('SELECT url_key, event_id, body FROM reports WHERE activity BETWEEN ? AND ? ORDER BY url_key',
                          ((now - WINDOW).isoformat(), now.isoformat()))
    prior = {key: (group, json.loads(raw)) for key, group, raw in snapshot}
    candidates = _candidates(items, now)
    registered = {key for key in candidates if db.execute(
        'SELECT 1 FROM reports WHERE url_key=?', (key,)).fetchone()}
    groups, new = _group_reports(candidates, prior, registered)
    for key, event_id in new.items():
        report = candidates[key]
        db.execute('INSERT INTO reports VALUES (?, ?, ?, ?)',
                   (key, event_id, report['activityAt'], json.dumps(report, ensure_ascii=False)))
    return _rank(groups, set(new.values()), now)


def _live_details(db, stories, now):
    for item in stories:
        item['history'] = []
        reports = sorted(item['reports'], key=lambda r: r['url'] != item['representative']['url'])
        allowed_urls = {r['url'] for r in reports}
        item['cover'] = next(({'source_url': r['url'], 'url': r['cover_candidate']}
                              for r in reports if r.get('cover_candidate')), None)
        if db is None:
            continue
        rows = db.execute('SELECT r.day,r.score,r.body FROM ranking r JOIN editions e ON e.day=r.day '
                          'WHERE r.event_id=? AND e.stamp<=? ORDER BY r.day DESC LIMIT 30',
                          (item['id'], now.isoformat()))
        for day, score, body in rows:
            item['history'].append({'date': day, 'score': score})
            if item['cover'] is None:
                prior = json.loads(body).get('cover')
                if prior and prior['source_url'] in allowed_urls and cover_image_url(prior['url'], prior['source_url']):
                    item['cover'] = prior
        item['history'].reverse()
    return stories


def live_stories(root, items, now):
    """Use approved reports for scores and details, and official records only for identity and history."""
    now = now.astimezone(timezone.utc)
    candidates = _candidates(items, now)

    def known_groups(db):
        prior = {}
        for key, report in sorted(candidates.items()):
            row = db.execute('SELECT event_id FROM reports WHERE url_key=?', (key,)).fetchone()
            if row:
                prior[key] = row[0], report
        return prior

    prior = _read(root, known_groups) or {}
    groups, assigned = _group_reports(candidates, prior, prior)
    assigned.update({key: group for key, (group, _) in prior.items()})
    stories = _rank(groups, set(assigned.values()), now)
    filled = _read(root, lambda db: _live_details(db, stories, now))
    return _live_details(None, stories, now) if filled is None else filled


def _edition(db, day=None):
    if day is None:
        row = db.execute('SELECT day, stamp FROM editions ORDER BY day DESC LIMIT 1').fetchone()
    else:
        row = db.execute('SELECT day, stamp FROM editions WHERE day=?', (day,)).fetchone()
    if not row:
        return None
    bounds = _edition_bounds(db, row[0])
    stories = db.execute('SELECT body FROM ranking WHERE day=? ORDER BY position', (row[0],))
    return {'date': row[0], 'version': row[0], 'generated_at': row[1], 'window_start': bounds[0],
            'as_of': bounds[1], 'stories': [json.loads(s[0]) for s in stories]}


def _edition_bounds(db, day):
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='edition_windows'").fetchone():
        bounds = db.execute('SELECT window_start, cutoff FROM edition_windows WHERE day=?', (day,)).fetchone()
        if bounds is not None:
            return bounds
    # Editions written before editable schedules always used the original Beijing cutoff.
    return tuple(t.astimezone(timezone.utc).isoformat() for t in HotSchedule().window(datetime.fromisoformat(day).date()))


def _read(root, fn, *, timeout=5):
    path = Path(root).absolute() / DB
    if not path.is_file():
        return None
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=timeout)) as db:
        db.execute('BEGIN')
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='editions'").fetchone():
            return None
        return fn(db)


def current(root, *, timeout=5):
    """Read the last completed edition, including a successfully published empty edition."""
    return _read(root, _edition, timeout=timeout)


def edition(root, day):
    return _read(root, lambda db: _edition(db, day))


def publication_schedule(root):
    plan = load_hot_schedule(root)
    if plan.first_day is None:
        return plan

    def reconcile(db):
        row = db.execute('SELECT day FROM editions ORDER BY day DESC LIMIT 1').fetchone()
        if row is None:
            return plan
        day = datetime.fromisoformat(row[0]).date()
        if day < plan.previous_cutoff.astimezone(BEIJING).date():
            return plan
        # A downgraded writer can seal a day at its old cutoff without changing the settings file.
        cutoff = datetime.fromisoformat(_edition_bounds(db, row[0])[1])
        first = max(plan.first_day, day + timedelta(days=1))
        return HotSchedule(plan.time, plan.revision, first, cutoff)

    return _read(root, reconcile) or plan


def read_hot_schedule(root, now):
    return publication_schedule(root).snapshot(now)


def last_nonempty_date(root):
    return _read(root, lambda db: db.execute('SELECT MAX(day) FROM ranking').fetchone()[0])


def store_covers(root, day, covers):
    """Complete pending covers in the latest edition without waiting for a writer."""
    path = Path(root).absolute() / DB
    with closing(sqlite3.connect(path.as_uri() + '?mode=rw', uri=True, timeout=0)) as db, db:
        db.execute('BEGIN IMMEDIATE')
        if db.execute('SELECT MAX(day) FROM editions').fetchone()[0] != day:
            return
        rows = db.execute('SELECT event_id, body FROM ranking WHERE day=?', (day,)).fetchall()
        for event_id, raw in rows:
            if event_id not in covers:
                continue
            story = json.loads(raw)
            if 'cover' in story:
                continue
            story['cover'] = covers[event_id]
            db.execute('UPDATE ranking SET body=? WHERE day=? AND event_id=?',
                       (json.dumps(story, ensure_ascii=False), day, event_id))


def story(root, event_id):
    """Return the most recently published detail even after a story leaves the ranking."""
    def find(db):
        row = db.execute('SELECT body FROM ranking WHERE event_id=? ORDER BY day DESC LIMIT 1', (event_id,)).fetchone()
        return json.loads(row[0]) if row else None
    return _read(root, find)


def publish(root, items, now, *, allow_empty=True, generated_at=None, window_start=None):
    """Commit one successful collection. Callers must not publish failed or cached batches."""
    if now.utcoffset() is None or (generated_at is not None and generated_at.utcoffset() is None):
        raise ValueError('aware_time_required')
    now = now.astimezone(timezone.utc)
    if window_start is not None and (window_start.utcoffset() is None or window_start >= now):
        raise ValueError('invalid_edition_window')
    begin = (window_start or now - timedelta(days=1)).astimezone(timezone.utc).isoformat()
    day = now.astimezone(BEIJING).date().isoformat()
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(root / DB, timeout=15)) as db, db:
        db.execute('BEGIN IMMEDIATE')
        db.execute('CREATE TABLE IF NOT EXISTS editions(day TEXT PRIMARY KEY, stamp TEXT NOT NULL)')
        db.execute('CREATE TABLE IF NOT EXISTS edition_windows(day TEXT PRIMARY KEY, window_start TEXT, cutoff TEXT)')
        db.execute('CREATE TABLE IF NOT EXISTS reports(url_key TEXT PRIMARY KEY, event_id TEXT, activity TEXT, body TEXT)')
        db.execute('CREATE INDEX IF NOT EXISTS report_window ON reports(activity)')
        db.execute('CREATE TABLE IF NOT EXISTS ranking(day TEXT, event_id TEXT, position INTEGER, score REAL, body TEXT, '
                   'PRIMARY KEY(event_id, day))')
        db.execute('CREATE INDEX IF NOT EXISTS daily_rank ON ranking(day, position)')
        if prior := _edition(db):
            if prior['date'] >= day:
                return prior
        stories = _stories(db, items, now)
        if not stories and not allow_empty:
            db.rollback()
            return None
        stamp = (generated_at or now).astimezone(timezone.utc).isoformat()
        db.execute('INSERT INTO editions VALUES (?, ?)', (day, stamp))
        db.execute('INSERT INTO edition_windows VALUES (?, ?, ?)', (day, begin, now.isoformat()))
        for i, row in enumerate(stories):
            history = db.execute('SELECT day, score FROM ranking WHERE event_id=? ORDER BY day DESC LIMIT 30',
                                 (row['id'],)).fetchall()
            row['history'] = [{'date': d, 'score': s} for d, s in reversed(history)] + [{'date': day, 'score': row['score']}]
            db.execute('INSERT INTO ranking VALUES (?, ?, ?, ?, ?)',
                       (day, row['id'], i + 1, row['score'], json.dumps(row, ensure_ascii=False)))
        return {'date': day, 'version': day, 'generated_at': stamp, 'window_start': begin,
                'as_of': now.isoformat(), 'stories': stories}
