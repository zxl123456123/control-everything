/* Reuse the profile's subscription editor on the daily ranking page. */
(() => {
  'use strict';
  const button = document.getElementById('hot-source-settings');
  const page = document.documentElement;
  if (!page.hasAttribute('data-daily-hot') || !button || page.dataset.hotEvent) return;

  const feedback = document.createElement('span');
  feedback.setAttribute('role', 'status');
  button.after(feedback);
  const read = window.CERemoteContext?.fetch || window.fetch.bind(window);
  let controller, schedule, opener, readSequence = 0;
  const adjust = document.getElementById('hot-adjust-time');
  function checkVisible(signal) {
    signal?.throwIfAborted();
    if (!signal || !window.HotDaily.isVisible()) throw new DOMException('News page is not active', 'AbortError');
  }
  async function request(url, options = {}) {
    checkVisible(controller?.signal);
    const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]);
    const headers = new Headers(options.headers);
    headers.set('X-Session-Client', 'panel');
    if (options.method === 'POST') {
      const token = await window.HotDaily.csrfToken(signal);
      checkVisible(signal);
      headers.set('X-Session-CSRF', token);
    }
    const response = await read(url, {...options, headers, signal, credentials:'same-origin', cache:'no-store'});
    checkVisible(signal);
    return {
      ok: response.ok,
      status: response.status,
      async json() {
        const data = await response.json();
        checkVisible(signal);
        return data;
      },
    };
  }
  const scheduleUrl = '/api/workspace/news/hot/schedule';
  const format = new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai', month:'long', day:'numeric', hour:'2-digit', minute:'2-digit', hourCycle:'h23'});
  function acceptSchedule(value) {
    if (!value || typeof value.time !== 'string' || !Number.isInteger(value.revision)) return;
    if (schedule && value.revision < schedule.revision) return;
    schedule = value;
    document.getElementById('hot-schedule-label').textContent = '每天 ' + value.time + ' 出榜（北京时间）';
  }
  async function loadSchedule() {
    const seq = ++readSequence;
    const reply = await request(scheduleUrl);
    if (!reply.ok) throw Error();
    const value = await reply.json();
    if (seq === readSequence) acceptSchedule(value);
  }
  function renderHotSchedule(dialog, onSaved) {
    const section = document.createElement('section'), label = document.createElement('label');
    const input = document.createElement('input'), save = document.createElement('button'), note = document.createElement('p');
    label.textContent = '日榜自动出榜时间（北京时间）';
    input.type = 'time'; input.required = true; input.step = '60';
    save.type = 'button'; save.textContent = '保存时间';
    note.setAttribute('role','status');
    let revision;
    function showTime() {
      revision = schedule?.revision;
      input.defaultValue = input.value = schedule?.time || '';
      input.disabled = save.disabled = revision === undefined;
      const next = schedule?.next_run_at;
      note.textContent = next && Number.isFinite(Date.parse(next)) ? '下次出榜：' + format.format(new Date(next)) + '（北京时间）' : '出榜时间暂时无法读取，请重新打开设置。';
    }
    label.append(input); section.append(label,save,note); dialog.append(section);
    showTime();
    async function submit() {
      if (save.disabled || !input.reportValidity()) return;
      save.disabled = input.disabled = true;
      const time = input.value;
      try {
        const reply = await request(scheduleUrl, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision,time})});
        const value = await reply.json();
        if (reply.status === 409) {
          await loadSchedule();
          if (!section.isConnected) return;
          showTime(); note.textContent = '其他窗口已将时间设为 ' + schedule.time + '。请确认后重新保存。';
          return;
        }
        if (reply.status === 403) { note.textContent = '当前会话没有修改出榜时间的权限。'; return; }
        if (reply.status === 400) { note.textContent = '请选择有效的小时和分钟后保存。'; return; }
        if (!reply.ok) throw Error();
        acceptSchedule(value);
        window.dispatchEvent(new Event('hot-schedule-saved'));
        if (section.isConnected) {
          showTime(); note.textContent = '已保存。' + note.textContent;
          onSaved?.();
        }
      } catch {
        if (section.isConnected) note.textContent = '暂时无法确认是否保存，请重新打开设置核对。';
      } finally {
        if (section.isConnected) save.disabled = input.disabled = false;
      }
    }
    save.onclick = submit;
    return {input,save,submit};
  }
  const settings = window.NewsSettings.mount(document.body, {request, dailyHot:true, renderHotSchedule});
  document.querySelector('.news-settings-dialog').addEventListener('close', () => {
    if (window.HotDaily.isVisible() && opener?.isConnected) opener.focus({preventScroll:true});
  });
  adjust.addEventListener('click', async () => {
    const generation = controller;
    if (!generation || adjust.disabled) return;
    adjust.disabled = true; feedback.textContent = '';
    try {
      await loadSchedule();
      if (controller === generation) { opener = adjust; settings.openTime(); }
    } catch {
      if (controller === generation) feedback.textContent = '出榜时间暂时无法读取，请重试。';
    } finally {
      if (controller === generation) adjust.disabled = false;
    }
  });
  window.HotDaily.watchActivity(state => {
    if (state === 'visible') {
      controller = new AbortController();
      adjust.disabled = false;
      void loadSchedule().catch(() => { if (!schedule) document.getElementById('hot-schedule-label').textContent = '日榜自动出榜时间'; });
      button.hidden = false;
      button.disabled = false;
      return;
    }
    controller?.abort();
    controller = null;
    feedback.textContent = '';
    settings.close();
    if (state === 'retired') {
      button.hidden = true;
      settings.destroy();
    }
  });
  button.addEventListener('click', async () => {
    const generation = controller;
    if (!generation) return;
    button.disabled = true;
    feedback.textContent = '';
    try {
      const response = await request('/api/workspace/news/settings');
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (controller !== generation) return;
      await loadSchedule().catch(() => {});
      if (controller !== generation) return;
      settings.setSnapshot(data);
      opener = button;
      settings.open();
    } catch {
      if (controller === generation) feedback.textContent = '来源设置暂时无法读取，请重试。';
    } finally {
      if (controller === generation) button.disabled = false;
    }
  });
})();
