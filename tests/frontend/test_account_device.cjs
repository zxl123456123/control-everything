const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('web/workspace/account-device.js', 'utf8');
const settle = async () => { for(let i=0;i<30;i++) await Promise.resolve(); };
const response = (value,status=200) => ({status,ok:status>=200&&status<300,json:async()=>value});
const session = extra => ({csrf:'synthetic-csrf',account:{sub:'member',name:'测试成员'},membership:'active',admin:false,device:null,...extra});
function fixture(fetcher, {mode='remote',embedded=false,desktop=false,members=async()=>response({items:[],total:0,limit:25,offset:0}),accountSession=null}={}) {
  const nodes=new Map(),calls=[],navigations=[],notices=[],portals=[],timers=new Map(),inactive=new Set();
  let sequence=0,focused=null,unmounted=false,localConfigured=true;
  function node(name,hidden=false) {
    const events=new Map();let ownText='';
    return {hidden,dataset:{},disabled:false,open:false,children:[],
      get textContent(){return ownText+this.children.map(child=>child.textContent||'').join('');},set textContent(value){ownText=String(value);this.children=[];},
      append(...children){this.children.push(...children);},replaceChildren(...children){ownText='';this.children=children;},setAttribute(name,value){this[name]=value;},removeAttribute(name){delete this[name];},
      addEventListener(name,fn){if(!events.has(name))events.set(name,new Set());events.get(name).add(fn);},
      removeEventListener(name,fn){events.get(name)?.delete(fn);},
      emit(name,event={}){for(const fn of [...(events.get(name)||[])])fn({currentTarget:this,preventDefault(){},...event});},
      focus(){focused=name;},showModal(){this.open=true;},close(){this.open=false;this.emit('close');},
      countListeners(type){return events.get(type)?.size || 0;},
      get listenerCount(){return [...events.values()].reduce((a,b)=>a+b.size,0);}};
  }
  const container={set innerHTML(value){for(const tag of value.matchAll(/<[^>]*data-(node|action)="([^"]+)"[^>]*>/g)){nodes.set(tag[1]+':'+tag[2],node(tag[2],/\bhidden\b/.test(tag[0])));}},querySelector(selector){const m=selector.match(/data-(node|action)="([^"]+)"/);return nodes.get(m[1]+':'+m[2]);},replaceChildren(){unmounted=true;}};
  const context=embedded?{context:'synthetic',active:true,onInactive(fn){inactive.add(fn);return()=>inactive.delete(fn);},invalidate(){this.active=false;for(const fn of [...inactive])fn();inactive.clear();}}:null;
  const document=node('document'),windowEvents=node('window');document.createElement=tag=>node(tag);
  const window={document,CERemoteContext:context,addEventListener:(...args)=>windowEvents.addEventListener(...args),removeEventListener:(...args)=>windowEvents.removeEventListener(...args),localStorage:{setItem:(...args)=>notices.push(args)},location:{assign:url=>navigations.push(url)},setTimeout(fn){timers.set(++sequence,fn);return sequence;},clearTimeout(id){timers.delete(id);},fetch:async(path,options)=>{calls.push({path,options});if(path.startsWith('/remote/api/admin/members?')||path.startsWith('/api/desktop/account/members?'))return members(path,options);if(path==='/api/desktop/account/status')return response(accountSession?accountSession():{configured:localConfigured,state:'signed_out'});const result=await fetcher(path,options);if(path==='/api/desktop/remote/status')localConfigured=(await result.json()).configured!==false;return result;}};
  container.closest=()=>desktop ? {} : null;
  vm.runInNewContext(source,{window,AbortController,FormData,URL});
  const dispose=window.StudioAccountDevice.mount(container,{mode,returnHash:desktop?undefined:'#projects',onPortal:value=>portals.push(value)});
  return {calls,navigations,notices,portals,timers,context,dispose,window,windowEvents,visibility(hidden){document.hidden=hidden;document.emit('visibilitychange');},focusWindow(){windowEvents.emit('focus');},get:name=>nodes.get('node:'+name),button:name=>nodes.get('action:'+name),click(name){nodes.get('action:'+name).emit('click');},get focused(){return focused;},get unmounted(){return unmounted;},async tick(){const [id,fn]=timers.entries().next().value;timers.delete(id);fn();await settle();}};
}
test('local account changes notify this window and peers without broadcasting user details or ordinary reads',async t=>{
  let current={configured:true,state:'signed_in',account:{sub:'member-a'},membership:'active'};
  const f=fixture(path=>{
    if(path.endsWith('/account/logout'))current={configured:true,state:'signed_out'};
    return response(path==='/api/bootstrap'?{csrf_token:'fixture'}:{state:'unbound',configured:true});
  },{mode:'local',accountSession:()=>current});
  t.after(f.dispose);
  const events=[];
  f.window.Event=Event;
  f.window.dispatchEvent=event=>events.push(event.type);
  await settle();
  f.click('refresh');await settle();
  assert.deepEqual(events,[]);assert.deepEqual(f.notices,[]);
  current={...current,account:{sub:'member-b'}};
  f.click('refresh');await settle();
  f.click('refresh');await settle();
  assert.deepEqual(events,['ce-account-changed']);
  f.click('logout');await settle();
  assert.deepEqual(events,['ce-account-changed','ce-account-changed']);
  assert.deepEqual(f.notices.map(([key])=>key),['ce.remote.session-change','ce.remote.session-change']);
  assert.doesNotMatch(JSON.stringify(f.notices),/member-/);
});
test('raw independent 401 never parses JSON and exposes only login',async()=>{
  let parsed=false;const f=fixture(async()=>({status:401,ok:false,json(){parsed=true;throw Error('unexpected');}}));await settle();
  assert.equal(parsed,false);assert.equal(f.get('login').hidden,false);assert.equal(f.get('account').textContent,'');
  for(const name of ['activation','invitations','revoke-area','open'])assert.equal(f.get(name).hidden,true);
  assert.match(f.get('status').textContent,/请登录/);assert.equal(f.navigations.length,0);f.dispose();
});
test('local account badges settle after reading an already active ordinary member', async t => {
  const f = fixture(path => response(path === '/api/bootstrap' ? {csrf_token:'local'} : {configured:true,state:'unbound'}), {
    mode:'local', accountSession:() => ({configured:true,state:'signed_in',membership:'active',admin:false,account:{sub:'ordinary',name:'普通成员'}})
  });
  t.after(f.dispose);
  await settle();
  assert.equal(f.get('membership').textContent, '已激活');
  assert.equal(f.get('membership').dataset.icon, 'user-check');
  assert.equal(f.get('membership').dataset.pulse, 'none');
  assert.equal(f.get('activation').hidden, true);
  assert.equal(f.get('invitations').hidden, true);
});

test('device state changes render only static SVG symbols and leave unknown values as text', async t => {
  let state = 'pending';
  const f = fixture(() => response(session({device:{state}})));
  t.after(f.dispose);
  await settle();
  const badge = f.get('device-state');
  for (state of ['pending','provisioned','enrolling','connecting','online','offline','revoking','revoked','unbound','authorizing','awaiting_local_confirmation','<img src=x>']) {
    f.click('refresh');
    await settle();
    const view = f.window.StudioAccountDevice.presentState(state);
    assert.equal(badge.textContent, view.label);
    assert.equal(badge.dataset.icon, view.icon);
    assert.equal(badge.dataset.pulse, view.pulse);
    assert.match(badge.children[0].innerHTML, /^<svg .*aria-hidden="true"><(?:path|circle) /);
    assert.doesNotMatch(badge.children[0].innerHTML, /<img|data:image|undefined/);
  }
  assert.equal(badge.textContent, '状态未知');
});

test('a failed first read retires the loading labels until a successful retry', async t => {
  let fail = true;
  const f = fixture(() => fail ? response({},503) : response(session()));
  t.after(f.dispose);
  await settle();
  for (const key of ['membership','device-state']) {
    assert.equal(f.get(key).textContent,'未读取到');
    assert.equal(f.get(key).dataset.icon,'help');
  }
  fail = false;
  f.click('refresh');
  await settle();
  assert.equal(f.get('membership').textContent,'已激活');
  assert.equal(f.get('device-state').textContent,'尚未绑定');
});

test('standalone login stays in the original tab until a signed-in session expires',async t=>{
  let current = null;
  const f = fixture(() => current ? response(current) : response({},401));
  t.after(f.dispose);
  await settle();
  const login = f.get('login-link');
  assert.equal(login.textContent,'登录账号');
  assert.notEqual(login.target,'_blank');

  current = session();
  f.focusWindow();
  await settle();
  assert.equal(f.get('login').hidden,true);
  current = null;
  f.click('refresh');
  await settle();
  const noticesAfterExpiry = f.notices.length;
  f.focusWindow();
  await settle();
  assert.match(f.get('status').textContent,/登录已过期/);
  assert.equal(f.get('login').hidden,false);
  assert.equal(login.textContent,'重新登录');
  assert.equal(login.target,'_blank');
  assert.equal(f.notices.length,noticesAfterExpiry);
  assert.deepEqual(f.navigations,[]);
});

test('standalone focus recovery adopts the new account and ignores the old administrator write',async t=>{
  let current = session({admin:true}), finishCreation;
  const f = fixture(path=>{
    if (path==='/remote/api/session') return current ? response(current) : response({},401);
    if (path==='/remote/api/admin/members') return new Promise(resolve=>{finishCreation=resolve;});
    if (path==='/remote/api/logout') return response({logout_url:'/oauth2/sign_out'});
    throw Error('unexpected request '+path);
  },{members:()=>response(creationPage([directoryMember(0)]))});
  t.after(f.dispose);
  await settle();
  assert.equal(f.get('members-list').children.length,1);
  f.get('member-username').value='new.member';
  f.get('member-password').value='Synthetic-password';
  f.get('member-create').emit('submit');
  await settle();
  assert.equal(typeof finishCreation,'function');
  current=null;
  f.click('refresh');
  await settle();
  assert.match(f.get('status').textContent,/登录已过期/);
  assert.equal(f.get('status').dataset.tone,'warning');
  assert.equal(f.get('member-username').value,'');
  assert.equal(f.get('member-password').value,'');
  assert.equal(f.get('member-create-status').textContent,'');
  assert.equal(f.get('members-list').children.length,0);

  current=session({account:{sub:'new-member',name:'新成员'},csrf:'new-session-csrf'});
  f.focusWindow();
  await settle();
  finishCreation(response({},401));
  await settle();
  assert.equal(f.get('login').hidden,true);
  assert.equal(f.get('account').textContent,'新成员');
  assert.equal(f.get('status').textContent,'已重新登录。');
  assert.equal(f.get('status').dataset.tone,'success');
  assert.equal(f.get('member-create').hidden,true);
  assert.equal(f.get('invitations').hidden,true);
  assert.equal(f.get('members-list').children.length,0);
  assert.equal(f.get('member-create-status').textContent,'');
  assert.deepEqual(f.navigations,[]);
  f.click('logout');
  await settle();
  const writes=f.calls.filter(call=>call.options.method==='POST');
  assert.deepEqual(writes.map(call=>[call.path,call.options.headers['X-CE-CSRF']]),[
    ['/remote/api/admin/members','synthetic-csrf'],['/remote/api/logout','new-session-csrf']
  ]);
});

test('member access disabled on an online remote device keeps only the available account actions',async t=>{
  const device={device_id:'test-online',state:'online'};
  let membership='active';
  const f=fixture(()=>response(session({membership,device})));
  t.after(f.dispose);
  await settle();
  assert.equal(f.get('open').hidden,false);
  membership='disabled';
  f.click('refresh');
  await settle();
  assert.equal(f.get('membership').textContent,'接入已停用');
  assert.equal(f.get('membership').dataset.tone,'danger');
  assert.equal(f.get('membership').dataset.icon,'ban');
  assert.equal(f.get('activation').hidden,true);
  assert.equal(f.get('open').hidden,true);
  assert.equal(f.get('revoke-area').hidden,false);
  assert.equal(f.button('logout').hidden,false);
});

test('member access disabled on the desktop hides enrollment and retains local navigation and revocation',async t=>{
  let computerState='online';
  const f=fixture(path=>response(path==='/api/bootstrap'
    ? {csrf_token:'local'} : {configured:true,state:computerState}),{
    mode:'local',desktop:true,
    accountSession:()=>({configured:true,state:'signed_in',account:{sub:'member'},membership:'disabled'})
  });
  t.after(f.dispose);
  for (const state of ['online','awaiting_local_confirmation']) {
    computerState=state;
    if (state!=='online') f.click('refresh');
    await settle();
    assert.equal(f.get('membership').textContent,'接入已停用');
    assert.equal(f.get('activation').hidden,true);
    assert.equal(f.get('local-actions').hidden || f.button('authorize').hidden,true);
    assert.equal(f.get('local-actions').hidden || f.button('confirm').hidden,true);
    assert.equal(f.get('open').hidden,false);
    assert.equal(f.button('logout').hidden,false);
    assert.equal(f.get('revoke-area').hidden,false);
  }
});

test('standalone storage recovery resumes an expired visible tab once and only for the session key',async t=>{
  let next=()=>response(session()),finish;
  const f=fixture(()=>next());
  t.after(f.dispose);
  f.window.location.origin='https://example.test';
  const storage=(key,newValue)=>f.windowEvents.emit('storage',{
    key,newValue,storageArea:f.window.localStorage,url:'https://example.test/remote'
  });
  await settle();
  next=()=>response({},401);
  f.click('refresh');
  await settle();
  assert.equal(f.get('login-link').textContent,'重新登录');
  const expiredReads=f.calls.length;
  next=()=>new Promise(resolve=>{finish=resolve;});
  storage('unrelated','unrelated-setting');
  await settle();
  assert.equal(f.calls.length,expiredReads);
  storage('ce.remote.session-change','first-change');
  storage('ce.remote.session-change','second-change');
  await settle();
  assert.equal(f.calls.length,expiredReads+1);
  finish(response(session({account:{sub:'replacement',name:'新成员'},csrf:'new-csrf'})));
  await settle();
  assert.equal(f.get('account').textContent,'新成员');
  assert.equal(f.get('login').hidden,true);
  assert.equal(f.calls.length,expiredReads+1);
  f.dispose();
  storage('ce.remote.session-change','change-after-disposal');
  await settle();
  assert.equal(f.calls.length,expiredReads+1);
});

test('standalone storage recovery waits for visibility and ignores the first anonymous visit',async t=>{
  let current=null;
  const f=fixture(()=>current ? response(current) : response({},401));
  t.after(f.dispose);
  f.window.location.origin='https://example.test';
  const broadcast=()=>f.windowEvents.emit('storage',{key:'ce.remote.session-change',
    newValue:'synthetic-notice',storageArea:f.window.localStorage,url:'https://example.test/remote'});
  await settle();
  const anonymousReads=f.calls.length;
  broadcast();
  await settle();
  assert.equal(f.calls.length,anonymousReads);
  current=session();
  f.focusWindow();
  await settle();
  current=null;
  f.click('refresh');
  await settle();
  f.visibility(true);
  current=session({account:{sub:'replacement',name:'新成员'},csrf:'new-csrf'});
  const hiddenReads=f.calls.length;
  broadcast();
  await settle();
  assert.equal(f.calls.length,hiddenReads);
  assert.equal(f.get('account').textContent,'');
  f.visibility(false);
  await settle();
  assert.equal(f.get('account').textContent,'新成员');
  assert.equal(f.get('login').hidden,true);
  assert.equal(f.calls.length,hiddenReads+1);
});

test('standalone storage recovery resumes the original tab when the callback reuses the Hub session',async t=>{
  const key='ce.remote.relogin-pending';
  const sameSession=session({session_changed:false});
  let authenticated=true, pending=null;
  const original=fixture(()=>authenticated ? response(sameSession) : response({},401));
  t.after(original.dispose);
  await settle();
  authenticated=false;
  original.click('refresh');
  await settle();
  const storage=original.window.localStorage;
  function broadcast(area,oldValue,newValue) {
    original.windowEvents.emit('storage',{key,oldValue,newValue,storageArea:area,url:'https://example.test/remote'});
  }
  storage.setItem=(name,value)=>{if (name===key) pending=value;};
  original.get('login-link').emit('click');
  assert.equal(pending,'1');
  const before=original.calls.length;
  broadcast(storage,null,'1');
  broadcast(storage,'unrelated',null);
  broadcast({},'1',null);
  await settle();
  assert.equal(original.calls.length,before);

  authenticated=true;
  const callback=fixture(()=>response(sameSession));
  t.after(callback.dispose);
  callback.window.localStorage.removeItem=name=>{
    if (name!==key || pending===null) return;
    const old=pending;
    pending=null;
    broadcast(storage,old,null);
  };
  await settle();
  assert.equal(pending,null);
  assert.equal(callback.get('account').textContent,'测试成员');
  assert.deepEqual(original.calls.slice(before).map(call=>call.path),['/remote/api/session']);
  assert.equal(original.get('account').textContent,'测试成员');
  assert.equal(original.get('login').hidden,true);
});

test('unconfigured local account can save service addresses with CSRF and asks for restart',async()=>{
  const f=fixture((path,options)=>response(path==='/api/bootstrap'?{csrf_token:'local'}:path==='/api/desktop/account/configure'?{saved:true,restart_required:true}:{configured:false,state:'unbound'}),{mode:'local'});
  await settle(); assert.equal(f.get('service-config').hidden,false);
  f.get('service-issuer').value='https://identity.example.test/realms/team'; f.get('service-hub').value='https://hub.example.test';
  f.get('service-config').emit('submit'); await settle();
  const writes=f.calls.filter(call=>call.options.method==='POST'); assert.equal(writes.length,1);
  assert.equal(writes[0].path,'/api/desktop/account/configure'); assert.equal(writes[0].options.headers['X-Session-CSRF'],'local');
  assert.deepEqual(JSON.parse(writes[0].options.body),{issuer:'https://identity.example.test/realms/team',hub_origin:'https://hub.example.test'});
  assert.equal(f.get('service-config').hidden,true); assert.match(f.get('status').textContent,/重新打开软件/); assert.equal(f.get('membership').textContent,'待重开');
  f.click('refresh'); await settle(); assert.match(f.get('status').textContent,/重新打开软件/); assert.equal(f.get('device-body').hidden,true); f.dispose();
});
test('remote and configured accounts do not expose or submit service configuration',async()=>{
  for(const mode of ['remote','local']){const f=fixture(path=>response(path==='/api/bootstrap'?{csrf_token:'local'}:mode==='remote'?session():{configured:true,state:'unbound'}),{mode});await settle();
    assert.equal(f.get('service-config').hidden,true); f.get('service-issuer').value='https://identity.example.test'; f.get('service-hub').value='https://hub.example.test'; f.get('service-config').emit('submit'); await settle();
    assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0); f.dispose();}
});
test('an unbound signed-out account can correct a service address',async()=>{
  const f=fixture(path=>response(path==='/api/bootstrap'?{csrf_token:'local'}:path==='/api/desktop/remote/status'?{configured:true,state:'unbound'}:{saved:true,restart_required:true}),{mode:'local',accountSession:()=>({configured:true,state:'signed_out',service_configurable:true})});
  await settle(); assert.equal(f.get('service-config').hidden,true); assert.equal(f.button('edit-services').hidden,false);
  f.click('edit-services'); assert.equal(f.get('service-config').hidden,false); assert.equal(f.focused,'service-issuer');
  f.get('service-issuer').value='https://identity.example.test/realm';f.get('service-hub').value='https://hub.example.test';f.get('service-config').emit('submit');await settle();
  assert.equal(f.calls.filter(call=>call.path==='/api/desktop/account/configure').length,1);assert.match(f.get('status').textContent,/重新打开软件/);assert.equal(f.get('local-account').hidden,true);assert.equal(f.get('local-actions').hidden,true);
  await f.tick(); assert.equal(f.get('membership').textContent,'待重开'); assert.equal(f.button('edit-services').hidden,true); f.dispose();
});
test('failed service configuration gives an actionable message and allows retry',async()=>{
  const f=fixture((path)=>response(path==='/api/bootstrap'?{csrf_token:'local'}:path==='/api/desktop/account/configure'?{error:'remote_configuration_locked'}:{configured:false,state:'unbound'},path==='/api/desktop/account/configure'?409:200),{mode:'local'}); await settle();
  f.get('service-issuer').value='https://identity.example.test'; f.get('service-hub').value='https://hub.example.test'; f.get('service-config').emit('submit'); await settle();
  assert.match(f.get('service-config-status').textContent,/保存失败/);assert.equal(f.button('configure').disabled,false);assert.equal(f.get('service-config').hidden,false);f.dispose();
});
test('independent new session adopts its account and successful logout retires page state',async()=>{
  const f=fixture(path=>response(path.endsWith('/session')?session({session_changed:true,admin:true}):{logout_url:'/oauth2/sign_out'}));await settle();
  assert.equal(f.get('account').textContent,'测试成员');assert.equal(f.get('invitations').hidden,false);assert.equal(f.notices.length,1);
  f.click('logout');await settle();assert.deepEqual(f.navigations,['/oauth2/sign_out']);assert.equal(f.notices.length,2);assert.equal(f.get('account').textContent,'');f.dispose();
});
test('remote mode never loads bootstrap and keeps unbound and offline account management usable',async()=>{
  for(const device of [null,{device_id:'d',name:'测试电脑',state:'offline'},{device_id:'d',name:'测试电脑',state:'online'}]){
    const f=fixture(async()=>response(session({device})));await settle();assert.equal(f.calls[0].path,'/remote/api/session');assert.equal(f.calls.length,1);
    assert.equal(f.get('account').textContent,'测试成员');assert.equal(f.get('open').hidden,device?.state!=='online');assert.equal(f.timers.size,1);f.dispose();
  }
});
test('only boolean admin exposes invitations; non-admin click cannot send a write',async()=>{
  for(const admin of [false,'true',true]){const f=fixture(async()=>response(session({admin})));await settle();assert.equal(f.get('invitations').hidden,admin!==true);if(admin!==true){f.click('invitation');await settle();assert.equal(f.calls.length,1);}f.dispose();}
});
test('invitation disables repeat writes, includes CSRF and stays only in DOM',async()=>{
  let release;const f=fixture(path=>path.endsWith('/session')?response(session({admin:true})):new Promise(resolve=>release=resolve));await settle();
  f.click('invitation');f.click('invitation');assert.equal(f.calls.length,3);assert.equal(f.button('invitation').disabled,true);const write=f.calls.find(call=>call.options.method==='POST');assert.equal(write.options.headers['X-CE-CSRF'],'synthetic-csrf');assert.equal(write.options.body,'{}');
  release(response({invitation:'synthetic-invite'}));await settle();assert.equal(f.get('invitation-code').textContent,'synthetic-invite');assert.equal(f.notices.length,0);assert.equal(f.button('invitation').disabled,false);f.dispose();
});
test('business 403 preserves session, hides invitation result and permits explicit retry',async()=>{
  const f=fixture(path=>response(path.endsWith('/session')?session({admin:true}):{error:'admin_required'},path.endsWith('/session')?200:403),{embedded:true});await settle();f.click('invitation');await settle();
  assert.equal(f.context.active,true);assert.equal(f.navigations.length,0);assert.equal(f.get('invitation-result').hidden,true);assert.equal(f.button('invitation').disabled,false);assert.match(f.get('status').textContent,/请求未成功/);f.dispose();
});
test('raw embedded 401 stops same-page consumers and navigates even if invalidation disposes synchronously',async()=>{
  let reads=0;const f=fixture(()=>++reads===1?response(session()):response({},401),{embedded:true});let stopped=false;f.context.onInactive(()=>stopped=true);await settle();f.click('refresh');await settle();
  assert.equal(stopped,true);assert.equal(f.context.active,false);assert.equal(f.unmounted,true);assert.deepEqual(f.navigations,['/remote']);
});
test('session_changed and account replacement retire embedded context before rendering another identity',async()=>{
  for(const change of [{session_changed:true},{account:{sub:'second',name:'其他人'}}]){let reads=0;const f=fixture(()=>response(session(++reads===1?{}:change)),{embedded:true});await settle();f.click('refresh');await settle();assert.equal(f.context.active,false);assert.deepEqual(f.navigations,['/remote']);assert.notEqual(f.get('account').textContent,'其他人');}
});
test('late invitation cannot reappear after same-tab 401, new CSRF, role loss, or unmount',async()=>{
  for(const change of ['401','csrf','role','dispose']){let release,reads=0;const f=fixture(path=>path.endsWith('/invitations')?new Promise(resolve=>release=resolve):(++reads===1?response(session({admin:true})):change==='401'?response({},401):response(session(change==='role'?{admin:false}:{admin:true,csrf:'new-synthetic-csrf'}))));await settle();f.click('invitation');if(change==='dispose')f.dispose();else f.click('refresh');await settle();release(response({invitation:'late-synthetic-invite'}));await settle();assert.equal(f.get('invitation-code').textContent,'');assert.equal(f.get('invitation-result').hidden,true);f.dispose();}
});
test('logout validates destination then navigates after synchronous context disposal without refresh',async()=>{
  for(const url of ['/oauth2/sign_out','https://example.invalid/logout']){const f=fixture(path=>response(path.endsWith('/session')?session():{logout_url:url}),{embedded:true});await settle();f.click('logout');await settle();assert.equal(f.calls.length,2);assert.deepEqual(f.navigations,url==='/oauth2/sign_out'?['/oauth2/sign_out']:[]);assert.equal(f.context.active,url!=='/oauth2/sign_out');f.dispose();}
});
test('revocation uses modal confirmation, cancel sends nothing and close restores focus',async()=>{
  const f=fixture(path=>response(path.endsWith('/session')?session({device:{device_id:'device/a',state:'online'}}):{revoked:true}));await settle();f.click('revoke');assert.equal(f.get('revoke-dialog').open,true);f.click('cancel-revoke');assert.equal(f.calls.length,1);assert.equal(f.focused,'revoke');f.click('revoke');f.click('confirm-revoke');await settle();assert.equal(f.calls[1].path,'/remote/api/devices/device%2Fa/revoke');f.dispose();
});
test('local mode loads bootstrap once, retains explicit confirmation and disables unconfigured actions',async()=>{
  for(const configured of [false,true]){const f=fixture(path=>response(path==='/api/bootstrap'?{csrf_token:'synthetic-local-csrf'}:{configured,state:'awaiting_local_confirmation',account:{sub:'account',name:'本机待核对'},operation:'recover'}),{mode:'local'});await settle();assert.deepEqual(f.calls.map(c=>c.path),['/api/bootstrap','/api/desktop/remote/status','/api/desktop/account/status']);assert.equal(f.button('authorize').disabled,!configured);assert.equal(f.button('confirm').hidden,false);assert.match(f.button('confirm').textContent,/恢复/);assert.equal(f.calls.length,3);f.click('confirm');await settle();assert.equal(f.calls.length,configured?6:3);if(configured){assert.equal(f.calls[3].options.headers['X-Session-CSRF'],'synthetic-local-csrf');assert.equal(f.calls[3].options.headers['X-CE-CSRF'],undefined);}f.dispose();}
});
test('local rows show identity only when supplied and keep stable states out of the notice',async()=>{
  for(const state of ['unbound','authorizing','revoked','online','offline','connecting','enrolling']) {
    const f=fixture(path=>response(path==='/api/bootstrap'?{csrf_token:'local'}:{state,configured:true}),{mode:'local'});await settle();
    assert.equal(f.get('account').textContent,''); assert.equal(f.get('membership').textContent,'未登录');
    assert.equal(f.get('status').textContent,''); assert.equal(f.get('device-help').textContent,'');
    assert.equal(f.get('device-state').textContent,({unbound:'尚未绑定',authorizing:'授权中',revoked:'连接已撤销',online:'在线',offline:'离线',connecting:'连接中',enrolling:'绑定中'})[state]); f.dispose();
  }
  const f=fixture(path=>response(path==='/api/bootstrap'?{csrf_token:'local'}:{state:'unbound',configured:false}),{mode:'local'});await settle();assert.equal(f.get('membership').textContent,'待配置');assert.equal(f.get('local-actions').hidden,true);assert.equal(f.button('authorize').disabled,true);assert.equal(f.button('authorize').hidden,true);assert.equal(f.get('device-body').hidden,true);f.dispose();
});
test('local polling is serial, visibility-aware and disposal clears timers/listeners/late responses',async()=>{
  let release,reads=0;const f=fixture(path=>path==='/api/bootstrap'?response({csrf_token:'local'}):++reads===1?response({state:'online',configured:true}):new Promise(resolve=>release=resolve),{mode:'local'});await settle();assert.equal(f.get('device-state').textContent,'在线');assert.equal(f.timers.size,1);f.window.document.hidden=true;await f.tick();assert.equal(reads,1);f.window.document.hidden=false;await f.tick();await f.tick();assert.equal(reads,2);const signal=f.calls.at(-1).options.signal;f.dispose();assert.equal(signal.aborted,true);assert.equal(f.timers.size,0);assert.equal(f.button('authorize').listenerCount,0);release(response({state:'offline',account:{sub:'late'}}));await settle();assert.notEqual(f.get('account').textContent,'late');
});

test('refresh disables guarded controls until both local reads finish and restores current state',async()=>{
  let deviceRelease, accountRelease, delayed=false;
  const f=fixture(path=>path==='/api/bootstrap'?response({csrf_token:'local'}):path==='/api/desktop/remote/status' && delayed?new Promise(resolve=>deviceRelease=resolve):response({state:'unbound',configured:true}),
    {mode:'local',accountSession:()=>delayed?new Promise(resolve=>accountRelease=resolve):({configured:true,state:'signed_in',account:{sub:'member'},membership:'active'})});
  await settle(); assert.equal(f.get('refresh-controls').disabled,false); assert.equal(f.button('authorize').disabled,false);
  delayed=true; f.click('refresh'); await settle();
  assert.equal(f.get('refresh-controls').disabled,true); assert.equal(f.get('revoke-refresh-controls').disabled,true); assert.equal(f.button('refresh').disabled,true); assert.equal(f.get('refreshing').hidden,false);
  f.click('authorize'); assert.equal(f.calls.filter(c=>c.options.method==='POST').length,0);
  deviceRelease(response({state:'unbound',configured:true})); await settle(); assert.equal(f.get('refresh-controls').disabled,true);
  accountRelease({configured:true,state:'signed_in',account:{sub:'member'},membership:'active'}); await settle();
  assert.equal(f.get('refresh-controls').disabled,false); assert.equal(f.button('refresh').disabled,false); assert.equal(f.get('refreshing').hidden,true); assert.equal(f.button('authorize').disabled,false);
  delayed=false; f.click('authorize'); await settle(); assert.equal(f.calls.filter(c=>c.path==='/api/desktop/remote/authorize').length,1); f.dispose();
});

test('background polling retains controls and refresh feedback while applying new device state',async()=>{
  for(const mode of ['local','remote']) {
    let release, delayed=false;
    const f=fixture(path=>path==='/api/bootstrap'?response({csrf_token:'local'}):delayed?new Promise(resolve=>release=resolve):response(mode==='local'?{state:'online',configured:true}:session({device:{device_id:'test-device',state:'online'}})),{mode});
    await settle();
    delayed=true; await f.tick(); await settle();
    assert.equal(f.get('refresh-controls').disabled,false);
    assert.equal(f.get('revoke-refresh-controls').disabled,false);
    assert.equal(f.button('refresh').disabled,false);
    assert.equal(f.get('refreshing').hidden,true);
    const reads=f.calls.length; await f.tick(); assert.equal(f.calls.length,reads);
    delayed=false;
    release(response(mode==='local'?{state:'offline',configured:true}:session({device:{device_id:'test-device',state:'offline'}})));
    await settle();
    assert.equal(f.get('device-state').textContent,'离线');
    assert.equal(f.get('refreshing').hidden,true);
    f.dispose();
  }
});

test('failed refresh releases controls while retaining explicit error',async()=>{
  let fail=false;const f=fixture(path=>{if(fail)throw new Error('读取失败');return response(path==='/api/bootstrap'?{csrf_token:'local'}:{state:'unbound',configured:true});},{mode:'local'});
  await settle(); fail=true; f.click('refresh'); await settle();
  assert.equal(f.get('refresh-controls').disabled,false); assert.equal(f.get('revoke-refresh-controls').disabled,false); assert.equal(f.get('refreshing').hidden,true); assert.equal(f.get('status').textContent,'读取失败'); f.dispose();
});

test('refresh keeps revoke confirmation disabled until target changes can be rejected',async()=>{
  let release, reads=0; const f=fixture(()=>++reads===1?response(session({device:{device_id:'first',state:'online'}})):new Promise(resolve=>release=resolve));
  await settle(); f.click('revoke'); f.click('refresh'); await settle();
  assert.equal(f.get('revoke-refresh-controls').disabled,true); f.click('confirm-revoke'); assert.equal(f.calls.filter(c=>c.options.method==='POST').length,0);
  release(response(session({device:{device_id:'second',state:'online'}}))); await settle();
  assert.equal(f.get('revoke-refresh-controls').disabled,false); f.click('confirm-revoke'); await settle();
  assert.equal(f.calls.filter(c=>c.options.method==='POST').length,0); assert.match(f.get('revoke-error').textContent,/状态已变化/); f.dispose();
});

test('compact local rows retain authorization codes, explicit account confirmation, restart notice and read errors',async()=>{
  let current={configured:true,state:'authorizing',verification_uri:'https://example.test/activate',user_code:'SYNTHETIC'};
  const f=fixture(path=>response(path==='/api/bootstrap'?{csrf_token:'local'}:current),{mode:'local'});await settle();
  assert.equal(f.get('grant').hidden,false);assert.equal(f.get('code').textContent,'SYNTHETIC');assert.equal(f.get('verification').href,current.verification_uri);assert.equal(f.button('authorize').disabled,true);
  current={configured:true,state:'awaiting_local_confirmation',account:{sub:'synthetic-account',name:'待核对账号'}};f.click('refresh');await settle();
  assert.equal(f.get('account').textContent,'');assert.equal(f.button('confirm').hidden,false);assert.equal(f.button('authorize').hidden,true);assert.match(f.get('local-help').textContent,/待核对账号/);assert.equal(f.calls.filter(c=>c.options.method==='POST').length,0);
  current={configured:true,state:'online',runtime_restart_required:true};f.click('refresh');await settle();assert.match(f.get('status').textContent,/重新打开软件/);
  current=null;f.window.fetch=async()=>{throw new Error('Synthetic unavailable');};f.click('refresh');await settle();assert.equal(f.get('status').textContent,'Synthetic unavailable');assert.equal(f.get('status').dataset.tone,'error');f.dispose();
});

test('revocation keeps the domain dialog and its target on failure, prevents repeats and blocks closing while pending',async()=>{
  let release;const f=fixture(path=>path.endsWith('/session')?response(session({device:{device_id:'synthetic-device',state:'online'}})):new Promise(resolve=>release=resolve));await settle();
  f.click('revoke');assert.equal(f.focused,'cancel-revoke');f.click('confirm-revoke');f.click('confirm-revoke');
  assert.equal(f.calls.length,2);assert.equal(f.get('revoke-dialog').open,true);assert.equal(f.button('confirm-revoke').disabled,true);
  f.click('cancel-revoke');assert.equal(f.get('revoke-dialog').open,true);
  release(response({},403));await settle();assert.equal(f.get('revoke-dialog').open,true);assert.equal(f.get('revoke-error').hidden,false);assert.match(f.get('revoke-error').textContent,/请求未成功/);assert.equal(f.focused,'revoke-error');assert.equal(f.button('confirm-revoke').disabled,false);
  f.click('cancel-revoke');assert.equal(f.focused,'revoke');f.dispose();
});

test('revocation rejects a changed connection identity and IME cancel keeps the current layer',async()=>{
  let reads=0;const f=fixture(()=>response(session({device:{device_id:++reads===1?'first':'replacement',state:'online'}})));await settle();f.click('revoke');
  let prevented=0;f.get('revoke-dialog').emit('compositionstart');f.get('revoke-dialog').emit('cancel',{preventDefault(){prevented++;}});assert.equal(prevented,1);assert.equal(f.get('revoke-dialog').open,true);
  f.get('revoke-dialog').emit('compositionend');f.click('refresh');await settle();f.click('confirm-revoke');await settle();
  assert.equal(f.calls.filter(call=>call.options.method==='POST').length,0);assert.match(f.get('revoke-error').textContent,/状态已变化/);assert.equal(f.get('revoke-dialog').open,true);
  f.get('revoke-dialog').emit('cancel');assert.equal(f.get('revoke-dialog').open,false);f.dispose();
});

const directoryMember = index => ({account:{sub:'private-sub-'+index,name:'成员 '+index,registered_at:1704067200,enabled:true},membership:'active',admin:index===0,device:index===0?{device_id:'private-device',name:'工作电脑',state:'online'}:null});
const directoryPage = (items,total=items.length,offset=0) => ({items,total,limit:25,offset});
test('only a real admin reads the registered directory using a same-origin CSRF-protected GET',async()=>{
  for(const admin of [false,'true',true]) {
    let requests=0;
    const f=fixture(()=>response(session({admin})),{members:async(path,options)=>{requests++;assert.equal(path,'/remote/api/admin/members?limit=25&offset=0');assert.equal(options.method,'GET');assert.equal(options.credentials,'same-origin');assert.equal(options.headers['X-CE-CSRF'],'synthetic-csrf');assert.equal(options.body,undefined);return response(directoryPage([{...directoryMember(0),account:{...directoryMember(0).account,name:'<img src=x onerror=alert(1)>'}}]));}});
    await settle();assert.equal(requests,admin===true?1:0);
    if(admin===true){const rows=f.get('members-list').children;assert.equal(rows.length,1);assert.equal(rows[0].children.length,5);assert.equal(rows[0].children[0].textContent,'<img src=x onerror=alert(1)>');assert.equal(rows[0].children[1].textContent,'管理员');assert.equal(rows[0].children[2].textContent,'已激活');assert.equal(rows[0].children[3].textContent,'工作电脑 · 在线');assert.notEqual(rows[0].children[4].textContent,'—');assert.doesNotMatch(JSON.stringify(rows),/private-sub|private-device|deviceToken/);}
    else {assert.equal(f.get('members-list').children.length,0);assert.equal(f.get('invitations').hidden,true);}f.dispose();
  }
});
test('member pagination advances by the server page and does not duplicate a pending read',async()=>{
  let release;const offsets=[];
  const f=fixture(()=>response(session({admin:true})),{members:async(path)=>{const offset=Number(new URL('https://example.test'+path).searchParams.get('offset'));offsets.push(offset);if(offset===25)return new Promise(resolve=>release=resolve);return response(directoryPage(Array.from({length:25},(_,i)=>directoryMember(i)),26));}});
  await settle();assert.equal(f.get('members-page').textContent,'1 / 2');assert.equal(f.button('members-previous').disabled,true);f.click('members-next');f.click('members-next');assert.deepEqual(offsets,[0,25]);assert.equal(f.button('members-next').disabled,true);
  release(response(directoryPage([directoryMember(25)],26,25)));await settle();assert.equal(f.get('members-page').textContent,'2 / 2');assert.equal(f.get('members-list').children[0].children[0].textContent,'成员 25');assert.equal(f.button('members-next').disabled,true);
  f.click('members-previous');await settle();assert.deepEqual(offsets,[0,25,0]);assert.equal(f.get('members-page').textContent,'1 / 2');f.dispose();
});
test('member directory configuration and read failures are real errors, never invented empty success',async()=>{
  for(const code of ['member_directory_not_configured','member_directory_unavailable']){const f=fixture(()=>response(session({admin:true})),{members:()=>response({error:code},503)});await settle();assert.equal(f.get('members-table').hidden,true);assert.equal(f.get('members-status').dataset.tone,'error');assert.match(f.get('members-status').textContent,/未配置|不可用/);assert.doesNotMatch(f.get('members-status').textContent,/暂无注册成员/);assert.equal(f.get('invitations').hidden,false);f.dispose();}
  const f=fixture(()=>response(session({admin:true})),{members:()=>response(directoryPage([],1))});await settle();assert.match(f.get('members-status').textContent,/未完整读取/);f.dispose();
  {const f=fixture(()=>response(session({admin:true})),{members:()=>response({...directoryPage([directoryMember(0)]),source:'hub_members'})});await settle();assert.equal(f.get('members-table').hidden,false);assert.match(f.get('members-status').textContent,/目录未配置/);f.dispose();}
});
test('directory responses cannot survive retirement, CSRF rotation, role loss or unmount',async()=>{
  for(const change of ['401','identity','csrf','role','dispose']) {
    let release,reads=0,memberReads=0;
    const f=fixture(()=>++reads===1?response(session({admin:true})):change==='401'?response({},401):response(session(change==='identity'?{admin:true,account:{sub:'replacement',name:'其他账号'}}:change==='csrf'?{admin:true,csrf:'new'}:{admin:false})),{embedded:true,members:()=>++memberReads===1?new Promise(resolve=>release=resolve):response(directoryPage([]))});
    await settle();if(change==='dispose')f.dispose();else f.click('refresh');await settle();release(response(directoryPage([directoryMember(0)])));await settle();assert.equal(f.get('members-list').children.length,0);if(change==='role')assert.equal(f.get('invitations').hidden,true);f.dispose();
  }
});
test('a forbidden directory read clears previously visible rows and retains the valid account context',async()=>{
  let reads=0;const f=fixture(()=>response(session({admin:true})),{embedded:true,members:()=>++reads===1?response(directoryPage([directoryMember(0)])):response({error:'admin_required'},403)});await settle();assert.equal(f.get('members-list').children.length,1);f.click('refresh');await settle();assert.equal(f.get('members-list').children.length,0);assert.equal(f.get('invitations').hidden,true);assert.equal(f.context.active,true);assert.match(f.get('status').textContent,/刷新状态/);f.dispose();
});
test('local status publishes only a configured portal while keeping account and computer confirmation separate',async()=>{
  let state={configured:true,state:'unbound',portal_url:'https://portal.example.test/remote'};const f=fixture(path=>response(path==='/api/bootstrap'?{csrf_token:'local'}:state),{mode:'local'});await settle();assert.equal(f.portals.at(-1),state.portal_url);assert.equal(f.get('account').textContent,'');assert.equal(f.button('confirm').hidden,true);assert.equal(f.get('device-state').textContent,'尚未绑定');assert.equal(f.button('authorize').textContent,'连接这台电脑');
  state={configured:false,state:'unbound',portal_url:'https://portal.example.test/remote'};f.click('refresh');await settle();assert.equal(f.portals.at(-1),'');assert.equal(f.button('authorize').hidden,true);f.dispose();
});

test('real account DOM keeps members private to admins and uses the full responsive theme cascade',async t=>{
  const {Window}=await import('./node_modules/happy-dom/lib/index.js');
  for(const theme of ['light','dark'])for(const width of [1280,390]){
  const w=new Window({url:'https://example.test/remote',settings:{disableJavaScriptFileLoading:true,disableCSSFileLoading:true}});
  w.happyDOM.setViewport({width,height:844});
  t.after(()=>{w.happyDOM.abort();w.close();});
  w.document.write('<main id="ce-studio"></main>');const root=w.document.getElementById('ce-studio');
  root.dataset.theme=theme;
  const remotePage=new w.DOMParser().parseFromString(fs.readFileSync('web/workspace/remote-account.html','utf8'),'text/html');
  const brand=remotePage.querySelector('.ce-account-brand');w.document.body.prepend(brand);
  for(const name of ['workspace.css','remote-account.css','studio-preview.css']){const style=w.document.createElement('style');style.textContent=fs.readFileSync('web/workspace/'+name,'utf8');w.document.head.append(style);}
  const directory=[{...directoryMember(0),account:{...directoryMember(0).account,name:'<img src=x onerror=alert(1)>'},device:{device_id:'private-device',name:'工作电脑',state:'offline'}},{...directoryMember(1),membership:'inactive'},{...directoryMember(2),account:{...directoryMember(2).account,enabled:false}}];
  let admin=true;w.fetch=async path=>response(path.startsWith('/remote/api/admin/members?')?directoryPage(directory):session({admin}));
  w.eval(source);const dispose=w.StudioAccountDevice.mount(root,{mode:'remote'});t.after(dispose);
  for(let i=0;i<8;i++)await new Promise(resolve=>setImmediate(resolve));
  const controls=root.querySelector('[data-node="refresh-controls"]');
  for(const selector of ['[data-action="authorize"]','[data-action="confirm"]','[data-action="account-authorize"]','[data-action="logout"]','[data-action="revoke"]','[data-action="invitation"]','[data-node="activation"] button','[data-action="configure"]'])assert.equal(controls.contains(root.querySelector(selector)),true);
  const revokeControls=root.querySelector('[data-node="revoke-refresh-controls"]');
  assert.equal(revokeControls.contains(root.querySelector('[data-action="confirm-revoke"]')),true);assert.equal(revokeControls.contains(root.querySelector('[data-action="cancel-revoke"]')),false);
  assert.equal(w.getComputedStyle(controls).padding,'0px');assert.equal(w.getComputedStyle(controls).borderWidth,'0px');
  assert.equal(root.querySelectorAll('table tbody tr').length,3);assert.equal(root.querySelectorAll('img').length,0);assert.equal(root.querySelector('td').textContent,'<img src=x onerror=alert(1)>');
  assert.equal(w.getComputedStyle(root.querySelector('td')).fontSize,'15px');assert.equal(w.getComputedStyle(root.querySelector('h2')).fontSize,'16px');assert.equal(w.getComputedStyle(root.querySelector('tbody tr')).display,width===390?'grid':'table-row');
  const rows=[...root.querySelectorAll('tbody tr')];
  assert.equal(rows[1].style.getPropertyValue('--ce-account-delay'),'55ms');
  for (const badge of root.querySelectorAll('.ce-account-badge')) {
    assert.equal(badge.querySelectorAll('svg').length,1);
    assert.equal(badge.querySelector('svg').getAttribute('aria-hidden'),'true');
    assert.ok(badge.querySelector('svg path'));
  }
  assert.equal(rows[0].cells[2].textContent,'已激活');assert.equal(rows[0].cells[2].querySelector('.ce-account-badge').dataset.tone,'success');
  assert.equal(rows[0].cells[3].textContent,'工作电脑 · 离线');assert.equal(rows[0].cells[3].querySelector('.ce-account-badge').dataset.tone,'neutral');
  assert.equal(rows[1].cells[2].textContent,'待激活');assert.equal(rows[1].cells[2].querySelector('.ce-account-badge').dataset.tone,'warning');
  assert.equal(rows[2].cells[2].textContent,'账号停用');assert.equal(rows[2].cells[2].querySelector('.ce-account-badge').dataset.tone,'danger');
  assert.equal(w.getComputedStyle(rows[0].cells[2].querySelector('.ce-account-badge')).fontSize,'14px');
  assert.equal(w.getComputedStyle(rows[0].cells[1].querySelector('.ce-account-role')).fontSize,'15px');
  assert.equal(rows[0].cells[1].querySelector('svg').getAttribute('aria-hidden'),'true');
  const icons=[...root.querySelectorAll('.ce-account-setting .ce-account-media svg')];assert.equal(icons.length,2);assert.notEqual(icons[0].innerHTML,icons[1].innerHTML);assert.ok(icons.every(icon=>icon.getAttribute('aria-hidden')==='true'));
  assert.equal(root.querySelector('.ce-account-grid').contains(root.querySelector('[data-node="invitations"]')),false);assert.equal(root.querySelectorAll('th').length,5);assert.equal(root.querySelector('input[type="checkbox"]'),null);
  assert.equal(w.getComputedStyle(root.querySelector('.ce-account-media')).width,'22px');assert.equal(w.getComputedStyle(root.querySelector('.ce-account-card')).borderTopWidth,'0px');
  const refreshStyle=w.getComputedStyle(root.querySelector('[data-action="refresh"]'));assert.equal(refreshStyle.minHeight,width===390?'44px':'36px');assert.match(refreshStyle.transition,/transform 180ms/);
  const themeButton=brand.querySelector('[data-theme-toggle]');assert.equal(themeButton.closest('.ce-account'),null);
  assert.equal(w.getComputedStyle(themeButton).minHeight,width===390?'44px':'36px');assert.match(w.getComputedStyle(themeButton).transition,/transform 180ms/);
  themeButton.disabled=true;assert.equal(Number(w.getComputedStyle(themeButton).opacity),0.5);themeButton.disabled=false;
  themeButton.setAttribute('aria-busy','true');assert.equal(w.getComputedStyle(themeButton).cursor,'wait');themeButton.removeAttribute('aria-busy');
  assert.equal(w.getComputedStyle(root.querySelector('input')).fontSize,width===390?'16px':'15px');
  admin=false;root.querySelector('[data-action="refresh"]').click();for(let i=0;i<8;i++)await new Promise(resolve=>setImmediate(resolve));assert.equal(root.querySelector('[data-node="invitations"]').hidden,true);assert.equal(root.querySelectorAll('tbody tr').length,0);
  }
});

test('a hidden standalone page clears members and invitation before resuming into a logged-out session',async()=>{
  let expired=false;const f=fixture(path=>expired?response({},401):response(path.endsWith('/session')?session({admin:true}):{invitation:'synthetic-private-invite'}),{members:()=>response(directoryPage([directoryMember(0)]))});await settle();f.click('invitation');await settle();assert.equal(f.get('members-list').children.length,1);assert.equal(f.get('invitation-code').textContent,'synthetic-private-invite');
  const before=f.calls.length;f.visibility(true);assert.equal(f.get('members-list').children.length,0);assert.equal(f.get('invitation-code').textContent,'');assert.equal(f.get('invitations').hidden,true);assert.equal(f.calls.length,before);
  expired=true;f.visibility(false);assert.equal(f.get('members-list').children.length,0);assert.equal(f.get('invitations').hidden,true);await settle();assert.equal(f.get('login').hidden,false);assert.equal(f.calls.filter(call=>call.path.startsWith('/remote/api/admin/members?')).length,1);f.dispose();
});
test('directory and invitation replies from before concealment cannot repopulate the hidden or resumed admin view',async()=>{
  let finishDirectory;const delayed=fixture(()=>response(session({admin:true})),{members:()=>new Promise(resolve=>finishDirectory=resolve)});await settle();delayed.visibility(true);finishDirectory(response(directoryPage([directoryMember(0)])));await settle();assert.equal(delayed.get('members-list').children.length,0);assert.equal(delayed.get('invitations').hidden,true);delayed.dispose();
  let finishInvite;const f=fixture(path=>path.endsWith('/session')?response(session({admin:true})):new Promise(resolve=>finishInvite=resolve));await settle();f.click('invitation');f.visibility(true);f.visibility(false);await settle();finishInvite(response({invitation:'old-private-invite'}));await settle();assert.equal(f.get('invitation-code').textContent,'');assert.equal(f.get('invitation-result').hidden,true);f.dispose();
});
test('focus clears the directory before serial reauthorization and disposal removes the lifecycle listeners',async()=>{
  let reads=0,finish;const f=fixture(()=>++reads===1?response(session({admin:true})):new Promise(resolve=>finish=resolve),{members:()=>response(directoryPage([directoryMember(0)]))});await settle();assert.equal(f.get('members-list').children.length,1);
  f.focusWindow();f.focusWindow();assert.equal(f.get('members-list').children.length,0);assert.equal(f.get('invitations').hidden,true);assert.equal(reads,2);
  finish(response(session({admin:false})));await settle();assert.equal(f.get('members-list').children.length,0);assert.equal(f.get('invitations').hidden,true);assert.equal(f.window.document.listenerCount,1);assert.equal(f.windowEvents.countListeners('focus'),1);
  f.dispose();assert.equal(f.window.document.listenerCount,0);assert.equal(f.windowEvents.listenerCount,0);const calls=f.calls.length;f.focusWindow();f.visibility(false);await settle();assert.equal(f.calls.length,calls);
});
test('local admin members are inline, scoped to the signed-in account and cleared on role loss',async()=>{
  let current={configured:true,state:'signed_in',account:{sub:'owner',name:'Owner'},membership:'active',admin:true};
  let memberReads=0;
  const f=fixture(path=>response(path==='/api/bootstrap'?{csrf_token:'local-csrf'}:{configured:true,state:'unbound'}),{mode:'local',accountSession:()=>current,members:async(path,options)=>{memberReads++;assert.equal(path,'/api/desktop/account/members?limit=25&offset=0');assert.equal(options.headers['X-Session-Client'],'panel');assert.equal(options.headers.Authorization,undefined);return response(directoryPage([directoryMember(0)]));}});
  await settle();assert.equal(f.get('account').textContent,'Owner');assert.equal(f.get('invitations').hidden,false);assert.equal(f.get('members-list').children.length,1);assert.equal(memberReads,1);assert.equal(f.calls.some(call=>call.options.method==='POST'),false);
  current={...current,admin:false};f.click('refresh');await settle();assert.equal(f.get('invitations').hidden,true);assert.equal(f.get('members-list').children.length,0);assert.equal(memberReads,1);f.dispose();
});

test('local account login and logout never confirm or revoke the computer',async()=>{
  let current={configured:true,state:'signed_out',account:null,admin:false};
  const f=fixture((path,options)=>{if(path.endsWith('/account/authorize'))current={configured:true,state:'signed_in',account:{sub:'owner',name:'Owner'},membership:'active',admin:false};if(path.endsWith('/account/logout'))current={configured:true,state:'signed_out',account:null,admin:false};return response(path==='/api/bootstrap'?{csrf_token:'local-csrf'}:path.startsWith('/api/desktop/account/')?{}:{configured:true,state:'online'});},{mode:'local',accountSession:()=>current});
  await settle();f.click('account-authorize');await settle();assert.equal(f.get('account').textContent,'Owner');assert.equal(f.button('logout').hidden,false);f.click('logout');await settle();assert.equal(f.get('account').textContent,'');assert.equal(f.get('device-state').textContent,'在线');
  const writes=f.calls.filter(call=>call.options.method==='POST');assert.deepEqual(writes.map(call=>call.path),['/api/desktop/account/authorize','/api/desktop/account/logout']);for(const call of writes)assert.equal(call.options.headers['X-Session-CSRF'],'local-csrf');f.dispose();
});

test('pending local login keeps its button disabled and cannot start another grant',async()=>{
  let current={configured:true,state:'signed_out',account:null,admin:false};
  const f=fixture(path=>{if(path.endsWith('/account/authorize'))current={...current,state:'authorizing',verification_uri:'https://id.example.test/device',user_code:'SYNTHETIC-CODE'};return response(path==='/api/bootstrap'?{csrf_token:'local-csrf'}:{configured:true,state:'unbound'});},{mode:'local',accountSession:()=>current});
  await settle();f.click('account-authorize');await settle();assert.equal(f.button('account-authorize').disabled,true);assert.equal(f.get('account-code').textContent,'SYNTHETIC-CODE');f.click('account-authorize');await settle();assert.equal(f.calls.filter(call=>call.path.endsWith('/account/authorize')).length,1);f.dispose();
});

test('local account privacy listeners are removed on disposal',async()=>{
  const f=fixture(path=>response(path==='/api/bootstrap'?{csrf_token:'local'}:{configured:false,state:'unbound'}),{mode:'local'});await settle();assert.equal(f.window.document.listenerCount,1);assert.equal(f.windowEvents.listenerCount,1);f.dispose();assert.equal(f.window.document.listenerCount,0);assert.equal(f.windowEvents.listenerCount,0);
});

test('remote device state updates without navigation and hidden pages stop polling',async()=>{
  let state='offline';
  const f=fixture(()=>response(session({device:{device_id:'own-device',state}})));await settle();
  assert.equal(f.get('open').hidden,true);assert.match(f.get('device-help').textContent,/自动更新/);
  state='online';await f.tick();assert.equal(f.get('open').hidden,false);assert.equal(f.get('device-state').textContent,'在线');
  const before=f.calls.length;f.visibility(true);assert.equal(f.timers.size,0);assert.equal(f.calls.length,before);
  f.visibility(false);await settle();assert.equal(f.timers.size,1);f.focusWindow();await settle();assert.equal(f.timers.size,1);
  f.dispose();assert.equal(f.timers.size,0);
});

test('background session refresh preserves current invitations without reloading members',async()=>{
  let memberReads=0;
  const f=fixture(path=>response(path.endsWith('/session')?session({admin:true}):{invitation:'synthetic-invite'}),{members:()=>{memberReads++;return response(directoryPage([directoryMember(0)]));}});
  await settle();f.click('invitation');await settle();assert.equal(f.get('invitation-code').textContent,'synthetic-invite');
  await f.tick();await f.tick();assert.equal(memberReads,1);assert.equal(f.get('invitation-code').textContent,'synthetic-invite');
  f.dispose();
});

test('remote polling stays serial and stops after session expiry until explicit refresh',async()=>{
  let reads=0,finish;
  const f=fixture(()=>++reads===1?response(session()):new Promise(resolve=>finish=resolve));await settle();
  await f.tick();await f.tick();assert.equal(reads,2);
  finish(response({},401));await settle();assert.equal(f.timers.size,0);assert.equal(f.get('login').hidden,false);
  f.window.fetch=async()=>{reads++;return response(session());};
  f.click('refresh');await settle();assert.equal(reads,3);assert.equal(f.timers.size,1);assert.equal(f.get('login').hidden,true);
  f.dispose();
});

test('role loss during polling clears invitations and invalidates late admin writes',async()=>{
  let admin=true,finish;
  const f=fixture(path=>path.endsWith('/session')?response(session({admin})):new Promise(resolve=>finish=resolve));await settle();
  f.click('invitation');admin=false;f.click('refresh');await settle();assert.equal(f.get('invitations').hidden,true);
  admin=true;f.click('refresh');await settle();finish(response({invitation:'retired-invite'}));await settle();
  assert.equal(f.get('invitation-code').textContent,'');f.dispose();
});

test('an expired in-flight session also cancels a queued focus recheck',async()=>{
  let reads=0,finish;
  const f=fixture(()=>++reads===1?response(session()):new Promise(resolve=>finish=resolve));await settle();
  await f.tick();f.focusWindow();finish(response({},401));await settle();
  assert.equal(reads,2);assert.equal(f.timers.size,0);assert.equal(f.get('login').hidden,false);f.dispose();
});

test('local authorization links prefer complete URLs and keep confirmation codes visible',async()=>{
  const grant={verification_uri:'https://id.example.test/device',verification_uri_complete:'https://id.example.test/device?user_code=TEST-CODE',user_code:'TEST-CODE'};
  const f=fixture(path=>response(path==='/api/bootstrap'?{csrf_token:'local'}:{configured:true,state:'authorizing',...grant}),{mode:'local',accountSession:()=>({configured:true,state:'authorizing',...grant})});
  await settle();assert.equal(f.get('verification').href,grant.verification_uri_complete);assert.equal(f.get('account-verification').href,grant.verification_uri_complete);
  assert.equal(f.get('code').textContent,'TEST-CODE');assert.equal(f.get('account-code').textContent,'TEST-CODE');f.dispose();
});

test('computer authorization failures offer recovery without confirming or rebinding',async()=>{
  for(const [code,message] of [['expired_token',/过期/],['remote_membership_required',/管理员/],['remote_disconnect_required',/先撤销.*本地项目.*保留/],['device_already_bound',/^账号已绑定电脑。$/],['remote_authorization_required',/重新连接/],['remote_identity_changed',/核对账号/],['account_login_required',/先登录/]]) {
    const f=fixture(path=>response(path==='/api/bootstrap'?{csrf_token:'local'}:{configured:true,state:'unbound',code}),{mode:'local'});await settle();
    assert.match(f.get('device-error').textContent,message);assert.equal(f.calls.some(call=>call.options.method==='POST'),false);f.dispose();
  }
});

test('confirmation conflict immediately offers the configured binding page without revocation',async()=>{
  const f=fixture(path=>path==='/api/bootstrap'?response({csrf_token:'local'}):path.endsWith('/status')?response({configured:true,state:'awaiting_local_confirmation',account:{sub:'member'},portal_url:'https://account.example.test/remote'}):response({reason:'device_already_bound'},409),{mode:'local',desktop:true});
  await settle();f.click('confirm');await settle();
  assert.equal(f.get('device-error').textContent,'账号已绑定电脑。');assert.equal(f.get('status').textContent,'');
  assert.equal(f.get('binding').hidden,false);assert.equal(f.get('binding').href,'https://account.example.test/remote');
  assert.equal(f.button('authorize').hidden,true);assert.equal(f.button('confirm').hidden,true);assert.equal(f.get('open').hidden,true);
  assert.equal(f.calls.filter(call=>call.path==='/api/desktop/remote/status').length,1);
  assert.deepEqual(f.calls.filter(call=>call.options.method==='POST').map(call=>call.path),['/api/desktop/remote/confirm']);
  f.dispose();
});

test('only a standalone desktop conflict replaces reconnect with a valid public binding link',async()=>{
  const portal='https://account.example.test/remote';
  for(const [desktop,code,url,linked] of [[true,'device_already_bound',portal,true],[false,'device_already_bound',portal,false],[true,'',portal,false],...['',undefined,'javascript:alert(1)','https://user:pass@example.test/remote','https://example.test/other','https://example.test/remote?next=bad','https://example.test/remote#bad','http://localhost/remote','http://127.0.0.1/remote','http://[::1]/remote','/remote'].map(url=>[true,'device_already_bound',url,false])]) {
    const f=fixture(path=>response(path==='/api/bootstrap'?{csrf_token:'local'}:{configured:true,state:'unbound',code,portal_url:url}),{mode:'local',desktop});await settle();
    assert.equal(f.get('binding').hidden,!linked);assert.equal(f.button('authorize').hidden,linked);
    assert.equal(f.get('open').hidden,!desktop||linked);
    if(linked)assert.equal(f.get('binding').href,portal);else assert.equal(f.get('binding').href,undefined);
    assert.equal(f.calls.some(call=>call.options.method==='POST'),false);f.dispose();
  }
});

test('refresh retires the binding conflict link and restores navigation and login without stale errors',async()=>{
  let current={configured:true,state:'unbound',code:'device_already_bound',portal_url:'https://account.example.test/remote'};
  const f=fixture(path=>response(path==='/api/bootstrap'?{csrf_token:'local'}:current),{mode:'local',desktop:true});await settle();
  for(const state of ['unbound','authorizing','awaiting_local_confirmation','online','offline','revoked']) {
    current={configured:true,state};f.click('refresh');await settle();
    assert.equal(f.get('binding').hidden,true);assert.equal(f.get('binding').href,undefined);assert.equal(f.get('device-error').textContent,'');
    assert.equal(f.get('open').hidden,false);assert.equal(f.button('account-authorize').hidden,false);
    assert.equal(f.button('authorize').hidden,state==='awaiting_local_confirmation');
  }
  const html=fs.readFileSync('web/workspace/desktop.html','utf8');assert.match(html,/<a href="\/studio" aria-label="返回工作台" title="返回工作台">/);
  assert.match(source,/data-node="binding" target="_blank" rel="noopener noreferrer"/);
  f.dispose();
});

const creationPage = items => ({...directoryPage(items || []),account_creation_available:true});
const createdMember = membership => ({account:{sub:'created-sub',name:'new.member',enabled:true},created:true,membership});
test('only an administrator with explicit creation capability can submit an account',async()=>{
  for(const [admin,capability] of [[false,true],[true,false],[true,undefined],[true,true]]){
    const f=fixture(()=>response(session({admin})),{members:()=>response({...directoryPage([]),account_creation_available:capability})});await settle();
    assert.ok(f.get('member-create'));assert.equal(f.get('member-create').hidden,!(admin&&capability===true));
    if(!admin||capability!==true){f.get('member-username').value='new.member';f.get('member-password').value='Synthetic-password';f.get('member-create').emit('submit');await settle();assert.equal(f.calls.some(c=>c.options.method==='POST'),false);}f.dispose();
  }
});

test('remote and local creation send one protected POST without trimming the password',async()=>{
  for(const mode of ['remote','local']){
    let finish,memberReads=0;
    const f=fixture(path=>path==='/api/bootstrap'?response({csrf_token:'local'}):path.endsWith('/session')?response(session({admin:true})):path.endsWith('/status')?response({configured:true,state:'unbound'}):new Promise(resolve=>finish=resolve),{mode,accountSession:()=>({configured:true,state:'signed_in',account:{sub:'owner'},membership:'active',admin:true}),members:()=>{memberReads++;return response(creationPage());}});await settle();
    f.get('member-username').value='new.member';f.get('member-password').value='  Synthetic password  ';f.get('member-create').emit('submit');f.get('member-create').emit('submit');
    const writes=f.calls.filter(c=>c.options.method==='POST');assert.equal(writes.length,1);assert.equal(writes[0].path,mode==='remote'?'/remote/api/admin/members':'/api/desktop/account/create-member');
    assert.deepEqual(JSON.parse(writes[0].options.body),{username:'new.member',password:'  Synthetic password  '});assert.equal(writes[0].options.headers[mode==='remote'?'X-CE-CSRF':'X-Session-CSRF'],mode==='remote'?'synthetic-csrf':'local');
    assert.equal(f.button('member-create').disabled,true);finish(response(createdMember('active'),201));await settle();assert.equal(f.get('member-password').value,'');assert.match(f.get('member-create-status').textContent,/已创建.*已开通/);assert.equal(memberReads,2);assert.equal(f.notices.length,0);f.dispose();
  }
});

test('partial creation retries activation by subject alone and directory recovery excludes disabled and admin users',async()=>{
  let writes=0;const inactive={...directoryMember(0),admin:false,membership:'inactive',account:{sub:'inactive-sub',name:'Inactive',enabled:true}};
  const f=fixture((path)=>path.endsWith('/session')?response(session({admin:true})):response(++writes===1?createdMember('activation_unconfirmed'):{account:createdMember('active').account,membership:'active'},202),{members:()=>response(creationPage([inactive,{...inactive,admin:true},{...inactive,membership:'disabled'},{...inactive,account:{...inactive.account,enabled:false}}]))});await settle();
  f.get('member-username').value='new.member';f.get('member-password').value='Synthetic-password';f.get('member-create').emit('submit');await settle();assert.match(f.get('member-create-status').textContent,/账号已创建.*开通未确认/);assert.equal(f.button('member-retry').hidden,false);
  f.click('member-retry');await settle();let calls=f.calls.filter(c=>c.options.method==='POST');assert.equal(calls[1].path,'/remote/api/admin/members/activate');assert.deepEqual(JSON.parse(calls[1].options.body),{sub:'created-sub'});assert.equal(f.button('member-retry').hidden,true);
  const rows=f.get('members-list').children;assert.equal(rows[0].children[2].children.length,2);for(const row of rows.slice(1))assert.equal(row.children[2].children.length,1);
  f.window.fetch=async(path,options)=>{f.calls.push({path,options});return response({account:{...inactive.account},membership:'active'});};rows[0].children[2].children[1].emit('click');await settle();calls=f.calls.filter(c=>c.options.method==='POST');assert.deepEqual(JSON.parse(calls.at(-1).options.body),{sub:'inactive-sub'});f.dispose();
});

test('creation rejects short passwords and unknown results require checking members instead of automatic retry',async()=>{
  for(const code of ['username_exists','account_input_rejected','account_creation_unknown','account_creation_unavailable','account_not_found','account_lookup_unavailable']){
    const f=fixture(path=>path.endsWith('/session')?response(session({admin:true})):response({error:code},503),{members:()=>response(creationPage())});await settle();
    f.get('member-username').value='new.member';f.get('member-password').value='short';f.get('member-create').emit('submit');await settle();assert.equal(f.calls.some(c=>c.options.method==='POST'),false);
    f.get('member-password').value='Synthetic-password';f.get('member-create').emit('submit');await settle();assert.equal(f.calls.filter(c=>c.options.method==='POST').length,1);assert.equal(f.get('member-password').value,'');assert.equal(f.get('member-create-status').dataset.tone,'error');if(code==='account_creation_unknown')assert.match(f.get('member-create-status').textContent,/先刷新成员.*勿重复/);f.dispose();
  }
});

test('creation secrets and late replies retire on identity, CSRF, role, visibility, forbidden response or disposal',async()=>{
  for(const change of ['identity','csrf','role','hidden','403','dispose']){
    let current=session({admin:true}),finish;const f=fixture(path=>path.endsWith('/session')?response(current):new Promise(resolve=>finish=resolve),{members:()=>response(creationPage())});await settle();
    f.get('member-username').value='new.member';f.get('member-password').value='Synthetic-password';f.get('member-create').emit('submit');
    if(change==='dispose')f.dispose();else if(change==='hidden')f.visibility(true);else if(change!=='403'){current=session(change==='identity'?{admin:true,account:{sub:'other'}}:change==='csrf'?{admin:true,csrf:'other'}:{admin:false});f.click('refresh');await settle();}
    finish(change==='403'?response({error:'admin_required'},403):response(createdMember('activation_unconfirmed'),202));await settle();assert.equal(f.get('member-password').value,'');assert.equal(f.button('member-retry').hidden,true);assert.doesNotMatch(f.get('member-create-status').textContent,/账号已创建/);f.dispose();
  }
});

test('the real creation form has accessible password controls and a valid browser username pattern',async t=>{
  const {Window}=await import('./node_modules/happy-dom/lib/index.js');
  for(const width of [390,1280]){
  const w=new Window({url:'https://example.test/remote'});w.happyDOM.setViewport({width,height:844});t.after(()=>{w.happyDOM.abort();w.close();});w.document.write('<main></main>');
  const style=w.document.createElement('style');style.textContent=fs.readFileSync('web/workspace/remote-account.css','utf8');w.document.head.append(style);
  w.fetch=async path=>response(path.startsWith('/remote/api/admin/members?')?creationPage():session({admin:true}));w.eval(source);
  const root=w.document.querySelector('main'),dispose=w.StudioAccountDevice.mount(root,{mode:'remote'});t.after(dispose);
  for(let i=0;i<8;i++)await new Promise(resolve=>setImmediate(resolve));
  const password=root.querySelector('[data-node="member-password"]'),username=root.querySelector('[data-node="member-username"]');
  assert.equal(password.type,'password');assert.equal(password.autocomplete,'new-password');assert.equal(password.minLength,12);assert.match(password.closest('label').textContent,/密码/);
  assert.equal(new RegExp(username.getAttribute('pattern'),'v').test('new.member-1'),true);assert.equal(root.querySelector('[data-node="member-create-status"]').getAttribute('aria-live'),'polite');
  const columns=w.getComputedStyle(root.querySelector('.ce-account-member-fields')).gridTemplateColumns;assert.equal(columns,width===390?'minmax(0,1fr)':'repeat(2,minmax(0,1fr))');assert.equal(w.getComputedStyle(password).minHeight,width===390?'44px':'36px');
  }
});

test('local partial activation sends only the subject and stale directory controls cannot write after role replacement',async()=>{
  let current={configured:true,state:'signed_in',account:{sub:'owner'},membership:'active',admin:true},writes=0;
  const inactive={...directoryMember(0),admin:false,membership:'inactive',account:{sub:'inactive-sub',name:'Inactive',enabled:true}};
  const f=fixture(path=>response(path==='/api/bootstrap'?{csrf_token:'local'}:path.endsWith('/status')?{configured:true,state:'unbound'}:++writes===1?createdMember('activation_unconfirmed'):{account:createdMember('active').account,membership:'active'}),{mode:'local',accountSession:()=>current,members:()=>response(creationPage([inactive]))});await settle();
  f.get('member-username').value='new.member';f.get('member-password').value='Synthetic-password';f.get('member-create').emit('submit');await settle();f.click('member-retry');await settle();
  const calls=f.calls.filter(c=>c.options.method==='POST');assert.equal(calls[1].path,'/api/desktop/account/activate-member');assert.deepEqual(JSON.parse(calls[1].options.body),{sub:'created-sub'});assert.equal(calls[1].options.headers['X-Session-Client'],'panel');
  const stale=f.get('members-list').children[0].children[2].children[1];current={...current,admin:false};f.click('refresh');await settle();current={...current,admin:true,account:{sub:'other-owner'}};f.click('refresh');await settle();stale.emit('click');await settle();assert.equal(f.calls.filter(c=>c.options.method==='POST').length,2);f.dispose();
});

test('a dropped create response never retries and a directory capability loss clears the password',async()=>{
  let available=true;const f=fixture(path=>{if(path.endsWith('/session'))return response(session({admin:true}));throw new TypeError('synthetic network failure');},{members:()=>response({...directoryPage([]),account_creation_available:available})});await settle();
  f.get('member-username').value='new.member';f.get('member-password').value='Synthetic-password';f.get('member-create').emit('submit');await settle();assert.match(f.get('member-create-status').textContent,/先刷新成员.*勿重复/);assert.equal(f.calls.filter(c=>c.options.method==='POST').length,1);
  f.get('member-password').value='Replacement-password';available=false;f.click('refresh');await settle();assert.equal(f.get('member-create').hidden,true);assert.equal(f.get('member-password').value,'');f.dispose();
});

test('an unsent password is cleared when the administrator view loses its identity or visibility',async()=>{
  for(const change of ['identity','csrf','role','hidden','focus','401','dispose']){
    let current=session({admin:true}),expired=false;const f=fixture(()=>response(current,expired?401:200),{members:()=>response(creationPage())});await settle();f.get('member-password').value='Unsent-synthetic-password';
    if(change==='dispose')f.dispose();else if(change==='hidden')f.visibility(true);else if(change==='focus')f.focusWindow();else{if(change==='401')expired=true;else current=session(change==='identity'?{admin:true,account:{sub:'other'}}:change==='csrf'?{admin:true,csrf:'other'}:{admin:false});f.click('refresh');}
    await settle();assert.equal(f.get('member-password').value,'');assert.equal(f.calls.some(c=>c.options.method==='POST'),false);f.dispose();
  }
});

test('a new creation attempt retires the previous account activation target',async()=>{
  let writes=0;
  const f=fixture(path=>path.endsWith('/session')?response(session({admin:true})):++writes===1?response(createdMember('activation_unconfirmed'),202):response({error:'username_exists'},409),{members:()=>response(creationPage())});
  await settle();f.get('member-username').value='first.member';f.get('member-password').value='Synthetic-password';f.get('member-create').emit('submit');await settle();
  assert.equal(f.button('member-retry').hidden,false);const partialLabel=f.button('member-retry').textContent;
  f.get('member-username').value='second.member';f.get('member-password').value='Another-synthetic-password';f.get('member-create').emit('submit');await settle();
  assert.equal(f.button('member-retry').hidden,true);f.click('member-retry');await settle();assert.equal(f.calls.filter(call=>call.options.method==='POST').length,2);assert.match(partialLabel,/new\.member/);f.dispose();
});
