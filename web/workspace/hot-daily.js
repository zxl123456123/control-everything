/* Daily editions are published by the profile service. Reading never starts a collection. */
(() => {
  "use strict";

  const beijing = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const heatFormat = new Intl.NumberFormat("zh-CN", {maximumFractionDigits: 2});
  const COVER_POLL_INTERVAL = 5000;
  const COVER_POLL_WINDOW = 120000;
  const byId = id => document.getElementById(id);
  const remote = window.CERemoteContext;
  const hostFrame = window.frameElement;
  const listeners = new Set();
  let retired = remote?.active === false;
  let parked = false;
  const activity = () => retired ? "retired" : (parked || document.hidden || hostFrame?.hidden) ? "paused" : "visible";
  const isVisible = () => activity() === "visible";
  let previousActivity = activity();
  function updateActivity() {
    const current = activity();
    if (previousActivity === current) return;
    previousActivity = current;
    for (const listener of listeners) listener(current);
  }
  function watchActivity(listener, {initial = true} = {}) {
    if (!retired) listeners.add(listener);
    if (initial || retired) listener(activity());
  }
  const observer = hostFrame ? new MutationObserver(updateActivity) : null;
  const followHost = () => observer?.observe(hostFrame, {attributes:true, attributeFilter:["hidden"]});
  followHost();
  document.addEventListener("visibilitychange", updateActivity);
  window.addEventListener("pagehide", () => {
    parked = true;
    observer?.disconnect();
    updateActivity();
  });
  window.addEventListener("pageshow", event => {
    if (!event.persisted || retired) return;
    if (remote?.active === false) return;
    parked = false;
    followHost();
    updateActivity();
  });
  remote?.onInactive(() => {
    retired = true;
    observer?.disconnect();
    updateActivity();
    listeners.clear();
  });

  async function read(path, signal) {
    const request = remote?.fetch || fetch;
    const result = await request(path, {
      signal, mode: "same-origin", credentials: "same-origin", cache: "no-store",
      headers: {"X-Session-Client": "panel"},
    });
    if (!result.ok) throw new Error("Daily edition unavailable");
    return result.json();
  }

  function node(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }

  function scoreText(score) {
    return Number.isFinite(score) ? heatFormat.format(score) : "—";
  }

  function sourceUrl(raw) {
    try {
      const url = new URL(raw);
      if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url.href;
    } catch { /* An unusable source link is omitted. */ }
    return null;
  }

  function httpsUrl(raw) {
    const href = typeof raw === "string" && sourceUrl(raw);
    if (!href) return null;
    const url = new URL(href);
    return url.protocol === "https:" && !url.port ? href : null;
  }

  function updateCover(slot, story, {linkOriginal = false} = {}) {
    const imageUrl = httpsUrl(story.cover?.url);
    const source = httpsUrl(story.cover?.source_url);
    const hasCover = imageUrl && source && story.reports.some(report => httpsUrl(report.url) === source);
    const key = hasCover ? JSON.stringify([imageUrl, source]) : "";
    if ((slot.dataset.coverKey || "") === key) return;
    slot.dataset.coverKey = key;
    slot.hidden = true;
    slot.replaceChildren();
    if (!hasCover) return;
    const image = node("img");
    image.alt = "";
    image.referrerPolicy = "no-referrer";
    image.decoding = "async";
    const loaded = () => {
      if (image.naturalWidth && slot.contains(image) && activity() !== "retired") slot.hidden = false;
    };
    image.addEventListener("load", loaded, {once:true});
    image.addEventListener("error", () => {
      if (slot.contains(image)) {
        slot.hidden = true;
        slot.replaceChildren();
      }
    }, {once:true});
    if (linkOriginal) {
      const original = node("a");
      original.href = source;
      original.target = "_blank";
      original.rel = "noopener noreferrer";
      original.setAttribute("aria-label", "查看封面原文（新窗口）");
      original.append(image);
      slot.append(original);
    } else {
      slot.append(image);
    }
    image.src = imageUrl;
    if (image.complete) loaded();
  }

  function coverSlot() {
    const slot = node("div", "hr-cover");
    slot.hidden = true;
    return slot;
  }

  function updateRankingCovers(list, stories) {
    const data = new Map(stories.map(story => [story.id, story]));
    for (const card of list.querySelectorAll("[data-event-id]")) {
      const story = data.get(card.dataset.eventId);
      if (story) updateCover(card.querySelector(".hr-cover"), story);
    }
  }

  function storyTitle(story, tag) {
    const title = node(tag);
    const link = node("a", "hr-story", story.title);
    link.href = window.hotPagePath(story.id);
    title.append(link);
    return title;
  }

  function sourceCounts(story) {
    return story.sources.length + " 个来源 · " + story.reports.length + " 篇报道";
  }

  function topCard(story, index) {
    const lead = index === 0;
    const card = node("article", "hr-card " + (lead ? "hr-lead" : "hr-runner"));
    card.dataset.eventId = story.id;
    const rankBar = node("div", "hr-rankbar");
    rankBar.append(node("span", "hr-rank hr-rank-" + (index + 1), "NO.0" + (index + 1)));
    const feature = node("div", lead ? "hr-feature" : "");
    feature.append(storyTitle(story, "h2"));
    if (story.summary) feature.append(node("p", "hr-summary", story.summary));
    feature.append(coverSlot());
    card.append(rankBar, feature);
    const footer = node("div", lead ? "hr-lead-bottom" : "hr-runner-bottom");
    const byline = node("div", "hr-byline");
    byline.append(node("span", "", story.sources.join("、")), node("span", "", sourceCounts(story)));
    const metric = node("div", "hr-metric");
    metric.append(node("b", "", scoreText(story.score)), node("small", "", "热度"));
    footer.append(byline, metric);
    card.append(footer);
    return card;
  }

  function storyRow(story, index) {
    const row = node("li", "hr-row");
    row.dataset.eventId = story.id;
    const copy = node("div", "hr-copy");
    copy.append(storyTitle(story, "h3"));
    if (story.summary) copy.append(node("p", "hr-summary", story.summary));
    copy.append(coverSlot());
    const credit = node("div", "hr-row-faces");
    credit.append(node("span", "", sourceCounts(story)));
    const metric = node("div", "hr-row-score");
    metric.append(node("b", "", scoreText(story.score)));
    row.append(node("span", "hr-number", String(index + 4).padStart(2, "0")), copy, credit, metric);
    return row;
  }

  function renderCards(container, stories) {
    const top = node("section", "hr-top hr-daily-top");
    top.setAttribute("aria-label", "热度前列");
    top.append(...stories.slice(0, 3).map(topCard));
    container.replaceChildren(top);
    if (stories.length <= 3) return;
    const rest = node("section", "hr-rest");
    const head = node("div", "hr-rest-heading");
    const title = node("h2", "", "继续看 ");
    title.append(node("span", "", "No.04–" + String(stories.length).padStart(2, "0")));
    head.append(title, node("small", "", "报道来源 · 热度"));
    const list = node("ol", "hr-list");
    list.start = 4;
    list.append(...stories.slice(3).map(storyRow));
    rest.append(head, list);
    container.append(rest);
  }

  function stateMessage(status, edition) {
    const {state, reason} = status;
    const prior = edition ? " 正在显示最近一期。" : "";
    if (state === "running") return "正在生成本期热点榜。" + prior;
    if (state === "pending") return "本期更新已排队。" + prior;
    if (state === "retry_wait") {
      const retryAt = Date.parse(status.retry_at);
      return (Number.isFinite(retryAt) && retryAt > Date.now()
        ? "本期暂未出榜，将于北京时间 " + beijing.format(retryAt) + " 重试。"
        : "本期暂未出榜，正在等待重试。") + prior;
    }
    if (state === "blocked") return "后台采集暂时不可用。" + prior;
    if (state === "failed") {
      if (reason === "no_window_observations") return "本期时段内没有成功的采集记录。" + prior;
      if (reason === "no_enabled_sources") return "请在「来源与更新」中启用至少一个来源。" + prior;
      if (reason === "partial_no_eligible_articles") return "部分来源未能更新，其余报道未达到上榜条件。" + prior;
      if (reason === "publish_failed") return "报道已采集，写入本期榜单失败。" + prior;
      return "本次采集未能出榜，请检查「来源与更新」。" + prior;
    }
    if (state === "partial") return "部分来源未能更新，本期使用已取得的报道。";
    return edition ? "" : "首期榜单尚未生成。";
  }

  function mountRanking() {
    const intro = document.querySelector("#ranking .intro");
    const live = intro.querySelector(".live");
    live.replaceChildren(node("i"), document.createTextNode("每日更新"));
    live.removeAttribute("title");
    const subtitle = intro.querySelector("h1 + p");
    const scheduleText = "每天北京时间 06:31 更新";
    subtitle.textContent = scheduleText;
    const stamp = intro.querySelector(".desktop-date");
    stamp.textContent = "";
    const panel = byId("hot-load-status");
    const message = panel.querySelector("span");
    const retry = panel.querySelector("button");
    const list = byId("hot-list");
    const method = byId("hot-method").querySelector(".method-copy");
    method.replaceChildren(
      node("p", "", "每半小时读取已启用的来源。每期从此前 24 小时首次收录的文章中筛选 AI 报道，将同一事件的报道归在一起，最多展示 10 件热点。"),
      node("p", "", "热度按近 48 小时的来源计算，同一来源只取最新一次报道，每过 24 小时权重减半。走势按上榜日期记录。"),
    );
    list.addEventListener("click", event => {
      if (event.target.closest("a") || !window.getSelection()?.isCollapsed) return;
      const link = event.target.closest(".hr-card, .hr-row")?.querySelector(".hr-story");
      if (!link) return;
      if (event.ctrlKey || event.metaKey || event.shiftKey) window.open(link.href, "_blank", "noopener");
      else link.click();
    });

    function notice(text, canRetry) {
      message.textContent = text;
      panel.hidden = !text;
      retry.hidden = !canRetry;
    }
    let edition, timer, pending;
    let coverDeadline = 0;
    async function refresh() {
      if (pending || !isVisible()) return;
      clearTimeout(timer);
      const controller = new AbortController();
      pending = controller;
      const timeout = setTimeout(() => controller.abort(), 10000);
      controller.signal.addEventListener("abort", () => clearTimeout(timeout), {once:true});
      let delay = 60000;
      let scheduledStatus = false;
      retry.disabled = true;
      if (!edition && !message.textContent) notice("正在读取热点榜…", false);
      try {
        const result = await read("/api/workspace/news/hot", controller.signal);
        if (pending !== controller || !isVisible()) return;
        const status = result.status || {};
        if (result.edition) {
          const next = result.edition;
          if (next.generated_at !== edition?.generated_at) {
            if (next.date !== edition?.date) coverDeadline = 0;
            renderCards(list, next.stories);
            subtitle.textContent = next.stories.length + " 件热点 · " + scheduleText;
            const time = node("time", "", beijing.format(new Date(next.generated_at)));
            time.dateTime = next.generated_at;
            stamp.replaceChildren("最近出榜 ", time);
          }
          updateRankingCovers(list, next.stories);
          edition = next;
        } else if (result.edition === null && edition) {
          edition = null;
          coverDeadline = 0;
          list.replaceChildren();
          stamp.textContent = "";
          subtitle.textContent = scheduleText;
        }
        const statusText = stateMessage(status, edition);
        const empty = edition && !edition.stories.length
          ? statusText ? "所显示的榜单中没有符合条件的事件。" : "本期暂无符合条件的事件。"
          : "";
        const collection = status.collection_reason === "hot_history_write_failed" ? "最近一次采集未能保存到榜单历史。" : "";
        notice([statusText, empty, collection].filter(Boolean).join(" "), false);
        // Fetch the published edition after the service's next deadline, also on resuming the page.
        scheduledStatus = ["retry_wait", "running", "pending"].includes(status.state);
        if (status.state === "retry_wait") {
          const retryAt = Date.parse(status.retry_at);
          delay = Number.isFinite(retryAt) && retryAt > Date.now() ? retryAt - Date.now() + 1000 : 15000;
        } else if (["running", "pending"].includes(status.state)) delay = 15000;
        else if (Number.isFinite(Date.parse(status.next_run_at))) {
          delay = Math.max(15000, Math.min(3600000, Date.parse(status.next_run_at) - Date.now() + 1000));
        }
      } catch {
        if (pending === controller && isVisible()) notice(edition ? "暂时无法连接工作台，保留已读取的榜单。" : "暂时无法读取热点榜。", true);
      } finally {
        clearTimeout(timeout);
        if (pending === controller) {
          pending = null;
          retry.disabled = false;
          if (isVisible()) {
            if (edition?.stories.some(story => !Object.hasOwn(story, "cover"))) {
              const now = Date.now();
              coverDeadline ||= now + COVER_POLL_WINDOW;
              if (!scheduledStatus && now + COVER_POLL_INTERVAL <= coverDeadline) delay = Math.min(delay, COVER_POLL_INTERVAL);
            }
            timer = setTimeout(refresh, delay);
          }
        }
      }
    }
    function suspend() {
      clearTimeout(timer);
      pending?.abort();
      pending = null;
      coverDeadline = 0;
    }
    retry.addEventListener("click", refresh);
    watchActivity(state => {
      if (state === "visible") {
        void refresh();
        return;
      }
      suspend();
      if (state === "retired") {
        edition = null;
        list.replaceChildren();
        stamp.textContent = "";
        subtitle.textContent = scheduleText;
        notice("新闻会话已失效。", false);
      }
    }, {initial:false});
    return refresh;
  }

  async function readStory(id, signal) {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 10000);
    const clear = () => clearTimeout(timer);
    signal?.addEventListener("abort", clear, {once:true});
    try {
      const requestSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
      const {story} = await read("/api/workspace/news/hot/" + encodeURIComponent(id), requestSignal);
      if (!story || story.id !== id) throw new Error("Unknown event");
      return story;
    } finally {
      signal?.removeEventListener("abort", clear);
      clear();
    }
  }

  function storyDetail(story) {
    return {
      daily: true, overview: [story.summary || "本次采集未取得可用摘要，可打开下方原文阅读。"], reports: story.reports,
      representative: story.representative, history: story.history, heat: {current:story.score},
      topics: [], timeNote: "时间以北京时间显示。原文未提供发布时间时，会注明使用的时间类型。",
    };
  }

  window.HotDaily = {mountRanking, readStory, storyDetail, scoreText, sourceUrl, watchActivity, isVisible, updateCover};
})();
