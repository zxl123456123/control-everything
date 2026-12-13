/* Account controls keep hub and local connector trust boundaries separate. */
(function (scope) {
  'use strict';
  const symbols = {
    account: '<circle cx="12" cy="8" r="3"/><path d="M5 21v-2a7 7 0 0 1 14 0v2"/>',
    computer: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/>',
    members: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.87"/><circle cx="9" cy="7" r="4"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    'hourglass': '<path d="M5 22h14M5 2h14M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2"/>',
    'link': '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    'loader': '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
    'wifi': '<path d="M12 20h.01M2 8.82a15 15 0 0 1 20 0M5 12.859a10 10 0 0 1 14 0M8.5 16.429a5 5 0 0 1 7 0"/>',
    'wifi-off': '<path d="M12 20h.01M8.5 16.429a5 5 0 0 1 7 0M5 12.859a10 10 0 0 1 5.17-2.69M19 12.859a10 10 0 0 0-2.007-1.523M2 8.82a15 15 0 0 1 4.177-2.643M22 8.82a15 15 0 0 0-11.288-3.764M2 2l20 20"/>',
    'shield-off': '<path d="m2 2 20 20M5 5a1 1 0 0 0-1 1v7c0 5 3.5 7.5 7.67 8.94a1 1 0 0 0 .67.01c2.35-.82 4.48-1.97 5.9-3.71M9.309 3.652A12.252 12.252 0 0 0 11.24 2.28a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1v7a9.784 9.784 0 0 1-.08 1.264"/>',
    'ban': '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
    'help': '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3M12 17h.01"/>',
    'user-check': '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="m16 11 2 2 4-4"/>',
    'log-in': '<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3"/>',
    shield: '<path d="M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6Z"/><path d="m9 12 2 2 4-4"/>'
  };
  const icon = name => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${symbols[name]}</svg>`;
  // Presentation table mirrors the mobile ce-ui device-status model (tone + icon + pulse); labels stay Chinese.
  const statePresentation = {
    pending: {label: '等待绑定', tone: 'warning', icon: 'hourglass', pulse: 'none'},
    provisioned: {label: '正在准备连接', tone: 'neutral', icon: 'link', pulse: 'slow'},
    enrolling: {label: '绑定中', tone: 'warning', icon: 'link', pulse: 'fast'},
    connecting: {label: '连接中', tone: 'warning', icon: 'loader', pulse: 'fast'},
    online: {label: '在线', tone: 'success', icon: 'wifi', pulse: 'slow'},
    offline: {label: '离线', tone: 'neutral', icon: 'wifi-off', pulse: 'none'},
    revoking: {label: '正在撤销连接', tone: 'danger', icon: 'shield-off', pulse: 'fast'},
    revoked: {label: '连接已撤销', tone: 'danger', icon: 'ban', pulse: 'none'},
    unbound: {label: '尚未绑定', tone: 'neutral', icon: 'link', pulse: 'none'},
    authorizing: {label: '授权中', tone: 'warning', icon: 'loader', pulse: 'fast'},
    awaiting_local_confirmation: {label: '等待确认', tone: 'warning', icon: 'hourglass', pulse: 'fast'}
  };
  const unknownPresentation = {label: '状态未知', tone: 'neutral', icon: 'help', pulse: 'none'};
  const presentState = state => Object.hasOwn(statePresentation, state) ? statePresentation[state] : unknownPresentation;
  // List rows enter one after another (same step and cap as the mobile ce-ui motion constants).
  const staggerDelay = (index, step = 55, maxItems = 8) => Math.min(Math.max(Math.trunc(index) || 0, 0), maxItems - 1) * step;
  const memberPresentation = {
    active: {label: '已激活', tone: 'success', icon: 'user-check'},
    inactive: {label: '待激活', tone: 'warning', icon: 'hourglass'},
    disabled: {label: '接入已停用', tone: 'danger', icon: 'ban'},
    authorizing: {label: '等待登录授权', tone: 'neutral', icon: 'loader', pulse: 'fast'},
    signedOut: {label: '未登录', tone: 'neutral', icon: 'log-in'},
    unconfigured: {label: '账号服务未配置', tone: 'neutral', icon: 'help'}
  };
  const presentMembership = status => status === 'disabled' ? memberPresentation.disabled
    : status === 'active' ? memberPresentation.active : memberPresentation.inactive;
  const reloginKey = 'ce.remote.relogin-pending';
  function mount(container, {mode, returnHash, onPortal} = {}) {
    if (!['remote', 'local'].includes(mode)) throw new Error('account_mode_required');
    const remote = mode === 'remote';
    const desktop = !remote && !!container.closest?.('.ce-desktop-page');
    const context = remote && scope.CERemoteContext?.context ? scope.CERemoteContext : null;
    let disposed = false, generation = 0, csrf = '', account = null, device = null, signedOut = false, recheckPending = false;
    let sessionExpired = false, loginReadyPending = false;
    let admin = false, busy = false, reading = false, timer, configured = false, revokeTarget = null, composing = false;
    let localIdentity = '', localAccountConfigured = false, localAccountAuthorizing = false, localMayConfigure = false, configurationSaved = false, editingServices = false;
    let membersOffset = 0, membersTotal = 0, membersEpoch = 0, membersReading = false, adminViewEpoch = 0;
    let accountCreationAvailable = false, activationSubject = null;
    const membersLimit = 25;
    const pending = new Set();
    let controller = new AbortController();
    const listeners = [];
    container.innerHTML = `<section class="ce-account">
      <header class="ce-account-heading"><h1 tabindex="-1">账号与设备</h1><button class="ce-account-refresh" type="button" data-action="refresh" aria-label="刷新" title="刷新"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 7v5h-5M20 12a8 8 0 1 1-2.3-5.7"/></svg></button></header>
      <p class="ce-account-refreshing" data-node="refreshing" role="status" aria-live="polite" hidden>正在刷新连接状态…</p>
      <p class="ce-account-notice" data-node="status" role="status" aria-live="polite">正在读取连接状态…</p>
      <fieldset class="ce-account-refresh-controls" data-node="refresh-controls">
      <div class="ce-account-grid">
        <section class="ce-account-card ce-account-setting"><div class="ce-account-card-title"><span class="ce-account-media">${icon('account')}</span><h2 data-node="account-title">账号</h2><span class="ce-account-badge" data-node="membership">读取中</span></div><div class="ce-account-body">
          <p class="ce-account-identity" data-node="account"></p>
          <button class="ce-account-inline" type="button" data-action="edit-services" aria-expanded="false" aria-controls="ce-service-config" hidden>更改服务地址</button>
          <form id="ce-service-config" data-node="service-config" hidden><p class="ce-account-help">填写管理员提供的两个服务地址。</p><label>账号服务地址<input data-node="service-issuer" name="issuer" type="url" required autocomplete="off" placeholder="https://example.test/realms/example"></label><label>设备服务地址<input data-node="service-hub" name="hub_origin" type="url" required autocomplete="off" placeholder="https://example.test"></label><button class="ce-account-primary" type="submit" data-action="configure">保存地址</button><p data-node="service-config-status" role="status" aria-live="polite"></p></form>
          <p data-node="login" hidden><a data-node="login-link" class="ce-account-primary" href="/oauth2/start?rd=%2Fremote" rel="noopener noreferrer">登录账号</a></p>
          <div data-node="local-account" hidden><button class="ce-account-primary" type="button" data-action="account-authorize">登录账号</button><div data-node="account-grant" hidden><p>登录授权码</p><output class="ce-account-code" data-node="account-code"></output><p><a data-node="account-verification" target="_blank" rel="noopener noreferrer">打开登录授权页面 ↗</a></p></div><p data-node="account-error" role="status"></p></div>
          <form data-node="activation" hidden><p>账号尚未开通，请联系管理员。自行部署的旧邀请制仍可填写邀请码。</p><label>小组邀请码<input name="invite" required autocomplete="off" placeholder="输入收到的邀请码"></label><button class="ce-account-primary" type="submit">激活小组接入</button></form>
          <button type="button" data-action="logout" hidden>退出账号</button>
        </div></section>
        <section class="ce-account-card ce-account-setting"><div class="ce-account-card-title"><span class="ce-account-media">${icon('computer')}</span><h2 data-node="device-name">电脑接入</h2><span class="ce-account-badge" data-node="device-state">读取中</span></div><div class="ce-account-body" data-node="device-body"><p data-node="device-help"></p><p data-node="device-error" role="status"></p><div data-node="local-actions" hidden><p data-node="local-help"></p><button class="ce-account-primary" type="button" data-action="authorize">连接这台电脑</button><a class="ce-account-primary" data-node="binding" target="_blank" rel="noopener noreferrer" hidden>查看绑定</a><div data-node="grant" hidden><p>电脑授权码</p><output class="ce-account-code" data-node="code"></output><p><a data-node="verification" target="_blank" rel="noopener noreferrer">打开电脑授权页面 ↗</a></p></div><button class="ce-account-primary" type="button" data-action="confirm" hidden>确认绑定这台电脑</button></div><p><a class="${desktop ? 'ce-account-secondary' : 'ce-account-primary'}" data-node="open" href="/studio" hidden>进入工作台 →</a></p><div class="ce-account-danger-zone" data-node="revoke-area" hidden><button class="ce-account-danger" type="button" data-action="revoke">撤销电脑连接</button></div></div></section>
      </div>
      <details class="ce-account-card ce-account-members" data-node="invitations" hidden><summary>成员管理</summary>
        <div class="ce-account-card-title"><span class="ce-account-media">${icon('members')}</span><h2 data-node="members-title">成员</h2><button type="button" data-action="invitation">邀请成员</button></div>
        <form class="ce-account-member-create" data-node="member-create" hidden>
          <h3>创建普通账号</h3><p>${desktop ? '账号和密码请私下交付本人。' : '创建后将账号和密码私下交给本人；不会授予管理员权限，也不会发送邮件。'}</p>
          <fieldset data-node="member-create-fields"><div class="ce-account-member-fields"><label>用户名<input data-node="member-username" name="username" type="text" required minlength="3" maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]{2,63}" autocomplete="off" autocapitalize="none" spellcheck="false"></label><label>初始密码（至少 12 个字符）<input data-node="member-password" name="password" type="password" required minlength="12" maxlength="1024" autocomplete="new-password"></label></div><button class="ce-account-secondary" type="submit" data-action="member-create">创建并开通账号</button></fieldset>
          <p data-node="member-create-status" role="status" aria-live="polite"></p><button type="button" data-action="member-retry" hidden>重试开通账号</button>
        </form>
        <p data-node="invitation-result" hidden><output class="ce-account-code" data-node="invitation-code"></output><br>24 小时内有效，仅可使用一次。</p><p data-node="members-status" role="status" aria-live="polite"></p>
        <div class="ce-account-members-wrap" data-node="members-table" hidden><table class="ce-account-members-table"><thead><tr><th scope="col">成员</th><th scope="col">角色</th><th scope="col">成员状态</th><th scope="col">电脑</th><th scope="col">注册时间</th></tr></thead><tbody data-node="members-list"></tbody></table></div>
        <nav class="ce-account-pagination" data-node="members-pages" aria-label="成员分页" hidden><button type="button" data-action="members-previous" aria-label="上一页" title="上一页"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg></button><span data-node="members-page"></span><button type="button" data-action="members-next" aria-label="下一页" title="下一页"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button></nav>
      </details>
      </fieldset>
      <dialog class="ce-account-dialog" data-node="revoke-dialog" aria-label="撤销电脑连接"><h2>撤销电脑连接？</h2><p>这台电脑的远程连接将断开，不会删除本机项目。需要重新授权后才能恢复远程访问。</p><p data-node="revoke-error" class="ce-account-dialog-error" role="alert" tabindex="-1" hidden></p><div class="ce-account-dialog-actions"><button type="button" data-action="cancel-revoke" autofocus>取消</button><fieldset class="ce-account-refresh-controls" data-node="revoke-refresh-controls"><button class="ce-account-danger" type="button" data-action="confirm-revoke">确认撤销连接</button></fieldset></div></dialog>
    </section>`;
    const $ = name => container.querySelector(`[data-node="${name}"]`);
    const action = name => container.querySelector(`[data-action="${name}"]`);
    const dialog = $('revoke-dialog');
    function setBadge(node, view, text = view.label) {
      const pulse = view.pulse || 'none';
      if (node.dataset.icon === view.icon && node.dataset.tone === view.tone &&
          node.dataset.pulse === pulse && node.textContent === text) return;
      const symbol = scope.document.createElement('span');
      symbol.className = 'ce-account-state-icon';
      symbol.innerHTML = icon(view.icon);
      const label = scope.document.createElement('span');
      label.textContent = text;
      node.replaceChildren(symbol, label);
      node.dataset.tone = view.tone;
      node.dataset.icon = view.icon;
      node.dataset.pulse = pulse;
    }
    function on(node, event, handler) { node.addEventListener(event, handler); listeners.push(() => node.removeEventListener(event, handler)); }
    function clearInvitation() { $('invitation-code').textContent = ''; $('invitation-result').hidden = true; }
    function clearCreation() {
      accountCreationAvailable = false; activationSubject = null;
      $('member-password').value = $('member-username').value = ''; $('member-create-status').textContent = '';
      $('member-create').hidden = action('member-retry').hidden = true;
    }
    function clearMembers() {
      membersEpoch++; membersOffset = membersTotal = 0; membersReading = false;
      clearCreation();
      $('members-list').replaceChildren(); $('members-table').hidden = $('members-pages').hidden = true;
      $('members-title').textContent = '成员'; $('members-status').textContent = '';
    }
    function recheckAdminView() {
      if (disposed) return;
      adminViewEpoch++; clearMembers(); clearInvitation(); $('invitations').hidden = true;
      if (remote) { scope.clearTimeout(timer); if (!scope.document.hidden) poll(); }
      if (!scope.document.hidden) { if (reading) recheckPending = true; else void refresh(); }
    }
    function clearAccount() {
      csrf = ''; account = device = null; admin = false; busy = false; pending.clear();
      clearMembers(); onPortal?.('');
      $('member-create-fields').disabled = action('member-create').disabled = action('member-retry').disabled = false;
      $('activation').reset?.();
      clearInvitation(); $('account').textContent = ''; setBadge($('membership'), memberPresentation.signedOut);
      $('device-name').textContent = '电脑接入'; setBadge($('device-state'), presentState('offline'), '未连接');
      $('device-help').textContent = '';
      $('device-error').textContent = '';
      for (const name of ['activation','invitations','revoke-area','open','binding']) $(name).hidden = true;
      $('binding').removeAttribute?.('href');
      for (const name of ['invitation','logout','revoke']) action(name).disabled = false;
      action('logout').hidden = true;
      if (dialog.open) dialog.close();
    }
    function notify() { try { scope.localStorage.setItem('ce.remote.session-change', Date.now() + ':' + Math.random()); } catch { /* Server enforcement remains authoritative. */ } }
    function notifyLocalChange() {
      scope.dispatchEvent?.(new scope.Event('ce-account-changed'));
      notify();
    }
    function retire() { ++generation; controller.abort(); controller = new AbortController(); clearAccount(); }
    function endSession(destination) {
      retire(); notify(); context?.invalidate();
      // Invalidation may synchronously dispose this component; navigation must still happen.
      scope.location.assign(destination);
    }
    const deviceErrors = {expired_token:'电脑授权已过期，请重新连接这台电脑。',access_denied:'电脑授权已取消，可重新连接。',remote_membership_required:'账号尚未开通，请联系管理员后再连接这台电脑。',remote_disconnect_required:'这台电脑仍有原账号的连接，请先撤销旧连接；本地项目继续保留。',remote_network_unavailable:'暂时无法连接服务，请检查网络后重试。',device_already_bound:'账号已绑定电脑。',remote_authorization_required:'电脑授权已失效，请重新连接并核对账号。',remote_identity_changed:'账号登录状态已变化，请重新连接电脑并核对账号。',account_login_required:'请先登录账号，再连接这台电脑。'};
    function error(error) {
      if (!disposed && error.name !== 'AbortError') {
        $('status').textContent = error.message; $('status').dataset.tone = 'error';
        if (dialog.open) { $('revoke-error').textContent = error.message; $('revoke-error').hidden = false; $('revoke-error').focus(); }
      }
    }
    async function request(path, body) {
      const mine = generation;
      const response = await scope.fetch(path, {method: body ? 'POST' : 'GET', credentials: 'same-origin', signal: controller.signal,
        headers: remote ? (body ? {'Content-Type':'application/json','X-CE-CSRF':csrf} : path.startsWith('/remote/api/admin/members?') ? {'X-CE-CSRF':csrf} : {}) : {'X-Session-Client':'panel', ...(body ? {'Content-Type':'application/json','X-Session-CSRF':csrf} : {})},
        ...(body ? {body: JSON.stringify(body)} : {})});
      if (disposed || mine !== generation) return null;
      if (remote && response.status === 401) {
        signedOut = true; recheckPending = false; scope.clearTimeout(timer);
        if (context) endSession('/remote');
        else {
          if (csrf) { sessionExpired = true; notify(); }
          retire();
          const link = $('login-link');
          link.textContent = sessionExpired ? '重新登录' : '登录账号';
          link.target = sessionExpired ? '_blank' : '_self';
          $('login').hidden = false;
          $('status').textContent = sessionExpired ? '登录已过期。重新登录后回到此页即可继续。' : '请登录账号后继续。';
          $('status').dataset.tone = sessionExpired ? 'warning' : '';
        }
        return null;
      }
      if (!remote && path.startsWith('/api/desktop/account/') && response.status === 401) {
        adminViewEpoch++; clearMembers(); clearInvitation(); admin = false; account = null;
        if (localIdentity) notifyLocalChange();
        $('invitations').hidden = true; localIdentity = '';
      }
      let value;
      try { value = await response.json(); } catch { throw new Error('账号服务暂不可用，请稍后重试。'); }
      if (disposed || mine !== generation) return null;
      if (!response.ok) {
        const memberWrite = ['/remote/api/admin/members','/remote/api/admin/members/activate','/api/desktop/account/create-member','/api/desktop/account/activate-member'].includes(path);
        const memberCode = value.reason || value.error;
        const creationError = memberWrite && ({username_exists:'用户名已存在，请刷新成员核对；不会修改原账号或密码。',account_input_rejected:'用户名或密码不符合要求，请检查后重新填写。',account_creation_unknown:'账号创建结果未确认，请先刷新成员核对，勿重复创建；如已存在，可开通该账号。',account_creation_unavailable:'账号创建服务不可用，请联系服务管理员。',account_not_found:'未找到该账号，请刷新成员核对。',account_lookup_unavailable:'无法核对该账号，请刷新后重试开通。'})[memberCode];
        const memberError = (path.startsWith('/remote/api/admin/members?') || path.startsWith('/api/desktop/account/members?')) && ({member_directory_not_configured:'成员目录未配置。',member_directory_unavailable:'成员列表暂时不可用，请刷新重试。'})[value.error];
        const deviceError = path.startsWith('/api/desktop/remote/') && deviceErrors[value.reason || value.error];
        const failure = new Error(creationError || memberError || deviceError || (memberWrite || remote ? '请求未成功，请刷新状态后重试。' : (value.reason || '本机连接不可用，请重试。')));
        failure.status = response.status; failure.code = value.reason || value.error; throw failure;
      }
      return value;
    }
    async function loadMembers(offset = membersOffset) {
      if (disposed || !admin || !csrf || scope.document.hidden) return;
      const epoch = ++membersEpoch, mine = generation, requestCsrf = csrf;
      membersReading = true; $('members-status').textContent = '正在读取成员…'; $('members-status').dataset.tone = '';
      action('members-previous').disabled = action('members-next').disabled = true;
      try {
        const value = await request(`${remote ? '/remote/api/admin/members' : '/api/desktop/account/members'}?limit=${membersLimit}&offset=${offset}`);
        if (!value || disposed || mine !== generation || epoch !== membersEpoch || !admin || requestCsrf !== csrf || scope.document.hidden) return;
        if (!Array.isArray(value.items) || !Number.isSafeInteger(value.total) || value.total < 0 || value.offset !== offset || value.limit !== membersLimit || value.items.length !== Math.min(membersLimit, Math.max(0, value.total - offset)))
          throw new Error('成员列表未完整读取，请刷新重试。');
        if (offset && offset >= value.total) { void loadMembers(0); return; }
        const rows = value.items.map((member, rowIndex) => {
          const row = scope.document.createElement('tr'); row.setAttribute('role', 'row');
          row.style?.setProperty('--ce-account-delay', staggerDelay(rowIndex) + 'ms');
          const membership = member.account?.enabled === false ? {...memberPresentation.disabled, label:'账号停用'}
            : member.membership === 'disabled' ? {...memberPresentation.disabled, label:'接入停用'}
              : ['active','inactive'].includes(member.membership) ? presentMembership(member.membership) : unknownPresentation;
          const connection = presentState(member.device ? member.device.state : 'unbound');
          const registered = typeof member.account?.registered_at === 'number' && Number.isFinite(member.account.registered_at)
            ? new Date(member.account.registered_at * 1000).toLocaleString('zh-CN', {hour12:false}) : '—';
          const values = [member.account?.name || '未命名成员', member.admin === true ? '管理员' : '成员',
            membership.label, member.device ? connection.label : '未绑定', registered];
          for (const [index, text] of values.entries()) {
            const cell = scope.document.createElement('td'); cell.setAttribute('role', 'cell');
            const content = scope.document.createElement('span'); content.textContent = text;
            if (index === 1) {
              content.className = 'ce-account-role'; content.textContent = '';
              const symbol = scope.document.createElement('span'); symbol.className = 'ce-account-role-icon'; symbol.innerHTML = icon(member.admin === true ? 'shield' : 'account');
              const label = scope.document.createElement('span'); label.textContent = text; content.append(symbol, label);
            } else if (index === 2) {
              content.className = 'ce-account-badge';
              setBadge(content, membership);
            } else if (index === 3 && member.device) {
              content.className = 'ce-account-computer'; content.textContent = '';
              const name = scope.document.createElement('span'); name.textContent = (member.device.name || '电脑') + ' · ';
              const state = scope.document.createElement('span'); state.className = 'ce-account-badge'; setBadge(state, connection);
              content.append(name, state);
            } else if (index === 3) {
              content.className = 'ce-account-badge'; setBadge(content, connection, text);
            }
            cell.append(content);
            if (index === 2 && value.account_creation_available === true && member.account?.enabled === true && member.membership === 'inactive' && member.admin !== true) {
              const activate = scope.document.createElement('button'), view = adminViewEpoch;
              activate.type = 'button'; activate.className = 'ce-account-member-activate'; activate.textContent = '开通账号'; activate.setAttribute('aria-label', '开通账号：' + (member.account.name || '未命名成员'));
              activate.addEventListener('click', () => { void writeMember(member.account.sub, view); }); cell.append(activate);
            }
            cell.dataset.label = ['成员','角色','成员状态','电脑','注册时间'][index]; row.append(cell);
          }
          return row;
        });
        membersOffset = value.offset; membersTotal = value.total;
        accountCreationAvailable = value.account_creation_available === true;
        $('member-create').hidden = !accountCreationAvailable;
        if (!accountCreationAvailable) clearCreation();
        $('members-list').replaceChildren(...rows); $('members-title').textContent = `成员 · ${membersTotal}`;
        $('members-status').textContent = rows.length ? (value.source === 'hub_members' ? '成员目录未配置，仅显示已激活或已停用的成员。' : '') : '暂无注册成员。';
        $('members-table').hidden = !rows.length; $('members-pages').hidden = membersTotal <= membersLimit;
        $('members-page').textContent = `${Math.floor(membersOffset / membersLimit) + 1} / ${Math.max(1, Math.ceil(membersTotal / membersLimit))}`;
      } catch (failure) {
        if (disposed || mine !== generation || epoch !== membersEpoch || !admin || requestCsrf !== csrf) return;
        if (failure.status === 403) { adminViewEpoch++; clearMembers(); clearInvitation(); $('invitations').hidden = true; error(failure); }
        else { clearCreation(); $('members-status').textContent = failure.message; $('members-status').dataset.tone = 'error'; }
      } finally {
        if (!disposed && epoch === membersEpoch) {
          membersReading = false;
          action('members-previous').disabled = membersOffset === 0;
          action('members-next').disabled = membersOffset + membersLimit >= membersTotal;
        }
      }
    }
    async function writeMember(sub = null, view = adminViewEpoch) {
      if (disposed || !admin || !accountCreationAvailable || !csrf || reading || membersReading || scope.document.hidden || view !== adminViewEpoch || busy || pending.has('member-write')) return;
      if (!sub) { activationSubject = null; action('member-retry').hidden = true; }
      const username = $('member-username').value.trim(), password = $('member-password').value;
      if (!sub && (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(username) || typeof password !== 'string' || password.length < 12 || password.length > 1024)) {
        $('member-create-status').textContent = '请填写 3–64 位英文字母、数字或 ._- 用户名，以及至少 12 个字符的密码。'; $('member-create-status').dataset.tone = 'error'; return;
      }
      const mine = generation, requestCsrf = csrf;
      pending.add('member-write'); busy = true;
      $('member-create-fields').disabled = action('member-create').disabled = action('member-retry').disabled = true;
      $('member-password').value = ''; $('member-create-status').textContent = sub ? '正在开通账号…' : '正在创建账号…';
      try {
        const path = remote ? '/remote/api/admin/members' + (sub ? '/activate' : '') : '/api/desktop/account/' + (sub ? 'activate-member' : 'create-member');
        const value = await request(path, sub ? {sub} : {username, password});
        if (!value || disposed || mine !== generation || requestCsrf !== csrf || view !== adminViewEpoch || !admin || scope.document.hidden) return;
        if (typeof value.account?.sub !== 'string' || !value.account.sub || value.account.enabled !== true || (sub ? value.account.sub !== sub : value.created !== true) || !['active','activation_unconfirmed'].includes(value.membership)) throw new Error('账号操作结果未确认，请先刷新成员核对，勿重复创建。');
        activationSubject = value.membership === 'activation_unconfirmed' ? value.account.sub : null;
        action('member-retry').hidden = !activationSubject;
        if (activationSubject) action('member-retry').textContent = '重试开通账号：' + (value.account.name || value.account.sub);
        $('member-create-status').textContent = activationSubject ? '账号已创建，但开通未确认。请重试开通账号，无需再次提交密码。' : sub ? '账号已开通。' : '账号已创建并已开通，请私下交付给本人。';
        $('member-create-status').dataset.tone = activationSubject ? 'warning' : 'success';
        void loadMembers(0);
      } catch (failure) {
        if (disposed || mine !== generation || requestCsrf !== csrf || view !== adminViewEpoch || !admin || scope.document.hidden) return;
        if ([401,403].includes(failure.status)) { adminViewEpoch++; clearMembers(); clearInvitation(); $('invitations').hidden = true; error(failure); }
        else { $('member-create-status').textContent = failure.status ? failure.message : sub ? '开通结果未确认，请刷新成员核对后重试开通。' : '账号创建结果未确认，请先刷新成员核对，勿重复创建。'; $('member-create-status').dataset.tone = 'error'; }
      } finally {
        if (!disposed && mine === generation) {
          pending.delete('member-write'); busy = pending.size > 0;
          $('member-create-fields').disabled = action('member-create').disabled = action('member-retry').disabled = false;
        }
      }
    }
    function renderRemote(value, readMembers) {
      if (!context && !csrf && !sessionExpired) {
        // Removing a pending login signals the original tab even if the Hub cookie did not rotate.
        try { scope.localStorage.removeItem(reloginKey); } catch { /* Focus also rechecks the session. */ }
      }
      if (value.session_changed === true || (account && account.sub !== value.account.sub)) {
        if (context) { endSession('/remote'); return; }
        retire(); notify();
      } else if (csrf && csrf !== value.csrf) { retire(); }
      const active = value.membership === 'active';
      const disabled = value.membership === 'disabled';
      const nextAdmin = value.admin === true && active;
      const roleChanged = admin !== nextAdmin;
      if (roleChanged) { adminViewEpoch++; clearMembers(); clearInvitation(); }
      csrf = value.csrf; account = value.account; device = value.device; admin = nextAdmin;
      if (signedOut) { signedOut = false; poll(); }
      if (onPortal && scope.location.origin) onPortal(scope.location.origin + '/remote');
      if (readMembers) clearInvitation(); $('login').hidden = true; action('logout').hidden = false;
      $('account').textContent = account.name || account.sub;
      setBadge($('membership'), presentMembership(value.membership));
      $('status').textContent = sessionExpired ? '已重新登录。' : '';
      $('status').dataset.tone = sessionExpired ? 'success' : '';
      sessionExpired = false;
      $('activation').hidden = active || disabled; $('invitations').hidden = !admin || scope.document.hidden;
      if (!admin) clearMembers();
      $('device-name').textContent = device?.name || '电脑接入';
      setBadge($('device-state'), presentState(device ? device.state : 'unbound'));
      $('device-help').textContent = disabled ? '请联系管理员恢复接入。' : !device ? (active ? '请在电脑端登录账号并确认绑定。' : '请联系管理员开通账号，然后在电脑端登录并确认绑定。') : device.state === 'offline' ? '请确认电脑已联网、未休眠，并保持软件运行。连接恢复后，此页会自动更新。' : '';
      $('open').hidden = !active || device?.state !== 'online'; $('revoke-area').hidden = !device || device.state === 'revoked';
      if (admin && (readMembers || roleChanged)) void loadMembers();
    }
    function renderLocal(value) {
      configured = value.configured !== false; device = value;
      let bindingPortal = '';
      if (desktop && configured && value.code === 'device_already_bound') {
        try {
          const url = new URL(value.portal_url), host = url.hostname.toLowerCase();
          if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/remote'
            && host !== 'localhost' && !host.endsWith('.localhost') && host !== '[::1]' && !/^127(?:\.\d{1,3}){3}$/.test(host)) bindingPortal = url.href;
        } catch { /* Keep reconnect available when no configured public portal is supplied. */ }
      }
      $('binding').hidden = !bindingPortal;
      if (bindingPortal) $('binding').href = bindingPortal; else $('binding').removeAttribute?.('href');
      onPortal?.(configured && typeof value.portal_url === 'string' ? value.portal_url : '');
      $('local-actions').hidden = !configured || configurationSaved;
      $('device-body').hidden = (!configured || configurationSaved) && !deviceErrors[value.code];
      $('status').textContent = configurationSaved ? '服务配置已保存，请先结束正在运行的工作，再重新打开软件。' : value.runtime_restart_required ? '绑定配置已保存，重新打开软件后启用远程连接；正在运行的工作请先正常结束。' : '';
      $('local-help').textContent = value.state === 'awaiting_local_confirmation' ? '请核对账号 ' + (value.account?.name || value.account?.sub || '') + ' 后确认绑定。' : '';
      const state = presentState(value.state);
      setBadge($('device-state'), state, state === unknownPresentation ? '未连接' : state.label);
      $('device-help').textContent = '';
      $('device-error').textContent = deviceErrors[value.code] || '';
      action('authorize').disabled = !configured || value.state === 'authorizing';
      action('authorize').hidden = !configured || value.state === 'awaiting_local_confirmation' || !!bindingPortal;
      action('authorize').textContent = value.state === 'authorizing' ? '授权中' : ['online','offline'].includes(value.state) ? '重新连接' : '连接这台电脑';
      action('confirm').hidden = value.state !== 'awaiting_local_confirmation';
      action('confirm').disabled = !configured;
      action('confirm').textContent = value.operation === 'recover' ? '确认恢复这台电脑的连接' : '确认绑定这台电脑';
      $('grant').hidden = !value.verification_uri; $('code').textContent = value.user_code || '';
      if (value.verification_uri) $('verification').href = value.verification_uri_complete || value.verification_uri;
      $('revoke-area').hidden = !configured || ['unbound','revoked'].includes(value.state);
      $('open').hidden = typeof returnHash === 'string' || !!bindingPortal; $('open').textContent = '返回工作台 →';
      if (typeof returnHash === 'string' && /^#[a-zA-Z0-9/_-]*$/.test(returnHash)) $('open').href = '/studio' + returnHash;
    }
    function renderLocalAccount(value, readMembers) {
      const identity = JSON.stringify([value.account?.sub, value.admin, value.membership]);
      const changed = identity !== localIdentity;
      if (changed && localIdentity) notifyLocalChange();
      if (changed) { adminViewEpoch++; clearMembers(); clearInvitation(); }
      localIdentity = identity; localAccountConfigured = value.configured === true;
      localMayConfigure = !remote && (!localAccountConfigured || (value.service_configurable === true && value.state === 'signed_out' && device?.state === 'unbound'));
      if (!localMayConfigure || configurationSaved) editingServices = false;
      showServiceFields();
      localAccountAuthorizing = value.state === 'authorizing';
      const disabled = value.membership === 'disabled';
      account = value.account || null; admin = value.admin === true && Boolean(account) && !disabled;
      $('account').textContent = account?.name || account?.sub || '';
      $('account-title').textContent = !localAccountConfigured && !configurationSaved ? '配置远程访问' : '账号';
      setBadge($('membership'), configurationSaved ? {...memberPresentation.unconfigured, label:'待重开'}
        : !localAccountConfigured ? {...memberPresentation.unconfigured, label:'待配置'}
        : account ? presentMembership(value.membership) : localAccountAuthorizing ? memberPresentation.authorizing : memberPresentation.signedOut);
      $('local-account').hidden = !localAccountConfigured || configurationSaved;
      action('account-authorize').hidden = Boolean(account);
      action('account-authorize').disabled = !localAccountConfigured || value.state === 'authorizing';
      action('logout').hidden = !account;
      $('activation').hidden = !account || disabled || value.membership === 'active';
      if (disabled) {
        $('local-actions').hidden = true;
        $('device-help').textContent = '请联系管理员恢复接入。';
      }
      $('invitations').hidden = !admin || scope.document.hidden;
      $('account-grant').hidden = !value.verification_uri;
      $('account-code').textContent = value.user_code || '';
      if (value.verification_uri) $('account-verification').href = value.verification_uri_complete || value.verification_uri;
      $('account-error').textContent = value.code ? ({expired_token:'登录授权已过期，请重新登录。',access_denied:'登录授权已取消。',remote_network_unavailable:'账号服务暂时无法连接，请刷新重试。'})[value.code] || '账号登录已失效，请重新登录。' : '';
      // Computer enrollment remains an explicit, separate action.
      action('authorize').textContent = device?.state === 'authorizing' ? '授权中' : ['online','offline'].includes(device?.state) ? '重新连接电脑' : '连接这台电脑';
      action('authorize').dataset.secondary = String(!account || value.membership !== 'active' || ['online','offline'].includes(device?.state));
      action('account-authorize').dataset.secondary = String(!$('binding').hidden || device?.state === 'awaiting_local_confirmation' || !!device?.verification_uri || editingServices);
      if (admin && (changed || readMembers)) void loadMembers();
    }
    function showServiceFields() {
      const canEdit = localMayConfigure && !configurationSaved;
      const toggle = action('edit-services');
      toggle.hidden = !canEdit || !localAccountConfigured;
      toggle.setAttribute('aria-expanded', String(editingServices));
      toggle.textContent = editingServices ? '收起服务地址' : '更改服务地址';
      $('service-config').hidden = !canEdit || (localAccountConfigured && !editingServices);
    }
    async function refresh(readMembers = true, showFeedback = true) {
      if (disposed || (!remote && busy) || reading) return;
      reading = true; const mine = generation;
      if (showFeedback) {
        $('refresh-controls').disabled = $('revoke-refresh-controls').disabled = true;
        action('refresh').disabled = true;
        $('refreshing').hidden = false;
      }
      try {
        if (!remote && !csrf) { const bootstrap = await request('/api/bootstrap'); if (!bootstrap || disposed || mine !== generation) return; csrf = bootstrap.csrf_token; }
        const value = await request(remote ? '/remote/api/session' : '/api/desktop/remote/status');
        if (!value || disposed || mine !== generation) return;
        $('status').dataset.tone = '';
        if (remote) renderRemote(value, readMembers); else renderLocal(value);
        if (!remote) {
          const identity = await request('/api/desktop/account/status');
          if (identity && !disposed && mine === generation) renderLocalAccount(identity, readMembers);
        }
      } catch (failure) {
        if (!disposed && mine === generation) {
          error(failure);
          for (const node of [$('membership'), $('device-state')]) {
            if (!node.dataset.icon) setBadge(node, unknownPresentation, '未读取到');
          }
        }
      }
      finally {
        reading = false;
        if (!disposed && showFeedback) { $('refresh-controls').disabled = $('revoke-refresh-controls').disabled = false; action('refresh').disabled = false; $('refreshing').hidden = true; }
        const recheck = recheckPending || (loginReadyPending && sessionExpired);
        recheckPending = loginReadyPending = false;
        if (recheck && !disposed && !scope.document.hidden) void refresh();
      }
    }
    async function mutate(kind, body = {}) {
      if (disposed || pending.has(kind) || (!remote && busy) || reading || !csrf || (kind === 'invitation' && !admin) || (!remote && kind === 'account-authorize' && localAccountAuthorizing) || (!remote && !configured && !localAccountConfigured)) return;
      pending.add(kind);
      busy = true; const mine = generation, requestCsrf = csrf, requestView = adminViewEpoch;
      const button = action(kind); if (button) button.disabled = true;
      if (kind === 'revoke') { action('cancel-revoke').disabled = true; action('confirm-revoke').disabled = true; }
      if (button) button.setAttribute?.('aria-busy', 'true');
      if (kind === 'invitation') clearInvitation();
      try {
        const accountAction = { 'account-authorize':'authorize', logout:'logout', invitation:'invitations', activate:'activate' }[kind];
        const path = remote ? '/remote/api/' + (kind === 'invitation' ? 'invitations' : kind === 'revoke' ? 'devices/' + encodeURIComponent(device.device_id) + '/revoke' : kind) : accountAction ? '/api/desktop/account/' + accountAction : '/api/desktop/remote/' + kind;
        const value = await request(path, body);
        if (!value || disposed || mine !== generation || requestCsrf !== csrf || kind === 'invitation' && (!admin || scope.document.hidden || requestView !== adminViewEpoch)) return;
        if (kind === 'logout') {
          if (!remote) { adminViewEpoch++; clearMembers(); clearInvitation(); localIdentity = ''; admin = false; notifyLocalChange(); busy = false; await refresh(); return true; }
          if (value.logout_url !== '/oauth2/sign_out') throw new Error('退出地址无效，请刷新后重试。');
          endSession(value.logout_url); return;
        }
        if (kind === 'invitation') {
          if (typeof value.invitation !== 'string' || !value.invitation) throw new Error('邀请码未生成，请重试。');
          $('invitation-code').textContent = value.invitation; $('invitation-result').hidden = false;
        } else { busy = false; await refresh(); }
        return true;
      } catch (failure) {
        if (mine === generation && !disposed) {
          if (!remote && ['authorize','confirm'].includes(kind) && failure.code === 'device_already_bound') renderLocal({...device, state:'unbound', code:failure.code});
          else error(failure);
        }
      }
      finally { if (!disposed && mine === generation) { pending.delete(kind); busy = pending.size > 0; if (button) { button.disabled = !remote && (!configured || (kind === 'authorize' && device?.state === 'authorizing') || (kind === 'account-authorize' && localAccountAuthorizing)); button.setAttribute?.('aria-busy', 'false'); } if (kind === 'revoke') { action('cancel-revoke').disabled = false; action('confirm-revoke').disabled = false; } } }
      return false;
    }
    on(action('refresh'), 'click', () => { void refresh(); });
    if (remote && !context) {
      on($('login-link'), 'click', () => {
        if (sessionExpired) try { scope.localStorage.setItem(reloginKey, '1'); } catch { /* Storage is optional. */ }
      });
      on(scope, 'storage', event => {
        if (!sessionExpired || scope.document.hidden) return;
        const ready = event.key === reloginKey && event.oldValue === '1' && event.newValue === null;
        if (!ready && !(event.key === 'ce.remote.session-change' && event.newValue)) return;
        if (event.storageArea !== scope.localStorage) return;
        if (reading) loginReadyPending = true; else void refresh();
      });
    }
    on(scope.document, 'visibilitychange', recheckAdminView);
    on(scope, 'focus', recheckAdminView);
    on(action('members-previous'), 'click', () => { if (!membersReading && membersOffset > 0) void loadMembers(membersOffset - membersLimit); });
    on(action('members-next'), 'click', () => { if (!membersReading && membersOffset + membersLimit < membersTotal) void loadMembers(membersOffset + membersLimit); });
    on($('member-create'), 'submit', event => { event.preventDefault(); void writeMember(); });
    on(action('member-retry'), 'click', () => { if (activationSubject) void writeMember(activationSubject); });
    on($('activation'), 'submit', event => { event.preventDefault(); void mutate('activate', {invite: new FormData(event.currentTarget).get('invite')}); });
    on(action('edit-services'), 'click', () => {
      if (!localMayConfigure || !localAccountConfigured || configurationSaved || busy || reading) return;
      editingServices = !editingServices;
      showServiceFields();
      action('account-authorize').dataset.secondary = String(editingServices);
      if (editingServices) $('service-issuer').focus();
    });
    on($('service-config'), 'submit', async event => {
      event.preventDefault();
      if (remote || disposed || busy || reading || !csrf || !localMayConfigure || configurationSaved || $('service-config').hidden) return;
      const issuer = $('service-issuer').value.trim(), hub_origin = $('service-hub').value.trim();
      if (!issuer || !hub_origin) { $('service-config-status').textContent = '请填写两个服务地址。'; return; }
      busy = true; action('configure').disabled = true;
      try {
        const result = await request('/api/desktop/account/configure', {issuer, hub_origin});
        if (!result || disposed) return;
        if (result.saved !== true || result.restart_required !== true) throw new Error('保存未确认，请重试。');
        configurationSaved = true; editingServices = false; showServiceFields();
        $('account-title').textContent = '账号'; $('membership').textContent = '待重开';
        $('device-body').hidden = true;
        $('local-account').hidden = true; $('local-actions').hidden = true;
        $('service-issuer').value = ''; $('service-hub').value = '';
        $('status').textContent = '服务配置已保存，请先结束正在运行的工作，再重新打开软件。';
        $('device-help').textContent = '';
      } catch (failure) { if (!disposed && failure.name !== 'AbortError') $('service-config-status').textContent = '保存失败，请核对地址及已有连接后重试。'; }
      finally { if (!disposed) { busy = false; action('configure').disabled = false; } }
    });
    for (const kind of ['invitation','logout','authorize','confirm','account-authorize']) on(action(kind), 'click', () => { void mutate(kind); });
    const revokeIdentity = () => device && JSON.stringify([generation, csrf, remote ? device.device_id : device.account?.sub, device.state]);
    on(action('revoke'), 'click', () => {
      if (disposed || busy || reading || !device) return;
      revokeTarget = revokeIdentity(); $('revoke-error').hidden = true;
      try { dialog.showModal(); action('cancel-revoke').focus(); }
      catch (failure) { error(new Error('无法打开撤销确认，请重试。' + failure.message)); }
    });
    const closeRevoke = () => { if (!busy) dialog.close(); };
    on(action('cancel-revoke'), 'click', closeRevoke);
    on(action('confirm-revoke'), 'click', async () => {
      if (disposed || busy || reading || !dialog.open) return;
      if (!revokeTarget || revokeTarget !== revokeIdentity()) { error(new Error('电脑连接状态已变化，请取消后重新核对。')); return; }
      if (await mutate('revoke')) { if (!disposed && dialog.open) dialog.close(); }
    });
    on(dialog, 'compositionstart', () => { composing = true; });
    on(dialog, 'compositionend', () => { composing = false; });
    on(dialog, 'cancel', event => { event.preventDefault(); if (!composing && !event.isComposing) closeRevoke(); });
    on(dialog, 'keydown', event => { if (event.key === 'Escape') { event.stopPropagation?.(); if (composing || event.isComposing || event.keyCode === 229) event.preventDefault(); } });
    on(dialog, 'close', () => { revokeTarget = null; if (!disposed) action('revoke').focus(); });
    function poll() {
      scope.clearTimeout(timer);
      if (disposed || (remote && (signedOut || scope.document.hidden))) return;
      timer = scope.setTimeout(() => {
        if (disposed) return;
        if (!scope.document.hidden && !(remote && busy)) void refresh(false, false);
        poll();
      }, remote ? 5000 : 2000);
    }
    function dispose() {
      if (disposed) return; disposed = true; ++generation; ++membersEpoch; csrf = ''; account = device = null;
      clearCreation();
      controller.abort(); scope.clearTimeout(timer); unsubscribe();
      for (const remove of listeners) remove();
      if (dialog.open) dialog.close(); container.replaceChildren();
    }
    let unsubscribe = () => {};
    if (context) unsubscribe = context.onInactive(dispose);
    if (!disposed) { void refresh(); poll(); }
    return dispose;
  }
  scope.StudioAccountDevice = Object.freeze({mount, presentState, staggerDelay});
})(window);
