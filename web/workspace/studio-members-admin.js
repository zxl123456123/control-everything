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
  const deviceNames = {online: '在线', offline: '离线', pending: '待连接', provisioned: '待连接', revoking: '撤销中', revoked: '已撤销'};
  const canRevoke = device => typeof device.device_id === 'string' && /^[0-9a-f]{24}$/.test(device.device_id)
    && ['online', 'offline', 'pending', 'provisioned'].includes(device.state);
  const activity = value => Number.isFinite(value) ? new Date(value * 1000).toLocaleString('zh-CN') : '暂无记录';
  const escape = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[ch]));

  async function request(path, options) {
    const response = await scope.fetch(path, {credentials: 'same-origin', cache: 'no-store', ...options});
    if (!response.ok) {
      const messages = {401: expired, 403: denied, 404: '成员不存在，请刷新名册。', 409: '该成员状态不能更改，请刷新名册。', 429: '操作太频繁，请稍后重试。'};
      if (path.endsWith('/revoke')) messages[404] = '电脑不存在或已撤销，请刷新名册。';
      throw Object.assign(new Error(messages[response.status] || (options.method === 'POST' ? '操作结果未确认，请刷新核对。' : failure)), {status: response.status});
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
      <div data-node="toolbar" class="ce-mem-toolbar" hidden>
        <label class="ce-search"><input type="search" data-node="query" placeholder="搜索本页姓名或账号 ID" aria-label="搜索本页姓名或账号 ID" autocomplete="off"></label>
        <div class="ce-segment" role="group" aria-label="筛选本页接入状态">
          <button type="button" data-filter="all" aria-pressed="true">全部</button>
          <button type="button" data-filter="active" aria-pressed="false">已启用</button>
          <button type="button" data-filter="disabled" aria-pressed="false">已停用</button>
        </div>
        <a class="ce-button" href="#settings/account">开通或邀请成员</a>
        <small data-node="matches" role="status"></small>
      </div>
      <div data-node="list" aria-busy="true"></div>
      <nav class="ce-mem-pager" data-node="pager" aria-label="成员分页" hidden><button class="ce-button" type="button" data-action="prev">上一页</button><span data-node="range"></span><button class="ce-button" type="button" data-action="next">下一页</button></nav>
    </section>`;
    const find = key => container.querySelector(`[data-node="${key}"]`);
    const action = key => container.querySelector(`[data-action="${key}"]`);
    let controller = new AbortController(), dialog = null, resumeRead = false;
    let disposed = false, generation = 0, session = null, page = null, offset = 0, changing = false;
    const expanded = new Set();
    const canManage = member => member.admin === false && member.sub !== session.account.sub;

    function message(text, tone = 'neutral') {
      const notice = find('notice');
      notice.hidden = !text;
      notice.dataset.tone = tone;
      notice.textContent = text;
    }

    function clearRows() {
      page = null;
      expanded.clear();
      find('toolbar').hidden = true;
      find('matches').textContent = '';
      find('list').replaceChildren();
      find('summary').textContent = '';
      find('pager').hidden = true;
    }

    function details(member) {
      const devices = member.devices.map(device => {
        const name = escape(device.name || '电脑');
        const revoke = canManage(member) && canRevoke(device)
          ? `<button class="ce-button ce-danger" type="button" data-action="revoke" data-sub="${escape(member.sub)}" data-device="${device.device_id}"${changing ? ' disabled' : ''} aria-label="撤销 ${name} 的连接">撤销电脑连接</button>` : '';
        return `<li><span><strong>${name}</strong> · ${deviceNames[device.state] || '状态未知'}${device.cleanup_failed ? ' · 清理未完成' : ''}
          <small>最近在线 ${activity(device.last_seen)}</small></span>${revoke}</li>`;
      }).join('');
      return `<tr class="ce-mem-detail"><td colspan="4">
        最近活动 ${activity(member.last_active)} · 有效浏览器会话 ${escape(member.sessions ?? '未知')}${member.admin ? ' · 管理员账号不能被停用' : ''}
        ${devices ? `<ul>${devices}</ul>` : '<small>暂无绑定记录</small>'}</td></tr>`;
    }

    function render() {
      const query = find('query').value.trim().toLowerCase();
      const filter = find('toolbar').querySelector('[aria-pressed="true"]').dataset.filter;
      const visible = page.items.filter(member => (filter === 'all' || member.membership === filter)
        && [member.name, member.sub].some(value => value?.toLowerCase().includes(query)));
      const online = page.items.reduce((count, member) => count + member.devices.filter(device => device.state === 'online').length, 0);
      const rows = visible.map(member => {
        const computer = member.devices.find(device => device.state !== 'revoked');
        const deviceText = computer ? `${computer.name || '电脑'} · ${deviceNames[computer.state] || '状态未知'}` : '未绑定';
        const active = member.membership === 'active';
        const open = expanded.has(member.sub);
        const title = member.name || member.sub;
        const control = canManage(member) ? `<button class="ce-button" type="button" data-action="status" data-sub="${escape(member.sub)}"${changing ? ' disabled' : ''} aria-label="${active ? '停用' : '恢复'} ${escape(title)}">${active ? '停用成员' : '恢复成员'}</button>` : '';
        const subject = member.name && member.name !== member.sub ? `<small>${escape(member.sub)}</small>` : '';
        return `<tr><th scope="row"><strong>${escape(title)}</strong>${subject}${member.admin ? '<small>管理员</small>' : ''}</th>
          <td data-label="接入状态"><span class="ce-mem-state" data-active="${active}">${active ? '已启用' : '已停用'}</span></td>
          <td data-label="电脑">${escape(deviceText)}</td><td class="ce-mem-control"><div>
          <button class="ce-button" type="button" data-action="toggle" data-sub="${escape(member.sub)}" aria-expanded="${open}" aria-label="${escape(title)} 的详情"${changing ? ' disabled' : ''}>${open ? '收起' : '详情'}</button>
          ${control}</div></td></tr>${open ? details(member) : ''}`;
      });
      find('toolbar').hidden = false;
      find('matches').textContent = `本页显示 ${rows.length} / ${page.items.length} 位成员 · 本页 ${online} 台电脑在线`;
      find('summary').textContent = `共 ${page.total} 位成员`;
      const empty = page.items.length ? '本页没有符合条件的成员。' : '本页暂无成员。';
      find('list').innerHTML = rows.length ? `<table><thead><tr><th scope="col">成员</th><th scope="col">接入状态</th><th scope="col">电脑</th><th scope="col">操作</th></tr></thead><tbody>${rows.join('')}</tbody></table>` : `<p class="ce-empty">${empty}</p>`;
      find('pager').hidden = page.total <= page.limit;
      find('range').textContent = `第 ${Math.floor(page.offset / page.limit) + 1} 页，共 ${Math.max(1, Math.ceil(page.total / page.limit))} 页`;
      action('prev').disabled = changing || offset <= 0;
      action('next').disabled = changing || offset + page.limit >= page.total;
      action('refresh').disabled = changing;
    }

    function handleFailure(error) {
      clearRows();
      if (error.status === 401 || error.status === 403) {
        find('query').value = '';
        onAccess(false);
        session = null;
        if (error.status === 401) { retireContext(); if (disposed) return; }
      }
      message(error.message || failure, 'error');
    }

    async function checkSession(mine) {
      const current = await request(sessionPath, {signal: controller.signal});
      if (mine !== generation) return;
      if (current.session_changed === true || (session && (current.account?.sub !== session.account.sub || current.csrf !== session.csrf))) {
        throw Object.assign(new Error(expired), {status: 401});
      }
      if (!accessAllowed(current) || !current.csrf || !current.account?.sub) {
        throw Object.assign(new Error(denied), {status: 403});
      }
      session = current;
    }

    async function load(nextOffset = offset, saved = '') {
      const mine = ++generation;
      controller.abort(); controller = new AbortController();
      clearRows();
      action('refresh').disabled = true;
      find('list').setAttribute('aria-busy', 'true');
      message('正在读取成员…');
      try {
        await checkSession(mine);
        if (mine !== generation) return;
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
        if (!disposed && saved && error.status !== 401 && error.status !== 403) message(`${saved}名册刷新失败，请刷新核对。`, 'error');
      } finally {
        if (mine === generation) { action('refresh').disabled = false; find('list').setAttribute('aria-busy', 'false'); }
      }
    }

    async function change(member, button, device) {
      if (changing || !page || !session || !canManage(member)) return;
      const mine = generation;
      const next = member.membership === 'active' ? 'disabled' : 'active';
      const name = member.name || member.sub;
      changing = true;
      try {
        if (device || next === 'disabled') {
          dialog = scope.CEUIDialog?.create({root: container, owner: container, fallback: container.querySelector('h1')});
          if (!dialog) { message('确认界面未就绪，请刷新重试。', 'error'); return; }
          const confirm = device
            ? {title: `撤销 ${name} 的电脑连接？`, message: `“${device.name || '电脑'}”将断开连接，需重新绑定才能恢复。`}
            : {title: `停用 ${name}？`, message: '该成员的浏览器会话将失效，并失去工作台接入权限。'};
          if (!await dialog.confirm({...confirm, trigger: button})) return;
        }
        if (mine !== generation || !page || scope.document.hidden) return;
        render();
        await checkSession(mine);
        if (mine !== generation || !page || scope.document.hidden) return;
        const path = device ? `/remote/api/devices/${device.device_id}/revoke` : statusPath;
        const updated = await request(path, {method: 'POST', signal: controller.signal,
          headers: {'Content-Type': 'application/json', 'X-CE-CSRF': session.csrf},
          body: JSON.stringify(device ? {} : {sub: member.sub, status: next})});
        if (mine !== generation) return;
        if (device) {
          if (updated.device_id !== device.device_id || updated.state !== 'revoked' || updated.cleanup_error) {
            throw new Error('电脑撤销尚未确认，请刷新名册核对。');
          }
          await load(offset, '电脑已撤销。');
        } else {
          if (updated.sub !== member.sub || updated.membership !== next) throw new Error('成员状态更新未确认，请刷新核对。');
          await load(offset, `已${next === 'disabled' ? '停用' : '恢复'} ${name}。`);
        }
      } catch (error) {
        if (mine === generation) handleFailure(error);
      } finally {
        dialog?.dispose(); dialog = null;
        changing = false;
        if (!disposed) { action('refresh').disabled = find('list').getAttribute('aria-busy') === 'true'; if (page) render(); }
        if (resumeRead && !disposed && !scope.document.hidden) { resumeRead = false; void load(); }
      }
    }

    function filterRows() {
      if (page) render();
    }

    function clicked(event) {
      const button = event.target.closest('[data-action],[data-filter]');
      if (!button || !container.contains(button) || changing || button.disabled) return;
      if (button.dataset.action === 'refresh') { event.stopPropagation(); void load(); return; }
      if (!page) return;
      if (button.dataset.filter) {
        find('toolbar').querySelectorAll('[data-filter]').forEach(node => node.setAttribute('aria-pressed', String(node === button)));
        render();
        return;
      }
      if (button.dataset.action === 'prev') return void load(Math.max(0, offset - page.limit));
      if (button.dataset.action === 'next') return void load(offset + page.limit);
      const member = page.items.find(item => item.sub === button.dataset.sub);
      if (!member) return;
      if (button.dataset.action === 'toggle') {
        if (expanded.has(member.sub)) expanded.delete(member.sub);
        else expanded.add(member.sub);
        render();
        Array.from(find('list').querySelectorAll('[data-action="toggle"]')).find(node => node.dataset.sub === member.sub)?.focus({preventScroll: true});
      }
      if (button.dataset.action === 'status') void change(member, button);
      if (button.dataset.action === 'revoke') {
        const device = member.devices.find(item => item.device_id === button.dataset.device && canRevoke(item));
        if (device) void change(member, button, device);
      }
    }

    function recheck() {
      if (scope.document.hidden) {
        generation++; controller.abort(); dialog?.dispose(); clearRows(); message(''); find('list').setAttribute('aria-busy', 'false');
      } else if (!changing) { resumeRead = false; void load(); }
      else if (!page) resumeRead = true;
    }
    container.addEventListener('click', clicked);
    find('query').addEventListener('input', filterRows);
    scope.addEventListener('focus', recheck);
    scope.document.addEventListener('visibilitychange', recheck);
    if (!scope.document.hidden) void load();
    return () => {
      if (disposed) return;
      disposed = true; generation++; controller.abort(); dialog?.dispose();
      find('query')?.removeEventListener('input', filterRows);
      container.removeEventListener('click', clicked); scope.removeEventListener('focus', recheck);
      scope.document.removeEventListener('visibilitychange', recheck);
      container.replaceChildren();
    };
  }

  scope.StudioMembersAdmin = {probe, mount};
})(window);
