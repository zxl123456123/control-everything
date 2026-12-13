'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '../..');
const source = fs.readFileSync(path.join(root, 'web/workspace/studio-members-admin.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const reply = (status, data) => ({status, ok: status >= 200 && status < 300, json: async () => data});
const person = (sub, membership = 'active', admin = false) => ({sub, membership, admin, name: sub, devices: []});

async function setup(t) {
  const {Window} = await import(pathToFileURL(path.join(root, 'web/workbench-engine/node_modules/happy-dom/lib/index.js')).href);
  const w = new Window({url:'https://fixture.example/studio#settings/members'});
  const host = w.document.createElement('div'); w.document.body.append(host);
  const session = {csrf:'csrf-fixture', account:{sub:'owner'}, membership:'active', admin:true};
  const bob = {...person('bob'), name:'<b>Bob</b>', devices:[{name:'工作电脑',state:'online'}]};
  const rows = [person('owner','active',true),bob,...Array.from({length:24}, (_,i) => person('member-' + i))];
  const calls = [], confirms = [], access = [];
  let confirm = true, dispose;
  w.CEUIDialog = {create:() => ({confirm:async opts => { confirms.push(opts); return confirm; },dispose(){}})};
  w.fetch = async (url, opts = {}) => {
    calls.push({url,opts});
    if (url === '/remote/api/session') return reply(200, structuredClone(session));
    if (url.includes('/roster?')) {
      const offset = Number(new URL(url, w.location).searchParams.get('offset'));
      return reply(200, structuredClone({items:rows.slice(offset,offset+25), total:rows.length, limit:25, offset}));
    }
    if (url === '/remote/api/admin/members/status') {
      const body = JSON.parse(opts.body);
      rows.find(row => row.sub === body.sub).membership = body.status;
      return reply(200, {sub:body.sub, membership:body.status});
    }
    throw new Error('Unexpected request ' + url);
  };
  w.eval(source);
  t.after(() => { dispose?.(); w.close(); });
  const click = async selector => { host.querySelector(selector).click(); await tick(); };
  return {w,host,session,rows,calls,confirms,access,click, setConfirm(value){confirm=value;},
    q:sel=>host.querySelector(sel), async mount(){dispose=w.StudioMembersAdmin.mount(host, allowed=>access.push(allowed)); await tick();}, dispose:()=>dispose()};
}

test('directory admits only active administrators, escapes names and paginates from the server', async t => {
  const f=await setup(t); await f.mount();
  assert.equal(f.q('[data-node="summary"]').textContent,'共 26 位成员');
  assert.equal(f.host.querySelectorAll('tbody tr').length,25);
  assert.equal(f.q('tbody b'),null);
  assert.match(f.host.textContent,/<b>Bob<\/b>|工作电脑/);
  assert.equal(f.q('[data-action="status"][data-sub="owner"]'),null);
  assert.equal(f.calls[1].opts.headers['X-CE-CSRF'],'csrf-fixture');
  await f.click('[data-action="next"]');
  assert.equal(f.host.querySelectorAll('tbody tr').length,1);
  assert.match(f.calls.at(-1).url,/offset=25$/);
  await f.click('[data-action="prev"]');
  assert.match(f.calls.at(-1).url,/offset=0$/);
  for (const [admin,membership] of [[false,'active'],[true,'disabled']]) {
    f.session.admin=admin; f.session.membership=membership;
    assert.equal(await f.w.StudioMembersAdmin.probe(),false);
    const before=f.calls.length;
    await f.click('[data-action="refresh"]');
    assert.equal(f.calls.length,before+1);
    assert.equal(f.access.at(-1),false);
    assert.equal(f.q('tbody tr'),null);
  }
});

test('disable confirms first; both changes send scoped CSRF and reflect the fresh roster', async t => {
  const f=await setup(t); await f.mount();
  const button='[data-action="status"][data-sub="bob"]';
  f.setConfirm(false); await f.click(button);
  assert.ok(!f.calls.some(c=>c.opts.method==='POST'));
  f.setConfirm(true); await f.click(button);
  const post=f.calls.find(c=>c.opts.method==='POST');
  assert.equal(post.opts.headers['X-CE-CSRF'],'csrf-fixture');
  assert.deepEqual(JSON.parse(post.opts.body),{sub:'bob',status:'disabled'});
  assert.equal(f.q(button).textContent,'恢复成员');
  assert.match(f.q('[data-node="notice"]').textContent,/已停用/);
  await f.click(button);
  assert.equal(f.q(button).textContent,'停用成员');
  assert.equal(f.confirms.length,2);
  assert.ok(!f.host.querySelector('[data-action="invite"],[data-action="revoke"]'));
});

test('role loss on write clears the roster and a failed read after a successful write stays explicit', async t=>{
  const f=await setup(t); await f.mount();
  const original=f.w.fetch, button='[data-action="status"][data-sub="bob"]';
  f.w.fetch=(url,opts)=>url.endsWith('/members/status')?Promise.resolve(reply(403,{})):original(url,opts);
  await f.click(button);
  assert.equal(f.access.at(-1),false); assert.equal(f.q('tbody'),null);
  assert.match(f.q('[data-node="notice"]').textContent,/只有已开通的管理员/);
  f.w.fetch=original; await f.click('[data-action="refresh"]');
  f.w.fetch=(url,opts)=>url.includes('/roster?')&&f.rows[1].membership==='disabled'?Promise.resolve(reply(503,{})):original(url,opts);
  await f.click(button);
  assert.equal(f.rows[1].membership,'disabled');
  assert.match(f.q('[data-node="notice"]').textContent,/已停用.*名册刷新失败/);
});

test('an identity switch on focus retires the page, and disposal ignores an older read', async t=>{
  const f=await setup(t); await f.mount();
  let invalidated=0;
  f.w.CERemoteContext={invalidate(){invalidated++;}};
  f.session.account.sub='other';
  f.w.dispatchEvent(new f.w.Event('focus')); await tick();
  assert.equal(invalidated,1); assert.equal(f.q('tbody'),null); assert.equal(f.access.at(-1),false);
  const g=await setup(t); let finish;
  const original=g.w.fetch;
  g.w.fetch=(url,opts)=>url.includes('/roster?')?new Promise(resolve=>{finish=resolve;}):original(url,opts);
  await g.mount(); g.dispose();
  finish(reply(200,{items:g.rows,total:26,limit:25,offset:0})); await tick();
  assert.equal(g.host.childElementCount,0); assert.deepEqual(g.access,[]);
});

test('a confirmation from a hidden tab cannot update the previously selected account', async t=>{
  const f=await setup(t); await f.mount();
  let finish;
  f.w.CEUIDialog={create:()=>({confirm:()=>new Promise(resolve=>{finish=resolve;}), dispose(){}})};
  await f.click('[data-action="status"][data-sub="bob"]');
  Object.defineProperty(f.w.document,'hidden',{value:true, configurable:true});
  f.w.document.dispatchEvent(new f.w.Event('visibilitychange'));
  assert.equal(f.q('tbody'),null);
  Object.defineProperty(f.w.document,'hidden',{value:false, configurable:true});
  f.w.document.dispatchEvent(new f.w.Event('visibilitychange'));
  finish(true); await tick();
  assert.ok(!f.calls.some(c=>c.opts.method==='POST'));
  assert.ok(f.q('tbody'));
});

test('Studio navigation exposes the remote member link only after an active administrator probe', async t=>{
  const f=await setup(t);
  f.w.eval(fs.readFileSync(path.join(root,'web/workspace/studio-shell.js'),'utf8'));
  const current={view:'settings',tab:'members'};
  assert.doesNotMatch(f.w.StudioShell.renderNavigation({current}),/#settings\/members/);
  const nav=f.w.StudioShell.renderNavigation({current,members:true});
  f.host.innerHTML=nav;
  assert.equal(f.q('a[aria-current="page"]').getAttribute('href'),'#settings/members');
  assert.equal(f.host.querySelectorAll('[aria-current="page"]').length,1);
});

test('name, account ID and status filter only the displayed page, without new requests', async t => {
  const f = await setup(t);
  f.rows[1].name = '陈小明';
  f.rows[2].membership = 'disabled';
  await f.mount();
  const query = f.q('[data-node="query"]');
  const search = text => { query.value = text; query.dispatchEvent(new f.w.Event('input')); };
  assert.match(query.getAttribute('aria-label'), /本页/);
  assert.equal(f.q('[data-node="toolbar"] a').getAttribute('href'), '#settings/account');
  search('小明');
  assert.equal(f.host.querySelectorAll('tbody tr').length, 1);
  assert.match(f.q('tbody').textContent, /bob/);
  search(' BOB ');
  assert.match(f.q('tbody').textContent, /陈小明/);
  await f.click('[data-filter="disabled"]');
  assert.equal(f.q('tbody'), null);
  assert.match(f.q('[data-node="list"]').textContent, /本页没有符合条件/);
  search('');
  assert.equal(f.q('[data-filter="disabled"]').getAttribute('aria-pressed'), 'true');
  assert.equal(f.q('tbody strong').textContent, 'member-0');
  assert.match(f.q('[data-node="matches"]').textContent, /本页显示 1 \/ 25 位成员 · 本页 1 台电脑在线/);
  await f.click('[data-filter="active"]');
  search('member-23');
  assert.equal(f.q('tbody'), null);
  assert.equal(f.calls.length, 2);
  await f.click('[data-action="next"]');
  assert.equal(f.q('tbody strong').textContent, 'member-23');
  assert.equal(f.q('[data-node="summary"]').textContent, '共 26 位成员');
});

const bobId = 'b'.repeat(24);
const toggleBob = '[data-action="toggle"][data-sub="bob"]';
const revoke = '[data-action="revoke"]';
const revokePath = `/remote/api/devices/${bobId}/revoke`;

async function openDevices(t) {
  const f = await setup(t);
  f.rows[0].devices = [{name:'管理员电脑', state:'online', device_id:'a'.repeat(24)}];
  Object.assign(f.rows[1], {sessions:2, last_active:1700000000, devices:[
    {name:'工作电脑 <b>', state:'offline', device_id:bobId, last_seen:1699999900},
    {name:'旧电脑', state:'revoked', device_id:'c'.repeat(24)},
    {name:'待清理', state:'revoking', device_id:'d'.repeat(24), cleanup_failed:true},
    {name:'缺失标识', state:'online'},
  ]});
  await f.mount();
  await f.click(toggleBob);
  return f;
}

test('details escape device names, show session and activity data, and protect administrator devices', async t => {
  const f = await openDevices(t);
  assert.equal(f.q(toggleBob).getAttribute('aria-expanded'), 'true');
  assert.match(f.q('.ce-mem-detail').textContent, /最近活动 .*2023.*有效浏览器会话 2/);
  assert.match(f.q('.ce-mem-detail').textContent, /工作电脑 <b>.*离线.*最近在线 .*2023.*已撤销.*撤销中.*清理未完成/s);
  assert.equal(f.q('tbody b'), null);
  assert.doesNotMatch(f.host.innerHTML, /csrf-fixture/);
  assert.equal(f.host.querySelectorAll(revoke).length, 1);
  assert.equal(f.q(revoke).dataset.device, bobId);
  await f.click(toggleBob);
  assert.equal(f.q('.ce-mem-detail'), null);
  await f.click('[data-action="toggle"][data-sub="owner"]');
  assert.match(f.q('.ce-mem-detail').textContent, /管理员账号不能被停用/);
  assert.equal(f.q(revoke), null);
});

test('device revocation checks the selected device, confirms, validates the session and refreshes the roster', async t => {
  const f = await openDevices(t);
  const original = f.w.fetch;
  f.w.fetch = (url, opts) => {
    if (url !== revokePath) return original(url, opts);
    f.calls.push({url, opts});
    f.rows[1].devices[0].state = 'revoked';
    return Promise.resolve(reply(200, {device_id:bobId, state:'revoked', cleanup_error:null}));
  };
  f.q(revoke).dataset.device = 'a'.repeat(24);
  await f.click(revoke);
  assert.equal(f.confirms.length, 0);
  f.q(revoke).dataset.device = bobId;
  f.setConfirm(false);
  await f.click(revoke);
  assert.match(f.confirms[0].message, /工作电脑.*重新绑定/);
  assert.equal(f.calls.length, 2);
  f.setConfirm(true);
  await f.click(revoke);
  assert.deepEqual(f.calls.slice(2).map(c => c.url), ['/remote/api/session', revokePath, '/remote/api/session', '/remote/api/admin/roster?limit=25&offset=0']);
  const post = f.calls[3].opts;
  assert.equal(post.method, 'POST');
  assert.equal(post.headers['X-CE-CSRF'], 'csrf-fixture');
  assert.deepEqual(JSON.parse(post.body), {});
  assert.match(f.q('[data-node="notice"]').textContent, /电脑已撤销/);
  await f.click(toggleBob);
  assert.equal(f.q(revoke), null);
});

test('a mismatched device or pending cleanup never announces a successful revocation', async t => {
  for (const result of [{device_id:'a'.repeat(24), state:'revoked'}, {device_id:bobId, state:'revoking', cleanup_error:'cleanup_failed'}]) {
    const f = await openDevices(t);
    const original = f.w.fetch;
    f.w.fetch = (url, opts) => url === revokePath ? Promise.resolve(reply(200, result)) : original(url, opts);
    await f.click(revoke);
    assert.match(f.q('[data-node="notice"]').textContent, /撤销尚未确认/);
    assert.equal(f.q('tbody'), null);
  }
});

test('confirmed revocation preserves a failed roster refresh message', async t => {
  const f = await openDevices(t);
  const original = f.w.fetch;
  f.w.fetch = (url, opts) => {
    if (url === revokePath) return Promise.resolve(reply(200, {device_id:bobId, state:'revoked'}));
    return url.includes('/roster?') ? Promise.resolve(reply(503, {})) : original(url, opts);
  };
  await f.click(revoke);
  assert.match(f.q('[data-node="notice"]').textContent, /电脑已撤销.*名册刷新失败/);
  assert.equal(f.q('[data-node="notice"]').dataset.tone, 'error');
  assert.equal(f.q('tbody'), null);
});

test('changing account, CSRF or admin membership during confirmation blocks the write', async t => {
  for (const change of [{account:{sub:'other'}}, {csrf:'changed'}, {membership:'disabled'}, {admin:false}]) {
    const f = await openDevices(t);
    let finish;
    f.w.CEUIDialog = {create: () => ({confirm: () => new Promise(resolve => { finish = resolve; }), dispose(){}})};
    await f.click(revoke);
    Object.assign(f.session, change);
    finish(true);
    await tick();
    assert.equal(f.access.at(-1), false);
    assert.equal(f.q('tbody'), null);
    assert.equal(f.q('[data-node="toolbar"]').hidden, true);
    assert.ok(!f.calls.some(c => c.opts.method === 'POST'));
  }
});

test('disposal during the pre-write session check aborts it and ignores its late result', async t => {
  const f = await openDevices(t);
  let finish, signal;
  f.w.fetch = (url, opts) => {
    f.calls.push({url, opts});
    signal = opts.signal;
    return new Promise(resolve => { finish = resolve; });
  };
  await f.click(revoke);
  assert.equal(f.calls.at(-1).url, '/remote/api/session');
  f.dispose();
  assert.equal(signal.aborted, true);
  finish(reply(200, f.session));
  await tick();
  assert.ok(!f.calls.some(c => c.opts.method === 'POST'));
  assert.equal(f.host.childElementCount, 0);
});

test('an aborted probe cannot retire a new page and a changed session never receives the roster', async t => {
  const f = await setup(t);
  let retired = 0;
  f.w.CERemoteContext = {invalidate(){ retired++; }};
  const controller = new AbortController();
  f.session.session_changed = true;
  const probe = f.w.StudioMembersAdmin.probe(controller.signal);
  controller.abort();
  assert.equal(await probe, false);
  assert.equal(f.calls[0].opts.signal.aborted, true);
  assert.equal(retired, 0);
  await f.mount();
  assert.equal(retired, 1);
  assert.equal(f.access.at(-1), false);
  assert.ok(f.calls.every(c => c.url === '/remote/api/session'));
});

test('a rejected write cannot race a refresh or leave stale success feedback', async t => {
  const f = await setup(t);
  await f.mount();
  const original = f.w.fetch;
  let finish;
  f.w.fetch = (url, opts) => url.endsWith('/members/status')
    ? new Promise(resolve => { finish = resolve; }) : original(url, opts);
  await f.click('[data-action="status"][data-sub="bob"]');
  assert.equal(f.q('[data-action="refresh"]').disabled, true);
  await f.click('[data-action="refresh"]');
  finish(reply(409, {}));
  await tick();
  assert.match(f.q('[data-node="notice"]').textContent, /状态不能更改/);
  assert.equal(f.q('[data-node="notice"]').dataset.tone, 'error');
  assert.equal(f.q('tbody'), null);
  assert.equal(f.q('[data-action="refresh"]').disabled, false);
});
