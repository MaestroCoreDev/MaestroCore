/* MaestroCore 巡查提示（全站共用）
 *
 * 管理员在设置页的用户管理面板里点“查看”某个人，服务器会给那个人留一句
 * “管理员来巡查了”。这边每 20 秒问一次，有就浮一条小条，7 秒自己收。
 * 不抢焦点、不挡操作，关掉就不会再弹（服务器那边取一次就清掉了）。
 */
(function () {
  "use strict";

  if (window.MC_PREVIEW) return;
  if (location.protocol === "file:") return;

  var token = "";
  try { token = localStorage.getItem("mc.auth") || ""; } catch (e) { /* 隐私模式 */ }
  if (!token) return;

  /* 管理员“一键进入某人账户”时，这条浏览器就是巡查的那一头：
     给自己弹“管理员来巡查了”纯属自问自答。直接不接管这条通道，
     消息留在服务器上，正好等他本人下次打开页面时看到。 */
  try {
    if (localStorage.getItem("mc.adminBackup")) return;
  } catch (e) { /* ignore */ }

  var EVERY = 20000;
  var box = null, hideTimer = null;

  function injectStyle() {
    if (document.getElementById("mc-notice-style")) return;
    var s = document.createElement("style");
    s.id = "mc-notice-style";
    s.textContent =
      "#mc-notice{position:fixed;left:50%;top:calc(16px + env(safe-area-inset-top,0px));" +
      "transform:translate(-50%,-12px);z-index:9999;display:flex;align-items:center;gap:10px;" +
      "max-width:min(86vw,420px);padding:11px 14px 11px 16px;border-radius:15px;" +
      "font-size:13px;line-height:1.45;letter-spacing:.01em;" +
      "background:color-mix(in srgb,var(--mc-surface,#fff) 90%,transparent);" +
      "color:var(--mc-text,#111);" +
      "border:1px solid color-mix(in srgb,var(--mc-accent,#4b6cf6) 38%,transparent);" +
      "box-shadow:0 14px 34px rgba(10,12,24,.18);" +
      "backdrop-filter:blur(16px) saturate(1.4);-webkit-backdrop-filter:blur(16px) saturate(1.4);" +
      "opacity:0;pointer-events:none;" +
      "transition:opacity .26s ease,transform .3s cubic-bezier(.2,.8,.3,1);}" +
      "#mc-notice.on{opacity:1;transform:translate(-50%,0);pointer-events:auto;}" +
      "#mc-notice .mc-n-dot{width:7px;height:7px;border-radius:50%;flex:none;" +
      "background:var(--mc-accent,#4b6cf6);" +
      "box-shadow:0 0 0 4px color-mix(in srgb,var(--mc-accent,#4b6cf6) 18%,transparent);}" +
      "#mc-notice .mc-n-txt{flex:1;min-width:0;}" +
      "#mc-notice .mc-n-x{flex:none;border:0;background:transparent;color:inherit;" +
      "opacity:.45;font-size:15px;line-height:1;padding:2px 3px;cursor:pointer;border-radius:6px;}" +
      "#mc-notice .mc-n-x:hover{opacity:.9;}" +
      "@media (max-width:768px){#mc-notice{top:auto;" +
      "bottom:calc(22px + env(safe-area-inset-bottom,0px));transform:translate(-50%,12px);}" +
      "#mc-notice.on{transform:translate(-50%,0);}}";
    document.head.appendChild(s);
  }

  function hide() {
    if (!box) return;
    box.classList.remove("on");
  }

  function show(text) {
    if (!document.body) return;
    injectStyle();
    if (!box) {
      box = document.createElement("div");
      box.id = "mc-notice";
      box.setAttribute("role", "status");
      box.innerHTML = '<i class="mc-n-dot"></i><span class="mc-n-txt"></span>' +
        '<button class="mc-n-x" type="button" aria-label="关掉">×</button>';
      box.querySelector(".mc-n-x").addEventListener("click", function (e) {
        e.stopPropagation();
        hide();
      });
      document.body.appendChild(box);
    }
    box.querySelector(".mc-n-txt").textContent = text;
    /* 下一帧再点亮，过渡才看得见（同一帧加类会直接跳到终值） */
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { box.classList.add("on"); });
    });
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hide, 7000);
  }

  function poll() {
    if (document.hidden) return;
    fetch("/api/account/notice", { headers: { "X-MC-Auth": token } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !d.ok) return;
        var n = d.notice;
        if (n && n.text) show(n.text);
      })
      .catch(function () { /* 掉线就别打扰了 */ });
  }

  setTimeout(poll, 2500);
  setInterval(poll, EVERY);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) poll();
  });
})();
