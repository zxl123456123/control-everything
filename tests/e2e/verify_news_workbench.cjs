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
const embedded = '/news?embedded=1&view=hot';

async function inspectEdition(page, width, height) {
  await page.setViewportSize({width, height});
  const documentResponse = await page.goto(origin + '/studio#home', {waitUntil:'domcontentloaded'});
  assert.equal(documentResponse.status(), 200);
  if (width < 1024) {
    await page.getByRole('button', {name:'打开导航'}).click();
    const link = page.getByRole('dialog').getByRole('link', {name:'新闻', exact:true});
    assert.equal(await link.count(), 1);
    await link.click();
  } else {
    const link = page.locator('#studio-rail').getByRole('link', {name:'新闻', exact:true});
    assert.equal(await link.count(), 1);
    await link.click();
  }
  await page.waitForURL(origin + '/studio#news');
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
  assert.equal(await page.locator('iframe.ce-hot-frame').getAttribute('src'), embedded);
  await page.screenshot({path:path.join(output, 'studio-hot-' + width + '.png')});

  assert.equal(await frame.getByRole('link', {name:'新闻阅读室', exact:true}).count(), 0);
  assert.equal(await frame.locator('.news-reader-root').count(), 0);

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
    assert.equal(await frame.locator('html').getAttribute('data-hot-event'), story.id);
    assert.equal(await heading.evaluate(el => el.ownerDocument.location.pathname + el.ownerDocument.location.search),
      embedded + '&event=' + story.id);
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

async function checkStandaloneRanking(page) {
  const response = await page.goto(origin + '/hot');
  assert.equal(response.status(), 200);
  assert.equal(response.request().redirectedFrom().url(), origin + '/hot');
  await page.waitForURL(origin + '/news');
  assert.equal(await page.locator('.news-reader-root').count(), 0);
  await page.getByRole('heading', {level:1,name:'AI 热点榜'}).waitFor();
  const card = page.locator('#hot-list .hr-story').first();
  await card.waitFor();
  const story = await card.getAttribute('href');
  assert.match(story, /^\/hot\/story\/[0-9a-f]{24}$/);
  await card.click();
  await page.waitForURL(origin + story);
  const back = page.locator('.hs-crumb a');
  await back.waitFor();
  assert.equal(await back.getAttribute('href'), '/news');
  await back.click();
  await page.waitForURL(origin + '/news');
  await card.waitFor();
}

async function checkStatusDisplays(page) {
  // Only this secondary page uses synthetic service states; the workbench flows above use real editions.
  let state = {edition:null, status:{state:'pending'}};
  let reads = 0;
  await page.route(api, route => { reads++; return route.fulfill({json:state}); });
  await page.goto(origin + '/news', {waitUntil:'domcontentloaded'});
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
  const due = await page.evaluate(() => Date.now() + 55000);
  state = {edition:null,status:{state:'retry_wait',retry_at:new Date(due).toISOString()}};
  await page.clock.fastForward(15000);
  await frame.getByText(/本期暂未出榜/).waitFor();
  state = {edition:null,status:{state:'published'}};
  await page.clock.fastForward(41000);
  await frame.getByText(/首期榜单尚未生成/).waitFor();
  await page.unroute(api);
}

async function checkRemoteLifecycle(browser, errors) {
  const context = await browser.newContext();
  let account = 'a';
  let remoteStudio = false;
  let remoteStandalone = false;
  let reads = 0;
  let saves = 0;
  let nextRanking;
  let nextBootstrap;
  let rejectDetail = false;
  const protectedPaths = url => url.pathname.startsWith('/api/');
  async function forward(route) {
    const forwarded = {...route.request().headers()};
    assert.equal(forwarded['x-ce-context'], account.toUpperCase().repeat(32));
    delete forwarded['x-ce-context']; // The real local fixture gateway never accepts edge-only metadata directly.
    await route.continue({headers: forwarded});
  }
  function holdNext() {
    let release, capture;
    const started = new Promise(resolve => {capture = resolve;});
    return {
      started,
      async wait(route) {
        const paused = new Promise(resolve => {release = resolve;});
        capture(route);
        await paused;
      },
      release() { release(); },
    };
  }
  await context.route(url =>
    (url.pathname === '/news' && (url.searchParams.get('view') === 'hot' || (remoteStandalone && !url.search))) ||
    (remoteStudio && url.pathname === '/studio'),
    async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    const metadata = '<meta name="ce-remote-context" content="' + account.toUpperCase().repeat(32) + '">' +
      '<meta name="ce-storage-scope" content="' + account.repeat(64) + '"><script src="/remote-context.js"></script>';
    const body = (await response.text()).replace('<head>', '<head>' + metadata);
    await route.fulfill({response, body});
  });
  await context.route(protectedPaths, async route => {
    if (!route.request().headers()['x-ce-context']) {
      await route.continue();
      return;
    }
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/api/workspace/news/hot') {
      reads++;
      if (nextRanking) {
        const waiting = nextRanking;
        nextRanking = null;
        await waiting.wait(route);
        return;
      }
    } else if (pathname.startsWith('/api/workspace/news/hot/') && rejectDetail) {
      await route.fulfill({status:403,json:{error:'synthetic_context_rejected'}});
      return;
    } else if (pathname === '/api/bootstrap' && nextBootstrap) {
      const waiting = nextBootstrap;
      nextBootstrap = null;
      await waiting.wait(route);
      return;
    } else if (pathname === '/api/workspace/news/settings' && route.request().method() === 'POST') {
      saves++;
    }
    await forward(route);
  });
  try {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.clock.install();
    await page.goto(origin + '/studio#news');
    const frame = page.frameLocator('.ce-hot-frame');
    const cards = frame.locator('.hr-story');
    const rankingResponse = response => response.url() === api && response.frame().url().startsWith(origin + embedded);
    await cards.first().waitFor();
    const reader = frame.locator('#font-choice');
    await reader.evaluate(el => {
      el.value = 'browser';
      el.dispatchEvent(new Event('change'));
    });
    assert.equal(await reader.evaluate(el => el.ownerDocument.defaultView.localStorage.getItem('ce.remote.' + 'a'.repeat(64) + '.ce.hot.font')), 'browser');
    assert.equal(await reader.evaluate(el => el.ownerDocument.defaultView.localStorage.getItem('ce.hot.font')), null);

    // Switch away while a real context-bearing request is pending, then resume only once.
    await page.locator('#studio-rail a[href="#home"]').click();
    await page.locator('.ce-hot-frame').waitFor({state:'hidden'});
    const hiddenRead = nextRanking = holdNext();
    await page.locator('#studio-rail a[href="#news"]').click();
    const stale = await hiddenRead.started;
    const failed = page.waitForEvent('requestfailed', {predicate: request => request === stale.request()});
    await page.locator('#studio-rail a[href="#home"]').click();
    await failed;
    await stale.abort().catch(() => {});
    hiddenRead.release();
    const hiddenCount = reads;
    await page.clock.fastForward(61000);
    assert.equal(reads, hiddenCount);
    const resumed = page.waitForResponse(rankingResponse);
    await page.locator('#studio-rail a[href="#news"]').click();
    await frame.getByRole('button', {name:'来源与更新'}).waitFor();
    await resumed;
    assert.equal(reads, hiddenCount + 1);

    await frame.locator('html').evaluate(el =>
      el.ownerDocument.defaultView.dispatchEvent(new PageTransitionEvent('pagehide', {persisted:true})));
    const parked = reads;
    await page.clock.fastForward(61000);
    assert.equal(reads, parked);
    const restored = page.waitForResponse(rankingResponse);
    await frame.locator('html').evaluate(el =>
      el.ownerDocument.defaultView.dispatchEvent(new PageTransitionEvent('pageshow', {persisted:true})));
    await restored;
    assert.equal(reads, parked + 1);

    // An expired context clears the already-rendered edition and stops future polling.
    const rejected = nextRanking = holdNext();
    await page.locator('#studio-rail a[href="#home"]').click();
    await page.locator('#studio-rail a[href="#news"]').click();
    const denied = await rejected.started;
    await denied.fulfill({status:401,json:{error:'synthetic_session_required'}});
    rejected.release();
    await frame.getByRole('alertdialog', {name:'工作区登录状态已失效'}).waitFor();
    assert.equal(await cards.count(), 0);
    const afterDenial = reads;
    await page.clock.fastForward(120000);
    assert.equal(reads, afterDenial);
    await page.reload();
    await cards.first().waitFor();
    rejectDetail = true;
    await cards.first().click();
    await frame.getByRole('alertdialog', {name:'工作区登录状态已失效'}).waitFor();
    assert.equal(await frame.locator('.hs-report').count(), 0);
    assert.match(await frame.locator('#story-root').textContent(), /新闻会话已失效/);
    rejectDetail = false;

    // A second tab delivers the real browser storage event while a settings save waits for CSRF.
    await page.reload();
    await cards.first().waitFor();
    await frame.getByRole('button', {name:'来源与更新'}).click();
    const dialog = frame.getByRole('dialog', {name:'来源与更新'});
    await dialog.waitFor();
    const save = dialog.getByRole('button', {name:'保存设置'});
    const tokenWait = nextBootstrap = holdNext();
    await save.click();
    const pendingToken = await tokenWait.started;
    const tokenAborted = page.waitForEvent('requestfailed', {predicate: request => request === pendingToken.request()});
    const second = await context.newPage();
    await second.goto(origin + '/hot');
    await second.evaluate(() => localStorage.setItem('ce.remote.session-change','synthetic-account-change'));
    await tokenAborted;
    await pendingToken.abort().catch(() => {});
    tokenWait.release();
    await frame.getByRole('alertdialog', {name:'工作区登录状态已失效'}).waitFor();
    assert.equal(await dialog.count(), 0);
    assert.equal(saves, 0);
    await page.screenshot({path:path.join(output,'synthetic-remote-retired.png')});
    await second.close();

    account = 'b';
    remoteStudio = true;
    await page.reload();
    await cards.first().waitFor();
    assert.equal(await reader.evaluate(el => el.value), 'system');
    await frame.getByRole('button', {name:'来源与更新'}).click();
    await dialog.waitFor();
    const bootstrap = page.waitForResponse(response =>
      response.url() === origin + '/api/bootstrap' && response.frame().url().startsWith(origin + embedded));
    const settingsPost = page.waitForResponse(response => response.url() === origin + '/api/workspace/news/settings' && response.request().method() === 'POST');
    await save.click();
    const csrf = (await (await bootstrap).json()).csrf_token;
    const saved = await settingsPost;
    assert.equal(saved.status(), 200);
    assert.equal(saved.request().headers()['x-session-csrf'], csrf);
    assert.equal(saves, 1);
    await dialog.waitFor({state:'hidden'});
    const accountTab = await context.newPage();
    await accountTab.goto(origin + '/hot');
    await accountTab.evaluate(() => localStorage.setItem('ce.remote.session-change','synthetic-next-account-change'));
    await page.getByRole('alertdialog', {name:'工作区登录状态已失效'}).waitFor();
    await page.locator('.ce-hot-frame').waitFor({state:'detached'});
    remoteStandalone = true;
    await accountTab.reload();
    const standalone = accountTab.locator('#hot-list .hr-story').first();
    await standalone.waitFor();
    const event = await standalone.getAttribute('href');
    assert.match(event, /^\/news\?embedded=1&view=hot&event=[0-9a-f]{24}$/);
    await standalone.click();
    await accountTab.waitForURL(origin + event);
    await accountTab.locator('.hs-report').first().waitFor();
    assert.equal(await accountTab.locator('html[data-hot-embedded]').count(), 0);
    const back = accountTab.locator('.hs-crumb a');
    assert.equal(await back.getAttribute('href'), '/news');
    await back.click();
    await accountTab.waitForURL(origin + '/news');
    await standalone.waitFor();
    return {fixture:true,checks:['hidden request cancellation and one resumed read','pagehide/pageshow persisted events',
      '401 ranking and 403 detail retirement','storage event cancellation before settings writes',
      'scoped preferences and successful bootstrap/CSRF settings save','iframe removed on parent credential retirement',
      'remote standalone detail returns to the canonical top-level ranking']};
  } finally {
    await context.close();
  }
}

(async () => {
  fs.mkdirSync(output, {recursive:true});
  const browser = await chromium.launch({channel:process.env.NEWS_BROWSER_CHANNEL || 'msedge', headless:true});
  const errors = [];
  try {
    if (process.argv.includes('--remote-lifecycle-fixture')) {
      const remote = await checkRemoteLifecycle(browser, errors);
      assert.deepEqual(errors, []);
      fs.writeFileSync(path.join(output,'remote-lifecycle.json'), JSON.stringify({...remote,errors},null,2));
      console.log(JSON.stringify({...remote,errors}));
      return;
    }
    const hot = [];
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      const workbench = await browser.newPage({reducedMotion:'reduce'});
      workbench.on('pageerror', error => errors.push(error.message));
      hot.push(await inspectEdition(workbench, width, height));
      await workbench.close();
    }
    const page = await browser.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await checkStandaloneRanking(page);
    await checkStatusDisplays(page);
    assert.deepEqual(errors,[]);
    fs.writeFileSync(path.join(output,'switching.json'), JSON.stringify({hot,errors,syntheticStatusChecks:['pending','failed with prior empty edition','pause/resume polling in the hidden workbench']},null,2));
    console.log(JSON.stringify({hot,errors}));
  } finally {await browser.close();}
})().catch(error => {console.error(error); process.exitCode = 1;});
