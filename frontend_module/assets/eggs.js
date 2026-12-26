/* ============================================================
   MaestroCore · 四个彩蛋
   1) 今日运势（右侧悬浮按钮）
   2) 愚人节躲避按钮（4/1，或 force 变量）
   3) 极客暗号（控制台 MaestroCoreUnlock()）
   4) 乐理恶作剧（设置页角落连点 5 次）
   解锁一律走服务端 /api/egg，落盘到 var/users.json，刷新不丢。
   ============================================================ */
(function () {
  "use strict";
  const MC = (window.MC = window.MC || {});

  /* ---------------- 小工具：自己的 toast，不依赖 app.js 内部实现 ---------------- */
  function toast(msg) {
    let el = document.getElementById("mc-egg-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "mc-egg-toast";
      el.style.cssText = [
        "position:fixed", "left:50%", "bottom:26px", "transform:translateX(-50%) translateY(10px)",
        "z-index:960", "padding:9px 16px", "border-radius:999px", "font-size:12.5px",
        "background:rgba(255,255,255,.92)", "color:#1F2328", "border:1px solid rgba(255,255,255,.9)",
        "box-shadow:0 10px 26px rgba(70,90,150,.18)", "opacity:0",
        "transition:opacity .2s, transform .26s cubic-bezier(.2,1.4,.35,1)", "pointer-events:none",
        "max-width:80vw", "text-align:center",
      ].join(";");
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.opacity = "1";
    el.style.transform = "translateX(-50%) translateY(0)";
    clearTimeout(el._t);
    el._t = setTimeout(() => {
      el.style.opacity = "0";
      el.style.transform = "translateX(-50%) translateY(10px)";
    }, 2600);
  }

  /* 隐藏主题解锁：全屏亮一下 + 一张主题色的解锁卡（动画可关，但提示永远在） */
  const CELE_ACCENT = {
    "极光": "#10B981",
    "鎏金": "#C08A10",
    "愚人节限定": "#FF4D8D",
    "极客绿": "#00FF66",
    "癫狂升降号": "#FF2FD0",
    "流光": "#8B5CF6",
  };
  let celeTimer = null;
  function celebrate(names) {
    const list = Array.isArray(names) ? names.filter(Boolean) : [names].filter(Boolean);
    if (!list.length) return;
    const first = list[0];
    let layer = document.getElementById("mc-celebrate");
    if (layer) layer.remove();
    layer = document.createElement("div");
    layer.id = "mc-celebrate";
    layer.className = "mc-celebrate";
    layer.style.setProperty("--cele", CELE_ACCENT[first] || "var(--mc-accent)");
    layer.innerHTML =
      '<div class="mc-cele-card">' +
        '<span class="mc-cele-ray"></span>' +
        '<span class="mc-cele-kicker">HIDDEN THEME UNLOCKED</span>' +
        '<strong class="mc-cele-name"></strong>' +
        '<span class="mc-cele-sub">已写进你的账号，刷新、换设备都还在</span>' +
        '<button class="mc-cele-btn" type="button">去换上</button>' +
      "</div>";
    layer.querySelector(".mc-cele-name").textContent = first;
    if (list.length > 1) layer.querySelector(".mc-cele-sub").textContent = "还顺手解锁了：" + list.slice(1).join("、");
    document.body.appendChild(layer);
    const close = () => {
      if (!layer || !layer.parentNode) return;
      clearTimeout(celeTimer);
      layer.classList.add("out");
      setTimeout(() => layer.remove(), 340);
    };
    layer.querySelector(".mc-cele-btn").addEventListener("click", close);
    layer.addEventListener("click", (e) => { if (e.target === layer) close(); });
    celeTimer = setTimeout(close, 4200);
  }

  /* 统一的解锁请求：登录了才会真的存进 users.json */
  async function unlock(event, extra) {
    if (window.MC_PREVIEW) return [];
    try {
      const r = await MC.post("/api/egg", { event: event, extra: extra || {} });
      const got = (r && (r.gained || r.unlockedList)) || [];
      if (got.length) {
        celebrate(got);
        if (MC.applyTheme) await MC.applyTheme();
      }
      return got;
    } catch (err) {
      toast("彩蛋没存上，先登录再说");
      return [];
    }
  }

  /* ============================================================
     彩蛋一：今日运势
     ============================================================ */
  function buildFortune() {
    if (document.querySelector(".mc-fortune")) return;
    // 账号 / 录制页不挂运势球：那两页是纯功能区，多一个球只剩碍事
    if (/account|record/.test(location.pathname)) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mc-fortune";
    btn.title = "今日运势";
    btn.setAttribute("aria-label", "今日运势");
    btn.textContent = "🔮";
    document.body.appendChild(btn);

    const mask = document.createElement("div");
    mask.className = "mc-fortune-mask";
    mask.innerHTML =
      '<div class="mc-fortune-card">' +
      '<div class="mc-fortune-num" id="mc-fortune-num">--</div>' +
      '<p class="mc-fortune-text" id="mc-fortune-text"></p>' +
      '<button class="mc-fortune-close" type="button">收起来</button>' +
      "</div>";
    document.body.appendChild(mask);

    const card = mask.querySelector(".mc-fortune-card");
    const numEl = mask.querySelector("#mc-fortune-num");
    const txtEl = mask.querySelector("#mc-fortune-text");

    function close() {
      card.classList.remove("in");
      card.classList.add("out");
      mask.classList.remove("on");
    }
    mask.addEventListener("click", (e) => { if (e.target === mask) close(); });
    mask.querySelector(".mc-fortune-close").onclick = close;

    /* ---------- 5 分及以下才出现的「附加使用条款」（PCL 那套的仿制） ---------- */
    function dayKey() {
      const d = new Date();
      return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
    }
    function termsAgreed() {
      try { return localStorage.getItem("mc.fortune0") === dayKey(); } catch (e) { return false; }
    }
    let termsMask = null;
    function buildTerms(onAgree) {
      if (!termsMask) {
        termsMask = document.createElement("div");
        termsMask.className = "mc-terms-mask";
        termsMask.innerHTML =
          '<div class="mc-terms-card">' +
          '<div class="mc-terms-title">今日运势 · 附加使用条款</div>' +
          '<div class="mc-terms-body">在查看结果前，请先同意以下附加使用条款：' +
          "<ol>" +
          "<li>我已知晓并了解 MaestroCore 的今日运势功能完全没有任何 Bug。</li>" +
          "<li>MaestroCore 不对使用本功能所间接造成的一切财产损失（砸电脑、摔手机、砸琴、撕谱、退团、把节拍器摔了）等负责。</li>" +
          "</ol></div>" +
          '<div class="mc-terms-actions">' +
          '<button type="button" class="ok">同意并查看结果</button>' +
          '<button type="button" class="no">再见</button>' +
          "</div></div>";
        document.body.appendChild(termsMask);
        termsMask.addEventListener("click", (e) => {
          if (e.target === termsMask) closeTerms();
        });
      }
      function closeTerms() {
        const tc = termsMask.querySelector(".mc-terms-card");
        tc.classList.remove("in");
        tc.classList.add("out");
        termsMask.classList.remove("on");
      }
      termsMask.querySelector(".ok").onclick = () => {
        try { localStorage.setItem("mc.fortune0", dayKey()); } catch (e) { /* 存不了就每次弹，无所谓 */ }
        closeTerms();
        onAgree();
      };
      termsMask.querySelector(".no").onclick = () => closeTerms();
      termsMask.classList.add("on");
      const tc = termsMask.querySelector(".mc-terms-card");
      tc.classList.remove("out");
      tc.classList.remove("in");
      void tc.offsetWidth;
      tc.classList.add("in");
    }

    /* 点开直接是最终数字：以前是从 0 滚上去的，机器一卡就停在中间那个数上，
       看着像“乱滚”，还容易让人以为抽到个 0。现在不做滚动，只做一次入场。 */
    async function showResult(n, r) {
      numEl.textContent = String(n);
      // 低分（5 分及以下）用红字；0 分再深一档，跟 PCL 那种“今天别开电脑”一个意思
      numEl.classList.toggle("zero", n <= 5);
      numEl.classList.toggle("nul", n === 0);
      txtEl.textContent = r.text || "";
      card.style.borderColor = "";     // 上一次抽到 100 的金边别留到下一次
      mask.classList.add("on");
      // 卡片入场：每次打开都重新播，不能靠元素自带的动画（它一直在 display:none）
      card.classList.remove("out");
      card.classList.remove("in");
      void card.offsetWidth;
      card.classList.add("in");
      if (r.tier === "legend") {
        const flash = document.createElement("div");
        flash.className = "mc-gold-flash";
        document.body.appendChild(flash);
        setTimeout(() => flash.remove(), 2100);
        card.style.borderColor = "rgba(230,184,60,.65)";
        if (r.unlocked && r.unlocked.length) {
          celebrate(r.unlocked);
          if (MC.applyTheme) await MC.applyTheme();
        }
      }
    }

    btn.onclick = async () => {
      if (window.MC_PREVIEW) {
        toast("离线预览没有运势，正式服务里才有");
        return;
      }
      try {
        const r = await MC.get("/api/fortune");
        // 界面上的数只允许 0~100；服务端没给数就报错，别兜底成 0 让人以为抽到极黑
        let n = Math.round(Number(r.n));
        if (!isFinite(n)) { toast("运势数据不对，稍后再试"); return; }
        n = Math.max(0, Math.min(100, n));
        // 5 分及以下（含 5）才签这份条款；同一天同意过一次就不再弹
        if (n <= 5 && !termsAgreed()) { buildTerms(() => { showResult(n, r); }); return; }
        showResult(n, r);
      } catch (err) {
        toast("运势算不出来：" + (err.message || "服务没响"));
      }
    };
  }

  /* ============================================================
     彩蛋二：愚人节躲避按钮
     ============================================================ */
  function aprilActive() {
    if (window.MC_FORCE_APRIL_FOOLS) return true;          // 控制台：MC_FORCE_APRIL_FOOLS = 1
    try {
      if (localStorage.getItem("mc.forceApril") === "1") return true;
      if (new URLSearchParams(location.search).get("april") === "1") return true;
    } catch (_) {}
    const d = new Date();
    return d.getMonth() === 3 && d.getDate() === 1;   // 4 月 1 日
  }

  function buildApril() {
    const run = document.getElementById("run");
    if (!run || !aprilActive() || run.dataset.mcFlee) return;
    run.dataset.mcFlee = "1";

    const SAFE = 150;                 // 鼠标离按钮中心这么近就一定跑
    const SPEED_MAX = 3200;           // px/s，够快但不至于一帧飞没影
    const originParent = run.parentNode;
    const originNext = run.nextSibling;
    const originalStyle = run.getAttribute("style") || "";
    const startRect = run.getBoundingClientRect();

    let pos = { x: startRect.left, y: startRect.top };
    let vel = { x: 0, y: 0 };
    let raf = 0;
    let lastT = 0;
    let active = true;
    let flag = null;
    let flagTimer = 0;
    let leaving = false;

    const mouse = {
      x: -9999, y: -9999,
      vx: 0, vy: 0, last: 0, seen: false,
    };

    // 直接把按钮挂到 body：卡片上有动画/滤镜，fixed 会被祖先“关”在卡片里
    document.body.appendChild(run);
    run.classList.add("mc-fleeing");
    run.style.position = "fixed";
    run.style.left = "0";
    run.style.top = "0";
    run.style.margin = "0";
    run.style.width = startRect.width + "px";
    run.style.height = startRect.height + "px";
    run.style.zIndex = "930";
    run.style.transform = "translate3d(" + pos.x + "px, " + pos.y + "px, 0)";
    if (getComputedStyle(run).boxSizing !== "border-box") run.style.boxSizing = "border-box";

    function wrapAxis(v, size, world) {
      // 完全出了右边就从左边重新进来，出了上边就从下边回来；速度不砍，穿墙是连着的
      if (v > world) return -size;
      if (v + size < 0) return world;
      return v;
    }

    function scheduleFlag() {
      if (flag || flagTimer || !active) return;
      flagTimer = setTimeout(showFlag, 1200);
    }

    function step(t) {
      if (!active) return;
      if (!lastT) lastT = t;
      const dt = Math.min(0.034, Math.max(0.008, (t - lastT) / 1000));
      lastT = t;

      const w = run.offsetWidth || startRect.width;
      const h = run.offsetHeight || startRect.height;
      const worldW = window.innerWidth;
      const worldH = window.innerHeight;
      const cx = pos.x + w / 2;
      const cy = pos.y + h / 2;

      // 预判鼠标 120ms 后的位置：手越快，按钮提前跑得越远
      const lead = mouse.seen ? 0.12 : 0;
      const px = mouse.x + Math.max(-1400, Math.min(1400, mouse.vx)) * lead;
      const py = mouse.y + Math.max(-1400, Math.min(1400, mouse.vy)) * lead;

      let dx = cx - px;
      let dy = cy - py;
      const dist = Math.hypot(dx, dy);

      if (dist < SAFE + 80) scheduleFlag();

      if (dist < SAFE) {
        let nx, ny;
        if (dist < 2) {
          // 鼠标正好压在中心：顺着鼠标运动方向的垂直方向滑出去
          const mv = Math.hypot(mouse.vx, mouse.vy);
          if (mv > 20) {
            nx = -mouse.vy / mv;
            ny = mouse.vx / mv;
          } else {
            nx = -0.7071;
            ny = -0.7071;
          }
        } else {
          nx = dx / dist;
          ny = dy / dist;
        }

        const urgency = (SAFE - dist) / SAFE;          // 越近推得越狠
        const accel = 8500 + 15000 * urgency;
        vel.x += nx * accel * dt;
        vel.y += ny * accel * dt;

        // 鼠标斜着切过来时，加一点切向力，像泥鳅一样从手边滑开
        const tx = -ny;
        const ty = nx;
        const cross = mouse.vx * ny - mouse.vy * nx;
        const slip = Math.max(-1, Math.min(1, cross / 900));
        vel.x += tx * slip * 2600 * dt * urgency;
        vel.y += ty * slip * 2600 * dt * urgency;
      }

      // 帧率无关的阻尼：60fps 下每帧掉 10%，停得自然，不会硬刹
      const drag = Math.pow(0.002, dt);
      vel.x *= drag;
      vel.y *= drag;

      const speed = Math.hypot(vel.x, vel.y);
      if (speed > SPEED_MAX) {
        vel.x = vel.x / speed * SPEED_MAX;
        vel.y = vel.y / speed * SPEED_MAX;
      }

      pos.x += vel.x * dt;
      pos.y += vel.y * dt;

      // 全屏无限卷轴：完全从右边出去，下一帧从左边钻回来
      pos.x = wrapAxis(pos.x, w, worldW);
      pos.y = wrapAxis(pos.y, h, worldH);

      run.style.transform = "translate3d(" + pos.x + "px, " + pos.y + "px, 0)";
      raf = requestAnimationFrame(step);
    }

    function showFlag() {
      flagTimer = 0;
      if (flag || !active) return;
      flag = document.createElement("button");
      flag.type = "button";
      flag.className = "mc-white-flag on";
      flag.setAttribute("aria-label", "我投降，把按钮放回去");
      flag.innerHTML =
        '<svg viewBox="0 0 24 24" aria-hidden="true">' +
        '<path d="M5 3v18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' +
        '<path d="M6 4.5h12.5l-2.4 4.2 2.4 4.2H6z" fill="currentColor"/>' +
        '</svg><span>我投降，按钮还你</span>';
      document.body.appendChild(flag);
      flag.addEventListener("click", () => {
        cleanup();
        toast("行吧，按钮回来了（但今天还没过完）");
      }, { once: true });
    }

    function cleanup() {
      if (!active) return;
      active = false;
      leaving = true;

      // 关键：白旗一按就把监听器全部摘掉，之后鼠标怎么动都不会再触发
      document.removeEventListener("mousemove", onMove);
      window.removeEventListener("resize", onResize);
      run.removeEventListener("click", onRunClick, true);

      cancelAnimationFrame(raf);
      raf = 0;
      clearTimeout(flagTimer);
      flagTimer = 0;
      if (flag) { flag.remove(); flag = null; }

      run.classList.remove("mc-fleeing");
      run.style.cssText = originalStyle;       // 连同 inline 的 flex/height/padding 一起还原
      if (originParent) {
        const before = originNext && originNext.parentNode === originParent ? originNext : null;
        originParent.insertBefore(run, before);
      }
      run.dataset.mcFlee = "2";                // 本次页面不再重建愚人节逻辑
      run.blur();
    }

    function onMove(e) {
      if (!active) return;
      const now = performance.now();
      if (mouse.seen && mouse.last) {
        const delta = Math.max(0.008, (now - mouse.last) / 1000);
        const rawX = (e.clientX - mouse.x) / delta;
        const rawY = (e.clientY - mouse.y) / delta;
        // 平滑一下，避免一帧抖动让预测方向乱跳
        mouse.vx = mouse.vx * 0.72 + Math.max(-1400, Math.min(1400, rawX)) * 0.28;
        mouse.vy = mouse.vy * 0.72 + Math.max(-1400, Math.min(1400, rawY)) * 0.28;
      }
      mouse.x = e.clientX;
      mouse.y = e.clientY;
      mouse.last = now;
      mouse.seen = true;
    }

    function onResize() {
      const w = run.offsetWidth || startRect.width;
      const h = run.offsetHeight || startRect.height;
      pos.x = wrapAxis(pos.x, w, window.innerWidth);
      pos.y = wrapAxis(pos.y, h, window.innerHeight);
    }

    function onRunClick(e) {
      if (!active || leaving) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      cleanup();
      unlock("april_catch").then((got) => {
        if (!got.length) toast("抓到了，但没登录，没存上");
      }).catch(() => toast("抓到了，但解锁没存上"));
    }

    document.addEventListener("mousemove", onMove, { passive: true });
    window.addEventListener("resize", onResize);
    run.addEventListener("click", onRunClick, true);
    raf = requestAnimationFrame(step);
  }

  /* ============================================================
     彩蛋三：极客暗号（控制台 MaestroCoreUnlock()）
     ============================================================ */
  function buildGeek() {
    window.MaestroCoreUnlock = async function () {
      const got = await unlock("geek_code");
      if (got.length) {
        console.log("%c✓ 极客绿 已解锁", "color:#17B36B;font-weight:700");
      } else {
        console.log("%c没存上：先在页面登录账号", "color:#D9534F");
      }
      return got;
    };
    try {
      console.log(
        "%cMaestroCore",
        "font-size:16px;font-weight:800;background:linear-gradient(90deg,#0E9A59,#6fd0ff);" +
        "-webkit-background-clip:text;color:transparent"
      );
      console.log("%c这里是开发者的地盘。想试试暗号？自己找。", "color:#7A8088");
    } catch (_) {}
  }

  /* ============================================================
     彩蛋四：乐理恶作剧（设置页左下角透明热区连点 5 次）
     右下角是账号 chip，别跟它抢地方
     ============================================================ */
  function buildCorner() {
    if (!/settings\.html/i.test(location.pathname)) return;
    if (document.querySelector(".mc-egg-corner")) return;
    const spot = document.createElement("div");
    spot.className = "mc-egg-corner";
    spot.title = "";
    spot.style.cssText = [
      "position:fixed", "left:10px", "bottom:10px", "width:34px", "height:34px",
      "z-index:880", "cursor:default", "opacity:.06",
      "background:radial-gradient(circle at 50% 50%, var(--mc-accent) 0%, transparent 70%)",
      "border-radius:50%", "transition:opacity .2s",
    ].join(";");
    document.body.appendChild(spot);

    let taps = 0, timer = 0;
    spot.addEventListener("click", () => {
      taps += 1;
      clearTimeout(timer);
      timer = setTimeout(() => { taps = 0; }, 3500);       // 手停 3.5 秒就当没点
      spot.style.opacity = (0.06 + taps * 0.16).toFixed(2); // 自己也不知道点了几次？给点反馈
      if (taps >= 5) {
        taps = 0;
        spot.style.opacity = "0";
        unlock("settings_corner");
      }
    });
  }

  /* ============================================================
     主题特效层：极客绿的数字雨、癫狂升降号乱飞的升降号
     图层常驻，但只有对应主题的 CSS 才把它放出来，切别的主题就 display:none
     ============================================================ */
  function buildFx() {
    if (!document.querySelector(".mc-rain")) {
      const rain = document.createElement("div");
      rain.className = "mc-rain";
      rain.setAttribute("aria-hidden", "true");
      const cols = 14;
      for (let i = 0; i < cols; i++) {
        const c = document.createElement("span");
        c.className = "mc-rain-col";
        const len = 24 + Math.floor(Math.random() * 34);
        let s = "";
        for (let j = 0; j < len; j++) s += Math.random() < 0.5 ? "0" : "1";
        c.textContent = s;
        c.style.left = (i / cols * 100 + Math.random() * 3).toFixed(2) + "%";
        c.style.animationDuration = (9 + Math.random() * 7).toFixed(2) + "s";
        c.style.animationDelay = "-" + (Math.random() * 12).toFixed(2) + "s";
        c.style.opacity = (0.10 + Math.random() * 0.22).toFixed(2);
        rain.appendChild(c);
      }
      document.body.appendChild(rain);
    }

    if (!document.querySelector(".mc-glyphs")) {
      const layer = document.createElement("div");
      layer.className = "mc-glyphs";
      layer.setAttribute("aria-hidden", "true");
      const glyphs = ["♯", "♭", "♮", "♩", "♪", "♫", "𝄞"];
      for (let i = 0; i < 16; i++) {
        const g = document.createElement("span");
        g.className = "mc-glyph";
        g.textContent = glyphs[Math.floor(Math.random() * glyphs.length)];
        g.style.left = (4 + Math.random() * 90).toFixed(1) + "%";
        g.style.top = (6 + Math.random() * 86).toFixed(1) + "%";
        g.style.fontSize = (18 + Math.random() * 26).toFixed(0) + "px";
        g.style.animationDuration = (3.2 + Math.random() * 3.6).toFixed(2) + "s";
        g.style.animationDelay = "-" + (Math.random() * 5).toFixed(2) + "s";
        layer.appendChild(g);
      }
      document.body.appendChild(layer);
    }
  }

  function boot() {
    buildFortune();
    buildApril();
    buildGeek();
    buildCorner();
    buildFx();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
