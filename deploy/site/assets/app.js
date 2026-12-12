/* MaestroCore 前端公共脚本：接口请求、主题、结果渲染、上传流程 */
(function () {
  "use strict";

  const MC = (window.MC = window.MC || {});

  /* ---------------- 基础请求 ---------------- */
  /* 离线预览：直接双击 html 时（file://）没有服务，用内联数据顶上 */
  function offline(path) {
    const P = window.MC_PREVIEW;
    if (!P) return undefined;
    if (path === "/api/theme") return P.theme || { theme: "默认", unlocked: false };
    if (path === "/api/latest") return P.latest || { empty: true };
    if (path === "/api/history") return P.history || [];
    if (path === "/api/sponsors") return P.sponsors || { sponsors: [] };
    if (path.startsWith("/api/result/")) {
      const no = path.split("/").pop();
      return (P.results || {})[no] || { error: "离线预览里没有这条记录" };
    }
    return { ok: false, msg: "这是离线预览页面，不能提交或写入。要用真功能请双击 启动网页.bat。" };
  }

  async function api(path, options) {
    if (window.MC_PREVIEW) return offline(path);
    const resp = await fetch(path, Object.assign({ headers: { "Content-Type": "application/json" } }, options || {}));
    if (!resp.ok) {
      let detail = "";
      try { detail = (await resp.json()).error || ""; } catch (_) { /* ignore */ }
      const err = new Error(detail || ("接口返回 " + resp.status));
      err.status = resp.status;      // 409 要在上传流程里单独处理（等上一单收尾再自动重试）
      throw err;
    }
    return resp.json();
  }
  MC.api = api;
  MC.get = (p) => api(p);
  MC.post = (p, body) => api(p, { method: "POST", body: JSON.stringify(body || {}) });

  /* 彩蛋事件：报给服务端记进度，失败就当没发生（不能影响主流程） */
  MC.egg = function (event, extra) {
    if (window.MC_PREVIEW || !event) return;
    MC.post("/api/egg", { event: event, extra: extra || {} }).then((r) => {
      if (r && r.gained && r.gained.length) {
        MC.applyTheme();
        toast("彩蛋解锁：" + r.gained.join("、"));
      }
    }).catch(() => {});
  };


  /* ---------------- 主题：跟后端的解锁状态对齐 ---------------- */
  MC.applyTheme = async function () {
    try {
      // 离线预览没有服务，主题状态走 localStorage
      if (window.MC_PREVIEW) {
        const P = window.MC_PREVIEW.theme || {};
        // 地址栏 ?t= 是页面之间传的主题；没有再退回默认，不要老拿着上一次点过的颜色不放
        const qTheme = new URLSearchParams(location.search).get("t");
        const name = window.MC_THEME || qTheme || P.theme || "默认";
        window.MC_THEME = name;
        localStorage.setItem("mc.theme", name);
        if (name === "默认") document.documentElement.removeAttribute("data-theme");
        else document.documentElement.setAttribute("data-theme", name);
        MC.themeName = name;
        MC.themeUnlocked = !!P.unlocked;
        MC.themeAdmin = true;   // 离线预览按管理员渲染，方便看全套配色
        MC.themeList = null;
        MC.themeReady = true;
        return;
      }
      const t = await MC.get("/api/theme");
      const name = t.theme || "默认";
      if (name === "默认") document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", name);
      MC.themeName = name;
      MC.themeUnlocked = !!t.unlocked;
      MC.themeList = Array.isArray(t.themes) ? t.themes : null;
      MC.themeLocked = Array.isArray(t.locked) ? t.locked : [];
      MC.redeemTheme = t.redeem_theme || "";
      MC.themeAdmin = !!t.admin;
      MC.themeAura = !!t.aura;
      MC.themeReady = true;
      // 每次开页只报一次「打开过」，切主题重渲染不再重复计数
      try {
        if (!sessionStorage.getItem("mc.eggBoot")) {
          sessionStorage.setItem("mc.eggBoot", "1");
          MC.egg("boot");
        }
      } catch (_) {}
    } catch (_) { /* 服务没开就先按默认配色渲染 */ }
  };

  /* ---------------- 小工具 ---------------- */
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }
  MC.esc = esc;

  function el(id) { return document.getElementById(id); }
  MC.el = el;

  function measureRange(a, b) {
    if (!a && !b) return "";
    if (String(a).includes("-")) return String(a);
    if (!b) return String(a);
    return a + "–" + b;
  }
  MC.measureRange = measureRange;

  /* ---------------- 结果渲染 ---------------- */
  MC.renderResult = function (payload, target) {
    const host = target || el("result");
    if (!host) return;
    if (!payload || payload.empty || !payload.summary) {
      host.innerHTML = '<div class="empty">还没有结果。左边传一张谱子，跑一次就有了。</div>';
      return;
    }

    const s = payload.summary || {};
    const ai = payload.ai || {};
    const guess = ai.piece_guess || {};

    const soloHtml = (ai.solo_highlights || []).map((x) => `
      <div class="item">
        <div class="title">★ ${esc(x.type || "重点段")}　第 ${esc(x.measures || "")} 小节</div>
        <div class="body">${esc(x.note || "")}</div>
      </div>`).join("") || '<div class="empty">模型没给出重点段</div>';

    const blockHtml = (ai.practice_blocks || []).map((b) => `
      <div class="measure-line">
        <span class="m">${esc(b.measures || "")}</span>
        <span><b>${esc(b.tempo_bpm || "")} BPM</b>　${esc(b.focus || "")}</span>
      </div>
      <div class="body" style="font-size:12.5px;color:var(--mc-text-muted);padding:0 0 8px 82px">${esc(b.tips || "")}</div>
    `).join("") || '<div class="empty">没有练习分段</div>';

    const hardHtml = (ai.hard_spots || []).map((h) => `
      <div class="item">
        <div class="title">难点　第 ${esc(h.measures || "")} 小节</div>
        <div class="body">${esc(h.why || "")}<br>→ ${esc(h.how || "")}</div>
      </div>`).join("") || '<div class="empty">没有标出难点</div>';

    const plan = ai.metronome_plan || [];
    /* 用户用铅笔改过的速度 / 拍号优先：识别错了也能一眼掰回来 */
    const planHtml = plan.map((p, i) => {
      const bpm = MC.bpmAt ? MC.bpmAt(s.title, p.start_measure, p.bpm) : p.bpm;
      const m = MC.meterAt ? MC.meterAt(p.start_measure) : null;
      const beats = m ? m.beats : p.beats;
      const bt = m ? m.beatType : p.beat_type;
      return `
      <div class="measure-line plan-row" data-i="${i}" data-start="${p.start_measure}">
        <span class="m">${p.start_measure}–${p.end_measure}</span>
        <span>${bpm} BPM　${beats}/${bt}</span>
      </div>`;
    }).join("") || '<div class="empty">没有节拍器分段</div>';

    host.innerHTML = `
      <div class="card">
        <div class="card-head">
          <h2>${esc(s.title || "未命名乐曲")}</h2>
          <span class="badge">${esc(ai.level || "未评定")}</span>
          ${payload.instrument ? `<span class="chip">${esc(payload.instrument)}</span>` : ""}
          <span class="hint">${s.total_measures || 0} 小节 · ${s.total_notes || 0} 音符 · 约 ${s.estimated_duration_sec || 0} 秒</span>
        </div>
        <div class="kv">
          <div class="k">曲目推测</div>
          <div class="v">${esc(guess.name || "未知")}${guess.composer ? " · " + esc(guess.composer) : ""}
            ${guess.confidence ? `<span class="badge warn">${esc(guess.confidence)}</span>` : ""}</div>
          <div class="k">声部角色</div><div class="v">${esc(ai.ensemble_role || "无法判断")}</div>
        </div>
        ${ai.overview ? `<p style="margin:14px 0 0">${esc(ai.overview)}</p>` : ""}
        ${ai.background ? `<p style="margin:6px 0 0;color:var(--mc-text-muted);font-size:12.5px">${esc(ai.background)}</p>` : ""}
        <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--mc-border)">
          <button class="btn" id="ai-live-btn">让 AI 现场讲一段</button>
          <span class="hint" style="margin-left:10px">直连模型，边生成边显示</span>
          <div id="ai-live-out" style="margin-top:10px;font-size:13px;line-height:1.7;white-space:pre-wrap"></div>
        </div>
      </div>

      <div class="grid-2" style="margin-top:16px">
        <div class="card">
          <div class="card-head"><h2>重点 / 独奏段</h2></div>
          <div class="list">${soloHtml}</div>
        </div>
        <div class="card">
          <div class="card-head"><h2>难点</h2></div>
          <div class="list">${hardHtml}</div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>分块练</h2><span class="hint">由易到难、由慢到快</span></div>
        ${blockHtml}
        ${ai.tempo_notes ? `<p style="margin:12px 0 0;font-size:12.5px;color:var(--mc-text-muted)">速度处理：${esc(ai.tempo_notes)}</p>` : ""}
      </div>

      <div class="card">
        <div class="card-head">
          <h2>节拍器分段</h2>
          <span class="hint">按小节从头走到尾，到段末自动换速度</span>
          <a href="metronome.html" style="margin-left:auto" class="btn btn-primary">用这个方案练 →</a>
        </div>
        ${planHtml}
      </div>
    `;

    // 每段右下角挂一支小铅笔：改速度 / 改拍号，改完立刻写回这一行
    if (MC.mountPen) {
      host.querySelectorAll(".plan-row").forEach((row) => {
        const seg = plan[Number(row.dataset.i)];
        if (!seg) return;
        MC.mountPen({
          row: row,
          title: s.title,
          start: seg.start_measure,
          end: seg.end_measure,
          bpm: MC.bpmAt ? MC.bpmAt(s.title, seg.start_measure, seg.bpm) : seg.bpm,
          beats: seg.beats,
          beatType: seg.beat_type,
          onSaved: function () {
            const bpm = MC.bpmAt(s.title, seg.start_measure, seg.bpm);
            const m = MC.meterAt(seg.start_measure) || { beats: seg.beats, beatType: seg.beat_type };
            const span = row.querySelectorAll("span")[1];
            if (span) span.textContent = bpm + " BPM　" + m.beats + "/" + m.beatType;
          },
        });
      });
    }

    // AI 现场讲解：浏览器直接打模型，流式出字；没填 Key 就提示去设置
    const aiBtn = host.querySelector("#ai-live-btn");
    const aiOut = host.querySelector("#ai-live-out");
    if (aiBtn && aiOut) {
      aiBtn.onclick = async () => {
        if (!MC.aiStream) { aiOut.textContent = "AI 模块没加载，刷新一下。"; return; }
        if (!MC.aiReady || !MC.aiReady()) {
          aiOut.textContent = "还没配 Key。去「设置 → AI 通道」填一个，几秒钟就好。";
          return;
        }
        aiBtn.disabled = true;
        aiOut.textContent = "";
        try {
          await MC.aiStream({
            system: "你是乐队指导老师，说话短、具体、能直接照着练。用中文。",
            user: MC.aiPromptFromResult(payload),
            onDelta: (_piece, acc) => { aiOut.textContent = acc; },
          });
        } catch (e) {
          aiOut.textContent = "调用失败：" + e.message;
        } finally {
          aiBtn.disabled = false;
          aiBtn.textContent = "换一段再讲";
        }
      };
    }
  };

  /* ---------------- 首页：上传跑流水线 ---------------- */
  MC.initIndex = function () {
    const picked = [];
    const drop = el("drop");
    const fileInput = el("file");
    const list = el("files");
    const runBtn = el("run");
    const status = el("status");
    if (window.MC_PREVIEW) runBtn.textContent = "用桌面助手识别";

    /* 大模型下拉：豆包 / DeepSeek；点开是从上往下推 + 淡入 */
    const MODEL_LABEL = { doubao: "豆包", deepseek: "DeepSeek" };
    let provider = "doubao";
    try {
      provider = (MC.aiConfig && MC.aiConfig().provider) || localStorage.getItem("mc.provider") || "doubao";
    } catch (_) { provider = localStorage.getItem("mc.provider") || "doubao"; }
    if (!MODEL_LABEL[provider]) provider = "doubao";

    const modelPick = el("model-pick");
    const modelBtn = el("model-btn");
    const modelText = el("model-text");
    const modelMenu = el("model-menu");

    function paintModel() {
      if (modelText) modelText.textContent = MODEL_LABEL[provider] || "豆包";
      if (modelMenu) {
        modelMenu.querySelectorAll(".model-opt").forEach((o) => {
          o.classList.toggle("on", o.dataset.provider === provider);
        });
      }
    }
    function setModelMenu(open) {
      if (!modelMenu || !modelBtn) return;
      if (open) {
        /* 卡片是玻璃面板，带 backdrop-filter，会把自己的子元素裁掉、还会叠在下一张卡片下面。
           所以菜单展开时挂到 body 上、用 fixed 定位贴住按钮，才能真的浮在最上面。 */
        if (modelMenu.parentElement !== document.body) document.body.appendChild(modelMenu);
        const r = modelBtn.getBoundingClientRect();
        modelMenu.style.position = "fixed";
        modelMenu.style.left = r.left + "px";
        modelMenu.style.top = (r.bottom + 6) + "px";
        modelMenu.style.minWidth = Math.max(r.width, 116) + "px";
        modelMenu.style.zIndex = "9999";
      }
      modelMenu.classList.toggle("open", open);
      modelBtn.setAttribute("aria-expanded", open ? "true" : "false");
    }

    if (modelBtn) {
      paintModel();
      modelBtn.onclick = (e) => {
        e.stopPropagation();
        setModelMenu(!modelMenu.classList.contains("open"));
      };
      modelMenu.querySelectorAll(".model-opt").forEach((opt) => {
        opt.onclick = (e) => {
          e.stopPropagation();
          provider = opt.dataset.provider || "doubao";
          localStorage.setItem("mc.provider", provider);
          try { if (MC.aiSaveConfig) MC.aiSaveConfig({ provider, model: "" }); } catch (_) { /* 离线也要能选 */ }
          paintModel();
          setModelMenu(false);
        };
      });
      document.addEventListener("click", () => setModelMenu(false));
      document.addEventListener("keydown", (e) => { if (e.key === "Escape") setModelMenu(false); });
      window.addEventListener("scroll", () => setModelMenu(false), { passive: true });
      window.addEventListener("resize", () => setModelMenu(false));
    }

    /* 演奏形式：独奏 / 伴奏，默认独奏 */
    let role = "独奏";
    const roleSeg = el("role-seg");
    if (roleSeg) {
      roleSeg.querySelectorAll(".role-btn").forEach((b) => {
        b.onclick = () => {
          role = b.dataset.role || "独奏";
          roleSeg.querySelectorAll(".role-btn").forEach((x) => {
            x.classList.toggle("on", x === b);
            x.setAttribute("aria-pressed", x === b ? "true" : "false");
          });
        };
      });
    }

    function renderFiles() {
      list.innerHTML = picked.map((f, i) => `
        <div class="file-item">
          <b>${esc(f.name)}</b>
          <span class="path">${(f.size / 1024).toFixed(0)} KB</span>
          <button data-i="${i}" class="btn-ghost" style="margin-left:auto;padding:4px 10px">移除</button>
        </div>`).join("");
      list.querySelectorAll("button").forEach((b) => {
        b.onclick = () => { picked.splice(+b.dataset.i, 1); renderFiles(); };
      });
      runBtn.disabled = picked.length === 0;
    }

    function addFiles(files) {
      Array.from(files || []).forEach((f) => {
        if (!/^image\//.test(f.type)) return;
        picked.push(f);
      });
      renderFiles();
    }

    drop.onclick = () => fileInput.click();
    fileInput.onchange = () => { addFiles(fileInput.files); fileInput.value = ""; };

    // 手机上最常用的两条路：直接调相机、或从相册挑几页
    const camBtn = el("btn-camera");
    const albumBtn = el("btn-album");
    const camInput = el("file-camera");
    if (camBtn && camInput) {
      camBtn.onclick = () => camInput.click();
      camInput.onchange = () => { addFiles(camInput.files); camInput.value = ""; };
    }
    if (albumBtn) albumBtn.onclick = () => fileInput.click();
    ["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => {
      e.preventDefault(); drop.classList.add("over");
    }));
    ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => {
      e.preventDefault(); drop.classList.remove("over");
    }));
    drop.addEventListener("drop", (e) => addFiles(e.dataTransfer.files));

    async function toBase64(file) {
      // FileReader 一次性转 base64；以前逐字节拼字符串，5 MB 的照片会卡住主线程一两秒
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(reader.error || new Error("读取图片失败"));
        reader.readAsDataURL(file);
      });
      return dataUrl.split(",", 2)[1] || "";
    }

    // 手机原图动辄 4～8 MB，走远端隧道上传要等很久；先在本地缩到长边 2000
    // （矫正那边本来就压到 2400，识别精度不掉）。失败就退回原图，不影响能用。
    async function shrinkForUpload(file, maxSide = 2000, quality = 0.86) {
      if (!/^image\//.test(file.type)) return null;
      const objectUrl = URL.createObjectURL(file);
      try {
        const img = await new Promise((resolve, reject) => {
          const node = new Image();
          node.onload = () => resolve(node);
          node.onerror = () => reject(new Error("图片读不出来"));
          node.src = objectUrl;
        });
        const w = img.naturalWidth, h = img.naturalHeight;
        if (!w || !h) return null;
        const longSide = Math.max(w, h);
        if (longSide <= maxSide && file.size <= 1.2 * 1024 * 1024) return null;
        const k = Math.min(1, maxSide / longSide);
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(w * k));
        canvas.height = Math.max(1, Math.round(h * k));
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        ctx.fillStyle = "#fff";                  // 透明 PNG 转 JPEG 会变黑，先垫白
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
        if (!blob || blob.size >= file.size) return null;
        return blob;
      } catch (_) {
        return null;
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    }

    runBtn.onclick = async function () {
      if (!picked.length) return;
      if (window.MC_PREVIEW) {
        // 离线预览没有服务：直接说清楚该去哪儿按
        status.textContent =
          "离线页面不能跑识别：双击桌面「识别谱子.bat」，选照片跑完会自动打开这个网页；" +
          "这里看结果、进节拍器都正常。";
        return;
      }
      runBtn.disabled = true;
      status.textContent = "正在上传图片…";
      const prog = el("progress");
      const progLabel = el("progress-label");
      if (prog) {
        prog.hidden = false;
        progLabel.dataset.locked = "";
        progLabel.textContent = "正在上传图片…";
      }
      try {
        const images = [];
        for (const f of picked) {
          const small = await shrinkForUpload(f);
          images.push({ name: f.name, data: await toBase64(small || f) });
        }
        const body = {
          images_data: images,
          title: el("title") ? el("title").value.trim() : "",
          instrument: el("instrument").value.trim(),
          role,
          tempo: el("tempo").value.trim(),
          provider,
        };
        let job = null;
        try {
          ({ job } = await MC.post("/api/analyze", body));
        } catch (err) {
          // 409 = 上一单还在跑；但服务端有时候上一单明明已经收工、锁没放干净
          if (!err || err.status !== 409) throw err;
          status.textContent = "等上一份收尾…";
          if (progLabel) progLabel.textContent = "等上一份收尾…";
          for (let i = 0; i < 30; i++) {
            await new Promise((r) => setTimeout(r, 1000));
            try {
              const h = await MC.get("/api/health");
              if (h && !h.busy) break;
            } catch (_) { /* 服务短暂抽风就接着等 */ }
          }
          ({ job } = await MC.post("/api/analyze", body));
        }
        status.textContent = "识别中…（这一步可能要 1–3 分钟）";
        if (progLabel) progLabel.textContent = "谱面识别中…";
        await waitJob(job, status, progLabel);
      } catch (err) {
        status.textContent = "出错了：" + err.message;
        if (progLabel) { progLabel.dataset.locked = "1"; progLabel.textContent = "出错了：" + err.message; }
      } finally {
        runBtn.disabled = false;
        if (prog) setTimeout(() => { prog.hidden = true; }, 600);
      }
    };

    // 首屏先把已有结果放出来
    MC.get("/api/latest").then((p) => MC.renderResult(p, el("result"))).catch(() => {});
    renderFiles();
  };

  async function waitJob(jobId, status, progLabel) {
    /* 进度：彩虹条从左往右长，走到 100% 正好结束；条右边跟着百分数和秒数 */
    const pctEl = el("progress-pct");
    const timeEl = el("progress-time");
    const barEl = document.querySelector("#progress .rainbow-bar");
    let stage = 0, stageAt = Date.now(), lastPct = 0;
    const CREEP = { 0: [0, 12], 1: [12, 32], 2: [32, 86], 3: [86, 99] };
    const setPct = (v) => {
      lastPct = Math.min(100, Math.max(lastPct, v));
      if (pctEl) pctEl.textContent = Math.round(lastPct) + "%";
      if (barEl) barEl.style.width = lastPct + "%";
    };
    const detectStage = (text) => {
      const hits = Array.from(text.matchAll(/\[模块\s*(\d)\s*\/3/g));
      if (!hits.length) return;
      const s = Number(hits[hits.length - 1][1]);
      if (s > stage) { stage = s; stageAt = Date.now(); }
    };
    const t0 = Date.now();
    if (timeEl) timeEl.textContent = "已 0 秒";
    const timer = setInterval(() => {
      const sec = Math.round((Date.now() - t0) / 1000);
      if (timeEl && timeEl.dataset.locked !== "1") timeEl.textContent = `已 ${sec} 秒`;
      if (lastPct < 99) {
        const [lo, hi] = CREEP[stage] || CREEP[3];
        const dt = (Date.now() - stageAt) / 1000;
        const tau = stage === 2 ? 170 : stage === 1 ? 45 : 55;
        setPct(hi - (hi - lo) * Math.exp(-dt / tau));
      }
    }, 1000);
    try {
      while (true) {
      await new Promise((r) => setTimeout(r, 1200));
      const job = await MC.get("/api/job/" + jobId);
      if (job.log) detectStage(job.log);
      if (job.status === "done") {
        status.textContent = "完成。";
        setPct(100);
        if (timeEl) { timeEl.dataset.locked = "1"; timeEl.textContent = `共 ${Math.round((Date.now() - t0) / 1000)} 秒`; }
        if (progLabel) { progLabel.dataset.locked = "1"; progLabel.textContent = "完成"; }
        MC.renderResult(job.result, el("result"));
        if (MC.egg) {
          const t = job.result && job.result.summary && job.result.summary.title;
          MC.egg("recognize", { unique: t || "" });
        }
        return;
      }
      if (job.status === "error") {
        status.textContent = "失败：" + (job.error || "未知错误");
        if (timeEl) timeEl.dataset.locked = "1";
        if (progLabel) { progLabel.dataset.locked = "1"; progLabel.textContent = "失败：" + (job.error || "未知错误"); }
        return;
      }
      }
    } finally {
      if (timer) clearInterval(timer);
    }
  }

  /* ---------------- 历史页 ---------------- */
  MC.initHistory = function () {
    const host = el("history");
    const mask = el("mc-del");
    const nameLine = el("mc-del-name");
    const cancelBtn = el("mc-del-cancel");
    const confirmBtn = el("mc-del-confirm");
    let pending = null;
    let lastFocus = null;
    let busy = false;

    const themeTag = window.MC_PREVIEW
      ? "&t=" + encodeURIComponent(MC.themeName || "默认")
      : "";
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // 动画开关只认站内那个「动画」键（data-anim）。
    // 别跟着系统的 prefers-reduced-motion 走：Win10 里把「显示动画」一关，
    // Firefox 就会把全站动画判定成“用户不要”，删除动画直接被砍成 1ms，看着就是没动画。
    const reduceMotion = document.documentElement.getAttribute("data-anim") === "off";

    const TRASH_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3.5 6.5h17"/><path d="M9 6.5V4.8c0-.7.6-1.3 1.3-1.3h3.4c.7 0 1.3.6 1.3 1.3v1.7"/>
      <path d="M6.3 6.5l.8 12.3c.1 1.3 1.1 2.2 2.4 2.2h5c1.3 0 2.3-.9 2.4-2.2l.8-12.3"/>
      <path d="M10 10.2v6.4M14 10.2v6.4"/></svg>`;

    function toast(msg) {
      let box = document.querySelector(".mc-history-toast");
      if (!box) {
        box = document.createElement("div");
        box.className = "mc-history-toast";
        document.body.appendChild(box);
      }
      box.textContent = msg;
      requestAnimationFrame(() => box.classList.add("show"));
      clearTimeout(box._t);
      box._t = setTimeout(() => box.classList.remove("show"), 2600);
    }

    function paint(records) {
      if (!records || !records.length) {
        host.innerHTML = '<div class="empty">还没有历史记录，先跑一次谱子。</div>';
        return;
      }
      records.sort((a, b) => (b.index || 0) - (a.index || 0));
      host.innerHTML = records.map((r) => {
        const no = String(r.index).padStart(2, "0");
        const title = r.title || "未命名乐曲";
        return `
        <div class="rec-row" data-no="${no}" data-title="${esc(title)}">
          <a class="item rec-item" href="record.html?no=${no}${themeTag}">
            <div class="title"><span class="rec-no">${no}</span> · ${esc(title)}
              ${r.level ? `<span class="badge" style="margin-left:8px">${esc(r.level)}</span>` : ""}</div>
            <div class="body">${r.measures || 0} 小节 · ${r.notes || 0} 音符 · ${esc(r.created_at || "")}
              ${r.instrument ? " · " + esc(r.instrument) : ""}${r.provider ? " · " + esc(r.provider) : ""}</div>
          </a>
          <button class="rec-del" type="button" aria-label="删除 ${no} · ${esc(title)}"
                  title="删除这条记录">${TRASH_SVG}</button>
        </div>`;
      }).join("");
    }

    function load() {
      MC.get("/api/history").then(paint).catch((err) => {
        host.innerHTML = `<div class="empty">读取失败：${esc(err.message)}</div>`;
      });
    }

    function openDialog(row) {
      if (!mask || busy) return;
      pending = row;
      lastFocus = document.activeElement;
      if (nameLine) {
        nameLine.textContent = `${row.dataset.no || "01"} · ${row.dataset.title || "未命名乐曲"}`;
      }
      // 不在 html/body 上改 overflow：手机上 body 本身才是滚动容器，
      // 一改就会把滚动位置甩回 0，删最下面一条时动画直接看不见。
      // 这里只让遮罩吃掉滚轮/滑动，页面原地不动。
      mask.classList.add("open");
      mask.setAttribute("aria-hidden", "false");
      const card = mask.querySelector(".mc-del-card");
      setTimeout(() => card && card.focus({ preventScroll: true }), 80);
    }

    function closeDialog(restoreFocus) {
      if (!mask) return;
      pending = null;
      mask.classList.remove("open");
      mask.setAttribute("aria-hidden", "true");
      // 确认删除时这一行马上会被藏起来，别再把握焦还给它
      if (restoreFocus !== false && lastFocus && lastFocus.focus) {
        lastFocus.focus({ preventScroll: true });
      }
    }

    function setRowNo(row, no) {
      row.dataset.no = no;
      const span = row.querySelector(".rec-no");
      if (span) span.textContent = no;
      const link = row.querySelector(".rec-item");
      if (link) {
        link.setAttribute("href", (link.getAttribute("href") || "").replace(/no=\d{1,4}/, "no=" + no));
      }
    }

    function bounceNo(row, delay) {
      if (reduceMotion) return;
      const span = row.querySelector(".rec-no");
      if (!span || !span.animate) return;
      span.animate([
        { transform: "translateY(9px) scale(.86)", opacity: 1 },
        { transform: "translateY(-4px) scale(1.09)", opacity: 1, offset: .58 },
        { transform: "translateY(0) scale(1)", opacity: 1 },
      ], {
        duration: 460,
        delay,
        easing: "cubic-bezier(.2,.9,.3,1.35)",
        fill: "backwards",
      });
    }

    async function runDelete(row) {
      if (busy) return;
      busy = true;
      // 确认框还在淡出（180ms）时就开跑的话，前半段收缩被遮在暗幕底下，
      // 看着就像"点了没动画"。等它退干净再开始，收缩从第一帧就看得见。
      if (!reduceMotion) await sleep(190);
      const delNo = row.dataset.no || "01";
      const delTitle = row.dataset.title || "未命名乐曲";
      // 双保险：万一某个浏览器关闭弹窗后还是把滚动甩回页首，
      // 先把这一行拉回视口，保证用户能看到它消散。
      try { row.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (_) {}
      const rows = Array.from(host.querySelectorAll(".rec-row"));
      const first = new Map();
      rows.forEach((r) => first.set(r, r.getBoundingClientRect()));

      // 1) 先把整行（卡片 + 垃圾桶）克隆一份钉在原位置，只让它向中间收缩；
      //    真身立刻退出布局，下面的行才有“空缺”可以 FLIP。
      const r = row.getBoundingClientRect();
      const ghost = row.cloneNode(true);
      ghost.classList.add("rec-ghost");
      ghost.querySelectorAll("a").forEach((a) => a.removeAttribute("href"));
      ghost.style.left = r.left + "px";
      ghost.style.top = r.top + "px";
      ghost.style.width = r.width + "px";
      ghost.style.height = r.height + "px";
      document.body.appendChild(ghost);
      // onfinish 在极少数后台标签页里可能不触发，兜一个定时器保证克隆体一定清掉
      setTimeout(() => ghost.remove(), reduceMotion ? 80 : 1320);
      row.style.display = "none";
      row.classList.add("is-deleting");

      // 幽灵只留"卡壳"：文字、徽章、垃圾桶全隐藏，但占位不变，卡片尺寸不会塌
      ghost.querySelectorAll(".title, .body, .badge, .rec-del").forEach((n) => {
        n.style.visibility = "hidden";
      });

      // 【阶段一 · 收缩】640ms：和灵动岛收起那一下同速，左右两边向中间夹，夹成一根竖线
      const collapse = ghost.animate([
        { transform: "scaleX(1) scaleY(1)", offset: 0 },
        { transform: "scaleX(.62) scaleY(.996)", offset: .45 },
        { transform: "scaleX(.16) scaleY(.972)", offset: .84 },
        { transform: "scaleX(.012) scaleY(.93)", offset: 1 },
      ], {
        duration: reduceMotion ? 1 : 640,
        easing: "cubic-bezier(.38,.06,.2,1)",
        fill: "forwards",
      });

      // 【阶段二 · 消散】640–940ms：先亮一下（box-shadow 由 CSS 类给），再淡成 0。
      // 只动 opacity，不碰 filter —— filter 每帧都要重新栅格化整个克隆体，是卡顿元凶。
      setTimeout(() => ghost.classList.add("is-dissolving"), reduceMotion ? 0 : 640);
      const dissolve = reduceMotion ? null : ghost.animate([
        { opacity: 1 },
        { opacity: .82, offset: .3 },
        { opacity: 0 },
      ], {
        duration: 300,
        delay: 640,
        easing: "ease-out",
        fill: "both",
      });
      (dissolve || collapse).onfinish = () => ghost.remove();

      // FLIP：隐藏这一行之后，剩下的行从旧位置滑到新位置
      const remaining = rows.filter((x) => x !== row);
      remaining.forEach((x, i) => {
        const oldTop = first.get(x).top;
        const newTop = x.getBoundingClientRect().top;
        const dy = oldTop - newTop;
        if (Math.abs(dy) > 1 && !reduceMotion) {
          // 【阶段三 · 补位】620ms 起 320ms，果冻回弹往上顶
          x.animate([
            { transform: `translateY(${dy}px)` },
            { transform: "translateY(0)" },
          ], {
            duration: 320,
            delay: 620,
            easing: "cubic-bezier(.2,1.5,.35,1)",
            fill: "backwards",
          });
        }
        // 编号立刻换成新序号，行往上补的时候轻轻弹一下
        setRowNo(x, String(i + 1).padStart(2, "0"));
        bounceNo(x, 620 + i * 26);
      });
      if (!remaining.length) {
        host.innerHTML = '<div class="empty">还没有历史记录，先跑一次谱子。</div>';
      }

      // 等收缩 + 消散 + 补位全部播完，再落库删除
      await sleep(reduceMotion ? 40 : 1080);

      if (window.MC_PREVIEW) {
        row.remove();
        busy = false;
        toast("离线预览：动画是演示，正式服务里才会真删");
        return;
      }

      try {
        await MC.post("/api/history/delete", { no: delNo });
        row.remove();
        toast(`已删除 ${delNo} · ${delTitle}`);
        if (MC.egg) MC.egg("delete", { unique: delTitle });
      } catch (err) {
        toast("删除失败：" + (err.message || "服务没响应"));
        load();                       // 后端没删成，按真实清单恢复
      } finally {
        busy = false;
      }
    }

    if (mask) {
      cancelBtn && (cancelBtn.onclick = closeDialog);
      mask.addEventListener("click", (e) => {
        if (e.target === mask) closeDialog();
      });
      // 遮罩打开期间不让滚轮/手指把底下的页面带走；不碰 overflow，滚动位置就不会丢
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
    }

    host.addEventListener("click", (e) => {
      const btn = e.target.closest(".rec-del");
      if (!btn) return;
      const row = btn.closest(".rec-row");
      if (row) openDialog(row);
    });

    load();
  };


  /* ---------------- 单条记录页 ---------------- */
  MC.initRecord = function () {
    const no = new URLSearchParams(location.search).get("no") || "01";
    MC.get("/api/result/" + no).then((p) => MC.renderResult(p, el("result")))
      .catch((err) => {
        el("result").innerHTML = `<div class="empty">没有这条记录：${esc(err.message)}</div>`;
      });
  };

  /* ---------------- 启动 ---------------- */
  /* 版本号：页脚统一写一个，改了 VERSION 文件所有页面一起变 */
  MC.renderVersion = function () {
    const apply = (m) => {
      if (!m || !m.version) return;
      MC.meta = m;
      document.querySelectorAll(".foot").forEach((f) => {
        if (f.querySelector(".mc-ver")) return;
        const s = document.createElement("span");
        s.className = "mc-ver";
        s.style.cssText = "margin-left:10px;opacity:.5;font-size:11.5px;letter-spacing:.02em";
        s.textContent = "v" + m.version + (m.built ? " · " + m.built : "");
        s.title = m.channel === "preview" ? "离线预览快照" : "服务模式";
        f.appendChild(s);
      });
    };
    if (window.MC_META) apply(window.MC_META);
    else if (MC.get) MC.get("/api/meta").then(apply).catch(() => {});
  };

  MC.boot = function () {
    MC.applyTheme();
    MC.renderVersion();
    bindPageLeave();
    const page = document.body.dataset.page;
    if (page === "index") MC.initIndex();
    if (page === "history") MC.initHistory();
    if (page === "record") MC.initRecord();
  };

  /* 点导航先让页面收一下再跳，别硬切（PCL 那种干脆的过渡） */
  function bindPageLeave() {
    document.querySelectorAll(".nav-links a").forEach((a) => {
      a.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
        const href = a.dataset.rawHref || a.getAttribute("href");
        if (!href || href.startsWith("#") || a.classList.contains("active")) return;
        e.preventDefault();
        document.body.classList.add("pg-leave");
        MC.savePreviewState();
        setTimeout(() => { location.href = MC.previewHrefTheme(href); }, 130);
      });
    });
    MC.syncPreviewLinks();
  }

  /* 离线预览：把 mc.* 状态放进 window.name，同标签页翻页时天然带过去
     （不写地址栏，URL 保持干净；Firefox 本地文件之间 localStorage 不通） */
  MC.savePreviewState = function () {
    if (!window.MC_PREVIEW) return;
    const bag = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.indexOf("mc.") === 0) bag[k] = localStorage.getItem(k);
      }
      bag["mc.ts"] = String(Date.now());   // 带时间戳，翻页时谁新听谁的
      window.name = "mc:" + JSON.stringify(bag);
    } catch (_) { /* 忽略 */ }
  };

  MC.syncPreviewLinks = function () { /* 状态不再塞链接，保留空实现免得旧代码报错 */ };

  /* 每动一下就同步：任何 mc.* 写入都顺手把状态塞进 window.name，
     这样翻页时不会拿着上一版的旧值（玻璃、速度、拍号、主题都走这条路） */
  (function hookStorage() {
    if (!Storage || !Storage.prototype || Storage.prototype.__mcHooked) return;
    const rawSet = Storage.prototype.setItem;
    const rawRemove = Storage.prototype.removeItem;
    Storage.prototype.setItem = function (k, v) {
      try { rawSet.call(this, k, v); } catch (_) { /* file:// 下可能被拦，靠 window.name 兜底 */ }
      if (String(k).indexOf("mc.") === 0 && MC.savePreviewState) MC.savePreviewState();
    };
    Storage.prototype.removeItem = function (k) {
      rawRemove.call(this, k);
      if (String(k).indexOf("mc.") === 0 && MC.savePreviewState) MC.savePreviewState();
    };
    Storage.prototype.__mcHooked = true;
  })();

  /* 预览里所有站内链接都带上当前主题，任何一种跳法都不会掉回默认 */
  MC.previewHrefTheme = function (href) {
    if (!window.MC_PREVIEW || !href) return href;
    if (/[?&]t=/.test(href)) return href;
    const theme = MC.themeName || localStorage.getItem("mc.theme") || "默认";
    const hashAt = href.indexOf("#");
    const base = hashAt >= 0 ? href.slice(0, hashAt) : href;
    const hash = hashAt >= 0 ? href.slice(hashAt) : "";
    const sep = base.indexOf("?") >= 0 ? "&" : "?";
    return base + sep + "t=" + encodeURIComponent(theme) + hash;
  };

  document.addEventListener("click", (e) => {
    if (!window.MC_PREVIEW) return;
    const a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!a) return;
    const href = a.getAttribute("href");
    if (!href || href.startsWith("#") || /^[a-z]+:/i.test(href) || !/\.html/.test(href)) return;
    if (a.closest(".nav-links")) return;      // 导航有自己的淡出处理
    MC.savePreviewState();
    a.setAttribute("href", MC.previewHrefTheme(href));
  }, true);

  /* 非节拍器页面：岛上的播放键也能直接响，不用先跳页 */
  MC.bootIslandMetronome = function () {
    if (!MC.createMetronome || !MC.island) return;
    const metro = MC.createMetronome({});
    const read = (k, d) => localStorage.getItem(k) || d;
    metro.state.sound = read("mc.sound", "on") !== "off";
    metro.state.accent = read("mc.accent", "on") !== "off";
    metro.state.accentSound = read("mc.accentSound", "wood");
    metro.state.weakSound = read("mc.weakSound", "beep");
    const rawVol = localStorage.getItem("mc.volume");
    metro.setVolume(rawVol === null ? 0.8 : (parseFloat(rawVol) > 1 ? parseFloat(rawVol) / 100 : parseFloat(rawVol)));
    metro.setBpm(MC.island.getBpm());
    metro.setMeter(MC.island.getMeter());

    MC.island.onBpm((v) => metro.setBpm(v));
    MC.island.onMeter((m) => metro.setMeter(m));
    MC.island.onPlay(() => {
      metro.toggle();
      MC.island.setPlaying(metro.running);
    });

    window.addEventListener("mc-sound-change", (e) => {
      const d = e.detail || {};
      metro.state.sound = d.sound;
      metro.state.accent = d.accent;
      metro.state.accentSound = d.accentSound;
      metro.state.weakSound = d.weakSound;
      metro.setVolume(d.volume);
    });
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", MC.boot);
  else MC.boot();
})();

