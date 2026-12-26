/* MaestroCore 前端公共脚本：接口请求、主题、结果渲染、上传流程 */
(function () {
  "use strict";

  const MC = (window.MC = window.MC || {});

  /* ---------------- 基础请求 ---------------- */
  /* 离线预览：直接双击 html 时（file://）没有服务，用内联数据顶上 */
  function offline(path) {
    const P = window.MC_PREVIEW;
    if (!P) return undefined;
    if (path === "/api/theme") return P.theme || { theme: "默认", unlocked: false };
    if (path === "/api/latest") return P.latest || { empty: true };
    if (path === "/api/history") return P.history || [];
    if (path === "/api/sponsors") return P.sponsors || { sponsors: [] };
    if (path.startsWith("/api/result/")) {
      const no = path.split("/").pop();
      return (P.results || {})[no] || { error: "离线预览里没有这条记录" };
    }
    return { ok: false, msg: "这是离线预览页面，不能提交或写入。要用真功能请双击 启动网页.bat。" };
  }

  async function api(path, options) {
    if (window.MC_PREVIEW) return offline(path);
    const opt = Object.assign({ headers: { "Content-Type": "application/json" } }, options || {});
    opt.headers = Object.assign({}, opt.headers);
    /* 登录令牌同时走请求头：以前只靠 cookie mc_auth，Firefox 拦第三方 cookie、
       或者访问地址从 IP 换成域名时，cookie 就没了 —— 页面底部挂着账号名，
       点识别却报“先登录”。头里带一份，cookie 丢了也照样认得出人。 */
    try {
      const tok = localStorage.getItem("mc.auth");
      if (tok && !opt.headers["X-MC-Auth"]) opt.headers["X-MC-Auth"] = tok;
    } catch (_) { /* 隐私模式存不了就还是走 cookie */ }
    const resp = await fetch(path, opt);
    if (!resp.ok) {
      let detail = "";
      try { detail = (await resp.json()).error || ""; } catch (_) { /* ignore */ }
      const err = new Error(detail || ("接口返回 " + resp.status));
      err.status = resp.status;      // 409 要在上传流程里单独处理（等上一单收尾再自动重试）
      if (resp.status === 401) MC.authExpired(detail);
      throw err;
    }
    return resp.json();
  }
  MC.api = api;
  MC.get = (p) => api(p);
  MC.post = (p, body) => api(p, { method: "POST", body: JSON.stringify(body || {}) });

  /* 登录态过期：后端说没登录，但页面上还挂着账号名，会出现
     “右下角显示 MaestroCore、点识别却报先登录” 这种自相矛盾的画面。
     这里统一收口：清本地 token → 弹一条能点的提示 → 点一下跳账号页重登。 */
  let _authTipAt = 0;
  MC.authExpired = function (detail) {
    try { localStorage.removeItem("mc.auth"); } catch (_) { /* ignore */ }
    if (/account\.html$/.test(location.pathname)) return;   // 登录页自己别弹
    if (Date.now() - _authTipAt < 6000) return;             // 短时间多次 401 只弹一次
    _authTipAt = Date.now();

    let bar = document.getElementById("mc-auth-tip");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "mc-auth-tip";
      bar.style.cssText = [
        "position:fixed", "top:calc(10px + env(safe-area-inset-top, 0px))", "left:50%",
        "transform:translateX(-50%) translateY(-14px)",
        "z-index:9700", "width:min(430px, calc(100vw - 24px))",
        "display:flex", "align-items:center", "gap:10px",
        "padding:11px 14px", "border-radius:14px", "cursor:pointer",
        "background:color-mix(in srgb, var(--mc-surface, #fff) 84%, transparent)",
        "backdrop-filter:blur(16px) saturate(180%)",
        "-webkit-backdrop-filter:blur(16px) saturate(180%)",
        "border:1px solid color-mix(in srgb, #e2564f 34%, transparent)",
        "box-shadow:0 14px 34px rgba(16,20,40,.18)",
        "font-size:13px", "line-height:1.5", "color:var(--mc-text, #23252b)",
        "opacity:0", "transition:opacity .22s ease, transform .3s cubic-bezier(.16,1,.3,1)"
      ].join(";");
      bar.innerHTML =
        '<span style="flex:0 0 auto;font-size:15px">🔒</span>' +
        '<span style="flex:1 1 auto;min-width:0">登录过期了，点这里重新登录</span>' +
        '<span style="flex:0 0 auto;color:var(--mc-accent, #6b7cff);font-size:12.5px">去登录 ›</span>';
      bar.addEventListener("click", () => {
        // 登录成功后回到当前页：项目里已有的约定是 localStorage 的 mc.next（只认本目录 html）
        try {
          const here = location.pathname.replace(/^\/+/, "").replace(/^.*\//, "") + location.search;
          localStorage.setItem("mc.next", /^[A-Za-z0-9_\-]+\.html(\?.*)?$/.test(here) ? here : "index.html");
        } catch (_) { /* ignore */ }
        location.href = "account.html";
      });
      document.body.appendChild(bar);
    }
    requestAnimationFrame(() => {
      bar.style.opacity = "1";
      bar.style.transform = "translateX(-50%) translateY(0)";
    });
    clearTimeout(bar._hide);
    bar._hide = setTimeout(() => {
      bar.style.opacity = "0";
      bar.style.transform = "translateX(-50%) translateY(-14px)";
    }, 12000);
  };

  /* 排队提示：玻璃态浮动卡片，只在 /api/analyze 返回 queued 时出现。
     自己建 DOM + 内联样式，不碰任何已有 CSS，删掉这段就完全回到原样。 */
  MC.queueTip = function (position) {
    if (window.MC_PREVIEW) return;
    let box = document.getElementById("mc-queue-tip");
    if (!box) {
      box = document.createElement("div");
      box.id = "mc-queue-tip";
      box.setAttribute("role", "status");
      box.style.cssText = [
        "position:fixed", "left:50%", "transform:translateX(-50%) translateY(14px)",
        "bottom:calc(24px + env(safe-area-inset-bottom, 0px))",
        "z-index:9600", "width:min(420px, calc(100vw - 32px))",
        "padding:14px 16px 13px", "border-radius:18px",
        "display:flex", "gap:12px", "align-items:flex-start",
        "background:color-mix(in srgb, var(--mc-surface, #fff) 82%, transparent)",
        "backdrop-filter:blur(18px) saturate(180%)",
        "-webkit-backdrop-filter:blur(18px) saturate(180%)",
        "border:1px solid color-mix(in srgb, var(--mc-border, #e6e7ec) 78%, transparent)",
        "box-shadow:0 18px 48px rgba(16,20,40,.22), inset 0 1px 0 rgba(255,255,255,.75)",
        "opacity:0", "pointer-events:none",
        "transition:opacity .26s ease, transform .34s cubic-bezier(.16,1,.3,1)",
        "color:var(--mc-text, #23252b)"
      ].join(";");
      box.innerHTML = [
        '<div style="flex:0 0 auto;width:34px;height:34px;border-radius:50%;display:flex;align-items:center;justify-content:center;',
        'background:color-mix(in srgb, var(--mc-accent, #6b7cff) 16%, transparent);color:var(--mc-accent, #6b7cff);font-size:15px">⏳</div>',
        '<div style="flex:1 1 auto;min-width:0">',
        '<div style="font-size:14px;font-weight:650;margin:1px 0 3px">正在排队</div>',
        '<div style="font-size:12.5px;line-height:1.6;color:var(--mc-text-muted, #6f727b)" data-role="body"></div>',
        '</div>',
        '<button type="button" aria-label="关闭" style="flex:0 0 auto;width:26px;height:26px;border-radius:50%;border:0;',
        'background:transparent;color:var(--mc-text-muted, #8a8d96);font-size:15px;line-height:1;cursor:pointer">✕</button>'
      ].join("");
      box.querySelector("button").addEventListener("click", () => {
        box.style.opacity = "0";
        box.style.pointerEvents = "none";
        box.style.transform = "translateX(-50%) translateY(14px)";
      });
      document.body.appendChild(box);
    }

    const pos = Number(position) || 0;
    const body = box.querySelector('[data-role="body"]');
    if (body) {
      body.textContent = pos > 1
        ? `当前排队人数较多，AI 正在疯狂算图中，你在第 ${pos} 位，稍候几分钟，轮到会自动开始。`
        : "当前排队人数较多，AI 正在疯狂算图中，请稍候几分钟再试。";
    }
    box.style.pointerEvents = "auto";
    requestAnimationFrame(() => {
      box.style.opacity = "1";
      box.style.transform = "translateX(-50%) translateY(0)";
    });
    clearTimeout(box._hide);
    box._hide = setTimeout(() => {
      box.style.opacity = "0";
      box.style.pointerEvents = "none";
      box.style.transform = "translateX(-50%) translateY(14px)";
    }, 9000);
  };

  /* 彩蛋事件：报给服务端记进度，失败就当没发生（不能影响主流程） */
  MC.egg = function (event, extra) {
    if (window.MC_PREVIEW || !event) return;
    MC.post("/api/egg", { event: event, extra: extra || {} }).then((r) => {
      if (r && r.gained && r.gained.length) {
        MC.applyTheme();
        toast("彩蛋解锁：" + r.gained.join("、"));
      }
    }).catch(() => {});
  };


  /* ---------------- 主题：跟后端的解锁状态对齐 ---------------- */
  /* 系统级深色：用户没显式选过主题时，跟操作系统走极客绿。
     不写 localStorage：那是"显式选择"的位置，自动跟系统的不算选择，
     系统切回浅色站点就跟着回默认；浏览器看到我们支持深色也不会再强制反色糊玻璃。 */
  MC.prefersDark = function () {
    try { return !!(window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches); }
    catch (_) { return false; }
  };
  MC.hasThemeChoice = function () {
    try { return localStorage.getItem("mc.theme") !== null; } catch (_) { return false; }
  };
  MC.applyTheme = async function () {
    try {
      // 离线预览没有服务，主题状态走 localStorage
      if (window.MC_PREVIEW) {
        const P = window.MC_PREVIEW.theme || {};
        // 地址栏 ?t= 是页面之间传的主题；没有再退回默认，不要老拿着上一次点过的颜色不放
        const qTheme = new URLSearchParams(location.search).get("t");
        let name = window.MC_THEME || qTheme || P.theme || "默认";
        const autoDark = name === "默认" && MC.prefersDark() && !MC.hasThemeChoice();
        if (autoDark) name = "极客绿";
        window.MC_THEME = name;
        if (!autoDark && (name !== "默认" || MC.hasThemeChoice())) localStorage.setItem("mc.theme", name);
        if (name === "默认") document.documentElement.removeAttribute("data-theme");
        else document.documentElement.setAttribute("data-theme", name);
        MC.themeName = name;
        MC.themeUnlocked = !!P.unlocked;
        MC.themeAdmin = true;   // 离线预览按管理员渲染，方便看全套配色
        MC.themeList = null;
        MC.themeReady = true;
        return;
      }
      const t = await MC.get("/api/theme");
      let name = t.theme || "默认";
      const autoDark = name === "默认" && MC.prefersDark() && !MC.hasThemeChoice();
      if (autoDark) name = "极客绿";
      if (name === "默认") document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", name);
      // 记到本地：跳页时 <head> 里那段内联脚本先按这个上色，不会闪一下默认配色
      // 自动跟系统的深色不算显式选择，不落盘；匿名浅色也不落盘（默认本来就没属性，
      // 落了盘反而把"没选过"变成"选过默认"，系统再切深色就不跟了）
      try {
        if (!autoDark && (name !== "默认" || MC.hasThemeChoice())) localStorage.setItem("mc.theme", name);
      } catch (_) {}
      MC.themeName = name;
      MC.themeUnlocked = !!t.unlocked;
      MC.themeList = Array.isArray(t.themes) ? t.themes : null;
      MC.themeLocked = Array.isArray(t.locked) ? t.locked : [];
      MC.redeemTheme = t.redeem_theme || "";
      MC.themeAdmin = !!t.admin;
      MC.themeAura = !!t.aura;
      MC.themeReady = true;
      // 每次开页只报一次「打开过」，切主题重渲染不再重复计数
      try {
        if (!sessionStorage.getItem("mc.eggBoot")) {
          sessionStorage.setItem("mc.eggBoot", "1");
          MC.egg("boot");
        }
      } catch (_) {}
    } catch (_) { /* 服务没开就先按默认配色渲染 */ }
  };

  /* 手机浏览器的顶栏/状态栏也跟主题走：安卓 Chrome 认 meta[theme-color]，
     不然切到极客绿，地址栏还挂着一截白条，很跳。 */
  MC.syncThemeColor = function () {
    try {
      const cs = getComputedStyle(document.documentElement);
      const bg = (cs.getPropertyValue("--mc-surface") || cs.getPropertyValue("--mc-bg") || "").trim();
      if (!bg) return;
      let m = document.querySelector('meta[name="theme-color"]');
      if (!m) {
        m = document.createElement("meta");
        m.setAttribute("name", "theme-color");
        document.head.appendChild(m);
      }
      if (m.getAttribute("content") !== bg) m.setAttribute("content", bg);
    } catch (_) {}
  };
  try {
    MC.syncThemeColor();
    /* 除了换主题，换玻璃档（none/frosted/liquid）底色也会变，
       以前只盯 data-theme，地址栏颜色就不同步了 */
    new MutationObserver(MC.syncThemeColor)
      .observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-glass"] });
    /* 手机上的判断要晚一步：主题接口回来后可能再改一次属性 */
    if (document.readyState !== "complete") {
      window.addEventListener("load", MC.syncThemeColor, { once: true });
    }
  } catch (_) {}

  /* 页面切到后台就别让装饰动画空转：浏览器不再画，但定时器和 compositor 还在耗。
     加个类让所有 animation 暂停，回来再恢复，观感上不会跳。 */
  try {
    const setHidden = (hid) => {
      document.documentElement.classList.toggle("mc-hidden", !!hid);
    };
    document.addEventListener("visibilitychange", () => setHidden(document.hidden), { passive: true });
    if (document.hidden) setHidden(true);
  } catch (_) {}

  /* 别的标签页换了主题：本页立刻跟着换，不用刷新（主题色不同步的老毛病） */
  window.addEventListener("storage", function (e) {
    if (e.key !== "mc.theme") return;
    const v = e.newValue || "默认";
    if (v === "默认") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", v);
    MC.themeName = v;
  });

  /* ---------------- 小工具 ---------------- */  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }
  MC.esc = esc;

  function el(id) { return document.getElementById(id); }
  MC.el = el;

  function measureRange(a, b) {
    if (!a && !b) return "";
    if (String(a).includes("-")) return String(a);
    if (!b) return String(a);
    return a + "–" + b;
  }
  MC.measureRange = measureRange;

  /* ---------------- 结果渲染 ---------------- */
  MC.renderResult = function (payload, target) {
    const host = target || el("result");
    if (!host) return;
    if (!payload || payload.empty || !payload.summary) {
      host.innerHTML = '<div class="empty">还没有结果。左边传一张谱子，跑一次就有了。</div>';
      return;
    }

    const s = payload.summary || {};
    const ai = payload.ai || {};
    const guess = ai.piece_guess || {};

    const soloHtml = (ai.solo_highlights || []).map((x) => `
      <div class="item">
        <div class="title">★ ${esc(x.type || "重点段")}　第 ${esc(x.measures || "")} 小节</div>
        <div class="body">${esc(x.note || "")}</div>
      </div>`).join("") || '<div class="empty">模型没给出重点段</div>';

    const blockHtml = (ai.practice_blocks || []).map((b) => `
      <div class="measure-line">
        <span class="m">${esc(b.measures || "")}</span>
        <span><b>${esc(b.tempo_bpm || "")} BPM</b>　${esc(b.focus || "")}</span>
      </div>
      <div class="body" style="font-size:12.5px;color:var(--mc-text-muted);padding:0 0 8px 82px">${esc(b.tips || "")}</div>
    `).join("") || '<div class="empty">没有练习分段</div>';

    const hardHtml = (ai.hard_spots || []).map((h) => `
      <div class="item">
        <div class="title">难点　第 ${esc(h.measures || "")} 小节</div>
        <div class="body">${esc(h.why || "")}<br>→ ${esc(h.how || "")}</div>
      </div>`).join("") || '<div class="empty">没有标出难点</div>';

    const plan = ai.metronome_plan || [];
    /* 用户用铅笔改过的速度 / 拍号优先：识别错了也能一眼掰回来 */
    const planHtml = plan.map((p, i) => {
      const bpm = MC.bpmAt ? MC.bpmAt(s.title, p.start_measure, p.bpm) : p.bpm;
      const m = MC.meterAt ? MC.meterAt(p.start_measure) : null;
      const beats = m ? m.beats : p.beats;
      const bt = m ? m.beatType : p.beat_type;
      return `
      <div class="measure-line plan-row" data-i="${i}" data-start="${esc(p.start_measure)}">
        <span class="m">${esc(p.start_measure)}–${esc(p.end_measure)}</span>
        <span>${esc(bpm)} BPM　${esc(beats)}/${esc(bt)}</span>
      </div>`;
    }).join("") || '<div class="empty">没有节拍器分段</div>';

    host.innerHTML = `
      <div class="card">
        <div class="card-head">
          <h2>${esc(s.title || "未命名乐曲")}</h2>
          <span class="badge">${esc(ai.level || "未评定")}</span>
          ${payload.instrument ? `<span class="chip">${esc(payload.instrument)}</span>` : ""}
          <span class="hint">${s.total_measures || 0} 小节 · ${s.total_notes || 0} 音符 · 约 ${s.estimated_duration_sec || 0} 秒</span>
        </div>
        <div class="kv">
          <div class="k">曲目推测</div>
          <div class="v">${esc(guess.name || "未知")}${guess.composer ? " · " + esc(guess.composer) : ""}
            ${guess.confidence ? `<span class="badge warn">${esc(guess.confidence)}</span>` : ""}</div>
          <div class="k">声部角色</div><div class="v">${esc(ai.ensemble_role || "无法判断")}</div>
        </div>
        ${ai.overview ? `<p style="margin:14px 0 0">${esc(ai.overview)}</p>` : ""}
        ${ai.background ? `<p style="margin:6px 0 0;color:var(--mc-text-muted);font-size:12.5px">${esc(ai.background)}</p>` : ""}
        <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--mc-border)">
          <button class="btn" id="ai-live-btn">让 AI 现场讲一段</button>
          <span class="hint" style="margin-left:10px">直连模型，边生成边显示</span>
          <div id="ai-live-out" style="margin-top:10px;font-size:13px;line-height:1.7;white-space:pre-wrap"></div>
        </div>
      </div>

      <div class="grid-2" style="margin-top:16px">
        <div class="card">
          <div class="card-head"><h2>重点 / 独奏段</h2></div>
          <div class="list">${soloHtml}</div>
        </div>
        <div class="card">
          <div class="card-head"><h2>难点</h2></div>
          <div class="list">${hardHtml}</div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>分块练</h2><span class="hint">由易到难、由慢到快</span></div>
        ${blockHtml}
        ${ai.tempo_notes ? `<p style="margin:12px 0 0;font-size:12.5px;color:var(--mc-text-muted)">速度处理：${esc(ai.tempo_notes)}</p>` : ""}
      </div>

      <div class="card">
        <div class="card-head">
          <h2>节拍器分段</h2>
          <span class="hint">按小节从头走到尾，到段末自动换速度</span>
          <a href="metronome.html" style="margin-left:auto" class="btn btn-primary">用这个方案练 →</a>
        </div>
        ${planHtml}
      </div>
    `;

    // 每段右下角挂一支小铅笔：改速度 / 改拍号，改完立刻写回这一行
    if (MC.mountPen) {
      host.querySelectorAll(".plan-row").forEach((row) => {
        const seg = plan[Number(row.dataset.i)];
        if (!seg) return;
        MC.mountPen({
          row: row,
          title: s.title,
          start: seg.start_measure,
          end: seg.end_measure,
          bpm: MC.bpmAt ? MC.bpmAt(s.title, seg.start_measure, seg.bpm) : seg.bpm,
          beats: seg.beats,
          beatType: seg.beat_type,
          onSaved: function () {
            const bpm = MC.bpmAt(s.title, seg.start_measure, seg.bpm);
            const m = MC.meterAt(seg.start_measure) || { beats: seg.beats, beatType: seg.beat_type };
            const span = row.querySelectorAll("span")[1];
            if (span) span.textContent = bpm + " BPM　" + m.beats + "/" + m.beatType;
          },
        });
      });
    }

    // AI 现场讲解：浏览器直接打模型，流式出字；没填 Key 就提示去设置
    const aiBtn = host.querySelector("#ai-live-btn");
    const aiOut = host.querySelector("#ai-live-out");
    if (aiBtn && aiOut) {
      aiBtn.onclick = async () => {
        if (!MC.aiStream) { aiOut.textContent = "AI 模块没加载，刷新一下。"; return; }
        if (!MC.aiReady || !MC.aiReady()) {
          // 页面刚打开时探过一次，可能那时候还没登录/额度变了；点之前再问一遍
          if (MC.aiProbe) { try { await MC.aiProbe(); } catch (_) {} }
        }
        if (!MC.aiReady || !MC.aiReady()) {
          const st = MC.aiStatus;
          aiOut.textContent =
            st === 401 ? "先登录账号再来讲解——站内通道的 Key 在服务器上，登录才用得了。"
            : st === 429 ? "今天的免费次数用完了，明天再来；也可以去「设置 → AI 通道」填自己的 Key。"
            : st === -1 ? "连不上服务器，检查一下网络再点。"
            : "AI 通道没开：登录账号走站内通道，或在「设置 → AI 通道」填一个自己的 Key。";
          return;
        }
        aiBtn.disabled = true;
        aiOut.textContent = "";
        try {
          const text = await MC.aiStream({
            system: "你是乐队指导老师，说话短、具体、能直接照着练。用中文。",
            user: MC.aiPromptFromResult(payload),
            onDelta: (_piece, acc) => { aiOut.textContent = acc; },
          });
          if (!text || !String(text).trim()) {
            aiOut.textContent = "模型这次一个字都没返回，再点一次试试；要是连着两次，就是服务端通道出问题了。";
          }
        } catch (e) {
          aiOut.textContent = "调用失败：" + e.message;
        } finally {
          aiBtn.disabled = false;
          aiBtn.textContent = "换一段再讲";
        }
      };
    }
  };

  /* ---------------- 首页：上传跑流水线 ---------------- */
  MC.initIndex = function () {
    const picked = [];
    const drop = el("drop");
    const fileInput = el("file");
    const list = el("files");
    const runBtn = el("run");
    const status = el("status");
    if (window.MC_PREVIEW) runBtn.textContent = "用桌面助手识别";

    /* 大模型下拉：豆包 / DeepSeek；点开是从上往下推 + 淡入 */
    const MODEL_LABEL = { doubao: "豆包", deepseek: "DeepSeek" };
    let provider = "doubao";
    try {
      provider = (MC.aiConfig && MC.aiConfig().provider) || localStorage.getItem("mc.provider") || "doubao";
    } catch (_) { provider = localStorage.getItem("mc.provider") || "doubao"; }
    if (!MODEL_LABEL[provider]) provider = "doubao";

    const modelPick = el("model-pick");
    const modelBtn = el("model-btn");
    const modelText = el("model-text");
    const modelMenu = el("model-menu");

    function paintModel() {
      if (modelText) modelText.textContent = MODEL_LABEL[provider] || "豆包";
      if (modelMenu) {
        modelMenu.querySelectorAll(".model-opt").forEach((o) => {
          o.classList.toggle("on", o.dataset.provider === provider);
        });
      }
    }
    function setModelMenu(open) {
      if (!modelMenu || !modelBtn) return;
      if (open) {
        /* 卡片是玻璃面板，带 backdrop-filter，会把自己的子元素裁掉、还会叠在下一张卡片下面。
           所以菜单展开时挂到 body 上、用 fixed 定位贴住按钮，才能真的浮在最上面。 */
        if (modelMenu.parentElement !== document.body) document.body.appendChild(modelMenu);
        const r = modelBtn.getBoundingClientRect();
        modelMenu.style.position = "fixed";
        modelMenu.style.left = r.left + "px";
        modelMenu.style.top = (r.bottom + 6) + "px";
        modelMenu.style.minWidth = Math.max(r.width, 116) + "px";
        modelMenu.style.zIndex = "9999";
      }
      modelMenu.classList.toggle("open", open);
      modelBtn.setAttribute("aria-expanded", open ? "true" : "false");
    }

    if (modelBtn) {
      paintModel();
      modelBtn.onclick = (e) => {
        e.stopPropagation();
        setModelMenu(!modelMenu.classList.contains("open"));
      };
      modelMenu.querySelectorAll(".model-opt").forEach((opt) => {
        opt.onclick = (e) => {
          e.stopPropagation();
          provider = opt.dataset.provider || "doubao";
          localStorage.setItem("mc.provider", provider);
          try { if (MC.aiSaveConfig) MC.aiSaveConfig({ provider, model: "" }); } catch (_) { /* 离线也要能选 */ }
          paintModel();
          setModelMenu(false);
        };
      });
      document.addEventListener("click", () => setModelMenu(false));
      document.addEventListener("keydown", (e) => { if (e.key === "Escape") setModelMenu(false); });
      window.addEventListener("scroll", () => setModelMenu(false), { passive: true });
      window.addEventListener("resize", () => setModelMenu(false));
    }

    /* 演奏形式：独奏 / 伴奏，默认独奏 */
    let role = "独奏";
    const roleSeg = el("role-seg");
    if (roleSeg) {
      roleSeg.querySelectorAll(".role-btn").forEach((b) => {
        b.onclick = () => {
          role = b.dataset.role || "独奏";
          roleSeg.querySelectorAll(".role-btn").forEach((x) => {
            x.classList.toggle("on", x === b);
            x.setAttribute("aria-pressed", x === b ? "true" : "false");
          });
        };
      });
    }

    function renderFiles() {
      // 页序就是要送进识别的顺序（第一页在最上面）。手机上从相册多选，
      // 选进来的顺序经常和谱子顺序不一样，所以显式标“第 N 页”，
      // 再给个上移箭头，用户不用删了重选。
      list.innerHTML = picked.map((f, i) => `
        <div class="file-item">
          <span class="file-no" data-view="${i}" role="button" tabindex="0" title="点一下看大图">第 ${i + 1} 页</span>
          <b>${esc(f.name)}</b>
          <span class="path">${(f.size / 1024).toFixed(0)} KB</span>
          ${i > 0 ? `<button data-up="${i}" class="btn-ghost" title="往前挪一页" style="margin-left:auto;padding:4px 8px">↑</button>` : ""}
          <button data-i="${i}" class="btn-ghost" style="${i > 0 ? "margin-left:4px;" : "margin-left:auto;"}padding:4px 10px">移除</button>
        </div>`).join("");
      list.querySelectorAll("[data-view]").forEach((n) => {
        const open = () => previewFile(picked[+n.dataset.view]);
        n.onclick = open;
        n.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } };
      });
      list.querySelectorAll("button[data-i]").forEach((b) => {
        b.onclick = () => { picked.splice(+b.dataset.i, 1); renderFiles(); };
      });
      list.querySelectorAll("button[data-up]").forEach((b) => {
        b.onclick = () => {
          const i = +b.dataset.up;
          const t = picked[i - 1];
          picked[i - 1] = picked[i];
          picked[i] = t;
          renderFiles();
        };
      });
      runBtn.disabled = picked.length === 0;
    }

    // 点“第 N 页”放大了看：拍糊了一眼就发现，不用重新走一遍相册
    function previewFile(file) {
      if (!file) return;
      let box = document.getElementById("file-preview");
      if (!box) {
        box = document.createElement("div");
        box.id = "file-preview";
        box.className = "fp-mask";
        box.innerHTML = '<div style="display:grid;place-items:center;max-height:100%">' +
          '<img alt="选中的谱面"><span class="fp-tip">拍糊了就重拍 · 点任意处关闭（Esc）</span></div>';
        box.addEventListener("click", () => {
          box.classList.remove("on");
          const img = box.querySelector("img");
          const src = img.getAttribute("src");
          if (src) setTimeout(() => { URL.revokeObjectURL(src); img.removeAttribute("src"); }, 220);
        });
        document.addEventListener("keydown", (e) => {
          if (e.key === "Escape" && box.classList.contains("on")) box.click();
        });
        document.body.appendChild(box);
      }
      box.querySelector("img").src = URL.createObjectURL(file);
      box.classList.add("on");
    }

    function addFiles(files) {
      Array.from(files || []).forEach((f) => {
        if (!/^image\//.test(f.type)) return;
        picked.push(f);
      });
      renderFiles();
    }

    drop.onclick = () => fileInput.click();
    fileInput.onchange = () => { addFiles(fileInput.files); fileInput.value = ""; };

    // 手机上最常用的两条路：直接调相机、或从相册挑几页
    const camBtn = el("btn-camera");
    const albumBtn = el("btn-album");
    const camInput = el("file-camera");
    if (camBtn && camInput) {
      camBtn.onclick = () => camInput.click();
      camInput.onchange = () => { addFiles(camInput.files); camInput.value = ""; };
    }
    if (albumBtn) albumBtn.onclick = () => fileInput.click();
    ["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => {
      e.preventDefault(); drop.classList.add("over");
    }));
    ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => {
      e.preventDefault(); drop.classList.remove("over");
    }));
    drop.addEventListener("drop", (e) => addFiles(e.dataTransfer.files));

    async function toBase64(file) {
      // FileReader 一次性转 base64；以前逐字节拼字符串，5 MB 的照片会卡住主线程一两秒
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(reader.error || new Error("读取图片失败"));
        reader.readAsDataURL(file);
      });
      return dataUrl.split(",", 2)[1] || "";
    }

    // 手机原图动辄 4～8 MB，走弱网上传要等很久；先在本地缩到长边 2400。
    // 2400 是故意的：识别那步本来就按 2400 处理，缩到 2400 以内不会丢谱面细节，
    // 再往下缩五线谱的线和小节就会糊成一团，OCR 直接认不出来。质量给 0.9，
    // 如果输出小得离谱（<120KB，几乎肯定是糊了/画布空白），再按 0.95 重编一次。
    // 任何一步出问题都退回原图 —— 宁可传得慢，也不能传一张看不清的。
    async function shrinkForUpload(file, maxSide = 2400, quality = 0.9) {
      if (!/^image\//.test(file.type)) return null;
      const objectUrl = URL.createObjectURL(file);
      try {
        const img = await new Promise((resolve, reject) => {
          const node = new Image();
          node.onload = () => resolve(node);
          node.onerror = () => reject(new Error("图片读不出来"));
          node.src = objectUrl;
        });
        const w = img.naturalWidth, h = img.naturalHeight;
        if (!w || !h) return null;
        const longSide = Math.max(w, h);
        if (longSide <= maxSide && file.size <= 2 * 1024 * 1024) return null;
        const k = Math.min(1, maxSide / longSide);
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(w * k));
        canvas.height = Math.max(1, Math.round(h * k));
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        ctx.fillStyle = "#fff";                  // 透明 PNG 转 JPEG 会变黑，先垫白
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const encode = (q) => new Promise((resolve) =>
          canvas.toBlob(resolve, "image/jpeg", q));
        let blob = await encode(quality);
        if (blob && blob.size < 120 * 1024) blob = await encode(0.95);
        if (!blob || blob.size >= file.size) return null;
        return blob;
      } catch (_) {
        return null;
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    }

    function humanSize(n) {
      return n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + " MB"
                              : Math.max(1, Math.round(n / 1024)) + " KB";
      }

    runBtn.onclick = async function () {
      if (!picked.length) return;
      if (window.MC_PREVIEW) {
        // 离线预览没有服务：直接说清楚该去哪儿按
        status.textContent =
          "离线页面不能跑识别：双击桌面「识别谱子.bat」，选照片跑完会自动打开这个网页；" +
          "这里看结果、进节拍器都正常。";
        return;
      }
      // 手机上从相册回来经常是断网状态（切了 WiFi、地下车库），
      // 直接传会卡在“正在上传图片…”半分钟不动，不如当场说清楚。
      if (navigator.onLine === false) {
        status.textContent = "现在这台设备没网，连上再点一次开始识别。";
        return;
      }
      // iPhone 默认拍 HEIC，浏览器解不开、服务器也读不了，上传了只会得到
      // “格式不支持”的英文报错。在这儿先拦一下，直接给能照做的办法。
      const heic = picked.find((f) => /heic|heif/i.test(f.type || "") || /\.hei[cf]$/i.test(f.name || ""));
      if (heic) {
        status.textContent = "「" + heic.name + "」是 iPhone 的 HEIC 格式，浏览器这边解不开。" +
          "相册里选“拷贝为 JPG”，或者直接截个屏，再传那张。";
        return;
      }
      runBtn.disabled = true;
      status.textContent = "正在上传图片…";
      const prog = el("progress");
      const progLabel = el("progress-label");
      const pctNode = el("progress-pct");
      const timeNode = el("progress-time");
      const barNode = document.querySelector("#progress .rainbow-bar");
      /* 上一轮留下的 100% 和「共 70 秒」不清掉，重跑第一眼就会看到旧数字，
         看着像瞬间跑完，其实这一单才刚开始。开跑先归零。 */
      if (pctNode) { pctNode.dataset.locked = ""; pctNode.textContent = "0%"; }
      if (timeNode) { timeNode.dataset.locked = ""; timeNode.textContent = "已 0 秒"; }
      if (barNode) barNode.style.width = "0%";
      if (prog) {
        prog.hidden = false;
        progLabel.dataset.locked = "";
        progLabel.textContent = "正在上传图片…";
      }
      try {
        const images = [];
        let before = 0, after = 0;
        for (const f of picked) {
          const small = await shrinkForUpload(f);
          before += f.size;
          after += (small || f).size;
          images.push({ name: f.name, data: await toBase64(small || f) });
        }
        if (before - after > 200 * 1024) {
          status.textContent = "已把 " + humanSize(before) + " 压到 " + humanSize(after) +
            "（长边 2400，谱面细节不缩）";
        }
        const body = {
          images_data: images,
          title: el("title") ? el("title").value.trim() : "",
          instrument: el("instrument").value.trim(),
          role,
          tempo: el("tempo").value.trim(),
          provider,
        };
        let job = null;
        let queuedPos = 0;
        let reused = false;
        try {
          const r = await MC.post("/api/analyze", body);
          job = r.job;
          if (r.status === "queued") queuedPos = r.position || 1;
          if (r.cached) reused = true;
        } catch (err) {
          // 409 = 上一单还在跑；但服务端有时候上一单明明已经收工、锁没放干净
          if (!err || err.status !== 409) throw err;
          status.textContent = "等上一份收尾…";
          if (progLabel) progLabel.textContent = "等上一份收尾…";
          for (let i = 0; i < 30; i++) {
            await new Promise((r) => setTimeout(r, 1000));
            try {
              const h = await MC.get("/api/health");
              if (h && !h.busy) break;
            } catch (_) { /* 服务短暂抽风就接着等 */ }
          }
          const r2 = await MC.post("/api/analyze", body);
          job = r2.job;
          if (r2.status === "queued") queuedPos = r2.position || 1;
          if (r2.cached) reused = true;
        }
        if (reused) {
          status.textContent = "这张图之前识别过，直接用上次的结果…";
          if (progLabel) progLabel.textContent = "复用上次结果…";
        } else if (queuedPos) {
          MC.queueTip(queuedPos);
          status.textContent = "排队中（第 " + queuedPos + " 位），轮到你会自动开始。";
        } else {
          status.textContent = "识别中…（这一步可能要 1–3 分钟）";
        }
        if (progLabel && !reused) progLabel.textContent = queuedPos ? "排队中…" : "谱面识别中…";
        const outcome = await waitJob(job, status, progLabel);
        /* 跑完之后把待识别的图清空：不然按钮还是亮的，手一抖就又提交一遍同一张谱，
           服务端是按图去重能复用结果，但界面看着像“明明跑完了还能再跑”。 */
        if (outcome === "done") {
          picked.length = 0;
          renderFiles();
        }
      } catch (err) {
        status.textContent = "出错了：" + err.message;
        if (progLabel) { progLabel.dataset.locked = "1"; progLabel.textContent = "出错了：" + err.message; }
      } finally {
        runBtn.disabled = false;
        if (prog) setTimeout(() => { prog.hidden = true; }, 600);
      }
    };

    // 首屏先把已有结果放出来
    MC.get("/api/latest").then((p) => MC.renderResult(p, el("result"))).catch(() => {});
    renderFiles();

    // 电脑上填完标题/乐器直接按回车就开跑，不用再去够鼠标点按钮
    ["title", "instrument", "tempo"].forEach((id) => {
      const n = el(id);
      if (!n) return;
      n.addEventListener("keydown", (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        if (!runBtn.disabled) runBtn.click();
      });
    });
  };

  async function waitJob(jobId, status, progLabel) {
    /* 进度：彩虹条从左往右长，走到 100% 正好结束；条右边跟着百分数和秒数 */
    const pctEl = el("progress-pct");
    const timeEl = el("progress-time");
    const barEl = document.querySelector("#progress .rainbow-bar");
    let stage = 0, stageAt = Date.now(), lastPct = 0;
    const CREEP = { 0: [0, 12], 1: [12, 32], 2: [32, 86], 3: [86, 99] };
    const setPct = (v) => {
      lastPct = Math.min(100, Math.max(lastPct, v));
      if (pctEl) pctEl.textContent = Math.round(lastPct) + "%";
      if (barEl) barEl.style.width = lastPct + "%";
    };
    const detectStage = (text) => {
      const hits = Array.from(text.matchAll(/\[模块\s*(\d)\s*\/3/g));
      if (!hits.length) return;
      const s = Number(hits[hits.length - 1][1]);
      if (s > stage) { stage = s; stageAt = Date.now(); }
    };
    const t0 = Date.now();
    if (timeEl) timeEl.textContent = "已 0 秒";
    const timer = setInterval(() => {
      const sec = Math.round((Date.now() - t0) / 1000);
      if (timeEl && timeEl.dataset.locked !== "1") timeEl.textContent = `已 ${sec} 秒`;
      if (lastPct < 99) {
        const [lo, hi] = CREEP[stage] || CREEP[3];
        const dt = (Date.now() - stageAt) / 1000;
        const tau = stage === 2 ? 170 : stage === 1 ? 45 : 55;
        setPct(hi - (hi - lo) * Math.exp(-dt / tau));
      }
    }, 1000);
    try {
      let miss = 0;                 // 连续查不到任务的次数
      let blanks = 0;               // 连续空包次数
      while (true) {
      await new Promise((r) => setTimeout(r, 1200));
      let job;
      try {
        job = await MC.get("/api/job/" + jobId);
        miss = 0;
      } catch (e) {
        /* 手机切个后台、地铁里掉一下线，以前一次请求失败就直接报“出错了”，
           其实服务器上还在正常跑。这里给几次机会，别一惊一乍。 */
        miss += 1;
        if (miss >= 8) throw e;
        status.textContent = "网络抖了一下，正在重连…（" + miss + "/8）";
        continue;
      }
      if (!job || (!job.status && !job.log)) {
        blanks += 1;
        if (blanks >= 5) {
          status.textContent = "任务查不到了（服务可能重启过）。回首页重新传一次就行，刚才那一单的结果多半已经进了历史。";
          if (progLabel) progLabel.textContent = "任务丢了";
          return "lost";
        }
        continue;
      }
      blanks = 0;
      if (job.log) detectStage(job.log);
      if (job.status === "done") {
        status.textContent = "完成。";
        setPct(100);
        if (timeEl) { timeEl.dataset.locked = "1"; timeEl.textContent = `共 ${Math.round((Date.now() - t0) / 1000)} 秒`; }
        if (progLabel) { progLabel.dataset.locked = "1"; progLabel.textContent = "完成"; }
        MC.renderResult(job.result, el("result"));
        if (MC.egg) {
          const t = job.result && job.result.summary && job.result.summary.title;
          MC.egg("recognize", { unique: t || "" });
        }
        return "done";
      }
      if (job.status === "error") {
        status.textContent = "失败：" + (job.error || "未知错误");
        if (timeEl) timeEl.dataset.locked = "1";
        if (progLabel) { progLabel.dataset.locked = "1"; progLabel.textContent = "失败：" + (job.error || "未知错误"); }
        return "error";
      }
      if (job.status === "queued") {
        // 服务端在排队：别让用户以为卡死了，把队伍位置写明白
        const pos = job.position ? `（前面还有 ${Math.max(0, job.position - 1)} 个）` : "";
        status.textContent = "排队中" + pos + "，轮到你会自动开始，这个页面别关。";
        if (progLabel) progLabel.textContent = "排队中" + pos + "…";
      }
      }
    } finally {
      if (timer) clearInterval(timer);
    }
  }

  /* ---------------- 历史页 ---------------- */
  MC.initHistory = function () {
    const host = el("history");
    const mask = el("mc-del");
    const nameLine = el("mc-del-name");
    const cancelBtn = el("mc-del-cancel");
    const confirmBtn = el("mc-del-confirm");
    let pending = null;
    let lastFocus = null;
    let busy = false;

    const themeTag = window.MC_PREVIEW
      ? "&t=" + encodeURIComponent(MC.themeName || "默认")
      : "";
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // 动画开关只认站内那个「动画」键（data-anim）。
    // 别跟着系统的 prefers-reduced-motion 走：Win10 里把「显示动画」一关，
    // Firefox 就会把全站动画判定成“用户不要”，删除动画直接被砍成 1ms，看着就是没动画。
    const reduceMotion = document.documentElement.getAttribute("data-anim") === "off";

    const TRASH_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3.5 6.5h17"/><path d="M9 6.5V4.8c0-.7.6-1.3 1.3-1.3h3.4c.7 0 1.3.6 1.3 1.3v1.7"/>
      <path d="M6.3 6.5l.8 12.3c.1 1.3 1.1 2.2 2.4 2.2h5c1.3 0 2.3-.9 2.4-2.2l.8-12.3"/>
      <path d="M10 10.2v6.4M14 10.2v6.4"/></svg>`;

    function toast(msg) {
      let box = document.querySelector(".mc-history-toast");
      if (!box) {
        box = document.createElement("div");
        box.className = "mc-history-toast";
        document.body.appendChild(box);
      }
      box.textContent = msg;
      requestAnimationFrame(() => box.classList.add("show"));
      clearTimeout(box._t);
      box._t = setTimeout(() => box.classList.remove("show"), 2600);
    }

    function paint(records) {
      if (!records || !records.length) {
        host.innerHTML = '<div class="empty">还没有历史记录，先跑一次谱子。</div>';
        return;
      }
      records.sort((a, b) => (b.index || 0) - (a.index || 0));
      host.innerHTML = records.map((r) => {
        const no = String(r.index).padStart(2, "0");
        const title = r.title || "未命名乐曲";
        return `
        <div class="rec-row" data-no="${no}" data-title="${esc(title)}">
          <a class="item rec-item" href="record.html?no=${no}${themeTag}">
            <div class="title"><span class="rec-no">${no}</span> · ${esc(title)}
              ${r.level ? `<span class="badge" style="margin-left:8px">${esc(r.level)}</span>` : ""}</div>
            <div class="body">${r.measures || 0} 小节 · ${r.notes || 0} 音符 · ${esc(r.created_at || "")}
              ${r.instrument ? " · " + esc(r.instrument) : ""}${r.provider ? " · " + esc(r.provider) : ""}</div>
          </a>
          <button class="rec-del" type="button" aria-label="删除 ${no} · ${esc(title)}"
                  title="删除这条记录">${TRASH_SVG}</button>
        </div>`;
      }).join("");
    }

    function load() {
      MC.get("/api/history").then(paint).catch((err) => {
        host.innerHTML = `<div class="empty">读取失败：${esc(err.message)}</div>`;
      });
    }

    function openDialog(row) {
      if (!mask || busy) return;
      pending = row;
      lastFocus = document.activeElement;
      if (nameLine) {
        nameLine.textContent = `${row.dataset.no || "01"} · ${row.dataset.title || "未命名乐曲"}`;
      }
      // 不在 html/body 上改 overflow：手机上 body 本身才是滚动容器，
      // 一改就会把滚动位置甩回 0，删最下面一条时动画直接看不见。
      // 这里只让遮罩吃掉滚轮/滑动，页面原地不动。
      mask.classList.add("open");
      mask.setAttribute("aria-hidden", "false");
      const card = mask.querySelector(".mc-del-card");
      setTimeout(() => card && card.focus({ preventScroll: true }), 80);
    }

    function closeDialog(restoreFocus) {
      if (!mask) return;
      pending = null;
      mask.classList.remove("open");
      mask.setAttribute("aria-hidden", "true");
      // 确认删除时这一行马上会被藏起来，别再把握焦还给它
      if (restoreFocus !== false && lastFocus && lastFocus.focus) {
        lastFocus.focus({ preventScroll: true });
      }
    }

    function setRowNo(row, no) {
      row.dataset.no = no;
      const span = row.querySelector(".rec-no");
      if (span) span.textContent = no;
      const link = row.querySelector(".rec-item");
      if (link) {
        link.setAttribute("href", (link.getAttribute("href") || "").replace(/no=\d{1,4}/, "no=" + no));
      }
    }

    function bounceNo(row, delay) {
      if (reduceMotion) return;
      const span = row.querySelector(".rec-no");
      if (!span || !span.animate) return;
      span.animate([
        { transform: "translateY(9px) scale(.86)", opacity: 1 },
        { transform: "translateY(-4px) scale(1.09)", opacity: 1, offset: .58 },
        { transform: "translateY(0) scale(1)", opacity: 1 },
      ], {
        duration: 460,
        delay,
        easing: "cubic-bezier(.2,.9,.3,1.35)",
        fill: "backwards",
      });
    }

    async function runDelete(row) {
      if (busy) return;
      busy = true;
      // 确认框还在淡出（180ms）时就开跑的话，前半段收缩被遮在暗幕底下，
      // 看着就像"点了没动画"。等它退干净再开始，收缩从第一帧就看得见。
      if (!reduceMotion) await sleep(190);
      const delNo = row.dataset.no || "01";
      const delTitle = row.dataset.title || "未命名乐曲";
      // 双保险：万一某个浏览器关闭弹窗后还是把滚动甩回页首，
      // 先把这一行拉回视口，保证用户能看到它消散。
      try { row.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (_) {}
      const rows = Array.from(host.querySelectorAll(".rec-row"));
      const first = new Map();
      rows.forEach((r) => first.set(r, r.getBoundingClientRect()));

      // 1) 整行克隆一份钉在原位置，只做纵向塌缩；真身立刻退出布局，
      //    下面的行才有“空缺”可以往上挤。
      const r = row.getBoundingClientRect();
      const ghost = row.cloneNode(true);
      ghost.classList.add("rec-ghost");
      ghost.querySelectorAll("a").forEach((a) => a.removeAttribute("href"));
      ghost.style.left = r.left + "px";
      ghost.style.top = r.top + "px";
      ghost.style.width = r.width + "px";
      ghost.style.height = r.height + "px";
      document.body.appendChild(ghost);
      // onfinish 在极少数后台标签页里可能不触发，兜一个定时器保证克隆体一定清掉
      setTimeout(() => ghost.remove(), reduceMotion ? 80 : 620);
      row.style.display = "none";
      row.classList.add("is-deleting");

      // 只把垃圾桶藏掉，文字留着 —— 让用户看着这一条被「压扁」才认得出发生了什么
      ghost.querySelectorAll(".rec-del").forEach((n) => {
        n.style.visibility = "hidden";
      });

      // 【塌缩】整行从上边往下压到 0 高：底边一路抬起来，下面的行正好跟着补位
      const dur = reduceMotion ? 1 : 300;
      const ease = "cubic-bezier(.4,0,.22,1)";
      const collapse = ghost.animate([
        { transform: "scaleY(1)", opacity: 1, offset: 0 },
        { transform: "scaleY(.55)", opacity: 1, offset: .55 },
        { transform: "scaleY(.12)", opacity: .9, offset: .88 },
        { transform: "scaleY(0)", opacity: 0, offset: 1 },
      ], { duration: dur, easing: ease, fill: "forwards" });
      collapse.onfinish = () => ghost.remove();

      // 下面这些行同步往上挤，跟塌缩用同一条曲线、同一个时长，接缝才对得上
      const remaining = rows.filter((x) => x !== row);
      remaining.forEach((x, i) => {
        const oldTop = first.get(x).top;
        const newTop = x.getBoundingClientRect().top;
        const dy = oldTop - newTop;
        if (Math.abs(dy) > 1 && !reduceMotion) {
          x.animate([
            { transform: `translateY(${dy}px)` },
            { transform: "translateY(0)" },
          ], {
            duration: dur,
            easing: ease,
            fill: "backwards",
          });
        }
        // 编号立刻换成新序号，行往上补的时候轻轻弹一下
        setRowNo(x, String(i + 1).padStart(2, "0"));
        bounceNo(x, 300 + i * 22);
      });
      if (!remaining.length) {
        host.innerHTML = '<div class="empty">还没有历史记录，先跑一次谱子。</div>';
      }

      // 等塌缩 + 补位播完，再落库删除
      await sleep(reduceMotion ? 40 : 340);

      if (window.MC_PREVIEW) {
        row.remove();
        busy = false;
        toast("离线预览：动画是演示，正式服务里才会真删");
        return;
      }

      try {
        await MC.post("/api/history/delete", { no: delNo });
        row.remove();
        toast(`已删除 ${delNo} · ${delTitle}`);
        if (MC.egg) MC.egg("delete", { unique: delTitle });
      } catch (err) {
        toast("删除失败：" + (err.message || "服务没响应"));
        load();                       // 后端没删成，按真实清单恢复
      } finally {
        busy = false;
      }
    }

    if (mask) {
      cancelBtn && (cancelBtn.onclick = closeDialog);
      mask.addEventListener("click", (e) => {
        if (e.target === mask) closeDialog();
      });
      // 遮罩打开期间不让滚轮/手指把底下的页面带走；不碰 overflow，滚动位置就不会丢
      mask.addEventListener("wheel", (e) => e.preventDefault(), { passive: false });
      mask.addEventListener("touchmove", (e) => e.preventDefault(), { passive: false });
      confirmBtn && (confirmBtn.onclick = () => {
        if (!pending || busy) return;
        const row = pending;
        closeDialog(false);
        runDelete(row);
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && mask.classList.contains("open")) closeDialog();
      });
    }

    host.addEventListener("click", (e) => {
      const btn = e.target.closest(".rec-del");
      if (!btn) return;
      const row = btn.closest(".rec-row");
      if (row) openDialog(row);
    });

    load();

    /* 多端同步：在手机上跑完一单、或者管理员在别处删了记录，
       这个页面不刷新就一直是旧列表。切回来（聚焦 / 从后台回前台）时静默重拉一次，
       内容没变就什么都不碰，不会闪。
       正在播删除动画、或者确认框开着的时候不插手，免得把动画打断。 */
    let lastSig = "";
    function softReload() {
      if (busy || document.hidden) return;
      if (mask && mask.classList.contains("open")) return;
      MC.get("/api/history").then((recs) => {
        const sig = (recs || []).map((r) => r.index + "|" + (r.title || "")).join(",");
        if (sig === lastSig) return;
        lastSig = sig;
        paint(recs);
      }).catch(() => { /* 拉不到就维持现状 */ });
    }
    window.addEventListener("focus", softReload);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") softReload();
    });
  };


  /* ---------------- 单条记录页 ---------------- */
  MC.initRecord = function () {
    const no = new URLSearchParams(location.search).get("no") || "01";
    MC.get("/api/result/" + no).then((p) => MC.renderResult(p, el("result")))
      .catch((err) => {
        el("result").innerHTML = `<div class="empty">没有这条记录：${esc(err.message)}</div>`;
      });
  };

  /* ---------------- 启动 ---------------- */
  /* 版本号：页脚统一写一个，改了 VERSION 文件所有页面一起变 */
  MC.renderVersion = function () {
    const apply = (m) => {
      if (!m || !m.version) return;
      MC.meta = m;
      document.querySelectorAll(".foot").forEach((f) => {
        if (f.querySelector(".mc-ver")) return;
        const s = document.createElement("span");
        s.className = "mc-ver";
        s.textContent = "v" + m.version + (m.built ? " · " + m.built : "");
        s.title = m.channel === "preview" ? "离线预览快照" : "服务模式";
        f.appendChild(s);
      });
    };
    if (window.MC_META) apply(window.MC_META);
    else if (MC.get) MC.get("/api/meta").then(apply).catch(() => {});
  };

  MC.boot = function () {
    applyPerfMode();
    MC.applyTheme();
    MC.renderVersion();
    bindCrossTab();
    bindThemeRefresh();
    showImpersonationBar();
    bindPresence();
    bindPageLeave();
    scheduleDeferred();
    const page = document.body.dataset.page;
    if (page === "index") MC.initIndex();
    if (page === "history") MC.initHistory();
    if (page === "record") MC.initRecord();
  };

  /* 点导航先让页面收一下再跳，别硬切（PCL 那种干脆的过渡） */
  function bindPageLeave() {
    document.querySelectorAll(".nav-links a").forEach((a) => {
      a.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
        const href = a.dataset.rawHref || a.getAttribute("href");
        if (!href || href.startsWith("#") || a.classList.contains("active")) return;
        e.preventDefault();
        document.body.classList.add("pg-leave");
        MC.savePreviewState();
        setTimeout(() => { location.href = MC.previewHrefTheme(href); }, 130);
      });
    });
    MC.syncPreviewLinks();
  }

  /* 离线预览：把 mc.* 状态放进 window.name，同标签页翻页时天然带过去
     （不写地址栏，URL 保持干净；Firefox 本地文件之间 localStorage 不通） */
  MC.savePreviewState = function () {
    if (!window.MC_PREVIEW) return;
    const bag = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.indexOf("mc.") === 0) bag[k] = localStorage.getItem(k);
      }
      bag["mc.ts"] = String(Date.now());   // 带时间戳，翻页时谁新听谁的
      window.name = "mc:" + JSON.stringify(bag);
    } catch (_) { /* 忽略 */ }
  };

  MC.syncPreviewLinks = function () { /* 状态不再塞链接，保留空实现免得旧代码报错 */ };

  /* 每动一下就同步：任何 mc.* 写入都顺手把状态塞进 window.name，
     这样翻页时不会拿着上一版的旧值（玻璃、速度、拍号、主题都走这条路） */
  (function hookStorage() {
    if (!Storage || !Storage.prototype || Storage.prototype.__mcHooked) return;
    const rawSet = Storage.prototype.setItem;
    const rawRemove = Storage.prototype.removeItem;
    Storage.prototype.setItem = function (k, v) {
      try { rawSet.call(this, k, v); } catch (_) { /* file:// 下可能被拦，靠 window.name 兜底 */ }
      if (String(k).indexOf("mc.") === 0 && MC.savePreviewState) MC.savePreviewState();
    };
    Storage.prototype.removeItem = function (k) {
      rawRemove.call(this, k);
      if (String(k).indexOf("mc.") === 0 && MC.savePreviewState) MC.savePreviewState();
    };
    Storage.prototype.__mcHooked = true;
  })();

  /* 预览里所有站内链接都带上当前主题，任何一种跳法都不会掉回默认 */
  MC.previewHrefTheme = function (href) {
    if (!window.MC_PREVIEW || !href) return href;
    if (/[?&]t=/.test(href)) return href;
    const theme = MC.themeName || localStorage.getItem("mc.theme") || "默认";
    const hashAt = href.indexOf("#");
    const base = hashAt >= 0 ? href.slice(0, hashAt) : href;
    const hash = hashAt >= 0 ? href.slice(hashAt) : "";
    const sep = base.indexOf("?") >= 0 ? "&" : "?";
    return base + sep + "t=" + encodeURIComponent(theme) + hash;
  };

  document.addEventListener("click", (e) => {
    if (!window.MC_PREVIEW) return;
    const a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!a) return;
    const href = a.getAttribute("href");
    if (!href || href.startsWith("#") || /^[a-z]+:/i.test(href) || !/\.html/.test(href)) return;
    if (a.closest(".nav-links")) return;      // 导航有自己的淡出处理
    MC.savePreviewState();
    a.setAttribute("href", MC.previewHrefTheme(href));
  }, true);

  /* 上报“我在干什么”：管理员面板靠它显示谁在线、在哪个页面。
     只在登录后、页面可见时发，40 秒一次；关掉页面就不发了，
     管理员那边 150 秒没心跳就判定离线。 */
  const PRESENCE_TEXT = {
    index: "在识别页（传谱子）",
    history: "在翻历史记录",
    metronome: "在节拍器页面练琴",
    record: "在看单条谱面",
    settings: "在设置页调东西",
    account: "在账号页"
  };

  function sendPresence() {
    if (document.hidden) return;
    let tok = "";
    try { tok = localStorage.getItem("mc.auth") || ""; } catch (_) { return; }
    if (!tok) return;
    const page = (document.body && document.body.dataset.page) || "";
    MC.post("/api/presence", { page, activity: PRESENCE_TEXT[page] || "" }).catch(() => {});
  }

  function bindPresence() {
    sendPresence();
    setInterval(sendPresence, 40000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") sendPresence();
    });
  }

  /* 管理员“一键进入某人账户”之后，顶上挂一条，别忘了自己现在是别人的身份 */
  function showImpersonationBar() {
    let back = null;
    try { back = JSON.parse(localStorage.getItem("mc.adminBackup") || "null"); } catch (_) { back = null; }
    if (!back || !back.token) return;
    if (document.getElementById("mc-imp-bar")) return;
    const me = (() => { try { return localStorage.getItem("mc.name") || ""; } catch (_) { return ""; } })();
    /* 自查一下这条还该不该挂：如果现在的账号就是管理员本人（比如已经点过返回、
       或者干脆重新登录成了自己），说明这条是上一回留下的，直接扔掉，
       否则每次打开页面都顶着“正以 XX 的身份查看”，看着像账号串了。 */
    if (back.name && me && me === back.name) {
      try { localStorage.removeItem("mc.adminBackup"); } catch (_) { /* ignore */ }
      return;
    }
    if (back.as && me && me !== back.as) {
      try { localStorage.removeItem("mc.adminBackup"); } catch (_) { /* ignore */ }
      return;
    }
    const bar = document.createElement("button");
    bar.type = "button";
    bar.id = "mc-imp-bar";
    bar.className = "mc-imp-chip";
    bar.title = "点这里回到管理员账号";
    /* 只占导航栏里一个小胶囊的位置，不另起一行、不把整页往下挤 */
    bar.innerHTML = '<span class="k">🔑</span><span class="who">' + (me || "该账号") +
      '</span><span class="back">返回管理员 ›</span>';
    bar.addEventListener("click", () => {
      try {
        /* 先把“巡查用”这枚令牌注销掉：只注销这一枚，对方自己的手机电脑
           一点不受影响，也不会在服务器上一直留着一枚我用的钥匙。 */
        const cur = localStorage.getItem("mc.auth") || "";
        if (cur && cur !== back.token) {
          fetch("/api/account/logout", {
            method: "POST",
            headers: { "X-MC-Auth": cur, "Content-Type": "application/json" },
            body: "{}",
            credentials: "same-origin",
            keepalive: true
          }).catch(() => {});
        }
        localStorage.setItem("mc.auth", back.token);
        if (back.name) localStorage.setItem("mc.name", back.name);
        localStorage.removeItem("mc.adminBackup");
      } catch (_) { /* ignore */ }
      location.href = "index.html";
    });
    /* 塞进导航右侧（有 .nav-right 就进那里），导航里没有就退回到导航条本身 */
    const slot = document.querySelector(".nav-right") || document.querySelector(".nav");
    if (slot) slot.appendChild(bar);
    else document.body.appendChild(bar);
  }

  /* 主题是挂在账号上的：手机上换成鎏金，电脑这页不刷新还是旧颜色。
     切回这个标签时悄悄再取一次账号主题，变了就换，没变什么都不做。 */
  function bindThemeRefresh() {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      let tok = "";
      try { tok = localStorage.getItem("mc.auth") || ""; } catch (_) { return; }
      if (!tok) return;
      MC.applyTheme().catch(() => {});
    });
  }

  /* 同一个浏览器开好几个标签：在设置页换了主题 / 玻璃 / 动画，
     别的标签还挂着旧颜色，看着就是"颜色不同步"。storage 事件一来就跟着换。
     这里只改 DOM，不再写一遍 localStorage，免得几个标签互相触发。 */
  function paintGlass(glass, anim) {
    const kind = ["none", "frosted", "liquid"].includes(glass) ? glass : "liquid";
    document.documentElement.setAttribute("data-glass", kind);
    document.documentElement.setAttribute("data-anim", anim ? "on" : "off");
    const el = document.getElementById("mc-island");
    if (!el) return;
    el.classList.remove("glass-none", "glass-frosted", "glass-liquid");
    el.classList.add("glass-" + kind);
    el.classList.toggle("anim-on", !!anim);
  }

  function bindCrossTab() {
    const readGlass = () => localStorage.getItem("mc.glass") || "liquid";
    const readAnim = () => localStorage.getItem("mc.anim") !== "off";
    window.addEventListener("storage", (e) => {
      const k = e.key || "";
      if (k === "mc.theme") {
        const name = e.newValue || "默认";
        if (name === "默认") document.documentElement.removeAttribute("data-theme");
        else document.documentElement.setAttribute("data-theme", name);
        MC.themeName = name;
        if (MC.syncThemeColor) MC.syncThemeColor();
        return;
      }
      if (k === "mc.glass" || k === "mc.anim") {
        paintGlass(readGlass(), readAnim());
        return;
      }
      if (k === "mc.auth") {
        /* 别的标签退了登录 / 换了账号：这页还挂着旧身份，
           点识别会报"先登录"，干脆直接刷新对齐。 */
        location.reload();
      }
    });
  }

  /* ---------------------------------------------------------------
   非关键模块延迟加载（轻量化）
   彩蛋、更新说明、Bug 反馈这三套加起来快 90KB JS + 55KB CSS，
   每次打开任何一页都要解析一遍，老电脑光解析就吃掉几百毫秒。
   它们都不参与首屏：等页面画完、浏览器空闲下来再挂，
   用户一点屏幕（比如要去点反馈）就提前加载。
   --------------------------------------------------------------- */
  MC.loadDeferred = function () {
    if (MC._deferred) return MC._deferred;
    // eggs.css 每个页面在 <head> 里已经挂了一份（?v=1222），这里别再用另一个
    // 版本号挂第二份——同一份 9KB 会被下两遍、解析两遍，纯浪费。
    const CSS = ["assets/release.css?v=1289", "assets/bugreport.css?v=1231"];
    const JS = ["assets/eggs.js?v=1280", "assets/release.js?v=1277", "assets/bugreport.js?v=1231"];
    MC._deferred = new Promise((resolve) => {
      const head = document.head;
      CSS.forEach((href) => {
        if (head.querySelector('link[href="' + href + '"]')) return;
        const l = document.createElement("link");
        l.rel = "stylesheet";
        l.href = href;
        head.appendChild(l);
      });
      let left = JS.length;
      const done = () => { if (--left === 0) resolve(); };
      JS.forEach((src) => {
        if (document.querySelector('script[src="' + src + '"]')) { done(); return; }
        const s = document.createElement("script");
        s.src = src;
        s.async = false;          // 保持顺序：eggs → release → bugreport
        s.onload = done;
        s.onerror = done;         // 加载失败也别卡住后面的
        document.body.appendChild(s);
      });
      if (!JS.length) resolve();
    });
    return MC._deferred;
  };

  function scheduleDeferred() {
    const go = () => MC.loadDeferred();
    // 用户一动就提前加载（想去点反馈按钮时，脚本基本已经到位了）
    ["pointerdown", "keydown", "touchstart"].forEach((ev) => {
      window.addEventListener(ev, go, { once: true, passive: true });
    });
    const idle = window.requestIdleCallback || ((cb) => setTimeout(cb, 900));
    setTimeout(() => idle(go, { timeout: 1500 }), 260);
  }

  /* 低配机器自动收一档：模糊半径砍半、常驻动画停掉。
     只在用户从没手动选过玻璃/动画时动手，选过就完全听他的。 */
  function applyPerfMode() {
    let choseGlass = false, choseAnim = false;
    try {
      choseGlass = localStorage.getItem("mc.glass") !== null;
      choseAnim = localStorage.getItem("mc.anim") !== null;
    } catch (_) { /* ignore */ }
    const cores = navigator.hardwareConcurrency || 8;
    const mem = navigator.deviceMemory || 8;
    const weak = cores <= 4 || mem <= 4;
    document.documentElement.classList.toggle("mc-lowperf", weak);
    if (weak && !choseGlass) document.documentElement.setAttribute("data-glass", "frosted");
    if (weak && !choseAnim) document.documentElement.setAttribute("data-anim", "on");
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", MC.boot);
  else MC.boot();
})();

