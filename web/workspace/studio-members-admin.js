// Remote Studio member directory and access controls.
(function (scope) {
  'use strict';
  const sessionPath = '/remote/api/session';
  const rosterPath = '/remote/api/admin/roster';
  const statusPath = '/remote/api/admin/members/status';
  const denied = '只有已开通的管理员可以管理成员。';
  const expired = '登录状态已变化，请重新登录。';
  const failure = '读取失败，请刷新重试。';
  const accessAllowed = session => session.admin === true && session.membership === 'active';
  const deviceNames = {online: '在线', offline: '离线', pending: '待连接', provisioned: '待连接', revoking: '撤销中'};
  const escape = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[ch]));

  async function request(path, options) {
    const response = await scope.fetch(path, {credentials: 'same-origin', cache: 'no-store', ...options});
    if (!response.ok) {
      const messages = {401: expired, 403: denied, 404: '成员不存在，请刷新名册。', 409: '该成员状态不能更改，请刷新名册。', 429: '操作太频繁，请稍后重试。'};
      throw Object.assign(new Error(messages[response.status] || (options.method === 'POST' ? '成员状态更新未确认，请刷新核对。' : failure)), {status: response.status});
    }
    return response.json();
  }

  function retireContext() {
    const context = scope.CERemoteContext;
    context?.invalidate();
    if (context?.context) scope.location.assign('/remote');
  }

  async function probe(signal) {
    try {
      const session = await request(sessionPath, {signal});
      if (signal?.aborted) return false;
      if (session.session_changed === true) { retireContext(); return false; }
      return accessAllowed(session);
    } catch (error) {
      if (!signal?.aborted && error.status === 401) retireContext();
      return false;
    }
  }

  function mount(container, onAccess = () => {}) {
    container.innerHTML = `<section class="ce-members" aria-labelledby="ce-members-title">
      <div class="ce-heading"><div><h1 id="ce-members-title" tabindex="-1">成员管理</h1><p data-node="summary"></p></div>
        <button class="ce-button" type="button" data-action="refresh">刷新名册</button></div>
      <p data-node="notice" role="status" aria-live="polite" hidden></p>
      <div data-node="list" aria-busy="true"></div>
      <nav class="ce-mem-pager" data-node="pager" aria-label="成员分页" hidden><button class="ce-button" type="button" data-action="prev">上一页</button><span data-node="range"></span><button class="ce-button" type="button" data-action="next">下一页</button></nav>
    </section>`;
    const find = key => container.querySelector(`[data-node="${key}"]`);
    const action = key => container.querySelector(`[data-action="${key}"]`);
    let controller = new AbortController(), dialog = null, resumeRead = false;
    let disposed = false, generation = 0, session = null, page = null, offset = 0, changing = false;

    function message(text, tone = 'neutral') {
      const notice = find('notice');
      notice.hidden = !text;
      notice.dataset.tone = tone;
      notice.textContent = text;
    }

    function clearRows() {
      page = null;
      find('list').replaceChildren();
      find('summary').textContent = '';
      find('pager').hidden = true;
    }

    function render() {
      const rows = page.items.map(member => {
        const computer = member.devices.find(device => device.state !== 'revoked');
        const deviceText = computer ? `${computer.name || '电脑'} · ${deviceNames[computer.state] || '状态未知'}` : '未绑定';
        const active = member.membership === 'active';
        const canChange = member.admin === false && member.sub !== session.account.sub;
        const title = member.name || member.sub;
        const control = canChange ? `<button class="ce-button" type="button" data-action="status" data-sub="${escape(member.sub)}"${changing ? ' disabled' : ''} aria-label="${active ? '停用' : '恢复'} ${escape(title)}">${active ? '停用成员' : '恢复成员'}</button>` : '';
        const subject = member.name && member.name !== member.sub ? `<small>${escape(member.sub)}</small>` : '';
        return `<tr><th scope="row"><strong>${escape(title)}</strong>${subject}${member.admin ? '<small>管理员</small>' : ''}</th>
          <td data-label="接入状态"><span class="ce-mem-state" data-active="${active}">${active ? '已启用' : '已停用'}</span></td>
          <td data-label="电脑">${escape(deviceText)}</td><td class="ce-mem-control">${control}</td></tr>`;
      });
      find('summary').textContent = `共 ${page.total} 位成员`;
      find('list').innerHTML = rows.length ? `<table><thead><tr><th scope="col">成员</th><th scope="col">接入状态</th><th scope="col">电脑</th><th scope="col">操作</th></tr></thead><tbody>${rows.join('')}</tbody></table>` : '<p class="ce-empty">本页暂无成员。</p>';
      find('pager').hidden = page.total <= page.limit;
      find('range').textContent = `第 ${Math.floor(page.offset / page.limit) + 1} 页，共 ${Math.max(1, Math.ceil(page.total / page.limit))} 页`;
      action('prev').disabled = changing || offset <= 0;
      action('next').disabled = changing || offset + page.limit >= page.total;
      action('refresh').disabled = changing;
    }

    function handleFailure(error) {
      clearRows();
      if (error.status === 401 || error.status === 403) {
        onAccess(false);
        session = null;
        if (error.status === 401) { retireContext(); if (disposed) return; }
      }
      message(error.message || failure, 'error');
    }

    async function load(nextOffset = offset, saved = '') {
      const mine = ++generation;
      controller.abort(); controller = new AbortController();
      clearRows();
      action('refresh').disabled = true;
      find('list').setAttribute('aria-busy', 'true');
      message('正在读取成员…');
      try {
        const nextSession = await request(sessionPath, {signal: controller.signal});
        if (mine !== generation) return;
        if (nextSession.session_changed === true || (session && (nextSession.account?.sub !== session.account.sub || nextSession.csrf !== session.csrf))) {
          onAccess(false); session = null; message(expired, 'error'); retireContext(); return;
        }
        if (!accessAllowed(nextSession) || !nextSession.csrf || !nextSession.account?.sub) {
          session = null; onAccess(false); message(denied, 'error'); return;
        }
        session = nextSession;
        const result = await request(`${rosterPath}?limit=25&offset=${nextOffset}`, {signal: controller.signal, headers: {'X-CE-CSRF': session.csrf}});
        if (mine !== generation) return;
        page = result;
        offset = result.offset;
        onAccess(true);
        render();
        message(saved, 'success');
      } catch (error) {
        if (mine !== generation) return;
        handleFailure(error);
        if (!disposed && saved && error.status !== 401 && error.status !== 403) message(`${saved}。名册刷新失败，请刷新核对。`, 'error');
      } finally {
        if (mine === generation) { action('refresh').disabled = false; find('list').setAttribute('aria-busy', 'false'); }
      }
    }

    async function change(member, button) {
      if (changing || !page || !session || member.admin || member.sub === session.account.sub) return;
      const mine = generation;
      const next = member.membership === 'active' ? 'disabled' : 'active';
      const name = member.name || member.sub;
      changing = true;
      try {
        if (next === 'disabled') {
          dialog = scope.CEUIDialog?.create({root: container, owner: container, fallback: container.querySelector('h1')});
          if (!dialog) { message('确认界面未就绪，请刷新重试。', 'error'); return; }
          if (!await dialog.confirm({title: `停用 ${name}？`, message: '该成员的浏览器会话将失效，并失去工作台接入权限。', trigger: button})) return;
        }
        if (mine !== generation || !page || scope.document.hidden) return;
        render();
        const updated = await request(statusPath, {method: 'POST', signal: controller.signal,
          headers: {'Content-Type': 'application/json', 'X-CE-CSRF': session.csrf}, body: JSON.stringify({sub: member.sub, status: next})});
        if (mine !== generation) return;
        if (updated.sub !== member.sub || updated.membership !== next) throw new Error('成员状态更新未确认，请刷新核对。');
        await load(offset, `已${next === 'disabled' ? '停用' : '恢复'} ${name}。`);
      } catch (error) {
        if (mine === generation) handleFailure(error);
      } finally {
        dialog?.dispose(); dialog = null;
        changing = false;
        if (!disposed) { action('refresh').disabled = find('list').getAttribute('aria-busy') === 'true'; if (page) render(); }
        if (resumeRead && !disposed && !scope.document.hidden) { resumeRead = false; void load(); }
      }
    }

    function clicked(event) {
      const button = event.target.closest('[data-action]');
      if (!button || !container.contains(button) || changing || button.disabled) return;
      if (button.dataset.action === 'refresh') void load();
      if (!page) return;
      if (button.dataset.action === 'prev') void load(Math.max(0, offset - page.limit));
      if (button.dataset.action === 'next') void load(offset + page.limit);
      if (button.dataset.action === 'status') {
        const member = page.items.find(item => item.sub === button.dataset.sub);
        if (member) void change(member, button);
      }
    }

    function recheck() {
      if (scope.document.hidden) {
        generation++; controller.abort(); dialog?.dispose(); clearRows(); message(''); find('list').setAttribute('aria-busy', 'false');
      } else if (!changing) { resumeRead = false; void load(); }
      else if (!page) resumeRead = true;
    }
    container.addEventListener('click', clicked);
    scope.addEventListener('focus', recheck);
    scope.document.addEventListener('visibilitychange', recheck);
    if (!scope.document.hidden) void load();
    return () => {
      disposed = true; generation++; controller.abort(); dialog?.dispose();
      container.removeEventListener('click', clicked); scope.removeEventListener('focus', recheck);
      scope.document.removeEventListener('visibilitychange', recheck);
      container.replaceChildren();
    };
  }

  scope.StudioMembersAdmin = {probe, mount};
})(window);
