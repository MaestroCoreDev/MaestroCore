/* 账号页：用户名 + 密码，登录 / 注册两个 Tab */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const MC = (window.MC = window.MC || {});
  let mode = "login";
  let adding = false;   // true = 已登录状态下又点了「登录其他账号」，登录成功后不跳页

  function msg(text, kind) {
    const el = $("msg");
    el.textContent = text || "";
    el.className = "acc-msg" + (kind ? " " + kind : "");
  }

  let toastTimer = null;
  function toast(text, ms) {
    let box = $("mc-toast");
    if (!box) {
      box = document.createElement("div");
      box.id = "mc-toast";
      box.className = "mc-toast";
      document.body.appendChild(box);
    }
    box.innerHTML = text;
    box.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.remove("show"), ms || 4000);
  }

  function setToken(t) {
    try {
      if (t) localStorage.setItem("mc.auth", t);
      else localStorage.removeItem("mc.auth");
    } catch (e) { /* 隐私模式：只靠 cookie */ }
  }

  /* 名字存一份，别的页面右下角角标要显示它（不用每次都问服务器） */
  function setName(name) {
    try {
      if (name) localStorage.setItem("mc.name", name);
      else localStorage.removeItem("mc.name");
    } catch (e) { /* 同上 */ }
  }

  function nextPage() {
    let next = "";
    try { next = localStorage.getItem("mc.next") || ""; } catch (e) { next = ""; }
    /* 只认本目录下的 html，别被拼出个外部地址 */
    if (!/^[A-Za-z0-9_\-]+\.html(\?.*)?$/.test(next)) next = "";
    try { localStorage.removeItem("mc.next"); } catch (e) { /* ignore */ }
    return next || "history.html";
  }

  /* ---------------- 本机账号：登过的都记着，能一键切 ---------------- */
  const ACC_KEY = "mc.accounts";
  function readAccounts() {
    try {
      const raw = JSON.parse(localStorage.getItem(ACC_KEY) || "[]");
      return Array.isArray(raw) ? raw.filter((a) => a && a.name && a.token) : [];
    } catch (e) { return []; }
  }
  function writeAccounts(list) {
    try { localStorage.setItem(ACC_KEY, JSON.stringify(list.slice(0, 8))); } catch (e) { /* ignore */ }
  }
  function saveAccount(data) {
    if (!data || !data.name) return;
    const list = readAccounts();
    const idx = list.findIndex((a) => (a.name || "").toLowerCase() === data.name.toLowerCase());
    const entry = {
      name: data.name,
      token: data.token || (idx >= 0 ? list[idx].token : ""),
      admin: !!data.admin,
      id: data.id || (idx >= 0 ? list[idx].id : ""),
      stale: false,
    };
    if (!entry.token) return;
    if (idx >= 0) list[idx] = entry;
    else list.unshift(entry);
    writeAccounts(list);
    renderSwitch();
  }
  function dropAccount(name) {
    writeAccounts(readAccounts().filter((a) => (a.name || "").toLowerCase() !== String(name || "").toLowerCase()));
    renderSwitch();
  }
  function currentName() {
    try { return localStorage.getItem("mc.name") || ""; } catch (e) { return ""; }
  }

  function renderSwitch() {
    const card = $("card-switch");
    const host = $("switch-list");
    if (!card || !host) return;
    const list = readAccounts();
    // 两个及以上才叫“能切换”，只有一个账号就不摆这个卡片
    if (list.length < 2) { card.style.display = "none"; host.innerHTML = ""; return; }
    card.style.display = "";
    const cur = currentName().toLowerCase();
    host.innerHTML = list.map((a, i) => {
      const isCur = (a.name || "").toLowerCase() === cur;
      return '<div class="sw-row' + (isCur ? " cur" : "") + (a.stale ? " stale" : "") +
        '" data-switch="' + i + '" role="button" tabindex="0"' +
        ' title="' + (isCur ? "现在是这个账号" : "点一下切换到 " + esc(a.name)) + '">' +
        '<span class="sw-avatar" style="--i:' + i + '">' + esc((a.name || "?").trim().slice(0, 1)) + "</span>" +
        '<span class="sw-name">' + esc(a.name) + "</span>" +
        (a.admin ? '<span class="sw-badge">管理员</span>' : "") +
        (a.stale ? '<span class="sw-badge stale">登录已失效</span>' : "") +
        '<span class="sw-fill"></span>' +
        (isCur ? '<span class="sw-cur">当前</span>' : "") +
        '<button class="sw-del" type="button" data-drop-name="' + esc(a.name) + '" title="从本机列表里移除">移除</button>' +
      "</div>";
    }).join("");

    // 整行就是切换按钮：点空白处、点名字、点头像都算（切换前先过一下验证弹窗）
    host.querySelectorAll(".sw-row").forEach((row) => {
      const acc = list[Number(row.dataset.switch)];
      if (!acc) return;
      const isCur = (acc.name || "").toLowerCase() === cur;
      row.addEventListener("click", (e) => {
        if (e.target.closest(".sw-del")) return;   // 移除键有自己的活
        if (isCur) return;
        askSwitch(acc);
      });
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (!isCur) askSwitch(acc);
        }
      });
    });
    // 移除：认名字不认下标，点哪行就只掉哪行
    host.querySelectorAll("[data-drop-name]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        const row = btn.closest(".sw-row");
        if (row) removeAccountAnimated(btn.dataset.dropName, row);
      });
    });
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  async function switchTo(acc, captchaToken) {
    if (!acc || !acc.token) return;
    msg("正在切到 " + acc.name + "…", "");
    const inModal = !!(pendingSwitch && $("cap-modal") && $("cap-modal").classList.contains("open"));
    const modalMsg = $("capm-msg");
    if (inModal && modalMsg) { modalMsg.textContent = "正在切换…"; modalMsg.className = "acc-msg"; }
    try {
      const body = { token: acc.token };
      if (captchaToken) body.captcha_token = captchaToken;
      const data = await api("/api/account/switch", body);
      setToken(data.token);
      setName(data.name);
      saveAccount(data);
      render(data);
      if (window.MC && MC.applyTheme) MC.applyTheme();
      msg("已经切到 " + data.name, "ok");
      toast("已切换到 <b>" + esc(data.name) + "</b>");
      if (inModal) closeModal();
    } catch (e) {
      // 401 之外（服务器挂了、断网）照旧只是提示一下
      if (e.status === 401) {
        // 这枚令牌真被注销过了：就地展开登录表单、名字已填好，输一次密码就能接着用
        if (inModal) closeModal();
        const list = readAccounts();
        const idx = list.findIndex((a) => (a.name || "").toLowerCase() === (acc.name || "").toLowerCase());
        if (idx >= 0) { list[idx].stale = true; writeAccounts(list); }
        renderSwitch();
        beginReauth(acc);
        msg("「" + esc(acc.name) + "」这枚登录已经过期了，重新输一次密码就能接着切。", "err");
        return;
      }
      const text = e.message || "切换失败";
      msg(text, "err");
      if (inModal && modalMsg) {
        modalMsg.textContent = text;
        modalMsg.className = "acc-msg err";
        capModal.reset("这次验证没通过，重新拖一次");
      } else {
        toast("切换没成功：" + esc(text) + "（服务要是旧版本，重开一下「启动网页.bat」）", 6000);
        renderSwitch();
      }
    }
  }

  /* 已失效的账号：不弹窗、也不让用户退出去，直接原地把登录表单摊开、用户名填好 */
  function beginReauth(acc) {
    adding = true;
    $("card-user").style.display = "none";
    $("card-login").style.display = "";
    $("btn-cancel-add").style.display = "";
    applyMode("login");
    $("username").value = acc && acc.name ? acc.name : "";
    $("password").value = "";
    $("cap-field").style.display = "";
    capReset();
    try { $("password").focus(); } catch (e) { /* ignore */ }
  }

  async function api(path, body) {
    const res = await fetch(path, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = {};
    try { data = await res.json(); } catch (e) { data = {}; }
    if (!res.ok) {
      const err = new Error(data.msg || data.error || ("HTTP " + res.status));
      err.data = data;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function applyMode(next) {
    mode = next;
    document.querySelectorAll(".seg-tab").forEach((b) => {
      b.classList.toggle("on", b.dataset.tab === next);
    });
    $("card-title").textContent = next === "login" ? "登录" : "注册";
    $("btn-go").textContent = next === "login" ? "登录" : "注册并登录";
    $("password").autocomplete = next === "login" ? "current-password" : "new-password";
    $("tip").textContent = next === "login"
      ? "用户名和密码必须严格对上；同一个账号连续输错 5 次会锁 10 分钟。"
      : "用户名全站唯一，撞名会提示“该账号已被使用”；密码至少 6 位，存的是哈希不是明文。";
    msg("");
    capSyncBtn();
  }

  document.querySelectorAll(".seg-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      applyMode(btn.dataset.tab);
      capReset("换了页面，重新拖一次滑块");   // 验证跟这次提交绑死，不给复用
    });
  });

/* ---------------- 滑块人机验证（原生 Canvas，零依赖） ----------------
     前端只负责如实上报：拖到最右、耗时多少；判定全部在服务端做：
     耗时 <200ms 判机器人、口令绑 IP + 会话、3 分钟过期、只能用一次。
     登录卡里一个、切换账号的小弹窗里一个，所以做成工厂，两边各来一份。 */

  const ADMIN_NAME = "maestrocore";
  const CAP_HINT = "按住方块，拖到最右边";

  function isAdminName(name) {
    return String(name || "").trim().toLowerCase() === ADMIN_NAME;
  }

  function cssVar(name, fallback) {
    try {
      const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return v || fallback;
    } catch (e) { return fallback; }
  }

  /* 主题里的颜色可能是 #rgb / #rrggbb / rgb() / color-mix()，canvas 只吃前三种，
     所以统一换成 rgba；认不出的直接原样用，不至于画不出来。 */
  let PAL = null;
  let PAL_SIG = "";

  /* 拖滑块时每一帧都会重画，主题色没必要每帧都去算一遍 getComputedStyle。
     只在主题/玻璃样式变了之后重新取一次。 */
  function palette() {
    let sig = "";
    try {
      const r = document.documentElement;
      sig = (r.getAttribute("data-theme") || "") + "|" + (r.getAttribute("data-glass") || "") + "|" + (r.className || "");
    } catch (_) { sig = ""; }
    if (PAL && PAL_SIG === sig) return PAL;
    PAL_SIG = sig;
    PAL = {
      accent: cssVar("--mc-accent", "#3b6cff"),
      muted: cssVar("--mc-text-muted", "#8b909c"),
      surface: cssVar("--mc-surface", "#ffffff"),
      line: cssVar("--mc-line", "#e6e7ec"),
    };
    return PAL;
  }

  function withAlpha(color, alpha) {
    const c = String(color || "").trim();
    let m = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (m) {
      let hex = m[1];
      if (hex.length === 3) hex = hex.split("").map((x) => x + x).join("");
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      return "rgba(" + r + "," + g + "," + b + "," + alpha + ")";
    }
    m = c.match(/^rgba?\(([^)]+)\)$/i);
    if (m) {
      const p = m[1].split(",").map((s) => s.trim());
      return "rgba(" + p[0] + "," + p[1] + "," + (p[2] || "0") + "," + alpha + ")";
    }
    return c || "rgba(128,128,128," + alpha + ")";
  }

  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, h / 2, Math.max(0, w) / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function sleep(ms) { return new Promise((r) => setTimeout(r, Math.max(0, ms | 0))); }

  function makeSlider(cfg) {
    const conf = cfg || {};
    const sel = conf.ids || {};
    const DEFAULT_HINT = conf.defaultHint || CAP_HINT;
    const S = {
      id: "", token: "", ok: false, verifying: false, err: false,
      canvas: null, ctx: null, wrap: null, tipEl: null, dpr: 1,
      w: 0, h: 44, knob: 46, x: 0, max: 0, dragging: false, t0: 0, pts: [],
    };

    function tip(text, kind) {
      if (!S.tipEl) return;
      S.tipEl.textContent = text;
      S.tipEl.style.color = kind === "err" ? "#d14343" : (kind === "ok" ? "var(--mc-accent)" : "");
    }

    function sync() { if (conf.onSync) { try { conf.onSync(S); } catch (_) {} } }

    function resize() {
      if (!S.canvas || !S.wrap) return;
      const cssW = Math.max(200, S.wrap.clientWidth || 260);
      S.dpr = Math.min(2, window.devicePixelRatio || 1);
      S.w = cssW;
      S.canvas.width = Math.round(cssW * S.dpr);
      S.canvas.height = Math.round(S.h * S.dpr);
      S.canvas.style.height = S.h + "px";
      S.max = Math.max(0, cssW - S.knob);
      if (S.ok) S.x = S.max;
      else if (S.x > S.max) S.x = S.max;
    }

    function draw() {
      const ctx = S.ctx;
      if (!ctx) return;
      const pal = palette();
      const accent = pal.accent;
      const muted = pal.muted;
      const surface = pal.surface;
      const line = pal.line;
      ctx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0);
      ctx.clearRect(0, 0, S.w, S.h);

      // 底轨
      roundRect(ctx, 0.5, 0.5, S.w - 1, S.h - 1, 11);
      ctx.fillStyle = withAlpha(surface, 0.35);
      ctx.fill();

      // 已拖过的进度
      if (S.x > 0) {
        roundRect(ctx, 0.5, 0.5, S.x + S.knob, S.h - 1, 11);
        ctx.fillStyle = withAlpha(accent, S.ok ? 0.24 : 0.14);
        ctx.fill();
      }

      // 提示文字
      ctx.fillStyle = S.ok ? accent : muted;
      ctx.font = "13px -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(S.ok ? "验证通过" : (S.err ? "再拖一次" : CAP_HINT),
                   S.w / 2 + S.knob / 4, S.h / 2 + 0.5);

      // 滑块
      roundRect(ctx, S.x + 3, 3, S.knob - 6, S.h - 6, 9);
      ctx.fillStyle = S.ok ? accent : surface;
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = S.ok ? accent : withAlpha(line, 1);
      ctx.stroke();

      // 滑块上的箭头
      ctx.fillStyle = S.ok ? "#fff" : accent;
      ctx.font = "600 15px -apple-system, 'Segoe UI', sans-serif";
      ctx.fillText(S.ok ? "✓" : "›››", S.x + S.knob / 2, S.h / 2 + 0.5);
    }

    async function issue() {
      try {
        const d = await api("/api/captcha/issue", {});
        S.id = d.id || "";
        if (!S.id) tip("验证题没发出来，点一下滑块重试", "err");
      } catch (e) {
        S.id = "";
        tip("验证题没发出来，检查一下网络再点滑块", "err");
      }
    }

    async function verify(elapsed, points) {
      if (S.verifying) return;
      S.verifying = true;
      tip("正在校验…", "");
      try {
        const d = await api("/api/captcha/verify", {
          id: S.id,
          elapsed_ms: Math.round(elapsed),
          done: true,
          points: points || [],
        });
        S.token = d.captcha_token || "";
        S.ok = !!S.token;
        S.err = false;
        S.x = S.max;
        if (S.wrap) {
          S.wrap.classList.remove("err");
          S.wrap.classList.add("ok");
          S.wrap.dataset.lock = "1";
        }
        tip(conf.passTip || "验证通过", "ok");
      } catch (e) {
        S.ok = false;
        S.token = "";
        S.err = true;
        S.x = 0;
        if (S.wrap) {
          S.wrap.classList.remove("ok");
          S.wrap.classList.add("err");
          S.wrap.dataset.lock = "";
        }
        tip(e.message || "验证没通过，重新拖一次", "err");
        issue();
      } finally {
        S.verifying = false;
        draw();
        sync();
        if (S.ok && conf.onPass) { try { conf.onPass(S.token); } catch (_) {} }
      }
    }

    function reset(hint) {
      S.ok = false;
      S.token = "";
      S.err = false;
      S.x = 0;
      S.dragging = false;
      S.pts = [];
      if (S.wrap) {
        S.wrap.classList.remove("ok", "err");
        S.wrap.dataset.lock = "";
      }
      tip(hint || DEFAULT_HINT, "");
      draw();
      sync();
      issue();
    }

    function posFrom(e) {
      const rect = S.canvas.getBoundingClientRect();
      const x = (e.clientX - rect.left) - S.knob / 2;
      return Math.max(0, Math.min(S.max, x));
    }

    function onDown(e) {
      if (S.ok || S.verifying) return;
      e.preventDefault();
      S.dragging = true;
      S.err = false;
      S.t0 = performance.now();
      S.x = posFrom(e);
      // 记轨迹：时间、滑块位置、手指纵坐标。服务端拿这个判断是不是人拖的
      const ry = e.clientY - S.canvas.getBoundingClientRect().top;
      S.pts = [[Math.round(performance.now()), Math.round(S.x), Math.round(ry)]];
      if (S.wrap) S.wrap.classList.remove("err");
      try { S.canvas.setPointerCapture(e.pointerId); } catch (_) { /* 老浏览器没有也行 */ }
      tip(CAP_HINT, "");
      draw();
    }

    function onMove(e) {
      if (!S.dragging) return;
      e.preventDefault();
      S.x = posFrom(e);
      if (S.pts && S.pts.length < 200) {
        const ry = e.clientY - S.canvas.getBoundingClientRect().top;
        S.pts.push([Math.round(performance.now()), Math.round(S.x), Math.round(ry)]);
      }
      draw();
    }

    function onUp(e) {
      if (!S.dragging) return;
      S.dragging = false;
      try { S.canvas.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      // 补一个松手点：手快的时候可能只在按下那一刻记过一个点，
      // 服务端会以为数据不全，顺手把终点也塞进去
      if (S.pts && S.pts.length < 200) {
        const ry = e.clientY - S.canvas.getBoundingClientRect().top;
        S.pts.push([Math.round(performance.now()), Math.round(S.x), Math.round(ry)]);
      }
      const elapsed = performance.now() - S.t0;
      if (S.x < S.max - 2) {
        S.x = 0;
        S.err = true;
        tip("要拖到最右边才放行，再试一次", "err");
        draw();
        return;
      }
      // 拖得太快：只有“快得不正常”才拦，真人甩一下也常有 150ms 的，
      // 门槛放太低会把人挡在外面（这台机器上已经踩过一次）
      if (elapsed < 60) {
        S.x = 0;
        S.err = true;
        if (S.wrap) S.wrap.classList.add("err");
        tip("拖得太快了，按正常速度再拖一次", "err");
        draw();
        issue();
        return;
      }
      verify(elapsed, S.pts);
    }

    /* 键盘也能过：按住 → 键推过去；同样要 ≥200ms 才算人 */
    function onKey(e) {
      if (S.ok || S.verifying) return;
      if (e.key !== "ArrowRight" && e.key !== "End") return;
      e.preventDefault();
      if (S.x === 0) { S.t0 = performance.now(); S.pts = []; }
      S.x = e.key === "End" ? S.max : Math.min(S.max, S.x + 28);
      // 键盘也造一条轨迹出来：纵向恒定，横向每次一格，时间用真实按键时间
      if (!S.pts) S.pts = [];
      if (S.pts.length < 200) {
        S.pts.push([Math.round(performance.now()), Math.round(S.x), Math.round(S.knob / 2)]);
      }
      draw();
      if (S.x >= S.max - 2) {
        const elapsed = performance.now() - S.t0;
        if (elapsed < 60) {
          S.x = 0;
          S.err = true;
          tip("按得太急了，再按几下 → 键", "err");
          draw();
          return;
        }
        verify(elapsed, S.pts);
      }
    }

    function init() {
      S.wrap = $(sel.wrap);
      S.canvas = $(sel.canvas);
      S.tipEl = sel.tip ? $(sel.tip) : null;
      if (!S.canvas || !S.wrap) return;
      S.ctx = S.canvas.getContext("2d");
      resize();
      draw();
      window.addEventListener("resize", () => { resize(); draw(); });
      S.canvas.addEventListener("pointerdown", onDown);
      S.canvas.addEventListener("pointermove", onMove);
      S.canvas.addEventListener("pointerup", onUp);
      S.canvas.addEventListener("pointercancel", onUp);
      S.canvas.addEventListener("keydown", onKey);
      // 点了没反应（比如题没发下来）：点一下空白处重发
      S.wrap.addEventListener("click", (e) => {
        if (e.target === S.canvas) return;
        if (!S.ok) issue();
      });
    }

    return { state: S, init, reset, draw, resize, issue, sync };
  }

  /* 登录卡里的那块：没拖完就不让点登录（管理员名字走白名单，直接放行） */
  const capLogin = makeSlider({
    ids: { canvas: "cap-canvas", wrap: "cap-wrap", tip: "cap-tip" },
    passTip: "验证通过，可以提交了",
    onSync(S) {
      const btn = $("btn-go");
      if (!btn) return;
      btn.disabled = !S.ok;   // 谁登录都要先把滑块拖完
    },
  });

  /* 切换账号小弹窗里的那块：验过了就直接去切 */
  const capModal = makeSlider({
    ids: { canvas: "capm-canvas", wrap: "capm-wrap", tip: "capm-tip" },
    passTip: "验证通过，正在切换…",
    defaultHint: "拖到底松手就切，不用再点确定",
    onPass() { runPendingSwitch(); },
  });

  const capReset = (hint) => capLogin.reset(hint);
  const capSyncBtn = () => capLogin.sync();
  function capInit() { capLogin.init(); capModal.init(); }

  /* ---------------- 切换账号：一个小弹窗 + 滑块，不动密码 ---------------- */
  let pendingSwitch = null;

  function modalEl() { return $("cap-modal"); }

  function openModal() {
    const m = modalEl();
    if (!m) return;
    m.style.display = "";
    m.setAttribute("aria-hidden", "false");
    // 下一帧再加 open，过渡才有起点
    requestAnimationFrame(() => m.classList.add("open"));
  }

  /* 当前账号已经从本机摘掉了：连服务端的 cookie 一起清，否则刷新还会自动登回来 */
  async function killSession() {
    try { await api("/api/account/logout", {}); } catch (e) { /* 网络不通也照走，至少本地清掉 */ }
    setToken("");
    setName("");
    location.reload();
  }

  function closeModal() {
    const m = modalEl();
    pendingSwitch = null;
    if (!m) return;
    m.classList.remove("open");
    m.setAttribute("aria-hidden", "true");
    setTimeout(() => {
      if (!m.classList.contains("open")) m.style.display = "none";
    }, 280);
  }

  function askSwitch(acc, opts) {
    if (!acc || !acc.token) return;
    const auto = !!(opts && opts.auto);
    pendingSwitch = { acc: acc, auto: auto };
    const t = $("capm-title");
    const s = $("capm-sub");
    const mm = $("capm-msg");
    if (t) t.textContent = (auto ? "接着登 " : "切换到 ") + acc.name;
    if (s) s.textContent = auto
      ? "刚把这个号从本机列表里移除了，顺手帮你登进另一个"
      : "换个身份不用输密码，拖一下滑块确认是你本人";
    if (mm) mm.textContent = "";
    openModal();
    // 弹窗刚 display 出来，宽度要等一帧才拿得到，晚一点再量
    requestAnimationFrame(() => {
      capModal.resize();
      capModal.reset();
      try { capModal.state.canvas.focus(); } catch (_) {}
    });
  }

  async function runPendingSwitch() {
    const p = pendingSwitch;
    if (!p) return;
    const xBtn = $("capm-x");
    if (xBtn) xBtn.disabled = true;
    await switchTo(p.acc, capModal.state.token);
    if (xBtn) xBtn.disabled = false;
  }

  (function bindModal() {
    const m = modalEl();
    if (!m) return;
    const quit = () => {
      const wasAuto = !!(pendingSwitch && pendingSwitch.auto);
      closeModal();
      // 当前账号刚被移除，又不想登另一个 → 真退出回登录页
      if (wasAuto) killSession();
    };
    // 右上角的叉、点空白遮罩、Esc，三条路都能关
    const xBtn = $("capm-x");
    if (xBtn) xBtn.addEventListener("click", quit);
    const mask = m.querySelector(".capm-mask");
    if (mask) mask.addEventListener("click", quit);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && m.classList.contains("open")) quit();
    });
  })();

  /* ---------------- 移除账号：向中间收掉 + 下面那行往上挤 ---------------- */
  let removing = false;

  async function removeAccountAnimated(name, row) {
    if (removing || !row) return;
    const list = readAccounts();
    const acc = list.find((a) => (a.name || "").toLowerCase() === String(name || "").toLowerCase());
    if (!acc) { renderSwitch(); return; }
    removing = true;
    const host = $("switch-list");
    const noAnim = document.documentElement.getAttribute("data-anim") === "off";

    try {
      if (!noAnim && host && row.animate) {
        const rect = row.getBoundingClientRect();
        const cs = getComputedStyle(row);
        const padT = parseFloat(cs.paddingTop) || 0;
        const padB = parseFloat(cs.paddingBottom) || 0;
        const gap = 8;

        // 直接在真身上收缩：盒子一点点塌下去，下面的行被布局推着往上走，
        // 卡片高度和底下那句提示一起平滑上移，不会出现“行压住提示”的错位
        row.style.pointerEvents = "none";
        row.style.overflow = "hidden";
        const anim = row.animate([
          {
            height: rect.height + "px",
            paddingTop: padT + "px", paddingBottom: padB + "px",
            marginBottom: "0px", opacity: 1, transform: "scaleX(1)", offset: 0,
          },
          {
            height: rect.height * 0.55 + "px",
            paddingTop: padT * 0.5 + "px", paddingBottom: padB * 0.5 + "px",
            opacity: 0.55, transform: "scaleX(.66)", offset: 0.5,
          },
          {
            height: "0px", paddingTop: "0px", paddingBottom: "0px",
            marginBottom: -gap + "px", opacity: 0, transform: "scaleX(.02)", offset: 1,
          },
        ], {
          duration: 460,
          easing: "cubic-bezier(.38,.06,.2,1)",
          fill: "forwards",
        });

        await sleep(620);
        try { anim.cancel(); } catch (e) { /* ignore */ }
      } else {
        row.style.display = "none";
      }

      // 落库：按名字精确摘掉这一条，不再用下标，避免删错人
      const low = String(name || "").toLowerCase();
      writeAccounts(readAccounts().filter((a) => (a.name || "").toLowerCase() !== low));
      toast("已从本机移除 <b>" + esc(name || "") + "</b>");

      const isCur = low === currentName().toLowerCase();
      const rest = readAccounts();
      if (isCur) {
        setToken("");
        setName("");
        renderSwitch();
        if (rest.length) askSwitch(rest[0], { auto: true });   // 当前这个没了，直接接着登另一个
        else killSession();
      } else {
        renderSwitch();
      }
    } finally {
      removing = false;
    }
  }
    $("btn-go").addEventListener("click", async () => {
    const username = $("username").value.trim();
    const password = $("password").value;
    if (!username) { msg("先填用户名", "err"); return; }
    if (!password) { msg("先填密码", "err"); return; }
    // 不分账号：只要走登录/注册，就得先把滑块拖到底
    if (!capLogin.state.ok) {
      msg("先把下面的滑块拖到最右边完成验证", "err");
      try { capLogin.state.canvas.focus(); } catch (e) { /* ignore */ }
      return;
    }
    const path = mode === "login" ? "/api/account/login" : "/api/account/register";
    const body = { username, password, captcha_token: capLogin.state.token };
    // 换号前先记住现在是谁，别让它从本机列表里掉了
    const prevName = currentName();
    let prevToken = "";
    try { prevToken = localStorage.getItem("mc.auth") || ""; } catch (e) { prevToken = ""; }
    const btn = $("btn-go");
    btn.disabled = true;
    try {
      const data = await api(path, body);
      // 之前登录的那个账号如果不在列表里，补回去（防止它被这次登录挤掉）
      if (prevName && prevToken && prevName.toLowerCase() !== String(data.name || "").toLowerCase()) {
        const list = readAccounts();
        const has = list.some((a) => (a.name || "").toLowerCase() === prevName.toLowerCase());
        if (!has) {
          list.unshift({ name: prevName, token: prevToken, admin: false, id: "", stale: false });
          writeAccounts(list);
        }
      }
      setToken(data.token);
      setName(data.name);
      saveAccount(data);
      const wasAdding = adding;
      if (wasAdding) adding = false;   // 先复位，render 才会画回账号卡
      render(data);
      if (window.MC && MC.applyTheme) MC.applyTheme();   // 登录后立刻换成这个账号的主题
      if (wasAdding) {
        // 加号流程：不跳走，原地回到账号卡，下面「本机账号」里就能来回切
        $("btn-cancel-add").style.display = "none";
        $("username").value = "";
        $("password").value = "";
        msg("");
        toast((mode === "login" ? "已加上 <b>" : "已注册并加上 <b>") + esc(data.name) + "</b>，下面点一下就能切");
        renderSwitch();
        capReset();   // 这一枚验证用掉了，下次再登录要重新拖
        return;
      }
      msg((mode === "login" ? "登录成功：" : "注册成功，已登录：") + data.name, "ok");
      toast((mode === "login" ? "欢迎回来，" : "账号已创建，") + "<b>" + data.name + "</b>");
      const dest = nextPage();
      setTimeout(() => { location.href = dest; }, 800);
    } catch (e) {
      const left = (e.data && e.data.fails_left);
      const text = e.message + (typeof left === "number" && left > 0 ? "（还能试 " + left + " 次）" : "");
      msg(text, "err");
      toast(text, 4000);
      // 口令是一次性的：这次用掉了（或过期了），必须重新拖
      if (e.status === 403 && e.data && e.data.need_captcha) capReset("这次验证用掉了，重新拖一次滑块");
      else capReset("密码不对可以重填，但要把滑块重新拖一次");
    } finally {
      btn.disabled = false;
      capSyncBtn();
    }
  });

  $("password").addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("btn-go").click();
  });

  // 用户名按回车直接跳到密码，不用再去点输入框（电脑上很顺手，手机上也不会弹错键盘）
  $("username").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); try { $("password").focus(); } catch (_) {} }
  });

  // 输入用户名只刷新按钮状态：滑块始终在，不分账号
  $("username").addEventListener("input", () => {
    const field = $("cap-field");
    if (field) field.style.display = "";
    capSyncBtn();
  });

  $("btn-add").addEventListener("click", () => {
    adding = true;
    $("card-user").style.display = "none";
    $("card-login").style.display = "";
    $("btn-cancel-add").style.display = "";
    applyMode("login");
    $("cap-field").style.display = "";
    capReset();
    msg("再登一个账号，两个号都会记在本机，随时切换，不用退出去。");
    try { $("username").focus(); } catch (e) { /* ignore */ }
  });

  $("btn-cancel-add").addEventListener("click", () => {
    adding = false;
    $("btn-cancel-add").style.display = "none";
    $("username").value = "";
    $("password").value = "";
    $("card-login").style.display = "none";
    $("card-user").style.display = "";
    msg("");
  });

  $("btn-logout").addEventListener("click", async () => {
    adding = false;
    $("btn-cancel-add").style.display = "none";
    const who = currentName();
    try { await api("/api/account/logout", {}); } catch (e) { /* 忽略 */ }
    setToken("");
    setName("");
    dropAccount(who);   // 退出后这个号的令牌已经作废，从本机列表里摘掉
    $("card-user").style.display = "none";
    $("card-login").style.display = "";
    $("status").textContent = "未登录";
    setGuest(true);
    applyMode("login");
    capReset();
    msg("已退出登录", "ok");
    if (window.MC && MC.applyTheme) MC.applyTheme();   // 退出后回默认配色
  });

  /* ---------------- 退出全部设备：第一次点变红提醒，6 秒内再点一次才真执行 ---------------- */
  let laArmed = false;
  let laTimer = null;
  function disarmLa() {
    laArmed = false;
    clearTimeout(laTimer);
    const b = $("btn-logout-all");
    if (b) { b.classList.remove("arm"); b.textContent = "退出全部设备"; }
  }
  $("btn-logout-all").addEventListener("click", async () => {
    const b = $("btn-logout-all");
    if (!laArmed) {
      laArmed = true;
      b.classList.add("arm");
      b.textContent = "再点一次，全部设备都退出";
      msg("会把这个账号在所有设备上的登录都清掉（包括这台），确定就再点一次。", "err");
      laTimer = setTimeout(disarmLa, 6000);
      return;
    }
    disarmLa();
    const who = currentName();
    let confirmed = false;
    try {
      const r = await api("/api/account/logout_all", {});
      confirmed = !!(r && r.ok);
    } catch (e) { confirmed = false; }   // 请求没到服务器：别的设备其实还登着
    setToken("");
    setName("");
    dropAccount(who);   // 本机先清掉，至少这台不再用旧令牌
    $("card-user").style.display = "none";
    $("card-login").style.display = "";
    $("status").textContent = "未登录";
    setGuest(true);
    applyMode("login");
    capReset();
    if (confirmed) {
      msg("已退出全部设备，重新登录才能用", "ok");
    } else {
      msg("本机已退出，但服务器没确认，其它设备可能还登着——检查网络后再试一次", "err");
    }
    if (window.MC && MC.applyTheme) MC.applyTheme();
  });

  /* ---------------- 注销账号：按钮变红 → 再点一次才开输入框 ---------------- */
  let delArmed = false;
  let delArmTimer = null;
  function delMsg(text, kind) {
    const el = $("del-msg");
    if (!el) return;
    el.textContent = text || "";
    el.className = "acc-msg" + (kind ? " " + kind : "");
  }
  function disarmDel() {
    delArmed = false;
    clearTimeout(delArmTimer);
    const b = $("btn-del");
    if (b) { b.classList.remove("arm"); b.textContent = "注销账号"; }
  }
  function closeDelBox() {
    const box = $("del-box");
    if (box) box.style.display = "none";
    const p = $("del-password");
    if (p) p.value = "";
    delMsg("");
    disarmDel();
  }

  if ($("btn-del")) {
    $("btn-del").addEventListener("click", () => {
      const box = $("del-box");
      if (box && box.style.display !== "none") { closeDelBox(); return; }   // 已经打开了，再点就收起来
      const b = $("btn-del");
      if (!delArmed) {
        // 第一次点：只变红，不弹任何东西。防手滑。
        delArmed = true;
        b.classList.add("arm");
        b.textContent = "再点一次 · 真注销";
        clearTimeout(delArmTimer);
        delArmTimer = setTimeout(disarmDel, 6000);
        return;
      }
      disarmDel();
      box.style.display = "";
      delMsg("填一遍密码，确认是你本人。");
      try { $("del-password").focus(); } catch (e) { /* ignore */ }
    });
  }

  if ($("btn-del-cancel")) {
    $("btn-del-cancel").addEventListener("click", closeDelBox);
  }

  if ($("btn-del-go")) {
    $("btn-del-go").addEventListener("click", async () => {
      const pw = ($("del-password").value || "");
      if (!pw) { delMsg("先填密码", "err"); return; }
      const btn = $("btn-del-go");
      btn.disabled = true;
      btn.textContent = "正在注销…";
      const who = currentName();
      try {
        await api("/api/account/delete", { password: pw });
        setToken("");
        setName("");
        dropAccount(who);
        $("card-user").style.display = "none";
        $("card-login").style.display = "";
        $("status").textContent = "未登录";
        setGuest(true);
        applyMode("login");
        msg("账号已注销，记录已经删干净了。", "ok");
        toast("账号已注销");
        if (window.MC && MC.applyTheme) MC.applyTheme();
      } catch (e) {
        delMsg(e.message || "注销失败", "err");
        btn.disabled = false;
        btn.textContent = "确认注销";
      }
    });
  }

  /* ---------------- 改密码：原密码 + 两遍新密码 ---------------- */
  function pwMsg(text, kind) {
    const el = $("pw-msg");
    if (el) {
      el.textContent = text || "";
      el.className = "acc-msg" + (kind ? " " + kind : "");
    }
  }
  function closePwBox() {
    const box = $("pw-box");
    if (box) box.style.display = "none";
    ["pw-old", "pw-new", "pw-new2"].forEach((id) => {
      const el = $(id);
      if (el) el.value = "";
    });
    pwMsg("");
    const go = $("btn-pw-go");
    if (go) { go.disabled = false; go.textContent = "确认改密码"; }
  }

  if ($("btn-pw")) {
    $("btn-pw").addEventListener("click", () => {
      const box = $("pw-box");
      if (box && box.style.display !== "none") { closePwBox(); return; }
      closeDelBox();                       // 两个框别同时摊开
      box.style.display = "";
      pwMsg("先输原密码，再输两遍新密码。");
      try { $("pw-old").focus(); } catch (e) { /* ignore */ }
    });
  }

  if ($("btn-pw-cancel")) {
    $("btn-pw-cancel").addEventListener("click", closePwBox);
  }

  if ($("btn-pw-go")) {
    $("btn-pw-go").addEventListener("click", async () => {
      const old = ($("pw-old").value || "");
      const nw = ($("pw-new").value || "");
      const nw2 = ($("pw-new2").value || "");
      if (!old) { pwMsg("先填原密码", "err"); return; }
      if (nw.length < 6) { pwMsg("新密码至少 6 位", "err"); return; }
      if (nw !== nw2) { pwMsg("两遍新密码不一样", "err"); return; }
      if (nw === old) { pwMsg("新密码和原密码一样，换一个", "err"); return; }
      const btn = $("btn-pw-go");
      btn.disabled = true;
      btn.textContent = "正在改…";
      try {
        const res = await api("/api/account/password", { old: old, "new": nw });
        if (res && res.token) setToken(res.token);   // 旧令牌全作废了，换上新的
        closePwBox();
        msg("密码改好了，其它设备需要重新登录。", "ok");
        toast("密码已更新");
      } catch (e) {
        pwMsg(e.message || "改密码失败", "err");
        btn.disabled = false;
        btn.textContent = "确认改密码";
      }
    });
  }

  /* 没登录时把顶栏导航收掉，只留左上角标志：新人进不来别的页 */
  function setGuest(on) {
    document.body.classList.toggle("mc-guest", !!on);
  }

  function render(user) {
    setGuest(false);      // 登录着：导航放出来（加号流程也算登录着）
    if (adding) return;   // 正在「登录其他账号」，别把表单顶回账号卡
    closeDelBox();        // 换人/重新登录后，注销框别留着
    closePwBox();         // 改密码框也一样，别带着上一个人的输入
    disarmLa();           // 「退出全部设备」的红色警告态也跟着复位
    $("card-login").style.display = "none";
    $("card-user").style.display = "";
    const cancelAdd = $("btn-cancel-add");
    if (cancelAdd) cancelAdd.style.display = "none";
    $("who-name").textContent = user.name || "—";
    $("avatar").textContent = (user.name || "M").trim().slice(0, 1);
    $("status").textContent = user.name || "已登录";
    $("who-sub").textContent = (user.admin ? "管理员" : "普通账号") +
      (user.unlocked && !user.admin ? " · 已用兑换码解锁主题" : "");
  }

  applyMode("login");
  renderSwitch();
  capInit();
  capReset();
  api("/api/account/me").then((data) => {
    if (data.logged_in) {
      setName(data.name);
      let tok = "";
      try { tok = localStorage.getItem("mc.auth") || ""; } catch (e) { tok = ""; }
      if (tok) saveAccount({ name: data.name, token: tok, admin: data.admin, id: data.id });
      render({ name: data.name, admin: data.admin, unlocked: data.unlocked });
    } else {
      $("status").textContent = "未登录";
    }
  }).catch(() => { $("status").textContent = "未登录"; });
})();
