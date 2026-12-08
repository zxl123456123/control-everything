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
  let controller;
  function checkVisible(signal) {
    signal?.throwIfAborted();
    if (!signal || !window.HotDaily.isVisible()) throw new DOMException('News page is not active', 'AbortError');
  }
  async function request(url, options = {}) {
    const signal = controller?.signal;
    checkVisible(signal);
    const headers = new Headers(options.headers);
    headers.set('X-Session-Client', 'panel');
    if (options.method === 'POST') {
      const session = await read('/api/bootstrap', {headers, signal, credentials:'same-origin', cache:'no-store'});
      if (!session.ok) throw new Error('无法连接工作台，请重试。');
      const {csrf_token: token} = await session.json();
      checkVisible(signal);
      if (!token) throw new Error('工作台会话已过期，请刷新页面。');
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
  const settings = window.NewsSettings.mount(document.body, {request, dailyHot:true});
  window.HotDaily.watchActivity(state => {
    if (state === 'visible') {
      controller = new AbortController();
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
      settings.setSnapshot(data);
      settings.open();
    } catch {
      if (controller === generation) feedback.textContent = '来源设置暂时无法读取，请重试。';
    } finally {
      if (controller === generation) button.disabled = false;
    }
  });
})();
