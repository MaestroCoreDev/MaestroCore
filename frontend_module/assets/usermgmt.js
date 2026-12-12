/* 管理员「用户管理」面板：设置页专用
   - 只有管理员登录时，设置页才会出现 #user-card
   - 点开是液态玻璃弹窗，读 /api/admin/users
   - 封禁走 /api/admin/user/ban，二次确认
   - 查看某人历史走 /api/admin/user/history（看一眼，不会动他的数据） */
(function () {
  "use strict";

  var API_LIST = "/api/admin/users";
  var API_BAN = "/api/admin/user/ban";
  var API_HIST = "/api/admin/user/history";
  var API_LOGIN_AS = "/api/admin/user/login";

  var users = [];
  var inited = false;
  var mask, card, bodyEl, subEl, searchEl, countEl, entryCard, entryBtn;
  var lastFocus = null;
  var viewMode = "list";          // list | history
  var currentUser = null;
  var liveTimer = null;           // 面板开着时定时刷新“在不在线”
  var closeTimer = null;          // 关闭动画的收尾定时器

  var PAGE_NAME = {
    index: "识别页",
    history: "历史页",
    metronome: "节拍器",
    record: "单条记录页",
    settings: "设置页",
    account: "账号页",
    admin: "用户管理"
  };

  function agoText(sec) {
    var s = Number(sec) || 0;
    if (s < 15) return "刚刚还在";
    if (s < 60) return s + " 秒前";
    if (s < 3600) return Math.round(s / 60) + " 分钟前";
    if (s < 86400) return Math.round(s / 3600) + " 小时前";
    return Math.round(s / 86400) + " 天前";
  }

  /* 在线状态：绿色圆点在 = 在线（150 秒内有心跳） */
  function liveOf(u) {
    var live = u.live || {};
    if (live.online) {
      var doing = live.activity ||
        (live.page && PAGE_NAME[live.page]) ||
        "在站内";
      return { cls: "online", text: "在线 · " + doing };
    }
    if (live.ago != null) return { cls: "off", text: "离线 · " + agoText(live.ago) };
    return { cls: "off", text: "没见过他上线" };
  }

  function el(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function authHeaders() {
    var h = { "Content-Type": "application/json" };
    try {
      var tok = localStorage.getItem("mc.auth");
      if (tok) h["X-MC-Auth"] = tok;   // 和全站一样：cookie 丢了也认得出人
    } catch (e) { /* ignore */ }
    return h;
  }

  function post(path, body) {
    return fetch(path, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(body || {}),
      credentials: "same-origin"
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        return { status: r.status, data: d || {} };
      });
    });
  }

  function get(path) {
    return fetch(path, { headers: authHeaders(), credentials: "same-origin" }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        return { status: r.status, data: d || {} };
      });
    });
  }

  /* ------------------------------------------------ 建 DOM */
  function build() {
    entryCard = el("user-card");
    entryBtn = el("user-open");
    if (!entryCard) return;

    mask = document.createElement("div");
    mask.className = "um-mask";
    mask.hidden = true;
    mask.innerHTML =
      '<div class="um-card" role="dialog" aria-modal="true" aria-label="用户管理">' +
        '<div class="um-head">' +
          '<h3>用户管理</h3>' +
          '<span class="um-sub" id="um-sub"></span>' +
          '<button class="um-x" type="button" aria-label="关闭">' +
            '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">' +
              '<path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" fill="none" ' +
              'stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' +
            '</svg></button>' +
        '</div>' +
        '<div class="um-tools"><input class="um-search" id="um-search" type="text" ' +
          'placeholder="搜用户名…" autocomplete="off"></div>' +
        '<div class="um-body" id="um-body"></div>' +
      '</div>';
    document.body.appendChild(mask);

    card = mask.querySelector(".um-card");
    bodyEl = mask.querySelector("#um-body");
    subEl = mask.querySelector("#um-sub");
    searchEl = mask.querySelector("#um-search");

    mask.querySelector(".um-x").addEventListener("click", close);
    mask.addEventListener("click", function (e) {
      if (e.target === mask) close();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && mask.classList.contains("on")) close();
    });
    searchEl.addEventListener("input", render);

    bodyEl.addEventListener("click", onBodyClick);

    if (entryBtn) entryBtn.addEventListener("click", open);
    inited = true;
  }

  /* ------------------------------------------------ 打开 / 关闭 */
  function open() {
    if (!inited) build();
    lastFocus = document.activeElement;
    clearTimeout(closeTimer);           // 刚关又开：别让上一次的“隐藏”把这次的弹窗灭掉
    load();
    mask.hidden = false;
    void mask.offsetWidth;              // 强制 reflow，动画才跑得起来
    mask.classList.add("on");
    setTimeout(function () { try { searchEl.focus(); } catch (e) {} }, 80);
    // 面板开着的时候每 8 秒刷一次在线状态：谁进来了、谁走了、在哪个页面
    clearInterval(liveTimer);
    liveTimer = setInterval(refreshLive, 8000);
  }

  /* 只刷“在不在线”，不整块重画：
     整块重画会把滚动条弹回顶部、把已经点过一次的“再点一次封禁”清掉，
     面板挂着的时候每 8 秒来一次，用起来就像列表自己在乱跳。 */
  function refreshLive() {
    if (mask.hidden || viewMode !== "list") return;
    get(API_LIST).then(function (r) {
      if (!r.data || !r.data.ok) return;
      // 和首次加载同一条规矩：管理员自己那行不列出来
      var fresh = (r.data.users || []).filter(function (u) { return !u.admin; });
      var sigOld = users.map(function (u) { return u.id + (u.banned ? "1" : "0"); }).join(",");
      var sigNew = fresh.map(function (u) { return u.id + (u.banned ? "1" : "0"); }).join(",");
      users = fresh;
      if (sigOld !== sigNew) { render(); return; }   // 人数/封禁状态变了才重画
      users.forEach(updateLiveRow);
      subEl.textContent = "共 " + users.length + " 个账号";
    }).catch(function () {});
  }

  function updateLiveRow(u) {
    var row = bodyEl.querySelector('.um-row[data-id="' + (window.CSS && CSS.escape ? CSS.escape(u.id) : u.id) + '"]');
    if (!row) return;
    var live = liveOf(u);
    var box = row.querySelector(".um-live");
    var dot = row.querySelector(".um-dot");
    if (box) { box.textContent = live.text; box.className = "um-live " + live.cls; }
    if (dot) { dot.className = "um-dot " + live.cls; dot.title = live.text; }
  }

  function close() {
    clearInterval(liveTimer);
    liveTimer = null;
    mask.classList.remove("on");
    clearTimeout(closeTimer);
    closeTimer = setTimeout(function () { mask.hidden = true; }, 220);
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch (e) {} }
  }

  /* ------------------------------------------------ 数据 */
  function load() {
    bodyEl.innerHTML = '<p class="um-empty">正在读账号列表…</p>';
    get(API_LIST).then(function (r) {
      if (r.status === 403) {
        bodyEl.innerHTML = '<p class="um-empty">只有管理员能看这个列表。</p>';
        return;
      }
      if (!r.data || !r.data.ok) {
        bodyEl.innerHTML = '<p class="um-empty">读不到账号列表：' +
          esc((r.data && r.data.msg) || ("接口 " + r.status)) + '</p>';
        return;
      }
      users = (r.data.users || []).filter(function (u) { return !u.admin; });
      viewMode = "list";
      currentUser = null;
      subEl.textContent = "共 " + users.length + " 个账号";
      render();
    }).catch(function () {
      bodyEl.innerHTML = '<p class="um-empty">网络没通，没读到账号列表。</p>';
    });
  }

  function render() {
    if (viewMode === "history") return renderHistory();

    var q = (searchEl.value || "").trim().toLowerCase();
    var list = users.filter(function (u) {
      return !q || String(u.name || "").toLowerCase().indexOf(q) >= 0;
    });

    if (!users.length) {
      bodyEl.innerHTML = '<p class="um-empty">除了你自己，还没有别的账号注册过。</p>';
      return;
    }
    if (!list.length) {
      bodyEl.innerHTML = '<p class="um-empty">没有匹配“' + esc(q) + '”的账号。</p>';
      return;
    }

    bodyEl.innerHTML = list.map(function (u) {
      var initial = String(u.name || "?").slice(0, 1).toUpperCase();
      var banned = !!u.banned;
      var live = liveOf(u);
      var tags =
        '<span class="um-dot ' + live.cls + '" title="' + esc(live.text) + '"></span>' +
        (u.admin ? '<span class="um-tag admin">管理员</span>' : "") +
        (banned ? '<span class="um-tag banned">已封禁</span>'
                : '<span class="um-tag ok">正常</span>');
      // 管理员自己那行不给封禁按钮，界面上也别让人误点
      var banBtn = u.admin
        ? '<button class="um-btn" type="button" disabled title="管理员账号不能封禁">不可封禁</button>'
        : (banned
            ? '<button class="um-btn ok" type="button" data-act="unban" data-id="' + esc(u.id) + '">解封</button>'
            : '<button class="um-btn danger" type="button" data-act="ban" data-id="' + esc(u.id) + '">封禁</button>');
      // 一键进他的账户：封禁中的账号不给进，避免一边封一边放
      var enterBtn = (banned && !u.admin)
        ? '<button class="um-btn" type="button" disabled title="账号已封禁">已封禁</button>'
        : '<button class="um-btn enter" type="button" data-act="enter" data-id="' + esc(u.id) +
          '" data-name="' + esc(u.name || "") + '">进入</button>';
      return '<div class="um-row' + (banned ? " banned" : "") + '" data-id="' + esc(u.id) + '">' +
        '<div class="um-avatar">' + esc(initial) + '</div>' +
        '<div class="um-info">' +
          '<div class="um-name">' + esc(u.name || "未命名") + tags + '</div>' +
          '<div class="um-meta">注册 ' + esc(u.created || "—") +
            ' · 最后登录 ' + esc(u.last_login || "从未登录") + '</div>' +
          '<div class="um-live ' + live.cls + '">' + esc(live.text) + '</div>' +
        '</div>' +
        '<div class="um-acts">' +
          '<button class="um-btn" type="button" data-act="view" data-id="' + esc(u.id) + '">查看</button>' +
          enterBtn +
          banBtn +
        '</div>' +
      '</div>';
    }).join("") +
    '<p class="um-note">点“进入”会直接用他的身份打开站内页面（顶部会出现返回条），同时给他留一句“管理员来巡查了”；' +
    '他这会儿开着页面，二十秒内就会看到提示。封禁后该账号所有接口都会返回 403，历史记录不会被删。</p>';
  }

  function renderHistory() {
    var u = currentUser || {};
    var list = u._history || [];
    var head =
      '<div class="um-view-head">' +
        '<button class="um-back" type="button" data-act="back">' +
          '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">' +
            '<path d="M10 3.4L5.6 8l4.4 4.6" fill="none" stroke="currentColor" ' +
            'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>' +
          '</svg><span>返回列表</span></button>' +
        '<strong>' + esc(u.name || "") + '</strong>' +
        '<span class="um-sub">' + list.length + ' 条记录</span>' +
      '</div>';
    if (!list.length) {
      bodyEl.innerHTML = head + '<p class="um-empty">这个账号还没有历史记录。</p>';
      return;
    }
    bodyEl.innerHTML = head + list.map(function (r) {
      return '<div class="um-hist">' +
        '<div class="t">' + esc(r.title || ("第 " + (r.index || "?") + " 条")) + '</div>' +
        '<div class="m">编号 ' + esc(r.index || "—") +
          (r.created ? " · " + esc(r.created) : "") +
          (r.instrument ? " · " + esc(r.instrument) : "") + '</div>' +
      '</div>';
    }).join("");
  }

  /* ------------------------------------------------ 点击 */
  function onBodyClick(e) {
    var btn = e.target.closest("[data-act]");
    if (!btn) return;
    var act = btn.getAttribute("data-act");
    var id = btn.getAttribute("data-id");

    if (act === "back") {
      viewMode = "list";
      currentUser = null;
      subEl.textContent = "共 " + users.length + " 个账号";
      render();
      return;
    }
    if (act === "view") { viewUser(id); return; }
    if (act === "enter") { askEnter(btn, id); return; }
    if (act === "ban" || act === "unban") { askBan(btn, id, act === "ban"); return; }
  }

  /* 一键进他的账户：同样的“再点一次”手感，防止手滑就切了身份 */
  function askEnter(btn, id) {
    if (btn.getAttribute("data-armed") === "1") {
      btn.disabled = true;
      btn.textContent = "进入中…";
      post(API_LOGIN_AS, { id: id }).then(function (r) {
        if (!r.data || !r.data.ok) {
          btn.disabled = false;
          btn.removeAttribute("data-armed");
          btn.textContent = "进入";
          btn.classList.remove("confirm");
          subEl.textContent = (r.data && r.data.msg) || "进不去，再试一次";
          return;
        }
        // 记下管理员自己的令牌，方便随时退回来
        try {
          localStorage.setItem("mc.adminBackup", JSON.stringify({
            token: localStorage.getItem("mc.auth") || "",
            name: localStorage.getItem("mc.name") || "管理员",
            as: r.data.name || "",       // 记住我“进了谁”，用来自查这条提示还该不该挂
            at: Date.now()
          }));
          localStorage.setItem("mc.auth", r.data.token);
          localStorage.setItem("mc.name", r.data.name || "");
          localStorage.setItem("mc.theme", r.data.theme || "默认");
        } catch (e) { /* 隐私模式存不了，那就只能刷新回来 */ }
        subEl.textContent = "已进入 " + (r.data.name || "") + " 的账户";
        location.href = "index.html";
      }).catch(function () {
        btn.disabled = false;
        btn.removeAttribute("data-armed");
        btn.textContent = "进入";
        btn.classList.remove("confirm");
        subEl.textContent = "网络没通，没进去";
      });
      return;
    }
    btn.setAttribute("data-armed", "1");
    btn.classList.add("confirm");
    btn.textContent = "再点一次进入";
    clearTimeout(btn._rearm);
    btn._rearm = setTimeout(function () {
      if (!btn.isConnected) return;
      btn.removeAttribute("data-armed");
      btn.classList.remove("confirm");
      btn.textContent = "进入";
    }, 6000);
  }

  function viewUser(id) {
    var u = users.filter(function (x) { return x.id === id; })[0];
    if (!u) return;
    viewMode = "history";
    currentUser = u;
    subEl.textContent = "正在读 " + (u.name || "") + " 的历史…";
    bodyEl.innerHTML = '<p class="um-empty">正在读历史记录…</p>';
    get(API_HIST + "?id=" + encodeURIComponent(id)).then(function (r) {
      if (!r.data || !r.data.ok) {
        bodyEl.innerHTML = '<p class="um-empty">读不到：' +
          esc((r.data && r.data.msg) || ("接口 " + r.status)) + '</p>';
        return;
      }
      u._history = r.data.list || [];
      subEl.textContent = (u.name || "") + " 的历史";
      renderHistory();
    }).catch(function () {
      bodyEl.innerHTML = '<p class="um-empty">网络没通，没读到历史。</p>';
    });
  }

  /* 二次确认：按钮自己变红，6 秒内再点才真做（和反馈删除同一套手感） */
  function askBan(btn, id, banned) {
    if (btn.getAttribute("data-armed") === "1") {
      btn.disabled = true;
      post(API_BAN, { id: id, banned: banned }).then(function (r) {
        if (r.data && r.data.ok) {
          users.forEach(function (u) { if (u.id === id) u.banned = !!r.data.banned; });
          render();
          subEl.textContent = (banned ? "已封禁 " : "已解封 ") + (r.data.name || "") + "（共 " + users.length + " 个账号）";
          return;
        }
        btn.disabled = false;
        btn.removeAttribute("data-armed");
        btn.textContent = banned ? "封禁" : "解封";
        btn.classList.remove("confirm");
        subEl.textContent = (r.data && r.data.msg) || "操作失败";
      }).catch(function () {
        btn.disabled = false;
        btn.removeAttribute("data-armed");
        btn.textContent = banned ? "封禁" : "解封";
        btn.classList.remove("confirm");
        subEl.textContent = "网络没通，再试一次";
      });
      return;
    }
    btn.setAttribute("data-armed", "1");
    btn.classList.add("confirm");
    btn.textContent = banned ? "再点一次封禁" : "再点一次解封";
    clearTimeout(btn._rearm);
    btn._rearm = setTimeout(function () {
      if (!btn.isConnected) return;
      btn.removeAttribute("data-armed");
      btn.classList.remove("confirm");
      btn.textContent = banned ? "封禁" : "解封";
    }, 6000);
  }

  /* ------------------------------------------------ 入口：管理员才显示 */
  /* 以前不管谁进设置页，都先把整套弹窗 DOM 建出来挂着（几十个节点 + 一个遮罩），
     普通账号根本用不上。现在先问一句“我是不是管理员”，是才建。 */
  function start() {
    entryCard = el("user-card");
    if (!entryCard) return;
    get(API_LIST).then(function (r) {
      if (!(r.status === 200 && r.data && r.data.ok)) return;   // 403 = 不是管理员，什么都不做
      users = (r.data.users || []).filter(function (u) { return !u.admin; });
      var c = el("user-count");
      if (c) c.textContent = "共 " + users.length + " 个账号 · 只有管理员能看到";
      try { build(); } catch (e) { /* 建失败也别连累设置页 */ }
      entryCard.hidden = false;
    }).catch(function () { /* 拉不到就当没有，设置页其它功能照旧 */ });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
})();
