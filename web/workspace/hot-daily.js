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

  async function read(path, signal, options = {}) {
    const request = remote?.fetch || fetch;
    const result = await request(path, {
      ...options,
      signal, mode: "same-origin", credentials: "same-origin", cache: "no-store",
      headers: {"X-Session-Client": "panel", ...options.headers},
    });
    if (!result.ok) {
      const body = await result.json().catch(() => ({}));
      const error = new Error(body.reason || body.error || "request_failed");
      error.status = result.status;
      error.receipt = body.operation_id ? body : null;
      throw error;
    }
    return result.json();
  }

  const base = "/api/workspace/news/hot";
  async function csrfToken(signal) {
    const session = await read("/api/bootstrap", signal);
    signal.throwIfAborted();
    if (!isVisible() || !session.csrf_token) throw new Error("工作台会话暂不可用，请重新读取。");
    return session.csrf_token;
  }
  const editionPath = (kind, version) => base + "/editions/" + kind + "/" + encodeURIComponent(version);
  function sessionValue(key, value) {
    try {
      const storage = remote ? remote.storage("sessionStorage") : window.sessionStorage;
      if (value === undefined) return JSON.parse(storage.getItem(key));
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, JSON.stringify(value));
    } catch { /* The active page still works when tab storage is unavailable. */ }
    return null;
  }

  function formatTime(value) {
    return Number.isFinite(Date.parse(value)) ? beijing.format(new Date(value)) : "";
  }

  const reasons = {
    no_enabled_sources:"尚未启用来源，请打开「来源与更新」选择订阅。",
    worker_busy:"采集器正忙，这次更新未开始。", reader_busy:"采集器正忙，这次更新未开始。",
    settings_changed:"采集时来源设置已改变，请按新设置更新。", sources_changed:"采集时来源设置已改变，请按新设置更新。",
    snapshot_write_failed:"来源已读取，榜单暂未保存。", hot_history_write_failed:"来源已读取，榜单暂未保存。",
    publish_failed:"来源已读取，榜单暂未保存。", cleanup_unverified:"采集器尚未确认结束，请稍后查看。",
    private_address:"来源地址未通过公开网络检查", invalid_feed:"订阅内容格式无效", timeout:"连接超时",
    http_error:"来源站点未正常响应", oversize:"订阅内容超过大小限制", unsupported_format:"不支持此订阅格式",
    parse_budget:"订阅内容超过解析限制", redirect_rejected:"来源重定向的地址不可用", encoding_unsupported:"不支持此内容编码",
    worker_failed:"采集器未能完成读取", platform_unsupported:"当前系统无法运行此采集器",
    unsupported_content_type:"来源返回了不支持的内容类型", invalid_url:"订阅地址无效",
    missing_frame:"没有收到这个来源的采集结果", worker_start_failed:"采集器未启动", start_failed:"采集器启动失败",
    all_sources_failed:"本次所有来源都未能读取。", collection_unconfirmed:"未收到可确认的采集结果。",
    owner_elsewhere:"另一服务正在管理采集",
  };
  const partial = row => row.failed_sources > 0 || row.sources?.some(source => source.state !== "success");
  function describeReceipt(row) {
    const time = formatTime(row.finished_at || row.started_at);
    const counts = [];
    const counted = ["ready", "failed", "interrupted"].includes(row.state);
    if (counted && Number.isInteger(row.successful_sources)) counts.push(row.successful_sources + " 个来源成功");
    if (counted && Number.isInteger(row.failed_sources)) counts.push(row.failed_sources + " 个失败");
    const unknown = row.sources?.filter(s => s.state === "unknown").length;
    const skipped = row.sources?.filter(s => s.state === "not_attempted").length;
    if (counted && unknown) counts.push(unknown + " 个待确认");
    if (counted && skipped) counts.push(skipped + " 个未尝试");
    const interrupted = row.state === "interrupted";
    let label = row.state === "ready" ? "更新完成" : interrupted ? "此次更新已中断" :
      row.state === "running" ? "正在更新" : row.state === "unconfirmed" ? "暂时无法确认这次更新" :
      row.state === "rejected" ? "这次更新未开始" : "更新失败";
    if (row.state === "ready" && partial(row)) label = "部分来源已更新";
    const reason = reasons[row.reason] || "";
    return [time, label, counts.join("，"), reason].filter(Boolean).join(" · ");
  }

  function actionMessage(row) {
    if (!row) return "";
    if (row.state === "failed") {
      if (row.reason === "all_sources_failed") return "热点更新失败，可重试更新。";
      return reasons[row.reason] || "热点更新失败，可重试更新。";
    }
    if (row.state === "interrupted") return "这次更新已中断，可重试更新。";
    if (row.state === "rejected") return reasons[row.reason] || "这次更新未开始。";
    if (row.state === "unconfirmed") return "暂时无法确认上次更新的结果。";
    return "";
  }

  function mountUpdates({showSnapshot, changedView}) {
    const button = byId("hot-update"), newButton = byId("hot-new-update"), dialog = byId("hot-progress");
    const message = byId("hot-update-status"), detail = byId("hot-source-results");
    const sourceSummary = byId("hot-source-summary"), otherAttempt = byId("hot-other-attempt");
    const slots = ["daily", "latest"].map(kind => ({kind, mode:"idle", text:"", failures:0}));
    let selected = slots[0], reader, today, lastRows;
    const busy = slot => ["sending", "running", "checking"].includes(slot.mode);
    function draw() {
      const {mode, text, allowNew} = selected;
      button.hidden = Boolean(selected.readonly);
      button.setAttribute("aria-busy", String(busy(selected)));
      button.textContent = busy(selected) ? "查看进度" : mode === "unknown" ? "查询更新结果" : mode === "failed" ? "重试更新" : "立即更新";
      newButton.hidden = !allowNew || selected.readonly;
      message.classList.toggle("sr-only", mode === "running" || mode === "sending" || mode === "checking" || selected.quiet === true);
      if (message.textContent !== text) message.textContent = text;
      if (dialog.open) {
        if (!busy(selected)) dialog.close();
        else byId("hot-progress-stage").textContent = text;
      }
      const {row, newerAttempt, revisionNote} = selected;
      const rows = row?.sources || [];
      const summaryText = row ? describeReceipt(row) : "";
      const otherText = newerAttempt ? "最近一次采集 · " + describeReceipt(newerAttempt) : "";
      if (sourceSummary.textContent !== summaryText) sourceSummary.textContent = summaryText;
      if (otherAttempt.textContent !== otherText) otherAttempt.textContent = otherText;
      sourceSummary.hidden = !summaryText;
      otherAttempt.hidden = !otherText;
      detail.hidden = !(summaryText || otherText || rows.length || revisionNote);
      const signature = JSON.stringify([rows, revisionNote]);
      if (signature === lastRows) return;
      lastRows = signature;
      const states = {success:"成功", failed:"失败", unknown:"结果待确认", not_attempted:"未尝试"};
      detail.querySelector("ul").replaceChildren(...rows.map(source => {
        const reason = reasons[source.reason] || (source.state === "failed" ? "未能读取此订阅" : "");
        return node("li", "", [source.name || source.id, states[source.state] || "结果待确认", reason].filter(Boolean).join(" · "));
      }));
      if (revisionNote) detail.querySelector("ul").append(node("li", "", revisionNote));
    }
    function progress(slot) {
      if (slot !== selected || !isVisible()) return;
      byId("hot-progress-title").textContent = slot.kind === "daily" ? "正在更新今日日榜" : "正在更新最新热点";
      byId("hot-progress-stage").textContent = slot.text;
      if (!dialog.open) dialog.showModal();
    }
    byId("hot-progress-dismiss").addEventListener("click", () => dialog.close());
    function paint(slot, mode, text, {allowNew = false, quiet = false} = {}) {
      Object.assign(slot,{mode, text, allowNew, quiet});
      if (slot === selected) draw();
    }
    function persist(slot, value) {
      if (reader) sessionValue("ce.hot.operation." + reader + "." + slot.kind, value);
    }
    function abort(slot) {
      clearTimeout(slot.timer);
      slot.controller?.abort();
      slot.controller = null;
    }
    function unknown(slot, status) {
      slot.failures++;
      paint(slot, "unknown", "暂时无法确认这次更新。可查询原操作的结果。", {allowNew:status === 404 || slot.failures > 1});
    }
    function accept(slot, op, row) {
      if (row?.operation_id !== op.id || (row.kind && row.kind !== slot.kind) || (op.run && row.run_id !== op.run)) {
        unknown(slot);
        return;
      }
      if (row.run_id) op.run = row.run_id;
      if (row.date) op.date = row.date;
      if (row.state === "running" && op.run) {
        persist(slot,{id:op.id, date:op.date, run:op.run});
        paint(slot,"running","正在读取已启用的来源。收起后可以继续阅读。");
        slot.timer = setTimeout(() => query(slot),1500);
        return;
      }
      const ready = row.state === "ready";
      if (!["ready","failed","interrupted","rejected"].includes(row.state) || (ready && (!op.run || !row.snapshot_id))) {
        unknown(slot);
        return;
      }
      slot.row = slot.result = row;
      const sameDay = slot.kind !== "daily" || !today || !op.date || op.date === today;
      const action = ready ? (partial(row) ? "榜单已更新，部分来源暂不可用。" : "榜单已更新。") : actionMessage(row);
      slot.resultText = sameDay ? action : "";
      persist(slot,{id:op.id, date:op.date, run:op.run, terminal:true});
      paint(slot,ready || row.state === "rejected" ? "idle" : "failed",slot.resultText,{quiet:ready && !partial(row)});
      if (ready && slot === selected && !slot.readonly) showSnapshot(slot.kind,row,op.follow);
      if (row.state === "rejected" && row.reason === "no_enabled_sources" && op.follow && slot === selected) byId("hot-source-settings").click();
    }
    async function query(slot) {
      const op = slot.op;
      if (!op || !isVisible() || slot.controller) return;
      const active = new AbortController();
      slot.controller = active;
      clearTimeout(slot.timer);
      if (slot.mode === "unknown") paint(slot,"checking","正在查询这次更新…");
      try {
        const row = await read(base + "/operations/" + encodeURIComponent(op.id), AbortSignal.any([active.signal,AbortSignal.timeout(10000)]));
        if (slot.controller === active && slot.op === op && isVisible()) accept(slot,op,row);
      } catch (error) {
        if (slot.controller === active && slot.op === op && isVisible()) {
          if (op.restoringTerminal && error.status === 404) {
            slot.op = null;
            persist(slot,null);
            paint(slot,"idle","");
          } else unknown(slot,error.status);
        }
      } finally {
        if (slot.controller === active) slot.controller = null;
      }
    }
    async function start(slot) {
      if (!isVisible() || slot.readonly || slot.controller || busy(slot)) return;
      const op = {id:crypto.randomUUID().replaceAll("-",""), follow:true, sent:false, date:today};
      slot.op = op;
      slot.failures = 0;
      clearTimeout(slot.timer);
      changedView();
      persist(slot,{id:op.id, date:op.date});
      slot.row = slot.result = slot.newerAttempt = slot.revisionNote = null;
      paint(slot,"sending","正在开始采集…");
      progress(slot);
      const active = new AbortController();
      slot.controller = active;
      try {
        const signal = AbortSignal.any([active.signal,AbortSignal.timeout(15000)]);
        if (!reader) {
          const catalog = await read(slot.kind === "daily" ? base : base + "/latest",signal);
          if (slot.controller !== active || !isVisible()) return;
          reader = catalog.reader_id;
          persist(slot,{id:op.id, date:op.date});
        }
        const token = await csrfToken(signal);
        if (slot.controller !== active || !isVisible()) return;
        op.sent = true;
        const row = await read(base + "/refresh",signal,{method:"POST",headers:{"Content-Type":"application/json",
          "X-Session-CSRF":token},body:JSON.stringify({operation_id:op.id,kind:slot.kind})});
        if (slot.op === op && slot.controller === active && isVisible()) accept(slot,op,row);
      } catch (error) {
        if (slot.op !== op || slot.controller !== active || !isVisible()) return;
        if (error.status === 409 && error.receipt) accept(slot,op,error.receipt);
        else if (!op.sent || [400,401,403,409].includes(error.status)) {
          persist(slot,null);
          paint(slot,"failed",reasons[error.message] || "这次更新未开始，请检查连接后重试。");
        } else unknown(slot,error.status);
      } finally {
        if (slot.controller === active) slot.controller = null;
      }
    }
    button.addEventListener("click", () => {
      if (busy(selected)) progress(selected);
      else if (selected.mode === "unknown") { void query(selected); if (busy(selected)) progress(selected); }
      else void start(selected);
    });
    newButton.addEventListener("click", () => { if (selected.allowNew) void start(selected); });
    button.hidden = false;
    return {
      select(kind, readonly = false) {
        if (dialog.open && kind !== selected.kind) dialog.close();
        selected = slots[kind === "latest" ? 1 : 0];
        selected.readonly = readonly;
        draw();
      },
      catalog(summary) {
        today = summary.today || today;
        if (reader || !summary.reader_id) return;
        reader = summary.reader_id;
        for (const slot of slots) {
          const key = "ce.hot.operation." + reader;
          const legacy = slot.kind === "latest" && sessionValue(key);
          const saved = sessionValue(key + "." + slot.kind) || legacy;
          if (legacy) {
            persist(slot,saved);
            sessionValue(key,null);
          }
          if (slot.op) { persist(slot,{id:slot.op.id,date:slot.op.date,run:slot.op.run}); continue; }
          if (!/^[a-f0-9]{32}$/.test(saved?.id || "")) continue;
          if (slot.kind === "daily" && saved.terminal && saved.date && today && saved.date !== today) {
            persist(slot,null);
            continue;
          }
          slot.op = {...saved, sent:true, follow:false, restoringTerminal:saved.terminal};
          paint(slot,"unknown","正在查询上次点击的更新结果…");
          void query(slot);
        }
      },
      observe(kind,version,row,newerAttempt,revisionNote,readonly) {
        this.select(kind,readonly);
        if (busy(selected) || selected.mode === "unknown") return;
        const own = selected.result;
        const failure = own && own.state !== "ready";
        const applies = !readonly && (selected.kind !== "daily" || !today || !selected.op?.date || selected.op.date === today);
        if (own && (own.snapshot_id === version || (failure && applies))) {
          selected.row = own;
          selected.revisionNote = revisionNote;
          selected.newerAttempt = newerAttempt;
          paint(selected,["failed","interrupted"].includes(own.state) ? "failed" : "idle", selected.resultText, {quiet:own.state === "ready" && !partial(own)});
          return;
        }
        if (selected.op && !selected.result && selected.mode === "failed" && applies) return;
        selected.row = row; selected.revisionNote = revisionNote; selected.newerAttempt = newerAttempt;
        paint(selected,["failed","interrupted"].includes(row?.state) ? "failed" : "idle",actionMessage(row));
      },
      leaveView() {
        if (selected.op) selected.op.follow = false;
      },
      activity(state) {
        dialog.dataset.motion = state === "visible" ? "running" : "paused";
        if (state !== "visible" && dialog.open) dialog.close();
        for (const slot of slots) {
          if (state === "visible") {
            if (slot.mode === "unknown" || busy(slot)) void query(slot);
            continue;
          }
          abort(slot);
          if (slot.mode === "sending" && slot.op && !slot.op.sent) {
            persist(slot,null);
            paint(slot,"failed","这次更新未开始，可以重新更新。");
          }
          if (slot.op) slot.op.follow = false;
        }
        if (state === "retired") {
          for (const slot of slots) { slot.op = slot.row = slot.result = slot.newerAttempt = slot.revisionNote = null; paint(slot,"idle",""); }
          button.hidden = true;
        }
      },
    };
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

  function stateMessage(status, edition, missingToday) {
    const {state, reason} = status;
    const parts = [];
    if (missingToday) parts.push("今天的日榜尚未生成，可点「立即更新」生成今日日榜。");
    if (state === "running") parts.push("正在生成本期热点榜。");
    else if (state === "pending") parts.push("本期更新已排队。");
    else if (state === "retry_wait") {
      const retryAt = Date.parse(status.retry_at);
      parts.push(Number.isFinite(retryAt) && retryAt > Date.now()
        ? "将于北京时间 " + beijing.format(retryAt) + " 重试。" : "正在等待重试。");
    } else if (state === "blocked") {
      parts.push("后台采集暂时不可用。");
    } else if (state === "failed") {
      if (reason === "no_enabled_sources") parts.push("请在「来源与更新」中启用至少一个来源。");
      else if (reason === "publish_failed") parts.push("本期榜单未能保存。");
      else if (!missingToday) parts.push("本期暂未更新，请检查「来源与更新」。");
    }
    if (missingToday && !["running", "pending", "retry_wait"].includes(state)) {
      const next = formatTime(status.next_run_at);
      if (next) parts.push("下次计划出榜为北京时间 " + next + "。");
    }
    if (parts.length && edition && missingToday) parts.push("正在显示最近一期。");
    return parts.join(" ");
  }

  function mountRanking() {
    const intro = document.querySelector("#ranking .intro");
    const live = intro.querySelector(".live");
    live.hidden = true;
    live.removeAttribute("title");
    const subtitle = intro.querySelector("h1 + p");
    subtitle.textContent = "今日日榜";
    const stamp = intro.querySelector(".desktop-date");
    stamp.textContent = "";
    const panel = byId("hot-load-status");
    const message = panel.querySelector("span");
    const retry = panel.querySelector("button");
    const list = byId("hot-list");
    const page = document.documentElement;
    const startKind = page.dataset.hotKind, startVersion = page.dataset.hotVersion;
    const dailyView = byId("hot-daily-view"), latestView = byId("hot-latest-view");
    const previous = byId("hot-previous-version");
    byId("hot-views").hidden = false;
    let target = startVersion ? {kind:startKind, version:startVersion} : {kind:"daily"};
    let reader, returnPending = Boolean(startVersion), shown, loadedReceipt, serverToday;
    let receiptVersion, versionReceipt;
    const method = byId("hot-method").querySelector(".method-copy");
    method.replaceChildren(
      node("p", "", "日榜汇总本期收录的 AI 报道，手动更新会重新排名。最新热点展示近 24 小时收录的报道。两张榜都将同一事件的报道归在一起，最多展示 10 件热点。"),
      node("p", "", "热度按近 48 小时的来源计算，同一来源只取最新一次报道，每过 24 小时权重减半。走势按上榜日期记录。"),
    );
    list.addEventListener("click", event => {
      if (event.target.closest(".hr-story") && shown) {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        const card = event.target.closest("[data-event-id]");
        const position = {reader, kind:shown.kind, version:shown.version, event:card.dataset.eventId, y:window.scrollY};
        window.history.replaceState({...window.history.state, hotPosition:position}, "", window.hotPagePath(null, shown.kind, shown.version));
        if (reader) sessionValue("ce.hot.position." + reader, position);
        updates.leaveView();
        target = {kind:shown.kind, version:shown.version};
        returnPending = true;
        return;
      }
      if (event.target.closest("a") || !window.getSelection()?.isCollapsed) return;
      const link = event.target.closest(".hr-card, .hr-row")?.querySelector(".hr-story");
      if (!link) return;
      if (event.ctrlKey || event.metaKey || event.shiftKey) window.open(link.href, "_blank", "noopener");
      else link.click();
    });

    function notice(text, canRetry) {
      if (message.textContent !== text) message.textContent = text;
      panel.hidden = !text;
      retry.hidden = !canRetry;
    }
    let edition, timer, pending;
    let coverDeadline = 0;
    function select(next) {
      suspend();
      target = next;
      dailyView.setAttribute("aria-pressed", String(next.kind === "daily"));
      latestView.setAttribute("aria-pressed", String(next.kind === "latest"));
      updates.select(next.kind, next.kind === "daily" && Boolean(next.version) && !serverToday);
      if (shown && shown.kind !== next.kind) {
        putEdition(next.kind,null,null);
        previous.hidden = true;
        notice("正在读取榜单…",false);
      }
      returnPending = false;
      void refresh();
    }
    const updates = mountUpdates({
      showSnapshot(kind, row, follow) {
        loadedReceipt = row;
        if (follow) select({kind, version:row.snapshot_id});
        else if (target.kind === kind && !target.version && shown?.version !== row.snapshot_id) select({kind});
      },
      changedView() {
        if (shown || target.version) {
          suspend();
          if (shown && shown.kind === target.kind) target = {...shown};
        }
      },
    });
    updates.select(target.kind, target.kind === "daily" && Boolean(target.version));
    for (const [button, kind] of [[dailyView, "daily"], [latestView, "latest"]]) {
      button.addEventListener("click", () => { updates.leaveView(); select({kind}); });
    }
    function putEdition(kind, version, next) {
      byId("hot-schedule-line").hidden = kind !== "daily";
      const changed = shown?.kind !== kind || shown?.version !== version || edition?.generated_at !== next?.generated_at;
      shown = next ? {kind, version} : null;
      if (next) { page.dataset.hotKind = kind; page.dataset.hotVersion = version; }
      else { delete page.dataset.hotKind; delete page.dataset.hotVersion; }
      dailyView.setAttribute("aria-pressed", String(kind === "daily"));
      latestView.setAttribute("aria-pressed", String(kind === "latest"));
      if (changed || !next) {
        coverDeadline = 0;
        if (next) renderCards(list, next.stories); else list.replaceChildren();
      }
      if (next) updateRankingCovers(list, next.stories);
      edition = next;
      if (kind === "latest") {
        subtitle.textContent = next ? next.stories.length + " 件热点 · 最近 24 小时" : "最近 24 小时的热点";
        stamp.textContent = next ? "数据截至 " + formatTime(next.as_of || next.generated_at) + "（北京时间）" : "";
      } else {
        subtitle.textContent = next ? next.stories.length + " 件热点" : "今日日榜";
        const time = next?.as_of ? formatTime(next.as_of).slice(-5) : "";
        stamp.textContent = next ? next.date + " 日榜" + (time ? " · 截至 " + time + "（北京时间）" : "") : "";
      }
      if (shown && returnPending) {
        returnPending = false;
        const position = window.history.state?.hotPosition || (reader && sessionValue("ce.hot.position." + reader));
        if (reader && position?.reader === reader && position.kind === kind && position.version === version) {
          const card = [...list.querySelectorAll("[data-event-id]")].find(el => el.dataset.eventId === position.event);
          card?.querySelector(".hr-story")?.focus({preventScroll:true});
          if (Number.isFinite(position.y)) window.scrollTo(0, position.y);
        }
      }
    }
    function alternate(catalog, kind, next, summary) {
      previous.hidden = true;
      let older = null;
      if (kind === "latest" && next && !next.stories.length) {
        const ref = catalog.last_nonempty;
        if (ref) older = ["latest", ref.snapshot_id, "查看上次有内容的热点 · " + formatTime(ref.as_of)];
        else if (catalog.last_nonempty_daily) older = ["daily", catalog.last_nonempty_daily, "查看 " + catalog.last_nonempty_daily + " 日榜"];
      } else if (kind === "daily") {
        const early = summary.scheduled_daily, current = summary.current_daily;
        if (early && current && (current.version || current.date) !== (early.version || early.date) && next?.date === summary.today) {
          const earlyVersion = early.version || early.date;
          older = shown?.version === earlyVersion
            ? ["daily",current.version || current.date,"返回今日日榜"]
            : ["daily",earlyVersion,"查看 " + formatTime(early.as_of).slice(-5) + " 定时版"];
        } else if (!next && catalog.last_nonempty_daily && catalog.last_nonempty_daily !== summary.today) {
          older = ["daily",catalog.last_nonempty_daily,"查看 " + catalog.last_nonempty_daily + " 日榜"];
        } else if (next && serverToday && next.date !== serverToday && current) {
          older = ["daily",current.version || current.date,"返回今日日榜"];
        }
      }
      if (older) {
        previous.textContent = older[2];
        previous.href = window.hotPagePath(null, older[0], older[1]);
        previous.hidden = false;
      }
    }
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
        const pinned = Boolean(target.version);
        const [primary, index, summary] = await Promise.allSettled([
          read(pinned ? editionPath(target.kind, target.version) : base, controller.signal),
          read(base + "/latest", controller.signal),
          pinned && target.kind === "daily" ? read(base, controller.signal) : null,
        ]);
        if (pending !== controller || !isVisible()) return;
        if (primary.status === "rejected" && (pinned || index.status === "rejected")) throw primary.reason;
        const result = primary.value || {};
        const catalog = index.value || {};
        let unavailable = primary.status === "rejected" ? "日榜暂时无法读取。" :
          index.status === "rejected" ? "即时热点暂时无法读取。" : "";
        const dailySummary = pinned ? summary.value || {} : result;
        const status = dailySummary.status || {};
        serverToday = dailySummary.today || catalog.today || serverToday;
        reader = dailySummary.reader_id || catalog.reader_id || reader;
        updates.catalog({reader_id:reader,today:serverToday});
        const daily = Object.hasOwn(dailySummary,"current_daily") ? dailySummary.current_daily :
          dailySummary.edition && (!serverToday || dailySummary.edition.date === serverToday) ? dailySummary.edition : null;
        const latest = catalog.current;
        let {kind, version} = target;
        if (!pinned && ((kind === "daily" && primary.status === "rejected") || (kind === "latest" && index.status === "rejected"))) {
          if (!shown || shown.kind !== kind) putEdition(kind,null,null);
          notice(unavailable + (edition ? " 已保留当前榜单。" : "可切换榜单，或稍后重新读取。"), true);
          return;
        }
        version ||= kind === "latest" ? latest?.snapshot_id : daily?.version || daily?.date;
        let next = null;
        if (pinned) next = result.edition;
        else if (kind === "daily") next = daily;
        else if (version) next = (await read(editionPath(kind,version),controller.signal)).edition;
        if (pending !== controller || !isVisible()) return;
        let row = null;
        if (version && loadedReceipt?.snapshot_id === version && (!loadedReceipt.kind || loadedReceipt.kind === kind)) {
          row = loadedReceipt;
        } else if (kind === "daily" && next?.receipt?.kind === kind && next.receipt.snapshot_id === version) {
          row = next.receipt;
        } else if (kind === "latest" && version && catalog.last_attempt?.snapshot_id === version) {
          row = catalog.last_attempt;
        }
        if (kind === "latest" && next && !row) {
          if (receiptVersion !== version) {
            try {
              const exact = await read(base + "/runs/" + encodeURIComponent(version), controller.signal);
              if (pending !== controller || !isVisible()) return;
              versionReceipt = exact.snapshot_id === version ? exact : null;
              receiptVersion = version;
            } catch (error) {
              if (pending !== controller || !isVisible()) return;
              // Seeded editions have an actual data time but no per-source receipt.
              versionReceipt = null;
              receiptVersion = error.status === 404 ? version : null;
            }
          }
          row = versionReceipt;
        }
        const instant = kind === "latest" && next;
        const newerAttempt = instant && !pinned && catalog.last_attempt?.run_id !== version ? catalog.last_attempt : null;
        const hasRevision = instant && Number.isInteger(next.settings_revision);
        const comparable = hasRevision && Number.isInteger(catalog.settings_revision);
        let detailNote = "";
        if (comparable && next.settings_revision !== catalog.settings_revision) detailNote = "这份热点生成后设置已变更，更新可应用当前设置。";
        else if (hasRevision && !comparable) detailNote = "生成这版热点时的来源设置版本为 " + next.settings_revision + "。";
        else if (kind === "daily" && status.collection_reason === "hot_history_write_failed") detailNote = "最近一次采集未能保存到榜单历史。";
        const historical = kind === "daily" && next && serverToday && next.date !== serverToday;
        updates.observe(kind,version,row,newerAttempt,detailNote,Boolean(historical));
        putEdition(kind, version, next);
        alternate(catalog, kind, next, dailySummary);
        const publishedToday = daily && daily.date === serverToday;
        const staleEmptyStatus = publishedToday && status.reason === "no_window_observations";
        const missingToday = primary.status === "fulfilled" && !daily;
        const statusText = kind === "daily" && !pinned && !staleEmptyStatus && !(publishedToday && daily.version && daily.version !== daily.date) ? stateMessage(status,edition,missingToday) : "";
        let empty = "";
        if (kind === "latest" && !edition) empty = "暂无即时热点，可点「立即更新」采集。";
        else if (edition && !edition.stories.length) {
          if (row?.successful_sources > 0) empty = partial(row)
            ? "已读取的来源中暂无符合条件的热点。" : "已读取全部来源，暂无符合条件的热点。";
          else empty = statusText ? "所显示的榜单中没有符合条件的事件。" : "本期暂无符合条件的事件。";
        }
        notice([unavailable, statusText, empty].filter(Boolean).join(" "), Boolean(unavailable));
        // Fetch the published edition after the service's next deadline, also on resuming the page.
        scheduledStatus = ["retry_wait", "running", "pending"].includes(status.state);
        if (status.state === "retry_wait") {
          const retryAt = Date.parse(status.retry_at);
          delay = Number.isFinite(retryAt) && retryAt > Date.now() ? retryAt - Date.now() + 1000 : 15000;
        } else if (["running", "pending"].includes(status.state)) delay = 15000;
        else if (Number.isFinite(Date.parse(status.next_run_at))) {
          delay = Math.max(15000, Math.min(3600000, Date.parse(status.next_run_at) - Date.now() + 1000));
        }
      } catch (error) {
        if (pending === controller && isVisible()) notice(error.status === 404 && target.version
          ? "这版热点已过期或不存在，可切换榜单查看其他版本。" : edition ? "暂时无法连接工作台，保留已读取的榜单。" : "暂时无法读取热点榜。", true);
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
      retry.disabled = false;
    }
    retry.addEventListener("click", refresh);
    window.addEventListener("hot-schedule-saved", () => { suspend(); void refresh(); });
    watchActivity(state => {
      updates.activity(state);
      if (state === "visible") {
        void refresh();
        return;
      }
      suspend();
      if (state === "retired") {
        edition = null;
        previous.hidden = true;
        byId("hot-views").hidden = true;
        list.replaceChildren();
        stamp.textContent = "";
        subtitle.textContent = "";
        byId("hot-schedule-line").hidden = true;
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
      const {hotKind, hotVersion} = document.documentElement.dataset;
      const path = hotVersion ? editionPath(hotKind, hotVersion) + "/events/" : base + "/";
      const {story} = await read(path + encodeURIComponent(id), requestSignal);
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

  window.HotDaily = {mountRanking, readStory, storyDetail, scoreText, sourceUrl, watchActivity, isVisible, updateCover, csrfToken};
})();
