/* Offline sample, based on the AIHOT ranking at 2026-11-30 09:45 Beijing time.
 * Hourly values describe relative chart height; null marks unavailable comparisons. */
(() => {
  "use strict";

  // When the external cover or avatar is unavailable, its HTML counterpart remains visible.
  const coverUrl = "https://pbs.twimg.com/media/HYKWyM_a8AAf04x.png";

  const sources = [
    ["TechCrunch：AI", "https://techcrunch.com/wp-content/uploads/2015/02/cropped-cropped-favicon-gradient.png?w=32", "TC", "#078449"],
    ["IT之家·人工智能", "https://www.ithome.com/img/t.png", "IT", "#c32c38"],
    ["Rohan Paul", "https://pbs.twimg.com/profile_images/1816185267037859840/Fd18CH0v_bigger.jpg", "RP", "#315468"],
    ["The Decoder：AI News", "https://the-decoder.com/resources/favicons/apple-touch-icon-60x60.png?v=3", "D", "#2462e8"],
    ["Hacker News：AI 热帖", "https://hn.algolia.com/public/algolia-mark-rounded-orange.png", "Y", "#ff6600"],
    ["Philipp Schmid", "https://pbs.twimg.com/profile_images/2066207048648323072/u-UPEKOH_bigger.jpg", "PS", "#334761"],
    ["Lauren Tan", "https://pbs.twimg.com/profile_images/2093473719830315008/oo09g1Ov_bigger.jpg", "LT", "#825969"],
    ["公众号：MiniMax", "https://mmbiz.qpic.cn/mmbiz_png/q4wL2iaHZfGkGQhHZ7wGA1e5ASg2ib9UyTOuic4aKseDSHO5WIWnIyeJoKic6Ltnu0AZGV1VQhZUmLJLTyia2CzzATg/0?wx_fmt=png", "M", "#8f55bc"],
  ];

  const stories = [
    {
      id: "840b7bfa-805e-41d3-b87e-0ba20fb08d69",
      title: "OpenAI 反诉苹果窃密并向供应商施压",
      summary: "苹果此前以商业秘密纠纷起诉 OpenAI。后者在加州法院递交反诉，称离职工程师带走了供应商资料，并指苹果干预其与硬件供应商的合作。两家公司关于数据来源和供应商接触方式的争议仍待法院审理。",
      latest: "OpenAI 在反诉中指控苹果干预供应商合作并获取商业秘密",
      heat: 86, change: 0, total: 18, editors: [0],
      people: ["36氪·AI", "界面新闻", "DEV Community", "网易科技", "凤凰科技", "东方财富", "BBC Technology", "@mark_k", "虎嗅", "新浪科技"],
      history: [93, 97, 99, 97, 100, 97, 94, 92, 89, 87, 88, 85, 83, 80, 78, 76, 74, 72, 63, 55, 50, 46, 51, 48, 53],
    },
    {
      id: "0ee9cdd0-473b-419d-a801-618802c7841e",
      title: "Epic CEO 称 Claude 把研究误判为蒸馏，Anthropic 回应",
      summary: "Epic Games 负责人称自己用 Claude 讨论编程时被提示可能在蒸馏模型。Anthropic 团队回应了长任务中可能出现的过度谨慎问题。",
      heat: 76, change: -16, total: 18, editors: [1, 0],
      people: ["t3n", "DEV Community", "cnBeta", "新浪科技", "凤凰科技", "Oran Ge", "Amjad Masad", "青龍聖者", "Dave Shapiro", "华尔街见闻", "创业邦", "Andrew Curran", "Unite.AI", "Techmeme", "36氪·AI"],
      history: [56, 55, 100, 97, 94, 92, 89, 91, 100, 97, 94, 89, 87, 84, 82, 79, 77, 75, 73, 80, 77, 75, 73, 71, 69],
    },
    {
      id: "ee73cd5a-f9fb-4e58-8835-c9b40881edfe",
      title: "马斯克称谷歌有意增租 SpaceX 的算力",
      summary: "马斯克谈到算力需求时称，谷歌对追加租用 SpaceX 计算资源表现出兴趣。谷歌尚未公布是否扩大合作以及具体规模。",
      heat: 57, change: 0, total: 10, editors: [2, 1],
      people: ["网易科技", "东方财富", "TNW", "凤凰科技", "@mark_k", "铁锤人", "cnBeta", "华尔街见闻"],
      history: [72, 70, 68, 66, 64, 83, 80, 100, 97, 94, 92, 89, 87, 84, 82, 94, 92, 89, 87, 84, 82, 79, 77, 85, 89],
    },
    {
      id: "04ee4171-a508-4e8c-afaf-ce1cf5492560",
      title: "数学家谈 AI 对 RSA 加密的威胁",
      summary: "密码学研究者正在讨论 AI 的数学能力会怎样影响 RSA 的安全性。目前有关数学突破的说法仍待验证，业界也在重新评估加密系统的迁移进度。",
      heat: 53, change: 60, badge: "发酵中", total: 7, editors: [3],
      people: ["马东锡 NLP", "Semafor", "Techmeme", "新浪科技", "麻省理工科技评论中国", "东方财富"],
      history: [24, 23, 23, 22, 21, 21, 20, 20, 19, 18, 18, 35, 34, 33, 32, 48, 47, 46, 44, 59, 57, 51, 85, 100, 97],
    },
    {
      id: "6dfe479f-98d9-42b7-9cc2-37e77383c4e4",
      title: "马斯克谈 AI 推动 SpaceX 与 Tesla 融合，外媒称双方接近换股合并",
      summary: "在一次峰会上，马斯克讨论了两家公司的 AI 软件、机器人与芯片设计工作。媒体随后报道了换股交易的可能性，企业方面尚未确认相关安排。",
      heat: 38, change: 916, badge: "爆", total: 4, editors: [2],
      people: ["新浪科技", "华尔街见闻", "东方财富"],
      history: [8, 8, 7, 7, 7, 7, 7, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, 34, 50, 100],
    },
    {
      id: "66215103-2038-4342-8972-8e07c6c043aa",
      title: "用户反馈 Claude 在机器学习研究和翻译中的表现",
      summary: "有开发者在社区分享实验，称模型交付的训练代码与请求存在出入。另一些用户讨论了文本翻译中遇到的问题，具体表现来自各自的使用记录。",
      heat: 33, change: -16, total: 8, editors: [4],
      people: ["V2EX", "Larry & Leo & Lucky", "Andrew Curran", "Sholto Douglas", "Ding", "Oran Ge", "歸藏"],
      history: [100, 93, 90, 83, 81, 79, 76, 91, 89, 82, 80, 77, 92, 85, 83, 83, 76, 74, 72, 70, 68, 66, 64, 62, 60],
    },
    {
      id: "36769627-e0d6-437a-b6d6-da1956416b5b",
      title: "腾讯 Chatterfly 输入法开启安卓内测，语音助手即将亮相",
      summary: "腾讯的 Chatterfly 输入法正邀请安卓用户试用。用户可以用语音起草文字、翻译或整理内容，接下来还有面向更多场景的语音助手。",
      heat: 31, change: -16, total: 5, editors: [1],
      people: ["第一财经", "新浪科技", "cnBeta", "网易科技"],
      history: [null, null, null, null, null, null, null, 64, 85, 82, 80, 78, 100, 97, 94, 92, 89, 86, 84, 82, 79, 77, 75, 73, 71],
    },
    {
      id: "2e13a462-3c98-4b0c-98ea-cbf3c5e7806c",
      title: "杨立昆谈纯文本训练与人类智能的距离",
      summary: "杨立昆在访谈中将大模型的文本输入量与儿童接触的感官信息进行比较，强调理解物理世界、空间和因果关系还需要更多形式的学习。",
      heat: 26, change: 202, badge: "发酵中", total: 3, editors: [1],
      people: ["新浪科技", "阿易 AI Notes"], history: [],
    },
    {
      id: "c5a83654-1790-4dcb-a81d-b9c5fad55254",
      title: "Lauren Tan 分享用 /poteto-mode 整理代码库的提示词",
      summary: "一份在开发者之间转发的提示词，让智能体阅读提交历史、缺陷记录和审查意见，找出重复出现的问题，再用类型检查和回归测试验证改动。",
      heat: 23, change: -16, total: 4, editors: [5, 6],
      people: ["Vaibhav Srivastav", "Daniel Miessler"],
      history: [59, 57, 55, 54, 52, 51, 49, 48, 46, 45, 44, 76, 74, 72, 70, 68, 100, 97, 94, 92, 89, 87, 84, 82, 79],
    },
    {
      id: "470de0b8-1a78-460e-9e79-ae8956673780",
      title: "MiniMax 公布内部模型重构闭源软件实验",
      summary: "MiniMax 介绍了一项多智能体编程评估，内部模型尝试分析软件接口并重建实现。公司披露了测试规模和过程，结果来自团队自己的评估。",
      heat: 22, change: -16, total: 4, editors: [7, 1],
      people: ["新浪科技", "网易科技"],
      history: [21, 20, 20, 19, 18, 18, 17, 46, 45, 100, 97, 94, 92, 89, 87, 84, 82, 79, 77, 75, 73, 71, 69, 67, 65],
    },
  ];

  const pad = n => String(n).padStart(2, "0");
  const editorNames = story => story.editors.map(index => sources[index][0]);
  const allNames = story => [...editorNames(story), ...story.people];
  const escapeHtml = value => String(value).replace(/[&<>"']/g, c => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));

  function badge(story) {
    if (!story.badge) return "";
    const rising = story.badge === "发酵中";
    return `<span class="hr-badge ${rising ? "hr-rising" : "hr-surge"}" title="${rising ? "讨论仍在增加" : "讨论快速增加"}">${escapeHtml(story.badge)}</span>`;
  }

  function delta(change) {
    const label = change === 0 ? "持平" : `${change > 0 ? "↑" : "↓"} ${Math.abs(change)}%`;
    return `<span class="hr-delta${change > 0 ? " hr-surge" : ""}" title="较 6 小时前">${label}</span>`;
  }

  function trendLine(story) {
    if (!story.history.length) return '<span class="hr-chart hr-chart-empty" aria-label="暂无可比较的走势"></span>';
    const segments = [];
    let points = [];
    story.history.forEach((value, i) => {
      if (value === null) {
        if (points.length) segments.push(points);
        points = [];
      } else {
        points.push([Number((100 * i / (story.history.length - 1)).toFixed(2)), 100 - value]);
      }
    });
    if (points.length) segments.push(points);
    const gradient = 'hr-gradient-' + story.id;
    const lines = segments.map(segment => {
      const [startX, startY] = segment[0];
      let line = `M ${startX} ${startY}`;
      for (let i = 1; i < segment.length; i++) {
        const [x0, y0] = segment[i - 1];
        const [x, y] = segment[i];
        const mid = (x0 + x) / 2;
        line += ` C ${mid} ${y0}, ${mid} ${y}, ${x} ${y}`;
      }
      const endX = segment[segment.length - 1][0];
      return `<path d="${line} L${endX} 100 H${startX} Z" fill="url(#${gradient})"/>
        <path class="hr-line" d="${line}" vector-effect="non-scaling-stroke"/>`;
    }).join("");
    const [x, y] = segments[segments.length - 1].at(-1);
    const endpoint = `M${x} ${y}h0`;
    return `<svg class="hr-chart" viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="近 24 小时热度走势${story.history.includes(null) ? "，部分时段不可比较" : ""}">
      <defs><linearGradient id="${gradient}" x1="0" y1="0" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".2"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs>
      ${lines}
      <path d="${endpoint}" stroke="currentColor" opacity=".18" stroke-width="11" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
      <path d="${endpoint}" stroke="var(--surface)" stroke-width="6.5" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
      <path d="${endpoint}" stroke="currentColor" stroke-width="4.5" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
    </svg>`;
  }

  function sourceImage(url, attributes) {
    return `<img src="${escapeHtml(url)}" alt="" referrerpolicy="no-referrer" decoding="async" ${attributes}>`;
  }

  function cover() {
    // An editorial illustration of a highlighted filing, readable without network access.
    const lines = [
      "Questions about confidential documents and the movement of employees are at the centre of this dispute.",
      "The filing describes an engineer who left the company and returned to a former employer.",
      "The companies disagree over the use of internal procedures and supplier information.",
      "This account presents the allegations as set out in the complaint.",
      "Commercial relationships with hardware suppliers are also at issue in the proceedings.",
      "The court will determine the facts after reviewing evidence from the parties.",
    ];
    const page = lines.map((line, i) =>
      `<div data-line="${i + 9}">${i < 4 ? `<mark>${line}</mark>` : line}</div>`
    ).join("");
    return `<div class="hr-image"><div class="hr-document" aria-hidden="true"><b>INTRODUCTION</b>${page}</div>
      ${sourceImage(coverUrl, 'width="1140" height="1200" fetchpriority="high"')}</div>`;
  }

  function participants(story) {
    const images = story.editors.map(i => {
      const [, url, initials, color] = sources[i];
      return `<span aria-hidden="true" class="hr-avatar" style="--face-bg:${color};--face-ink:white">${initials}${sourceImage(url, 'width="20" height="20"')}</span>`;
    }).join("");
    const extra = story.total - story.editors.length;
    return `<button type="button" class="hr-faces" data-story="${story.id}" aria-expanded="false" aria-controls="hr-people" aria-label="${story.total} 位参与者，查看名单" title="${escapeHtml(allNames(story).join("、"))}">${images}${extra ? `<span class="hr-extra">+${extra}</span>` : ""}</button>`;
  }

  function storyLink(story) {
    return `<a class="hr-story" href="${window.hotPagePath(story.id)}">${escapeHtml(story.title)}</a>`;
  }

  function rankBar(story, rank) {
    return `<div class="hr-rankbar"><span class="hr-rank hr-rank-${rank}">NO.${pad(rank)}</span>${badge(story)}${delta(story.change)}</div>`;
  }

  function leadCard(story) {
    return `<article class="hr-card hr-lead">
      ${rankBar(story, 1)}
      <div class="hr-feature">
        <div><h2>${storyLink(story)}</h2><p class="hr-summary">${escapeHtml(story.summary)}</p></div>
        ${cover()}
      </div>
      <div class="hr-lead-bottom">
        <div class="hr-voices"><p class="hr-latest"><strong>最新进展</strong>${escapeHtml(story.latest)}</p>
          <div class="hr-credit">${participants(story)}<span><span>${escapeHtml(editorNames(story).join("、"))} 报道</span><i>·</i><span>${story.total} 位参与者</span></span></div>
        </div>
        <div class="hr-metric">${trendLine(story)}<div><b>${story.heat}</b><small>热度指数</small></div></div>
      </div>
    </article>`;
  }

  function runnerCard(story, rank) {
    return `<article class="hr-card hr-runner">
      ${rankBar(story, rank)}
      <h2>${storyLink(story)}</h2><p class="hr-summary">${escapeHtml(story.summary)}</p>
      <div class="hr-runner-bottom">
        <div class="hr-byline">${participants(story)}<span>${story.editors.length} 个来源 · ${story.total} 位参与者</span></div>
        <div class="hr-metric">${trendLine(story)}<b>${story.heat}</b></div>
      </div>
    </article>`;
  }

  function storyRow(story, rank) {
    return `<li class="hr-row">
      <span class="hr-number" aria-label="热度排名第 ${rank} 位">${pad(rank)}</span>
      <div class="hr-copy"><h3>${storyLink(story)}${badge(story)}</h3><p class="hr-summary">${escapeHtml(story.summary)}</p></div>
      <div class="hr-row-faces">${participants(story)}<span>${story.editors.length} 个来源</span></div>
      ${trendLine(story)}
      <div class="hr-row-score"><b>${story.heat}</b>${delta(story.change)}</div>
    </li>`;
  }

  let openButton;
  function closePeople() {
    if (!openButton) return;
    openButton.setAttribute("aria-expanded", "false");
    document.getElementById("hr-people")?.remove();
    openButton = undefined;
  }

  function showPeople(button) {
    const same = button === openButton;
    closePeople();
    if (same) return;
    const story = stories.find(item => item.id === button.dataset.story);
    const popup = document.createElement("div");
    popup.id = "hr-people";
    popup.className = "hr-popup";
    popup.setAttribute("role", "dialog");
    popup.setAttribute("aria-label", "参与讨论的来源");
    const names = allNames(story);
    popup.textContent = names.join("、");
    if (story.total > names.length) {
      const extra = document.createElement("small");
      extra.textContent = `另有 ${story.total - names.length} 位未列出`;
      popup.append(extra);
    }
    document.body.append(popup);
    const bounds = button.getBoundingClientRect();
    popup.style.left = Math.max(8, Math.min(bounds.left, document.documentElement.clientWidth - popup.offsetWidth - 8)) + "px";
    if (window.innerHeight - bounds.bottom > 240) {
      popup.style.top = bounds.bottom + 6 + "px";
    } else {
      popup.style.bottom = window.innerHeight - bounds.top + 6 + "px";
    }
    openButton = button;
    button.setAttribute("aria-expanded", "true");
  }

  function handleCardClick(event) {
    const button = event.target.closest(".hr-faces");
    if (button) {
      showPeople(button);
      return;
    }
    // Leave normal link actions and text selection to the browser.
    if (event.target.closest("a") || window.getSelection()?.isCollapsed === false) return;
    const link = event.target.closest(".hr-card, .hr-row")?.querySelector(".hr-story");
    if (!link) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey) window.open(link.href, "_blank", "noopener");
    else link.click();
  }

  document.addEventListener("pointerdown", event => {
    if (openButton && !event.target.closest(".hr-popup, .hr-faces")) closePeople();
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && openButton) {
      openButton.focus({preventScroll: true});
      closePeople();
    }
  });
  window.addEventListener("resize", closePeople);
  window.addEventListener("scroll", closePeople, { passive: true });

  window.findHotStory = id => stories.find(story => story.id === id);

  window.renderHotCards = container => {
    closePeople();
    container.innerHTML = `<section class="hr-top" aria-label="热度前三">
      ${leadCard(stories[0])}${runnerCard(stories[1], 2)}${runnerCard(stories[2], 3)}
      </section>
      <section class="hr-rest" aria-label="其余热点">
        <div class="hr-rest-heading"><h2>继续看 <span>No.04–10</span></h2><small>参与者 · 24 小时走势 · 热度指数</small></div>
        <ol class="hr-list" start="4">${stories.slice(3).map((story, i) => storyRow(story, i + 4)).join("")}</ol>
      </section>`;
    container.querySelectorAll("img").forEach(img => {
      const showImage = () => img.classList.add("hr-loaded");
      const showFallback = () => img.remove();
      img.addEventListener("load", showImage, { once: true });
      img.addEventListener("error", showFallback, { once: true });
      if (img.complete) {
        if (img.naturalWidth) showImage();
        else showFallback();
      }
    });
    container.removeEventListener("click", handleCardClick);
    container.addEventListener("click", handleCardClick);
  };
})();
