/* MaestroCore 登录守卫（全站共用）
 *
 * 作用只有两个：
 *   1) 没登录就别进站——直接跳账号页，登录完自动回到原来那页
 *   2) 登录着的话，右下角挂一个用户名小胶囊，点一下能去账号页（退出 / 看身份）
 *
 * 账号页自己不加这个脚本；离线预览（file://）也不拦，方便看样式。
 */
(function () {
  "use strict";

  if (window.MC_PREVIEW) return;                       // 离线预览：不拦、不挂角标
  if (location.protocol === "file:") return;           // 直接双击本地 html：也不拦
  var page = (document.body && document.body.dataset.page) || "";
  if (page === "account" || /account\.html$/i.test(location.pathname)) return;  // 账号页本身放行

  var NEXT_KEY = "mc.next";

  function read(k) {
    try { return localStorage.getItem(k) || ""; } catch (e) { return ""; }
  }
  function write(k, v) {
    try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch (e) { /* 隐私模式 */ }
  }

  function toLogin() {
    var next = (location.pathname.split("/").pop() || "index.html") + location.search;
    write(NEXT_KEY, next);
    location.replace("account.html");
  }

  /* ---------------- 右下角用户名胶囊 ---------------- */
  var chip = null;
  function showChip(name) {
    if (!document.body) return;
    if (!chip) {
      chip = document.createElement("a");
      chip.id = "mc-user-chip";
      chip.href = "account.html";
      chip.title = "点这里看账号 / 退出登录";
      chip.innerHTML = '<span class="mc-chip-dot"></span><span class="mc-chip-name"></span>';
      document.body.appendChild(chip);
    }
    var nameEl = chip.querySelector(".mc-chip-name");
    var text = name || "已登录";
    if (nameEl.textContent !== text) nameEl.textContent = text;
  }

  function clearChip() {
    if (chip && chip.parentNode) chip.parentNode.removeChild(chip);
    chip = null;
  }

  /* ---------------- 入口 ---------------- */
  var token = read("mc.auth");

  if (!token) { toLogin(); return; }          // 没登录：立刻跳账号页

  showChip(read("mc.name"));                  // 有登录：先把角标挂上，别等接口

  /* 向服务器确认这个 token 还有效（重启、换库、被清掉都会失效） */
  fetch("/api/account/me", { headers: { "X-MC-Auth": token } })
    .then(function (r) { return r.ok ? r.json() : {}; })
    .then(function (d) {
      if (!d || !d.logged_in) {
        write("mc.auth", "");
        write("mc.name", "");
        clearChip();
        toLogin();
        return;
      }
      write("mc.name", d.name || "");
      showChip(d.name);
    })
    .catch(function () {
      /* 服务器一时连不上（比如服务还没起）：不踢人，角标先留着 */
    });
})();
