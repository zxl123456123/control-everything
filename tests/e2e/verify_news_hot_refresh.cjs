/* Run with the isolated gateway's controlled subscription fixture. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const {chromium} = require('playwright');

const origin = process.env.NEWS_PREVIEW_ORIGIN;
const output = fs.realpathSync(process.env.NEWS_EVIDENCE_DIR);
const modeFile = fs.realpathSync(process.env.NEWS_FIXTURE_MODE_FILE);
assert.equal(new URL(origin).hostname, '127.0.0.1');
assert.equal(modeFile, path.join(output, 'source-mode.txt'));
const api = origin + '/api/workspace/news/hot';
const headers = {'X-Session-Client': 'panel'};
const report = {checks: [], errors: [], requests: []};

async function get(page, url) {
  const response = await page.request.get(url, {headers});
  assert.equal(response.status(), 200, url);
  return response.json();
}

async function completed(page, operationId) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const response = await page.request.get(api + '/operations/' + operationId, {headers});
    if (response.ok()) {
      const receipt = await response.json();
      if (receipt.state !== 'running') return receipt;
    } else assert.equal(response.status(), 404);
    await delay(100);
  }
  throw new Error('No terminal receipt for the clicked operation.');
}

function refreshCount() {
  return report.requests.filter(row => row.method === 'POST' && row.path.endsWith('/hot/refresh')).length;
}

async function clickUpdate(page, frame, kind) {
  const before = refreshCount();
  const sent = page.waitForRequest(req => req.url() === api + '/refresh' && req.method() === 'POST');
  await frame.locator('#hot-update').click();
  const {operation_id: id, kind: target} = (await sent).postDataJSON();
  assert.equal(target, kind);
  assert.match(id, /^[a-f0-9]{32}$/);
  assert.equal(refreshCount(), before + 1);
  return id;
}

async function openStudio(page, width) {
  await page.setViewportSize({width, height:width < 600 ? 844 : 900});
  await page.goto(origin + '/studio#home');
  if (width < 600) {
    await page.getByRole('button', {name:'打开导航'}).click();
    await page.getByRole('dialog').getByRole('link', {name:'新闻', exact:true}).click();
  } else {
    await page.locator('#studio-rail').getByRole('link', {name:'新闻', exact:true}).click();
  }
  const frame = page.frameLocator('iframe.ce-hot-frame');
  await frame.locator('html[data-hot-kind=daily] .hr-story').first().waitFor();
  return frame;
}

async function checkSelection(frame, kind, version) {
  const selector = 'html[data-hot-kind=' + kind + '][data-hot-version="' + version + '"] #hot-' + kind + '-view[aria-pressed=true]';
  await frame.locator(selector).waitFor();
}

async function screenshot(page, name) {
  await page.screenshot({path:path.join(output, name + '.png')});
}

const diagnostic = /部分来源已更新|\d+\s*个来源成功|\d+\s*个(?:来源读取)?失败|最近一次采集|连接超时|来源设置版本为|设置已变更/;

async function expectNoVisibleDiagnostics(frame) {
  const visible = await frame.locator('#ranking').getByText(diagnostic).filter({visible:true}).allTextContents();
  assert.deepEqual(visible, [], 'Source diagnostics must be hidden while reading the ranking');
}

async function inspectSources(page, frame, successful, failed, screenshotName) {
  const details = frame.locator('#hot-source-results');
  const toggle = details.getByText('查看来源结果', {exact:true});
  await toggle.waitFor();
  assert.equal(await details.evaluate(el => el.open), false);
  const summary = details.locator('#hot-source-summary');
  assert.equal(await summary.isVisible(), false);
  await expectNoVisibleDiagnostics(frame);
  await screenshot(page, screenshotName);
  await toggle.press('Enter');
  await summary.waitFor();
  assert.match(await summary.innerText(), new RegExp(successful + ' 个来源成功.*' + failed + ' 个失败'));
  const rows = await details.locator('li:visible').allInnerTexts();
  assert.equal(rows.filter(row => row.includes(' · 成功')).length, successful);
  assert.equal(rows.filter(row => row.includes(' · 失败')).length, failed);
  assert.equal(rows.filter(row => row.includes('超时')).length, failed);
  await screenshot(page, screenshotName + '-details');
  await toggle.press('Enter');
  await summary.waitFor({state:'hidden'});
  await expectNoVisibleDiagnostics(frame);
  return rows;
}

async function anotherClient(page) {
  const operationId = randomUUID().replaceAll('-', '');
  const {csrf_token: csrf} = await get(page, origin + '/api/bootstrap');
  const response = await page.request.post(api + '/refresh', {
    headers:{...headers, 'Origin':origin, 'X-Session-CSRF':csrf}, data:{operation_id:operationId},
  });
  assert.equal(response.status(), 202);
  return completed(page, operationId);
}

async function checkPartialAndReturn(page, frame, daily) {
  assert.deepEqual(await frame.locator('.hr-story').allTextContents(), daily.stories.map(s => s.title));
  assert.equal(refreshCount(), 0);
  await expectNoVisibleDiagnostics(frame);
  await screenshot(page, 'desktop-daily');
  const operation = await clickUpdate(page, frame, 'daily');
  const progress = frame.locator('#hot-progress');
  await progress.waitFor();
  assert.match(await progress.innerText(), /今日日榜/);
  await screenshot(page, 'desktop-progress');
  await frame.locator('#hot-progress-dismiss').click();
  const receipt = await completed(page, operation);
  assert.equal(receipt.state, 'ready');
  assert.equal(receipt.successful_sources, 3);
  assert.equal(receipt.failed_sources, 5);
  await checkSelection(frame, 'daily', receipt.snapshot_id);
  const titles = await frame.locator('.hr-story').allTextContents();
  const {edition} = await get(page, api + '/editions/daily/' + receipt.snapshot_id);
  assert.ok(edition.stories.length > 0);
  assert.deepEqual(titles, edition.stories.map(s => s.title));
  const lines = await inspectSources(page, frame, 3, 5, 'desktop-partial');
  const alternate = frame.locator('#hot-previous-version');
  await alternate.click();
  await checkSelection(frame, 'daily', daily.date);
  assert.deepEqual(await frame.locator('.hr-story').allTextContents(), daily.stories.map(s => s.title));
  await alternate.click();
  await checkSelection(frame, 'daily', receipt.snapshot_id);
  const link = frame.locator('.hr-story').last();
  await link.focus();
  const href = new URL(await link.getAttribute('href'), origin);
  assert.equal(href.searchParams.get('version'), receipt.snapshot_id);
  const title = await link.textContent();
  await link.press('Enter');
  await frame.getByRole('heading', {name:title, exact:true, level:1}).waitFor();
  await screenshot(page, 'desktop-detail');
  const second = await anotherClient(page);
  assert.notEqual(second.snapshot_id, receipt.snapshot_id);
  const before = refreshCount();
  await frame.locator('.hs-crumb a').click();
  await checkSelection(frame, 'daily', receipt.snapshot_id);
  assert.deepEqual(await frame.locator('.hr-story').allTextContents(), titles);
  assert.equal(await frame.locator('.hr-story:focus').textContent(), title);
  assert.equal(refreshCount(), before);
  report.checks.push({scenario:'partial and original version on return', operation, version:receipt.snapshot_id,
    sources:lines, titles, newerVersion:second.snapshot_id, returnedFocus:title});
  await page.reload();
  await checkSelection(frame, 'daily', receipt.snapshot_id);
  return edition;
}

async function checkFailure(page, frame, daily) {
  await frame.locator('#hot-daily-view').click();
  await frame.locator('html[data-hot-kind=daily] .hr-story').first().waitFor();
  const before = await frame.locator('.desktop-date').innerText();
  fs.writeFileSync(modeFile, 'failed', 'utf8');
  const operation = await clickUpdate(page, frame, 'daily');
  await frame.locator('#hot-progress-dismiss').click();
  const readingPosition = () => frame.locator('html').evaluate(el => ({
    y: el.ownerDocument.defaultView.scrollY, focus: el.ownerDocument.activeElement.id,
  }));
  const position = await readingPosition();
  const receipt = await completed(page, operation);
  assert.equal(receipt.state, 'failed');
  assert.equal(receipt.snapshot_id, null);
  assert.equal(receipt.failed_sources, 8);
  await frame.getByRole('button', {name:'重试更新', exact:true}).waitFor();
  assert.deepEqual(await frame.locator('.hr-story').allTextContents(), daily.stories.map(s => s.title));
  assert.equal(await frame.locator('.desktop-date').innerText(), before);
  assert.equal(position.focus, 'hot-update');
  assert.deepEqual(await readingPosition(), position);
  await frame.locator('#hot-update-status').getByText(/更新失败/).waitFor();
  await inspectSources(page, frame, 0, 8, 'desktop-failed');
  report.checks.push({scenario:'all sources fail; daily edition stays readable', operation,
    failed:receipt.failed_sources, editionTime:before, attemptTime:receipt.finished_at});
}

async function checkLostReply(page, frame) {
  fs.writeFileSync(modeFile, 'partial', 'utf8');
  await frame.locator('#hot-latest-view').click();
  await page.route(api + '/refresh', async route => {
    const accepted = await route.fetch();
    assert.equal(accepted.status(), 202);
    await route.abort('failed');
  }, {times:1});
  const operation = await clickUpdate(page, frame, 'latest');
  await frame.locator('#hot-progress').waitFor({state:'hidden'});
  const query = frame.getByRole('button', {name:'查询更新结果'});
  await query.waitFor();
  await frame.locator('#hot-update-status').getByText(/无法确认/).waitFor();
  await expectNoVisibleDiagnostics(frame);
  const before = refreshCount();
  const receipt = await completed(page, operation);
  const observed = page.waitForRequest(req => req.method() === 'GET' && req.url() === api + '/operations/' + operation);
  await query.click();
  await observed;
  await checkSelection(frame, 'latest', receipt.snapshot_id);
  assert.equal(refreshCount(), before);
  await screenshot(page, 'desktop-recovered');
  report.checks.push({scenario:'lost POST response recovered by original operation GET', operation,
    recoveredVersion:receipt.snapshot_id, additionalPosts:refreshCount() - before});
}

async function checkEmptyOnPhone(page, originalDaily) {
  const frame = await openStudio(page, 390);
  await screenshot(page, 'mobile-daily');
  await frame.locator('#hot-source-settings').click();
  const dialog = frame.getByRole('dialog', {name:'来源与更新'});
  await dialog.waitFor();
  const settings = await get(page, origin + '/api/workspace/news/settings');
  for (const source of settings.settings.sources.filter(s => s.enabled).slice(0, 3)) {
    const summary = dialog.getByText(source.name, {exact:true});
    await summary.click();
    await summary.locator('..').getByLabel('排除关键词（逗号分隔）').fill('测试方法');
  }
  await dialog.getByRole('button', {name:'保存设置'}).click();
  await dialog.waitFor({state:'hidden'});
  await frame.locator('#hot-latest-view').click();
  const operation = await clickUpdate(page, frame, 'latest');
  await frame.locator('#hot-progress-dismiss').click();
  const receipt = await completed(page, operation);
  assert.equal(receipt.state, 'ready');
  assert.equal(receipt.successful_sources, 3);
  assert.equal(receipt.failed_sources, 5);
  await checkSelection(frame, 'latest', receipt.snapshot_id);
  await frame.locator('#hot-load-status').getByText(/已读取的来源中暂无符合条件的热点/).waitFor();
  assert.equal(await frame.locator('.hr-story').count(), 0);
  const older = frame.locator('#hot-previous-version');
  await older.waitFor();
  assert.notEqual(new URL(await older.getAttribute('href'), origin).searchParams.get('version'), receipt.snapshot_id);
  assert.ok(await frame.locator('html').evaluate(el => el.scrollWidth <= el.clientWidth));
  const before = refreshCount();
  await inspectSources(page, frame, 3, 5, 'mobile-empty');
  await older.click();
  await frame.locator('.hr-story').first().waitFor();
  await screenshot(page, 'mobile-prior-readable');
  assert.deepEqual((await get(page, api)).edition, originalDaily);
  assert.equal(refreshCount(), before);
  report.checks.push({scenario:'mobile partial-success empty edition and readable previous version', operation,
    version:receipt.snapshot_id, sourceCount:receipt.sources.length, formalEditionPreserved:true});
}

async function observedPage(browser) {
  const page = await browser.newPage({reducedMotion:'reduce'});
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => report.errors.push(error.message));
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/workspace/news/hot')) {
      report.requests.push({method:req.method(), path:url.pathname});
    }
  });
  return page;
}

async function checkTimeSetting(page, frame, original) {
  await frame.locator('#hot-adjust-time').click();
  const dialog = frame.locator('.news-settings-dialog[open]');
  const input = dialog.locator('input[type=time]');
  assert.equal(await input.inputValue(), '06:31');
  await input.fill('08:15');
  const saved = page.waitForResponse(res => res.request().method() === 'POST' && res.url() === api + '/schedule');
  await input.press('Enter');
  const data = await (await saved).json();
  assert.equal(data.time, '08:15');
  const bj = new Intl.DateTimeFormat('en-GB', {timeZone:'Asia/Shanghai', hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  assert.equal(bj.format(new Date(data.next_run_at)), '08:15');
  await dialog.getByText(/08:15/).first().waitFor();
  await screenshot(page, 'daily-time');
  await dialog.getByRole('button', {name:'完成'}).click();
  await frame.locator('#hot-adjust-time:focus').waitFor();
  await page.reload();
  await frame.locator('#hot-adjust-time').click();
  assert.equal(await input.inputValue(), '08:15');
  await dialog.getByRole('button', {name:'完成'}).click();
  assert.deepEqual((await get(page, api)).scheduled_daily, original);
  report.checks.push({scenario:'time setting persists, next occurrence confirmed, early edition preserved', next:data.next_run_at});
}

async function checkTwoTargets(page, frame) {
  await frame.locator('#hot-daily-view').click();
  const first = await clickUpdate(page, frame, 'daily');
  await frame.locator('#hot-progress-dismiss').click();
  await frame.locator('#hot-latest-view').click();
  const second = await clickUpdate(page, frame, 'latest');
  await frame.locator('#hot-progress-dismiss').click();
  const [daily, latest] = await Promise.all([completed(page, first), completed(page, second)]);
  assert.equal(daily.run_id, latest.run_id);
  assert.equal(daily.state, 'ready');
  assert.equal(latest.state, 'ready');
  assert.notEqual(daily.snapshot_id, latest.snapshot_id);
  await checkSelection(frame, 'latest', latest.snapshot_id);
  await frame.locator('#hot-daily-view').click();
  await checkSelection(frame, 'daily', daily.snapshot_id);
  report.checks.push({scenario:'two tabs share one fetch and keep their own resulting versions',
                      run:daily.run_id, daily:daily.snapshot_id, latest:latest.snapshot_id});
}

async function checkFreshDailySources(page, frame) {
  const catalog = await get(page,api);
  const received = catalog.current_daily.receipt;
  assert.equal(received.kind,'daily');
  assert.equal(received.snapshot_id,catalog.current_daily.version);
  await checkSelection(frame,'daily',received.snapshot_id);
  const before = refreshCount();
  await inspectSources(page,frame,received.successful_sources,received.failed_sources,'fresh-daily-sources');
  assert.equal(refreshCount(),before);
  report.checks.push({scenario:'fresh document reads source results for the displayed daily version',
                      version:received.snapshot_id, run:received.run_id});
}

(async () => {
  const browser = await chromium.launch({channel:process.env.NEWS_BROWSER_CHANNEL || 'msedge', headless:true});
  let page;
  try {
    page = await observedPage(browser);
    const frame = await openStudio(page, 1440);
    const daily = (await get(page, api)).edition;
    await checkTimeSetting(page, frame, daily);
    const updated = await checkPartialAndReturn(page, frame, daily);
    await checkFailure(page, frame, updated);
    await checkLostReply(page, frame);
    await checkTwoTargets(page, frame);
    await page.close();
    page = await observedPage(browser);
    await checkFreshDailySources(page,await openStudio(page,1440));
    await page.close();
    page = await observedPage(browser);
    await checkEmptyOnPhone(page, daily);
    assert.equal(refreshCount(), 6);
    assert.deepEqual(report.errors, []);
    console.log(JSON.stringify({checks:report.checks.length, refreshPosts:refreshCount(), errors:report.errors}));
  } catch (error) {
    report.failure = String(error.stack || error);
    if (page) await screenshot(page, 'failed-step').catch(() => {});
    throw error;
  } finally {
    fs.writeFileSync(path.join(output, 'hot-refresh.json'), JSON.stringify(report, null, 2));
    await browser.close();
  }
})().catch(error => {console.error(error); process.exitCode = 1;});
