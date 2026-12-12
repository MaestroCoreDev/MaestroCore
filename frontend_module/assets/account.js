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
  }

  document.querySelectorAll(".seg-tab").forEach((btn) => {
    btn.addEventListener("click", () => applyMode(btn.dataset.tab));
  });

  $("btn-go").addEventListener("click", async () => {
    const username = $("username").value.trim();
    const password = $("password").value;
    if (!username) { msg("先填用户名", "err"); return; }
    if (!password) { msg("先填密码", "err"); return; }
    const path = mode === "login" ? "/api/account/login" : "/api/account/register";
    try {
      const data = await api(path, { username, password });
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
    }
  });

  $("password").addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("btn-go").click();
  });

  // 用户名按回车直接跳到密码，不用再去点输入框（电脑上很顺手，手机上也不会弹错键盘）
  $("username").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); try { $("password").focus(); } catch (_) {} }
  });

  $("btn-add").addEventListener("click", () => {
    adding = true;
    $("card-user").style.display = "none";
    $("card-login").style.display = "";
    $("btn-cancel-add").style.display = "";
    applyMode("login");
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
