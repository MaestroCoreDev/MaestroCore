/* MaestroCore 更新说明：大版本首次进站弹窗；设置页「查看更新」可以一版一版往回翻 */
(function () {
  "use strict";

  const KEY = "mc.seenRelease";

  // 新的一条加在数组最前面，越往下越旧。major: true = 大版本（进站弹窗）；不写 major = 小更新（只在弹窗里翻得到）
  const RELEASES = [
    {
      version: "1.0.1",
      date: "2026-11-29",
      title: "流光底色重做，玻璃不刺眼；切换账号修好",
      summary: "把流光溢彩的底色、顶栏和灵动岛的玻璃重新理顺，顺手修了账号切换、节拍器收放岛拖拍。",
      items: [
        "字体回到原来的雅黑一套（Windows 微软雅黑 / Mac 苹方），不再用幼圆。",
        "背景流光回到淡彩：紫、蓝、品红、玫红都压淡了，慢慢转，一直有流动感，不再是一片浓彩。",
        "顶栏和灵动岛加了环境光自适应玻璃：光是从背景那套淡彩里取的，不自己发光，换主题自动换色。",
        "卡顿修掉：全屏模糊不再跟着转，玻璃里的光层也静止下来，只剩动的部分交给显卡。",
        "顶栏字色改对：没点过的导航项是黑色，选中的那项才填主题色底、显示白字。",
        "更新说明收成一行：设置页只留「更新说明 · 查看更新」，点开还能一版一版往回翻历史更新。",
        "节拍器不再断拍、拖拍：灵动岛收起或展开前会先把预排窗口撑大，抖动期间该响的拍早就排进音频时钟。",
        "多账号切换修好：服务端补上切换接口，点账号整行就能换身份，失效的原地重登一次就能接着用。"
      ]
    },
    {
      version: "1.0.0",
      date: "2026-11-29",
      major: true,
      title: "账号系统上线",
      summary: "这是 MaestroCore 的第一个大版本，重点把「账号」和「回家」两件事做完了。",
      items: [
        "网址打开先登录：没登录会被带到账号页，注册或登录后才能用识别、历史、节拍器。",
        "一个账号走天下：历史记录和识别结果跟着账号走，换设备登录同一个人，记录还在。",
        "右下角有你的名字：登录后每个页面右下角挂一个小胶囊，点一下回账号页。",
        "主题解锁更清楚：隐藏配色只给管理员和报 Bug 拿到码的人，流光溢彩旁边会写明怎么解锁。",
        "账号页更素净：登录、注册这一页不再顶着节拍器的灵动岛。"
      ]
    }
  ];

  const seen = () => {
    try { return localStorage.getItem(KEY) || ""; } catch (e) { return ""; }
  };
  const markSeen = (v) => {
    try { localStorage.setItem(KEY, v); } catch (e) { /* 忽略 */ }
  };

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  const newestMajor = () => RELEASES.find((r) => r.major);

  // 1.0.1 是这一版；如果历史里还留着更早的条目，越往后越旧
  const TOTAL = RELEASES.length;

  function cardHtml(rel, idx) {
    const items = (rel.items || []).map((t, i) =>
      '<li class="mc-rel-item" style="--i:' + i + '"><span class="mc-rel-dot"></span><span>' + escapeHtml(t) + "</span></li>"
    ).join("");
    const older = idx < TOTAL - 1;
    const newer = idx > 0;

    return '<div class="mc-rel-head">' +
        '<span class="mc-rel-kicker">更新说明</span>' +
        '<span class="mc-rel-ver">v' + escapeHtml(rel.version) + "</span>" +
        '<span class="mc-rel-date">' + escapeHtml(rel.date || "") + "</span>" +
        '<button class="mc-rel-x" type="button" data-close aria-label="关闭更新说明" title="关闭">' +
          '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>' +
        "</button>" +
      "</div>" +
      '<h2 class="mc-rel-title">' + escapeHtml(rel.title || "更新") + "</h2>" +
      '<div class="mc-rel-body">' +
        (rel.summary ? '<p class="mc-rel-sum">' + escapeHtml(rel.summary) + "</p>" : "") +
        '<ul class="mc-rel-list">' + items + "</ul>" +
      "</div>" +
      '<div class="mc-rel-foot">' +
        '<div class="mc-rel-pager">' +
          '<button class="rel-arrow prev" type="button" data-page="prev"' + (older ? "" : " disabled") + ' title="看更早的版本">← 更早</button>' +
          '<span class="rel-count">' + (idx + 1) + " / " + TOTAL + "</span>" +
          '<button class="rel-arrow next" type="button" data-page="next"' + (newer ? "" : " disabled") + ' title="看更新的版本">更新 →</button>' +
        "</div>" +
      "</div>";
  }

  function open(rel) {
    const startIdx = Math.max(0, RELEASES.indexOf(rel || RELEASES[0]));
    if (!RELEASES.length) return;
    if (document.querySelector(".mc-rel-mask")) return;

    let idx = startIdx;

    const mask = document.createElement("div");
    mask.className = "mc-rel-mask";
    mask.setAttribute("role", "dialog");
    mask.setAttribute("aria-modal", "true");
    mask.setAttribute("aria-label", "更新说明");

    const card = document.createElement("div");
    card.className = "mc-rel-card";
    mask.appendChild(card);

    const paint = (i) => {
      idx = Math.max(0, Math.min(TOTAL - 1, i));
      card.innerHTML = cardHtml(RELEASES[idx], idx);
    };
    paint(idx);

    document.body.appendChild(mask);
    // 弹窗期间锁住底下的页面，滚轮/触控不会“漏”到设置页去
    const scrollY = window.scrollY || window.pageYOffset || 0;
    document.documentElement.classList.add("mc-rel-lock");
    // 下一帧再上 on，才能跑出场动画
    requestAnimationFrame(() => requestAnimationFrame(() => mask.classList.add("on")));

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      markSeen(RELEASES[0].version);   // 无论翻到哪一版，都算看过最新那版
      mask.classList.remove("on");
      document.documentElement.classList.remove("mc-rel-lock");
      window.scrollTo(0, scrollY);
      const done = () => mask.remove();
      if (document.documentElement.getAttribute("data-anim") === "off") done();
      else setTimeout(done, 240);
    };

    // 卡片内容是重画的，所以事件挂在卡片上用委托，翻页也不会失效
    card.addEventListener("click", (e) => {
      const page = e.target.closest("[data-page]");
      if (page && (page.dataset.page === "prev" || page.dataset.page === "next")) {
        paint(idx + (page.dataset.page === "prev" ? 1 : -1));
        return;
      }
      if (e.target.closest("[data-close]")) close();
    });
    mask.addEventListener("click", (e) => { e.stopPropagation(); });
    // 点遮罩、点空白都不关，只有右上角那个 × / Esc 才关
    document.addEventListener("keydown", function keys(e) {
      if (!document.contains(mask)) { document.removeEventListener("keydown", keys); return; }
      if (e.key === "Escape") { close(); document.removeEventListener("keydown", keys); }
      else if (e.key === "ArrowLeft" && idx < TOTAL - 1) paint(idx + 1);
      else if (e.key === "ArrowRight" && idx > 0) paint(idx - 1);
    });
  }

  window.MCRelease = { open: open, releases: RELEASES, latest: RELEASES[0] };

  function boot() {
    // 设置页的「查看更新」：从最新那版开始，可以一版一版往回翻
    const replay = document.getElementById("btn-release");
    if (replay) replay.addEventListener("click", () => open(RELEASES[0]));

    // 弹窗只在真站点里弹；地址带 mc-rel-f=1 时允许在 iframe 里弹（测试用）
    const allowInFrame = /(^|[?&])mc-rel-f=1/.test(location.search);
    if (window.MC_PREVIEW && !allowInFrame) return;
    if (window.top !== window.self && !allowInFrame) return;

    // 只有「最新那一条是大版本」并且没看过时才弹；小更新只在弹窗/设置页里看
    const newest = RELEASES[0];
    if (!newest || !newest.major) return;
    if (seen() === newest.version) return;
    open(newest);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
