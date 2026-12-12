/* MaestroCore 灵动岛（全站共用一份）
 *
 * 用法：页面里 <script src="assets/island.js"></script>，脚本自己插 DOM。
 * 对外：
 *   MC.island.getBpm() / setBpm(n)
 *   MC.island.getMeter() / setMeter('4/4')
 *   MC.island.setRunning(bool)          运行时呼吸那个小点
 *   MC.island.setMeasure(text)         练习模式显示「第 N 小节」，传空就隐藏
 *   MC.island.onBpm(cb) / onMeter(cb)   数值变化回调（节拍器用它）
 */
(function () {
  "use strict";

  /* ---------------- 会话 ID ----------------
   * 每个浏览器一份，存在 localStorage 里；所有请求都带上 X-MC-Session。
   * 后端按这个 ID 存图片和结果，多个人同时用也不会串台。
   */
  function ensureSessionId() {
    let sid = "";
    /* 网址带 ?sid=xxx 就采用它：换设备时把电脑上的会话 ID 贴过来，
       两台设备看同一份历史（自己用、或者师徒共用一个工作区） */
    let qsid = "";
    try { qsid = (new URLSearchParams(location.search).get("sid") || "").trim(); } catch (e) { qsid = ""; }
    if (/^[A-Za-z0-9_-]{6,64}$/.test(qsid)) {
      try { localStorage.setItem("mc.sid", qsid); } catch (e) { /* 存不了就用这一次 */ }
      return qsid;
    }
    try { sid = localStorage.getItem("mc.sid") || ""; } catch (e) { sid = ""; }
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(sid)) {
      sid = "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      try { localStorage.setItem("mc.sid", sid); } catch (e) { /* 隐私模式存不了就每次一个临时 ID，不影响用 */ }
    }
    return sid;
  }
  const SID = ensureSessionId();

  /* 给所有同源 fetch 自动挂上会话头，页面里的代码不用一处处改 */
  if (!window.__mcFetchPatched) {
    window.__mcFetchPatched = true;
    const rawFetch = window.fetch ? window.fetch.bind(window) : null;
    if (rawFetch) {
      window.fetch = function (input, init) {
        let url = typeof input === "string" ? input : (input && input.url) || "";
        const sameOrigin = !/^https?:\/\//i.test(url) || url.startsWith(location.origin);
        if (!sameOrigin) return rawFetch(input, init);
        const opts = Object.assign({}, init || {});
        const headers = new Headers(opts.headers || (input && input.headers) || {});
        headers.set("X-MC-Session", SID);
        let token = "";
        try { token = localStorage.getItem("mc.auth") || ""; } catch (e) { token = ""; }
        if (token) headers.set("X-MC-Auth", token);
        opts.headers = headers;
        return rawFetch(input, opts);
      };
    }
  }

  const LS = {
    bpm: "mc.bpm",
    meter: "mc.meter",
    glass: "mc.glass",
    anim: "mc.anim",
  };

  const METERS = ["2/4", "3/4", "4/4", "3/8", "6/8", "9/8", "12/8"];
  const MIN_BPM = 40, MAX_BPM = 208;

  const state = {
    bpm: clamp(parseInt(localStorage.getItem(LS.bpm) || "100", 10) || 100, MIN_BPM, MAX_BPM),
    meter: localStorage.getItem(LS.meter) || "4/4",
    glass: localStorage.getItem(LS.glass) || "liquid",   /* 一打开就是液态玻璃，别再默认毛玻璃了 */
    anim: localStorage.getItem(LS.anim) !== "off",
  };
  const bpmSubs = [];
  const meterSubs = [];
  const playSubs = [];
  state.playing = false;

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  /* ---------------- 液态玻璃用的位移滤镜 ---------------- */
  function injectFilter() {
    if (document.getElementById("mc-liquid-filter")) return;
    const holder = document.createElement("div");
    holder.innerHTML = `
      <svg id="mc-liquid-filter" width="0" height="0" aria-hidden="true" style="position:absolute">
        <filter id="mc-liquid" x="-20%" y="-20%" width="140%" height="140%">
          <feTurbulence type="fractalNoise" baseFrequency="0.006 0.014"
                        numOctaves="2" seed="7" result="noise"/>
          <feGaussianBlur in="noise" stdDeviation="1.2" result="soft"/>
          <feDisplacementMap in="SourceGraphic" in2="soft" scale="14"
                             xChannelSelector="R" yChannelSelector="G"/>
        </filter>
      </svg>`;
    document.body.appendChild(holder.firstElementChild);
  }

  /* ---------------- DOM ---------------- */
  function build() {
    const el = document.createElement("div");
    el.className = "island";
    el.id = "mc-island";
    el.innerHTML = `
      <div class="play" data-tip="开始 / 暂停" aria-label="开始 / 暂停">
        <svg class="ico-play" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5l12 7-12 7z"/></svg>
        <svg class="ico-pause" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="5" width="3.4" height="14"/><rect x="13.6" y="5" width="3.4" height="14"/></svg>
      </div>
      <div class="meter" data-tip="点击切换拍号" aria-label="拍号">
        <span class="m-text"></span><span class="caret">▾</span>
        <div class="meter-pop"></div>
      </div>
      <div class="step minus" data-tip="减慢（长按连续减）" aria-label="减慢"><i class="glyph"></i></div>
      <div class="bpm-wrap">
        <div class="bpm"><span class="num"></span><small>BPM</small></div>
      </div>
      <div class="step plus" data-tip="加快（长按连续加）" aria-label="加快"><i class="glyph"></i></div>
      <div class="gear" data-tip="节拍器设置" aria-label="节拍器设置">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
          <circle cx="12" cy="12" r="3"/>
          <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 8.9 19.2a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.54 15a1.7 1.7 0 0 0-1.56-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.8 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.54a1.7 1.7 0 0 0 1-1.56V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.46 9c.14.35.5.66 1.56 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1z"/>
        </svg>
      </div>
    `;

    // 拍号小面板
    const pop = el.querySelector(".meter-pop");
    let popCloseTimer = null;
    pop.onclick = (e) => e.stopPropagation();
    METERS.forEach((m) => {
      const b = document.createElement("button");
      b.textContent = m;
      b.onclick = () => { setMeter(m); openPop(false); };
      pop.appendChild(b);
    });

    /* 开 / 关面板统一走这里：除了面板自己的 .open，还得同步岛上的 .pop-open。
       岛平时挂着 clip-path（把圆角外的毛边切干净），而面板是往上弹出岛的边界的，
       光有 clip-path 会把整块面板裁没：看着像点不动，其实看不见也点不着。 */
    function openPop(open) {
      pop.classList.toggle("open", open);
      clearTimeout(popCloseTimer);
      if (open) {
        el.classList.add("pop-open");
        el.querySelectorAll(".meter-pop button").forEach((b) => {
          b.classList.toggle("on", b.textContent === state.meter);
        });
      } else {
        /* 关的时候不能立刻摘掉 .pop-open：岛的 clip-path 一恢复，面板在下一帧
           就被整块裁掉，0.63s 的收起动画等于白做，看着就是“啪一下没了”。
           等收起动画播完（630ms，多留 30ms 余量）再把裁剪收回去。 */
        popCloseTimer = setTimeout(() => {
          el.classList.remove("pop-open");
        }, 660);
      }
    }

    el.querySelector(".meter").onclick = (e) => {
      e.stopPropagation();
      openPop(!pop.classList.contains("open"));
    };
    document.addEventListener("click", (e) => {
      if (!el.contains(e.target)) openPop(false);
    });

    el.querySelector(".minus").dataset.tip = "减慢（长按连续减）";
    el.querySelector(".plus").dataset.tip = "加快（长按连续加）";
    holdStep(el.querySelector(".minus"), -1);
    holdStep(el.querySelector(".plus"), +1);

    // 播放键：节拍器页面就控制引擎，其它页面直接跳过去
    el.querySelector(".play").onclick = (e) => {
      e.stopPropagation();
      if (playSubs.length) {
        playSubs.forEach((cb) => cb(!state.playing));
      } else {
        location.href = "metronome.html";
      }
    };

    // 点数字只负责看，不再变输入框

    el.querySelector(".gear").onclick = (e) => {
      e.stopPropagation();
      let href = "metronome.html#metro-settings";
      if (window.MC_PREVIEW) {
        if (MC.savePreviewState) MC.savePreviewState();
        href = MC.previewHrefTheme
          ? MC.previewHrefTheme(href)
          : "metronome.html?t=" + encodeURIComponent(localStorage.getItem("mc.theme") || "默认") + "#metro-settings";
      }
      location.href = href;
    };

    // 环境光层：垫在玻璃底下的一团跟主题走的柔光（纯装饰，不接任何事件）
    const amb = document.createElement("i");
    amb.className = "amb";
    amb.setAttribute("aria-hidden", "true");
    el.appendChild(amb);

    // 收成圆之后脸上的三条杠（平时不显示，收起的最后一步才浮出来）
    const mark = document.createElement("i");
    mark.className = "bars3";
    mark.innerHTML = "<b></b><b></b><b></b>";
    el.appendChild(mark);

    // 已收成圆时，点它就展开。判断放宽一点：只要它现在是小的，点哪都算
    el.addEventListener("click", (e) => {
      const r = el.getBoundingClientRect();
      if (!el.classList.contains("docked") && !el.classList.contains("collapsed") && r.width > 60) return;
      e.stopPropagation();
      show();
    });

    // 兜底：万一有东西压在上面把点击截走了，点落在那个圆的区域里也照样展开
    document.addEventListener("click", (e) => {
      const cur = document.getElementById("mc-island");
      if (!cur) return;
      if (!cur.classList.contains("docked") && !cur.classList.contains("collapsed")) return;
      const r = cur.getBoundingClientRect();
      const x = e.clientX, y = e.clientY;
      if (x >= r.left - 4 && x <= r.right + 4 && y >= r.top - 4 && y <= r.bottom + 4) show();
    });

    // 双击岛身收回。加减、播放、拍号、齿轮这几个键有单击语义，双击它们就放过去
    // （拍号也算：连着点两下拍号只是开关面板，别把岛给收了）
    el.dataset.tip = "双击这里可以把它收起来";
    el.addEventListener("dblclick", (e) => {
      if (e.target.closest(".play, .gear, .step, .meter, .meter-pop")) return;
      hide();
    });

    document.body.appendChild(el);
    applyGlass();
    render();

    /* 自己画的气泡提示：原生 title 在岛轻微浮动、指针擦过边缘时会一遍遍重新
       弹出收回，看着就是“一直在抖”。这里进入元素 480ms 才弹一次，用
       position:fixed 定在那儿，鼠标不离开就不再动。 */
    let tip = null, tipTimer = null;
    function tipHide() {
      clearTimeout(tipTimer);
      if (tip) tip.classList.remove("on");
    }
    function tipShow(target) {
      const text = target.getAttribute("data-tip");
      if (!text) return;
      clearTimeout(tipTimer);
      tipTimer = setTimeout(() => {
        if (!tip) {
          tip = document.createElement("div");
          tip.className = "mc-tip";
          tip.setAttribute("aria-hidden", "true");
          document.body.appendChild(tip);
        }
        tip.textContent = text;
        tip.classList.add("on");
        const r = target.getBoundingClientRect();
        /* 以目标水平中心为轴（CSS 里 transform: translateX(-50%)）；
           贴屏幕边的时候把气泡夹回可视区，别让它出去一半，
           夹了多少就把尖角朝反方向挪同样的距离，箭头始终指着目标。 */
        const box = tip.getBoundingClientRect();
        const half = (box.width || 120) / 2;
        let x = r.left + r.width / 2;
        const clamped = Math.max(half + 8, Math.min(window.innerWidth - half - 8, x));
        tip.style.left = Math.round(clamped) + "px";
        tip.style.top = Math.round(r.bottom + 9) + "px";
        tip.style.setProperty("--tip-dx", Math.round(x - clamped) + "px");
      }, 480);
    }
    el.addEventListener("pointerover", (e) => {
      if (e.pointerType === "touch") return;
      const t = e.target.closest("[data-tip]");
      if (t && el.contains(t)) tipShow(t);
    });
    el.addEventListener("pointerout", (e) => {
      const t = e.target.closest("[data-tip]");
      if (t && !(e.relatedTarget && t.contains(e.relatedTarget))) tipHide();
    });
    el.addEventListener("pointerdown", tipHide);
    window.addEventListener("scroll", tipHide, { passive: true });
    return el;
  }

  /* 加减键：按下立刻走一格；按住 0.3 秒才开始连发（85ms → 38ms）。
     抬手用 window 捕获 + 鼠标按键位双重兜底，松手绝不会继续加。 */
  let holding = false;
  function holdStep(el, delta) {
    let delayTimer = null;
    let repeatTimer = null;
    let alive = false;
    let speed = 85;

    const step = () => setBpm(state.bpm + delta);

    const stop = () => {
      alive = false;
      holding = false;   // 松手后恢复单点动画
      clearTimeout(delayTimer);
      clearTimeout(repeatTimer);
      delayTimer = null;
      repeatTimer = null;
    };

    const loop = () => {
      if (!alive) return;
      step();
      speed = Math.max(38, speed - 4);
      repeatTimer = setTimeout(loop, speed);
    };

    el.addEventListener("pointerdown", (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      stop();
      step();               // 单击只加这一格，后面没有第二次点击回调
      speed = 85;
      delayTimer = setTimeout(() => {
        alive = true;
        holding = true;     // 进入连发：数字不再做任何动画，只安静地变
        loop();
      }, 300);
    });

    // 抬手的三重保险：窗口捕获、document、鼠标移动时检查按键是否已松开
    window.addEventListener("pointerup", stop, true);
    document.addEventListener("mouseup", stop, true);
    window.addEventListener("pointercancel", stop, true);
    window.addEventListener("blur", stop);
    document.addEventListener("pointermove", (ev) => {
      if (alive && ev.buttons === 0) stop();
    }, true);
    el.addEventListener("contextmenu", (e) => e.preventDefault());
  }

  /* ---------------- 收起 / 拉回 ----------------
   * 收：双击之后是岛“本体”在变形，不是淡掉再换个东西——
   *     左右两边往中间夹、上下贴边，圆角收到半径一半，正好变成一颗正圆；
   *     内容淡出、三条杠浮出来；同一时间它自己飞进导航栏停在品牌名右边，
   *     四个页面选项同步往右让位。飞行和让位是同时的，不是等它到了才动。
   * 放：点那颗圆，它一边长回原来的宽度、一边落回页面中间，选项同时收回原位。
   */
  const NAV_GAP = 56;                              // 让位时给圆留出的宽度
  const NAV_EASE = "cubic-bezier(.38,.06,.2,1)";    // 岛自己走的节奏：起得稳、落得软
  const LINK_EASE = "cubic-bezier(.62,.04,.30,1)";   // 四个页面：起步慢、中段匀、末尾软，稳着挪过去
  const DOCK_MS = 695;       // 收起：边飞边收，又快 20%
  const UNDOCK_MS = 630;     // 展开：边飞回边摊开，同样快 20%
  let boxW = 300, boxH = 54;                        // 展开后的自然尺寸，收起来之前量一次

  function navMetrics() {
    const nav = document.querySelector(".nav");
    const brand = nav && nav.querySelector(".brand");
    if (!nav || !brand) return null;
    const R = nav.getBoundingClientRect();
    const B = brand.getBoundingClientRect();
    const size = 36;
    /* 圆落在「品牌名右边缘」和「识别」左边缘之间的正中间。
       让位是给 .nav-links 加 56px 的 margin 腾出来的，所以量的时候
       没加上的话要自己把这段位移补上，否则收起那一刻算出来会偏左 */
    const links = nav.querySelector(".nav-links");
    const first = links && links.querySelector("a");
    let centerX = B.right + 14 + size / 2;
    if (first) {
      const F = first.getBoundingClientRect();
      const shifted = links.style.marginLeft === NAV_GAP + "px";
      /* 链接盒子自带左右内边距，字并不在盒子最左边；不算这半格的话，
         圆看着会偏左一丢丢 */
      const padL = parseFloat(getComputedStyle(first).paddingLeft) || 0;
      const linkLeft = F.left + (shifted ? 0 : NAV_GAP) + padL / 2;
      if (linkLeft - B.right > size) centerX = (B.right + linkLeft) / 2;
    }
    return { size, left: centerX - size / 2, top: Math.max(56, R.height) / 2 - size / 2 };
  }

  /** 收起状态下的圆是按导航高度算的，字体/样式还没稳的时候量出来会偏，
   *  所以页面真正加载完、以及窗口一变，都重新摆一次，别让它比上一页矮半截 */
  function placeDock() {
    const el = document.getElementById("mc-island");
    if (!el || !el.classList.contains("docked")) return;
    const m = navMetrics();
    if (!m) return;
    el.style.transition = "none";
    el.style.transform = "none";
    el.style.left = m.left + "px";
    el.style.top = m.top + "px";
    el.style.width = m.size + "px";
    el.style.height = m.size + "px";
    el.style.borderRadius = (m.size / 2) + "px";
  }

  function shiftNav(on, ms) {
    const links = document.querySelector(".nav-links");
    if (!links) return;
    links.style.transition = "margin-left " + (((ms || DOCK_MS) + 110) / 1000) + "s " + LINK_EASE;
    links.style.marginLeft = on ? NAV_GAP + "px" : "";
  }

  /** 把岛就地“冻”成它现在占据的那块矩形，后面才能从这块开始做形变 */
  function freezeBox(el, left, top, w, h) {
    el.style.transform = "none";
    el.style.left = left + "px";
    el.style.top = top + "px";
    el.style.width = w + "px";
    el.style.height = h + "px";
    el.style.borderRadius = "27px";
  }

  /* 飞行的这一小段先把重滤镜（背景模糊 + 光斑）摘掉：
     宽高动画每帧都要重算整块背景模糊，主线程被按住，
     节拍器预排的 120ms 一过就会“断一下”。落地后必须补回来，
     另外挂一个兜底定时器，动画回调没来也不会一直没玻璃。 */
  function fly(el, ms) {
    el.classList.add("island-flying");
    /* 形变这段主线程会被重排占着，通知节拍器把预排窗口临时撑大，
       免得抖一下就把下面一两拍挤晚（听感是“变慢”） */
    try {
      window.dispatchEvent(new CustomEvent("mc-metro-cushion", { detail: { ms: ms } }));
    } catch (_) { /* ignore */ }
    if (el.__flyTimer) clearTimeout(el.__flyTimer);
    el.__flyTimer = setTimeout(() => {
      el.classList.remove("island-flying");
      el.__flyTimer = null;
    }, ms);
  }
  function landFly(el) {
    if (el.__flyTimer) { clearTimeout(el.__flyTimer); el.__flyTimer = null; }
    el.classList.remove("island-flying");
  }

  /* 收好以后盯着点：万一有别的东西把它的尺寸/位置又改回去（有时候会闪一下
     整个岛又冒出来），立刻摁回那颗圆，不留“收回之后中间又冒出个岛”的残影。
     残影只出现在收起后那一两秒，所以只盯 2.4 秒就收手 ——
     以前是一直每 200ms 量一次尺寸，手机揣兜里也在量，白耗电。 */
  let dockWatch = null;
  let dockTicks = 0;
  function watchDock() {
    if (dockWatch) clearInterval(dockWatch);
    dockTicks = 0;
    dockWatch = setInterval(() => {
      const el = document.getElementById("mc-island");
      if (!el || !el.classList.contains("docked") || ++dockTicks > 12) {
        clearInterval(dockWatch); dockWatch = null; return;
      }
      const r = el.getBoundingClientRect();
      const m = navMetrics();
      if (!m) return;
      if (r.width > 42 || Math.abs(r.left - m.left) > 6) placeDock();
    }, 200);
  }

  /* 每次收起/展开都开一个新的号；过期的定时器一律作废。
     不这么做的话，快速连点两下时上一次展开留下的“清空内联样式”会在
     这次收起中途生效，岛会“啪”地整块弹回页面中间——就是那个偶发的鬼影 */
  let animSeq = 0;

  /* 手机上的「收回」：它本来就在屏幕底部，飞进导航栏没意义，
     所以就地缩成左下角一颗圆——动画时长、缓动曲线都跟电脑版那套一样：
     收 695ms、展 630ms、cubic-bezier(.38,.06,.2,1) */
  const MOBILE_MS_DOCK = DOCK_MS;      // 695
  const MOBILE_MS_UNDOCK = UNDOCK_MS;  // 630
  const MOBILE_SIZE = 48;
  const MOBILE_PAD = 12;

  function mobileCorner() {
    return {
      left: MOBILE_PAD,
      top: Math.max(0, window.innerHeight - (14 + MOBILE_SIZE)),
      size: MOBILE_SIZE,
    };
  }

  function isMobile() {
    return !!(window.matchMedia && window.matchMedia("(max-width: 768px)").matches);
  }

  function collapseMobile() {
    const el = document.getElementById("mc-island");
    if (!el || el.classList.contains("collapsed")) return;
    const pop = el.querySelector(".meter-pop");
    if (pop) pop.classList.remove("open");
    el.classList.remove("pop-open");

    const r = el.getBoundingClientRect();
    const c = mobileCorner();
    el.style.transition = "none";
    el.style.bottom = "auto";
    el.style.left = r.left + "px";
    el.style.top = r.top + "px";
    el.style.width = r.width + "px";
    el.style.height = r.height + "px";
    el.style.borderRadius = "25px";
    el.style.transform = "none";
    el.classList.add("collapsed");
    el.title = "点一下展开";
    fly(el, (state.anim ? MOBILE_MS_DOCK : 1) + 140);

    const instant = !state.anim;
    const anim = el.animate([
      { left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px", borderRadius: "25px" },
      { left: c.left + "px", top: c.top + "px", width: c.size + "px", height: c.size + "px", borderRadius: (c.size / 2) + "px" },
    ], { duration: instant ? 1 : MOBILE_MS_DOCK, easing: "cubic-bezier(.38,.06,.2,1)", fill: "both" });

    anim.onfinish = () => {
      anim.cancel();
      el.style.left = c.left + "px";
      el.style.top = c.top + "px";
      el.style.width = c.size + "px";
      el.style.height = c.size + "px";
      el.style.borderRadius = (c.size / 2) + "px";
      el.style.transition = "";
      landFly(el);
    };
  }

  function expandMobile() {
    const el = document.getElementById("mc-island");
    if (!el || !el.classList.contains("collapsed")) return;

    const from = el.getBoundingClientRect();
    /* 先把内联尺寸全撤掉、类也去掉，量出它本来该有的样子，再冻回圆里起飞。
       中间这一下不会画出来，所以看不到闪。 */
    el.style.transition = "none";
    el.style.left = "";
    el.style.top = "";
    el.style.bottom = "";
    el.style.width = "";
    el.style.height = "";
    el.style.borderRadius = "";
    el.style.transform = "";
    el.classList.remove("collapsed");
    const to = el.getBoundingClientRect();

    el.style.bottom = "auto";
    el.style.left = from.left + "px";
    el.style.top = from.top + "px";
    el.style.width = from.width + "px";
    el.style.height = from.height + "px";
    el.style.borderRadius = (from.width / 2) + "px";
    el.style.transform = "none";
    el.classList.add("collapsed");
    void el.offsetWidth;                 // 强制回流，别让浏览器把两帧合并
    el.classList.remove("collapsed", "float-glow");
    el.removeAttribute("title");
    el.dataset.tip = "双击这里可以把它收起来";
    fly(el, (state.anim ? MOBILE_MS_UNDOCK : 1) + 140);

    const instant = !state.anim;
    const anim = el.animate([
      { left: from.left + "px", top: from.top + "px", width: from.width + "px", height: from.height + "px", borderRadius: (from.width / 2) + "px" },
      { left: to.left + "px", top: to.top + "px", width: to.width + "px", height: to.height + "px", borderRadius: "25px" },
    ], { duration: instant ? 1 : MOBILE_MS_UNDOCK, easing: "cubic-bezier(.38,.06,.2,1)", fill: "both" });

    anim.onfinish = () => {
      anim.cancel();
      el.style.left = "";
      el.style.top = "";
      el.style.bottom = "";
      el.style.width = "";
      el.style.height = "";
      el.style.borderRadius = "";
      el.style.transform = "";
      el.style.transition = "";
      landFly(el);
    };
  }

  function hide() {
    const el = document.getElementById("mc-island");
    if (!el) return;
    /* 手机上岛挂在屏幕底部，收进导航栏那套飞行没有意义，改成缩到左下角 */
    if (window.matchMedia && window.matchMedia("(max-width: 768px)").matches) {
      collapseMobile();
      return;
    }
    const m = navMetrics();
    if (!m) return;
    if (el.classList.contains("docking") || el.classList.contains("docked")) return;
    const seq = ++animSeq;
    const pop = el.querySelector(".meter-pop");
    if (pop) pop.classList.remove("open");
    el.classList.remove("pop-open");
    const r = el.getBoundingClientRect();
    boxW = r.width;
    boxH = r.height;

    el.style.transition = "none";
    freezeBox(el, r.left, r.top, r.width, r.height);
    el.classList.add("docking");              // 内容淡出、多余部分先夹掉
    fly(el, (state.anim ? DOCK_MS : 1) + 160);

    /* 一步到位：边飞边收。往导航栏去的同时，左右两边一路夹、上下贴边、圆角收到半径一半，
       落到品牌名右边那一刻正好是一颗正圆；四个页面选项也在这段时间同步往右让位 */
    const instant = !state.anim;             // 动画关了就一步到位，不留过渡
    const anim = el.animate([
      { left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px", borderRadius: "27px" },
      { left: m.left + "px", top: m.top + "px", width: m.size + "px", height: m.size + "px", borderRadius: (m.size / 2) + "px" }
    ], { duration: instant ? 1 : DOCK_MS, easing: instant ? "linear" : NAV_EASE, fill: "both" });

    /* 让位跟飞行同时起步、同时收尾：同一条缓动、同样时长，
       圆落定的那一刻四个页面也正好移完，不会“页面早早就到了、圆还在飞” */
    shiftNav(true, instant ? 1 : DOCK_MS);
    // 变形一开始三条杠就跟着浮出来，跟内容淡出接上
    if (instant) el.classList.add("bars-on");
    else setTimeout(() => { if (seq === animSeq) el.classList.add("bars-on"); }, Math.round(DOCK_MS * .25));

    const finishDock = () => {
      if (seq !== animSeq) return;
      anim.cancel();
      el.classList.add("docked");
      el.classList.remove("docking");
      placeDock();                            // 落到导航条正中，各页面高度一致
      watchDock();                            // 从此盯着，别让它自己又展开
      landFly(el);                            // 落地就把玻璃补回来
    };
    anim.onfinish = finishDock;
    // 兜底：万一动画回调没来（切标签页、掉帧），到点也把状态收干净
    setTimeout(() => { if (seq === animSeq && !el.classList.contains("docked")) finishDock(); }, (instant ? 1 : DOCK_MS) + 80);
    // 不再记住收起状态：每次打开都是展开的
  }

  function show() {
    const el = document.getElementById("mc-island");
    if (!el) return;
    if (el.classList.contains("collapsed")) {      // 手机上那颗圆：点一下摊回胶囊
      expandMobile();
      return;
    }
    if (!el.classList.contains("docked")) return;
    const seq = ++animSeq;
    el.classList.remove("docked", "bars-on");   // 三条杠跟着一起退，内容随后浮回来
    if (dockWatch) { clearInterval(dockWatch); dockWatch = null; }
    const instant = !state.anim;
    shiftNav(false, instant ? 1 : UNDOCK_MS);   // 页面选项跟岛同时启程、同时回位

    const cur = el.getBoundingClientRect();      // 现在这颗圆在导航里的位置
    const vw = document.documentElement.clientWidth;
    const centerL = Math.max(12, Math.round((vw - boxW) / 2));
    el.style.transition = "none";
    el.style.transform = "none";
    fly(el, (state.anim ? UNDOCK_MS : 1) + 160);

    /* 反过来也是一步：一边从导航栏飞回页面中间，一边就摊开成胶囊 */
    const anim = el.animate([
      { left: cur.left + "px", top: cur.top + "px", width: cur.width + "px", height: cur.height + "px", borderRadius: (cur.width / 2) + "px" },
      { left: centerL + "px", top: "68px", width: boxW + "px", height: boxH + "px", borderRadius: "27px" }
    ], { duration: instant ? 1 : UNDOCK_MS, easing: instant ? "linear" : NAV_EASE, fill: "both" });

    const finishShow = () => {
      if (seq !== animSeq) return;
      anim.cancel();
      el.style.transition = "none";
      el.style.left = "";
      el.style.top = "";
      el.style.width = "";
      el.style.height = "";
      el.style.borderRadius = "";
      el.style.transform = "";                // 回到 CSS 的居中写法（left:50% + translateX）
      landFly(el);                            // 摊回胶囊，玻璃立刻补回来
      setTimeout(() => { if (seq === animSeq) el.style.transition = ""; }, 40);
    };
    anim.onfinish = finishShow;
    setTimeout(finishShow, instant ? 1 : UNDOCK_MS + 80);
  }


  /* ---------------- 渲染 ---------------- */
  function render() {
    const el = document.getElementById("mc-island");
    if (!el) return;
    el.querySelector(".num").textContent = state.bpm;
    el.querySelector(".m-text").textContent = state.meter;
  }

  let bumpTimer = null;
  let lastBump = 0;
  function bump() {
    const el = document.getElementById("mc-island");
    if (!el || !state.anim) return;
    // 长按连发时不闪不跳：数字只安静地滚动，否则 26ms 一次动画会糊成一片
    if (holding) return;
    // 两次动画之间至少隔 200ms，快速点击也不会连闪
    const now = Date.now();
    if (now - lastBump < 200) return;
    lastBump = now;
    const bpmEl = el.querySelector(".bpm");
    // 每次都要重新起一次动画：只加 class 不动，长按连发时数字会“卡住不跳”
    bpmEl.classList.remove("bump");
    void bpmEl.offsetWidth;
    bpmEl.classList.add("bump");
    clearTimeout(bumpTimer);
    bumpTimer = setTimeout(() => bpmEl.classList.remove("bump"), 220);
  }

  /* ---------------- 对外设置 ---------------- */
  function setBpm(v, silent) {
    v = clamp(Math.round(v), MIN_BPM, MAX_BPM);
    if (v === state.bpm) return state.bpm;
    state.bpm = v;
    /* silent 是引擎在跟随谱面时推上来的临时速度，只显示、不落盘：
       存盘的永远是你自己手调的那个值，翻页回来还是它。 */
    if (!silent) localStorage.setItem(LS.bpm, String(v));
    render();
    bump();
    if (!silent) bpmSubs.forEach((cb) => cb(v));
    return v;
  }

  function setMeter(m, silent) {
    if (!METERS.includes(m)) return state.meter;
    state.meter = m;
    if (!silent) localStorage.setItem(LS.meter, m);
    render();
    if (!silent) meterSubs.forEach((cb) => cb(m));
    return m;
  }

  function applyGlass() {
    const el = document.getElementById("mc-island");
    const kind = ["none", "frosted", "liquid"].includes(state.glass) ? state.glass : "liquid";
    document.documentElement.setAttribute("data-glass", kind);
    /* 动画总开关：关掉就全站瞬间切换，CSS 过渡和岛的飞行一律不演 */
    document.documentElement.setAttribute("data-anim", state.anim ? "on" : "off");
    if (!el) return;
    el.classList.remove("glass-none", "glass-frosted", "glass-liquid");
    el.classList.add("glass-" + kind);
    el.classList.toggle("anim-on", state.anim);
  }

  function setGlass(kind) {
    state.glass = kind;
    localStorage.setItem(LS.glass, kind);
    applyGlass();
  }

  function setAnim(on) {
    state.anim = !!on;
    localStorage.setItem(LS.anim, on ? "on" : "off");
    applyGlass();
  }

  function setRunning(on) {
    const el = document.getElementById("mc-island");
    if (el) el.classList.toggle("running", !!on);
  }

  function setPlaying(on) {
    state.playing = !!on;
    const el = document.getElementById("mc-island");
    if (!el) return;
    el.classList.toggle("playing", state.playing);
    const play = el.querySelector(".ico-play");
    const pause = el.querySelector(".ico-pause");
    if (play && pause) {
      play.style.display = state.playing ? "none" : "";
      pause.style.display = state.playing ? "" : "none";
    }
  }

  function setMeasure(text) {
    const el = document.getElementById("mc-island");
    if (!el) return;
    let tag = el.querySelector(".measure-tag");
    if (!text) {
      if (tag) tag.remove();
      return;
    }
    if (!tag) {
      tag = document.createElement("div");
      tag.className = "measure-tag chip";
      tag.style.cssText = "font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(255,255,255,.6)";
      el.insertBefore(tag, el.querySelector(".gear"));
    }
    tag.textContent = text;
  }

  /* ---------------- 全局节拍器：非节拍器页也能直接点响 ---------------- */
  function bootMetronome() {
    if (document.body.dataset.page === "metronome") return; // 那一页有自己的引擎
    if (!window.MC || !window.MC.createMetronome) return;
    const m = window.MC.createMetronome({});
    const get = (k, d) => localStorage.getItem(k) || d;
    m.state.sound = get("mc.sound", "on") !== "off";
    m.state.accent = get("mc.accent", "on") !== "off";
    m.state.accentSound = get("mc.accentSound", "wood");
    m.state.weakSound = get("mc.weakSound", "beep");
    const raw = localStorage.getItem("mc.volume");
    const vol = raw === null ? 0.8 : (parseFloat(raw) > 1 ? parseFloat(raw) / 100 : parseFloat(raw));
    m.setVolume(vol);
    m.setBpm(state.bpm);
    m.setMeter(state.meter);

    bpmSubs.push((v) => m.setBpm(v));
    meterSubs.push((x) => m.setMeter(x));
    playSubs.push(() => {
      m.toggle();
      setPlaying(m.running);
      setRunning(m.running);
    });
    window.addEventListener("mc-sound-change", (e) => {
      const d = e.detail || {};
      m.state.sound = d.sound;
      m.state.accent = d.accent;
      m.state.accentSound = d.accentSound;
      m.state.weakSound = d.weakSound;
      m.setVolume(d.volume);
    });
  }

  /* ---------------- 初始化 ---------------- */
  function boot() {
    /* 全站皮肤先刷一遍：玻璃档位 + 动画总开关写在 <html> 上，
       账号页虽然不挂岛，也一样要吃这两个设置，不然它永远停在 HTML 里写死的 liquid/on */
    applyGlass();
    /* 账号页（登录 / 注册）不需要节拍器那套，直接不挂岛；
       页面写 <body data-island="off"> 就能关掉 */
    if (document.body && document.body.getAttribute("data-island") === "off") return;
    injectFilter();
    build();
    bootMetronome();
    window.addEventListener("resize", () => {
      if (dockWatch) placeDock();
      /* 收成圆之后位置是内联像素值，转屏/改窗口大小时得重新贴回左下角 */
      const el = document.getElementById("mc-island");
      if (el && el.classList.contains("collapsed") && isMobile()) {
        const c = mobileCorner();
        el.style.left = c.left + "px";
        el.style.top = c.top + "px";
        el.style.width = c.size + "px";
        el.style.height = c.size + "px";
        el.style.borderRadius = (c.size / 2) + "px";
      }
    });
    /* 收起成圆之后，页面从它下面滑过时让投影散开一层，
       看着才像“浮”在内容上面，而不是贴死在屏幕上；
       展开时反过来压淡一点，别把正文压住。两件事合到一个监听里，
       再用 rAF 每帧最多算一次 —— 以前是两条 scroll 各查一遍 DOM。 */
    let glowTimer = null, yieldTimer = null, lastY = window.scrollY, scrollTick = false;
    window.addEventListener("scroll", () => {
      if (scrollTick) return;
      scrollTick = true;
      requestAnimationFrame(() => {
        scrollTick = false;
        const y = window.scrollY;
        if (Math.abs(y - lastY) < 6) return;   // 回弹、地址栏伸缩那种几像素的抖动，不算滚动
        lastY = y;
        const el = document.getElementById("mc-island");
        if (!el) return;
        if (el.classList.contains("collapsed")) {
          el.classList.add("float-glow");
          clearTimeout(glowTimer);
          glowTimer = setTimeout(() => el.classList.remove("float-glow"), 700);
        } else {
          document.body.classList.add("mc-scrolling");
          clearTimeout(yieldTimer);
          yieldTimer = setTimeout(() => document.body.classList.remove("mc-scrolling"), 600);
        }
      });
    }, { passive: true });
    document.documentElement.classList.add("mc-island-ready");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  window.MC = window.MC || {};
  window.MC.island = {
    sid: SID,
    getBpm: () => state.bpm,
    setBpm,
    getMeter: () => state.meter,
    setMeter,
    setRunning,
    setPlaying,
    onPlay: (cb) => playSubs.push(cb),
    getPlaying: () => state.playing,
    setMeasure,
    hide,
    show,
    setGlass,
    setAnim,
    getGlass: () => state.glass,
    getAnim: () => state.anim,
    onBpm: (cb) => bpmSubs.push(cb),
    onMeter: (cb) => meterSubs.push(cb),
  };
})();











