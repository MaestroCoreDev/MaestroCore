/* 移调页：选谱 → 填原谱信息 → 定目标 → 转换 + 预览。
   全部走已有登录态（MC.get/MC.post 自带 X-MC-Auth），不碰识别主流程。 */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));

  const state = {
    meta: null,        // 当前谱面的元信息（/api/transpose/source 的返回）
    mode: "key",       // key | semitones | instrument
    saved: [],         // 之前转过的
    lastFile: null,    // 最近一次转换产出的文件 id
    lastFileDesc: "",
    soft: {},          // 自动填的字段 → 黄框提示
    confirmed: 0,      // 音域差太多时，第一次点只做确认，第二次才真转
  };

  function mark(el, kind) {
    if (!el) return;
    el.classList.remove("tp-soft", "tp-missing");
    if (kind) el.classList.add(kind === "soft" ? "tp-soft" : "tp-missing");
  }

  function note(id, text) {
    const el = $(id);
    if (!el) return;
    if (text) { el.textContent = text; el.hidden = false; }
    else { el.hidden = true; el.textContent = ""; }
  }

  /* ---------------- 下拉数据 ---------------- */
  function fillKeys(sel, keys, placeholder) {
    sel.innerHTML = "";
    if (placeholder) {
      const o = document.createElement("option");
      o.value = "";
      o.textContent = placeholder;
      sel.appendChild(o);
    }
    (keys || []).forEach((k) => {
      const o = document.createElement("option");
      o.value = k.key + "|" + (k.mode || "major");
      o.textContent = k.label;
      sel.appendChild(o);
    });
  }

  function fillSelect(sel, items, placeholder, valueKey) {
    sel.innerHTML = "";
    if (placeholder) {
      const o = document.createElement("option");
      o.value = "";
      o.textContent = placeholder;
      sel.appendChild(o);
    }
    (items || []).forEach((it) => {
      const o = document.createElement("option");
      o.value = it[valueKey || "key"];
      o.textContent = it.label;
      sel.appendChild(o);
    });
  }

  /* ---------------- 历史列表 ---------------- */
  async function loadHistory() {
    const sel = $("tp-no");
    let list = [];
    try {
      const data = await MC.get("/api/history");
      list = Array.isArray(data) ? data : (data && data.records) || [];
    } catch (err) {
      sel.innerHTML = '<option value="">历史没读出来：' + esc(err.message || "接口出错") + "</option>";
      return;
    }
    if (!list.length) {
      sel.innerHTML = '<option value="">历史里还没有谱子，先去识别页拍一张</option>';
      return;
    }
    sel.innerHTML = '<option value="">选一首…</option>';
    list.forEach((rec) => {
      const o = document.createElement("option");
      o.value = String(rec.index || "");
      o.textContent = (rec.index ? rec.index + " · " : "") + (rec.title || "未命名");
      sel.appendChild(o);
    });
  }

  /* ---------------- 选中一首之后自动填 ---------------- */
  async function pickScore(no) {
    if (!no) {
      ["tp-meta-card", "tp-goal-card", "tp-result-card"].forEach((id) => { $(id).hidden = true; });
      $("tp-status").textContent = "待选谱";
      state.meta = null;
      return;
    }
    $("tp-status").textContent = "读谱中…";
    let data;
    try {
      data = await MC.get("/api/transpose/source?no=" + encodeURIComponent(no));
    } catch (err) {
      state.meta = null;
      state.soft = {};
      $("tp-status").textContent = "读谱失败";
      $("tp-meta-card").hidden = false;
      $("tp-goal-card").hidden = true;
      $("tp-result-card").hidden = true;
      $("tp-title-chip").textContent = "—";
      $("tp-key-rows").innerHTML = "";
      $("tp-src-inst").innerHTML = '<option value="">—</option>';
      $("tp-src-key").innerHTML = '<option value="">—</option>';
      $("tp-dst-key").innerHTML = '<option value="">—</option>';
      $("tp-dst-inst").innerHTML = '<option value="">—</option>';
      $("tp-src-key-mark").textContent = "";
      $("tp-go").disabled = true;
      note("tp-missing", "");
      const msg = (err && err.message) || "这份谱读不出来";
      note("tp-src-key-hint", /没有谱面|没有存/.test(msg)
        ? "这首只有识别出来的音符，没有存 MusicXML 谱面文件，移调用不了。换一首，或者回去重新识别一次。"
        : msg);
      return;
    }
    state.meta = data;
    state.soft = {};
    $("tp-status").textContent = "已载入";
    $("tp-meta-card").hidden = false;
    $("tp-goal-card").hidden = false;
    $("tp-result-card").hidden = true;
    $("tp-title-chip").textContent = (data.title || "未命名") + " · " + (data.measures || 0) + " 小节";

    /* 多声部要不要拦：现在只处理第一声部，钢琴双谱表 / 总谱 / 合唱会漏声部，必须说清楚 */
    if (data.multi_part) {
      note("tp-single-hint", "这份谱有 " + (data.part_count || 2) + " 个声部，现在只会转第一声部：" +
        "钢琴双谱表、总谱、多声部合唱的其它声部会被漏掉。要转请先在打谱软件里拆成单声部分谱，或者只当参考看。");
    } else {
      note("tp-single-hint", "");
    }

    /* 原乐器：谱面里一般不写，先留空让人自己点 */
    fillSelect($("tp-src-inst"), data.instruments || [], "选原乐器…");
    let guessInst = "";
    if (data.declared_transpose) {
      const hit = (data.instruments || []).find((i) => i.offset === data.declared_transpose);
      if (hit) guessInst = hit.key;
    } else {
      /* 低音谱 + 没声明移调 → 大概率是长号/大号这类实音乐器，先猜长号但标黄 */
      if (data.clef === "bass") guessInst = "trombone";
      if (data.clef === "treble") guessInst = "trombone_tc";
    }
    $("tp-src-inst").value = guessInst || "";
    state.soft.inst = !!guessInst;
    mark($("tp-src-inst"), guessInst ? "soft" : null);

    /* 原调：读到了就填（黄框待确认），读不到就留空变红 */
    fillKeys($("tp-src-key"), data.keys || [], "选原调…");
    const seg = (data.key_segments || [])[0];
    let srcKey = "";
    if (seg && seg.key) {
      const hit = (data.keys || []).find((k) => k.key === seg.key && (k.mode || "major") === "major")
        || (data.keys || []).find((k) => k.key === seg.key);
      if (hit) srcKey = hit.key + "|" + (hit.mode || "major");
    }
    $("tp-src-key").value = srcKey;
    state.soft.key = srcKey ? (data.key_confident ? "soft" : "missing") : "missing";
    mark($("tp-src-key"), state.soft.key);
    $("tp-src-key-mark").textContent = srcKey
      ? (data.key_confident ? "从谱面读出来的，核一眼" : "谱面里没读到调号，这是推测的")
      : "谱面里没有调号，得自己选";
    note("tp-src-key-hint", srcKey ? "" : "谱面里没写调号（可能是识别时丢的），自己定一个再转。");

    /* 中途变调：读到几条就摆几行，也标黄 */
    const rows = $("tp-key-rows");
    rows.innerHTML = "";
    (data.key_segments || []).slice(1).forEach((s) => addKeyRow(s.measure, s.key || "", true));
    if ((data.key_segments || []).length > 1) {
      note("tp-src-key-hint", "谱面中间有变调，已经按小节列在下面了，看看对不对。");
    }

    /* 目标调默认留空（这是人必须自己定的） */
    fillKeys($("tp-dst-key"), data.keys || [], "选目标调…");
    $("tp-dst-key").value = "";
    mark($("tp-dst-key"), null);
    fillSelect($("tp-dst-inst"), data.instruments || [], "选目标乐器…");
    $("tp-dst-inst").value = "";
    mark($("tp-dst-inst"), null);

    /* 谱号沿用当前谱号，换不换由人决定 */
    $("tp-clef").value = "";
    $("tp-clef-oct").value = "0";

    refreshGate();
  }

  /* ---------------- 变调点行 ---------------- */
  function addKeyRow(measure, key, soft) {
    const rows = $("tp-key-rows");
    const blank = document.createElement("div");
    blank.className = "tp-krow";
    const keys = (state.meta && state.meta.keys) || [];
    blank.innerHTML =
      '<span class="tp-mw">第 <input type="number" min="1" step="1" inputmode="numeric" value="' +
      (measure || "") + '"> 小节起</span>' +
      '<select><option value="">改成什么调…</option>' +
      keys.map((k) => '<option value="' + esc(k.key + "|" + (k.mode || "major")) + '">' + esc(k.label) + "</option>").join("") +
      "</select>" +
      '<button type="button" class="tp-del" title="删掉这条">×</button>';
    rows.appendChild(blank);
    const sel = blank.querySelector("select");
    if (key) {
      const hit = keys.find((k) => k.key === key && (k.mode || "major") === "major") || keys.find((k) => k.key === key);
      if (hit) sel.value = hit.key + "|" + (hit.mode || "major");
    }
    if (soft) mark(sel, "soft");
    sel.addEventListener("change", refreshGate);
    blank.querySelector("input").addEventListener("input", refreshGate);
    blank.querySelector(".tp-del").addEventListener("click", () => {
      blank.remove();
      refreshGate();
    });
  }

  /* 原调一定带上（第 1 小节），不然引擎只看到中途变调那几条，
     会把整首当从变调后的调开始算，转出来的音程就不对。 */
  function withPrimary() {
    const out = collectKeys().filter((k) => k.measure !== 1);
    const v = $("tp-src-key").value.split("|");
    if (v[0]) out.unshift({ measure: 1, key: v[0], mode: v[1] || "major" });
    return out;
  }

  function collectKeys() {
    const out = [];
    Array.from($("tp-key-rows").querySelectorAll(".tp-krow")).forEach((row) => {
      const m = parseInt(row.querySelector("input").value, 10);
      const v = row.querySelector("select").value;
      if (!v) return;
      const [key, mode] = v.split("|");
      out.push({ measure: isNaN(m) ? 1 : m, key: key, mode: mode || "major" });
    });
    return out.sort((a, b) => a.measure - b.measure);
  }

  /* 两种乐器的音域差：目标乐器装不下源乐器的低音/高音各差几个半音。
     差得多就先让人确认一次，别一声不响给一份一半吹不出来的谱。 */
  function findInst(key) {
    return ((state.meta && state.meta.instruments) || []).find((i) => i.key === key) || null;
  }

  function rangeGap() {
    if (state.mode !== "instrument") return 0;
    const src = findInst($("tp-src-inst").value);
    const dst = findInst($("tp-dst-inst").value);
    if (!src || !dst || !src.range || !dst.range || !src.range.length || !dst.range.length) return 0;
    return Math.max(0, dst.range[0] - src.range[0]) + Math.max(0, src.range[1] - dst.range[1]);
  }

  /* ---------------- 必填校验 / 按钮开关 ---------------- */
  function missingList() {
    const miss = [];
    if (!$("tp-src-inst").value) miss.push("原乐器");
    if (!$("tp-src-key").value) miss.push("原调");
    if (state.mode === "key" && !$("tp-dst-key").value) miss.push("目标调");
    if (state.mode === "semitones") {
      const v = $("tp-semis").value.trim();
      if (v === "" || isNaN(parseInt(v, 10)) || Math.abs(parseInt(v, 10)) > 24) miss.push("移几个半音（-24 到 24）");
    }
    if (state.mode === "instrument" && !$("tp-dst-inst").value) miss.push("目标乐器");
    return miss;
  }

  function refreshGate() {
    if (!state.meta) return;
    const miss = missingList();
    mark($("tp-src-inst"), $("tp-src-inst").value ? (state.soft.inst ? "soft" : null) : "missing");
    mark($("tp-src-key"), $("tp-src-key").value ? (state.soft.key || null) : "missing");
    mark($("tp-dst-key"), state.mode !== "key" ? null : ($("tp-dst-key").value ? null : "missing"));
    mark($("tp-dst-inst"), state.mode !== "instrument" ? null : ($("tp-dst-inst").value ? null : "missing"));
    mark($("tp-semis"), state.mode !== "semitones" ? null : ($("tp-semis").value.trim() ? null : "missing"));

    $("tp-go").disabled = miss.length > 0;
    $("tp-go").textContent = "开始转换";
    state.confirmed = 0;
    if (miss.length) {
      note("tp-missing", "还差：" + miss.join("、") + "。这几项机器猜不准，得你自己定。");
    } else {
      const gap = rangeGap();
      note("tp-missing", gap >= 5
        ? "这两种乐器音域差 " + gap + " 个半音：转完会有一片音在原乐器上吹得出来、到目标乐器上吹不出来。点一下按钮会先让你确认一次。"
        : "");
    }
  }

  /* ---------------- 提交转换 ---------------- */
  async function go() {
    if (!state.meta) return;
    const miss = missingList();
    if (miss.length) { refreshGate(); return; }

    /* 音域差太多：第一次点只把话说清楚，第二次点才真转 */
    const gap = rangeGap();
    if (gap >= 5 && !state.confirmed) {
      state.confirmed = gap;
      $("tp-go").textContent = "确认：音域差 " + gap + " 个半音，还转？";
      note("tp-missing", "这两种乐器音域差 " + gap + " 个半音。真转了会给你一份谱，但有些音到目标乐器上吹不出来，" +
        "要么自己挪八度，要么换个乐器。想清楚了再点一次按钮。");
      return;
    }

    const payload = {
      no: state.meta.no,
      mode: state.mode,
      source_instrument: $("tp-src-inst").value,
      clef: $("tp-clef").value || "",
      clef_octave: parseInt($("tp-clef-oct").value, 10) || 0,
      source_keys: withPrimary(),
    };
    if (state.mode === "key") {
      const v = $("tp-dst-key").value.split("|");
      payload.target_key = v[0];
      payload.target_mode = v[1] || "major";
      payload.direction = $("tp-direction").value || "";
    } else if (state.mode === "semitones") {
      payload.semitones = parseInt($("tp-semis").value, 10);
    } else {
      payload.target_instrument = $("tp-dst-inst").value;
    }

    const btn = $("tp-go");
    btn.disabled = true;
    btn.textContent = "转换中…";
    $("tp-status").textContent = "转换中…";
    try {
      const res = await MC.post("/api/transpose", payload);
      renderResult(res);
      $("tp-status").textContent = "转好了";
      await loadSaved();
    } catch (err) {
      $("tp-status").textContent = "转换失败";
      $("tp-result-card").hidden = false;
      $("tp-result-chip").textContent = "出错了";
      $("tp-summary").innerHTML = '<div class="tp-warn">' + esc((err && err.message) || "转换没成功") + "</div>";
      $("tp-preview").innerHTML = "";
      $("tp-warn").hidden = true;
      $("tp-download").disabled = true;
    } finally {
      btn.textContent = "开始转换";
      state.confirmed = 0;
      refreshGate();
    }
  }

  function renderResult(res) {
    state.lastFile = res.id;
    state.lastFileDesc = (res.title || "乐谱") + "_" + (res.target_key || res.instrument || "移调");
    $("tp-result-card").hidden = false;
    $("tp-result-chip").textContent = res.engine === "music21" ? "music21 严格模式" : "内置引擎";

    const kvs = [];
    kvs.push(["移了几个半音", (res.delta > 0 ? "+" : "") + res.delta]);
    if (res.target_key) kvs.push(["目标调", res.target_key + (res.target_label ? "（" + res.target_label + "）" : "")]);
    if (res.instrument) kvs.push(["目标乐器", res.instrument]);
    if (res.clef_label) kvs.push(["谱号", res.clef_label]);
    kvs.push(["自检", res.verified ? "逐音核对通过" : "没对不上（注意）"]);
    $("tp-summary").innerHTML = kvs.map((k) =>
      '<span class="tp-kv"><span>' + esc(k[0]) + "</span><b>" + esc(k[1]) + "</b></span>"
    ).join("");

    const warns = [];
    let hard = false;
    if (res.missing_key) warns.push("原谱里没读到调号，按 C 大调起的，转出来的调号可能不准。");
    const over = res.range ? ((res.range.low || 0) + (res.range.high || 0)) : 0;
    if (over) {
      const total = res.range.total || 0;
      const pct = total ? Math.round(over * 100 / total) : 0;
      warns.push("⚠ 有 " + over + " 个音超出目标乐器音域（低 " + (res.range.low || 0) + " 个、高 " +
        (res.range.high || 0) + " 个" + (pct ? "，占 " + pct + "%" : "") +
        "）：画得出来，但到乐器上吹不出来，这些音得自己挪八度。");
      if (pct >= 15) hard = true;
    }
    if (res.spelling_ok === false) warns.push("这份是 music21 严格模式转的，音符和原谱对不上，升降号没重新校准，谱面上可能出现难读的写法。");
    if (res.cross_ok === false) { warns.push("两个引擎算出来的结果不一致，这份先别用。"); hard = true; }
    if (warns.length) {
      $("tp-warn").textContent = warns.join(" ");
      $("tp-warn").hidden = false;
      $("tp-warn").classList.toggle("tp-warn-hard", hard);
    } else {
      $("tp-warn").hidden = true;
      $("tp-warn").classList.remove("tp-warn-hard");
    }

    $("tp-download").disabled = false;
    $("tp-preview").innerHTML = (res.preview || []).map((m) => {
      const tags = [];
      if (m.key) tags.push(m.key);
      if (m.clef) tags.push(m.clef);
      const notes = (m.notes || []).join(" ");
      const more = m.count > (m.notes || []).length ? " …共 " + m.count + " 个音" : "";
      return '<div class="tp-mrow"><span class="tp-mno">第 ' + m.no + " 小节</span>" +
        tags.map((t) => '<span class="tp-mtag">' + esc(t) + "</span>").join("") +
        '<span class="tp-mnotes">' + esc(notes) + esc(more) + "</span></div>";
    }).join("");
  }

  /* ---------------- 下载：带令牌取 blob，Firefox 拦 cookie 也能存 ---------------- */
  async function download(fid, name) {
    const tok = (() => { try { return localStorage.getItem("mc.auth") || ""; } catch (_) { return ""; } })();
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
  }

  async function loadSaved() {
    let list = state.saved;
    try {
      const data = await MC.get("/api/transpose/source?no=" + encodeURIComponent(state.meta.no));
      list = data.saved || [];
      state.saved = list;
    } catch (_) { /* 读不到就还显示旧的 */ }
    if (!list.length) { $("tp-saved-card").hidden = true; return; }
    $("tp-saved-card").hidden = false;
    $("tp-saved").innerHTML = list.map((s) =>
      '<div class="tp-srow"><span class="tp-sname">' + esc(s.title || "乐谱") +
      ' <span class="tp-swhen">→ ' + esc(s.target || "") + " · " + esc(s.created || "") + "</span></span>" +
      '<button type="button" class="btn btn-ghost tp-dl" data-fid="' + esc(s.id) + '" data-name="' +
      esc((s.title || "移调") + "_" + (s.target || "")) + '">下载</button></div>'
    ).join("");
    Array.from($("tp-saved").querySelectorAll(".tp-dl")).forEach((b) => {
      b.addEventListener("click", async () => {
        b.disabled = true;
        try { await download(b.dataset.fid, b.dataset.name); }
        catch (err) { $("tp-status").textContent = err.message || "下载失败"; }
        finally { b.disabled = false; }
      });
    });
  }

  /* ---------------- 交互绑定 ---------------- */
  function bind() {
    $("tp-no").addEventListener("change", (e) => pickScore(e.target.value));

    Array.from(document.querySelectorAll("#tp-tabs .tp-tab")).forEach((t) => {
      t.addEventListener("click", () => {
        Array.from(document.querySelectorAll("#tp-tabs .tp-tab")).forEach((x) => x.classList.remove("on"));
        t.classList.add("on");
        document.querySelectorAll("[data-pane]").forEach((p) => {
          p.hidden = p.dataset.pane !== t.dataset.tab;
        });
      });
    });

    Array.from(document.querySelectorAll("#tp-modes .tp-tab")).forEach((t) => {
      t.addEventListener("click", () => {
        Array.from(document.querySelectorAll("#tp-modes .tp-tab")).forEach((x) => x.classList.remove("on"));
        t.classList.add("on");
        state.mode = t.dataset.mode;
        document.querySelectorAll("[data-mode-pane]").forEach((p) => {
          p.hidden = p.dataset.modePane !== state.mode;
        });
        refreshGate();
      });
    });

    ["tp-src-inst", "tp-src-key", "tp-dst-key", "tp-dst-inst", "tp-semis", "tp-clef", "tp-clef-oct", "tp-direction"]
      .forEach((id) => {
        const el = $(id);
        el.addEventListener("change", () => {
          if (id === "tp-src-inst") state.soft.inst = false;
          if (id === "tp-src-key") state.soft.key = null;
          refreshGate();
        });
        el.addEventListener("input", refreshGate);
      });

    $("tp-add-key").addEventListener("click", () => addKeyRow("", ""));
    $("tp-go").addEventListener("click", go);
    $("tp-download").addEventListener("click", async () => {
      if (!state.lastFile) return;
      const b = $("tp-download");
      b.disabled = true;
      try { await download(state.lastFile, state.lastFileDesc); }
      catch (err) { $("tp-status").textContent = err.message || "下载失败"; }
      finally { b.disabled = false; }
    });
  }

  async function boot() {
    bind();
    if (window.MC_PREVIEW) {
      $("tp-status").textContent = "离线预览";
      $("tp-no").innerHTML = '<option value="">离线预览不能读接口</option>';
      return;
    }
    await loadHistory();
    const want = new URLSearchParams(location.search).get("no");
    if (want) {
      $("tp-no").value = String(want);
      if ($("tp-no").value) pickScore($("tp-no").value);
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
