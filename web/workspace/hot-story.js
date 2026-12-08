/* Reading view for the local hot list. All times in the UI use Beijing time. */
(() => {
  "use strict";

  const HOUR = 3600000;
  const tz = "Asia/Shanghai";
  const dayFormat = new Intl.DateTimeFormat("zh-CN", { timeZone: tz, month: "short", day: "numeric" });
  const timeFormat = new Intl.DateTimeFormat("zh-CN", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const day = (stamp) => dayFormat.format(new Date(stamp));
  const clock = (stamp) => timeFormat.format(new Date(stamp));
  const dateTime = (stamp) => day(stamp) + " " + clock(stamp);
  const number = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
  const symbols = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const esc = (text) => String(text).replace(/[&<>"']/g, (char) => symbols[char]);
  const icon = (name) => '<svg class="hs-icon" aria-hidden="true"><use href="#icon-' + name + '"></use></svg>';
  const calendar = '<svg class="hs-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v5m10-5v5M3 11h18"/></svg>';
  const arrow = '<svg class="hs-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12H4m6-6-6 6 6 6"/></svg>';
  const sections = [["event-overview", "事件概览"], ["event-reports", "报道时间线"], ["event-heat", "热度走势"]];

  const reportAt = report => report.publishedAt || report.activityAt || report.observedAt;
  const timeKind = {submitted: "收录", updated: "更新", collected: "采集"};

  function reportsByDay(reports, newestFirst) {
    const groups = new Map();
    const sorted = newestFirst ? reports : [...reports].reverse();
    for (const report of sorted) {
      const date = day(reportAt(report));
      if (!groups.has(date)) groups.set(date, []);
      groups.get(date).push(report);
    }
    return groups;
  }

  function showReports(container, reports, newestFirst) {
    const groups = reportsByDay(reports, newestFirst);
    const rows = [];
    for (const [label, items] of groups) {
      rows.push('<h3 class="hs-day">' + esc(label) + '</h3><ol>');
      for (const report of items) {
        const index = reports.indexOf(report);
        const url = window.HotDaily.sourceUrl(report.url);
        const original = url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" aria-label="阅读原文（${esc(report.source)}，新窗口）">阅读原文 <span aria-hidden="true">↗</span></a>` : "";
        rows.push(`<li class="hs-report" id="event-report-${index}" tabindex="-1">
          <time datetime="${esc(reportAt(report))}">${clock(reportAt(report))}${!report.publishedAt && timeKind[report.timeKind] ? " " + timeKind[report.timeKind] : ""}</time>
          <div><div class="hs-report-source">${esc(report.source)}${report.type ? ` <span>· ${esc(report.type)}</span>` : ""}</div>
          <h4>${esc(report.title)}</h4>
          ${report.summary ? `<p>${esc(report.summary)}</p>` : ""}${original}</div>
        </li>`);
      }
      rows.push('</ol>');
    }
    container.innerHTML = rows.join("") || '<p class="hs-note">此快照暂无可核对的报道。</p>';
  }

  function heatStats(heat) {
    const change = heat.change24h;
    return `<dl class="hs-stats">
      <div><dt>当前热度</dt><dd>${Math.round(heat.current)}</dd></div>
      <div><dt>${esc(heat.peakLabel)}</dt><dd>${Number.isFinite(heat.peak) ? Math.round(heat.peak) : "—"} ${heat.peakAt ? '<small>' + dateTime(heat.peakAt) + '</small>' : ''}</dd></div>
      <div><dt>近 24 小时变化</dt><dd>${Number.isFinite(change) ? (change > 0 ? "+" : "") + Math.round(change) + "%" : "—"}</dd></div>
    </dl>`;
  }

  function showHeat(container, heat) {
    const selected = [...heat.series].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    container.innerHTML = `<div class="hs-graph-head">${heatStats(heat)}<span>近 24 小时</span></div>
      <div class="hs-plot"></div><p class="hs-note">${esc(heat.note)}</p>`;
    const plot = container.querySelector(".hs-plot");
    const seen = selected.filter((point) => Number.isFinite(point.value));
    if (seen.length < 2) {
      plot.innerHTML = '<p class="hs-no-plot">当前样本没有足够的逐小时记录。</p>';
      return;
    }
    const start = Date.parse(selected[0].at);
    const range = Date.parse(selected.at(-1).at) - start;
    const max = Math.max(1, ...seen.map((p) => p.value));
    const magnitude = 10 ** Math.floor(Math.log10(max / 4));
    const tick = ([1, 2, 5, 10].find((n) => n * magnitude >= max / 4) || 10) * magnitude;
    const ceiling = Math.ceil(max / tick) * tick;
    const x = (p) => (Date.parse(p.at) - start) / range * 100;
    const y = (p) => (1 - p.value / ceiling) * 100;
    const axis = [];
    const grid = [];
    for (let val = 0; val <= ceiling; val += tick) {
      const pos = (1 - val / ceiling) * 100;
      axis.push(`<span style="top:${pos}%">${number.format(val)}</span>`);
      grid.push(`<path d="M 0 ${pos} H 100" class="hs-gridline"/>`);
    }
    const curves = [];
    let segment = [];
    function finishSegment() {
      if (!segment.length) return;
      const line = segment.map((p, i) => (i ? 'L' : 'M') + x(p).toFixed(2) + ' ' + y(p).toFixed(2)).join(' ');
      const area = line + ' V 100 H ' + x(segment[0]).toFixed(2) + ' Z';
      curves.push(`<path d="${area}" fill="url(#hs-wash)"/><path d="${line}" class="hs-curve"/>`);
      segment = [];
    }
    for (const point of selected) {
      const previous = segment.at(-1);
      if (!Number.isFinite(point.value)) { finishSegment(); continue; }
      if (previous && Date.parse(point.at) - Date.parse(previous.at) > HOUR) finishSegment();
      segment.push(point);
    }
    finishSegment();
    const step = ([1, 2, 3, 6, 12, 24, 48].find((n) => range <= n * 6 * HOUR) || 72) * HOUR;
    const ticks = [];
    for (let t = Math.ceil((start + 8 * HOUR) / step) * step - 8 * HOUR; t <= start + range; t += step) {
      ticks.push(`<span style="left:${100 * (t - start) / range}%">${clock(t) === "00:00" ? day(t) : clock(t)}</span>`);
    }
    plot.innerHTML = `<div class="hs-axis" aria-hidden="true">${axis.join("")}</div>
      <div class="hs-canvas" role="slider" tabindex="0" aria-label="逐小时热度" aria-valuemin="1" aria-valuemax="${seen.length}">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id="hs-wash" x1="0" y1="0" x2="0" y2="1"><stop stop-color="var(--accent)" stop-opacity=".2"/><stop offset="1" stop-color="var(--accent)" stop-opacity="0"/></linearGradient></defs>
        ${grid.join("")}${curves.join("")}</svg>
        <i class="hs-marker" aria-hidden="true"></i><output class="hs-readout" aria-hidden="true" hidden></output>
      </div><div class="hs-xaxis" aria-hidden="true">${ticks.join("")}</div>`;
    const canvas = plot.querySelector(".hs-canvas");
    const marker = plot.querySelector(".hs-marker");
    const readout = plot.querySelector(".hs-readout");
    let current;
    function select(index, show) {
      current = index;
      const point = seen[index];
      const label = dateTime(point.at) + " · 热度 " + number.format(point.value);
      marker.style.left = x(point) + "%";
      marker.style.top = y(point) + "%";
      readout.hidden = !show;
      readout.textContent = label;
      readout.style.left = x(point) <= 50 ? "0" : "auto";
      readout.style.right = x(point) > 50 ? "0" : "auto";
      canvas.setAttribute("aria-valuenow", String(index + 1));
      canvas.setAttribute("aria-valuetext", label);
    }
    const reset = () => select(seen.length - 1, false);
    function pick(event) {
      const bounds = canvas.getBoundingClientRect();
      const pos = (event.clientX - bounds.left) / bounds.width * 100;
      const nearest = seen.reduce((best, p, i) => Math.abs(x(p) - pos) < Math.abs(x(seen[best]) - pos) ? i : best, 0);
      select(nearest, true);
    }
    canvas.addEventListener("pointermove", pick);
    canvas.addEventListener("pointerdown", pick);
    canvas.addEventListener("pointerleave", (event) => { if (event.pointerType === "mouse") reset(); });
    canvas.addEventListener("blur", reset);
    canvas.addEventListener("keydown", (event) => {
      const changes = { ArrowRight: current + 1, ArrowUp: current + 1, ArrowLeft: current - 1, ArrowDown: current - 1, Home: 0, End: seen.length - 1 };
      if (event.key === "Escape") { reset(); return; }
      if (!(event.key in changes)) return;
      event.preventDefault();
      select(Math.max(0, Math.min(seen.length - 1, changes[event.key])), true);
    });
    reset();
  }

  function representativeLink(report) {
    const url = window.HotDaily.sourceUrl(report?.url);
    if (!url) return "";
    return `<div class="hs-latest"><div><strong>代表原文</strong> ${esc(report.source)}</div>
      <a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(report.title)} ↗</a>
      ${report.reason ? `<p class="hs-note">${esc(report.reason)}</p>` : ""}</div>`;
  }

  function showDailyHeat(container, story) {
    const format = window.HotDaily.scoreText;
    const history = story.history.filter(point => Number.isFinite(point.score));
    const ceiling = Math.max(1, ...history.map(point => point.score));
    container.innerHTML = `<p class="hs-daily-score">本期热度 <strong>${format(story.score)}</strong></p>
      <ol class="hs-daily-history" aria-label="每期上榜热度">${history.map(point =>
        `<li><time datetime="${esc(point.date)}">${esc(point.date)}</time>
        <meter min="0" max="${ceiling}" value="${point.score}" aria-label="${esc(point.date)} 热度"></meter>
        <b>${format(point.score)}</b></li>`).join("")}</ol>
      <p class="hs-note">${history.length < 2 ? "历史记录不足两期，暂时无法比较走势。" : "仅列出有上榜记录的日期。"}</p>`;
  }

  function bindSectionNavigation(root) {
    const links = [...root.querySelectorAll(".hs-section-nav a")];
    const targets = links.map((link) => document.getElementById(link.hash.slice(1)));
    const activate = (index) => links.forEach((link, i) => {
      if (i === index) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    });
    const sync = () => {
      const nearEnd = scrollY > 0 && scrollY + innerHeight >= document.documentElement.scrollHeight - 2;
      const threshold = parseFloat(getComputedStyle(targets[0]).scrollMarginTop) + 16;
      const index = targets.findLastIndex((section) => section.getBoundingClientRect().top <= threshold);
      activate(nearEnd ? targets.length - 1 : Math.max(0, index));
    };
    root.querySelectorAll('.hs-section-nav a, .hs-latest a[href^="#"]').forEach((link) => {
      link.addEventListener("click", (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        const target = document.getElementById(link.hash.slice(1));
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
      });
    });
    window.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("resize", sync);
    sync();
  }

  window.renderHotStory = function renderHotStory(root, story, detail) {
    const reports = [...detail.reports].sort((a, b) => Date.parse(reportAt(b)) - Date.parse(reportAt(a)));
    const first = reports.at(-1);
    const newest = reports[0];
    const heat = detail.heat;
    const count = reports.length;
    const sourceCount = detail.daily ? story.sources.length : new Set(reports.map((report) => report.source)).size;
    const reason = detail.daily
      ? `近 48 小时有 <b>${sourceCount}</b> 个来源报道。每个来源只计一次，较近的报道权重更高。`
      : `过去 48 小时，有 <b>${heat.participants48h}</b> 个账号或机构讨论了这件事${Number.isFinite(heat.newParticipants6h) ? `，最近 6 小时新增 <b>${heat.newParticipants6h}</b> 个` : ""}。`;
    root.innerHTML = `<nav class="hs-crumb" aria-label="当前位置">
        <a href="${window.hotPagePath()}">${arrow} 热点榜</a><i aria-hidden="true"></i><span>事件详情</span>
      </nav>
      <header class="hs-header">
        <div class="hs-eyebrow">热点事件 ${detail.status ? `<b>${esc(detail.status)}</b>` : ""}</div>
        <h1>${esc(story.title)}</h1>
        <div class="hs-meta">
          <span>${icon("doc")}<b>${count}</b> 篇报道</span>
          <span>${icon("user")}<b>${sourceCount}</b> 个报道来源</span>
          ${first ? `<span>${calendar}<b>${day(reportAt(first))}</b> ${first.publishedAt ? "首报" : "最早记录"}</span>` : ""}
          ${newest ? `<span>${icon("clock")}<time datetime="${esc(reportAt(newest))}">${day(reportAt(newest))}更新</time></span>` : ""}
        </div>
      </header>
      <nav class="hs-nav-wrap" aria-label="事件内容导航"><div class="hs-section-nav">
        ${sections.map(([id, label]) => `<a href="#${id}">${label}${id === "event-reports" ? ` <span>${count}</span>` : ""}</a>`).join("")}
      </div></nav>
      <div class="hs-columns"><div class="hs-reading">
        <section class="hs-panel hs-overview" id="event-overview" tabindex="-1">
          <header><h2>先了解这件事</h2><small>事件摘要</small></header>
          <div class="hs-digest">${detail.overview.map((p) => `<p>${esc(p)}</p>`).join("")}</div>
          ${detail.daily ? '<div class="hs-cover" hidden></div>' : ""}
          ${detail.daily ? representativeLink(detail.representative) : newest ? `<div class="hs-latest"><div><strong>最新进展</strong> <time datetime="${esc(reportAt(newest))}">${dateTime(reportAt(newest))}</time></div>
          <a href="#event-report-0">${esc(newest.title)} <span aria-hidden="true">›</span></a></div>` : ""}
        </section>
        <section class="hs-panel hs-timeline" id="event-reports" tabindex="-1">
          <header><div><h2>报道时间线</h2><p>沿着报道，了解事件的不同侧面。</p></div>
          <select aria-label="报道顺序"${count < 2 ? " hidden" : ""}><option value="desc">最新在前</option><option value="asc">最早在前</option></select></header>
          <div class="hs-report-list"></div>
          <p class="hs-note">${esc(detail.timeNote)}</p>
        </section>
        <section class="hs-panel hs-heat" id="event-heat" tabindex="-1">
          <header><h2>本事件热度走势</h2></header><div class="hs-heat-content"></div>
        </section>
      </div><aside class="hs-aside" aria-label="事件背景">
        <section class="hs-panel"><h2>为什么热</h2><p>${reason}</p><p><a href="${window.hotPagePath()}">返回热点榜</a></p></section>
        ${detail.topics.length ? `<section class="hs-panel"><h2>主题</h2><div class="hs-topics">${detail.topics.map((t) => `<span>${esc(t)}</span>`).join("")}</div></section>` : ""}
        ${first ? `<section class="hs-panel hs-record"><h2>事件记录</h2><dl>
          <div><dt>${first.publishedAt ? "最早报道" : "最早记录"}</dt><dd>${dateTime(reportAt(first))}</dd></div>
          <div><dt>最近更新</dt><dd>${dateTime(reportAt(newest))}</dd></div></dl></section>` : ""}
      </aside></div>`;
    if (detail.daily) window.HotDaily.updateCover(root.querySelector(".hs-cover"), story, {linkOriginal:true});
    const rows = root.querySelector(".hs-report-list");
    const order = root.querySelector(".hs-timeline select");
    showReports(rows, reports, true);
    order.addEventListener("change", () => showReports(rows, reports, order.value === "desc"));
    const chart = root.querySelector(".hs-heat-content");
    if (detail.daily) showDailyHeat(chart, story);
    else showHeat(chart, heat);
    bindSectionNavigation(root);
  };
})();
