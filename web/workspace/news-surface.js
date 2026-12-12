/* Studio owns the embedded ranking's lifetime. */
'use strict';
(function () {
  function mountWorkspace(host) {
    const studio = host.closest('#ce-studio');
    const frame = document.createElement('iframe');
    frame.className = 'ce-hot-frame';
    frame.title = '热点榜与事件详情';
    return {
      setVisible(visible) {
        studio?.toggleAttribute('data-news-active', visible);
        if (visible && !frame.parentNode) {
          frame.src = '/news?embedded=1&view=hot';
          host.append(frame);
        }
        frame.hidden = !visible;
      },
      destroy() { studio?.removeAttribute('data-news-active'); frame.remove(); }
    };
  }
  window.NewsSurface = {mountWorkspace};
})();
