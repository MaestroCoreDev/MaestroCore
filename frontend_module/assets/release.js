/* MaestroCore 更新说明：每升一版，登录用户进识别页弹一次；看过就不再弹，等下一版再弹。
   设置页「查看更新」可以一版一版往回翻，回看不算看过。 */
(function () {
  "use strict";

  const KEY = "mc.seenRelease";       // 旧版：只记一条
  const LIST_KEY = "mc.seenReleases"; // 新版：记一整个列表，按版本号约定哪天弹

  // 新的一条加在数组最前面，越往下越旧。
  // 弹窗规则（2026-12-25 用户定的）：每升一版都弹，不分大小版本；只在识别页（index.html，
  // 也就是站点默认落地页）弹；未登录被锁在账号页时不弹，登录/注册后进了识别页才弹；
  // 弹出来就算看过，同一版不再弹，等下一版再弹。major 字段只是历史标记，不再决定弹不弹。
  // 版本节奏：小修小功能先攒着，攒够 20 个才升一位小版本，升之前先问用户；
  // 中版本、大版本由用户开口再说。别一改就进版本号。
  const RELEASES = [
    {
      version: "1.1.5",
      date: "2026-12-25",
      major: false,
      title: "安全收尾：退出全部设备、登录态会过期；删除动画和 AI 讲解修好",
      summary: "这一版把两轮安全复核里点名的 Critical / High / Medium 全部收完，顺手修掉账号页、历史页、节拍器的一串小毛病。下面都是这一版实际在做的事。",
      items: [
        "「退出全部设备」：账号页新增按钮，点一下变红提醒，6 秒内再点一下才真退；其它设备上的登录态一起作废。手滑点一下不会出事。",
        "退出失败说实话：请求没到服务器时会提示「本机已退出，但服务器没确认，其它设备可能还登着」，不再假装全部成功。",
        "登录态有有效期了：最长 30 天，连续 7 天不用自动过期；改密码、管理员强制重置、删号，都会立刻清掉对应的登录态。",
        "服务器不再明文存登录凭证：只留哈希，老凭证第一次用时自动迁移，谁都不会被踢下线。",
        "兑换码入口加固：空码直接拒；传数字、传对象也不再让服务器 500。",
        "登录 / 注册过程原子化：同一账号并发操作不再互相踩，账号列表不会写花。",
        "AI 讲解修好：「模型没有给出解释」的问题处理掉，调用前先探针确认 Key 可用，失败不再粘着用户。",
        "删除确认框：红色改成正红，鼠标悬停「确定」不再变白块，全部主题下都一致。",
        "删除动画：去掉两边向中间缩的过程，只留纵向塌缩、下面往上补位，跟之前说好的手感一致。",
        "节拍器分段必须铺满全曲：AI 给的分段有空洞、有重叠一律不收，回退按谱面速度整曲来，练习提示保留。",
        "手填速度严格 40–208，越界直接报错；OCR 读出多个速度标记时，节拍器也按谱面真值对齐，不再前后打架。",
        "隐私页联系邮箱补齐，「你的权利」那一节不再空着。",
        "回归测试从 10 条加到 30 条：账号、会话、兑换码、节拍器分段都有测试钉着，改坏了当场就知道。"
      ]
    },
    {
      version: "1.1.4",
      date: "2026-12-14",
      major: false,
      title: "账号页：移除账号会「塌下去」，切换账号得先过一道滑块",
      summary: "账号页交互重做：移除账号有收缩动画、删错号的问题修掉；切换账号、登录、注册不分是谁，都要先拖滑块。下面这些就是这一版实际在做的事。",
      items: [
        "移除账号：点「移除」之后那一行会向中间收缩、淡掉，下面的账号顺着往上补位，卡片高度和提示文字一起平滑上移，手感跟历史记录删除一致。",
        "删错号修掉了：移除只认账号名，不再按列表下标取，点哪行就只掉哪行；移完还会提示「已从本机移除 某某」。",
        "移掉当前账号会自动接着登另一个：弹出验证窗，拖一下滑块就切过去，不用重新输密码；一个都不剩才会退出登录。",
        "切换账号加验证：点一下另一个账号会弹出小窗，只拖滑块、不碰密码，验过才真正换身份；弹窗、按钮、滑块全部走主题变量，暗色和彩色主题下都不会蹦出白块。",
        "滑块不再分账号：登录、注册、切换，谁都一样要把方块拖到底；不会再因为输入 MaestroCore 就把验证藏起来，管理员也一样。",
        "一枚口令只能用一次：提交过之后滑块立刻回到起点，下次（哪怕隔一秒）点「登录其他账号」、重新登录、注册，都得重新拖。",
        "服务端同步收紧：/api/account/switch 也要求一次性验证口令，谁都一样，管理员也不放行。",
        "「登录其他账号」不会再丢原来的号：换号前先把当前账号记回本机列表，登完两个号都还在，能直接切。",
        "弹窗关闭方式统一：切换账号的小窗不再挂个「算了」，改成右上角一个圆叉，跟更新说明弹窗一致——点叉、点旁边空白处、按 Esc，三条路都能关。",
        "关掉弹窗的含义：正常切换时关掉就是算了、原地不动；如果是「刚把当前账号移除、顺手要登另一个」那种自动流程，关掉就等于不想登了，会直接退出回登录页。",
        "拖滑块的卡顿压下去了：主题色不再每帧都去读一次页面样式，只在换主题时重算；弹窗毛玻璃从 22px 降到 14px、遮罩从 3px 降到 2px，弱一点的机器上拖动明显跟手。",
        "顺手把滑块模块抽成通用组件，登录卡和切换弹窗各用一份，避免两套逻辑以后改不同步。",
        "版本节奏改了：以后小修小功能先攒着，攒够 10 个才升一个最小位版本号，升之前会先问一句；中版本、大版本按你的话来。",
        "手机端进站卡顿：带毛玻璃的卡片以前是“一边上浮一边模糊”，浏览器每帧都要把背后重算一遍模糊，弱一点的 GPU 直接掉帧。现在手机上进站只淡入、不位移，错峰延迟也取消，0.18 秒落到位置上。",
        "手机端模糊降档：顶栏和卡片的模糊半径 18/24px → 12px（液态玻璃那档也一起压），低配机再压到 9px；极光、流光这两套重特效主题维持实色不模糊，不会被我这次改动重新唤醒。",
        "去掉一份重复下载：每个页面 <head> 里已经引了 eggs.css，app.js 的空闲加载又用另一个版本号引了一遍，同一份 9KB 被下两遍、解析两遍，现在只留一份。"
      ]
    },
    {
      version: "1.1.2",
      date: "2026-12-09",
      major: true,
      title: "今日运势上线；首屏瘦身，低配机器自动降档",
      summary: "这一版把「今日运势」塞进了彩蛋，顺手把首屏体积砍掉一截，识谱上传、多端同步和节拍器也一起收拾了。",
      items: [
        "今日运势：点开直接出数字，不再从 0 往上滚；范围锁死 0–100；抽到 5 分及以下（含 5）会先让你签一份「附加使用条款」，同一天同意过一次就不再弹。",
        "首屏瘦身：更新说明、Bug 反馈、彩蛋三个模块改成空闲期加载，桌面端少加载五十多 KB；手机侧样式表加了媒体条件，桌面浏览器不再为它阻塞渲染。",
        "低配自动降档：4 核 / 4G 内存以下的机器自动把毛玻璃模糊和常驻动画降一档；手动选过玻璃档位或动画开关的，照你的设置来。",
        "识谱上传：可以逐张上移调整顺序、标「第 N 页」；HEIC 在你点上传的那一刻就拦下来，直接告诉你转成 JPG 再来。",
        "多端同步：切回标签页会静默刷新，主题 / 玻璃 / 动画的改动跨标签页即时生效，不用手动刷新。",
        "节拍器：切后台再回来不会漏拍，恢复前台时读数按音频时钟重新对齐。",
        "用户管理：行内显示在线状态和所在页面，管理员可以一键进到某个账号里看，普通账号在设置页完全看不到这块入口。",
        "巡查提示收成导航右侧一个小胶囊，不再单独占一行，鼠标悬停也不再抖。",
        "灵动岛的悬停提示换成自绘气泡，+ / − 图标重新做了居中。"
      ]
    },
    {
      version: "1.1.1",
      date: "2026-12-03",
      major: true,
      title: "极光重做，暗色主题补全；删除动画放慢",
      summary: "极光这套换成真正的极光帘幕，极客绿下的白边、白卡片一并压掉，历史记录的删除动画调到和灵动岛同速。",
      items: [
        "极光重做：冰青天幕 + 绿、青、紫三色竖向光帘从天上垂下来，配星点和冷绿卡片光边，不再和流光溢彩撞脸。",
        "极客绿补全：首页“紧跟谱面练习 / 拍照识别”等入口卡改成暗底绿边，标题不再白字糊在白底上。",
        "暗色浮层收尾：运势球、运势卡、更新说明、删除确认框在极客绿下统一走暗玻璃，收起成圆球也没有白圈了。",
        "删除历史记录的动画放慢：整行收缩 640ms，和灵动岛收起同速，亮一下、消散、下面补位都看得清。",
        "解锁隐藏主题会弹一张主题色的解锁卡：全屏压暗 + 光芒 + 卡面弹出，关掉动画也照样提示。",
        "账号页也吃玻璃档位和动画开关：无玻璃、关动画不再只对首页生效。"
      ]
    },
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

  // 看过的版本集合：先读新列表，再补上旧版写过的那一条，老用户不会被重复弹
  const readSeen = () => {
    let list = [];
    try {
      const raw = localStorage.getItem(LIST_KEY);
      if (raw) list = JSON.parse(raw);
    } catch (e) { list = []; }
    if (!Array.isArray(list)) list = [];
    const old = seen();
    if (old && list.indexOf(old) === -1) list.push(old);
    return new Set(list);
  };

  const markSeen = (v) => {
    if (!v) return;
    const set = readSeen();
    set.add(v);
    try {
      localStorage.setItem(LIST_KEY, JSON.stringify(Array.from(set)));
      localStorage.setItem(KEY, v);
    } catch (e) { /* 忽略 */ }
  };

  // 本地日期 YYYY-MM-DD（留着给以后按日期发公告用）
  const todayStr = () => {
    const d = new Date();
    const p = (n) => (n < 10 ? "0" + n : "" + n);
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  };
  void todayStr;

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  // 历史条目越往后越旧；弹窗只认 RELEASES[0]（最新一版）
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

  function open(rel, opts) {
    const startRel = rel || RELEASES[0];
    const startIdx = Math.max(0, RELEASES.indexOf(startRel));
    if (!RELEASES.length) return;
    if (document.querySelector(".mc-rel-mask")) return;
    // 手动点「查看更新」只是回看，不算看过，免得把还没到公告日的版本提前消掉
    const keepUnseen = !!(opts && opts.noMark);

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
    // 弹窗期间锁住底下的页面：body 固定并按当前滚动量上移，背景冻在原地不跳顶
    // 真实滚动条在 body 上（window.scrollY 恒为 0）。锁背景只关 overflow，再把
    // body.scrollTop 原样按回去：背景停在原地不跳顶，也不破坏玻璃对背景文字的模糊采样
    const scrollY = document.body.scrollTop || document.documentElement.scrollTop || window.scrollY || 0;
    document.documentElement.classList.add("mc-rel-lock");
    document.body.scrollTop = scrollY;
    // 下一帧再上 on，才能跑出场动画
    requestAnimationFrame(() => requestAnimationFrame(() => mask.classList.add("on")));

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      if (!keepUnseen) markSeen(startRel.version);   // 记的是这次弹出来的那一版
      mask.classList.remove("on");
      document.documentElement.classList.remove("mc-rel-lock");
      document.body.scrollTop = scrollY;
      document.documentElement.scrollTop = scrollY;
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
    mask.addEventListener("click", (e) => { if (e.target === mask) close(); });
    // 点空白遮罩、右上角 ×、Esc 都能关
    document.addEventListener("keydown", function keys(e) {
      if (!document.contains(mask)) { document.removeEventListener("keydown", keys); return; }
      if (e.key === "Escape") { close(); document.removeEventListener("keydown", keys); }
      else if (e.key === "ArrowLeft" && idx < TOTAL - 1) paint(idx + 1);
      else if (e.key === "ArrowRight" && idx > 0) paint(idx - 1);
    });
  }

  window.MCRelease = { open: open, releases: RELEASES, latest: RELEASES[0] };

  function boot() {
    // 设置页的「查看更新」：从最新那版开始，可以一版一版往回翻（回看不影响弹窗状态）
    const replay = document.getElementById("btn-release");
    if (replay) replay.addEventListener("click", () => open(RELEASES[0], { noMark: true }));

    // 弹窗只在真站点里弹；地址带 mc-rel-f=1 时允许在 iframe 里弹（测试用）
    const allowInFrame = /(^|[?&])mc-rel-f=1/.test(location.search);
    if (window.MC_PREVIEW && !allowInFrame) return;
    if (window.top !== window.self && !allowInFrame) return;
    if (!RELEASES.length) return;

    // 没登录不弹：登录后在 account 页会跳到识别页，那时读到 token 才弹
    let authed = false;
    try { authed = !!localStorage.getItem("mc.auth"); } catch (e) { authed = false; }
    if (!authed) return;

    const seenSet = readSeen();

    // 只在识别页弹：站点根路径 "/" 和 index.html 都是识别页（默认落地页）。
    // 账号页、历史页、结果页等一律不弹；未登录上面已经拦掉了。
    const page = location.pathname.split("/").pop() || "index.html";
    if (page !== "index.html") return;

    // 每版都弹：最新一版没看过就弹它；弹出来立刻记成看过，
    // 中途刷新、关掉再进来都不再弹，等下一版再弹。
    const latest = RELEASES[0];
    if (!latest || seenSet.has(latest.version)) return;
    markSeen(latest.version);
    open(latest);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
