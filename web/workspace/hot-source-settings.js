/* Reuse the profile's subscription editor on the daily ranking page. */
(() => {
  'use strict';
  const button = document.getElementById('hot-source-settings');
  if (!document.documentElement.hasAttribute('data-daily-hot') || !button || location.pathname !== '/hot') return;

  const feedback = document.createElement('span');
  feedback.setAttribute('role', 'status');
  button.after(feedback);
  button.hidden = false;
  const read = window.CERemoteContext?.fetch || window.fetch.bind(window);
  async function request(url, options = {}) {
    const headers = new Headers(options.headers);
    headers.set('X-Session-Client', 'panel');
    if (options.method === 'POST') {
      const session = await read('/api/bootstrap', {headers, credentials:'same-origin', cache:'no-store'});
      if (!session.ok) throw new Error('无法连接工作台，请重试。');
      const {csrf_token: token} = await session.json();
      if (!token) throw new Error('工作台会话已过期，请刷新页面。');
      headers.set('X-Session-CSRF', token);
    }
    return read(url, {...options, headers, credentials:'same-origin', cache:'no-store'});
  }
  const settings = window.NewsSettings.mount(document.body, {request, dailyHot:true});
  button.addEventListener('click', async () => {
    button.disabled = true;
    feedback.textContent = '';
    try {
      const response = await request('/api/workspace/news/settings');
      if (!response.ok) throw new Error();
      settings.setSnapshot(await response.json());
      settings.open();
    } catch {
      feedback.textContent = '来源设置暂时无法读取，请重试。';
    } finally {
      button.disabled = false;
    }
  });
})();
