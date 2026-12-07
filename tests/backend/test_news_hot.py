from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch

from control_everything.workspace import news_hot, news_hot_covers
from control_everything.workspace.news_parse import article_id


class HotEditionsTests(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.now = datetime(2026, 11, 29, 22, tzinfo=timezone.utc)  # 06:00 Monday in Beijing

    def item(self, url, title='OpenAI 发布全新编程模型', age=0, **fields):
        return {'url': url, 'title': title, 'published_at': (self.now - timedelta(hours=age)).isoformat(),
                'source_name': url.split('/')[2], 'source_id': url.split('/')[2], **fields}

    def publish(self, rows, days=0):
        return news_hot.publish(self.root, rows, self.now + timedelta(days=days))

    def test_same_day_retry_does_not_replace_edition_even_after_restart(self):
        self.assertIsNone(news_hot.current(self.root))
        self.assertIsNone(news_hot.story(self.root, 'anything'))
        self.assertEqual(list(self.root.iterdir()), [])
        row = self.item('https://one.example/story')
        first = self.publish([row])
        self.assertEqual(first['date'], '2026-11-30')
        self.assertEqual(first, news_hot.current(self.root))
        self.assertEqual(first, self.publish([]))
        second = self.publish([], days=1)
        self.assertEqual(second['stories'], [])
        self.assertEqual(news_hot.current(self.root), second)
        self.assertEqual(news_hot.story(self.root, first['stories'][0]['id']), first['stories'][0])

    def test_cover_write_updates_only_pending_ranks_in_the_latest_day(self):
        old = self.publish([self.item('https://aiera.com.cn/old')])
        cover_url = 'https://aiera.com.cn/uploads/new.jpg'
        source_url = 'https://aiera.com.cn/new'
        current = self.publish([self.item(source_url, 'Claude 发布全新推理工具', age=-24,
                                          images=[{'url': cover_url}])], days=1)
        [row] = current['stories']
        self.assertNotIn('cover', row)
        self.assertEqual(row['reports'][0]['cover_candidate'], cover_url)
        cover = {'url': cover_url, 'source_url': source_url}
        [old_row] = old['stories']
        news_hot.store_covers(self.root, old['date'], {old_row['id']: cover})
        news_hot.store_covers(self.root, current['date'], {row['id']: cover})
        news_hot.store_covers(self.root, current['date'], {row['id']: None})
        self.assertEqual(news_hot.current(self.root), {**current, 'stories': [{**row, 'cover': cover}]})
        self.assertEqual(news_hot.story(self.root, old_row['id']), old_row)
        self.assertEqual(news_hot.story(self.root, row['id']), {**row, 'cover': cover})

    @staticmethod
    def cover_story(identity, *reports):
        return {'id': identity, 'reports': list(reports), 'representative': reports[0]}

    def test_cover_lookup_reuses_legacy_cache_and_filters_shared_and_untrusted_images(self):
        old_url = 'https://openai.com/news/legacy'
        stored = self.root / 'article-cache'
        stored.mkdir()
        identity = article_id('openai', old_url)
        html = b'<html><head><meta property="og:image" content="/images/legacy.png"></head></html>'
        (stored / (identity + '.html')).write_bytes(html)
        (stored / (identity + '.json')).write_text(json.dumps({
            'id': identity, 'source_url': old_url, 'resolved_url': old_url,
            'html_sha256': hashlib.sha256(html).hexdigest(), 'images': [],
        }), encoding='utf-8')
        cover_url = 'https://aiera.com.cn/shared.jpg'
        unsupported = {'url': 'https://aiera.com.cn.example.invalid/lookalike', 'site': 'aiera.com.cn'}
        edition = {'stories': [
            self.cover_story('cache', {'url': old_url}),
            self.cover_story('unregistered', unsupported),
            self.cover_story('a', {'url': 'https://aiera.com.cn/a', 'cover_candidate': cover_url}),
            self.cover_story('b', {'url': 'https://aiera.com.cn/b', 'cover_candidate': cover_url}),
        ]}
        with patch.object(news_hot_covers.news_article, '_fetch_html') as fetch:
            picked = news_hot_covers.collect(self.root, edition, time.monotonic() + news_hot_covers.BUDGET,
                                             active=lambda: True, read_profile=lambda fn, *args: fn(*args))
        fetch.assert_not_called()
        self.assertEqual(picked, {'cache': {'url': 'https://openai.com/images/legacy.png', 'source_url': old_url},
                                  'unregistered': None, 'a': None, 'b': None})

    def test_cover_lookup_caps_and_round_robins_requests_and_discards_late_results(self):
        reports = [{'url': 'https://aiera.com.cn/a/' + str(i)} for i in range(12)]
        edition = {'stories': [
            self.cover_story('a', *reports),
            self.cover_story('b', {'url': 'https://aiera.com.cn/b'}),
        ]}
        now = 100
        calls = []

        def fetch(url, host, *, deadline):
            self.assertEqual(host, 'aiera.com.cn')
            self.assertEqual(deadline, now + 4)
            calls.append(url)
            raise TimeoutError()

        with patch.object(news_hot_covers.time, 'monotonic', return_value=now), \
                patch.object(news_hot_covers.news_article, '_fetch_html', side_effect=fetch):
            result = news_hot_covers.collect(self.root, edition, now + news_hot_covers.BUDGET,
                                             active=lambda: True, read_profile=lambda fn, *args: fn(*args))
        self.assertEqual(result, {'a': None, 'b': None})
        self.assertEqual(calls, [reports[0]['url'], 'https://aiera.com.cn/b', *[r['url'] for r in reports[1:9]]])

        def stale(url, host, *, deadline):
            nonlocal now
            now = deadline + 1
            return b'<html><head><meta property="og:image" content="/cover.jpg"></head></html>', url

        with patch.object(news_hot_covers.time, 'monotonic', side_effect=lambda: now), \
                patch.object(news_hot_covers.news_article, '_fetch_html', side_effect=stale) as request:
            result = news_hot_covers.collect(self.root, edition, now + news_hot_covers.BUDGET,
                                             active=lambda: True, read_profile=lambda fn, *args: fn(*args))
        self.assertEqual(result, {'a': None, 'b': None})
        self.assertLess(request.call_count, len(reports))

    def test_late_failure_rolls_back_edition_and_newly_observed_urls(self):
        prior = self.publish([self.item('https://old.example/old')])
        new = self.item('https://new.example/new', title='Claude 发布新推理模型')
        with closing(sqlite3.connect(self.root / news_hot.DB)) as db, db:
            db.execute("CREATE TRIGGER simulate_disk_full BEFORE INSERT ON ranking BEGIN SELECT RAISE(ABORT, 'disk full'); END;")
        with self.assertRaises(sqlite3.IntegrityError):
            self.publish([new], days=1)
        self.assertEqual(news_hot.current(self.root), prior)
        with closing(sqlite3.connect(self.root / news_hot.DB)) as db, db:
            db.execute('DROP TRIGGER simulate_disk_full')
        self.assertEqual(self.publish([new], days=1)['stories'][0]['title'], new['title'])

    def test_concurrent_publishers_commit_one_complete_day(self):
        examples = [self.item('https://a.example/1'), self.item('https://b.example/2')]
        with ThreadPoolExecutor(max_workers=2) as pool:
            result = list(pool.map(lambda row: self.publish([row]), examples))
        self.assertEqual(result[0], result[1])
        self.assertEqual(news_hot.current(self.root), result[0])

    def test_partial_collection_with_no_candidates_keeps_previous_edition(self):
        previous = self.publish([self.item('https://a.example/first')])
        later = self.now + timedelta(days=1)
        self.assertIsNone(news_hot.publish(self.root, [], later, allow_empty=False))
        self.assertEqual(news_hot.current(self.root), previous)
        retried = news_hot.publish(self.root, [self.item('https://b.example/second')], later, allow_empty=False)
        self.assertEqual(retried['date'], '2026-12-01')

    def test_links_independent_sites_half_life_and_representative(self):
        rows = [
            self.item('https://openai.com/research/release', age=24),
            self.item('https://www.openai.com/research/release?utm_source=hn#post', age=24),
            self.item('https://media.example/report?a=2', age=0, summary='二手报道较长' * 20),
            self.item('https://media.example/report?a=3', age=8),
            self.item('https://old.example/too-old', age=49),
        ]
        ranked = self.publish(rows)['stories']
        self.assertEqual(len(ranked), 1)
        event = ranked[0]
        self.assertEqual(event['score'], 1.5)
        self.assertEqual(len(event['sources']), 2)
        self.assertEqual(len(event['reports']), 3)
        self.assertIn('openai.com', event['representative']['url'])
        self.assertIn('原始来源', event['representative']['reason'])
        self.assertEqual(event['history'], [{'date': '2026-11-30', 'score': 1.5}])
        self.assertRegex(event['id'], r'^[a-f0-9]{24}$')

    def test_following_day_new_site_augments_recent_event_and_old_links_expire(self):
        old = self.item('https://one.example/first', age=12)
        first = self.publish([old])['stories'][0]
        second = self.publish([old, self.item('https://two.example/new', age=-24)], days=1)['stories'][0]
        self.assertEqual(second['id'], first['id'])
        self.assertEqual(len(second['sources']), 2)
        self.assertAlmostEqual(second['score'], 1 + 2 ** -1.5, places=3)
        self.assertEqual(second['history'], [*first['history'], {'date': '2026-12-01', 'score': second['score']}])
        latest = self.publish([old, self.item('https://three.example/fresh', age=-48)], days=2)['stories'][0]
        self.assertEqual(latest['id'], first['id'])
        self.assertEqual(latest['sources'], ['three.example', 'two.example'])
        self.assertEqual(news_hot.story(self.root, first['id']), latest)

    def test_undated_article_not_refreshed_by_duplicate_fetch(self):
        row = self.item('https://one.example/no-date', published_at=None)
        [event] = self.publish([row])['stories']
        report = event['reports'][0]
        self.assertIsNone(report['publishedAt'])
        self.assertEqual((report['activityAt'], report['timeKind']), (self.now.isoformat(), 'collected'))
        self.assertEqual(self.publish([row], days=1)['stories'], [])
        self.assertEqual(self.publish([row], days=12)['stories'], [])

    def test_timestamps_use_submission_and_update_as_labelled_fallbacks(self):
        stamp = self.now.isoformat()
        rows = [self.item('https://one.example/1', title='DeepSeek AI 芯片', published_at=None,
                          submitted_at=stamp, source_id='hn', source_name='Hacker News'),
                self.item('https://two.example/2', title='多模态推理研究', published_at=None, updated_at=stamp)]
        all_reports = [report for s in self.publish(rows)['stories'] for report in s['reports']]
        self.assertEqual({report['timeKind'] for report in all_reports}, {'submitted', 'updated'})
        self.assertTrue(all(r['publishedAt'] is None for r in all_reports))
        self.assertIn('one.example', {r['source'] for r in all_reports})

    def test_undated_history_uses_first_observed_time_for_age_and_score(self):
        observed = (self.now - timedelta(hours=12)).isoformat()
        row = self.item('https://one.example/earlier', published_at=None, first_observed_at=observed)
        [event] = self.publish([row])['stories']
        report = event['reports'][0]
        self.assertEqual((report['activityAt'], report['observedAt'], report['timeKind']),
                         (observed, observed, 'collected'))
        self.assertAlmostEqual(event['score'], 2 ** -.5, places=3)

    def test_late_publication_keeps_cutoff_for_score_and_actual_write_time_for_display(self):
        late = self.now + timedelta(hours=4)
        row = self.item('https://one.example/release')
        edition = news_hot.publish(self.root, [row], self.now, generated_at=late)
        self.assertEqual(edition['stories'][0]['score'], 1)
        self.assertEqual(edition['generated_at'], late.isoformat())
        self.assertEqual(news_hot.current(self.root), edition)

    def test_excludes_future_stale_unsafe_and_non_ai_news(self):
        rows = [self.item('https://one.example/old', age=49), self.item('https://one.example/future', age=-1),
                self.item('https://one.example/other', 'Railway email newsletter'),
                self.item('https://one.example/other2', '世界杯球队获胜', source_id='qbitai'),
                self.item('https://one.example/no') | {'url': 'javascript:alert(1)'}, self.item('https://localhost/story'),
                self.item('https://one.example/within', '微软公布研究进展', summary='这项工作涉及大语言模型的训练方法。')]
        self.assertEqual([s['title'] for s in self.publish(rows)['stories']], ['微软公布研究进展'])

    def test_link_prompts_are_not_summaries_or_a_reason_to_prefer_an_article(self):
        title = 'OpenAI 发布全新编程模型'
        prompt = self.item('https://a.example/x', title, summary='点击查看原文>')
        text = self.item('https://b.example/y', title, summary='阅读原文', body_blocks=[
            {'type': 'p', 'text': '点击查看原文>'}, {'type': 'p', 'text': '新的模型可以生成多种语言的程序。 阅读全文»'}])
        [event] = self.publish([prompt, text])['stories']
        self.assertEqual(event['summary'], '新的模型可以生成多种语言的程序。')
        self.assertEqual(event['representative']['url'], text['url'])
        self.assertIn('', [r['summary'] for r in event['reports']])

    def test_domain_topic_must_be_in_the_headline_or_lead_and_describe_one_story(self):
        embodied = self.item('https://a.example/1', '具身感知：水下机器人的定位训练')
        late = self.item('https://b.example/2', '一家企业公布新品折扣',
                         summary='本次活动覆盖多个销售区域，' * 18 + '相关团队此前也在探索 AI。')
        roundup = self.item('https://c.example/3', '超级市场延长营业时间；几项赛事转播临时调整；AI 模型训练费用下调')
        actual = self.publish([embodied, late, roundup])
        self.assertEqual([row['title'] for row in actual['stories']], [embodied['title']])

    def test_close_paraphrases_merge_but_changes_of_subject_action_version_or_claim_do_not(self):
        titles = [
            'OpenAI 正式发布全新编程模型',
            'OpenAI 推出全新编程模型',
            'OpenAI 计划发布全新编程模型',
            'OpenAI 发布全新编程模型 API',
            'OpenAI 否认发布全新编程模型',
            'OpenAI 发布 GPT-5.2 模型',
            'OpenAI 发布 GPT-5.3 模型',
            'OpenAI launches ChatGPT dashboard for students',
            'OpenAI launches ChatGPT dashboard for teachers',
            'OpenAI 收购 Anthropic',
            'Anthropic 收购 OpenAI',
            'OpenAI 起诉 Apple',
            'OpenAI 反诉 Apple',
            'OpenAI 与大型云服务商签约采购算力资源',
            'OpenAI 与大型云服务商续签采购算力资源',
            'OpenAI 与大型云服务商签约采购算力资源，股价大涨',
            '评论：OpenAI 与大型云服务商签约采购算力资源',
        ]
        rows = [self.item('https://media.example/' + str(i), title) for i, title in enumerate(titles)]
        # Check individually so that top ten truncation cannot hide a false merge.
        for i, j in ((0, 1), (0, 2), (1, 3), (1, 4), (5, 6), (7, 8), (9, 10), (11, 12),
                     (13, 14), (13, 15), (13, 16)):
            root = self.root / f'{i}-{j}'
            count = len(news_hot.publish(root, [rows[i], rows[j]], self.now)['stories'])
            self.assertEqual(count, 1 if (i, j) == (0, 1) else 2, (i, j))

    def test_bilingual_release_combines_independent_reports_without_matching_summaries(self):
        chinese = self.item('https://cn.example/release', 'OpenAI 正式推出 GPT-5.5 模型', age=2,
                            summary='这次产品发布面向日常工作。')
        english = self.item('https://en.example/release', 'OpenAI releases GPT-5.5', age=1,
                            summary='The announcement contains a description of performance and availability.')
        [event] = self.publish([chinese, english])['stories']
        self.assertEqual({report['url'] for report in event['reports']}, {chinese['url'], english['url']})
        self.assertEqual(set(event['sources']), {'cn.example', 'en.example'})
        self.assertAlmostEqual(event['score'], 2 ** (-2 / 24) + 2 ** (-1 / 24), places=3)

    def test_bilingual_release_keeps_the_event_id_when_new_coverage_arrives(self):
        first = self.item('https://openai.com/release', 'OpenAI releases GPT-5.5', age=1)
        [initial] = self.publish([first])['stories']
        following = self.item('https://cn.example/following', 'OpenAI 发布 GPT-5.5 模型', age=-24)
        [event] = self.publish([following], days=1)['stories']
        self.assertEqual(event['id'], initial['id'])
        self.assertEqual(len(event['sources']), 2)
        self.assertEqual(len(event['history']), 2)

    def test_bilingual_signatures_require_the_same_unqualified_release(self):
        chinese = self.item('https://cn.example/release', 'OpenAI 发布 GPT-5.5 模型')
        unrelated = (
            'OpenAI releases GPT-5.6',
            'OpenAI releases Claude Opus 5.5',
            'Anthropic releases GPT-5.5',
            'OpenAI plans to release GPT-5.5',
            'OpenAI denies it releases GPT-5.5',
            'OpenAI releases GPT-5.5 for developers',
            'OpenAI releases GPT-5.5 Enterprise',
            'OpenAI releases GPT-5.5 and launches an AI assistant',
        )
        for index, headline in enumerate(unrelated):
            with self.subTest(headline=headline):
                other = self.item('https://en.example/report', headline)
                path = self.root / str(index)
                self.assertEqual(len(news_hot.publish(path, [chinese, other], self.now)['stories']), 2)

    def test_display_is_capped_and_ties_have_reproducible_order(self):
        rows = [self.item(f'https://press.example/{i}', title=f'AI 模型第{i}版发布', age=i) for i in range(14)]
        a = self.publish(rows)['stories']
        b = news_hot.publish(self.root / 'other', reversed(rows), self.now)['stories']
        self.assertEqual(a, b)
        self.assertEqual([s['title'] for s in a], [row['title'] for row in rows[:10]])


if __name__ == '__main__':
    unittest.main()
