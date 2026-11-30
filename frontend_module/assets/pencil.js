/* MaestroCore / 小铅笔：识别结果、节拍器、历史跳转过去都能改速度和拍号
 *
 * 设计取向：
 * - 默认不露脸。鼠标移到那一行、或者这一行被选中，右下角才浮出一个小铅笔。
 * - 点铅笔弹一块小手写板：改这一段的 BPM、改这一段的拍号（几拍 / 拍值）。
 * - 改完立刻生效，并且记下来：速度记在 mc.bpmMap，拍号写进变拍表 mc.meterMap，
 *   所以节拍器那边、下次打开这首歌，都还是你改过的值。
 * - 识别错的地方，用户自己一句话就能掰回来，不用去设置页翻。
 */
(function () {
  const MC = (window.MC = window.MC || {});

  const BPM_KEY = "mc.bpmMap";        // {"曲名#起始小节": bpm}
  const METER_KEY = "mc.meterMap";    // "2:3/4, 233:3/4"

  /* ---------------- 变拍表：读写 ---------------- */
  function parseMeterMap(text) {
    const out = {};
    String(text || "").split(/[,，;；\n]/).forEach((bit) => {
      const m = bit.trim().match(/^(\d+)\s*[:：]\s*(\d+)\s*\/\s*(\d+)$/);
      if (m) out[Number(m[1])] = { beats: Number(m[2]), beatType: Number(m[3]) };
    });
    return out;
  }

  function serializeMeterMap(map) {
    return Object.keys(map)
      .map(Number)
      .sort((a, b) => a - b)
      .map((k) => k + ":" + map[k].beats + "/" + map[k].beatType)
      .join(", ");
  }

  MC.meterMapText = () => localStorage.getItem(METER_KEY) || "";
  MC.meterMap = () => parseMeterMap(MC.meterMapText());

  /** 某小节实际该用的拍号：变拍表里最近的一次 */
  MC.meterAt = function (measure) {
    const map = MC.meterMap();
    const keys = Object.keys(map).map(Number).filter((k) => k <= Number(measure)).sort((a, b) => a - b);
    const key = keys[keys.length - 1];
    return key ? map[key] : null;
  };

  /** 把一个变拍写进变拍表（同一小节覆盖），返回新文本 */
  MC.setMeterAt = function (measure, beats, beatType) {
    const map = MC.meterMap();
    if (!beats || !beatType) delete map[Number(measure)];
    else map[Number(measure)] = { beats: Number(beats), beatType: Number(beatType) };
    const text = serializeMeterMap(map);
    localStorage.setItem(METER_KEY, text);
    const box = document.getElementById("meter-map");
    if (box) box.value = text;
    window.dispatchEvent(new CustomEvent("mc-meter-change"));
    return text;
  };

  /** 清空整张变拍表（改乱了想重来的时候用） */
  MC.clearMeters = function () {
    localStorage.removeItem(METER_KEY);
    const box = document.getElementById("meter-map");
    if (box) box.value = "";
    window.dispatchEvent(new CustomEvent("mc-meter-change"));
  };

  /* ---------------- 速度微调：读写 ---------------- */
  function bpmMap() {
    try { return JSON.parse(localStorage.getItem(BPM_KEY) || "{}"); } catch (_) { return {}; }
  }

  function segKey(title, start) {
    return (title || "未命名") + "#" + Number(start || 1);
  }

  MC.bpmAt = function (title, start, fallback) {
    const v = bpmMap()[segKey(title, start)];
    return typeof v === "number" && v >= 20 && v <= 400 ? v : fallback;
  };

  MC.setBpmAt = function (title, start, bpm) {
    const map = bpmMap();
    if (!bpm) delete map[segKey(title, start)];
    else map[segKey(title, start)] = Math.round(Number(bpm));
    localStorage.setItem(BPM_KEY, JSON.stringify(map));
  };

  /* ---------------- 铅笔本体 ---------------- */
  const PENCIL_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M4 20h4l10-10-4-4-10 10z"/><path d="M14 6l4 4"/></svg>';

  let panel = null;
  let opener = null;

  function closePanel() {
    if (panel) { panel.remove(); panel = null; }
    if (opener) { opener.classList.remove("pen-on"); opener = null; }
  }

  document.addEventListener("mousedown", (e) => {
    if (!panel) return;
    if (panel.contains(e.target) || (opener && opener.contains(e.target))) return;
    closePanel();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closePanel();
  });

  function openPanel(btn, cfg) {
    if (panel && opener === btn) { closePanel(); return; }
    closePanel();
    opener = btn;
    btn.classList.add("pen-on");

    const here = MC.meterAt(cfg.start) || { beats: cfg.beats || 4, beatType: cfg.beatType || 4 };
    const bpm = MC.bpmAt(cfg.title, cfg.start, cfg.bpm);

    panel = document.createElement("div");
    panel.className = "pen-panel";
    panel.innerHTML = `
      <div class="pen-head">
        <b>改这一段</b>
        <span>第 ${cfg.start}${cfg.end && cfg.end !== cfg.start ? "–" + cfg.end : ""} 小节</span>
      </div>
      <div class="pen-field">
        <label>速度</label>
        <div class="pen-ctl">
          <input class="pen-num" type="number" min="20" max="400" step="1" value="${bpm}">
          <span class="pen-unit">BPM</span>
        </div>
      </div>
      <div class="pen-field">
        <label>拍号</label>
        <div class="pen-ctl">
          <input class="pen-num" type="number" min="1" max="32" step="1" value="${here.beats}">
          <span class="pen-slash">/</span>
          <input class="pen-num pen-den" type="number" min="1" max="32" step="1" value="${here.beatType || 4}">
        </div>
      </div>
      <div class="pen-field">
        <label>从第</label>
        <div class="pen-ctl">
          <input class="pen-num pen-at" type="number" min="1" max="999" step="1" value="${cfg.start}">
          <span class="pen-unit">小节起</span>
        </div>
      </div>
      <p class="pen-note">只改这一小节的拍号，往后的段落会回到它自己的拍子。想让第 2 小节 3/4、第 3 小节回 4/4，就改两次：先填 2 改成 3/4，再填 3 改成 4/4。</p>
      <div class="pen-foot">
        <button class="pen-reset" type="button">清空变拍表</button>
        <button class="btn btn-ghost pen-cancel">取消</button>
        <button class="btn pen-save">改好了</button>
      </div>`;
    document.body.appendChild(panel);

    const bpmInput = panel.querySelectorAll(".pen-num")[0];
    const beatsInput = panel.querySelectorAll(".pen-num")[1];
    const denInput = panel.querySelector(".pen-den");
    const atInput = panel.querySelector(".pen-at");

    const rect = btn.getBoundingClientRect();
    const w = 272;
    let left = rect.right - w + window.scrollX;
    left = Math.max(12 + window.scrollX, Math.min(left, window.scrollX + document.documentElement.clientWidth - w - 12));
    panel.style.left = left + "px";
    /* 下面放不开就翻到上面去，别顶着窗口底边 */
    const ph = panel.offsetHeight || 200;
    const below = rect.bottom + 8;
    const fits = below + ph <= window.innerHeight - 8;
    panel.style.top = (fits ? below : Math.max(8, rect.top - ph - 8)) + window.scrollY + "px";
    bpmInput.focus();
    bpmInput.select();

    panel.querySelector(".pen-cancel").onclick = closePanel;
    panel.querySelector(".pen-reset").onclick = () => {
      MC.clearMeters();
      if (cfg.onSaved) cfg.onSaved({ bpm: cfg.bpm, beats: cfg.beats, beatType: cfg.beatType, at: cfg.start });
      closePanel();
    };
    panel.querySelector(".pen-save").onclick = () => {
      const v = parseInt(bpmInput.value, 10);
      const b = parseInt(beatsInput.value, 10);
      const bt = parseInt(denInput.value, 10);
      const at = parseInt(atInput.value, 10) || cfg.start;
      if (v >= 20 && v <= 400) MC.setBpmAt(cfg.title, cfg.start, v);
      if (b >= 1 && b <= 32 && bt >= 1 && bt <= 32) {
        MC.setMeterAt(at, b, bt);
        /* 只改中间某一小节时，到这段结束就还给原本的拍子，别一路改到底 */
        if (at !== cfg.start) {
          const back = cfg.end ? cfg.end + 1 : at + 1;
          MC.setMeterAt(back, cfg.beats || 4, cfg.beatType || 4);
        }
      }
      if (cfg.onSaved) cfg.onSaved({ bpm: v, beats: b, beatType: bt, at: at });
      closePanel();
    };
  }

  /**
   * 给某一行挂一支铅笔。
   * cfg: { row, start, end, bpm, beats, beatType, title, onSaved }
   */
  MC.mountPen = function (cfg) {
    const row = cfg.row;
    if (!row || row.querySelector(".pen-btn")) return null;
    const btn = document.createElement("button");
    btn.className = "pen-btn";
    btn.type = "button";
    btn.title = "改这一段的速度 / 拍号";
    btn.innerHTML = PENCIL_SVG;
    btn.onclick = (e) => { e.stopPropagation(); openPanel(btn, cfg); };
    row.appendChild(btn);
    return btn;
  };

  MC.closePen = closePanel;
})();
