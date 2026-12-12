/* MaestroCore 网页版节拍器引擎（Web Audio API，不依赖任何库）
 *
 * 为什么不用 setInterval 直接发声：浏览器定时器会被卡顿，节奏会抖。
 * 这里用「预排」——每 25ms 看一眼未来 120ms，把拍点提前排进音频时钟，
 * 声音就稳了，跟专业节拍器一个思路。
 *
 * 对外：
 *   const m = MC.createMetronome({ onBeat, onSegment })
 *   m.start() / m.pause() / m.resume() / m.stop()
 *   m.setBpm(n) / m.setMeter('4/4') / m.tap()
 *   m.loadPlan(plan)          plan: [{start_measure,end_measure,bpm,beats,beat_type}]
 *   m.follow = true           跟随谱面：到段末自动换速度/拍号
 */
(function () {
  "use strict";

  const MC = (window.MC = window.MC || {});
  const MIN_BPM = 40, MAX_BPM = 208;

  const SOUNDS = {
    wood: { type: "square", freq: 900, dur: 0.045, gain: 0.9, lp: 2600 },   // 木鱼感：方波短促
    beep: { type: "sine", freq: 1180, dur: 0.075, gain: 0.85 },             // 电子滴
    mech: { type: "triangle", freq: 520, dur: 0.03, gain: 0.95, lp: 4200 }, // 机械咔哒
    strings: { type: "triangle", freq: 660, dur: 0.11, gain: 0.8 },         // 拨弦感
  };

  function parseMeter(text) {
    const m = /^(\d+)\/(\d+)$/.exec((text || "4/4").trim());
    if (!m) return { beats: 4, beatType: 4 };
    return { beats: parseInt(m[1], 10) || 4, beatType: parseInt(m[2], 10) || 4 };
  }

  MC.createMetronome = function (opts) {
    const options = opts || {};
    const state = {
      bpm: 100,
      beats: 4,
      beatType: 4,
      volume: 0.8,
      sound: true,
      accent: true,
      accentSound: "wood",
      weakSound: "beep",
      follow: false,
      plan: [],
      planIndex: 0,
      measure: 1,
      beatInBar: 0,
      running: false,
      paused: false,
      meterMap: {},     // 变拍表：{小节号: {beats, beatType}}
      fermata: {},      // 无限延长：{小节号: 多加几拍}
    };

    let ctx = null, master = null, timer = null;
    let nextNoteTime = 0;
    let beatSerial = 0;
    /* 已经画到屏幕上的拍序号：视觉回调靠它去重，
       迟到的老拍不会再盖掉新拍，也不会被一刀切成“全不画” */
    let firedSerial = -1;
    /* 个别手机浏览器 / 省电模式下，AudioContext.currentTime 会“睡着”不往前走：
       引擎按它算下一拍，结果永远只排得出第一拍，声音一下、小圆点停在第一个不动。
       这里做个看门狗——连续几轮都发现它没动，就用系统时间给时钟补差，
       页面照常一拍一拍走；音频时钟后来恢复了，补差清掉，重新对齐。 */
    let clockSkew = 0;
    let lastRawTime = -1;
    let lastRealTime = 0;
    let stallTicks = 0;
    function audioNow() {
      if (!ctx) return 0;
      const raw = ctx.currentTime;
      const real = (typeof performance !== "undefined" ? performance.now() : Date.now()) / 1000;
      if (lastRealTime === 0) {
        lastRealTime = real;
        lastRawTime = raw;
        return raw;
      }
      const dt = real - lastRealTime;
      lastRealTime = real;
      if (Math.abs(raw - lastRawTime) < 0.0005) {
        stallTicks += 1;
      } else {
        stallTicks = 0;
        lastRawTime = raw;
        clockSkew = 0;          // 音频时钟活着：别再加补差，回到真时钟
      }
      if (stallTicks >= 3) clockSkew += dt;
      return raw + clockSkew;
    }
    /* 平时只往后排 120ms：够稳、又不会让暂停/改速有明显的延迟
       （120ms 就是常规的“预排窗口”）。 */
    const BASE_LOOKAHEAD = 0.12;
    let lookahead = BASE_LOOKAHEAD;
    const tickMs = 25;

    /* 岛上正在做收起/展开的形变时，主线程每帧都要重排一次，偶尔会抖 100～300ms。
       120ms 的窗口一被盖住，就会有一两拍被挤到下一拍的位置、听起来“变慢”。
       形变期间先把窗口临时撑到 550ms，形变一结束立刻收回去——这样抖得再厉害，
       那几拍也早就排进去了，节拍一点不少。 */
    const CUSHION_LOOKAHEAD = 0.55;
    let cushionTimer = null;
    window.addEventListener("mc-metro-cushion", (e) => {
      const ms = Math.max(200, Number(e.detail && e.detail.ms) || 0);
      lookahead = CUSHION_LOOKAHEAD;
      /* 立刻先排一轮：形变第一帧就可能把主线程占住，等 25ms 的定时器再排就晚了 */
      try {
        if (ctx && state.running && !state.paused) loop();
      } catch (_) { /* ignore */ }
      if (cushionTimer) clearTimeout(cushionTimer);
      cushionTimer = setTimeout(() => {
        lookahead = BASE_LOOKAHEAD;
        cushionTimer = null;
      }, ms + 160);
    });

    function ensureCtx() {
      if (ctx) return ctx;
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      master = ctx.createGain();
      master.gain.value = state.volume;
      master.connect(ctx.destination);
      return ctx;
    }

    /* 回到前台时立刻把上下文叫醒，并把下一拍重新对齐到现在——
       手机锁屏几分钟再解锁，节拍器不该先哑半秒、也不该一口气补响一串。 */
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      if (!state.running || state.paused || !ctx) return;
      try { if (ctx.state === "suspended") ctx.resume(); } catch (_) { /* ignore */ }
      nextNoteTime = audioNow() + 0.06;
    });

    /* ---------------- 发声 ---------------- */
    function scheduleClick(time, accent) {
      if (!state.sound) return;
      ensureCtx();
      const spec = SOUNDS[accent ? state.accentSound : state.weakSound] || SOUNDS.beep;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = spec.type;
      osc.frequency.value = accent ? spec.freq : spec.freq * 0.72;

      const peak = (accent ? 1.0 : 0.55) * spec.gain;
      gain.gain.setValueAtTime(0.0001, time);
      gain.gain.exponentialRampToValueAtTime(peak, time + 0.004);
      gain.gain.exponentialRampToValueAtTime(0.0001, time + spec.dur);

      let node = osc;
      if (spec.lp) {
        const lp = ctx.createBiquadFilter();
        lp.type = "lowpass";
        lp.frequency.value = spec.lp;
        osc.connect(lp);
        node = lp;
      }
      node.connect(gain);
      gain.connect(master);
      osc.start(time);
      osc.stop(time + spec.dur + 0.01);
    }

    /* ---------------- 排下一拍 ---------------- */
    function beatsFor(measure) {
      // 变拍表按小节给拍数；无限延长的小节额外多加几拍
      const extra = Number(state.fermata[measure] || 0);
      return Math.max(1, Number(state.beats) + (isFinite(extra) ? extra : 0));
    }

    function applyMeterFor(measure) {
      const m = state.meterMap[measure];
      if (!m) return;
      if (m.beats) state.beats = Number(m.beats);
      if (m.beatType) state.beatType = Number(m.beatType);
    }

    function scheduleBeat() {
      const interval = 60 / state.bpm;
      const accent = state.beatInBar === 0 && state.accent;

      // 视觉与回调：用音频时间换算成“差不多现在”，够用
      const when = nextNoteTime;
      const beatNo = state.beatInBar + 1;
      const measureNo = state.measure;
      const beatsNow = beatsFor(measureNo);
      const bpmNow = state.bpm;

      scheduleClick(when, accent);

      const delay = Math.max(0, (when - audioNow()) * 1000);
      /* 视觉回调的迟到处理，别用“晚了多少毫秒就丢”——那套太看设备脸色：
         音频设备延迟大一点、主线程卡一下，每一拍都能被判成迟到，结果声音照响、
         小圆点一个都不亮，看着就是“拍点卡死”。
         改成用拍序号判重：回调里只认“比已经画过的那一拍更新”的，
         卡顿恢复时积压的一串只会画最后一拍（不会突突突跳一串），
         正常节奏下每拍都画，一拍都不会丢。 */
      const mySerial = beatSerial;
      setTimeout(() => {
        if (mySerial <= firedSerial) return;
        firedSerial = mySerial;
        if (options.onBeat) options.onBeat({
          measure: measureNo, beat: beatNo, beats: beatsNow,
          bpm: bpmNow, beatType: state.beatType, accent,
          fermata: Number(state.fermata[measureNo] || 0),
        });
      }, delay);

      nextNoteTime += interval;
      beatSerial++;

      state.beatInBar++;
      if (state.beatInBar >= beatsNow) {
        state.beatInBar = 0;
        state.measure++;
        applyMeterFor(state.measure);
        advancePlan();
      }
    }

    function advancePlan() {
      if (!state.follow || !state.plan.length) return;
      const seg = state.plan[state.planIndex];
      const segEnd = Number(seg.end_measure || seg.start_measure);

      /* 段末判断要用「已经越过末小节」：state.measure 已经指向下一小节了，
         写成 >= 会让它在最后一小节刚开头就提前切段（听感上就是"到第 3 小节就 170 了"） */
      if (state.measure > segEnd && state.planIndex + 1 < state.plan.length) {
        state.planIndex++;
        applySegment();
        if (options.onSegment) {
          setTimeout(() => options.onSegment({
            index: state.planIndex, total: state.plan.length,
            segment: state.plan[state.planIndex], measure: state.measure,
          }), 0);
        }
      }
    }

    function applySegment() {
      const seg = state.plan[state.planIndex] || {};
      if (seg.bpm) state.bpm = clamp(Number(seg.bpm), MIN_BPM, MAX_BPM);
      if (seg.beats) state.beats = Number(seg.beats);
      if (seg.beat_type) state.beatType = Number(seg.beat_type);
      // 手填的变拍表优先：这一段里有变拍，就按变拍表的拍数走
      applyMeterFor(state.measure);
    }

    function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, Math.round(v))); }

    /* ---------------- 主循环 ---------------- */
    function loop() {
      if (!ctx) return;
      /* 手机锁屏、切到别的 App、接个电话，浏览器会把 AudioContext 挂起。
         以前回来之后照样有数拍、圆点也在走，就是没声音——得手动停一下再开。
         这里每轮顺手把挂起的上下文叫醒，回来自动接着响。 */
      if (state.running && !state.paused && ctx.state === "suspended") {
        try { ctx.resume(); } catch (_) { /* ignore */ }
      }
      const now = audioNow();
      /* 主线程被别的事按太久（比如岛在飞、页面在重排），已经错过这一拍的落点：
         不要拿过去的时间补发——那会一口气连响好几下；直接从“现在”重新起拍，
         这一小节剩下的拍子照常往下走，听感上就是安静一下接着走 */
      if (nextNoteTime < now - 0.03) {
        nextNoteTime = now + 0.04;
      }
      while (nextNoteTime < now + lookahead) {
        scheduleBeat();
      }
    }

    /* ---------------- 对外 ---------------- */
    const api = {
      state,

      start() {
        ensureCtx();
        if (ctx.state === "suspended") ctx.resume();
        if (master) master.gain.setValueAtTime(state.volume, ctx.currentTime);  // 从暂停里起来时把音量补回来
        if (state.running && !state.paused) return;
        state.running = true;
        state.paused = false;
        state.beatInBar = 0;
        if (state.follow && state.plan.length) {
          /* 别再无条件跳回第一段：用户点过哪一段，就从哪一段起步 */
          const i = Math.min(Math.max(Number(state.planIndex) || 0, 0), state.plan.length - 1);
          state.planIndex = i;
          state.measure = Number(state.plan[i].start_measure) || 1;
          applySegment();
        } else {
          state.measure = 1;
        }
        applyMeterFor(state.measure);
        nextNoteTime = audioNow() + 0.06;
        clearInterval(timer);
        timer = setInterval(loop, tickMs);
        loop();
      },

      pause() {
        if (!state.running) return;
        state.paused = true;
        clearInterval(timer);
        timer = null;
        /* 撑过窗口期的那几拍已经排进去了，暂停时它们还会响；
           直接把总音量掐到 0，暂停就是立刻停，不会多响半秒 */
        if (ctx && master) {
          try {
            master.gain.cancelScheduledValues(ctx.currentTime);
            master.gain.setValueAtTime(0, ctx.currentTime);
          } catch (_) { /* ignore */ }
        }
      },

      resume() {
        if (!state.running || !state.paused) return;
        ensureCtx();
        state.paused = false;
        if (master) {
          try {
            master.gain.cancelScheduledValues(ctx.currentTime);
            master.gain.setValueAtTime(state.volume, ctx.currentTime);
          } catch (_) { /* ignore */ }
        }
        nextNoteTime = audioNow() + 0.06;
        clearInterval(timer);
        timer = setInterval(loop, tickMs);
      },

      stop() {
        state.running = false;
        state.paused = false;
        clearInterval(timer);
        timer = null;
        master = null;
        if (ctx) {
          try { ctx.close(); } catch (_) { /* ignore */ }
          ctx = null;
        }
        /* 时钟看门狗和拍序号一起归零：
           旧 ctx 关了以后新 ctx 的 currentTime 又从 0 开始，补差、stallTicks
           这些还留着的话，重开第一拍会按旧时间算延时，听着就是“点了没反应”
           或者“一上来连响两下”。 */
        clockSkew = 0;
        stallTicks = 0;
        lastRawTime = -1;
        lastRealTime = 0;
        nextNoteTime = 0;
        beatSerial = 0;
        firedSerial = -1;
      },

      toggle() {
        if (!state.running) this.start();
        else if (state.paused) this.resume();
        else this.pause();
      },

      get running() { return state.running && !state.paused; },

      setBpm(v) { state.bpm = clamp(Number(v) || 100, MIN_BPM, MAX_BPM); },

      setMeter(text) {
        const { beats, beatType } = parseMeter(text);
        state.beats = beats;
        state.beatType = beatType;
        state.beatInBar = 0;
      },

      setVolume(v) {
        state.volume = Math.max(0, Math.min(1, Number(v)));
        /* 暂停中总音量是掐到 0 的，别因为拖一下音量条又漏出几拍 */
        if (master) master.gain.value = state.paused ? 0 : state.volume;
      },

      tap() {
        const now = performance.now() / 1000;
        taps = taps.filter((t) => now - t < 3).concat(now);
        if (taps.length >= 2) {
          const gaps = taps.slice(1).map((t, i) => t - taps[i]);
          const avg = gaps.reduce((a, b) => a + b, 0) / gaps.length;
          if (avg > 0) api.setBpm(clamp(60 / avg, MIN_BPM, MAX_BPM));
        }
        return state.bpm;
      },

      loadPlan(plan, { follow } = {}) {
        state.plan = (plan || []).slice().sort((a, b) => (a.start_measure || 0) - (b.start_measure || 0));
        state.planIndex = 0;
        if (typeof follow === "boolean") state.follow = follow;
      },

      /** 变拍表：{小节号: {beats, beatType}}；无限延长：{小节号: 额外拍数} */
      setMeterMap(map) {
        state.meterMap = map || {};
      },
      setFermata(map) {
        state.fermata = map || {};
      },

      /** 解析「2:3/4, 5:2/4」这种手填的变拍表 */
      parseMeterMap(text) {
        const map = {};
        String(text || "").split(/[,，;；]/).forEach((chunk) => {
          const m = chunk.trim().match(/(\d+)\s*[:：]\s*(\d+)\s*\/\s*(\d+)/);
          if (m) map[Number(m[1])] = { beats: Number(m[2]), beatType: Number(m[3]) };
        });
        return map;
      },

      /** 解析「3, 152」这种小节列表 */
      parseMeasureList(text) {
        const out = [];
        String(text || "").split(/[,，;；\s]+/).forEach((chunk) => {
          const m = chunk.trim().match(/\d+/);
          if (m) out.push(Number(m[0]));
        });
        return out;
      },

      /** 用 ai_result.json 里的摘要拼出分段：优先 metronome_plan，其次 tempo_map + time_map */
      planFromPayload(payload) {
        if (!payload) return [];
        const ai = payload.ai || {};
        const summary = payload.summary || {};
        if (ai.metronome_plan && ai.metronome_plan.length) {
          return ai.metronome_plan.map((p) => ({
            start_measure: p.start_measure, end_measure: p.end_measure,
            bpm: p.bpm, beats: p.beats || 4, beat_type: p.beat_type || 4,
          }));
        }
        const tempos = summary.tempo_map || [];
        const times = summary.time_map || [];
        const total = summary.total_measures || 1;
        return tempos.map((t, i) => {
          const end = i + 1 < tempos.length ? tempos[i + 1].measure - 1 : total;
          let beats = 4, beatType = 4;
          times.forEach((ts) => { if (ts.measure <= t.measure) { beats = ts.beats; beatType = ts.beat_type; } });
          return { start_measure: t.measure, end_measure: end, bpm: Math.round(t.bpm), beats, beat_type: beatType };
        });
      },
    };

    let taps = [];
    return api;
  };
})();
