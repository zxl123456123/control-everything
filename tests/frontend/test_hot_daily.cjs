// Render the daily edition with the project's pinned DOM and synthetic feed records.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const root = path.resolve(__dirname, '../..');
const source = name => fs.readFileSync(path.join(root, 'web/workspace', name), 'utf8');

test('ranking has a direct update action that stays hidden in the fixed sample', () => {
  const html = source('hot.html');
  assert.ok(/<button[^>]*id="hot-update"[^>]*hidden[^>]*>立即更新<\/button>/.test(html));
  assert.ok(html.includes('id="hot-update-status" role="status"'));
});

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
const cover = {url:'https://assets.example.org/release.png', source_url:report.url};
const hot = '/api/workspace/news/hot';
const catalog = {reader_id:'profile', today:'2026-12-01', current:null, last_nonempty:null, last_nonempty_daily:null, last_attempt:null};
const ok = value => ({ok:true, status:200, json:async () => value});
const tick = () => new Promise(resolve => setImmediate(resolve));
const sourceLog = /部分来源已更新|\d+\s*个来源成功|\d+\s*个(?:来源读取)?失败|最近一次采集|来源设置版本为|设置已变更/;

function collapsedReceipt(w, expected) {
  const details = w.document.getElementById('hot-source-results');
  assert.equal(details.hidden, false);
  assert.equal(details.hasAttribute('open'), false);
  assert.match(details.querySelector('summary').textContent, /查看来源结果/);
  const summary = details.querySelector('#hot-source-summary');
  assert.ok(summary);
  assert.match(summary.textContent, expected);
  for (const id of ['hot-update-status', 'hot-load-status']) {
    assert.doesNotMatch(w.document.getElementById(id).textContent, sourceLog);
  }
  return details;
}

function showDecodedImage(w, image) {
  Object.defineProperty(image, 'naturalWidth', {value:1200});
  image.dispatchEvent(new w.Event('load'));
}

test('first activation locks before bootstrap and follows the returned version, even after another batch', async t => {
  const w = await fixture(t);
  const idA = 'a'.repeat(32), idB = 'b'.repeat(32);
  const day = {date:catalog.today, generated_at:stamp, stories:[story]};
  let bootstrapResolve, op, queries = [], posts = 0;
  const a = {run_id:idA, state:'ready', snapshot_id:idA, finished_at:stamp, successful_sources:1, failed_sources:1,
    sources:[{name:'来源甲',state:'success'}, {name:'来源乙',state:'failed',reason:'timeout'}]};
  w.fetch = async (url, init) => {
    queries.push(url);
    if (url === hot) return ok({edition:day,status:{state:'published'}});
    if (url === hot + '/latest') return ok({...catalog, current:{snapshot_id:idB, story_count:1, as_of:stamp}, last_attempt:{...a,run_id:idB,snapshot_id:idB}});
    if (url === '/api/bootstrap') return new Promise(resolve => {bootstrapResolve = resolve;});
    if (url === hot + '/refresh') {
      posts++;
      op = JSON.parse(init.body).operation_id;
      assert.equal(JSON.parse(init.body).kind, 'daily');
      assert.match(op, /^[a-f0-9]{32}$/);
      assert.equal(init.headers['X-Session-CSRF'], 'test-token');
      return ok({...a, operation_id:op});
    }
    if (url === hot + '/editions/daily/' + idA) return ok({edition:{date:catalog.today,version:idA, as_of:stamp, stories:[]}});
    throw new Error('Unexpected path: ' + url);
  };
  const byId = id => w.document.getElementById(id);
  await w.HotDaily.mountRanking()();
  const button = byId('hot-update');
  button.focus();
  button.click();
  button.click();
  assert.equal(button.textContent, '查看进度');
  assert.equal(byId('hot-progress').open, true);
  assert.equal(byId('hot-progress-title').textContent,'正在更新今日日榜');
  assert.equal(queries.filter(path => path === '/api/bootstrap').length, 1);
  assert.equal(posts, 0);
  bootstrapResolve(ok({csrf_token:'test-token'}));
  await tick(); await tick();
  assert.equal(posts, 1);
  assert.equal(w.document.activeElement, button);
  assert.equal(byId('hot-daily-view').getAttribute('aria-pressed'), 'true');
  assert.equal(byId('hot-progress').open,false);
  assert.match(byId('hot-load-status').textContent, /已读取的来源中暂无符合条件的热点/);
  assert.match(collapsedReceipt(w, /1 个来源成功.*1 个失败/).textContent, /连接超时/);
  assert.equal(queries.includes(hot + '/editions/latest/' + idB), false);
  assert.equal(byId('hot-list').querySelector('.hr-story'), null);
});

test('unknown receipt recovery only reads its own click until the user explicitly starts again', async t => {
  const w = await fixture(t);
  const ids = [], polled = [], byId = id => w.document.getElementById(id);
  w.fetch = async (url, init) => {
    if (url === hot) return ok({edition:null, status:{}});
    if (url === hot + '/latest') return ok(catalog);
    if (url === '/api/bootstrap') return ok({csrf_token:'token'});
    if (url === hot + '/refresh') {
      ids.push(JSON.parse(init.body).operation_id);
      throw new Error('response lost');
    }
    if (url.startsWith(hot + '/operations/')) {
      polled.push(url.split('/').pop());
      return {ok:false,status:404,json:async () => ({error:'unknown_update'})};
    }
    throw new Error('Unexpected path: ' + url);
  };
  await w.HotDaily.mountRanking()();
  byId('hot-update').click();
  await tick();
  assert.equal(ids.length, 1);
  assert.equal(byId('hot-update').textContent, '查询更新结果');
  assert.match(byId('hot-update-status').textContent, /无法确认/);
  assert.doesNotMatch(byId('hot-update-status').textContent, sourceLog);
  byId('hot-update').click();
  await tick();
  w.dispatchEvent(new w.Event('pagehide'));
  const show = new w.Event('pageshow');
  Object.defineProperty(show, 'persisted', {value:true});
  w.dispatchEvent(show);
  await tick();
  assert.deepEqual(polled, [ids[0], ids[0]]);
  assert.equal(ids.length, 1);
  assert.equal(byId('hot-new-update').hidden, false);
  byId('hot-new-update').click();
  await tick();
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
});

test('an active choice of daily ranking survives a late successful completion', async t => {
  const w = await fixture(t);
  let finish;
  const day = {date:catalog.today, generated_at:stamp, stories:[story]};
  const id = 'c'.repeat(32), calls = [];
  w.fetch = async (url, init) => {
    calls.push(url);
    if (url === hot) return ok({edition:day, status:{state:'published'}});
    if (url === hot + '/latest') return ok(catalog);
    if (url === '/api/bootstrap') return ok({csrf_token:'token'});
    if (url === hot + '/refresh') return new Promise(resolve => {
      finish = () => resolve(ok({operation_id:JSON.parse(init.body).operation_id, run_id:id,
        snapshot_id:id, state:'ready', successful_sources:1, failed_sources:0}));
    });
    throw new Error('Unexpected path: ' + url);
  };
  await w.HotDaily.mountRanking()();
  w.document.getElementById('hot-update').click();
  await tick();
  w.document.getElementById('hot-daily-view').click();
  finish();
  await tick();
  assert.equal(w.document.getElementById('hot-daily-view').getAttribute('aria-pressed'), 'true');
  assert.equal(w.document.querySelector('.hr-story').textContent, story.title);
  assert.equal(calls.includes(hot + '/editions/latest/' + id), false);
});

test('after a completed personal update, switching to latest shows the source results for its selected snapshot', async t => {
  const w = await fixture(t), a = 'a'.repeat(32), b = 'b'.repeat(32), c = 'c'.repeat(32);
  const byId = id => w.document.getElementById(id);
  const day = {date:catalog.today, generated_at:stamp, stories:[story]};
  const receipt = (id, name, successes) => ({run_id:id,snapshot_id:id,state:'ready',finished_at:stamp,
    sources:[{name,state:'success'},{name:'网络订阅',state:'failed',reason:'timeout'}],successful_sources:successes,failed_sources:1});
  const resultA = receipt(a, '手动批次甲', 1), resultB = receipt(b, '定时批次乙', 3);
  let newer = false, exactReads = 0;
  w.fetch = async (url, init) => {
    if (url === hot) return ok({edition:day,status:{state:'published'}});
    if (url === hot + '/latest') return ok({...catalog, settings_revision:4, current:{snapshot_id:newer ? b : a, story_count:1, as_of:stamp},
      last_attempt:newer ? {run_id:c,state:'failed',reason:'all_sources_failed',successful_sources:0,failed_sources:4} : resultA});
    if (url === '/api/bootstrap') return ok({csrf_token:'token'});
    if (url === hot + '/refresh') return ok({...resultA, operation_id:JSON.parse(init.body).operation_id});
    if (url === hot + '/editions/latest/' + a) return ok({edition:{snapshot_id:a,as_of:stamp,stories:[story]}});
    if (url === hot + '/editions/latest/' + b) return ok({edition:{snapshot_id:b,as_of:stamp,settings_revision:3,stories:[{...story,title:'第二版'}]}});
    if (url === hot + '/runs/' + b) { exactReads++; return ok(resultB); }
    throw Error('Unexpected path: ' + url);
  };
  await w.HotDaily.mountRanking()();
  byId('hot-latest-view').click();
  await tick();
  byId('hot-update').click();
  await tick();
  assert.match(byId('hot-source-results').textContent, /手动批次甲/);
  assert.equal(byId('hot-update').textContent, '立即更新');
  byId('hot-daily-view').click();
  await tick();
  newer = true;
  byId('hot-latest-view').click();
  await tick();
  assert.equal(exactReads, 1);
  assert.equal(w.document.querySelector('.hr-story').textContent, '第二版');
  assert.match(byId('hot-source-results').textContent, /定时批次乙/);
  assert.doesNotMatch(byId('hot-source-results').textContent, /手动批次甲/);
  const details = collapsedReceipt(w, /3 个来源成功.*1 个失败/);
  assert.match(details.querySelector('#hot-other-attempt').textContent, /最近一次采集.*更新失败.*4 个失败/);
  assert.match(details.textContent, /设置已变更/);
  assert.equal(byId('hot-update').textContent, '立即更新');
});

test('all-source failure retains the displayed edition, focus, version and data time', async t => {
  const w = await fixture(t);
  const day = {date:catalog.today, generated_at:stamp, stories:[story]};
  const queries = [], byId = id => w.document.getElementById(id);
  w.fetch = async (path, options) => {
    queries.push(path);
    if (path === hot) return ok({edition:day, status:{state:'published'}});
    if (path === hot + '/latest') return ok(catalog);
    if (path === '/api/bootstrap') return ok({csrf_token:'token'});
    if (path === hot + '/refresh') return ok({operation_id:JSON.parse(options.body).operation_id,
      run_id:'d'.repeat(32), state:'failed', finished_at:'2026-12-01T13:00:00Z', successful_sources:0, failed_sources:2,
      sources:[{name:'甲',state:'failed',reason:'private_address'}, {name:'乙',state:'failed',reason:'timeout'}]});
    throw Error('unexpected read ' + path);
  };
  await w.HotDaily.mountRanking()();
  const title = w.document.querySelector('.hr-story');
  title.focus();
  const time = w.document.querySelector('.desktop-date').textContent;
  byId('hot-update').click();
  await tick();
  assert.equal(w.document.querySelector('.desktop-date').textContent, time);
  assert.equal(w.document.querySelector('.hr-story'), title);
  assert.equal(w.document.activeElement, title);
  assert.equal(byId('hot-update').textContent, '重试更新');
  assert.match(byId('hot-update-status').textContent, /更新失败/);
  assert.match(collapsedReceipt(w, /0 个来源成功.*2 个失败/).textContent, /公开网络检查/);
  assert.equal(queries.filter(path => path.startsWith(hot + '/editions/latest/')).length, 0);
});

test('a fresh document recovers its own unresolved click with a GET in the matching profile', async t => {
  const id = 'd'.repeat(32), run = 'c'.repeat(32), w = await fixture(t);
  w.sessionStorage.setItem('ce.hot.operation.profile.daily', JSON.stringify({id,run:null,date:catalog.today}));
  const requests = [];
  const day = {date:catalog.today, generated_at:stamp, stories:[story]};
  w.fetch = async (path, init) => {
    requests.push([path, init.method || 'GET']);
    if (path === hot) return ok({edition:day,current_daily:{...day,version:run,as_of:stamp},today:catalog.today,status:{state:'published'}});
    if (path === hot + '/latest') return ok({...catalog, last_attempt:{state:'failed',run_id:'e'.repeat(32)}});
    if (path === hot + '/operations/' + id) return ok({operation_id:id,run_id:run,state:'ready',snapshot_id:run,
      successful_sources:3,failed_sources:0,finished_at:stamp});
    throw Error('Unexpected recovery call ' + path);
  };
  await w.HotDaily.mountRanking()();
  await tick();
  assert.equal(JSON.parse(w.sessionStorage.getItem('ce.hot.operation.profile.daily')).terminal, true);
  assert.equal(w.document.getElementById('hot-daily-view').getAttribute('aria-pressed'), 'true');
  collapsedReceipt(w, /3 个来源成功.*0 个失败/);
  assert.deepEqual(requests.map(([, method]) => method), ['GET','GET','GET']);
  assert.equal(requests[2][0], hot + '/operations/' + id);
});

for (const failed of ['daily', 'latest']) {
  test('cold reading still displays the independent edition when ' + failed + ' is unavailable', async t => {
    const w = await fixture(t), id = 'e'.repeat(32), day = {date:catalog.today, generated_at:stamp, stories:[story]};
    const failure = {ok:false,status:503,json:async () => ({error:'unavailable'})};
    const queried = [];
    w.fetch = async (path, init) => {
      queried.push(init.method || 'GET');
      if (path === hot) return failed === 'daily' ? failure : ok({edition:day,status:{state:'published'}});
      if (path === hot + '/latest') return failed === 'latest' ? failure : ok({...catalog,
        current:{snapshot_id:id, as_of:stamp, story_count:1}, last_attempt:{state:'ready',snapshot_id:id,successful_sources:1,failed_sources:0}});
      if (path === hot + '/editions/latest/' + id) return ok({edition:{snapshot_id:id, as_of:stamp, stories:[story]}});
      throw Error('Unexpected path: ' + path);
    };
    await w.HotDaily.mountRanking()();
    assert.match(w.document.getElementById('hot-load-status').textContent, failed === 'daily' ? /日榜暂时无法读取/ : /即时热点暂时无法读取/);
    if (failed === 'daily') {
      assert.equal(w.document.getElementById('hot-daily-view').getAttribute('aria-pressed'),'true');
      w.document.getElementById('hot-latest-view').click(); await tick();
    }
    assert.equal(w.document.querySelector('.hr-story')?.textContent, story.title);
    assert.equal(w.document.documentElement.dataset.hotKind, failed === 'daily' ? 'latest' : 'daily');
    assert.ok(queried.every(method => method === 'GET'));
  });
}

test('cold opening stays on today even when its daily edition and latest instant are empty', async t => {
  const w = await fixture(t), date = '2026-11-30', id = 'e'.repeat(32);
  const previous = {date, generated_at:stamp, stories:[story]};
  w.hotPagePath = (event,kind,version) => '/news?kind=' + kind + '&version=' + version + (event ? '&event=' + event : '');
  const requests = [];
  w.fetch = async (path, init) => {
    requests.push([path, init.method || 'GET']);
    if (path === hot) return ok({edition:{date:catalog.today, generated_at:stamp, stories:[]},status:{state:'published'}});
    if (path === hot + '/latest') return ok({...catalog,current:{snapshot_id:id,as_of:stamp,story_count:0},last_nonempty_daily:date});
    if (path === hot + '/editions/daily/' + date) return ok({edition:previous});
    if (path === hot + '/editions/latest/' + id) return ok({edition:{snapshot_id:id,as_of:stamp,settings_revision:5,stories:[]}});
    if (path === hot + '/runs/' + id) return ok({run_id:id,snapshot_id:id,state:'ready',successful_sources:2,failed_sources:0});
    throw Error('Unexpected path: ' + path);
  };
  await w.HotDaily.mountRanking()();
  assert.equal(w.document.documentElement.dataset.hotVersion, catalog.today);
  const older = w.document.getElementById('hot-previous-version');
  assert.equal(older.hidden, true);
  w.document.getElementById('hot-latest-view').click();
  await tick();
  assert.equal(w.document.documentElement.dataset.hotVersion, id);
  assert.match(w.document.getElementById('hot-load-status').textContent, /全部来源.*暂无/);
  assert.match(w.document.getElementById('hot-source-results').textContent, /来源设置版本为 5/);
  assert.match(older.textContent, /2026-11-30/);
  assert.equal(requests.every(([, method]) => method === 'GET'), true);
});

test('ranking reads the latest edition, retains it on failure, and never substitutes the demo', async t => {
  const w = await fixture(t);
  let result = {edition:null,status:{state:'pending'}};
  w.fetch = async (url, opts) => {
    if (url === hot + '/latest') return ok(catalog);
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
  const edition = {date:'2026-12-01', as_of:'2026-12-01T08:25:00+08:00', generated_at:stamp, stories:[story]};
  result = {edition, status:{state:'published'}};
  await refresh();
  assert.equal(find('.hr-story').textContent, story.title);
  assert.equal(find('.hr-story img'), null);
  assert.equal(find('.hr-story').getAttribute('href'), w.hotPagePath(story.id));
  assert.match(find('.desktop-date').textContent, /2026-12-01 日榜 · 截至 08:25/);
  assert.equal(find('#ranking .intro h1 + p').textContent, '1 件热点');
  assert.doesNotMatch(find('#ranking .intro').textContent, /06:31/);
  result = {edition, status:{state:'failed', reason:'no_window_observations'}};
  await refresh();
  assert.equal(find('#hot-load-status').hidden, true);
  assert.doesNotMatch(find('#ranking').textContent, /位参与者|11月30日 09:45|固定的本地示例/);
  result = {edition, status:{state:'failed'}};
  await refresh();
  assert.equal(find('.hr-story').textContent, story.title);
  assert.match(find('#hot-load-status').textContent, /本期暂未更新/);
  result = {edition, status:{state:'retry_wait', retry_at:new Date(Date.now() + 30000).toISOString(),
    collection_reason:'hot_history_write_failed'}};
  await refresh();
  assert.match(find('#hot-load-status').textContent, /将于北京时间.*重试/);
  assert.doesNotMatch(find('#hot-load-status').textContent, /未能保存到榜单历史/);
  assert.match(find('#hot-source-results').textContent, /未能保存到榜单历史/);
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

test('same-edition covers update in place on cards and rows without moving focus', async t => {
  const w = await fixture(t);
  const records = [story, {...story,id:'evt-b',cover:null},
    {...story,id:'evt-c',cover:{...cover,source_url:'https://other.example.org/story'}}, {...story,id:'evt-d',title:'第四条'}];
  let stories = records;
  w.fetch = async path => path === hot + '/latest' ? ok(catalog) : ok({edition:{date:'2026-12-01',generated_at:stamp,stories},status:{state:'published'}});
  const refresh = w.HotDaily.mountRanking();
  await refresh();
  const card = w.document.querySelector('[data-event-id="evt-a"]');
  const row = w.document.querySelector('[data-event-id="evt-d"]');
  const title = card.querySelector('.hr-story');
  title.focus();
  assert.equal(w.document.activeElement, title);
  assert.equal(w.document.querySelector('#hot-list img'), null);

  stories = [{...story,cover}, records[1], records[2], {...records[3],cover}];
  await refresh();
  assert.equal(w.document.querySelector('[data-event-id="evt-a"]'), card);
  assert.equal(w.document.querySelector('[data-event-id="evt-d"]'), row);
  assert.equal(w.document.activeElement, title);
  assert.equal(w.document.querySelectorAll('#hot-list img').length, 2);
  const photo = card.querySelector('.hr-cover img');
  assert.equal(photo.referrerPolicy, 'no-referrer');
  assert.equal(photo.src, cover.url);
  assert.equal(photo.parentElement.hidden, true);
  showDecodedImage(w, photo);
  assert.equal(photo.parentElement.hidden, false);
  row.querySelector('img').dispatchEvent(new w.Event('error'));
  assert.equal(row.querySelector('.hr-cover').hidden, true);
  await refresh();
  assert.equal(row.querySelector('img'), null);
  assert.equal(card.querySelector('img'), photo);
});

test('detail shows only a decodable HTTPS cover that links to a report in the event', async t => {
  const w = await fixture(t);
  const section = w.document.querySelector('#story-root');
  const record = {...story,cover};
  w.renderHotStory(section,record,w.HotDaily.storyDetail(record));
  const image = section.querySelector('.hs-cover img');
  assert.equal(image.src, cover.url);
  assert.equal(image.referrerPolicy, 'no-referrer');
  const source = section.querySelector('.hs-cover a');
  assert.equal(source.href, report.url);
  assert.equal(source.target, '_blank');
  const slot = section.querySelector('.hs-cover');
  assert.equal(slot.hidden, true);
  showDecodedImage(w, image);
  assert.equal(slot.hidden, false);
  for (const wrong of [{...cover,url:'http://assets.example.org/release.png'},
    {...cover,url:'https://reader@assets.example.org/release.png'}, {...cover,source_url:'https://example.org/elsewhere'}]) {
    const rejected = {...story,cover:wrong};
    w.renderHotStory(section,rejected,w.HotDaily.storyDetail(rejected));
    assert.equal(section.querySelector('.hs-cover').hidden, true);
    assert.equal(section.querySelector('.hs-cover img'), null);
  }
});

test('visible pending covers use a bounded five-second polling window and preserve publication priority', async t => {
  const w = await fixture(t);
  let now = 0;
  let nextId = 0;
  let reads = 0;
  const timers = new Map();
  w.Date = class extends Date { static now() { return now; } };
  w.setTimeout = (callback,delay) => { const id = ++nextId; timers.set(id, {callback,delay}); return id; };
  w.clearTimeout = id => timers.delete(id);
  let edition = {date:'2026-12-01',generated_at:stamp,stories:[story]};
  let status = {state:'published'};
  w.fetch = async path => { if (path === hot + '/latest') return ok(catalog); reads++; return ok({edition,status}); };
  const refresh = w.HotDaily.mountRanking();
  async function advance(expected) {
    assert.equal(timers.size, 1);
    const [id, {callback,delay}] = [...timers.entries()][0];
    assert.equal(delay, expected);
    timers.delete(id);
    now += delay;
    await callback();
  }
  await refresh();
  for (let tick = 0; tick < 24; tick++) await advance(5000);
  assert.equal(now, 120000);
  assert.equal(reads, 25);
  assert.equal([...timers.values()][0].delay, 60000);
  w.dispatchEvent(new w.Event('pagehide'));
  assert.equal(timers.size, 0);
  await refresh();
  assert.equal(reads, 25);
  const shown = new w.Event('pageshow');
  Object.defineProperty(shown, 'persisted', {value:true});
  status = {state:'retry_wait',retry_at:new Date(now + 20000).toISOString()};
  w.dispatchEvent(shown);
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  assert.equal(reads, 26);
  assert.equal([...timers.values()][0].delay, 21000);
  status = {state:'published'};
  await advance(21000);
  assert.equal([...timers.values()][0].delay, 5000);
  edition = {...edition,stories:[{...story,cover:null}]};
  await advance(5000);
  assert.equal([...timers.values()][0].delay, 60000);
});

test('each ranking can reopen its own wait dialog and recover its result from a shared batch', async t => {
  const w = await fixture(t), byId = id => w.document.getElementById(id);
  const batch = 'f'.repeat(32), snapshot = 'a'.repeat(32), posts = [], checks = [], polls = [];
  const dayVersion = 'b'.repeat(32);
  const day = {date:catalog.today,version:dayVersion,as_of:stamp,stories:[story],
    receipt:{kind:'daily',snapshot_id:dayVersion,state:'ready',run_id:'e'.repeat(32),successful_sources:1,
      sources:[{name:'上次成功的来源',state:'success'}]}};
  const scheduleTimer = w.setTimeout.bind(w);
  w.setTimeout = (handler, delay, ...args) => {
    if (delay !== 1500) return scheduleTimer(handler,delay,...args);
    polls.push(handler); return -polls.length;
  };
  w.fetch = async (url, init) => {
    if (url === hot) return ok({today:catalog.today,current_daily:day,scheduled_daily:null,status:{}});
    if (url === hot + '/latest') return ok(catalog);
    if (url === '/api/bootstrap') return ok({csrf_token:'token'});
    if (url === hot + '/refresh') {
      const op = JSON.parse(init.body); posts.push(op);
      return ok({...op,run_id:batch,date:catalog.today,state:'running'});
    }
    if (url.startsWith(hot + '/operations/')) {
      const op = posts.find(item => url.endsWith('/' + item.operation_id)); checks.push(op.kind);
      const ready = op.kind === 'latest';
      return ok({...op,run_id:batch,date:catalog.today,state:ready ? 'ready' : 'failed',
        reason:ready ? null : 'snapshot_write_failed',snapshot_id:ready ? snapshot : null,successful_sources:1,failed_sources:0});
    }
    if (url === hot + '/editions/latest/' + snapshot) return ok({edition:{snapshot_id:snapshot,as_of:stamp,stories:[story]}});
    throw Error('Unexpected request: ' + url);
  };
  await w.HotDaily.mountRanking()();
  byId('hot-update').click(); await tick();
  assert.equal(byId('hot-progress-title').textContent,'正在更新今日日榜');
  byId('hot-progress-dismiss').click();
  byId('hot-update').click();
  assert.equal(byId('hot-progress').open,true);
  assert.equal(posts.length,1);
  byId('hot-progress-dismiss').click();
  byId('hot-latest-view').click(); await tick();
  byId('hot-update').click(); await tick();
  assert.equal(byId('hot-progress-title').textContent,'正在更新最新热点');
  assert.deepEqual(posts.map(op=>op.kind),['daily','latest']);
  assert.notEqual(posts[0].operation_id,posts[1].operation_id);
  await Promise.all(polls.splice(0).map(run=>run())); await tick();
  assert.deepEqual(checks,['daily','latest']);
  assert.equal(byId('hot-progress').open,false);
  assert.equal(w.document.documentElement.dataset.hotVersion,snapshot);
  byId('hot-daily-view').click(); await tick();
  assert.equal(w.document.documentElement.dataset.hotVersion,day.version);
  assert.equal(byId('hot-update').textContent,'重试更新');
  assert.match(byId('hot-update-status').textContent,/暂未保存/);
  assert.doesNotMatch(byId('hot-source-results').textContent,/上次成功的来源/);
  byId('hot-update').click(); await tick();
  assert.deepEqual(posts.map(op=>op.kind),['daily','latest','daily']);
});

test('daily opens the current manual edition and labels the archived scheduled edition with its original time', async t => {
  const w = await fixture(t), byId = id => w.document.getElementById(id);
  const scheduled = {date:catalog.today,version:catalog.today,as_of:'2026-12-01T06:31:00+08:00',stories:[story]};
  const manual = {...scheduled,version:'a'.repeat(32),as_of:'2026-12-01T15:30:00+08:00',stories:[{...story,title:'新增报道'}]};
  w.hotPagePath = (_,kind,version) => '/news?kind=' + kind + '&version=' + version;
  let opened = false;
  w.fetch = async url => {
    if (url === hot) return ok({today:catalog.today,edition:scheduled,current_daily:manual,scheduled_daily:scheduled,status:{}});
    if (url === hot + '/latest') return ok(catalog);
    if (url === hot + '/editions/daily/' + scheduled.version) {opened=true;return ok({edition:scheduled});}
    throw Error('Unexpected request: '+url);
  };
  await w.HotDaily.mountRanking()();
  assert.equal(w.document.documentElement.dataset.hotVersion,manual.version);
  assert.match(w.document.querySelector('.desktop-date').textContent,/15:30/);
  assert.match(byId('hot-previous-version').textContent,/查看 06:31 定时版/);
  assert.equal(byId('hot-previous-version').getAttribute('href'),w.hotPagePath(null,'daily',scheduled.version));
  w.document.documentElement.dataset.hotKind='daily';w.document.documentElement.dataset.hotVersion=scheduled.version;
  await w.HotDaily.mountRanking()();
  assert.equal(opened,true);
  assert.equal(byId('hot-previous-version').textContent,'返回今日日榜');
  assert.equal(byId('hot-previous-version').getAttribute('href'),w.hotPagePath(null,'daily',manual.version));
});

for (const pinned of [false, true]) {
  test('a fresh page reads source results from the ' + (pinned ? 'specific' : 'current') + ' manual daily edition', async t => {
    const w = await fixture(t), byId = id => w.document.getElementById(id);
    const daily = (version, name) => ({
      version, date:catalog.today, as_of:stamp, stories:[story],
      receipt:{kind:'daily', date:catalog.today, state:'ready', snapshot_id:version, run_id:'f'.repeat(32),
        finished_at:stamp, successful_sources:1, failed_sources:1, sources:[
          {name,state:'success'}, {name:'中断的订阅',state:'failed',reason:'timeout'},
        ]},
    });
    const current = daily('a'.repeat(32),'当前日榜来源'), old = daily('b'.repeat(32),'较早版本来源');
    const instant = 'd'.repeat(32);
    const exactReads = [];
    if (pinned) Object.assign(w.document.documentElement.dataset,{hotKind:'daily',hotVersion:old.version});
    w.fetch = async (url, init) => {
      assert.equal(init.method || 'GET','GET');
      if (url === hot) return ok({today:catalog.today,current_daily:current,status:{}});
      if (url === hot + '/latest') return ok({...catalog,current:{snapshot_id:instant,story_count:1},
        last_attempt:{kind:'latest',state:'ready',snapshot_id:instant,run_id:'f'.repeat(32),sources:[{name:'即时榜来源',state:'success'}]}});
      if (url === hot + '/editions/daily/' + old.version) { exactReads.push(url); return ok({edition:old}); }
      if (url === hot + '/editions/latest/' + instant) return ok({edition:{snapshot_id:instant,as_of:stamp,stories:[story]}});
      throw Error('Unexpected request: ' + url);
    };
    await w.HotDaily.mountRanking()();
    const details = collapsedReceipt(w,/1 个来源成功.*1 个失败/);
    assert.match(details.textContent,pinned ? /较早版本来源/ : /当前日榜来源/);
    assert.doesNotMatch(details.textContent,pinned ? /当前日榜来源|即时榜来源/ : /较早版本来源|即时榜来源/);
    assert.equal(exactReads.length,pinned ? 1 : 0);
    byId('hot-latest-view').click(); await tick();
    assert.match(details.textContent,/即时榜来源/);
    assert.doesNotMatch(details.textContent,/当前日榜来源|较早版本来源/);
    byId('hot-daily-view').click(); await tick();
    assert.match(details.textContent,/当前日榜来源/);
    assert.doesNotMatch(details.textContent,/即时榜来源|较早版本来源/);
  });
}

test('the daily-time shortcut saves only the schedule, shows its next deadline and handles another editor', async t => {
  const w = await fixture(t), doc = w.document;
  doc.documentElement.setAttribute('data-daily-hot','');
  const schedule = {time:'06:31',revision:0,next_run_at:'2026-12-02T06:31:00+08:00',timezone:'Asia/Shanghai'};
  const posts=[];
  w.fetch=async (url,opts)=>{
    if(url === '/api/bootstrap')return ok({csrf_token:'token'});
    assert.equal(url,hot+'/schedule');
    if(opts.method !== 'POST')return ok({...schedule});
    const body=JSON.parse(opts.body);posts.push(body);
    if(body.revision!==schedule.revision)return {ok:false,status:409,json:async()=>({...schedule})};
    Object.assign(schedule,{time:body.time,revision:body.revision+1,next_run_at:'2026-12-02T'+body.time+':00+08:00'});
    return ok({...schedule});
  };
  w.eval(source('news-settings.js'));w.eval(source('hot-source-settings.js'));await tick();
  const adjust=doc.getElementById('hot-adjust-time');adjust.click();await tick();
  const dialog=doc.querySelector('.news-settings-dialog'),time=dialog.querySelector('input[type=time]');
  const save=Array.from(dialog.querySelectorAll('button')).find(el=>el.textContent==='保存时间');
  assert.equal(dialog.open,true);assert.equal(time.value,'06:31');
  assert.equal(dialog.getAttribute('aria-label'),'调整日榜时间');
  const [primary,close] = dialog.querySelectorAll('footer button');
  assert.equal(primary,save);assert.equal(save.type,'submit');assert.equal(close.textContent,'完成');
  time.value='08:00';time.dispatchEvent(new w.Event('input'));assert.equal(close.textContent,'取消');
  dialog.querySelector('form').requestSubmit();await tick();
  assert.deepEqual(posts,[{revision:0,time:'08:00'}]);
  assert.match(dialog.textContent,/下次出榜.*08:00/);assert.match(doc.getElementById('hot-schedule-label').textContent,/08:00/);
  assert.equal(close.textContent,'完成');
  Object.assign(schedule,{time:'09:00',revision:2});time.value='07:45';save.click();await tick();
  assert.match(dialog.textContent,/其他窗口.*09:00/);assert.equal(time.value,'09:00');
  assert.deepEqual(posts[1],{revision:1,time:'07:45'});
  close.click();await tick();assert.equal(dialog.open,false);assert.equal(doc.activeElement,adjust);
});
