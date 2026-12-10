/* Navigation and reading preferences shared by the hot list and event detail. */
(async () => {
  "use strict";

  const byId = (id) => document.getElementById(id);
  const page = document.documentElement;
  const storyId = page.dataset.hotEvent;
  const daily = page.hasAttribute("data-daily-hot");
  const embedded = page.hasAttribute("data-hot-embedded") && (!daily || window.top !== window);
  if (daily && !embedded) page.removeAttribute("data-hot-embedded");
  const embeddedRanking = "/news?embedded=1&view=hot";
  window.hotPagePath = (id, kind = page.dataset.hotKind, version = page.dataset.hotVersion) => {
    if (daily) {
      if (kind && version) {
        const query = new URLSearchParams(embedded ? "embedded=1&view=hot" : "");
        query.set("kind", kind);
        query.set("version", version);
        if (id) query.set("event", id);
        return "/news?" + query;
      }
      if (!id) return embedded ? embeddedRanking : "/news";
      if (embedded || window.CERemoteContext?.context) return embeddedRanking + "&event=" + encodeURIComponent(id);
      return "/hot/story/" + encodeURIComponent(id);
    }
    if (embedded && !id) return embeddedRanking;
    const path = id ? "/hot/story/" + encodeURIComponent(id) : "/hot";
    return embedded ? path + "?embedded=1" : path;
  };
  const groups = [
    { title: "内容", items: [
      ["精选", "/", "picks"], ["全部 AI 动态", "/all", "list"], ["热点榜", "/hot", "flame"],
      ["AI 日报", "/daily", "doc"], ["主题", "/topics", "grid"], ["收藏", "/starred", "bookmark"],
    ] },
    { title: "模型", items: [
      ["模型榜", "/leaderboard", "bars"], ["重置监控", "/resets", "clock"], ["Token 羊毛", "/free-tokens", "gift"],
    ] },
    { items: [
      ["Agent 接入", "/agent", "plug"], ["关于", "/about", "heart"],
      ["更新日志", "/changelog", "sparkles"], ["反馈", "/feedback", "message"],
    ] },
  ];
  const tabs = [
    ["精选", "/", "picks"], ["热点", "/hot", "flame"], ["日报", "/daily", "doc"],
    ["模型榜", "/leaderboard", "bars"], ["我的", "/more", "user"],
  ];
  const svgNamespace = "http://www.w3.org/2000/svg";
  function icon(name) {
    const svg = document.createElementNS(svgNamespace, "svg");
    svg.setAttribute("class", "ico");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS(svgNamespace, "use");
    use.setAttribute("href", "#icon-" + name);
    svg.append(use);
    return svg;
  }
  function link([label, path, glyph], className = "") {
    const anchor = document.createElement("a");
    if (path === "/hot") {
      anchor.href = window.hotPagePath();
      anchor.setAttribute("aria-current", storyId ? "location" : "page");
    } else {
      anchor.href = new URL(path, "https://aihot.news/").href;
    }
    anchor.className = className;
    const caption = document.createElement("span");
    caption.textContent = label;
    anchor.append(icon(glyph), caption);
    return anchor;
  }
  document.querySelectorAll("[data-icon]").forEach((node) => node.replaceWith(icon(node.dataset.icon)));
  const dailyTab = ["热点榜", "/hot", "flame"];
  for (const group of daily ? [{title:"内容", items:[dailyTab]}] : groups) {
    const heading = document.createElement(group.title ? "div" : "hr");
    heading.className = group.title ? "nav-caption" : "nav-rule";
    if (group.title) heading.textContent = group.title;
    const links = document.createElement("div");
    links.className = "nav-section";
    links.append(...group.items.map((item) => link(item, "side-link")));
    byId("side-nav").append(heading, links);
  }
  byId("phone-nav").append(...(daily ? [dailyTab] : tabs).map((item) => link(item)));
  const railTabs = daily ? [dailyTab] : [tabs[0], ["全部", "/all", "list"], ...tabs.slice(1)];
  byId("rail-nav").append(...railTabs.map((item) => link(item)));

  const darkMode = matchMedia("(prefers-color-scheme: dark)");
  const lowMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const prefKey = "ce.hot.";
  const readingStorage = () => window.CERemoteContext?.storage("localStorage") ?? window.localStorage;
  function preference(key) {
    try { return readingStorage().getItem(prefKey + key); } catch { return null; }
  }
  function save(key, value) {
    try { readingStorage().setItem(prefKey + key, value); } catch { /* Reading settings still work for this session. */ }
  }
  let theme = embedded ? "system" : preference("theme") || "system";
  const studio = embedded ? window.frameElement?.closest("#ce-studio") : null;
  const font = byId("font-choice");
  function applyTheme() {
    const dark = studio ? studio.dataset.theme === "dark" : theme === "dark" || (theme === "system" && darkMode.matches);
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.querySelector('meta[name="theme-color"]').content = dark ? "#13191c" : "#faf9f6";
    document.querySelectorAll("[data-choice]").forEach((choice) => {
      choice.setAttribute("aria-pressed", String(choice.dataset.choice === theme));
    });
  }
  if (studio) {
    const parentRoot = studio.ownerDocument.documentElement;
    const media = ["(prefers-reduced-transparency: reduce)", "(forced-colors: active)"].map(q => matchMedia(q));
    function syncMaterial() {
      applyTheme();
      const style = studio.ownerDocument.defaultView.getComputedStyle(studio);
      const tokens = {panel:"--ce-panel", ink:"--ce-text", muted:style.getPropertyValue("--ce-news-muted").trim() ? "--ce-news-muted" : "--ce-sub", line:"--ce-line",
        selected:"--ce-soft", control:"--ce-workbench-control", ring:"--ce-ring", accent:"--ce-primary"};
      for (const [role, name] of Object.entries(tokens)) {
        const value = style.getPropertyValue(name).trim();
        if (value) page.style.setProperty("--hot-studio-" + role, value);
      }
    }
    const observer = new MutationObserver(syncMaterial);
    window.HotDaily.watchActivity(state => {
      observer.disconnect();
      for (const query of media) query.removeEventListener("change", syncMaterial);
      if (state !== "visible") return;
      observer.observe(studio, {attributes:true, attributeFilter:["data-theme", "data-news-active", "style"]});
      observer.observe(parentRoot, {attributes:true, attributeFilter:["data-ce-native-backdrop", "class", "style"]});
      for (const query of media) query.addEventListener("change", syncMaterial);
      syncMaterial();
    });
  } else {
    applyTheme();
    darkMode.addEventListener("change", applyTheme);
  }
  document.querySelectorAll("[data-choice]").forEach((choice) => {
    choice.addEventListener("click", () => {
      theme = choice.dataset.choice;
      save("theme", theme);
      applyTheme();
    });
  });
  font.value = preference("font") === "browser" ? "browser" : "system";
  document.documentElement.dataset.font = font.value;
  font.addEventListener("change", () => {
    document.documentElement.dataset.font = font.value;
    save("font", font.value);
  });

  const panel = byId("settings");
  const trigger = byId("settings-trigger");
  function closeSettings(restoreFocus = false) {
    if (panel.hidden) return;
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }
  trigger.addEventListener("click", () => {
    if (!panel.hidden) return closeSettings(true);
    const row = trigger.parentElement.getBoundingClientRect();
    panel.style.left = row.left + "px";
    panel.style.bottom = (innerHeight - row.top + 8) + "px";
    panel.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    panel.querySelector("[aria-pressed='true']").focus({ preventScroll: true });
  });
  document.addEventListener("pointerdown", (event) => {
    if (!panel.contains(event.target) && !trigger.contains(event.target)) closeSettings();
  });
  document.addEventListener("focusin", (event) => {
    if (!panel.contains(event.target) && event.target !== trigger) closeSettings();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) {
      event.preventDefault();
      closeSettings(true);
    }
  });
  window.addEventListener("resize", () => closeSettings());
  document.addEventListener("scroll", () => closeSettings(), { capture: true, passive: true });

  // A browser-only demonstration. The example address and code never leave this page.
  const account = byId("account");
  const codeStep = byId("code-step");
  const accountAction = byId("account-action");
  let demoSignedIn = false;
  function updateAccount() {
    codeStep.hidden = true;
    byId("example-code").value = "";
    byId("account-feedback").textContent = "";
    byId("account-label").textContent = demoSignedIn ? "演示读者" : "登录";
    byId("account-title").textContent = demoSignedIn ? "账号与同步" : "登录";
    byId("account-context").textContent = demoSignedIn
      ? "当前为本地演示账号，会话仅在本页有效。"
      : "本地演示使用示例邮箱。点击后可查看演示验证码。";
    accountAction.textContent = demoSignedIn ? "退出演示账号" : "获取演示验证码";
  }
  byId("account-trigger").addEventListener("click", () => {
    closeSettings(true);
    updateAccount();
    account.showModal();
  });
  byId("close-account").addEventListener("click", () => account.close());
  account.addEventListener("click", (event) => {
    if (event.target !== account) return;
    const rect = account.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) account.close();
  });
  account.addEventListener("close", () => trigger.focus({ preventScroll: true }));
  byId("account-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (demoSignedIn) {
      demoSignedIn = false;
      updateAccount();
      account.close();
    } else if (codeStep.hidden) {
      codeStep.hidden = false;
      accountAction.textContent = "验证并体验";
      byId("example-code").focus();
    } else if (byId("example-code").value === "123456") {
      demoSignedIn = true;
      updateAccount();
    } else {
      byId("account-feedback").textContent = "请输入上方显示的 6 位示例验证码。";
    }
  });

  const behavior = () => lowMotion.matches ? "instant" : "smooth";
  function showRanking() {
    byId("story-root").remove();
    byId("ranking").hidden = false;
    const refresh = daily ? window.HotDaily.mountRanking() : () => window.renderHotCards(byId("hot-list"));
    refresh();
    const method = byId("hot-method");
    byId("show-method").addEventListener("click", () => {
      method.open = true;
      method.querySelector("summary").focus({ preventScroll: true });
      method.scrollIntoView({ behavior: behavior(), block: "start" });
    });
    const progress = byId("refresh-progress");
    let refreshTimer;
    byId("phone-nav").querySelector("[aria-current]").addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (scrollY > 0) return window.scrollTo({ top: 0, behavior: behavior() });
      refresh();
      if (daily) return;
      progress.hidden = false;
      byId("status").textContent = "已重新载入本地榜单。";
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => { progress.hidden = true; }, 480);
    });
  }

  function showStory(id) {
    byId("ranking").remove();
    byId("show-method").hidden = true;
    byId("phone-story-back").href = window.hotPagePath();
    byId("phone-story-back").hidden = false;
    const root = byId("story-root");
    root.hidden = false;
    let pending;
    let loaded = false;
    async function load() {
      if (loaded || pending) return;
      const controller = new AbortController();
      pending = controller;
      root.textContent = "正在加载事件详情…";
      root.setAttribute("aria-busy", "true");
      try {
        const story = daily ? await window.HotDaily.readStory(id, controller.signal) : window.findHotStory(id);
        const detail = daily ? window.HotDaily.storyDetail(story) : await window.readHotStory(story);
        if (pending !== controller || !window.HotDaily.isVisible()) return;
        window.renderHotStory(root, story, detail);
        loaded = true;
      } catch (error) {
        if (pending !== controller || !window.HotDaily.isVisible()) return;
        const heading = document.createElement("h1");
        heading.textContent = error.status === 404 && page.dataset.hotVersion
          ? "这版热点已过期，或该事件不在此版中" : "事件详情暂时无法加载";
        const back = document.createElement("a");
        back.href = window.hotPagePath();
        back.textContent = "返回热点榜";
        root.replaceChildren(heading, back);
      } finally {
        if (pending === controller) {
          pending = null;
          root.removeAttribute("aria-busy");
          const title = root.querySelector("h1")?.textContent;
          if (title) {
            document.title = title + " · CEHOT";
            byId("phone-title").textContent = title;
          }
          window.dispatchEvent(new Event("scroll"));
        }
      }
    }
    window.HotDaily.watchActivity(state => {
      if (state === "visible") {
        void load();
        return;
      }
      pending?.abort();
      pending = null;
      root.removeAttribute("aria-busy");
      if (state === "retired") {
        root.textContent = "新闻会话已失效。";
        document.title = "AI 热点榜 · Control Everything";
        byId("phone-title").textContent = "AI 热点榜";
      }
    });
  }

  if (storyId) showStory(storyId);
  else showRanking();

  const phoneBar = document.querySelector(".phone-bar");
  const topButton = byId("back-top");
  function updateScroll() {
    const heading = document.querySelector("main h1");
    byId("phone-title").setAttribute("aria-hidden", String(!heading || heading.getBoundingClientRect().bottom > 48));
    phoneBar.classList.toggle("scrolled", scrollY > 0);
    topButton.hidden = scrollY <= innerHeight * 1.2;
  }
  window.addEventListener("scroll", updateScroll, { passive: true });
  window.addEventListener("resize", updateScroll);
  topButton.addEventListener("click", () => window.scrollTo({ top: 0, behavior: behavior() }));
  updateScroll();
})();
