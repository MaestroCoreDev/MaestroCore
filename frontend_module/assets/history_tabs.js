/* 历史页的两个页签：识别历史 / 转换历史。
   只挂在 history.html，不动 app.js 那套识别历史的渲染和删除动画；
   转换历史里的每一份谱都能直接拿去再转（transpose.html?tid=…）。 */
(function () {
  "use strict";

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));

  const host = document.getElementById("history");
  if (!host || !host.parentNode) return;

  let bar = document.getElementById("hist-tabs");
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "hist-tabs";
    bar.id = "hist-tabs";
    bar.innerHTML =
      '<button type="button" class="hist-tab on" data-tab="rec">识别历史</button>' +
      '<button type="button" class="hist-tab" data-tab="tr">转换历史</button>';
    host.parentNode.insertBefore(bar, host);
  }

  let box = document.getElementById("history-tr");
  if (!box) {
    box = document.createElement("div");
    box.className = "list";
    box.id = "history-tr";
    box.hidden = true;
    host.parentNode.insertBefore(box, host.nextSibling);
  }

  let loaded = false;

  function toast(msg) {
    let el = document.querySelector(".mc-history-toast");
    if (!el) {
      el = document.createElement("div");
      el.className = "mc-history-toast";
      document.body.appendChild(el);
    }
    el.textContent = msg;
    requestAnimationFrame(() => el.classList.add("show"));
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function paint(items) {
    if (!items || !items.length) {
      box.innerHTML = '<div class="empty">还没转过谱子：去<a href="transpose.html">移调页</a>转一首，转完的会记在这里。</div>';
      return;
    }
    box.innerHTML = items.map((it) => {
      const title = it.title || "乐谱";
      const target = it.target || "";
      const src = it.source_no ? " · 源：识别 " + esc(it.source_no) : "";
      return '' +
        '<div class="rec-row">' +
          '<a class="item rec-item" href="transpose.html?tid=' + esc(it.id) + '">' +
            '<div class="title"><span class="rec-no">转</span> · ' + esc(title) + '</div>' +
            '<div class="body">' + (target ? esc(target) : "（没记目标）") + src +
              ' · ' + esc(it.created || "") + '</div>' +
          '</a>' +
          '<button class="rec-dl" type="button" data-fid="' + esc(it.id) + '" data-name="' +
          esc(title + "_" + (target || "移调")) + '" title="下载这份 MusicXML">↓</button>' +
        '</div>';
    }).join("");
    Array.from(box.querySelectorAll(".rec-dl")).forEach((b) => {
      b.addEventListener("click", () => saveFile(b.dataset.fid, b.dataset.name, b));
    });
  }

  async function saveFile(fid, name, btn) {
    const tok = (() => { try { return localStorage.getItem("mc.auth") || ""; } catch (_) { return ""; } })();
    if (btn) btn.disabled = true;
    try {
      const resp = await fetch("/api/transpose/file/" + encodeURIComponent(fid), {
        headers: tok ? { "X-MC-Auth": tok } : {},
      });
      if (!resp.ok) throw new Error("下载失败（" + resp.status + "）");
      const blob = await resp.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = (name || "transposed") + ".musicxml";
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
    } catch (err) {
      toast(err.message || "下载失败");
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function loadTransposed() {
    box.innerHTML = '<div class="empty">读取中…</div>';
    MC.get("/api/transpose/list")
      .then((data) => paint((data && data.items) || []))
      .catch((err) => {
        box.innerHTML = '<div class="empty">读取失败：' + esc(err.message || "接口出错") + "</div>";
      });
  }

  function show(tab) {
    Array.from(bar.querySelectorAll(".hist-tab")).forEach((t) => {
      t.classList.toggle("on", t.dataset.tab === tab);
    });
    host.hidden = tab !== "rec";
    box.hidden = tab !== "tr";
    if (tab === "tr") {
      loaded = true;
      loadTransposed();
    }
  }

  Array.from(bar.querySelectorAll(".hist-tab")).forEach((t) => {
    t.addEventListener("click", () => show(t.dataset.tab));
  });

  /* 从移调页跳回来带 ?tab=tr 就直接开转换历史 */
  try {
    if (new URLSearchParams(location.search).get("tab") === "tr") {
      loaded = true;
      show("tr");
    }
  } catch (_) { /* 老浏览器没有 URLSearchParams 就算了，默认识别历史 */ }

  document.addEventListener("visibilitychange", () => {
    if (loaded && !box.hidden && document.visibilityState === "visible") loadTransposed();
  });
})();
