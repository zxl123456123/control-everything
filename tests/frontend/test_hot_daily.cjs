// Render the daily edition with the project's pinned DOM and synthetic feed records.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const root = path.resolve(__dirname, '../..');
const source = name => fs.readFileSync(path.join(root, 'web/workspace', name), 'utf8');

async function fixture(t) {
  const {Window} = await import(pathToFileURL(path.join(root, 'web/workbench-engine/node_modules/happy-dom/lib/index.js')).href);
  const w = new Window({url:'http://localhost/hot', settings:{disableJavaScriptFileLoading:true, disableCSSFileLoading:true}});
  t.after(() => {w.dispatchEvent(new w.Event('pagehide')); w.happyDOM.abort(); w.close();});
  w.document.body.innerHTML = source('hot.html').split('<body>')[1].split('</body>')[0];
  w.hotPagePath = id => id ? '/hot/story/' + encodeURIComponent(id) + '?embedded=1' : '/hot?embedded=1';
  w.eval(source('hot-daily.js'));
  w.eval(source('hot-story.js'));
  return w;
}

const stamp = '2026-11-30T22:00:12Z';
const report = {title:'项目发布新版', url:'https://example.org/release', source:'来源甲', summary:'更新细节',
  publishedAt:null, activityAt:stamp, observedAt:stamp, timeKind:'collected'};
const story = {id:'evt-a',title:'标题中的 <img src=x>',summary:'首个版本', score:0.789, sources:['来源甲'], reports:[report],
  history:[{date:'2026-12-01', score:0.789}], representative:{...report,reason:'源站公告'}};

test('ranking reads the latest edition, retains it on failure, and never substitutes the demo', async t => {
  const w = await fixture(t);
  let result = {edition:null,status:{state:'pending'}};
  w.fetch = async (url, opts) => {
    assert.equal(url, '/api/workspace/news/hot');
    assert.equal(opts.headers['X-Session-Client'], 'panel');
    if (result instanceof Error) throw result;
    return {ok:true,json:async () => result};
  };
  const refresh = w.HotDaily.mountRanking();
  const find = query => w.document.querySelector(query);
  await refresh();
  assert.match(find('#hot-load-status').textContent, /排队/);
  assert.equal(find('.hr-story'), null);
  const edition = {date:'2026-12-01', generated_at:stamp, stories:[story]};
  result = {edition, status:{state:'published'}};
  await refresh();
  assert.equal(find('.hr-story').textContent, story.title);
  assert.equal(find('.hr-story img'), null);
  assert.equal(find('.hr-story').getAttribute('href'), w.hotPagePath(story.id));
  assert.match(find('.desktop-date').textContent, /06:00/);
  assert.match(find('#ranking .intro h1 + p').textContent, /06:31 更新/);
  assert.doesNotMatch(find('#ranking').textContent, /位参与者|11月30日 09:45|固定的本地示例/);
  result = {edition, status:{state:'failed'}};
  await refresh();
  assert.equal(find('.hr-story').textContent, story.title);
  assert.match(find('#hot-load-status').textContent, /最近一期/);
  result = {edition, status:{state:'retry_wait', retry_at:new Date(Date.now() + 30000).toISOString(),
    collection_reason:'hot_history_write_failed'}};
  await refresh();
  assert.match(find('#hot-load-status').textContent, /将于北京时间.*重试/);
  assert.match(find('#hot-load-status').textContent, /未能保存到榜单历史/);
  result = new Error('offline');
  await refresh();
  assert.equal(find('.hr-story').textContent, story.title);
  assert.equal(find('#hot-load-status button').hidden, false);
  result = {edition:{...edition,generated_at:'2026-12-01T22:00:00Z',stories:[]},status:{state:'published'}};
  await refresh();
  assert.equal(find('.hr-story'), null);
  assert.match(find('#hot-load-status').textContent, /本期暂无/);
});

test('daily detail uses the real source, distinguishes collection time and preserves gaps in daily history', async t => {
  const w = await fixture(t);
  const section = w.document.querySelector('#story-root');
  const record = {...story,history:[{date:'2026-11-29',score:0.4},...story.history],
    reports:[report,{...report, title:'链接缺失', url:'javascript:invalid'}]};
  w.renderHotStory(section,record,w.HotDaily.storyDetail(record));
  assert.equal(section.querySelector('h1').textContent, story.title);
  assert.equal(section.querySelector('h1 img'), null);
  assert.equal(section.querySelectorAll('.hs-report a').length, 1);
  const original = section.querySelector('.hs-latest a');
  assert.equal(original.href, report.url);
  assert.equal(original.target, '_blank');
  assert.match(section.querySelector('.hs-report time').textContent, /采集/);
  assert.match(section.querySelector('.hs-latest').textContent, /源站公告/);
  const history = section.querySelector('.hs-daily-history');
  assert.equal(history.querySelectorAll('li').length, 2);
  assert.doesNotMatch(history.textContent, /11-30/);
  assert.doesNotMatch(section.querySelector('#event-heat').textContent, /逐小时/);
});
