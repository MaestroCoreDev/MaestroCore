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
        '<button class="sw-del" type="button" data-drop="' + i + '" title="从本机列表里移除">移除</button>' +
      "</div>";
    }).join("");

    // 整行就是切换按钮：点空白处、点名字、点头像都算
    host.querySelectorAll(".sw-row").forEach((row) => {
      const acc = list[Number(row.dataset.switch)];
      const isCur = (acc.name || "").toLowerCase() === cur;
      row.addEventListener("click", (e) => {
        if (e.target.closest(".sw-del")) return;   // 移除键有自己的活
        if (isCur) return;
        switchTo(acc);
      });
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (!isCur) switchTo(acc);
        }
      });
    });
    host.querySelectorAll("[data-drop]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const a = list[Number(btn.dataset.drop)];
        if (!a) return;
        dropAccount(a.name);
        if ((a.name || "").toLowerCase() === cur) { setToken(""); setName(""); location.reload(); }
      });
    });
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  async function switchTo(acc) {
    if (!acc || !acc.token) return;
    msg("正在切到 " + acc.name + "…", "");
    try {
      const data = await api("/api/account/switch", { token: acc.token });
      setToken(data.token);
      setName(data.name);
      saveAccount(data);
      render(data);
      if (window.MC && MC.applyTheme) MC.applyTheme();
      msg("已经切到 " + data.name, "ok");
      toast("已切换到 <b>" + esc(data.name) + "</b>");
    } catch (e) {
      // 401 之外（服务器挂了、断网）照旧只是提示一下
      if (e.status === 401) {
        // 这枚令牌真被注销过了：就地展开登录表单、名字已填好，输一次密码就能接着用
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
      toast("切换没成功：" + esc(text) + "（服务要是旧版本，重开一下「启动网页.bat」）", 6000);
      renderSwitch();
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
    $("cap-field").style.display = isAdminName($("username").value) ? "none" : "";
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
    btn.addEventListener("click", () => applyMode(btn.dataset.tab));
  });

  /* ---------------- 滑块人机验证（原生 Canvas，零依赖） ----------------
     前端只负责如实上报：拖到最右、耗时多少；判定全部在服务端做：
     耗时 <200ms 判机器人、口令绑 IP + 会话、3 分钟过期、只能用一次。 */
  const CAP = {
    id: "", token: "", ok: false, verifying: false, err: false,
    canvas: null, ctx: null, wrap: null, dpr: 1,
    w: 0, h: 44, knob: 46, x: 0, max: 0, dragging: false, t0: 0,
  };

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

  function capTip(text, kind) {
    const el = $("cap-tip");
    if (!el) return;
    el.textContent = text;
    el.style.color = kind === "err" ? "#d14343" : (kind === "ok" ? "var(--mc-accent)" : "");
  }

  function capSyncBtn() {
    const btn = $("btn-go");
    if (!btn) return;
    const needCaptcha = !isAdminName($("username") ? $("username").value : "");
    btn.disabled = needCaptcha && !CAP.ok;
  }

  function capResize() {
    if (!CAP.canvas || !CAP.wrap) return;
    const cssW = Math.max(240, CAP.wrap.clientWidth || 300);
    CAP.dpr = Math.min(2, window.devicePixelRatio || 1);
    CAP.w = cssW;
    CAP.canvas.width = Math.round(cssW * CAP.dpr);
    CAP.canvas.height = Math.round(CAP.h * CAP.dpr);
    CAP.canvas.style.height = CAP.h + "px";
    CAP.max = Math.max(0, cssW - CAP.knob);
    if (CAP.ok) CAP.x = CAP.max;
    else if (CAP.x > CAP.max) CAP.x = CAP.max;
  }

  function capDraw() {
    const ctx = CAP.ctx;
    if (!ctx) return;
    const accent = cssVar("--mc-accent", "#3b6cff");
    const muted = cssVar("--mc-text-muted", "#8b909c");
    const surface = cssVar("--mc-surface", "#ffffff");
    const line = cssVar("--mc-line", "#e6e7ec");
    ctx.setTransform(CAP.dpr, 0, 0, CAP.dpr, 0, 0);
    ctx.clearRect(0, 0, CAP.w, CAP.h);

    // 底轨
    roundRect(ctx, 0.5, 0.5, CAP.w - 1, CAP.h - 1, 11);
    ctx.fillStyle = withAlpha(surface, 0.35);
    ctx.fill();

    // 已拖过的进度
    if (CAP.x > 0) {
      roundRect(ctx, 0.5, 0.5, CAP.x + CAP.knob, CAP.h - 1, 11);
      ctx.fillStyle = withAlpha(accent, CAP.ok ? 0.24 : 0.14);
      ctx.fill();
    }

    // 提示文字
    ctx.fillStyle = CAP.ok ? accent : muted;
    ctx.font = "13px -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(CAP.ok ? "验证通过" : (CAP.err ? "再拖一次" : CAP_HINT),
                 CAP.w / 2 + CAP.knob / 4, CAP.h / 2 + 0.5);

    // 滑块
    roundRect(ctx, CAP.x + 3, 3, CAP.knob - 6, CAP.h - 6, 9);
    ctx.fillStyle = CAP.ok ? accent : surface;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = CAP.ok ? accent : withAlpha(line, 1);
    ctx.stroke();

    // 滑块上的箭头
    ctx.fillStyle = CAP.ok ? "#fff" : accent;
    ctx.font = "600 15px -apple-system, 'Segoe UI', sans-serif";
    ctx.fillText(CAP.ok ? "✓" : "›››", CAP.x + CAP.knob / 2, CAP.h / 2 + 0.5);
  }

  async function capIssue() {
    try {
      const d = await api("/api/captcha/issue", {});
      CAP.id = d.id || "";
      if (!CAP.id) capTip("验证题没发出来，点一下滑块重试", "err");
    } catch (e) {
      CAP.id = "";
      capTip("验证题没发出来，检查一下网络再点滑块", "err");
    }
  }

  async function capVerify(elapsed) {
    if (CAP.verifying) return;
    CAP.verifying = true;
    capTip("正在校验…", "");
    try {
      const d = await api("/api/captcha/verify", {
        id: CAP.id,
        elapsed_ms: Math.round(elapsed),
        done: true,
      });
      CAP.token = d.captcha_token || "";
      CAP.ok = !!CAP.token;
      CAP.err = false;
      CAP.x = CAP.max;
      if (CAP.wrap) {
        CAP.wrap.classList.remove("err");
        CAP.wrap.classList.add("ok");
        CAP.wrap.dataset.lock = "1";
      }
      capTip("验证通过，可以提交了", "ok");
    } catch (e) {
      CAP.ok = false;
      CAP.token = "";
      CAP.err = true;
      CAP.x = 0;
      if (CAP.wrap) {
        CAP.wrap.classList.remove("ok");
        CAP.wrap.classList.add("err");
        CAP.wrap.dataset.lock = "";
      }
      capTip(e.message || "验证没通过，重新拖一次", "err");
      capIssue();
    } finally {
      CAP.verifying = false;
      capDraw();
      capSyncBtn();
    }
  }

  function capReset(hint) {
    CAP.ok = false;
    CAP.token = "";
    CAP.err = false;
    CAP.x = 0;
    CAP.dragging = false;
    if (CAP.wrap) {
      CAP.wrap.classList.remove("ok", "err");
      CAP.wrap.dataset.lock = "";
    }
    capTip(hint || CAP_HINT, "");
    capDraw();
    capSyncBtn();
    capIssue();
  }

  function capPosFromEvent(e) {
    const rect = CAP.canvas.getBoundingClientRect();
    const x = (e.clientX - rect.left) - CAP.knob / 2;
    return Math.max(0, Math.min(CAP.max, x));
  }

  function capDown(e) {
    if (CAP.ok || CAP.verifying) return;
    e.preventDefault();
    CAP.dragging = true;
    CAP.err = false;
    CAP.t0 = performance.now();
    CAP.x = capPosFromEvent(e);
    if (CAP.wrap) CAP.wrap.classList.remove("err");
    try { CAP.canvas.setPointerCapture(e.pointerId); } catch (_) { /* 老浏览器没有也行 */ }
    capTip(CAP_HINT, "");
    capDraw();
  }

  function capMove(e) {
    if (!CAP.dragging) return;
    e.preventDefault();
    CAP.x = capPosFromEvent(e);
    capDraw();
  }

  function capUp(e) {
    if (!CAP.dragging) return;
    CAP.dragging = false;
    try { CAP.canvas.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    const elapsed = performance.now() - CAP.t0;
    if (CAP.x < CAP.max - 2) {
      CAP.x = 0;
      CAP.err = true;
      capTip("要拖到最右边才放行，再试一次", "err");
      capDraw();
      return;
    }
    // 拖得太快：脚本的特征，前端先拦一道，服务端还会再拦一次
    if (elapsed < 200) {
      CAP.x = 0;
      CAP.err = true;
      if (CAP.wrap) CAP.wrap.classList.add("err");
      capTip("拖得太快了，按正常速度再拖一次", "err");
      capDraw();
      capIssue();
      return;
    }
    capVerify(elapsed);
  }

  /* 键盘也能过：按住 → 键推过去；同样要 ≥200ms 才算人 */
  function capKey(e) {
    if (CAP.ok || CAP.verifying) return;
    if (e.key !== "ArrowRight" && e.key !== "End") return;
    e.preventDefault();
    if (CAP.x === 0) CAP.t0 = performance.now();
    CAP.x = e.key === "End" ? CAP.max : Math.min(CAP.max, CAP.x + 28);
    capDraw();
    if (CAP.x >= CAP.max - 2) {
      const elapsed = performance.now() - CAP.t0;
      if (elapsed < 200) {
        CAP.x = 0;
        CAP.err = true;
        capTip("按得太急了，再按几下 → 键", "err");
        capDraw();
        return;
      }
      capVerify(elapsed);
    }
  }

  function capInit() {
    CAP.wrap = $("cap-wrap");
    CAP.canvas = $("cap-canvas");
    if (!CAP.canvas || !CAP.wrap) return;
    CAP.ctx = CAP.canvas.getContext("2d");
    capResize();
    capDraw();
    window.addEventListener("resize", () => { capResize(); capDraw(); });
    CAP.canvas.addEventListener("pointerdown", capDown);
    CAP.canvas.addEventListener("pointermove", capMove);
    CAP.canvas.addEventListener("pointerup", capUp);
    CAP.canvas.addEventListener("pointercancel", capUp);
    CAP.canvas.addEventListener("keydown", capKey);
    // 点了没反应（比如题没发下来）：点一下空白处重发
    CAP.wrap.addEventListener("click", (e) => {
      if (e.target === CAP.canvas) return;
      if (!CAP.ok) capIssue();
    });
  }
    $("btn-go").addEventListener("click", async () => {
    const username = $("username").value.trim();
    const password = $("password").value;
    if (!username) { msg("先填用户名", "err"); return; }
    if (!password) { msg("先填密码", "err"); return; }
    // 管理员账号走白名单：不用拖滑块，服务端也认这个名字
    const adminName = isAdminName(username);
    if (!adminName && !CAP.ok) {
      msg("先把下面的滑块拖到最右边完成验证", "err");
      try { CAP.canvas.focus(); } catch (e) { /* ignore */ }
      return;
    }
    const path = mode === "login" ? "/api/account/login" : "/api/account/register";
    const body = { username, password };
    if (!adminName) body.captcha_token = CAP.token;
    const btn = $("btn-go");
    btn.disabled = true;
    try {
      const data = await api(path, body);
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
      if (!adminName) {
        if (e.status === 403 && e.data && e.data.need_captcha) capReset("这次验证用掉了，重新拖一次滑块");
        else capReset("密码不对可以重填，但要把滑块重新拖一次");
      }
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

  // 填了管理员名字就收起滑块（白名单），换回普通账号再放出来
  $("username").addEventListener("input", () => {
    const field = $("cap-field");
    if (field) field.style.display = isAdminName($("username").value) ? "none" : "";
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

  /* 没登录时把顶栏导航收掉，只留左上角标志：新人进不来别的页 */
  function setGuest(on) {
    document.body.classList.toggle("mc-guest", !!on);
  }

  function render(user) {
    setGuest(false);      // 登录着：导航放出来（加号流程也算登录着）
    if (adding) return;   // 正在「登录其他账号」，别把表单顶回账号卡
    closeDelBox();        // 换人/重新登录后，注销框别留着
    $("card-login").style.display = "none";
    $("card-user").style.display = "";
    const cancelAdd = $("btn-cancel-add");
    if (cancelAdd) cancelAdd.style.display = "none";
    $("who-name").textContent = user.name || "—";
    $("avatar").textContent = (user.name || "M").trim().slice(0, 1);
    $("status").textContent = user.name || "已登录";
    $("who-sub").textContent = (user.admin ? "管理员" : "普通账号") +
      (user.unlocked && !user.admin ? " · 已用兑换码解锁主题" : "");
    const badge = $("who-badge");
    if (badge) {
      badge.style.display = user.admin ? "" : "none";
      badge.textContent = "管理员 · 隐藏主题";
    }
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
