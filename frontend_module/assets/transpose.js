/* 移调页：选谱（识别历史 / 转换历史 / 现拍一张）→ 填原谱信息 → 定目标 → 转换 + 预览。
   全部走已有登录态（MC.get/MC.post 自带 X-MC-Auth），不碰识别主流程。
   现拍那条走 /api/analyze 加 no_ai：只出谱面、不叫模型讲一遍，认完直接进历史当源谱。 */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));

  const state = {
    meta: null,        // 当前谱面的元信息（/api/transpose/source 的返回）
    srcQuery: "",      // 当前源谱对应的查询串，刷新「转过的」列表时复用
    mode: "key",       // key | semitones | instrument
    saved: [],         // 之前转过的
    lastFile: null,    // 最近一次转换产出的文件 id
    lastFileDesc: "",
    soft: {},          // 自动填的字段 → 黄框提示
    confirmed: 0,      // 音域差太多时，第一次点只做确认，第二次才真转
    busy: false,       // 正在上传/识别，别让人连点
  };

  function mark(el, kind) {
    if (!el) return;
    el.classList.remove("tp-soft", "tp-missing");
    if (kind) el.classList.add(kind === "soft" ? "tp-soft" : "tp-missing");
  }

  /* ---------------- 动效小工具 ----------------
     这一页每换一个选项都要有动作，往上往下都得有：值变高从下面托上来，值变低从上面压下来。
     只管站内那个「动画」开关（data-anim），系统的那套不改我们的判断。 */
  const reduceMotion = document.documentElement.getAttribute("data-anim") === "off";

  function play(el, cls, ms) {
    if (!el || reduceMotion) return;
    Array.from(el.classList).forEach((c) => {
      if (c.indexOf("tp-anim-") === 0) el.classList.remove(c);
    });
    void el.offsetWidth;                 // 逼一次重排，同一个类才能重新从第一帧播
    el.classList.add(cls);
    clearTimeout(el._tpAnim);
    el._tpAnim = setTimeout(() => el.classList.remove(cls), ms || 360);
  }

  /* 卡片第一次露脸：从下面托起来，别“啪”一下砸出来 */
  function reveal(el) {
    if (!el) return;
    const was = el.hidden;
    el.hidden = false;
    if (was) play(el, "tp-anim-card", 420);
  }

  function setStatus(text) {
    const el = $("tp-status");
    if (!el || el.textContent === text) return;
    el.textContent = text;
    play(el, "tp-anim-pop", 320);
  }

  /* 音名 → 0~11，用来判断这次是往上转还是往下转 */
  const PITCH = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  function keyPitch(spec) {
    const m = /^([A-Ga-g])([#b♯♭]*)$/.exec(String(spec || "").split("|")[0].trim());
    if (!m) return null;
    let v = PITCH[m[1].toUpperCase()];
    for (const c of m[2]) v += (c === "#" || c === "♯") ? 1 : -1;
    return ((v % 12) + 12) % 12;
  }
  function dirOf(a, b) {
    if (a == null || b == null || a === b) return "pop";
    const d = ((b - a) % 12 + 12) % 12;
    if (!d) return "pop";
    return d <= 6 ? "up" : "down";
  }
  function numDir(a, b) {
    if (isNaN(a) || isNaN(b) || a === b) return "pop";
    return b > a ? "up" : "down";
  }

  function note(id, text) {
    const el = $(id);
    if (!el) return;
    if (text) { el.textContent = text; el.hidden = false; }
    else { el.hidden = true; el.textContent = ""; }
  }

  /* ---------------- 下拉填充 ---------------- */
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

  /* ---------------- 选谱：识别历史 + 转换历史 ---------------- */
  function optGroup(label) {
    const g = document.createElement("optgroup");
    g.label = label;
    return g;
  }

  async function loadHistory() {
    const sel = $("tp-no");
    let hist = [];
    let made = [];
    try {
      const data = await MC.get("/api/history");
      hist = Array.isArray(data) ? data : (data && data.records) || [];
    } catch (_) { hist = []; }
    try {
      const t = await MC.get("/api/transpose/list");
      made = (t && t.items) || [];
    } catch (_) { made = []; }

    if (!hist.length && !made.length) {
      sel.innerHTML = '<option value="">还没谱子：点上面三个按钮随便一个，先认一张</option>';
      return;
    }
    sel.innerHTML = '<option value="">挑一份谱子…</option>';
    if (hist.length) {
      const g = optGroup("我认过的");
      hist.forEach((rec) => {
        const o = document.createElement("option");
        o.value = "h:" + String(rec.index || "");
        o.textContent = (rec.index ? pad2(rec.index) + " · " : "") + (rec.title || "未命名");
        g.appendChild(o);
      });
      sel.appendChild(g);
    }
    if (made.length) {
      const g = optGroup("我转过的");
      made.forEach((it) => {
        const o = document.createElement("option");
        o.value = "t:" + it.id;
        o.textContent = (it.title || "乐谱") + (it.target ? " → " + it.target : "");
        g.appendChild(o);
      });
      sel.appendChild(g);
    }
  }

  /* 下拉值是带前缀的：h:01 走识别历史，t:2026… 走转换历史 */
  function splitPick(value) {
    const s = String(value || "");
    if (s.indexOf("h:") === 0) return { kind: "history", no: s.slice(2), tid: "" };
    if (s.indexOf("t:") === 0) return { kind: "transpose", no: "", tid: s.slice(2) };
    return { kind: "", no: "", tid: "" };
  }

  function sourceURL(pick) {
    return pick.kind === "transpose"
      ? "/api/transpose/source?tid=" + encodeURIComponent(pick.tid)
      : "/api/transpose/source?no=" + encodeURIComponent(pick.no);
  }

  function pad2(n) {
    const s = String(n == null ? "" : n);
    return s.length < 2 ? "0" + s : s;
  }

  /* ---------------- 选中一份之后自动填 ---------------- */
  async function pickScore(value) {
    const pick = splitPick(value);
    if (!pick.kind) {
      ["tp-meta-card", "tp-goal-card", "tp-result-card"].forEach((id) => { $(id).hidden = true; });
      setStatus("待选谱");
      state.meta = null;
      state.srcQuery = "";
      return;
    }
    setStatus("读谱中…");
    let data;
    try {
      data = await MC.get(sourceURL(pick));
    } catch (err) {
      state.meta = null;
      state.srcQuery = "";
      state.soft = {};
      setStatus("读谱失败");
      reveal($("tp-meta-card"));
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
    state.srcQuery = sourceURL(pick);
    state.soft = {};
    setStatus("已载入");
    reveal($("tp-meta-card"));
    reveal($("tp-goal-card"));
    $("tp-result-card").hidden = true;
    $("tp-title-chip").textContent = (data.title || "未命名") + " · " + (data.measures || 0) + " 小节" +
      (data.kind === "transpose" ? " · 源：转过的谱" : "");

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
    loadSaved();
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
    play(blank, "tp-anim-krow-in", 300);
    const sel = blank.querySelector("select");
    if (key) {
      const hit = keys.find((k) => k.key === key && (k.mode || "major") === "major") || keys.find((k) => k.key === key);
      if (hit) sel.value = hit.key + "|" + (hit.mode || "major");
    }
    if (soft) mark(sel, "soft");
    let prevKey = keyPitch(sel.value);
    sel.addEventListener("change", () => {
      const next = keyPitch(sel.value);
      play(sel, "tp-anim-" + dirOf(prevKey, next), 340);
      prevKey = next;
      refreshGate();
    });
    blank.querySelector("input").addEventListener("input", refreshGate);
    blank.querySelector(".tp-del").addEventListener("click", () => {
      // 删这条也给它一个退场：先量高度，再压到 0，别让下面的行硬跳一下
      const h = blank.getBoundingClientRect().height;
      if (!reduceMotion && blank.animate) {
        blank.style.overflow = "hidden";
        const a = blank.animate([
          { height: h + "px", opacity: 1, transform: "translateX(0) scale(1)" },
          { height: "0px", opacity: 0, transform: "translateX(16px) scale(.96)" },
        ], { duration: 210, easing: "cubic-bezier(.4,0,.7,1)", fill: "forwards" });
        a.onfinish = () => { blank.remove(); refreshGate(); };
        refreshGate();
        return;
      }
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

    $("tp-go").disabled = miss.length > 0 || state.busy;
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
      play($("tp-go"), "tp-anim-pop", 340);
      note("tp-missing", "这两种乐器音域差 " + gap + " 个半音。真转了会给你一份谱，但有些音到目标乐器上吹不出来，" +
        "要么自己挪八度，要么换个乐器。想清楚了再点一次按钮。");
      return;
    }

    const pick = splitPick($("tp-no").value);
    const payload = {
      mode: state.mode,
      source_instrument: $("tp-src-inst").value,
      clef: $("tp-clef").value || "",
      clef_octave: parseInt($("tp-clef-oct").value, 10) || 0,
      source_keys: withPrimary(),
    };
    if (pick.kind === "transpose") payload.tid = pick.tid;
    else payload.no = pick.no || (state.meta && state.meta.no) || "";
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
    setStatus("转换中…");
    try {
      const res = await MC.post("/api/transpose", payload);
      renderResult(res);
      setStatus("转好了");
      await loadSaved();
    } catch (err) {
      setStatus("转换失败");
      reveal($("tp-result-card"));
      $("tp-result-chip").textContent = "出错了";
      $("tp-summary").innerHTML = '<div class="tp-warn">' + esc((err && err.message) || "转换没成功") + "</div>";
      $("tp-preview").innerHTML = "";
      $("tp-warn").hidden = true;
      $("tp-download").disabled = true;
      $("tp-download-xml").disabled = true;
    } finally {
      btn.textContent = "开始转换";
      state.confirmed = 0;
      refreshGate();
    }
  }

  function renderResult(res) {
    state.lastFile = res.id;
    state.lastFileDesc = (res.title || "乐谱") + "_" + (res.target_key || res.instrument || "移调");
    reveal($("tp-result-card"));
    $("tp-result-chip").textContent = res.engine === "music21" ? "music21 严格模式" : "内置引擎";

    const kvs = [];
    kvs.push(["移了几个半音", (res.delta > 0 ? "+" : "") + res.delta]);
    if (res.target_key) kvs.push(["目标调", res.target_key + (res.target_label ? "（" + res.target_label + "）" : "")]);
    if (res.instrument) kvs.push(["目标乐器", res.instrument]);
    if (res.clef_label) kvs.push(["谱号", res.clef_label]);
    kvs.push(["自检", res.verified ? "逐音核对通过" : "没对不上（注意）"]);
    $("tp-summary").innerHTML = kvs.map((k, i) =>
      '<span class="tp-kv" style="--tp-i:' + i + '"><span>' + esc(k[0]) + "</span><b>" + esc(k[1]) + "</b></span>"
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
    $("tp-download-xml").disabled = false;
    $("tp-preview").innerHTML = (res.preview || []).map((m, i) => {
      const tags = [];
      if (m.key) tags.push(m.key);
      if (m.clef) tags.push(m.clef);
      const notes = (m.notes || []).join(" ");
      const more = m.count > (m.notes || []).length ? " …共 " + m.count + " 个音" : "";
      return '<div class="tp-mrow" style="--tp-i:' + Math.min(i, 12) + '"><span class="tp-mno">第 ' + m.no + " 小节</span>" +
        tags.map((t) => '<span class="tp-mtag">' + esc(t) + "</span>").join("") +
        '<span class="tp-mnotes">' + esc(notes) + esc(more) + "</span></div>";
    }).join("");
  }

  /* ---------------- 下载：带令牌取 blob，Firefox 拦 cookie 也能存 ---------------- */
  async function grab(url, filename) {
    const tok = (() => { try { return localStorage.getItem("mc.auth") || ""; } catch (_) { return ""; } })();
    const resp = await fetch(url, { headers: tok ? { "X-MC-Auth": tok } : {} });
    if (!resp.ok) {
      let msg = "下载失败（" + resp.status + "）";
      try {
        const j = await resp.json();
        if (j && j.error) msg = j.error;
      } catch (_) { /* 不是 JSON 就用状态码那句 */ }
      throw new Error(msg);
    }
    const blob = await resp.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename || "transposed";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  }

  function fileURL(fid, kind) {
    return "/api/transpose/" + (kind === "xml" ? "file/" : "pdf/") + encodeURIComponent(fid);
  }

  /* 结果卡上那两个按钮：PDF 是给人看的，MusicXML 是给打谱软件的 */
  async function saveAs(fid, desc, kind, btn) {
    if (!fid) return;
    const label = btn && btn.textContent;
    if (btn) { btn.disabled = true; btn.textContent = kind === "xml" ? "准备中…" : "排版中…"; }
    try {
      await grab(fileURL(fid, kind), desc + (kind === "xml" ? ".musicxml" : ".pdf"));
      setStatus(kind === "xml" ? "已存 MusicXML" : "已存 PDF");
    } catch (err) {
      setStatus(err.message || "下载失败");
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = label; }
    }
  }

  async function loadSaved() {
    let list = state.saved;
    try {
      const data = state.srcQuery ? await MC.get(state.srcQuery) : null;
      if (data) { list = data.saved || []; state.saved = list; }
    } catch (_) { /* 读不到就还显示旧的 */ }
    if (!list.length) { $("tp-saved-card").hidden = true; return; }
    reveal($("tp-saved-card"));
    $("tp-saved").innerHTML = list.map((s, i) =>
      '<div class="tp-srow" style="--tp-i:' + Math.min(i, 12) + '"><span class="tp-sname">' + esc(s.title || "乐谱") +
      ' <span class="tp-swhen">→ ' + esc(s.target || "") + " · " + esc(s.created || "") + "</span></span>" +
      '<button type="button" class="btn btn-ghost tp-dl" data-fid="' + esc(s.id) + '" data-kind="pdf" data-name="' +
      esc((s.title || "移调") + "_" + (s.target || "")) + '">PDF</button>' +
      '<button type="button" class="btn btn-ghost tp-dl" data-fid="' + esc(s.id) + '" data-kind="xml" data-name="' +
      esc((s.title || "移调") + "_" + (s.target || "")) + '">XML</button></div>'
    ).join("");
    Array.from($("tp-saved").querySelectorAll(".tp-dl")).forEach((b) => {
      b.addEventListener("click", () => saveAs(b.dataset.fid, b.dataset.name, b.dataset.kind || "pdf", b));
    });
  }

  /* ---------------- 现拍一张：只识别、不讲解 ---------------- */
  function fileToDataURL(file) {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result || ""));
      r.onerror = () => rej(new Error("这张图读不出来"));
      r.readAsDataURL(file);
    });
  }

  /* 手机原图动辄十几兆，直接传既慢又容易顶到服务端上限：
     先缩到长边 2400 再压 JPEG，跟识别页那条一个套路；缩不了就原样传。 */
  async function shrinkForUpload(file, maxSide, quality) {
    maxSide = maxSide || 2400;
    quality = quality || 0.9;
    const type = String(file.type || "");
    if (type && type !== "image/jpeg" && type !== "image/png" && type !== "image/webp") {
      return fileToDataURL(file);
    }
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((res, rej) => {
        const im = new Image();
        im.onload = () => res(im);
        im.onerror = () => rej(new Error("这张图打不开"));
        im.src = url;
      });
      const natural = Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height) || 1;
      const scale = Math.min(1, maxSide / natural);
      const w = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
      const h = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const ctx = c.getContext("2d");
      if (!ctx) return fileToDataURL(file);
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const out = c.toDataURL("image/jpeg", quality);
      return out && out.length > 200 ? out : fileToDataURL(file);
    } catch (_) {
      return fileToDataURL(file);
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    }
  }

  async function waitJob(jobId, onTick) {
    for (let i = 0; i < 300; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const st = await MC.get("/api/job/" + encodeURIComponent(jobId));
      if (onTick) onTick(st);
      if (st && st.status === "done") return st.result || {};
      if (st && st.status === "error") throw new Error(st.error || "识别失败");
    }
    throw new Error("等太久了，先去历史页看看有没有认出来");
  }

  function quickButtons(disabled) {
    ["tp-q-camera", "tp-q-album", "tp-q-file"].forEach((id) => {
      const el = $(id);
      if (el) el.disabled = !!disabled;
    });
  }

  async function recognizeFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length || state.busy) return;
    if (window.MC_PREVIEW) { note("tp-q-hint", "离线预览不能识别，接口不在这儿。"); return; }
    const hint = $("tp-q-hint");
    state.busy = true;
    quickButtons(true);
    refreshGate();
    let stage = "upload";
    try {
      const heic = files.find((f) => /hei[cf]/i.test(String(f.type || "") + " " + String(f.name || "")));
      if (heic) throw new Error("这是 iPhone 的 HEIC 图，网页读不了：在相册里选「拷贝为 JPG」或者截个屏再传。");
      hint.textContent = "正在上传 " + files.length + " 张…";
      const images = [];
      for (const f of files) images.push({ name: "page.jpg", data: await shrinkForUpload(f) });
      stage = "queue";
      const r = await MC.post("/api/analyze", {
        images_data: images,
        no_ai: true,
        provider: "doubao",
        instrument: "",
        role: "",
        tempo: "",
      });
      if (!r || !r.job) throw new Error((r && r.msg) || "服务没接这单，稍后再试");
      stage = "job";
      hint.textContent = (r.status === "queued" ? "排队中…" : "识别中…") + "（只出谱面，不出 AI 讲解）";
      const result = await waitJob(r.job, (st) => {
        if (!st) return;
        if (st.status === "queued" && st.position) {
          hint.textContent = "排队中，前面还有 " + Math.max(0, st.position - 1) + " 单…";
        } else if (st.status === "running") {
          const tail = String(st.log || "").trim().split("\n").pop() || "";
          hint.textContent = "识别中…" + (tail ? tail.slice(0, 36) : "（只出谱面）");
        }
      });
      const no = result.history_number || ((result.meta || {}).index);
      if (!no) throw new Error("认完了但历史编号没拿到，去「识别历史」里看看有没有");
      hint.textContent = "认完了，正在载入…";
      await loadHistory();
      const value = "h:" + pad2(no);
      $("tp-no").value = value;
      await pickScore(value);
      hint.textContent = "已认成第 " + pad2(no) + " 首并载入。这条没跑 AI 讲解，只有谱面。";
    } catch (err) {
      const msg = (err && err.message) || "识别没成";
      hint.textContent = (stage === "upload" ? "上传失败：" : stage === "job" ? "识别失败：" : "没下单成功：") + msg;
    } finally {
      state.busy = false;
      quickButtons(false);
      refreshGate();
    }
  }

  /* ---------------- 交互绑定 ---------------- */
  function bind() {
    $("tp-no").addEventListener("change", (e) => {
      play(e.target, "tp-anim-pop", 300);
      pickScore(e.target.value);
    });

    const MODES = ["key", "semitones", "instrument"];
    Array.from(document.querySelectorAll("#tp-modes .tp-tab")).forEach((t) => {
      t.addEventListener("click", () => {
        const from = MODES.indexOf(state.mode);
        if (t.dataset.mode === state.mode) return;      // 点自己那一下不重播
        Array.from(document.querySelectorAll("#tp-modes .tp-tab")).forEach((x) => x.classList.remove("on"));
        t.classList.add("on");
        state.mode = t.dataset.mode;
        const to = MODES.indexOf(state.mode);
        document.querySelectorAll("[data-mode-pane]").forEach((p) => {
          const on = p.dataset.modePane === state.mode;
          p.hidden = !on;
          if (on) play(p, to >= from ? "tp-anim-pane-r" : "tp-anim-pane-l", 340);
        });
        refreshGate();
      });
    });

    /* 三个小入口：跟识别页那三个一个意思，只是都只认谱面不讲解 */
    $("tp-q-camera").addEventListener("click", () => $("tp-file-camera").click());
    $("tp-q-album").addEventListener("click", () => $("tp-file-album").click());
    $("tp-q-file").addEventListener("click", () => $("tp-file-album").click());
    ["tp-file-camera", "tp-file-album"].forEach((id) => {
      $(id).addEventListener("change", (e) => {
        recognizeFiles(e.target.files);
        e.target.value = "";
      });
    });

    const drop = $("tp-drop");
    if (drop) {
      /* 拖拽区只在有鼠标的桌面显示，手机上多一块空地没用 */
      try {
        drop.hidden = !window.matchMedia("(hover: hover) and (pointer: fine)").matches;
      } catch (_) { drop.hidden = false; }
      ["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => {
        e.preventDefault();
        drop.classList.add("over");
      }));
      ["dragleave", "dragend"].forEach((ev) => drop.addEventListener(ev, () => drop.classList.remove("over")));
      drop.addEventListener("drop", (e) => {
        e.preventDefault();
        drop.classList.remove("over");
        recognizeFiles(e.dataTransfer && e.dataTransfer.files);
      });
      drop.addEventListener("click", () => $("tp-file-album").click());
    }

    ["tp-src-inst", "tp-src-key", "tp-dst-key", "tp-dst-inst", "tp-semis", "tp-clef", "tp-clef-oct", "tp-direction"]
      .forEach((id) => {
        const el = $(id);
        let prev = el.value;
        let prevPitch = keyPitch(el.value);

        /* 每换一个选项都按方向动一下：调往上转就从下面托上来，往下转就从上面压下来 */
        const bump = () => {
          if (id === "tp-src-key" || id === "tp-dst-key") {
            const next = keyPitch(el.value);
            play(el, "tp-anim-" + dirOf(prevPitch, next), 340);
            prevPitch = next;
          } else if (id === "tp-semis") {
            play(el, "tp-anim-" + numDir(parseInt(prev, 10), parseInt(el.value, 10)), 340);
            prev = el.value;
          } else if (id === "tp-clef-oct") {
            const n = parseInt(el.value, 10) || 0;
            play(el, "tp-anim-" + (n > 0 ? "up" : n < 0 ? "down" : "pop"), 340);
            prev = el.value;
          } else if (id === "tp-direction") {
            const v = el.value;
            play(el, "tp-anim-" + (v === "up" ? "up" : v === "down" ? "down" : "pop"), 340);
            prev = v;
          } else {
            play(el, "tp-anim-pop", 300);
            prev = el.value;
          }
        };

        el.addEventListener("change", () => {
          if (id === "tp-src-inst") state.soft.inst = false;
          if (id === "tp-src-key") state.soft.key = null;
          if (!(id === "tp-semis" && el.value === prev)) bump();
          refreshGate();
        });
        el.addEventListener("input", () => {
          // 数字框是边敲边动的：每敲一下都跟着上下走
          if (id === "tp-semis" && el.value !== prev) bump();
          refreshGate();
        });
      });

    $("tp-add-key").addEventListener("click", () => addKeyRow("", ""));
    $("tp-go").addEventListener("click", go);
    $("tp-download").addEventListener("click", () => saveAs(state.lastFile, state.lastFileDesc, "pdf", $("tp-download")));
    $("tp-download-xml").addEventListener("click", () => saveAs(state.lastFile, state.lastFileDesc, "xml", $("tp-download-xml")));
  }

  async function boot() {
    bind();
    if (window.MC_PREVIEW) {
      setStatus("离线预览");
      $("tp-no").innerHTML = '<option value="">离线预览不能读接口</option>';
      return;
    }
    await loadHistory();
    const qs = new URLSearchParams(location.search);
    const wantTid = qs.get("tid") || "";
    const wantNo = qs.get("no") || "";
    const want = wantTid ? "t:" + wantTid : (wantNo ? "h:" + pad2(wantNo) : "");
    if (want) {
      $("tp-no").value = want;
      if ($("tp-no").value) pickScore(want);
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
