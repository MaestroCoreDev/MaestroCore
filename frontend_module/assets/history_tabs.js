/* 历史页的两个页签：识别历史 / 转换历史。
   只挂在 history.html，不动 app.js 那套识别历史的渲染和删除动画；
   转换历史里的每一份谱都能直接拿去再转（transpose.html?tid=…），也能删掉。
   两个列表靠 base.css 里那条 [hidden]{display:none!important} 互斥显示，
   以前 .list{display:flex} 把 hidden 顶掉了，页签只换高亮不换内容。 */
(function () {
  "use strict";

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));

  const TRASH_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M3.5 6.5h17"/><path d="M9 6.5V4.8c0-.7.6-1.3 1.3-1.3h3.4c.7 0 1.3.6 1.3 1.3v1.7"/>' +
    '<path d="M6.3 6.5l.8 12.3c.1 1.3 1.1 2.2 2.4 2.2h5c1.3 0 2.3-.9 2.4-2.2l.8-12.3"/>' +
    '<path d="M10 10.2v6.4M14 10.2v6.4"/></svg>';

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
  let busy = false;

  /* 动画开关只认站内那个「动画」键（data-anim），和 app.js 的删除动画保持一致 */
  const reduceMotion = document.documentElement.getAttribute("data-anim") === "off";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  /* ---------------- 确认框：克隆识别历史那个同款，只是 id 各管各的 ---------------- */
  function buildMask() {
    let m = document.getElementById("tr-del");
    if (m) return m;
    m = document.createElement("div");
    m.className = "mc-del-mask";
    m.id = "tr-del";
    m.setAttribute("aria-hidden", "true");
    m.innerHTML =
      '<div class="mc-del-card" role="dialog" aria-modal="true" tabindex="-1" ' +
      'aria-labelledby="tr-del-title" aria-describedby="tr-del-hint">' +
        '<div class="mc-del-ico" aria-hidden="true">' + TRASH_SVG + '</div>' +
        '<h3 id="tr-del-title">确定要删除这份转过的谱吗？</h3>' +
        '<p class="mc-del-name" id="tr-del-name">转 · 乐谱</p>' +
        '<p class="mc-del-hint" id="tr-del-hint">谱面文件和这条记录会一起物理删除，删掉就找不回来了。' +
        '要留着的话，先点右边的 ↓ 下载一份。</p>' +
        '<div class="mc-del-actions">' +
          '<button type="button" class="mc-del-cancel" id="tr-del-cancel">先不删</button>' +
          '<button type="button" class="mc-del-confirm" id="tr-del-confirm">删除</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(m);
    return m;
  }

  const mask = buildMask();
  const nameLine = document.getElementById("tr-del-name");
  const cancelBtn = document.getElementById("tr-del-cancel");
  const confirmBtn = document.getElementById("tr-del-confirm");
  let pending = null;
  let lastFocus = null;

  function openDialog(row) {
    if (busy) return;
    pending = row;
    lastFocus = document.activeElement;
    if (nameLine) {
      const target = row.dataset.target ? " · " + row.dataset.target : "";
      nameLine.textContent = "转 · " + (row.dataset.title || "乐谱") + target;
    }
    mask.classList.add("open");
    mask.setAttribute("aria-hidden", "false");
    const card = mask.querySelector(".mc-del-card");
    setTimeout(() => card && card.focus({ preventScroll: true }), 80);
  }

  function closeDialog(restoreFocus) {
    pending = null;
    mask.classList.remove("open");
    mask.setAttribute("aria-hidden", "true");
    if (restoreFocus !== false && lastFocus && lastFocus.focus) {
      lastFocus.focus({ preventScroll: true });
    }
  }

  /* ---------------- 列表 ---------------- */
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
        '<div class="rec-row" data-fid="' + esc(it.id) + '" data-title="' + esc(title) +
          '" data-target="' + esc(target) + '">' +
          '<a class="item rec-item" href="transpose.html?tid=' + esc(it.id) + '">' +
            '<div class="title"><span class="rec-no">转</span> · ' + esc(title) + '</div>' +
            '<div class="body">' + (target ? esc(target) : "（没记目标）") + src +
              ' · ' + esc(it.created || "") + '</div>' +
          '</a>' +
          '<button class="rec-dl rec-dl-txt" type="button" data-fid="' + esc(it.id) + '" data-kind="pdf" data-name="' +
          esc(title + "_" + (target || "移调")) + '" title="下载 PDF（能直接点开看）">PDF</button>' +
          '<button class="rec-dl rec-dl-txt" type="button" data-fid="' + esc(it.id) + '" data-kind="xml" data-name="' +
          esc(title + "_" + (target || "移调")) + '" title="下载 MusicXML（给打谱软件）">XML</button>' +
          '<button class="rec-del" type="button" data-fid="' + esc(it.id) +
          '" aria-label="删除 ' + esc(title) + '" title="删除这份转过的谱">' + TRASH_SVG + '</button>' +
        '</div>';
    }).join("");
  }

  async function saveFile(fid, name, kind, btn) {
    const tok = (() => { try { return localStorage.getItem("mc.auth") || ""; } catch (_) { return ""; } })();
    const url = "/api/transpose/" + (kind === "xml" ? "file/" : "pdf/") + encodeURIComponent(fid);
    if (btn) btn.disabled = true;
    try {
      const resp = await fetch(url, { headers: tok ? { "X-MC-Auth": tok } : {} });
      if (!resp.ok) {
        let msg = "下载失败（" + resp.status + "）";
        try {
          const j = await resp.json();
          if (j && j.error) msg = j.error;
        } catch (_) { /* 不是 JSON 就按状态码说 */ }
        throw new Error(msg);
      }
      const blob = await resp.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = (name || "transposed") + (kind === "xml" ? ".musicxml" : ".pdf");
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

  /* ---------------- 删除：先播消散，再落库 ---------------- */
  async function runDelete(row) {
    if (busy) return;
    busy = true;
    // 确认框还在淡出（180ms），等它退干净再开始，收缩从第一帧就看得见
    if (!reduceMotion) await sleep(190);
    const fid = row.dataset.fid || "";
    const title = row.dataset.title || "乐谱";
    try { row.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (_) {}

    const rows = Array.from(box.querySelectorAll(".rec-row"));
    const first = new Map();
    rows.forEach((r) => first.set(r, r.getBoundingClientRect()));

    // 整行克隆一份钉在原位置做纵向塌缩，真身立刻退出布局，下面的行补位
    const rect = row.getBoundingClientRect();
    const ghost = row.cloneNode(true);
    ghost.classList.add("rec-ghost");
    ghost.querySelectorAll("a").forEach((a) => a.removeAttribute("href"));
    ghost.querySelectorAll(".rec-dl, .rec-del").forEach((n) => { n.style.visibility = "hidden"; });
    ghost.style.left = rect.left + "px";
    ghost.style.top = rect.top + "px";
    ghost.style.width = rect.width + "px";
    ghost.style.height = rect.height + "px";
    document.body.appendChild(ghost);
    setTimeout(() => ghost.remove(), reduceMotion ? 80 : 620);
    row.style.display = "none";
    row.classList.add("is-deleting");

    const dur = reduceMotion ? 1 : 300;
    const ease = "cubic-bezier(.4,0,.22,1)";
    const collapse = ghost.animate([
      { transform: "scaleY(1)", opacity: 1, offset: 0 },
      { transform: "scaleY(.55)", opacity: 1, offset: .55 },
      { transform: "scaleY(.12)", opacity: .9, offset: .88 },
      { transform: "scaleY(0)", opacity: 0, offset: 1 },
    ], { duration: dur, easing: ease, fill: "forwards" });
    collapse.onfinish = () => ghost.remove();

    const remaining = rows.filter((x) => x !== row);
    remaining.forEach((x) => {
      const oldTop = first.get(x).top;
      const newTop = x.getBoundingClientRect().top;
      const dy = oldTop - newTop;
      if (Math.abs(dy) > 1 && !reduceMotion) {
        x.animate([
          { transform: "translateY(" + dy + "px)" },
          { transform: "translateY(0)" },
        ], { duration: dur, easing: ease, fill: "backwards" });
      }
    });

    await sleep(reduceMotion ? 40 : 340);

    try {
      await MC.post("/api/transpose/delete", { id: fid });
      row.remove();
      if (!box.querySelector(".rec-row")) {
        box.innerHTML = '<div class="empty">还没转过谱子：去<a href="transpose.html">移调页</a>转一首，转完的会记在这里。</div>';
      }
      toast("已删除 转 · " + title);
    } catch (err) {
      toast("删除失败：" + (err.message || "服务没响应"));
      loadTransposed();            // 后端没删成，按真实清单恢复
    } finally {
      busy = false;
    }
  }

  cancelBtn && (cancelBtn.onclick = () => closeDialog());
  mask.addEventListener("click", (e) => {
    if (e.target === mask) closeDialog();
  });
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

  box.addEventListener("click", (e) => {
    const del = e.target.closest(".rec-del");
    if (del) {
      const row = del.closest(".rec-row");
      if (row) openDialog(row);
      return;
    }
    const dl = e.target.closest(".rec-dl");
    if (dl) saveFile(dl.dataset.fid, dl.dataset.name, dl.dataset.kind || "pdf", dl);
  });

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
    if (busy) return;
    if (mask.classList.contains("open")) return;
    if (loaded && !box.hidden && document.visibilityState === "visible") loadTransposed();
  });
})();
