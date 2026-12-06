/* Run against an isolated profile whose daily collector has produced an edition. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const origin = process.env.NEWS_PREVIEW_ORIGIN;
if (!origin) throw new Error('Set NEWS_PREVIEW_ORIGIN to the isolated, running gateway.');
const output = path.resolve(process.env.NEWS_EVIDENCE_DIR || 'work/hot-replica/workbench-browser');
const headers = {'X-Session-Client':'panel'};
const api = origin + '/api/workspace/news/hot';

async function inspectEdition(page, width, height) {
  await page.setViewportSize({width, height});
  const documentResponse = await page.goto(origin + '/studio#home', {waitUntil:'domcontentloaded'});
  assert.equal(documentResponse.status(), 200);
  if (width < 1024) {
    await page.getByRole('button', {name:'打开导航'}).click();
    await page.getByRole('dialog').getByRole('link', {name:'新闻', exact:true}).click();
  } else {
    await page.locator('#studio-rail').getByRole('link', {name:'新闻', exact:true}).click();
  }
  await page.waitForURL(origin + '/studio#news');
  assert.equal(await page.getByRole('link', {name:'新闻阅读', exact:true}).count(), 0);
  const frame = page.frameLocator('iframe.ce-hot-frame');
  const cards = frame.locator('.hr-story');
  await frame.locator('html[data-daily-hot][data-hot-embedded]').waitFor();
  await cards.first().waitFor({timeout:120000});
  const {edition,status} = await (await page.request.get(api, {headers})).json();
  assert.ok(edition?.stories?.length, 'The collector must produce at least one real story to check navigation.');
  assert.ok(edition.stories.length <= 10);
  assert.equal(await cards.count(), edition.stories.length);
  assert.deepEqual(await cards.allTextContents(), edition.stories.map(s => s.title));
  assert.equal(await frame.locator('.intro time').getAttribute('datetime'), edition.generated_at);
  assert.match(await frame.locator('.intro').innerText(), /06:31 更新/);
  assert.equal(await frame.locator('.sidebar').isVisible(), false);
  assert.equal(await frame.locator('.phone-nav').isVisible(), false);
  const fits = element => element.ownerDocument.documentElement.scrollWidth <= element.ownerDocument.defaultView.innerWidth;
  assert.ok(await frame.locator('.hr-top').evaluate(fits));
  await page.screenshot({path:path.join(output, 'studio-hot-' + width + '.png')});

  const sourceSettings = frame.getByRole('button', {name:'来源与更新'});
  await sourceSettings.click();
  const dialog = frame.getByRole('dialog', {name:'来源与更新'});
  await dialog.waitFor({state:'visible'});
  assert.match(await dialog.innerText(), /北京时间 06:31/);
  assert.ok(await dialog.evaluate(fits));
  await dialog.getByRole('button', {name:'取消', exact:true}).click();
  await dialog.waitFor({state:'hidden'});

  const targetTheme = await frame.locator('html').getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  await page.locator('#studio-topbar [data-action="theme"]').click();
  await frame.locator('html[data-theme="' + targetTheme + '"]').waitFor();
  const dark = targetTheme === 'dark';
  const embed = await page.locator('iframe.ce-hot-frame').elementHandle();
  const content = await embed.contentFrame();
  await content.waitForFunction(expected => getComputedStyle(document.body).color === expected, dark ? 'rgb(231, 236, 235)' : 'rgb(32, 42, 48)');
  assert.equal(await frame.locator('body').evaluate(body => getComputedStyle(body).backgroundColor),dark ? 'rgb(19, 25, 28)' : 'rgb(250, 249, 246)');
  await page.screenshot({path:path.join(output,'studio-theme-' + width + '.png')});
  await page.locator('#studio-topbar [data-action="theme"]').click();
  await frame.locator('html:not([data-theme="' + targetTheme + '"])').waitFor();
  const firstSummary = edition.stories.find(story => story.summary);
  for (const [index, story] of edition.stories.entries()) {
    await cards.nth(index).click();
    const heading = frame.getByRole('heading', {level:1, name:story.title, exact:true});
    await heading.waitFor();
    assert.equal(page.url(), origin + '/studio#news');
    assert.equal(await frame.locator('.hs-report').count(), story.reports.length);
    assert.equal(await frame.locator('.hs-daily-history li').count(), story.history.length);
    assert.equal(await frame.locator('.hs-latest a').getAttribute('href'), new URL(story.representative.url).href);
    assert.ok(await heading.evaluate(fits));
    const digest = frame.locator('.hs-digest');
    assert.equal(await digest.innerText(), story.summary || '本次采集未取得可用摘要，可打开下方原文阅读。');
    if (story === firstSummary) await page.screenshot({path:path.join(output,'studio-event-summary-' + width + '.png')});
    if (index === 0) {
      await page.screenshot({path:path.join(output,'studio-event-' + width + '.png')});
      await page.evaluate(() => history.back());
      await cards.first().waitFor();
      await page.evaluate(() => history.forward());
      await heading.waitFor();
      await frame.locator('.hs-section-nav a[href="#event-reports"]').click();
      await frame.locator('.hs-section-nav a[href="#event-heat"]').click();
      const sourceUrl = await frame.locator('.hs-latest a').getAttribute('href');
      // Validate the new-window destination without loading a publisher's page.
      await page.context().route(sourceUrl, route => route.fulfill({contentType:'text/plain',body:'External link destination verified'}));
      const popup = page.waitForEvent('popup');
      await frame.locator('.hs-latest a').click();
      const original = await popup;
      await original.waitForURL(sourceUrl);
      await original.close();
      await page.context().unroute(sourceUrl);
      // Studio keeps the current event when leaving and returning to its news surface.
      await page.evaluate(() => {location.hash = '#home';});
      await page.locator('iframe.ce-hot-frame').waitFor({state:'hidden'});
      await page.evaluate(() => {location.hash = '#news';});
      await heading.waitFor();
    }
    await frame.locator('.hs-crumb a').click();
    await cards.first().waitFor();
  }
  assert.ok(await page.locator('#ce-studio').evaluate(fits));
  await page.goto(origin + '/studio#news/hot');
  await cards.first().waitFor();
  return {edition:edition.date, generated_at:edition.generated_at, state:status.state, width,height,eventsOpened:edition.stories.length};
}

async function checkStatusDisplays(page) {
  // Only this secondary page uses synthetic service states; the workbench flows above use real editions.
  let state = {edition:null, status:{state:'pending'}};
  let reads = 0;
  await page.route(api, route => { reads++; return route.fulfill({json:state}); });
  await page.goto(origin + '/hot', {waitUntil:'domcontentloaded'});
  const message = page.locator('#hot-load-status');
  await message.getByText(/已排队/).waitFor();
  assert.equal(await page.locator('.hr-story').count(), 0);
  state = {edition:{date:'2026-11-09',generated_at:'2026-11-08T22:15:00Z',stories:[]},status:{state:'failed'}};
  await page.reload({waitUntil:'domcontentloaded'});
  await message.getByText(/最近一期/).waitFor();
  assert.equal(await page.locator('.intro time').getAttribute('datetime'),state.edition.generated_at);
  assert.equal(await page.locator('.hr-story').count(), 0);
  await page.screenshot({path:path.join(output,'synthetic-stale-empty.png')});
  await page.setViewportSize({width:390,height:844});
  assert.ok(await message.evaluate(el => el.ownerDocument.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({path:path.join(output,'synthetic-stale-empty-390.png')});
  await page.setViewportSize({width:1440,height:900});
  await page.clock.install();
  state = {edition:null,status:{state:'pending'}};
  await page.goto(origin + '/studio#news');
  const frame = page.frameLocator('.ce-hot-frame');
  await frame.getByText(/本期更新已排队/).waitFor();
  await page.locator('#studio-rail a[href="#home"]').click();
  await page.locator('.ce-hot-frame').waitFor({state:'hidden'});
  const before = reads;
  await page.clock.fastForward(61000);
  assert.equal(reads, before, 'The hidden workbench should stop polling.');
  state = {edition:null,status:{state:'running'}};
  await page.locator('#studio-rail a[href="#news"]').click();
  await frame.getByText(/正在生成本期热点榜/).waitFor();
  assert.ok(reads > before, 'Returning to the workbench should reload the latest edition.');
  await page.unroute(api);
}

(async () => {
  fs.mkdirSync(output, {recursive:true});
  const browser = await chromium.launch({channel:process.env.NEWS_BROWSER_CHANNEL || 'msedge', headless:true});
  const errors = [];
  try {
    const hot = [];
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      const workbench = await browser.newPage({reducedMotion:'reduce'});
      workbench.on('pageerror', error => errors.push(error.message));
      hot.push(await inspectEdition(workbench, width, height));
      await workbench.close();
    }
    const page = await browser.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await checkStatusDisplays(page);
    assert.deepEqual(errors,[]);
    fs.writeFileSync(path.join(output,'switching.json'), JSON.stringify({hot,errors,syntheticStatusChecks:['pending','failed with prior empty edition','pause/resume polling in the hidden workbench']},null,2));
    console.log(JSON.stringify({hot,errors}));
  } finally {await browser.close();}
})().catch(error => {console.error(error); process.exitCode = 1;});
