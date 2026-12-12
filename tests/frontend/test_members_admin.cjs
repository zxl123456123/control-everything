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
