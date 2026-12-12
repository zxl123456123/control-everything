// The retained standalone reader uses a synthetic local feed. Studio navigation is exercised by verify_news_workbench.cjs.
'use strict';
const { chromium } = require('playwright');
const { createServer } = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../..');
const assets = path.join(root, 'web/workspace');
const output = path.resolve(process.env.NEWS_EVIDENCE_DIR || path.join(root, 'work/news-inline-navigation'));
fs.mkdirSync(output, { recursive: true });
const counts = { documents: 0, feeds: 0, refreshes: 0 };
const items = [1, 2].map(n => ({ id: String(n).repeat(24), title: `隔离示例 ${n}：在工作台内阅读新闻`,
  source_name: '合成来源', source_id: 'fixture', url: `https://example.com/${n}`, summary: '用于验证导航、正文位置和局部刷新的合成文章。',
  body_blocks: Array.from({length:30}, (_, i) => ({type:'p', text:`第 ${i + 1} 段。` + '切换页面后应保留当前阅读位置，更新数据不应重新加载工作台。'.repeat(5)})),
  published_at: new Date().toISOString(), images: [] }));
const snapshot = () => ({reader_id:'navigation-fixture', sample:{captured_at:'2026-10-26T00:00:00Z', sources:[], streams:{ai:{items},hn:{items:[]}}}, covers:{items:[]}});
function policy(file, name) {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const block = source.match(new RegExp(name + ' = \\(([\\s\\S]*?)\\)\\r?\\n'));
  assert(block, name);
  return [...block[1].matchAll(/"(?:[^"\\]|\\.)*"/g)].map(row => JSON.parse(row[0])).join('');
}
const readerPolicy = policy('src/control_everything/http/news_reader.py', 'CSP');
const allowed = new Set(['workspace.css','news-reader.css','news-collection-progress.css','news-reader.js','news-settings.js','news-spider.js','news-sections.css','news-sections.js','news-section-editor.js','news-search.js','news-pets.js','news-pet-dial.js','news-pet-wheel.js','news-pet-prefs.js','news-pet-director.js','news-pet-status.js','ui-theme.js','ui-dialog.js']);
const server = createServer((req,res) => {
  const url = new URL(req.url, 'http://' + req.headers.host);
  const reply = (body,type='application/json',csp) => {res.writeHead(200,{'Content-Type':type,...(csp ? {'Content-Security-Policy':csp} : {})});res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));};
  if (url.pathname === '/news') { counts.documents++; return reply(fs.readFileSync(path.join(assets,'news-reader.html')), 'text/html; charset=utf-8', url.search === '?embedded=1' ? readerPolicy.replace("frame-ancestors 'none'", "frame-ancestors 'self'") : readerPolicy); }
  if (url.pathname === '/api/bootstrap') return reply({csrf_token:'fixture-token'});
  if (url.pathname === '/api/workspace/news/reader') { counts.feeds++; return reply(snapshot()); }
  if (url.pathname === '/api/workspace/news/reader/refresh') { counts.refreshes++; return setTimeout(()=>reply(snapshot()),250); }
  if (url.pathname === '/api/workspace/news/research/latest') return reply({job:null});
  if (url.pathname === '/api/workspace/news/article') {
    const item = items.find(item => item.id === url.searchParams.get('id'));
    return reply({id:item.id, content_kind:'full_text', blocks:item.body_blocks, images:[], reason:null});
  }
  const filename = url.pathname.slice(1);
  if (allowed.has(filename)) return reply(fs.readFileSync(path.join(assets,filename)),filename.endsWith('.css') ? 'text/css' : 'text/javascript');
  if (url.pathname.endsWith('.js')) return reply('', 'text/javascript');
  if (url.pathname.endsWith('.css')) return reply('', 'text/css');
  res.writeHead(404);res.end();
});
async function main() {
  await new Promise(resolve=>server.listen(process.env.NEWS_PREVIEW_PORT || 0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`;
  console.log('Synthetic preview: '+origin+'/news');
  if (process.argv.includes('--serve')) return;
  const browser = await chromium.launch({channel:process.env.NEWS_BROWSER_CHANNEL || 'msedge',headless:true});
  const errors = [], checks = [];
  const check = (name,value) => {assert(value,name); checks.push(name);};
  try {
    const page = await browser.newPage({viewport:{width:1440,height:900},reducedMotion:'reduce'});
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto(origin+'/news');
    const titles = page.locator('#title-list .title-row');
    await titles.first().waitFor();
    check('standalone reader opens on the card list',await page.locator('#animation-stage').getAttribute('data-reading-view')==='list');
    await titles.nth(1).click();
    const article = page.locator('#article-scroll');
    await page.locator('#article-title').waitFor();
    await article.evaluate(el=>el.scrollTop=200);
    const before = await article.evaluate(el=>({scroll:el.scrollTop,id:NewsReader.inspect().currentId}));
    check('selected article can scroll',before.id===items[1].id && before.scroll>0);
    await page.getByRole('button',{name:'更新新闻',exact:true}).click();
    await page.locator('#refresh-feeds[aria-busy=true]').waitFor();
    await page.locator('#refresh-feeds[aria-busy=false]').waitFor();
    check('refresh preserves selection and scrolling',counts.refreshes===1 && counts.documents===1 && await article.evaluate((el,before)=>el.scrollTop===before.scroll && NewsReader.inspect().currentId===before.id,before));
    await page.screenshot({path:path.join(output,'standalone-desktop.png')});
    await page.setViewportSize({width:390,height:844});
    await page.locator('#open-directory').click();
    check('mobile directory opens',await page.locator('#open-directory').getAttribute('aria-expanded')==='true');
    await page.locator('#close-directory').click();
    check('mobile reader fits viewport',await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await page.screenshot({path:path.join(output,'standalone-mobile.png')});
    check('standalone reader remains active',await page.evaluate(()=>NewsReader.inspect().active));
    check('no runtime errors',errors.length===0);
    fs.writeFileSync(path.join(output,'browser.json'),JSON.stringify({fixture:true,checks,errors,counts},null,2));
    console.log(JSON.stringify({checks,errors,counts},null,2));
  } finally {await browser.close();server.close();}
}
main().catch(error=>{console.error(error);server.close();process.exitCode=1;});
