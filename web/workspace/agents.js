'use strict';

// Presentation for existing collection selects. Their IDs, options and events remain authoritative.
let collectionChoiceSequence = 0;
function attachCollectionChoice(select, label) {
  if (select.ceCollectionChoice) return select.ceCollectionChoice;
  const document = select.ownerDocument, scope = document.defaultView;
  const wrapper = document.createElement('div'); wrapper.className = 'ce-collection-choice';
  const input = document.createElement('input'); input.type = 'search'; input.id = select.id + '-query';
  input.setAttribute('role', 'combobox'); input.setAttribute('aria-label', label); input.setAttribute('aria-autocomplete', 'list'); input.setAttribute('aria-expanded', 'false');
  const list = document.createElement('div'); list.id = 'ce-choice-list-' + ++collectionChoiceSequence; list.className = 'ce-choice-list'; list.setAttribute('role', 'listbox'); list.hidden = true;
  input.setAttribute('aria-controls', list.id);
  const status = document.createElement('p'); status.className = 'ce-choice-status'; status.setAttribute('role', 'status'); status.hidden = true;
  wrapper.append(input, list, status); select.after(wrapper);
  const previous = { hidden: select.hidden, tabIndex: select.getAttribute('tabindex'), ariaHidden: select.getAttribute('aria-hidden') };
  select.hidden = true; select.tabIndex = -1; select.setAttribute('aria-hidden', 'true');
  let query = '', selectedId = select.value, activeIndex = -1, opened = false, composing = false, disposed = false, visible = [], listKey = '';
  const listeners = [];
  const listen = (node, name, fn) => { node.addEventListener(name, fn); listeners.push(() => node.removeEventListener(name, fn)); };
  const options = () => [...select.options];
  const disabled = () => {
    if (select.disabled) return true;
    for (let node = select.parentElement; node; node = node.parentElement) if (node.tagName === 'FIELDSET' && node.disabled) return true;
    return false;
  };
  function close() { opened = false; query = ''; activeIndex = -1; list.hidden = true; status.hidden = true; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); input.value = options().find(option => option.value === select.value)?.textContent || ''; }
  function choose(option) {
    if (disposed || disabled() || option.disabled) return;
    select.value = selectedId = option.value; close(); input.focus({ preventScroll: true });
    select.dispatchEvent(new scope.Event('input', { bubbles: true })); select.dispatchEvent(new scope.Event('change', { bubbles: true }));
  }
  function render() {
    if (!opened || disposed) return;
    visible = options().filter(option => !option.hidden && option.textContent.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
    activeIndex = Math.min(activeIndex, visible.length - 1);
    if (activeIndex >= 0) input.setAttribute('aria-activedescendant', list.id + '-' + activeIndex);
    else input.removeAttribute('aria-activedescendant');
    status.textContent = visible.length ? '' : '没有匹配的选项。'; status.hidden = Boolean(visible.length);
    const nextKey = JSON.stringify([select.value, activeIndex, visible.map(option => [option.value, option.textContent, option.disabled])]);
    // Keep pointer/focus targets stable when polling only replaces equivalent source options.
    if (nextKey === listKey) return;
    listKey = nextKey; list.replaceChildren();
    for (const [index, option] of visible.entries()) {
      const row = document.createElement('button'); row.type = 'button'; row.id = list.id + '-' + index; row.tabIndex = -1;
      row.setAttribute('role', 'option'); row.setAttribute('aria-selected', String(option.value === select.value)); row.dataset.active = String(index === activeIndex); row.disabled = option.disabled; row.textContent = option.textContent;
      // Keep DOM focus on the combobox until click commits the option.
      row.addEventListener('mousedown', event => { if (event.button === 0) event.preventDefault(); });
      row.addEventListener('click', () => choose(option)); list.append(row);
    }
    if (activeIndex >= 0) list.children[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }
  function open() { if (disposed || disabled()) return; opened = true; list.hidden = false; input.setAttribute('aria-expanded', 'true'); render(); }
  function refresh({ preserveMissing = false } = {}) {
    if (disposed) return;
    if (preserveMissing && selectedId && !options().some(option => option.value === selectedId)) {
      const orphan = document.createElement('option'); orphan.value = selectedId; orphan.textContent = '原选项已失效（保留原值）'; orphan.disabled = true; select.append(orphan); select.value = selectedId;
    }
    selectedId = select.value; input.disabled = disabled();
    if (input.disabled) close();
    if (!opened) input.value = options().find(option => option.value === selectedId)?.textContent || '';
    else render();
  }
  listen(input, 'input', () => { query = input.value; activeIndex = -1; open(); });
  listen(input, 'click', open);
  listen(input, 'compositionstart', () => { composing = true; }); listen(input, 'compositionend', () => { composing = false; });
  listen(input, 'keydown', event => {
    if (composing || event.isComposing || event.keyCode === 229) { if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); } return; }
    if (event.key === 'Escape' && opened) { event.preventDefault(); event.stopPropagation(); close(); input.focus(); return; }
    if (event.key === 'Enter' && opened) { event.preventDefault(); event.stopPropagation(); if (activeIndex >= 0) choose(visible[activeIndex]); return; }
    if (!['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return;
    event.preventDefault(); open();
    const candidates = visible.map((option, index) => option.disabled ? -1 : index).filter(index => index >= 0);
    if (!candidates.length) return;
    const current = candidates.indexOf(activeIndex);
    activeIndex = event.key === 'Home' ? candidates[0] : event.key === 'End' ? candidates.at(-1) : current < 0 ? event.key === 'ArrowUp' ? candidates.at(-1) : candidates[0] : candidates[Math.max(0, Math.min(candidates.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)))]; render();
  });
  listen(wrapper, 'focusout', () => { scope.queueMicrotask(() => { if (!wrapper.contains(wrapper.getRootNode().activeElement)) close(); }); });
  listen(select, 'change', () => { selectedId = select.value; refresh(); });
  listen(select, 'invalid', event => { event.preventDefault(); if (!disabled()) { input.focus(); open(); status.textContent = '请选择有效选项。'; status.hidden = false; } });
  const observer = new scope.MutationObserver(records => refresh({ preserveMissing: records.some(record => record.type === 'childList') }));
  observer.observe(select, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled','label','hidden','selected'] });
  for (let node = select.parentElement; node; node = node.parentElement) if (node.tagName === 'FIELDSET') observer.observe(node, { attributes: true, attributeFilter: ['disabled'] });
  let unsubscribeContext;
  const api = { refresh, close, dispose() { if (disposed) return; disposed = true; observer.disconnect(); unsubscribeContext?.(); for (const remove of listeners) remove(); wrapper.remove(); select.hidden = previous.hidden; for (const [name, value] of [['tabindex', previous.tabIndex], ['aria-hidden', previous.ariaHidden]]) { if (value === null) select.removeAttribute(name); else select.setAttribute(name, value); } delete select.ceCollectionChoice; } };
  select.ceCollectionChoice = api; refresh(); unsubscribeContext = scope.CERemoteContext?.onInactive(() => api.dispose()); return api;
}
function disposeCollectionChoices(root) { for (const select of root.querySelectorAll('select')) select.ceCollectionChoice?.dispose(); }

async function confirmAgentChange(owner, message, report, trigger) {
  if (!owner || !window.CEUIDialog) { report('确认界面尚未就绪，未执行操作。', true); return false; }
  const confirmation = window.CEUIDialog.create({ root: owner, owner, fallback: owner.querySelector('h2, h3'), onError: error => report(error.message, true) });
  try { return await confirmation.confirm({ title: '确认操作', message, trigger }); }
  finally { confirmation.dispose(); }
}

window.WorkspaceAgents = (() => {
  let activeAccess = null, legacyFetch = null, board = null, timer = null;
  const editable = row => ({ id: row.id, name: row.name, kind: row.kind, command: row.command, enabled: row.enabled,
    ...(Array.isArray(row.project_ids) ? { project_ids: [...row.project_ids] } : {}),
    ...(Object.hasOwn(row, 'adapter') ? { adapter: row.adapter } : {}),
    ...(row.connection && typeof row.connection === 'object' ? { connection: JSON.parse(JSON.stringify(row.connection)) } : {}),
    ...Object.fromEntries(['permission', 'network', 'approval'].filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]])) });
  function openAccess({ host, fetchJson, postJson, restoreFocus = () => {}, isCurrent = () => true }) {
    if (activeAccess?.isOpen()) return activeAccess;
    activeAccess?.dispose();
    const document = host.ownerDocument, scope = document.defaultView;
    const context = scope.CERemoteContext || null;
    const contextKey = JSON.stringify([context?.context, context?.storageScope]);
    let disposed = false, busy = false, confirming = false, operation = 0, registry = { revision: 0, items: [], tokens: {} };
    let projects = [], projectsAvailable = false, draft = null, initialDraft = '', token = '', unsubscribeContext;
    const node = (tag, className = '', text) => { const el = document.createElement(tag); el.className = className; if (text !== undefined) el.textContent = text; return el; };
    const dialog = node('dialog', 'ce-project-settings ce-access'); dialog.setAttribute('aria-label', '外部程序接入');
    const header = node('div', 'ce-access-heading'), title = node('h2', '', '外部程序接入'); title.tabIndex = -1;
    const content = node('div', 'ce-access-content'), feedback = node('p', 'ce-project-feedback'); feedback.setAttribute('role', 'status'); feedback.tabIndex = -1;
    const button = (text, handler, primary = false) => { const el = node('button', 'ce-button' + (primary ? ' ce-primary' : ''), text); el.type = 'button'; el.addEventListener('click', handler); return el; };
    const closeButton = button('×', () => { void requestClose(); }); closeButton.setAttribute('aria-label', '关闭'); closeButton.classList.add('ce-plain');
    header.append(title, closeButton); dialog.append(header, content, feedback); host.append(dialog);
    const current = () => !disposed && activeAccess === api && isCurrent() && context === (scope.CERemoteContext || null)
      && context?.active !== false && contextKey === JSON.stringify([context?.context, context?.storageScope]);
    const draftKey = () => draft ? JSON.stringify([draft.id, draft.name.value, draft.all.checked, [...draft.projects].filter(([, input]) => input.checked).map(([id]) => id)]) : '';
    const dirty = () => Boolean(draft && draftKey() !== initialDraft);
    const report = message => { if (current()) feedback.textContent = message; };
    const lock = value => { busy = value; for (const el of dialog.querySelectorAll('button, input, select')) el.disabled = value; };
    function clearToken() { token = ''; for (const el of dialog.querySelectorAll('[data-access-token]')) el.value = ''; }
    function dispose() {
      if (disposed) return; disposed = true; operation++; clearToken(); draft = null; unsubscribeContext?.();
      if (dialog.open) dialog.close(); dialog.remove(); if (activeAccess === api) activeAccess = null; restoreFocus();
    }
    async function confirm(message, trigger) {
      if (!current() || busy || confirming) return false;
      const revision = registry.revision, generation = operation, before = draftKey(); confirming = true;
      try {
        const accepted = await confirmAgentChange(dialog, message, report, trigger);
        return accepted && current() && !busy && generation === operation && registry.revision === revision && before === draftKey();
      } finally { confirming = false; }
    }
    async function requestClose() {
      if (!current()) { dispose(); return true; }
      if (busy || confirming) return false;
      if (dirty() && !await confirm('放弃未保存的修改？', closeButton)) return false;
      dispose(); return true;
    }
    function acceptRegistry(value) {
      if (!Number.isSafeInteger(value?.revision) || !Array.isArray(value.items)) throw new Error('接入列表暂不可用。');
      registry = { revision: value.revision, items: value.items, tokens: value.tokens || {} };
    }
    async function load() {
      const generation = ++operation; clearToken(); draft = null; initialDraft = ''; title.textContent = '外部程序接入';
      content.replaceChildren(node('p', 'ce-subtle', '正在读取…')); feedback.textContent = '';
      const [saved, workspace] = await Promise.allSettled([fetchJson('/api/workspace/agents'), fetchJson('/api/workspace')]);
      if (!current() || generation !== operation) return;
      try {
        if (saved.status !== 'fulfilled') throw saved.reason; acceptRegistry(saved.value);
        projectsAvailable = workspace.status === 'fulfilled' && workspace.value?.projects?.status === 'available' && Array.isArray(workspace.value.projects.items);
        projects = projectsAvailable ? workspace.value.projects.items : []; renderList();
      } catch (error) { content.replaceChildren(button('重试', () => { void load(); })); report(error.message || '接入列表暂不可用。'); }
    }
    function renderList() {
      clearToken(); draft = null; initialDraft = ''; title.textContent = '外部程序接入'; feedback.textContent = ''; content.replaceChildren();
      const list = node('div', 'ce-access-list');
      if (!registry.items.length) list.append(node('p', 'ce-access-empty', '暂无接入'));
      for (const row of registry.items) {
        const entry = node('div', 'ce-access-row'), name = node('strong', '', row.name), status = node('span', 'ce-subtle', row.enabled ? '已启用' : '已停用');
        const menu = node('details', 'ce-access-menu'), trigger = node('summary', '', '•••'); trigger.setAttribute('aria-label', row.name + '的操作');
        const actions = node('div', 'ce-access-menu-items');
        const action = (label, handler) => { const control = button(label, () => { menu.open = false; void handler(control); }); actions.append(control); };
        action('编辑', () => renderEditor(row));
        action(registry.tokens[row.id]?.has_token ? '更换凭据' : '生成凭据', control => rotate(row, control));
        action(row.enabled ? '停用' : '启用', control => changeEnabled(row, control));
        action('移除', control => remove(row, control));
        menu.append(trigger, actions); entry.append(name, status, menu); list.append(entry);
      }
      const actions = node('div', 'ce-project-settings-actions'); actions.append(button('添加', () => renderEditor(), true));
      content.append(list, actions);
    }
    function renderEditor(previous = null) {
      if (!current() || busy || confirming) return;
      clearToken(); title.textContent = previous ? '编辑接入' : '添加接入'; feedback.textContent = ''; content.replaceChildren();
      const form = node('form'), fields = node('fieldset'), nameLabel = node('label', '', '名称'), name = node('input');
      name.name = 'name'; name.required = true; name.maxLength = 80; name.value = previous?.name || ''; nameLabel.append(name);
      const projectLabel = node('div', 'ce-access-project-field'), label = node('span', '', '项目');
      const picker = node('details', 'ce-access-project-picker'), summary = node('summary', '', '选择项目'), choices = node('div', 'ce-access-project-options');
      picker.setAttribute('aria-label', '项目'); const selected = previous?.project_ids || [];
      const all = node('input'); all.type = 'checkbox'; all.checked = Boolean(previous && !selected.length);
      const allLabel = node('label', 'ce-project-archive'); allLabel.append(all, node('span', '', '全部项目'));
      choices.append(allLabel); const controls = new Map();
      const available = new Map(projects.map(row => [row.id, row.name + (row.archived ? '（已归档）' : '')]));
      for (const id of selected) if (!available.has(id)) available.set(id, '已授权项目 · ' + id);
      const sync = () => { const names = [...controls].filter(([, input]) => input.checked).map(([id]) => available.get(id)); summary.textContent = all.checked ? '全部项目' : names.length ? names.join('、') : '选择项目'; };
      for (const [id, projectName] of available) {
        const control = node('input'); control.type = 'checkbox'; control.checked = selected.includes(id); control.dataset.projectId = id;
        const choice = node('label', 'ce-project-archive'); choice.append(control, node('span', '', projectName)); choices.append(choice); controls.set(id, control);
        control.addEventListener('change', () => { if (control.checked) all.checked = false; sync(); });
      }
      all.addEventListener('change', () => { if (all.checked) for (const control of controls.values()) control.checked = false; sync(); });
      picker.append(summary, choices); projectLabel.append(label, picker); fields.append(nameLabel, projectLabel);
      const actions = node('div', 'ce-project-settings-actions');
      actions.append(button('取消', async () => { if (dirty() && !await confirm('放弃未保存的修改？', name)) return; if (current() && !busy) renderList(); }));
      const save = node('button', 'ce-button ce-primary', '保存'); save.type = 'submit'; actions.append(save); fields.append(actions); form.append(fields); content.append(form);
      draft = { id: previous?.id || null, name, all, projects: controls }; initialDraft = draftKey(); sync(); name.focus();
      if (!projectsAvailable) report('项目暂不可用，已有授权已保留。');
      form.addEventListener('submit', async event => {
        event.preventDefault(); if (!current() || busy || confirming) return;
        const value = name.value.trim(); if (!value) { report('请输入名称。'); name.focus(); return; }
        const projectIds = all.checked ? [] : [...controls].filter(([, input]) => input.checked).map(([id]) => id);
        if (!all.checked && !projectIds.length) { report('请选择项目。'); summary.focus(); return; }
        const expanded = !previous ? all.checked : previous.project_ids?.length && (all.checked || projectIds.some(id => !previous.project_ids.includes(id)));
        if (expanded && !await confirm(all.checked ? '授权全部项目，包括以后新增的项目？' : '扩大此接入的项目授权？', save)) return;
        if (!current() || busy) return;
        const next = { ...(previous ? editable(previous) : { id: null, kind: 'custom', command: null, enabled: true }), name: value, project_ids: projectIds };
        const items = registry.items.map(editable); if (previous) items.splice(items.findIndex(row => row.id === previous.id), 1, next); else items.push(next);
        await write(items);
      });
    }
    async function write(items) {
      if (!current() || busy || confirming) return;
      const generation = ++operation; lock(true); feedback.textContent = '';
      try {
        const result = await postJson('/api/workspace/agents', { expected_revision: registry.revision, items });
        if (!current() || generation !== operation) return; acceptRegistry(result); renderList();
      } catch (error) { report(error.message || '保存未确认，输入已保留。'); }
      finally { if (current() && generation === operation) lock(false); }
    }
    async function changeEnabled(row, trigger) {
      if (!current() || busy || confirming) return;
      const message = row.enabled ? '停用此接入？已有外部进程不会结束。' : row.permission === 'danger-full-access' ? '此接入保留了完全访问的执行配置，确认启用？' : null;
      if (message && !await confirm(message, trigger)) return;
      if (current()) await write(registry.items.map(item => item.id === row.id ? { ...editable(item), enabled: !row.enabled } : editable(item)));
    }
    async function remove(row, trigger) {
      if (!await confirm('移除此接入并撤销其凭据？', trigger)) return;
      if (current()) await write(registry.items.filter(item => item.id !== row.id).map(editable));
    }
    async function rotate(row, trigger) {
      if (!current() || busy || confirming) return;
      if (registry.tokens[row.id]?.has_token && !await confirm('更换凭据后，旧凭据立即失效。继续？', trigger)) return;
      if (!current() || busy) return;
      const generation = ++operation; lock(true); clearToken();
      try {
        const result = await postJson('/api/workspace/agents/token', { id: row.id });
        if (!current() || generation !== operation) return;
        acceptRegistry(result.agents); if (typeof result.token !== 'string' || !result.token) throw new Error('凭据未确认，请刷新后核对。');
        token = result.token; title.textContent = '接入凭据'; content.replaceChildren(); feedback.textContent = '';
        const value = node('textarea', 'ce-access-token'); value.readOnly = true; value.value = token; value.dataset.accessToken = ''; value.setAttribute('aria-label', '接入凭据');
        const actions = node('div', 'ce-project-settings-actions');
        actions.append(button('完成', renderList), button('复制', async () => {
          const copied = token; if (!current() || !copied) return;
          try { await scope.navigator.clipboard.writeText(copied); if (current() && token === copied) report('已复制。'); }
          catch { if (current()) { report('请手动选择并复制。'); value.focus(); value.select(); } }
        }, true));
        content.append(node('p', '', '请保存，此凭据仅显示一次。'), value, actions);
      } catch (error) { report(error.message || '生成凭据未确认。'); }
      finally { if (current() && generation === operation) lock(false); }
    }
    const api = { dispose, requestClose, isOpen: () => current() && dialog.open };
    activeAccess = api;
    let composing = false;
    dialog.addEventListener('compositionstart', () => { composing = true; }); dialog.addEventListener('compositionend', () => { composing = false; });
    dialog.addEventListener('cancel', event => { event.preventDefault(); if (!composing) void requestClose(); });
    dialog.addEventListener('keydown', event => { if ((composing || event.isComposing || event.keyCode === 229) && ['Enter', 'Escape'].includes(event.key)) { event.preventDefault(); event.stopPropagation(); } });
    dialog.addEventListener('close', dispose, { once: true });
    unsubscribeContext = context?.onInactive(dispose);
    dialog.showModal(); title.focus(); void load(); return api;
  }
  async function load() { if (legacyFetch) await legacyFetch('/api/workspace/agents'); }
  function init(options) {
    legacyFetch = options.fetchJson;
    board = window.WorkspaceAgentBoard?.mount({ ...options,
      onRegister: () => { window.location.href = '/studio#settings/sources'; },
      onAddProject: () => document.getElementById('new-project')?.click(),
      onProject: value => { window.location.hash = value === '__global__' ? 'global' : value ? `project/${encodeURIComponent(value)}/tasks` : 'overview'; } });
    if (board) {
      void board.load();
      for (const id of ['onboarding-dialog', 'project-dialog']) document.getElementById(id)?.addEventListener('close', () => { void board.load(); });
      if (window.setInterval && !timer) timer = window.setInterval(() => { if (!document.getElementById('agent-board')?.hidden && !document.hidden) void board.load(); board.refreshPresence(); }, 15000);
    }
    return { load };
  }
  return { init, load, openAccess, attachCollectionChoice, disposeCollectionChoices };
})();

// The board consumes browser-authorized management APIs; it never uses Agent tokens.
// Task briefs and manual handoffs use browser permissions, never Agent tokens.
window.WorkspaceTaskDispatch = (() => {
  function create({ root, item, agents, active = false, fetchJson, postJson, isCurrent = () => true, isBusy = () => false, onBusy = () => {}, onDirty = () => {}, onChanged = async () => {} }) {
    const el = (tag, text, identity) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (identity) node.id = identity; return node; };
    const field = (text, control) => { const label = el('label', text); label.className = control.type === 'checkbox' ? 'checkbox-field' : 'field'; label.append(control); return label; };
    const button = (text, fn, identity) => { const node = el('button', text, identity); node.type = 'button'; node.className = 'button secondary'; node.addEventListener('click', fn); return node; };
    const option = (select, value, text) => { const node = el('option', text); node.value = value; select.append(node); };
    const base = '/api/workspace/tasks/' + encodeURIComponent(item.id);
    let revision = null, busy = false, dirty = false, preview = null, unknownWrite = false;
    root.className = 'agent-detail-section task-dispatch';
    const status = el('p', '正在读取事项说明与交接记录…', 'td-status'); status.setAttribute('role', 'status');
    const fields = el('fieldset'), form = el('form');
    const controls = {};
    for (const [key, text, max] of [['request_text', '需求说明（必填）', 20000], ['acceptance_text', '验收标准（建议填写）', 10000], ['constraints_text', '约束与注意事项', 10000], ['references', '参考资料（每行一条，最多20条）', 42000]]) {
      const input = el('textarea', undefined, 'td-' + key); input.rows = key === 'request_text' ? 5 : 3; input.maxLength = max;
      controls[key] = input; fields.append(field(text, input));
      input.addEventListener('input', () => changed());
    }
    const directory = el('select', undefined, 'td-directory'); directory.addEventListener('change', () => changed());
    fields.append(field('执行目录', directory));
    const save = el('button', '保存事项说明', 'td-save'); save.type = 'submit'; save.className = 'button secondary'; fields.append(save); form.append(fields);
    const delivery = el('fieldset'), agent = el('select', undefined, 'td-agent'); option(agent, '', '选择交接给哪个 Agent');
    for (const row of agents.filter(row => row.enabled && (!row.project_ids?.length || row.project_ids.includes(item.project_id)))) option(agent, row.id, row.name);
    agent.value = agents.some(row => row.enabled && row.id === item.assigned_agent_id) ? item.assigned_agent_id : '';
    const auto = el('input', undefined, 'td-auto'); auto.type = 'checkbox'; auto.checked = false;
    function syncAuto() {
      const selected = agents.find(row => row.id === agent.value);
      auto.disabled = !selected || !['dsh', 'codex'].includes(selected.adapter);
      if (auto.disabled) auto.checked = false;
    }
    agent.addEventListener('change', () => { syncAuto(); clearPreview(); });
    auto.addEventListener('change', () => { clearPreview(); message(auto.checked
      ? '自动执行会由工作台在后台启动所选 Agent；项目目录必须已确认。'
      : '当前采用手动交接，不会启动程序。'); });
    const previewButton = button('预览交接内容', () => run(async () => {
      if (dirty) throw new Error('请先保存事项说明，再预览交接。');
      if (!agent.value) throw new Error('请选择 Agent。');
      const body = { agent_id: agent.value, directory_id: directory.value || null };
      if (auto.checked) body.delivery_mode = 'auto';
      const result = await postJson(base + '/dispatch-preview', body);
      if (!isCurrent()) return;
      if (result.status !== 'preview' || typeof result.content_text !== 'string' || !/^[a-f0-9]{64}$/.test(result.brief_sha256 || '') || result.dispatch?.brief_revision !== revision) throw new Error('事项说明已变化或预览不完整，请重新读取核对。');
      preview = { ...result, agent_id: agent.value, directory_id: directory.value || null, delivery_mode: auto.checked ? 'auto' : 'manual' };
      content.value = result.content_text; confirm.checked = false;
      message(`${auto.checked ? '确认后由工作台后台启动所选 Agent。' : '确认后只保存交接记录。'}本次权限：${result.dispatch?.permission || 'workspace-write'}；网络：${result.dispatch?.network || 'allowed'}。`);
    }), 'td-preview');
    const content = el('textarea', undefined, 'td-content'); content.readOnly = true; content.rows = 12;
    const confirm = el('input', undefined, 'td-confirm'); confirm.type = 'checkbox'; confirm.checked = false;
    confirm.addEventListener('change', sync);
    const createButton = button('确认保存交接快照', () => run(async () => {
      if (!preview || !confirm.checked || dirty || unknownWrite) return;
      const expected = preview;
      const body = { agent_id: expected.agent_id, directory_id: expected.directory_id, expected_brief_revision: revision, preview_sha256: expected.brief_sha256, confirmed: true };
      if (expected.delivery_mode === 'auto') body.delivery_mode = 'auto';
      const result = await postJson(base + '/dispatch', body);
      if (!isCurrent()) return;
      if (!['previewed', 'existing'].includes(result.status) || !result.dispatch?.id) throw new Error('交接保存凭据不完整，请重新读取记录核对。');
      const changedContent = result.dispatch.brief_sha256 !== expected.brief_sha256;
      clearPreview();
      await refreshHistory(); await onChanged();
      if (expected.delivery_mode === 'auto') {
        if (changedContent) { message('保存后的材料与预览已变化，请重新核对历史中的实际快照；尚未启动执行。'); return; }
        if (result.dispatch.delivery_mode !== 'auto' || result.dispatch.delivery_state !== 'previewed' || result.dispatch.run_id !== null) {
          message('已有交接快照已关联运行或状态不允许执行，请重新核对历史；本次未启动 Agent。'); return;
        }
        const context = await fetchJson('/api/workspace/dispatches/' + encodeURIComponent(result.dispatch.id) + '/execution-context');
        if (!context?.context_hash) throw new Error('执行上下文未准备完整，请核对交接记录。');
        await postJson('/api/workspace/dispatches/' + encodeURIComponent(result.dispatch.id) + '/execute', { context_hash: context.context_hash, confirmed: true });
        await refreshHistory(); await onChanged();
        message('已确认并由工作台后台启动 Agent。状态与结果会在工作台显示，仍需你验收。');
      } else {
        message(changedContent ? '保存后的材料与预览已变化，请重新核对历史中的实际快照；尚未标记发送。' : '交接记录已保存。请从记录中复制内容，手动交给 Agent 后再标记已发送。');
      }
    }, true), 'td-create');
    delivery.append(field('目标 Agent', agent), field('由工作台后台自动执行（DSH / Codex）', auto),
      el('p', '未勾选时只保存手动交接内容，不启动程序；勾选后由工作台后台启动所选 Agent，不会打开窗口。'), previewButton,
      field('完整交接预览', content), field('我已核对内容，确认保存本次交接快照', confirm), createButton);
    const history = el('fieldset', undefined, 'td-history');
    const reload = button('重新读取说明与交接记录', async () => {
      if (busy || isBusy() || !isCurrent()) return;
      const draft = JSON.stringify(Object.values(controls).map(input => input.value));
      if (dirty && !await confirmAgentChange(root, '重新读取会放弃本次事项说明草稿，确认继续？', message)) return;
      if (busy || isBusy() || !isCurrent() || draft !== JSON.stringify(Object.values(controls).map(input => input.value))) return;
      return load();
    });
    root.append(el('h3', '事项说明与手动交接'), el('p', '修改说明用于下一次交接，已有快照保持原样。交接后的结果仍需人工审核。'), status, reload, form, delivery, el('h4', '交接历史'), history);
    function message(text) { status.textContent = text; }
    function clearPreview() { preview = null; confirm.checked = false; content.value = ''; sync(); }
    function changed() { dirty = true; onDirty(true); clearPreview(); }
    function sync() {
      fields.disabled = busy || revision === null;
      delivery.disabled = busy || revision === null || active || ['review', 'done'].includes(item.state) || !item.project_id;
      delivery.hidden = active || ['review', 'done'].includes(item.state);
      content.parentElement.hidden = confirm.parentElement.hidden = createButton.hidden = !preview;
      previewButton.disabled = busy || dirty || unknownWrite;
      createButton.disabled = busy || dirty || !preview || !confirm.checked || unknownWrite;
      history.disabled = busy;
      reload.disabled = busy;
    }
    async function run(fn, mutation = false) {
      if (busy || mutation && isBusy() || !isCurrent()) return;
      if (mutation && unknownWrite) { message('上次结果需要核对，请先重新读取说明与交接记录；不会重复提交。'); return; }
      busy = true; if (mutation) onBusy(true); sync();
      try { await fn(); }
      catch (error) {
        if (!isCurrent()) return;
        if (error.reason === 'automation_managed_item') {
          clearPreview();
          message('这件事正在任务流水线中处理。输入已保留，请回到原事项查看进度。');
          return;
        }
        if (mutation && !error.local) { unknownWrite = true; clearPreview(); }
        const reason = { brief_changed: '事项说明已被另一处修改。草稿保留，请核对后重新读取。', dispatch_preview_changed: '标题、目录或交接材料已变化，尚未保存快照；请重新读取并预览。', run_conflict: 'Agent 已领取事项，当前不能再交接。', dispatch_state_conflict: '交接状态已变化，请重新读取历史。', project_required: '请先将事项归属到项目。' }[error.reason] || error.message;
        message(`${reason}${mutation && !error.local ? ' 不会自动重试，请重新读取记录核对结果。' : ''}`);
      } finally { busy = false; if (mutation) onBusy(false); if (isCurrent()) sync(); }
    }
    async function refreshHistory() {
      const result = await fetchJson(base + '/dispatches');
      if (!isCurrent()) return;
      if (!Array.isArray(result.items)) throw new Error('交接记录未读完整。');
      history.replaceChildren();
      const labels = { previewed: '已保存 · 尚未标记发送', sent: '已手动发送 · 未确认接收', delivered: '已确认接收', unknown: '送达未知', failed: '交接失败', cancelled: '已取消交接记录' };
      for (const record of result.items) {
        const row = el('section'); row.className = 'dispatch-record';
        row.append(el('p', `${record.run_id ? 'Agent 已领取 · 已关联执行记录' : labels[record.delivery_state] || '状态未知'} · ${record.created_at || '时间未知'}`), el('p', `Agent：${agents.find(a => a.id === record.agent_id)?.name || '原 Agent'} · 执行目录：${record.directory_path || '未提供'}`));
        if (record.run_id) row.append(el('p', `已关联执行：${record.run_id}；发送记录不代表任务已完成。`));
        const details = el('details'), text = el('textarea'); text.readOnly = true; text.rows = 10; text.value = record.content_text || '';
        details.append(el('summary', '查看本次交接快照'), field('已保存的交接文本', text), button('选择交接文本', () => { text.focus(); text.select?.(); })); row.append(details);
        if (record.delivery_state === 'previewed' && !record.run_id) {
          const sentConfirm = el('input'); sentConfirm.type = 'checkbox'; sentConfirm.checked = false;
          const mark = button('我已手动发送给 Agent', () => run(async () => {
            if (!sentConfirm.checked) { message('请先手动发送内容并勾选确认。'); return; }
            await postJson('/api/workspace/dispatches/' + encodeURIComponent(record.id) + '/sent', {});
            await refreshHistory(); message('已记录你确认发送。是否收到与开始执行，需等待 Agent 真实领取和上报。');
          }, true));
          row.append(field('我已将本次快照手动粘贴并发送给目标 Agent', sentConfirm), mark);
        }
        if (['previewed', 'sent', 'delivered'].includes(record.delivery_state) && !record.run_id) row.append(button('取消这条交接记录', async () => {
          if (busy || isBusy() || !isCurrent()) return;
          if (!await confirmAgentChange(root, '确认取消交接记录？这不会停止已在外部启动的 Agent 或工具。', message)
              || busy || isBusy() || !isCurrent() || row.isConnected === false || window.CERemoteContext?.active === false) return;
          return run(async () => {
            await postJson('/api/workspace/dispatches/' + encodeURIComponent(record.id) + '/cancel', {});
            await refreshHistory(); message('交接记录已取消；外部执行不会因此停止。');
          }, true);
        }));
        history.append(row);
      }
      if (!result.items.length) history.append(el('p', '尚无交接记录。'));
    }
    async function load() {
      return run(async () => {
        const result = await fetchJson(base + '/brief');
        if (!isCurrent()) return;
        if (result.item?.id !== item.id || !Number.isSafeInteger(result.brief?.revision) || !Array.isArray(result.directories)) throw new Error('事项说明未读完整。');
        revision = result.brief.revision;
        for (const key of ['request_text', 'acceptance_text', 'constraints_text']) controls[key].value = result.brief[key] || '';
        controls.references.value = (result.brief.references || []).join('\n');
        directory.replaceChildren(); option(directory, '', result.directories.length > 1 ? '请选择执行目录' : '未选择目录');
        for (const row of result.directories) option(directory, row.binding_id, row.path);
        directory.value = result.brief.execution_directory_id || (result.directories.length === 1 ? result.directories[0].binding_id : '');
        dirty = false; unknownWrite = false; onDirty(false); clearPreview(); await refreshHistory(); message('已读取事项说明与交接记录。');
      });
    }
    form.addEventListener('submit', event => {
      event.preventDefault();
      return run(async () => {
        if (revision === null) return;
        const references = controls.references.value.split(/\r?\n/).map(row => row.trim()).filter(Boolean);
        if (!controls.request_text.value.trim() || references.length > 20 || references.some(row => [...row].length > 2048)) throw Object.assign(new Error('需求说明必填，参考资料最多20条且每条最多2048字。'), { local: true });
        const body = { expected_revision: revision, request_text: controls.request_text.value, acceptance_text: controls.acceptance_text.value, constraints_text: controls.constraints_text.value, references, execution_directory_id: directory.value || null };
        if (new TextEncoder().encode(JSON.stringify(body)).length > 65536) throw Object.assign(new Error('说明提交超过64 KiB，请缩短内容。'), { local: true });
        const result = await postJson(base + '/brief', body);
        if (!isCurrent()) return;
        if (!Number.isSafeInteger(result.brief?.revision)) throw new Error('未收到有效的保存版本。');
        revision = result.brief.revision; dirty = false; onDirty(false); clearPreview(); message('事项说明已保存；已有交接快照不会改变。');
      }, true);
    });
    syncAuto();
    sync();
    const ready = load();
    const choice = window.WorkspaceAgents.attachCollectionChoice(agent, '目标 Agent');
    return { ready, dispose() { choice?.dispose(); } };
  }
  return { create };
})();
window.WorkspaceTaskMessages = (() => {
  function create({ root, item, run, reviews = [], agents = [], fetchJson, postJson, isCurrent = () => true, isBusy = () => false, onBusy = () => {}, onDirty = () => {} }) {
    let busy = false, unknown = false, loaded = false, clientToken = null;
    const el = (tag, text) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; return node; };
    const field = (label, input) => { const node = el('label', label); node.className = 'field'; node.append(input); return node; };
    const option = (select, value, label) => { const node = el('option', label); node.value = value; select.append(node); };
    root.append(el('h3', '补充要求与手动交接'));
    root.append(el('p', '先保存内容，再手动发送到原 Agent 会话。已发送仅表示你的操作记录；工具授权仍需回原 Agent 处理。'));
    const form = el('form'), fields = el('fieldset'), kind = el('select'); kind.id = 'tm-kind';
    for (const [value, label] of [['supplement','补充要求'],['user_input','回复所需信息'],['return','转交退回意见'],['note','事项备注']]) option(kind, value, label);
    kind.value = 'supplement';
    const agent = el('select'); agent.id = 'tm-agent'; option(agent, '', '请选择接收 Agent');
    for (const value of agents.filter(value => value.enabled && (!value.project_ids?.length || value.project_ids.includes(item.project_id)))) option(agent, value.id, value.name);
    agent.value = agents.some(value => value.enabled && value.id === item.assigned_agent_id) ? item.assigned_agent_id : '';
    const body = el('textarea'); body.id = 'tm-body'; body.rows = 5; body.maxLength = 10000; body.required = true;
    const confirm = el('input'); confirm.id = 'tm-confirm'; confirm.type = 'checkbox';
    const consent = field('我已核对接收 Agent 和内容，确认保存本次手动交接记录', confirm); consent.className = 'session-confirm';
    const save = el('button', '确认保存交接内容'); save.id = 'tm-save'; save.type = 'submit'; save.className = 'button primary';
    const discard = el('button', '放弃补充草稿'); discard.type = 'button'; discard.className = 'button secondary';
    const status = el('p', '正在读取交接记录…'); status.id = 'tm-status'; status.setAttribute('role', 'status');
    const refresh = el('button', '重新核对消息记录'); refresh.type = 'button'; refresh.className = 'button secondary';
    const history = el('fieldset'); history.id = 'tm-history';
    fields.append(field('内容用途', kind), field('接收 Agent', agent), field('补充内容（最多 10000 字）', body), consent, save, discard); form.append(fields); root.append(form, status, refresh, history);
    function sync() { fields.disabled = busy || unknown; history.disabled = busy || unknown; refresh.disabled = busy; save.disabled = busy || unknown || !loaded || !confirm.checked; }
    function changed() { clientToken = null; confirm.checked = false; onDirty(true); sync(); }
    body.addEventListener('input', changed); agent.addEventListener('change', changed);
    kind.addEventListener('change', () => { if (kind.value === 'return' && !body.value) { const review = reviews[0]; if (review && ['changes_requested','rejected'].includes(review.verdict)) body.value = review.reason || ''; } changed(); });
    confirm.addEventListener('change', () => { onDirty(true); sync(); });
    function clear() { body.value = ''; confirm.checked = false; clientToken = null; onDirty(false); }
    discard.addEventListener('click', async () => {
      if (busy || isBusy() || !isCurrent()) return;
      const draft = JSON.stringify([body.value, agent.value, kind.value]);
      if (await confirmAgentChange(root, '放弃尚未保存的补充内容？', text => { status.textContent = text; })
          && !busy && !isBusy() && isCurrent() && draft === JSON.stringify([body.value, agent.value, kind.value]) && window.CERemoteContext?.active !== false) { clear(); sync(); }
    });
    function render(rows) {
      history.replaceChildren(el('legend', `最近交接记录 · ${rows.length}（最多 100 条）`));
      if (!rows.length) history.append(el('p', '暂无交接记录。'));
      for (const row of rows) {
        const entry = el('article'); entry.className = 'agent-detail-section';
        const receiver = agents.find(value => value.id === row.agent_id)?.name || row.agent_id || '未指定 Agent';
        entry.append(el('h4', `${receiver} · ${{previewed:'已保存，尚未标记发送',sent:'已手动发送，送达未确认',cancelled:'已取消记录'}[row.delivery_state] || '状态未知'}`));
        const text = el('textarea'); text.readOnly = true; text.rows = 5; text.value = `事项：${item.title}\n事项 ID：${item.id}\n用途：${row.kind}\n${row.run_id ? '运行 ID：' + row.run_id + '\n' : ''}\n${row.body_text}`; text.setAttribute('aria-label', '可复制的补充交接内容'); entry.append(text);
        if (row.delivery_state === 'previewed') {
          const sent = el('input'); sent.type = 'checkbox';
          const consent = field('我已手动复制并发送这条内容给目标 Agent', sent); consent.className = 'session-confirm';
          const send = el('button', '标记这条内容已发送'); send.type = 'button'; send.className = 'button secondary';
          send.addEventListener('click', () => { if (sent.checked) void action(() => postJson('/api/workspace/messages/' + encodeURIComponent(row.id) + '/sent', {})); });
          const cancel = el('button', '取消这条未发送记录'); cancel.type = 'button'; cancel.className = 'button secondary';
          cancel.addEventListener('click', async () => {
            if (busy || isBusy() || !isCurrent()) return;
            if (await confirmAgentChange(root, '确认取消这条未发送记录？这不会停止外部 Agent。', text => { status.textContent = text; })
                && !busy && !isBusy() && isCurrent() && entry.isConnected !== false && window.CERemoteContext?.active !== false) return action(() => postJson('/api/workspace/messages/' + encodeURIComponent(row.id) + '/cancel', {}));
          });
          entry.append(consent, send, cancel);
        }
        history.append(entry);
      }
    }
    async function read() {
      const result = await fetchJson('/api/workspace/tasks/' + encodeURIComponent(item.id) + '/messages');
      if (!isCurrent()) return false;
      if (result?.item?.id !== item.id || !Array.isArray(result.items) || result.items.some(value => value.task_id !== item.id)) throw new Error('response mismatch');
      if (unknown && clientToken && result.items.some(value => value.client_token === clientToken && value.body_text === body.value.trim())) clear();
      if (unknown) confirm.checked = false;
      loaded = true; unknown = false; render(result.items); return true;
    }
    async function action(write = null) {
      if (busy || isBusy() || write && unknown) return;
      busy = true; if (write) onBusy(true); sync();
      let committed = false;
      try { if (write) { await write(); committed = true; } if (await read()) status.textContent = '记录已核对；保存不会自动发送，已发送不等于已送达。'; }
      catch { if (isCurrent()) { if (write) unknown = true; status.textContent = committed ? '操作已确认，但记录刷新失败；请重新核对，不会自动重试。' : write ? '操作结果未知；请重新核对消息记录，不会自动重试。' : '消息记录读取失败，请重试。'; } }
      finally { busy = false; if (write) onBusy(false); if (isCurrent()) sync(); }
    }
    refresh.addEventListener('click', () => { void action(); });
    form.addEventListener('submit', event => {
      event.preventDefault(); if (busy || isBusy() || unknown || !loaded || !confirm.checked) return;
      const text = body.value.trim(); if (!text || text.length > 10000 || !agent.value) { status.textContent = '请填写有效内容并选择接收 Agent。'; return; }
      if (!clientToken) clientToken = window.crypto.randomUUID();
      const payload = {kind:kind.value,body_text:text,agent_id:agent.value,client_token:clientToken}; if (run?.id) payload.run_id = run.id;
      if (new TextEncoder().encode(JSON.stringify(payload)).length > 20480) { status.textContent = '内容超过接口字节限制，请缩短后保存。'; return; }
      void action(async () => {
        const result = await postJson('/api/workspace/tasks/' + encodeURIComponent(item.id) + '/messages', payload);
        if (!isCurrent()) return;
        if (result?.message?.task_id !== item.id || result.message.client_token !== clientToken || result.message.body_text !== text) throw new Error('response mismatch');
        clear();
      });
    });
    void action();
    const choice = window.WorkspaceAgents.attachCollectionChoice(agent, '接收 Agent');
    return { dispose() { choice?.dispose(); } };
  }
  return { create };
})();
window.WorkspaceAgentBoard = (() => {
  const labels = { unassigned: '未分配', assigned: '已分配', running: '进行中', waiting_user: '等你处理', waiting_review: '待审核', done: '已完成', blocked: '阻塞', failed: '失败' };
  const states = { todo: '待办', doing: '进行中', blocked: '阻塞', review: '待审核', done: '已完成' };
  let mounted = null, context = { view: 'overview', project: '', tab: 'tasks' };
  function groupItems(items) {
    const groups = Object.fromEntries(Object.keys(labels).map(key => [key, []]));
    for (const item of items) {
      const key = item.state === 'done' ? 'done' : item.state === 'review' ? 'waiting_review' : item.assignment_state === 'waiting_user' ? 'waiting_user' : item.state === 'blocked' ? 'blocked'
        : Object.hasOwn(labels, item.assignment_state) && item.assignment_state !== 'done' ? item.assignment_state : item.assigned_agent_id ? 'assigned' : 'unassigned';
      groups[key].push(item);
    }
    return groups;
  }
  function create({ root, fetchJson, postJson, onRegister = () => {}, onAddProject = () => {}, onProject = null, onRefresh = null, sandboxButton = null, itemsHref = null, unified = false, now = () => Date.now() }) {
    let items = [], projects = [], agents = [], request = 0, detailsRequest = 0, selectedProject = '', complete = false, writing = false, selected = null;
    let loaded = false, detailDirty = false, editDirty = false, briefDirty = false, sessionDirty = false, messageDirty = false, registryAvailable = false, disposed = false, itemFilter = 'all';
    let groupsKey = '', loadFailed = false, active = true;
    const expandedPanels = new Map();
    const detailDrafts = new Set();
    let approvalPanel = null;
    const shownApprovals = new Set();
    const hasDraft = () => editDirty || detailDirty || briefDirty || sessionDirty || messageDirty;
    const detailDraftKey = () => JSON.stringify([...detail.querySelectorAll('input,select,textarea')].map(node => [node.id, node.value, node.checked]));
    const markDetailDraft = kind => { detailDirty = true; detailDrafts.add(kind); };
    const otherDrafts = kind => editDirty || briefDirty || sessionDirty || messageDirty || [...detailDrafts].some(value => value !== kind);
    const el = (tag, cls = '', text) => { const node = document.createElement(tag); node.className = cls; if (text !== undefined) node.textContent = text; return node; };
    const id = (node, name) => { node.id = name; return node; };
    const btn = (text, fn, cls = 'button secondary') => { const node = el('button', cls, text); node.type = 'button'; node.addEventListener('click', fn); return node; };
    const option = (select, value, text) => { const node = el('option', '', text); node.value = value; select.append(node); return node; };
    const field = (text, control) => { const node = el('label', 'field', text); node.append(control); return node; };
    const when = value => { const time = Date.parse(value); return Number.isFinite(time) ? new Date(time).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '未上报'; };
    const failureReason = error => ({ item_changed: '事项已被其他窗口更新', agent_run_conflict: 'Agent 已领取或正在等待审核，不能改派', review_already_submitted: 'Agent 已提交审核，请读取最新材料', run_not_found: '本次运行已结束或不可用，请读取最新状态',
      automation_managed_item: '这件事正在任务流水线中处理，请回到原事项查看进度',
      execution_managed_run: '执行仍在运行或清理尚未核验，请先在运行页核对；只有结果未知且清理已核验的执行可人工释放', execution_link_conflict: '执行关联不一致，无法释放；请核对最新运行记录',
      project_busy: '同一项目目录还有任务运行或等待审批，请处理完后再点击执行', capacity_busy: '运行名额已满，请等其他任务结束后再点击执行',
      project_required: '请先为待办选择项目，Agent 需要明确的执行目录', execution_unavailable: '执行服务尚未就绪，请核对服务状态' }[error.reason] || error.message);
    const canExecute = agent => agent?.enabled && ['dsh', 'codex'].includes(agent.adapter)
      && !Object.keys(agent.connection || {}).length && (!agent.command || agent.command === agent.adapter);
    const canAssign = (agent, projectId) => agent?.enabled && (!agent.project_ids?.length || agent.project_ids.includes(projectId));
    async function executeTask(item) {
      const base = '/api/workspace/tasks/' + encodeURIComponent(item.id);
      let loaded = await fetchJson(base + '/brief');
      if (!loaded.brief.request_text?.trim()) loaded = await postJson(base + '/brief', {
        expected_revision: loaded.brief.revision, request_text: item.title,
        acceptance_text: '', constraints_text: '', references: [],
        execution_directory_id: loaded.brief.execution_directory_id || null
      });
      const body = { agent_id: item.assigned_agent_id, directory_id: loaded.brief.execution_directory_id || null, delivery_mode: 'auto' };
      const preview = await postJson(base + '/dispatch-preview', body);
      const saved = await postJson(base + '/dispatch', { ...body, expected_brief_revision: loaded.brief.revision,
        preview_sha256: preview.brief_sha256, confirmed: true });
      const route = '/api/workspace/dispatches/' + encodeURIComponent(saved.dispatch.id);
      const context = await fetchJson(route + '/execution-context');
      if (!context?.context_hash) throw new Error('执行上下文未就绪，请在详情核对交接记录。');
      await postJson(route + '/execute', { context_hash: context.context_hash, confirmed: true });
    }
    const title = el('h2', '', 'Agent 工作台');
    const actions = el('div', 'form-actions');
    const addAgent = btn('＋ 添加 Agent', onRegister), addProject = btn('＋ 添加项目文件夹', onAddProject);
    const refresh = btn('刷新工作台', () => load());
    const addTodo = btn('＋ 新建待办', () => openNew(), 'button primary');
    addTodo.dataset.action = 'create-item'; refresh.dataset.action = 'refresh-items';
    actions.append(addTodo, addAgent, addProject, refresh);
    const management = el('a', 'button secondary', '事项管理'); management.href = '#tasks'; actions.append(management);
    management.dataset.action = 'manage-items';
    const header = el('div', 'section-heading'); header.append(title, actions);
    const status = id(el('p', 'section-note', '正在读取工作台…'), 'ab-status'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    const agentStrip = id(el('div', 'agent-presence'), 'ab-agents');
    const project = id(el('select'), 'ab-project'); option(project, '', '全部项目');
    const navigation = id(el('nav', 'project-tabs'), 'ab-project-tabs'); navigation.setAttribute('aria-label', '项目内容');
    project.addEventListener('change', () => { if (onProject) onProject(project.value); else setProject(project.value); });
    const groups = id(el('div', 'agent-board-groups'), 'ab-groups');
    const detail = id(el('dialog', 'agent-task-detail'), 'ab-detail'); detail.setAttribute('aria-label', '任务进度与人工审核');
    const detailBody = id(el('fieldset'), 'ab-detail-body');
    detail.addEventListener('cancel', event => { event.preventDefault(); if (!event.isComposing && event.keyCode !== 229) void requestCloseDetail(); });
    async function requestCloseDetail() {
      if (writing || disposed || !active) return false;
      const version = detailsRequest, draft = detailDraftKey();
      if (hasDraft() && !await confirmAgentChange(detail, '尚有未提交内容，关闭并放弃本次编辑？', feedback)) return false;
      if (writing || disposed || !active || version !== detailsRequest || draft !== detailDraftKey() || window.CERemoteContext?.active === false) return false;
      detailsRequest++; detail.close(); editDirty = detailDirty = briefDirty = sessionDirty = messageDirty = false; detailDrafts.clear(); return true;
    }
    const projectScope = field('项目范围', project);
    const sandboxActions = el('div', 'form-actions');
    root.replaceChildren(header, status, agentStrip, projectScope, navigation, sandboxActions, groups, detail);
    const scopeChoice = window.WorkspaceAgents.attachCollectionChoice(project, '项目范围');
    function setWriting(value) {
      writing = value;
      // The ancestor owns the temporary write lock; child forms keep their own loading and permission state.
      detailBody.disabled = value;
    }
    function feedback(text, failed = false) {
      const node = detail.querySelector('#ab-feedback'); if (node) { node.textContent = text; node.classList.toggle('error', failed); }
    }
    const isAttentionItem = item => item.state !== 'done' && (['review', 'blocked'].includes(item.state)
      || ['waiting_user', 'waiting_review', 'blocked', 'failed'].includes(item.assignment_state));
    function chosenItems() { return items.filter(item => (unified && itemFilter === 'all' && selectedProject !== '__global__' || !selectedProject || (selectedProject === '__global__' ? !item.project_id : item.project_id === selectedProject))
      && (itemFilter === 'review' ? item.state === 'review' : itemFilter !== 'attention' || isAttentionItem(item))); }
    function renderAgents() {
      agentStrip.replaceChildren();
      if (!registryAvailable) { agentStrip.append(el('p', 'section-note', 'Agent 注册表不可用，暂不能分配。')); return; }
      if (!agents.length) { agentStrip.append(el('p', 'empty-state', '还没有注册 Agent，可从上方添加。')); return; }
      for (const agent of agents) {
        const age = now() - Date.parse(agent.last_seen_at);
        const presence = !agent.enabled ? '已禁用' : agent.online === true && Number.isFinite(age) && age >= 0 && age < 60000 ? '在线' : agent.last_seen_at ? '离线 / 心跳过期' : '尚无心跳';
        const card = el('div', 'agent-presence-card'); card.append(el('strong', '', agent.name), el('span', 'badge', presence), el('small', '', `最近心跳：${when(agent.last_seen_at)}`)); agentStrip.append(card);
      }
    }
    function render() {
      const focused = root.getRootNode?.()?.activeElement || document.activeElement;
      const focusedTask = focused?.dataset?.taskId;
      renderAgents();
      const inProject = Boolean(selectedProject && selectedProject !== '__global__');
      addAgent.hidden = addProject.hidden = agentStrip.hidden = unified || inProject;
      projectScope.hidden = unified || inProject; management.hidden = unified;
      refresh.hidden = unified && !loadFailed;
      sandboxActions.replaceChildren();
      const chosenProject = projects.find(item => item.id === selectedProject);
      if (inProject && chosenProject && sandboxButton) {
        const control = sandboxButton(chosenProject);
        if (control) sandboxActions.append(control);
      }
      management.href = itemsHref ? itemsHref(selectedProject) : inProject ? `#project/${encodeURIComponent(selectedProject)}/manage` : '#tasks';
      management.textContent = inProject ? '本项目事项管理' : '事项管理';
      refresh.textContent = inProject ? '刷新项目' : '刷新工作台';
      status.hidden = unified && complete && !loadFailed;
      if (complete) status.textContent = unified ? '' : (inProject || unified ? `${chosenItems().length} 项事项` : `已读取 ${chosenItems().length} 项 · 分配后由外部 Agent 领取；完成须人工审核。`) + (registryAvailable || unified ? '' : ' Agent 注册表读取失败。');
      const selection = selectedProject; project.replaceChildren(); option(project, '', '全部项目'); option(project, '__global__', '全局事项');
      for (const p of projects) option(project, p.id, p.name); project.value = selection; project.ceCollectionChoice?.refresh({ preserveMissing: true });
      title.textContent = selectedProject === '__global__' ? '全局事项' : selectedProject ? `${projects.find(p => p.id === selectedProject)?.name || '当前项目'} · Agent 工作台` : 'Agent 工作台';
      navigation.replaceChildren(); navigation.hidden = !selectedProject || selectedProject === '__global__';
      if (!navigation.hidden) for (const [tab, label] of [['tasks', '全部事项'], ['attention', '待处理'], ['sessions', '会话'], ['monitor', '协作监控']]) {
        const link = el('a', 'project-tab', label); link.href = tab === 'tasks' && itemsHref ? itemsHref(selectedProject) : `#project/${encodeURIComponent(selectedProject)}/${tab}`;
        if (tab === (itemFilter === 'attention' ? 'attention' : 'tasks')) link.setAttribute('aria-current', 'page'); navigation.append(link);
      }
      const nextGroupsKey = JSON.stringify([selectedProject, itemFilter, complete, registryAvailable,
        chosenItems().map(item => [item.id, item.title, item.project_id, item.state, item.assigned_agent_id, item.assignment_state, item.connection_state]),
        projects.map(item => [item.id, item.name]), agents.map(item => [item.id, item.name])]);
      if (groupsKey === nextGroupsKey) return;
      groupsKey = nextGroupsKey;
      if (unified) { renderBusinessGroups(focusedTask, focused?.dataset?.boardFocus); return; }
      const groupLabels = unified ? { todo: '待办', doing: '进行中', blocked: '阻塞', review: '待验收', done: '已完成' } : labels;
      const grouped = unified ? Object.fromEntries(Object.keys(groupLabels).map(key => [key, chosenItems().filter(item => item.state === key)])) : groupItems(chosenItems()); groups.replaceChildren();
      for (const [key, rows] of Object.entries(grouped)) {
        if (!unified && itemFilter === 'attention' && !['waiting_user', 'waiting_review', 'blocked', 'failed'].includes(key)) continue;
        if (!unified && itemFilter === 'review' && key !== 'waiting_review') continue;
        if (inProject && complete && !rows.length) continue;
        if ((key === 'blocked' || key === 'failed') && !rows.length) continue;
        const section = el('section', `agent-task-group group-${key}`); section.setAttribute('aria-label', groupLabels[key]);
        section.append(el('h3', '', `${groupLabels[key]} · ${complete ? rows.length : '—'}`));
        if (!rows.length) section.append(el('p', 'section-note', complete ? '暂无事项' : '尚未完整读取'));
        for (const item of rows) {
          const card = el('article', 'agent-task-card');
          const openButton = btn(item.title, () => open(item), 'agent-task-title');
          openButton.dataset.taskId = item.id;
          const p = projects.find(row => row.id === item.project_id), agent = agents.find(row => row.id === item.assigned_agent_id);
          const assignee = agent?.name || (item.assigned_agent_id ? '原 Agent 不可用' : '未分配 Agent');
          const caption = unified ? inProject ? '' : p?.name || '全局事项' : inProject ? item.assigned_agent_id ? assignee : '' : `${p?.name || (item.project_id ? '项目未登记' : '全局事项')} · ${assignee}`;
          card.append(openButton);
          if (caption) card.append(el('p', 'section-note', caption));
          card.append(el('span', 'badge', (unified ? groupLabels : states)[item.state] || '状态未知'));
          if (key === 'assigned') card.append(el('p', 'section-note', !item.project_id ? '尚未派发：打开详情选择项目并执行' : '已分配，尚未确认接收；打开详情核对派发与执行'));
          if (key === 'waiting_user') card.append(el('p', 'section-note', 'Agent 正在等待你的授权、输入或决定'));
          if (item.connection_state === 'unknown' && ['running', 'waiting_user', 'blocked'].includes(key)) card.append(el('p', 'section-note', '最近联系未知 · 运行占用保留'));
          section.append(card);
        }
        groups.append(section);
      }
      if (inProject && complete && !chosenItems().length) groups.append(el('p', 'empty-state', itemFilter === 'review' ? '没有待验收事项' : itemFilter === 'attention' ? '没有待处理事项' : '还没有事项，点击“新建待办”开始记录。'));
      if (focusedTask) [...groups.querySelectorAll('button')].find(node => node.dataset.taskId === focusedTask)?.focus({ preventScroll: true });
    }
    function renderBusinessGroups(focusedTask, focusedControl) {
      for (const panel of groups.querySelectorAll('details')) expandedPanels.set(panel.dataset.panelKey, panel.open);
      groups.replaceChildren(); groups.dataset.businessGroups = 'true';
      const rows = chosenItems();
      const inProject = selectedProject && selectedProject !== '__global__' && itemFilter !== 'all';
      const scopes = inProject ? [{ id: selectedProject, rows }] : selectedProject === '__global__'
        ? [{ id: '', rows }]
        : [...projects.map(project => ({ id: project.id, rows: rows.filter(item => item.project_id === project.id) })),
          ...(!rows.some(item => !item.project_id) ? [] : [{ id: '', rows: rows.filter(item => !item.project_id) }])];
      function panel(key, label, initiallyOpen) {
        const node = el('details', 'agent-project-group'), summary = el('summary', '', label);
        node.dataset.panelKey = key; summary.dataset.boardFocus = key;
        node.open = expandedPanels.get(key) ?? initiallyOpen;
        node.addEventListener('toggle', () => expandedPanels.set(key, node.open));
        node.append(summary); return node;
      }
      function card(item) {
        const node = el('article', 'agent-task-card'); node.dataset.state = item.state;
        const button = btn(item.title, () => open(item), 'agent-task-title'); button.dataset.taskId = item.id;
        node.append(button, el('span', 'badge', item.state === 'review' ? '待验收' : states[item.state] || `状态未知：${item.state || '未提供'}`));
        const attention = { waiting_user: '等你处理', waiting_review: '等你处理', blocked: '执行阻塞', failed: '执行失败' }[item.assignment_state];
        if (attention && isAttentionItem(item)) node.append(el('span', 'badge agent-task-attention', attention));
        return node;
      }
      for (const scope of scopes) {
        const project = projects.find(project => project.id === scope.id);
        const attention = scope.rows.filter(isAttentionItem).length;
        const counts = [['待推进', ['todo', 'blocked']], ['进行中', ['doing']], ['待验收', ['review']]]
          .map(([label, states]) => `${label} ${complete ? scope.rows.filter(item => states.includes(item.state)).length : '—'}`).join(' / ');
        const container = inProject ? el('section', 'agent-project-board') : panel('project:' + scope.id, '', true);
        if (!inProject) {
          const summary = container.children[0];
          summary.append(el('strong', '', project?.name || '未归属项目'));
          if (attention) summary.append(el('span', 'agent-project-attention', `需处理 ${complete ? attention : '—'}`));
          summary.append(el('span', 'agent-project-stats', counts));
        }
        if (scope.id) {
          const actions = el('div', 'agent-project-actions');
          for (const [tab, text] of [['monitor', '进展记录'], ['workspace', '进入开发']]) {
            const link = el('a', 'button secondary', text); link.href = `#project/${encodeURIComponent(scope.id)}/${tab}`;
            link.dataset.boardFocus = scope.id + ':' + tab; actions.append(link);
          }
          if (!inProject) {
            const create = btn('＋ 新建待办', () => openNew(scope.id)); create.dataset.boardFocus = scope.id + ':new';
            actions.append(create);
          }
          container.append(actions);
        }
        const columns = el('div', 'agent-task-columns');
        for (const [key, label, matches] of [
          ['todo', '待推进', item => ['todo', 'blocked'].includes(item.state)],
          ['doing', '进行中', item => item.state === 'doing'],
          ['review', '待验收', item => item.state === 'review']
        ]) {
          const matching = scope.rows.filter(matches), column = el('section', 'agent-task-group group-' + key);
          column.setAttribute('aria-label', label); column.append(el('h3', '', `${label} · ${complete ? matching.length : '—'}`));
          if (!matching.length) column.append(el('p', 'section-note', complete ? '暂无事项' : '尚未完整读取'));
          for (const item of matching) column.append(card(item));
          columns.append(column);
        }
        container.append(columns);
        const unknown = scope.rows.filter(item => !Object.hasOwn(states, item.state));
        if (unknown.length) {
          const other = el('section', 'agent-task-group group-unknown'); other.append(el('h3', '', `其他状态 · ${unknown.length}`));
          for (const item of unknown) other.append(card(item));
          container.append(other);
        }
        const completed = scope.rows.filter(item => item.state === 'done');
        if (completed.length) {
          const history = panel('history:' + scope.id, `已完成 · ${completed.length}`, false);
          history.className = 'agent-task-history';
          for (const item of completed) history.append(card(item));
          container.append(history);
        }
        groups.append(container);
      }
      if (!scopes.length) groups.append(el('p', 'empty-state', '尚无项目，可先添加项目再记录事项。'));
      if (focusedTask) [...groups.querySelectorAll('button')].find(node => node.dataset.taskId === focusedTask)?.focus({ preventScroll: true });
      else if (focusedControl) ['summary', 'button', 'a'].flatMap(tag => [...groups.querySelectorAll(tag)])
        .find(node => node.dataset.boardFocus === focusedControl)?.focus({ preventScroll: true });
    }
    async function readItems() {
      let offset = 0, revision = null, result = [];
      while (true) {
        const query = new URLSearchParams({ limit: '100' });
        if (offset) { query.set('offset', String(offset)); query.set('list_revision', String(revision)); }
        const page = await fetchJson('/api/workspace/items?' + query);
        if (!Array.isArray(page.items) || !Number.isSafeInteger(page.total) || page.total < 0 || !Number.isSafeInteger(page.list_revision)) throw new Error('事项列表格式不完整');
        if (revision !== null && revision !== page.list_revision) throw new Error('事项列表已变化，请重新刷新');
        revision = page.list_revision; result.push(...page.items); offset += page.items.length;
        if (offset >= page.total) return result;
        if (!page.items.length) throw new Error('事项列表未完整读取');
      }
    }
    function update(value, available = true) {
      if (disposed) return;
      registryAvailable = available;
      if (available) agents = value.agents;
      projects = value.workspace.projects.items.filter(p => !p.archived);
      const visible = new Set(projects.map(p => p.id));
      items = [...new Map(value.items.filter(item => !item.project_id || visible.has(item.project_id)).map(item => [item.id, item])).values()];
      complete = true; loaded = true; loadFailed = false;
      render();
    }
    function unavailable() {
      if (disposed) return;
      request++;
      complete = false; loadFailed = true; render();
      status.textContent = '工作台读取失败或未读完整。保留上次记录，数量暂不可确认，请刷新重试。';
    }
    async function load() {
      if (disposed || !active) return;
      if (onRefresh) return onRefresh();
      const current = ++request; complete = false; loadFailed = false; status.textContent = loaded ? '正在更新，暂保留上次记录…' : '正在读取工作台…'; render();
      const results = await Promise.allSettled([fetchJson('/api/workspace'), fetchJson('/api/workspace/agents'), readItems()]);
      if (disposed || !active || current !== request) return;
      registryAvailable = results[1].status === 'fulfilled';
      if (registryAvailable) agents = results[1].value.items || [];
      if (results[0].status === 'fulfilled' && results[0].value.projects?.status === 'available' && results[2].status === 'fulfilled') {
        update({ workspace: results[0].value, agents, items: results[2].value }, registryAvailable);
      } else { loadFailed = true; status.textContent = '工作台读取失败或未读完整。保留上次记录，数量暂不可确认，请刷新重试。'; }
      render();
      await inspectApprovals(current);
    }
    async function inspectApprovals(current) {
      if (active && !disposed && !root.hidden && !document.hidden && complete && window.WorkspaceExecution?.createTaskApprovals && !detail.open && !writing && !hasDraft()
          && chosenItems().some(item => item.assignment_state === 'waiting_user')) {
        try {
          const listing = await fetchJson('/api/workspace/execution');
          if (!active || root.hidden || disposed || current !== request || detail.open || writing || hasDraft()) return;
          for (const execution of listing.active || []) {
            const task = chosenItems().find(item => item.id === execution.task_id);
            if (!task || execution.state !== 'waiting_approval') continue;
            const pending = await fetchJson('/api/workspace/execution/runs/' + encodeURIComponent(execution.id) + '?after=0');
            if (!active || root.hidden || disposed || current !== request || detail.open || writing || hasDraft()) return;
            if (!chosenItems().some(item => item.id === task.id)) continue;
            if (pending.run?.id !== execution.id || pending.run?.task_id !== task.id) continue;
            const ids = (pending.approvals || []).filter(row => row.status === 'pending').map(row => row.id).sort();
            const key = execution.id + ':' + ids.join(',');
            if (!ids.length || shownApprovals.has(key)) continue;
            shownApprovals.add(key); await open(task); break;
          }
        } catch { /* A failed notification never changes a task or approves a tool. */ }
      }
    }
    function setProject(value, filter = 'all') {
      const nextFilter = filter === true ? 'attention' : ['review', 'attention'].includes(filter) ? filter : 'all';
      if (selectedProject === value && itemFilter === nextFilter) return;
      selectedProject = value || ''; itemFilter = nextFilter; project.value = selectedProject; project.ceCollectionChoice?.refresh(); render();
      if (complete) void inspectApprovals(++request);
    }
    function showDetail() {
      for (const [name, label] of [['ab-new-project','所属项目'],['ab-new-agent','Agent'],['ab-assignee','已注册且启用的 Agent'],['ab-start-project','本次执行所属项目'],['ab-edit-project','所属项目']]) {
        const select = detail.querySelector('#' + name); if (select) window.WorkspaceAgents.attachCollectionChoice(select, label);
      }
      if (!detail.open) { if (typeof detail.showModal === 'function') detail.showModal(); else if (typeof detail.show === 'function') detail.show(); }
    }
    function detailHeader(item) {
      approvalPanel?.dispose(); approvalPanel = null;
      window.WorkspaceAgents.disposeCollectionChoices(detail);
      detail.replaceChildren(); detailBody.replaceChildren(); detailBody.disabled = writing;
      const close = btn('关闭详情', requestCloseDetail);
      const tools = el('div', 'form-actions');
      if (item.id) tools.append(btn('刷新', () => { if (hasDraft()) feedback('有未提交内容，请保留或放弃草稿后再刷新详情。'); else void open(item, true); }));
      tools.append(close);
      const heading = el('div', 'section-heading'); heading.append(el('h2', '', item.title), tools); detail.append(heading);
      const note = id(el('p', 'feedback'), 'ab-feedback'); note.setAttribute('role', 'status'); note.setAttribute('aria-live', 'polite'); detail.append(note, detailBody);
    }
    function openMinimalNew(projectId) {
      if (writing) return;
      if (detail.open && hasDraft()) { feedback('已有未提交草稿，请先保存或关闭后再新建。', true); return; }
      editDirty = detailDirty = briefDirty = sessionDirty = messageDirty = false; detailDrafts.clear(); detailsRequest++;
      detailHeader({ title: '新建事项' });
      const targetProject = projectId || (selectedProject && selectedProject !== '__global__' ? selectedProject : null);
      const form = el('form'), fields = el('fieldset'), name = id(el('textarea'), 'ab-new-title');
      name.required = true; name.maxLength = 4000; name.rows = 3;
      const owner = id(el('select'), 'ab-new-project'); owner.required = true;
      if (!targetProject) { option(owner, '', '请选择所属项目'); for (const project of projects) option(owner, project.id, project.name); }
      owner.value = targetProject || '';
      for (const control of [name, owner]) control.addEventListener('input', () => { detailDirty = true; });
      const save = el('button', 'button primary', '创建事项'); save.type = 'submit';
      fields.append(field('要做什么', name));
      if (!targetProject) fields.append(field('所属项目', owner));
      fields.append(save); form.append(fields); detailBody.append(form);
      form.addEventListener('submit', async event => {
        event.preventDefault(); if (writing) return;
        if (!name.value.trim() || [...name.value].length > 2000) { feedback('请填写事项，最多 2000 字。', true); return; }
        if (!(targetProject || owner.value)) { feedback('请选择所属项目后创建事项。', true); return; }
        setWriting(true); fields.disabled = true;
        try {
          await postJson('/api/workspace/items', { title: name.value.trim(), project_id: targetProject || owner.value, assigned_agent_id: null });
          detailDirty = false; await load(); detail.close();
        } catch (error) { feedback(`创建结果未确认：${failureReason(error)}。输入已保留，请先核对再决定是否重试。`, true); }
        finally { setWriting(false); fields.disabled = false; }
      });
      showDetail(); name.focus();
    }
    async function openNew(projectId = null) {
      if (unified) return openMinimalNew(projectId);
      if (unified && detail.open && hasDraft()) { feedback('已有未提交草稿，请先保存或关闭后再新建。', true); return; }
      if (writing || disposed || !active) return;
      const version = detailsRequest, draft = detailDraftKey(), projectAtRequest = selectedProject;
      if (detail.open && hasDraft() && !await confirmAgentChange(detail, '放弃未提交内容，新建待办？', feedback)) return;
      if (writing || disposed || !active || version !== detailsRequest || draft !== detailDraftKey() || projectAtRequest !== selectedProject || window.CERemoteContext?.active === false) return;
      editDirty = detailDirty = briefDirty = sessionDirty = messageDirty = false; detailDrafts.clear(); detailsRequest++; detailHeader({ title: '新建待办' });
      const form = el('form'), fields = el('fieldset');
      const name = id(el('textarea'), 'ab-new-title'); name.required = true; name.maxLength = 4000; name.rows = 3;
      const targetProject = projectId || (selectedProject && selectedProject !== '__global__' ? selectedProject : null);
      const owner = id(el('select'), 'ab-new-project');
      if (!targetProject) option(owner, '', unified ? '请选择所属项目' : '未归属项目的事项');
      owner.required = unified;
      for (const p of projects.filter(row => !targetProject || row.id === targetProject)) option(owner, p.id, p.name);
      owner.value = targetProject || ''; owner.disabled = Boolean(targetProject);
      const agent = id(el('select'), 'ab-new-agent');
      agent.disabled = !registryAvailable;
      const execute = id(el('input'), 'ab-new-execute'); execute.type = 'checkbox'; execute.checked = false;
      const executionNote = el('p', 'section-note');
      function syncExecute() {
        const selected = agents.find(row => row.id === agent.value);
        const invalid = agent.value && !canAssign(selected, targetProject || owner.value || null);
        execute.disabled = invalid || !canExecute(selected);
        executionNote.textContent = invalid ? '所选 Agent 无权访问当前项目；请重新选择或明确取消分配。'
          : execute.disabled ? '选择 DSH / Codex 后可创建并执行。'
          : !(targetProject || owner.value) ? '立即执行需要选择所属项目；若只想登记全局待办，请取消勾选立即执行。'
          : `创建后在项目目录启动 ${selected.name}；权限：${selected.permission || 'workspace-write'}，网络：${selected.network || 'denied'}，工具审批：${selected.approval || 'request_user'}。结果等待你审核。`;
      }
      function renderAgents() {
        const previous = agent.value;
        const available = agents.filter(row => canAssign(row, targetProject || owner.value || null));
        agent.replaceChildren(); option(agent, '', '暂不分配 Agent');
        for (const row of available) option(agent, row.id, row.name);
        if (previous && !available.some(row => row.id === previous)) option(agent, previous, '原选择无权访问当前项目，请重新选择或取消分配').disabled = true;
        agent.value = previous; agent.ceCollectionChoice?.refresh();
        syncExecute();
      }
      agent.addEventListener('change', syncExecute); owner.addEventListener('change', renderAgents); renderAgents();
      for (const control of [name, owner, agent, execute]) control.addEventListener('input', () => { detailDirty = true; });
      const save = el('button', 'button primary', '创建待办'); save.type = 'submit';
      const execution = id(el('details', 'agent-detail-options'), 'ab-new-execution-options');
      execution.append(el('summary', '', unified ? '外部执行器（高级）' : '交给 Agent 执行（可选）'), field('Agent', agent), field('创建后立即执行', execute), executionNote);
      const ownerField = field('所属项目', owner); ownerField.hidden = Boolean(targetProject);
      fields.append(field('要做什么', name), ownerField, execution, save); form.append(fields); detailBody.append(form);
      form.addEventListener('submit', async event => {
        event.preventDefault(); if (writing) return;
        if (!name.value.trim() || [...name.value].length > 2000) { feedback('请填写待办，最多 2000 字。', true); return; }
        if (unified && !(targetProject || owner.value)) { feedback('请选择所属项目后创建待办。', true); return; }
        if (agent.value && !agents.some(row => row.id === agent.value && canAssign(row, targetProject || owner.value || null))) { feedback('所选 Agent 无权访问当前项目；请重新选择或明确取消分配。', true); return; }
        if (execute.checked && !execute.disabled && !(targetProject || owner.value)) { feedback('请选择所属项目再执行；或取消勾选立即执行，仅保存全局待办。', true); return; }
        setWriting(true); fields.disabled = true;
        try {
          const saved = await postJson('/api/workspace/items', { title: name.value.trim(), project_id: targetProject || owner.value || null, assigned_agent_id: agent.value || null });
          detailDirty = false;
          if (execute.checked && !execute.disabled) {
            try { await executeTask(saved.item); }
            catch (error) { await load(); await open(saved.item, true); feedback(`待办已创建，执行尚未确认：${failureReason(error)}。请核对交接历史与进度，不要重复创建。`, true); return; }
          }
          await load(); detail.close();
        } catch (error) { feedback(`创建结果未确认：${failureReason(error)}。输入已保留，请先刷新核对是否创建成功，再决定是否重试。`, true); }
        finally { setWriting(false); fields.disabled = false; }
      }); showDetail(); name.focus();
    }
    function renderDetail(data, failure = '') {
      const item = data.item || selected; selected = item; detailHeader(item);
      const run = data.run || null;
      detailBody.append(el('span', 'badge agent-detail-state', unified && item.state === 'review' ? '待验收' : states[item.state] || '状态未知'));
      if (failure) detailBody.append(el('p', 'feedback error', failure));
      const active = run && ['claimed', 'running', 'waiting_review'].includes(run.status) || ['running', 'waiting_user', 'waiting_review'].includes(item.assignment_state);
      const unverified = !!(failure && item.assigned_agent_id);
      renderEditor(item, Boolean(active || failure || item.state === 'review'));
      if (unified && item.id && item.project_id && item.origin === 'task' && !active && !failure && !['review', 'done'].includes(item.state)) {
        const start = id(btn('开始开发', () => {
          if (writing || hasDraft()) { feedback('请先保存或放弃当前草稿，再在工作区开始。', true); return; }
          const event = new CustomEvent('platform-start-task-agent', { cancelable: true, detail: { projectId: item.project_id, taskId: item.id } });
          detail.close();
          if (window.dispatchEvent(event)) { showDetail(); feedback('工作区尚未连接，请先打开开发区。', true); }
        }, 'button primary'), 'ab-native-start');
        detailBody.append(start);
      }
      const options = id(el('details', 'agent-detail-options'), 'ab-execution-options');
      if (!unified) {
        options.append(el('summary', '', unified ? '更多选项' : '执行与关联'));
        const assignment = el('section', 'agent-detail-section'); assignment.append(el('h3', '', '分配 Agent'));
        const select = id(el('select'), 'ab-assignee'); option(select, '', '暂不分配');
        for (const agent of agents.filter(row => canAssign(row, item.project_id))) option(select, agent.id, agent.name);
        if (item.assigned_agent_id && !agents.some(row => row.id === item.assigned_agent_id && canAssign(row, item.project_id))) {
          const original = agents.find(row => row.id === item.assigned_agent_id);
          option(select, item.assigned_agent_id, original?.enabled ? '原 Agent 无权访问当前项目（授权范围已变化）' : '原 Agent 已禁用或移除').disabled = true;
        }
        select.value = item.assigned_agent_id || '';
        select.disabled = !registryAvailable || !!active || unverified || item.state === 'done';
        const assign = id(btn('确认分配', async () => {
          const value = select.value || null;
          if (writing || select.disabled || value === (item.assigned_agent_id || null)) return;
          if (value && !agents.some(row => row.id === value && canAssign(row, item.project_id))) { feedback('所选 Agent 无权访问当前项目；请重新选择或明确取消分配。', true); return; }
          if (otherDrafts('assignment')) { feedback('请先保存或放弃其他草稿，再修改分配。'); return; }
          setWriting(true); assign.disabled = true; select.disabled = true;
          try {
            const saved = await postJson('/api/workspace/items/update', { id: item.id, expected_revision: item.revision, changes: { assigned_agent_id: value } });
            detailDirty = false; detailDrafts.clear(); feedback('分配已保存，等待外部 Agent 领取。'); await load(); await open(saved.item, true);
          } catch (error) { feedback(`分配未确认：${failureReason(error)}。选择已保留，请刷新核对版本后再提交。`, true); }
          finally { setWriting(false); assign.disabled = false; select.disabled = !registryAvailable || !!active || unverified || item.state === 'done'; }
        }), 'ab-assign'); assign.disabled = select.disabled;
        select.addEventListener('change', () => { markDetailDraft('assignment'); });
        assignment.append(field('已注册且启用的 Agent', select), assign, el('p', 'section-note', active ? '当前有活跃运行，暂不能改派。' : unverified ? '运行详情无法核对，暂不能改派。' : '分配后，需由外部 Agent 领取或手动启动。')); options.append(assignment);
        if (!active && !unverified && !['review', 'done'].includes(item.state) && canExecute(agents.find(row => row.id === item.assigned_agent_id))) {
          const launch = el('section', 'agent-detail-section'); launch.append(el('h3', '', '交给 Agent 执行'));
          const owner = id(el('select'), 'ab-start-project'); option(owner, '', '选择本次执行所属项目');
          for (const p of projects) option(owner, p.id, p.name);
          owner.value = item.project_id || ''; owner.disabled = Boolean(item.project_id);
          const start = id(btn('执行此待办', async () => {
            if (writing) return;
            if (hasDraft()) { feedback('请先保存或放弃当前草稿，再执行待办。', true); return; }
            if (!owner.value) { feedback('请选择所属项目，Agent 才能取得明确的执行目录。', true); return; }
            setWriting(true); start.disabled = true; owner.disabled = true;
            let currentItem = item;
            try {
              if (!item.project_id) currentItem = (await postJson('/api/workspace/items/update', {
                id: item.id, expected_revision: item.revision, changes: { project_id: owner.value }
              })).item;
              await executeTask(currentItem); await load(); await open(currentItem, true);
            } catch (error) {
              await load(); await open(currentItem, true);
              feedback(`待办已保存，执行尚未确认：${failureReason(error)}。请核对交接历史与进度；已有快照会复用，不需要重建待办。`, true);
            } finally { setWriting(false); start.disabled = false; owner.disabled = Boolean(currentItem.project_id); }
          }), 'ab-start-execution');
          launch.append(el('p', 'section-note', '已分配不代表已经派发。此按钮会将当前需求交给所选 Agent；完成后仍需你审核。'), field('执行所属项目', owner), start);
          options.append(launch);
        }
      }
      const progress = el('section', 'agent-detail-section'); progress.append(el('h3', '', '执行进度'));
      const events = Array.isArray(data.events) ? data.events : [];
      const reports = events.filter(e => (e.kind === 'progress' || e.kind === 'blocked') && (!run?.id || e.run_id === run.id));
      const last = reports.at(-1), payload = last?.payload || last?.payload_json;
      let report = typeof payload === 'object' && payload ? payload : {};
      if (typeof payload === 'string') { try { report = JSON.parse(payload); } catch { report = {}; } }
      const percent = typeof report.percent === 'number' && Number.isFinite(report.percent) && report.percent >= 0 && report.percent <= 100 ? report.percent : null;
      const runLabels = { claimed: '已领取', running: '运行中', waiting_review: '等待人工审核', changes_requested: '等待修改', completed: '已通过审核', failed: '失败', cancelled: '已取消' };
      const stageLabels = { analyzing: '分析', implementing: '实现', testing: '测试', blocked: '阻塞', waiting_user: '等待你处理' };
      progress.append(el('p', '', `运行状态：${runLabels[run?.status] || run?.status || '未上报'}${report.stage ? ' · 阶段：' + (stageLabels[report.stage] || report.stage) : ''} · 进度：${percent === null ? '未上报' : percent + '%'}`));
      if (percent !== null) { const meter = el('progress'); meter.max = 100; meter.value = percent; meter.setAttribute('aria-label', 'Agent 自报进度'); progress.append(meter); }
      const contact = data.last_contact_at ?? run?.heartbeat_at;
      const contactAge = now() - Date.parse(contact);
      const contactUnknown = run && ['claimed', 'running'].includes(run.status) && (data.connection_state === 'unknown' || !data.connection_state && (!Number.isFinite(contactAge) || contactAge < 0 || contactAge >= 60000));
      if (contact) progress.append(el('p', 'section-note', `最近更新：${when(contact)}`));
      if (contactUnknown) progress.append(el('p', 'feedback agent-contact-unknown', '最近没有新的运行消息，连接情况未知；运行和任务占用保留，不代表工具已停止或任务失败。'));
      if (report.message) progress.append(el('p', 'agent-report-text', report.message));
      if (run) detailBody.append(progress);
      if (active && report.stage === 'waiting_user') {
        const waiting = id(el('section', 'agent-detail-section'), 'ab-waiting-user');
        const kinds = { tool_authorization: '等待工具授权', user_input: '等待你输入', external_approval: '等待外部批准', unknown: '等待事项未分类' };
        waiting.append(el('h3', '', kinds[report.wait_kind] || '等待你处理'), el('p', 'agent-report-text', report.message || 'Agent 未说明正在等待什么。'));
        if (report.request_id) waiting.append(el('p', 'agent-report-text', `外部请求编号：${report.request_id}`));
        waiting.append(el('p', 'section-note', `请求上报时间：${when(last?.created_at)}`));
        if (report.agent_hint) waiting.append(el('p', 'agent-report-text', `处理位置：${report.agent_hint}`));
        waiting.append(el('p', 'section-note', run?.dispatch_id && window.WorkspaceExecution?.createTaskApprovals
          ? '请在本页工具审批区核对并答复。本次工具授权与任务完成后的结果审核分别处理。'
          : '请回到对应的外部 Agent 处理此请求。这里的结果审核不能替代工具执行前的授权。'));
        detailBody.append(waiting);
      }
      if (run?.dispatch_id && window.WorkspaceExecution?.createTaskApprovals && !failure) {
        const panel = id(el('section', 'agent-detail-section'), 'ab-tool-approvals'), version = detailsRequest;
        detailBody.append(panel);
        approvalPanel = window.WorkspaceExecution.createTaskApprovals({ root: panel, taskId: item.id,
          dispatchId: run.dispatch_id, fetchJson, postJson,
          isCurrent: () => !disposed && version === detailsRequest && detail.open,
          onSettled: async () => { if (!writing && !hasDraft()) { await load(); if (version === detailsRequest && detail.open) await open(item, true); } }
        });
      }
      const evidence = Array.isArray(run?.evidence) ? run.evidence : [];
      if (run?.summary || evidence.length) {
        const output = el('section', 'agent-detail-section'); output.append(el('h3', '', 'Agent 提交内容'));
        if (run?.summary) output.append(el('p', 'agent-report-text', run.summary));
        for (const entry of evidence) output.append(el('pre', 'agent-evidence', typeof entry === 'string' ? entry : JSON.stringify(entry, null, 2)));
        detailBody.append(output);
      }
      const timeline = el('ol', 'agent-event-timeline');
      for (const event of events) { const row = el('li'); row.append(el('strong', '', event.kind || '事件'), el('small', '', when(event.created_at)), el('pre', 'agent-evidence', JSON.stringify(event.payload ?? event.payload_json ?? {}, null, 2))); timeline.append(row); }
      if (events.length) { const history = el('details', 'agent-detail-options'); history.append(el('summary', '', `活动记录 · ${events.length}`), timeline); detailBody.append(history); }
      if (Array.isArray(data.reviews) && data.reviews.length) {
        const records = el('details'); records.append(el('summary', '', `人工审核历史 · ${data.reviews.length}`));
        for (const record of data.reviews) records.append(el('p', 'agent-report-text', `${when(record.created_at)} · ${record.verdict}\n${record.reason}`));
        detailBody.append(records);
      }
      if (item.state === 'review') renderReview(item);
      if (!unified && item.origin !== 'todo' && window.WorkspaceSessionList) {
        const panel = el('section', 'agent-detail-section'); options.append(panel); const version = detailsRequest;
        const current = () => !disposed && version === detailsRequest && detail.open;
        const sessions = window.WorkspaceSessionList.create({ root: panel, taskId: item.id, agents,
          postJson, isBusy: () => writing || hasDraft(), onBusy: setWriting,
          read: () => fetchJson('/api/workspace/tasks/' + encodeURIComponent(item.id) + '/sessions'),
          isCurrent: current });
        const editor = el('section', 'agent-detail-section'); options.append(editor);
        window.WorkspaceSessionList.createEditor({ root: editor, item, agents, postJson, refresh: sessions.refresh,
          isCurrent: current, isBusy: () => writing || editDirty || detailDirty || briefDirty || messageDirty, onBusy: setWriting, onDirty: value => { sessionDirty = value; } });
      }
      if (run && ['claimed', 'running', 'waiting_review'].includes(run.status) && !failure) renderRelease(item);
      if (!unified && item.origin !== 'todo' && !failure) {
        const panel = el('section', 'agent-detail-section'); options.append(panel); const version = detailsRequest;
        window.WorkspaceTaskMessages.create({ root: panel, item, run, reviews: data.reviews || [], agents, fetchJson, postJson,
          isCurrent: () => !disposed && version === detailsRequest && detail.open, isBusy: () => writing || editDirty || detailDirty || briefDirty || sessionDirty,
          onBusy: setWriting, onDirty: value => { messageDirty = value; } });
      }
      if (!unified && item.origin !== 'todo' && !failure) {
        const panel = el('section'); options.append(panel); const version = detailsRequest;
        window.WorkspaceTaskDispatch.create({ root: panel, item, agents, active: Boolean(active), fetchJson, postJson,
          isCurrent: () => !disposed && version === detailsRequest && detail.open,
          isBusy: () => writing || editDirty || detailDirty || sessionDirty || messageDirty, onBusy: setWriting, onDirty: value => { briefDirty = value; }, onChanged: load });
      }
      if (!unified) detailBody.append(options);
      showDetail();
    }
    function renderEditor(item, locked) {
      const section = el('details', 'agent-detail-options'); section.append(el('summary', '', '编辑事项'));
      const form = el('form'), fields = el('fieldset');
      const name = id(el('textarea'), 'ab-edit-title'); name.value = item.title; name.required = true; name.rows = 2;
      const initialTitle = name.value; name.maxLength = Math.max(4000, item.title.length);
      const state = id(el('select'), 'ab-edit-state');
      for (const [value, label] of Object.entries(states)) option(state, value, label);
      state.value = item.state; state.disabled = locked;
      const owner = id(el('select'), 'ab-edit-project'); option(owner, '', '全局事项');
      for (const project of projects) option(owner, project.id, project.name);
      if (item.project_id && !projects.some(project => project.id === item.project_id)) option(owner, item.project_id, '原所属项目');
      owner.value = item.project_id || ''; owner.disabled = locked;
      const changes = () => {
        const value = {};
        if (name.value !== initialTitle) value.title = name.value;
        if (!locked && state.value !== item.state) value.state = state.value;
        if (!locked && (owner.value || null) !== (item.project_id || null)) value.project_id = owner.value || null;
        return value;
      };
      for (const control of [name, state, owner]) control.addEventListener('input', () => { editDirty = Boolean(Object.keys(changes()).length); });
      const save = id(el('button', 'button secondary', '保存修改'), 'ab-edit-save'); save.type = 'submit';
      fields.append(field('事项', name), field('状态', state), field('所属项目', owner), save); form.append(fields); section.append(form); detailBody.append(section);
      form.addEventListener('submit', async event => {
        event.preventDefault(); if (writing) return;
        if (detailDirty || briefDirty || sessionDirty || messageDirty) { feedback('请先保存或放弃其他草稿，再保存事项。', true); return; }
        const changed = changes(); if (!Object.keys(changed).length) { editDirty = false; return; }
        if (changed.title !== undefined && (!name.value.trim() || [...name.value].length > 2000)) { feedback('事项标题须为非空文字，最多 2000 字。', true); return; }
        setWriting(true); fields.disabled = true;
        try {
          const saved = await postJson('/api/workspace/items/update', { id: item.id, expected_revision: item.revision, changes: changed });
          editDirty = false; await load(); await open(saved.item, true);
        } catch (error) { feedback(`修改未确认：${failureReason(error)}。输入已保留，请核对后重试。`, true); }
        finally { setWriting(false); fields.disabled = false; }
      });
    }
    function renderRelease(item) {
      const section = el('details', 'agent-detail-section'); section.append(el('summary', '', '人工释放本次运行'));
      section.append(el('p', 'feedback error', '释放只结束工作台中的运行占用，任务将返回待办，不会终止外部 Agent 或工具。请先在原 Agent 中停止旧执行，避免重复工作。'));
      const form = el('form'), fields = el('fieldset');
      const reason = id(el('textarea'), 'ab-release-reason'); reason.required = true; reason.maxLength = 2000; reason.rows = 2;
      const confirm = id(el('input'), 'ab-release-confirm'); confirm.type = 'checkbox'; confirm.checked = false;
      const submit = id(el('button', 'button secondary', '确认释放运行占用'), 'ab-release-submit'); submit.type = 'submit';
      for (const control of [reason, confirm]) control.addEventListener('input', () => { markDetailDraft('release'); });
      fields.append(field('释放理由（必填）', reason), field('我已核对并停止外部旧执行，确认释放工作台占用', confirm), submit); form.append(fields); section.append(form); detailBody.append(section);
      form.addEventListener('submit', async event => {
        event.preventDefault(); if (writing) return;
        if (otherDrafts('release')) { feedback('请先保存或放弃其他草稿，再释放运行。'); return; }
        if (!reason.value.trim() || [...reason.value].length > 1000 || !confirm.checked) { feedback('请填写最多 1000 字的释放理由，并确认已处理外部旧执行。', true); return; }
        const version = detailsRequest, draft = detailDraftKey();
        if (!await confirmAgentChange(detail, '确认释放本次运行？任务将返回待办；这不会停止任何外部工具。', feedback)
            || writing || disposed || !active || version !== detailsRequest || draft !== detailDraftKey() || selected?.id !== item.id || window.CERemoteContext?.active === false) return;
        setWriting(true); fields.disabled = true;
        try {
          await postJson('/api/workspace/agent-tasks/' + encodeURIComponent(item.id) + '/cancel', { expected_revision: item.revision, reason: reason.value.trim() });
          detailDirty = false; detailDrafts.clear(); await load(); detail.close();
        } catch (error) { feedback(`释放结果未确认：${failureReason(error)}。理由已保留；请核对最新状态，不会自动重试。`, true); }
        finally { setWriting(false); fields.disabled = false; }
      });
    }
    function renderReview(item) {
      const form = el('form', 'agent-review-form'), fields = el('fieldset'); fields.append(el('legend', '', '验收结果'));
      const verdict = id(el('select'), 'ab-review-verdict'); option(verdict, '', '请选择审核结论'); option(verdict, 'approved', '通过 → 已完成'); option(verdict, 'changes_requested', '要求修改 → 进行中'); option(verdict, 'rejected', '拒绝 → 待办');
      const reason = id(el('textarea'), 'ab-review-reason'); reason.required = true; reason.maxLength = 4000; reason.rows = 3;
      const evidence = id(el('textarea'), 'ab-review-evidence'); evidence.rows = 2; evidence.placeholder = '人工核验证据，每行一条（可选）';
      const confirm = id(el('input'), 'ab-review-confirm'); confirm.type = 'checkbox'; confirm.checked = false;
      const resume = id(el('input'), 'ab-review-resume'); resume.type = 'checkbox'; resume.checked = false;
      resume.disabled = unified || !canExecute(agents.find(row => row.id === item.assigned_agent_id)) || !item.project_id;
      const resumeField = field('退回后立即交给原 Agent 继续执行', resume); resumeField.hidden = true;
      verdict.addEventListener('change', () => { resumeField.hidden = resume.disabled || !['changes_requested', 'rejected'].includes(verdict.value); markDetailDraft('review'); });
      for (const control of [reason, evidence, confirm, resume]) control.addEventListener('input', () => { markDetailDraft('review'); });
      const submit = id(el('button', 'button primary', '提交验收'), 'ab-review-submit'); submit.type = 'submit';
      const proof = el('details', 'agent-detail-options'); proof.append(el('summary', '', '补充证据（可选）'), field('证据说明', evidence));
      fields.append(field('结论', verdict), field('验收理由', reason), proof, ...(!unified ? [resumeField] : []), field('我已核对材料，确认上述状态变更', confirm), submit); form.append(fields);
      form.addEventListener('submit', async event => {
        event.preventDefault(); if (writing) return;
        if (otherDrafts('review')) { feedback('请先保存或放弃其他草稿，再提交人工审核。'); return; }
        if (!Object.hasOwn({ approved: 1, changes_requested: 1, rejected: 1 }, verdict.value) || !reason.value.trim() || !confirm.checked) { feedback('请选择结论、填写核验理由，并明确勾选确认。', true); return; }
        const proof = evidence.value.split(/\r?\n/).filter(row => row.trim());
        if (proof.length > 20 || proof.some(row => [...row].length > 2048) || [...reason.value].length > 2000) { feedback('理由最多 2000 字，证据最多 20 条且每条不超过 2048 字。', true); return; }
        setWriting(true); fields.disabled = true;
        try {
          const saved = await postJson('/api/workspace/reviews', { task_id: item.id, expected_revision: item.revision, verdict: verdict.value, reason: reason.value, evidence: proof, confirmed: true });
          detailDirty = false; detailDrafts.clear();
          if (verdict.value !== 'approved' && resume.checked && !resume.disabled) {
            try { await executeTask(saved.item); }
            catch (error) { await load(); await open(saved.item, true); feedback(`驳回理由已保存，后续执行尚未确认：${failureReason(error)}。请核对交接历史与进度，不要重复提交审核。`, true); return; }
          }
          await load(); detail.close();
        } catch (error) {
          if (error.reason === 'automation_managed_item') {
            feedback('未提交验收。请在任务流水线核对本版交付。当前事项和草稿已保留。', true);
          } else {
            feedback(`审核结果未确认，${failureReason(error)}。草稿已保留，请核对最新状态后重新打开详情。不会自动重发。`, true);
          }
        }
        finally { setWriting(false); fields.disabled = false; }
      }); detailBody.append(form);
    }
    async function open(item, replace = false) {
      if (disposed || !active) return;
      if (replace && hasDraft()) { feedback('请先保存或放弃当前草稿，再刷新详情。', true); return; }
      if (!replace) {
        if (writing) return;
        const version = detailsRequest, draft = detailDraftKey();
        if (detail.open && hasDraft() && !await confirmAgentChange(detail, '放弃未提交内容，打开另一项？', feedback)) return;
        if (writing || disposed || !active || version !== detailsRequest || draft !== detailDraftKey() || window.CERemoteContext?.active === false) return;
      }
      const current = ++detailsRequest; selected = item; editDirty = detailDirty = briefDirty = sessionDirty = messageDirty = false; detailDrafts.clear(); detailHeader(item); detailBody.append(el('p', 'section-note', '正在读取进度与审核材料…')); showDetail();
      try {
        const data = await fetchJson('/api/workspace/agent-tasks/' + encodeURIComponent(item.id));
        if (current !== detailsRequest || disposed || !active) return;
        if (data?.item?.id !== item.id || !Array.isArray(data.events) || data.run?.task_id && data.run.task_id !== item.id) throw new Error('详情与当前事项不一致或尚未完整读取');
        renderDetail(data);
      } catch (error) {
        if (current !== detailsRequest || disposed || !active) return;
        renderDetail({ item, run: null, events: [] }, `运行详情暂不可用：${error.message}。没有可确认的进度或产出。`);
      }
    }
    return { load, update(value) { if (disposed || !active) return; const current = ++request; update(value); return inspectApprovals(current); }, unavailable, setProject, open,
      isEditing: () => writing || detail.open || hasDraft(),
      focusEditor() { (detail.querySelector('textarea') || detail.querySelector('button'))?.focus(); },
      setActive(value) { if (disposed || active === Boolean(value)) return; active = Boolean(value); request++; detailsRequest++; if (!active) { approvalPanel?.dispose(); approvalPanel = null; } },
      dispose() { disposed = true; active = false; approvalPanel?.dispose(); scopeChoice?.dispose(); window.WorkspaceAgents.disposeCollectionChoices(detail); request++; detailsRequest++; if (detail.open) detail.close(); },
      refreshPresence: renderAgents };
  }
  function onView(view, project = '', tab = 'tasks') {
    context = { view, project, tab };
    const root = document.getElementById('agent-board'); if (!root) return;
    const active = ['overview', 'project', 'global'].includes(view);
    root.hidden = !active;
    document.body?.classList.toggle('agent-board-active', active);
    mounted?.setProject(view === 'project' ? project : view === 'global' ? '__global__' : '', view === 'project' && tab === 'attention');
  }
  function mount(options) {
    const root = document.getElementById('agent-board'); if (!root) return null;
    mounted = create({ root, ...options }); onView(context.view, context.project, context.tab); return mounted;
  }
  // Extend the existing public view API without taking ownership of workspace.js.
  if (window.WorkspaceProjectSpace?.create) {
    const original = window.WorkspaceProjectSpace.create;
    window.WorkspaceProjectSpace.create = options => {
      const api = original(options); let project = '', currentTab = '';
      return { ...api, route(id, tab) { project = id; currentTab = tab; return api.route(id, tab); },
        show(view) { const result = api.show(view); onView(view === 'project' && ['sessions', 'session-import', 'manage', 'monitor'].includes(currentTab) ? 'legacy-project-content' : view, project, currentTab); return result; } };
    };
  }
  return { create, groupItems, mount, onView };
})();
