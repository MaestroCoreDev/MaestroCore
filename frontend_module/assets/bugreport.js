/* ==========================================================================
   Bug 反馈：悬浮按钮 + 液态玻璃弹窗 + 管理员列表
   设计原则（这份文件的存在理由）：
   1. 完全独立，不依赖 app.js / MC 内部的任何函数，任何一页加载失败也不会连累主流程；
   2. 只用新增的 .bug-* 类，不碰既有 DOM 结构和样式，删掉两个文件即回到原样；
   3. 所有写操作都先过前端校验，服务端再校验一遍（数量和类型），前端只负责体验；
   4. 局部双击 html（file://，window.MC_PREVIEW）时直接不挂载——没有服务，按钮也没用。
   ========================================================================== */
(function () {
  "use strict";

  if (window.MC_PREVIEW) return;          // 离线预览模式不挂载
  if (window.__MC_BUG_LOADED) return;     // 防重复注入
  window.__MC_BUG_LOADED = true;

  var TYPES = [
    ["ui", "UI 显示问题"],
    ["ocr", "识别准确率"],
    ["crash", "功能报错"],
    ["perf", "性能卡顿"],
    ["other", "其他"]
  ];
  var TITLE_MAX = 50;
  var CONTENT_MAX = 500;
  var CONTACT_MAX = 120;

  var BUG_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="7.5" y="8" width="9" height="11" rx="4.5"/>' +
    '<path d="M9.6 8.2a2.4 2.4 0 0 1 4.8 0"/>' +
    '<path d="M4.6 11.2h2.9M16.5 11.2h2.9M4.6 16.6h2.9M16.5 16.6h2.9"/>' +
    '<path d="M7.7 6.6 5.9 5.1M16.3 6.6l1.8-1.5"/></svg>';

  var esc = function (s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };

  /* ------------------------------------------------------------------ 弹窗 */
  var fab = document.createElement("button");
  fab.type = "button";
  fab.className = "bug-fab";
  fab.title = "反馈一个 Bug";
  fab.setAttribute("aria-label", "反馈一个 Bug");
  fab.innerHTML = BUG_SVG;

  var mask = document.createElement("div");
  mask.className = "bug-mask";
  mask.id = "bug-mask";
  mask.hidden = true;
  mask.innerHTML = [
    '<div class="bug-card" role="dialog" aria-modal="true" aria-labelledby="bug-title">',
    '  <div class="bug-head">',
    '    <h2 id="bug-title">反馈一个 Bug</h2>',
    '    <p class="bug-sub">会直接进我的待办列表</p>',
    '    <button class="bug-x" type="button" aria-label="关闭">✕</button>',
    '  </div>',
    '  <div class="bug-body">',
    '    <div class="bug-field">',
    '      <div class="bug-label"><b>反馈类型</b><span class="bug-req">*</span></div>',
    '      <div class="bug-types" id="bug-types"></div>',
    '    </div>',
    '    <div class="bug-field">',
    '      <div class="bug-label"><b>标题</b><span class="bug-req">*</span>',
    '        <span class="bug-count" id="bug-title-count">0/' + TITLE_MAX + '</span></div>',
    '      <input class="bug-in" id="bug-title-in" type="text" maxlength="' + TITLE_MAX + '"',
    '             placeholder="一句话说清问题，比如：历史页删除按钮点不动" autocomplete="off">',
    '    </div>',
    '    <div class="bug-field">',
    '      <div class="bug-label"><b>详细内容</b><span class="bug-req">*</span>',
    '        <span class="bug-count" id="bug-content-count">0/' + CONTENT_MAX + '</span></div>',
    '      <textarea class="bug-ta" id="bug-content-in" maxlength="' + CONTENT_MAX + '"',
    '                placeholder="在哪一页、点了什么、出现了什么、你期望是什么。能复现的步骤最有价值。"></textarea>',
    '    </div>',
    '    <div class="bug-field">',
    '      <div class="bug-label"><b>联系方式</b><span>选填</span>',
    '        <span class="bug-count" id="bug-contact-count">0/' + CONTACT_MAX + '</span></div>',
    '      <input class="bug-in" id="bug-contact-in" type="text" maxlength="' + CONTACT_MAX + '"',
    '             placeholder="微信号 / 邮箱 / 爱发电昵称，修好后好发你兑换码" autocomplete="off">',
    '      <p class="bug-tip">同一个 IP 10 分钟只能提交一条，想连发两条请先把问题写全。</p>',
    '    </div>',
    '    <p class="bug-msg" id="bug-msg" role="status" aria-live="polite"></p>',
    '  </div>',
    '  <div class="bug-foot">',
    '    <span class="bug-note">不收集其他信息，只记这条反馈本身。</span>',
    '    <button class="bug-submit" id="bug-submit" type="button">提交反馈</button>',
    '  </div>',
    '  <div class="bug-done">',
    '    <div class="bug-ok">',
    '      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"',
    '           stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">',
    '        <path d="M4.5 12.5l4.6 4.6L19.5 7"/></svg>',
    '    </div>',
    '    <h3>收到啦，谢谢</h3>',
    '    <p id="bug-done-text">我会按类型整理，修好之后如果留了联系方式会告诉你。</p>',
    '    <button type="button" class="bug-done-close">关掉</button>',
    '  </div>',
    '</div>'
  ].join("");

  var card, typeBox, titleIn, contentIn, contactIn, msg, submitBtn, doneText;
  var detailMask = null;                  // 管理员看全文用的弹窗（跟反馈弹窗同一套玻璃皮肤）
  var currentType = "";
  var submitting = false;
  var lastFocus = null;
  var prevBodyOverflow = "";

  function build() {
    document.body.appendChild(fab);
    document.body.appendChild(mask);
    card = mask.querySelector(".bug-card");
    typeBox = mask.querySelector("#bug-types");
    titleIn = mask.querySelector("#bug-title-in");
    contentIn = mask.querySelector("#bug-content-in");
    contactIn = mask.querySelector("#bug-contact-in");
    msg = mask.querySelector("#bug-msg");
    submitBtn = mask.querySelector("#bug-submit");
    doneText = mask.querySelector("#bug-done-text");

    typeBox.innerHTML = TYPES.map(function (t) {
      return '<button class="bug-type" type="button" data-type="' + t[0] + '">' + esc(t[1]) + '</button>';
    }).join("");

    typeBox.addEventListener("click", function (e) {
      var b = e.target.closest(".bug-type");
      if (!b) return;
      var picked = b.getAttribute("data-type");
      // 再点一次同一个就取消：选错了不用刷新页面
      if (currentType === picked) {
        currentType = "";
        b.classList.remove("on");
        b.blur && b.blur();
        setMsg("");
        return;
      }
      currentType = picked;
      Array.prototype.forEach.call(typeBox.children, function (el) {
        el.classList.toggle("on", el === b);
      });
      setMsg("");
    });

    titleIn.addEventListener("input", function () { count(titleIn, "bug-title-count", TITLE_MAX); });
    contentIn.addEventListener("input", function () { count(contentIn, "bug-content-count", CONTENT_MAX); });
    contactIn.addEventListener("input", function () { count(contactIn, "bug-contact-count", CONTACT_MAX); });

    fab.addEventListener("click", open);
    mask.addEventListener("mousedown", function (e) { if (e.target === mask) close(); });
    mask.querySelector(".bug-x").addEventListener("click", close);
    mask.querySelector(".bug-done-close").addEventListener("click", close);
    submitBtn.addEventListener("click", submit);
    document.addEventListener("keydown", onKey);
    buildDetail();
  }

  /* ---------- 管理员“查看全文”弹窗 ---------- */
  function buildDetail() {
    detailMask = document.createElement("div");
    detailMask.className = "bug-mask";
    detailMask.id = "bug-detail";
    detailMask.hidden = true;
    detailMask.innerHTML =
      '<div class="bug-card bug-view" role="dialog" aria-modal="true" aria-labelledby="bug-view-title">' +
      '  <div class="bug-head">' +
      '    <h2 id="bug-view-title">反馈详情</h2>' +
      '    <span class="bug-sub" id="bug-view-meta"></span>' +
      '    <button class="bug-x" type="button" aria-label="关闭">✕</button>' +
      '  </div>' +
      '  <div class="bug-view-body">' +
      '    <div class="bug-view-title" id="bug-view-head"></div>' +
      '    <div class="bug-view-text" id="bug-view-text"></div>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(detailMask);
    detailMask.addEventListener("mousedown", function (e) { if (e.target === detailMask) closeDetail(); });
    detailMask.querySelector(".bug-x").addEventListener("click", closeDetail);
  }

  function openDetail(item) {
    if (!detailMask || !item) return;
    detailMask.querySelector("#bug-view-meta").textContent =
      (item.type_label || item.type || "") + " · " + (item.created || "") +
      " · " + (item.status || "未处理");
    detailMask.querySelector("#bug-view-head").textContent = item.title || "（没写标题）";
    detailMask.querySelector("#bug-view-text").textContent = item.content || "";
    detailMask.hidden = false;
    void detailMask.offsetWidth;          // 先算一次布局，过渡才会真的跑起来
    detailMask.classList.add("on");
  }

  function closeDetail() {
    if (!detailMask || detailMask.hidden) return;
    detailMask.classList.remove("on");
    setTimeout(function () { if (detailMask) detailMask.hidden = true; }, 220);
  }

  function count(input, id, max) {
    var el = document.getElementById(id);
    if (!el) return;
    var n = input.value.length;
    el.textContent = n + "/" + max;
    el.classList.toggle("over", n > max);
    input.classList.remove("err");
  }

  function setMsg(text, bad) {
    if (!msg) return;
    msg.textContent = text || "";
    msg.classList.toggle("bad", !!bad);
  }

  function resetToForm() {
    card.classList.remove("done");
    submitBtn.classList.remove("loading");
    submitBtn.disabled = false;
    submitBtn.textContent = "提交反馈";
    submitting = false;
  }

  function open() {
    if (!fab || mask.hidden === false) return;
    lastFocus = document.activeElement;
    prevBodyOverflow = document.body.style.overflow;
    resetToForm();
    mask.hidden = false;
    document.body.style.overflow = "hidden";
    void mask.offsetWidth;                // 强制算一次布局，过渡才不会被浏览器吞掉
    mask.classList.add("on");
    // 触屏设备不自动聚焦，免得一开弹窗就顶起键盘把内容遮住
    if (!window.matchMedia || !window.matchMedia("(hover: none)").matches) {
      setTimeout(function () {
        try { titleIn.focus({ preventScroll: true }); } catch (_) { try { titleIn.focus(); } catch (e) {} }
      }, 60);
    }
  }

  function close() {
    if (mask.hidden) return;
    mask.classList.remove("on");
    document.body.style.overflow = prevBodyOverflow || "";
    setTimeout(function () {
      mask.hidden = true;
      resetToForm();
      if (lastFocus && lastFocus.focus) { try { lastFocus.focus({ preventScroll: true }); } catch (_) {} }
    }, 220);
  }

  function onKey(e) {
    if (mask.hidden) return;
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (e.key !== "Tab") return;
    // 简单的焦点圈：在弹窗内的可聚焦元素之间循环，别让 Tab 跑到背后的页面
    var list = card.querySelectorAll('button:not([disabled]), input, textarea, [tabindex]:not([tabindex="-1"])');
    var vis = [];
    Array.prototype.forEach.call(list, function (el) {
      if (el.offsetParent !== null) vis.push(el);
    });
    if (!vis.length) return;
    var first = vis[0], last = vis[vis.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  function validate() {
    var title = titleIn.value.replace(/\s+/g, " ").trim();
    var content = contentIn.value.trim();
    if (!currentType) { setMsg("先选一个反馈类型", true); return false; }
    if (!title) { setMsg("标题不能为空", true); titleIn.classList.add("err"); titleIn.focus(); return false; }
    if (title.length > TITLE_MAX) { setMsg("标题最多 " + TITLE_MAX + " 个字", true); return false; }
    if (!content) { setMsg("详细内容不能为空", true); contentIn.classList.add("err"); contentIn.focus(); return false; }
    if (content.length > CONTENT_MAX) { setMsg("详细内容最多 " + CONTENT_MAX + " 个字", true); return false; }
    if (contactIn.value.trim().length > CONTACT_MAX) { setMsg("联系方式太长了", true); return false; }
    return true;
  }

  function submit() {
    if (submitting) return;                 // 第一道防抖：连点直接忽略
    if (!validate()) return;

    submitting = true;
    submitBtn.disabled = true;
    submitBtn.classList.add("loading");
    submitBtn.textContent = "提交中…";
    setMsg("");

    var payload = {
      type: currentType,
      title: titleIn.value.replace(/\s+/g, " ").trim(),
      content: contentIn.value.trim(),
      contact: contactIn.value.trim()
    };

    fetch("/api/report_bug", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      credentials: "same-origin"
    }).then(function (resp) {
      return resp.json().catch(function () { return {}; }).then(function (data) {
        return { status: resp.status, data: data || {} };
      });
    }).then(function (r) {
      if (r.data && r.data.ok) {
        card.classList.add("done");
        submitBtn.classList.remove("loading");
        submitBtn.textContent = "提交反馈";
        submitting = false;
        // 成功了就把表单清空，下次打开是一条新的
        titleIn.value = "";
        contentIn.value = "";
        contactIn.value = "";
        currentType = "";
        Array.prototype.forEach.call(typeBox.children, function (el) { el.classList.remove("on"); });
        count(titleIn, "bug-title-count", TITLE_MAX);
        count(contentIn, "bug-content-count", CONTENT_MAX);
        count(contactIn, "bug-contact-count", CONTACT_MAX);
        if (doneText && r.data.id) {
          doneText.textContent = "编号 " + r.data.id + " 已经记下。修好之后如果留了联系方式会告诉你。";
        }
        return;
      }
      var m = (r.data && r.data.msg) || ("提交失败（" + r.status + "）");
      if (r.status === 429 && r.data && r.data.wait) {
        m = "提交太频繁了，同一个 IP 10 分钟只能提一条。";
      }
      setMsg(m, true);
      fail();
    }).catch(function () {
      setMsg("网络没通，等一下再试。内容还在，不用重填。", true);
      fail();
    });
  }

  function fail() {
    submitting = false;
    submitBtn.disabled = false;
    submitBtn.classList.remove("loading");
    submitBtn.textContent = "提交反馈";
  }

  /* ------------------------------------------------- 管理员：设置页反馈列表 */
  function mountAdminPanel() {
    var cardEl = document.getElementById("bug-card");
    if (!cardEl) return;
    var host = document.getElementById("bug-table");
    var countEl = document.getElementById("bug-count");
    if (!host) return;

    var items = [];

    function render() {
      if (!items.length) {
        host.innerHTML = '<p class="bug-empty">还没有人反馈过，说明你的站挺稳。</p>';
        if (countEl) countEl.textContent = "0 条";
        return;
      }
      var todo = items.filter(function (b) { return b.status !== "已修复"; }).length;
      if (countEl) countEl.textContent = "共 " + items.length + " 条 · 未处理 " + todo;
      host.innerHTML = '<div class="bug-table-wrap"><table class="bug-table"><thead><tr>' +
        '<th>时间</th><th>类型</th><th>标题与内容</th><th>联系方式</th><th>提交人</th><th>状态</th><th>操作</th>' +
        '</tr></thead><tbody>' +
        items.map(function (b) {
          var fixed = b.status === "已修复";
          var body = String(b.content || "");
          var longText = body.length > 36 || body.indexOf("\n") >= 0;
          return '<tr data-id="' + esc(b.id) + '">' +
            '<td class="bug-t-nowrap" data-l="时间">' + esc(b.created || "") + '</td>' +
            '<td class="bug-t-nowrap" data-l="类型"><span class="bug-tag">' + esc(b.type_label || b.type || "") + '</span></td>' +
            '<td class="bug-t-main' + (longText ? " is-long" : "") + '" data-l="内容">' +
            '<div class="bug-t-title">' + esc(b.title || "") + '</div>' +
            '<div class="bug-t-body">' + esc(body) + '</div>' +
            (longText ? '<span class="bug-t-more">点开看全文</span>' : '') +
            '</td>' +
            '<td data-l="联系方式">' + (b.contact ? esc(b.contact) : '<span style="color:var(--mc-text-muted)">—</span>') + '</td>' +
            '<td class="bug-t-nowrap" data-l="提交人">' + esc(b.username || "未登录") + '</td>' +
            '<td class="bug-t-nowrap" data-l="状态"><span class="bug-tag ' + (fixed ? "fixed" : "todo") + '">' +
            esc(b.status || "未处理") + '</span></td>' +
            '<td class="bug-t-nowrap bug-t-op">' +
            '<button class="bug-fix-btn" type="button" data-id="' + esc(b.id) + '" ' +
            'data-next="' + (fixed ? "未处理" : "已修复") + '">' + (fixed ? "撤销" : "标记已修复") + '</button>' +
            '<button class="bug-del-btn" type="button" data-id="' + esc(b.id) + '">删除</button>' +
            '</td>' +
            '</tr>';
        }).join("") +
        '</tbody></table></div>';
    }

    host.addEventListener("click", function (e) {
      // 长正文：点这一格弹一个“详情”窗，把标题和全文都列出来
      var cell = e.target.closest(".bug-t-main");
      if (cell) {
        var rowId = cell.parentNode.getAttribute("data-id");
        var hit = null;
        items.forEach(function (b) { if (String(b.id) === rowId) hit = b; });
        if (hit && cell.classList.contains("is-long")) openDetail(hit);
        return;
      }

      var del = e.target.closest(".bug-del-btn");
      if (del) {
        var delId = del.getAttribute("data-id");
        // 不用系统 confirm：手机浏览器/内置浏览器经常把弹窗吞掉，点了等于没反应。
        // 改成按钮自己二次确认：第一次变“再点一次删除”，3 秒内再点才真删。
        if (del.getAttribute("data-armed") !== "1") {
          del.setAttribute("data-armed", "1");
          del.textContent = "再点一次删除";
          del.classList.add("armed");
          if (countEl) countEl.textContent = "再点一下刚变红的那个按钮，才会真删";
          clearTimeout(del._rearm);
          del._rearm = setTimeout(function () {
            if (!del.isConnected) return;
            del.removeAttribute("data-armed");
            del.textContent = "删除";
            del.classList.remove("armed");
          }, 6000);
          return;
        }
        del.disabled = true;
        fetch("/api/bug/delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: delId }),
          credentials: "same-origin"
        }).then(function (r) { return r.json(); }).then(function (d) {
          if (d && d.ok) {
            items = items.filter(function (b) { return b.id !== delId; });
            render();
          } else {
            // 服务端说这条已经没了：说明列表是旧的，直接把它从本地摘掉再刷一遍
            if (d && String(d.msg || "").indexOf("没有这条") >= 0) {
              items = items.filter(function (b) { return b.id !== delId; });
              render();
              if (countEl) countEl.textContent = "这条早就没了，列表已刷新";
              return;
            }
            del.disabled = false;
            del.removeAttribute("data-armed");
            del.textContent = "删除";
            del.classList.remove("armed");
            if (countEl) countEl.textContent = (d && d.msg) || "删不掉这条";
          }
        }).catch(function () {
          del.disabled = false;
          del.removeAttribute("data-armed");
          del.textContent = "删除";
          del.classList.remove("armed");
          if (countEl) countEl.textContent = "网络没通，再点一次";
        });
        return;
      }

      var btn = e.target.closest(".bug-fix-btn");
      if (!btn) return;
      var id = btn.getAttribute("data-id");
      var next = btn.getAttribute("data-next");
      btn.disabled = true;
      fetch("/api/bug/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: id, status: next }),
        credentials: "same-origin"
      }).then(function (r) { return r.json(); }).then(function (d) {
        if (d && d.ok) {
          items.forEach(function (b) { if (b.id === id) b.status = d.status; });
          render();
        } else {
          btn.disabled = false;
          if (countEl) countEl.textContent = (d && d.msg) || "改不动这条";
        }
      }).catch(function () {
        btn.disabled = false;
        if (countEl) countEl.textContent = "网络没通，再点一次";
      });
    });

    fetch("/api/bug/list", { credentials: "same-origin" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !d.ok) return;          // 403：不是管理员，卡片继续 hidden
        items = d.list || [];
        cardEl.hidden = false;
        render();
      })
      .catch(function () { /* 拉不到就当没有，绝不影响设置页其它功能 */ });
  }

  function init() {
    try {
      build();
    } catch (e) {
      return;                             // 挂载失败就彻底不动页面
    }
    try {
      mountAdminPanel();
    } catch (_) {}
    // 想直接甩一条“点这里反馈”的链接时，带 ?bug=1 打开就自动展开
    try {
      if (/(?:^|[?&])bug=1(?:&|$)/.test(location.search)) setTimeout(open, 260);
    } catch (_) {}
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  // 给别的脚本留一个入口（比如设置页想加个“反馈”按钮）
  window.MC_BUG = { open: open, close: close };
})();
