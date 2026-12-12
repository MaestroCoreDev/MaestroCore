/* ============================================================
   MaestroCore 前端配置层（必须最先加载）
   作用：让前端既能跟后端同源跑（本地 127.0.0.1:8765），
        也能拆开跑（前端放 GitHub Pages，后端走内网穿透）。
   改法：只改下面一行 MC_API_BASE。
        ""          → 同源，一切照旧（本地开发默认就是它）
        "https://xxx.natapp4.cc" → 所有 /api 请求发到穿透地址
   ============================================================ */
(function () {
  "use strict";

  var override = "";
  try { override = localStorage.getItem("mc.apiBase") || ""; } catch (e) { override = ""; }
  var BASE = (override || window.MC_API_BASE || "").replace(/\/+$/, "");
  window.MC = window.MC || {};
  window.MC.apiBase = BASE;

  /* 把 "/api/xxx" 拼成完整地址；已经是 http(s) 的原样返回 */
  window.MC.url = function (p) {
    if (!p) return p;
    if (p.charAt(0) !== "/") return p;
    return BASE + p;
  };

  if (!BASE) return;   // 同源部署：下面整段都不执行，零影响

  /* ---- 跨域模式：所有根路径请求改道 + 自动带登录令牌 ----
     项目后端本来就支持 X-MC-Auth 请求头鉴权，
     所以跨域时不需要依赖第三方 cookie（Safari/Firefox 会拦），
     登录态靠 localStorage 里的 mc.auth 走头部传。 */
  /* 主题色由后端 palette 生成，跨域时补一张远端 theme.css：
     本地那张（静态兜底）先加载，远端这张后到、如果连不上就自然沿用兜底色。 */
  try {
    var t = document.createElement("link");
    t.rel = "stylesheet";
    t.href = BASE + "/theme.css?t=" + Math.floor(Date.now() / 60000);
    document.head.appendChild(t);
  } catch (e) { /* 忽略 */ }

  var raw = window.fetch ? window.fetch.bind(window) : null;
  if (!raw) return;

  window.fetch = function (input, init) {
    try {
      if (typeof input === "string" && input.charAt(0) === "/") {
        input = BASE + input;
      }
      init = init || {};
      var headers = {};
      if (init.headers && typeof init.headers === "object" && !(init.headers instanceof window.Headers)) {
        for (var k in init.headers) {
          if (Object.prototype.hasOwnProperty.call(init.headers, k)) headers[k] = init.headers[k];
        }
      } else if (init.headers) {
        headers = init.headers;    // Headers 实例直接透传
      }
      var hasAuth = false;
      if (headers && typeof headers.forEach === "function") {
        headers.forEach(function (v, k) { if (String(k).toLowerCase() === "x-mc-auth") hasAuth = true; });
      } else {
        hasAuth = !!(headers && (headers["X-MC-Auth"] || headers["x-mc-auth"]));
      }
      if (!hasAuth) {
        var tok = "";
        try { tok = localStorage.getItem("mc.auth") || ""; } catch (e) { tok = ""; }
        if (tok) {
          if (headers && typeof headers.forEach === "function") headers.set("X-MC-Auth", tok);
          else headers["X-MC-Auth"] = tok;
        }
      }
      init.headers = headers;
      if (!init.credentials) init.credentials = "omit";   // 不依赖 cookie
    } catch (e) { /* 拼装失败就原样发出去 */ }
    return raw(input, init);
  };
})();
