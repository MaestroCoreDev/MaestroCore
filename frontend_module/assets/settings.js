/* 设置页逻辑：只管外观（玻璃/动画）和主题兑换；声音已经搬到节拍器页 */
(function () {
  "use strict";
  const MC = (window.MC = window.MC || {});

  // key 是后端 palette 里的真名（不能随便动），label 是界面上显示的
  const THEMES = [
    { key: "默认", label: "默认", accent: "#4B7BE5" },
    // 兑换码换来的那一套（一个码只换它）
    { key: "极光", label: "极光", accent: "linear-gradient(135deg,#6C5CE0,#39C6FF,#FF63C6)" },
    // 彩蛋主题：条件到了才出现，界面先按上锁显示
    { key: "鎏金", label: "鎏金", accent: "linear-gradient(135deg,#8A6410,#E8C464,#C08A10)" },
    { key: "愚人节限定", label: "愚人节限定", accent: "linear-gradient(135deg,#FF4D8D,#FFC24D,#4DD6FF)" },
    { key: "极客绿", label: "极客绿", accent: "linear-gradient(135deg,#04180E,#00FF66)" },
    { key: "癫狂升降号", label: "癫狂升降号", accent: "linear-gradient(135deg,#E11D74,#7C3AED,#2563EB)" },
    // 最高级隐藏主题：只有管理员 / 拿到 Bug 猎人码的人才会在列表里看到它
    { key: "流光", label: "流光溢彩", accent: "linear-gradient(135deg,#ff9d6e,#ffd76e,#7ef0c0,#7ac8ff,#b48cff,#ff8ad4)" },
  ];

  function bindSwitch(id, value, onChange) {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.toggle("on", !!value);
    el.onclick = () => {
      const next = !el.classList.contains("on");
      el.classList.toggle("on", next);
      onChange(next);
    };
  }

  function selectButtons(host, items, current, onPick) {
    host.innerHTML = "";
    items.forEach(([val, label]) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.className = val === current ? "on" : "";
      b.onclick = () => {
        host.querySelectorAll("button").forEach((x) => x.classList.remove("on"));
        b.classList.add("on");
        onPick(val);
      };
      host.appendChild(b);
    });
  }

  function renderThemes() {
    const host = document.getElementById("theme-list");
    if (!host) return;
    host.innerHTML = "";
    const cur = MC.themeName || "默认";
    const ready = !!MC.themeReady;
    const allowed = Array.isArray(MC.themeList) && MC.themeList.length ? MC.themeList : null;
    /* 还没从服务器拿到权限之前，先只留「默认」，
       不然会先整套画一遍再改锁，闪一下 */
    const list = ready ? THEMES : THEMES.filter((t) => t.key === "默认");

    /* 判断这一套能不能用：默认永远能用；管理员全能用；
       其余看服务器给的可见清单（兑换码只给极光，彩蛋主题达成条件才出现）；
       流光还要额外看 aura 权限 */
    const canUse = (key) => {
      if (key === "默认") return true;
      if (MC.themeAdmin) return true;
      if (key === "流光") return !!MC.themeAura || !!(allowed && allowed.indexOf("流光") >= 0);
      return !!(allowed && allowed.indexOf(key) >= 0);
    };
    // 服务器告诉我们每种锁是什么来路（redeem / egg / aura），拿去写锁标和提示
    const lockOf = (key) => (MC.themeLocked || []).find((x) => x.key === key) || {};
    const tagOf = (key) => {
      const kind = lockOf(key).kind;
      if (key === "流光" || kind === "aura") return "报 Bug 换码";
      if (kind === "egg") return "彩蛋解锁";
      return "兑换码解锁";
    };
    const tipOf = (key) => {
      const lk = lockOf(key);
      if (key === "流光" || lk.kind === "aura") return "报 Bug 换专属码，兑换后解锁";
      if (lk.kind === "egg") return (lk.hint || "隐藏彩蛋") + "，条件到了自己会出现";
      return "爱发电兑换码解锁（一个码换极光这一套）";
    };

    list.forEach((t) => {
      const item = document.createElement("div");
      const usable = canUse(t.key);
      item.className = "theme-item" + (t.key === cur ? " on" : "") + (usable ? "" : " lock");
      item.innerHTML =
        `<span class="swatch" style="background:${t.accent}"></span>` +
        `<span>${t.label}</span>` +
        (usable ? "" : `<span class="theme-lock-tag">${tagOf(t.key)}</span>`);
      item.title = usable ? "点一下切换" : tipOf(t.key);

      item.onclick = async () => {
        if (!usable) {
          const msg = document.getElementById("redeem-msg");
          if (!msg) return;
          const lk = lockOf(t.key);
          if (t.key === "流光" || lk.kind === "aura") {
            msg.textContent = "流光溢彩要专属码：去 GitHub Issue 或爱发电私信报 Bug，确认修复后我会私下发你。";
          } else if (lk.kind === "egg") {
            msg.textContent = (lk.hint || "这是隐藏彩蛋") + " —— 触发条件后它自己会出现在列表里，不用码。";
          } else {
            msg.textContent = "极光要爱发电兑换码：支持后私信拿码，一个码只换这一套。";
          }
          msg.style.color = "var(--mc-text-muted)";
          return;
        }
        try {
          const keepY = window.scrollY;   // 换主题要整块重画列表，先记着视口位置
          if (window.MC_PREVIEW) {
            // 离线预览：直接改本地状态，不请求服务
            localStorage.setItem("mc.theme", t.key);
            window.MC_THEME = t.key;
            await MC.applyTheme();
            renderThemes();
            if (MC.syncPreviewLinks) MC.syncPreviewLinks();
          } else {
            await MC.post("/api/theme", { theme: t.key });
            await MC.applyTheme();
            renderThemes();
          }
          // 重画完之后把滚动位置钉回去，别让页面莫名其妙往下窜
          window.scrollTo(0, keepY);
          requestAnimationFrame(() => window.scrollTo(0, keepY));
        } catch (err) {
          document.getElementById("redeem-msg").textContent = "切换失败：" + err.message;
        }
      };
      host.appendChild(item);
    });
  }


  function bindAi() {
    if (!MC.aiConfig) return;
    const cfg = MC.aiConfig();
    const provHost = document.getElementById("ai-provider");
    const keyEl = document.getElementById("ai-key");
    const modelEl = document.getElementById("ai-model");
    const msg = document.getElementById("ai-msg");
    const card = document.getElementById("ai-card");
    const hint = document.getElementById("ai-local-hint");
    const foldHead = document.getElementById("ai-fold-head");

    // 抽屉式展开：从上往下推开，收回时从下往上卷回去（和分拍面板同一套缓动）
    if (card && foldHead) {
      foldHead.onclick = () => {
        const open = !card.classList.contains("open");
        card.classList.toggle("open", open);
        foldHead.setAttribute("aria-expanded", open ? "true" : "false");
      };
    }
    if (MC.aiProbe) {
      MC.aiProbe().then((hasServer) => {
        if (hasServer) {
          if (hint) hint.style.display = "none";
          if (card) card.style.display = "none";
        }
      });
    }

    function fillModel() {
      const ep = MC.aiEndpoints[MC.aiConfig().provider];
      modelEl.placeholder = ep ? ep.model : "";
    }

    if (provHost) {
      selectButtons(provHost,
        [["doubao", "豆包"], ["deepseek", "DeepSeek"]],
        cfg.provider,
        (v) => { MC.aiSaveConfig({ provider: v, model: "" }); fillModel(); });
    }
    if (keyEl) keyEl.value = cfg.key || "";
    if (modelEl) modelEl.value = cfg.model || "";
    fillModel();

    const saveBtn = document.getElementById("ai-save");
    if (saveBtn) {
      saveBtn.onclick = () => {
        MC.aiSaveConfig({
          key: (keyEl.value || "").trim(),
          model: (modelEl.value || "").trim(),
        });
        if (msg) { msg.style.color = "var(--mc-success)"; msg.textContent = "✓ 已保存到本机浏览器"; }
      };
    }

    const testBtn = document.getElementById("ai-test");
    if (testBtn) {
      testBtn.onclick = async () => {
        MC.aiSaveConfig({
          key: (keyEl.value || "").trim(),
          model: (modelEl.value || "").trim(),
        });
        if (msg) { msg.style.color = "var(--mc-text-muted)"; msg.textContent = "请求中…"; }
        try {
          const r = await MC.aiTest();
          if (msg) { msg.style.color = "var(--mc-success)"; msg.textContent = `✓ 通了，往返 ${r.ms} ms（模型回了「${r.text}」）`; }
        } catch (e) {
          if (msg) { msg.style.color = "var(--mc-danger)"; msg.textContent = "✗ " + e.message; }
        }
      };
    }
  }

  /* ---------------- 赞助者名单 ---------------- */
  const SPONSOR_FOLD = 8;        // 超过这么多人，就折叠成「展开全部」

  function initSponsors() {
    const list = document.getElementById("sponsor-list");
    const wrap = document.getElementById("sponsor-wrap");
    const tools = document.getElementById("sponsor-tools");
    const toggle = document.getElementById("sponsor-toggle");
    const search = document.getElementById("sponsor-search");
    const countEl = document.getElementById("sponsor-count");
    const note = document.getElementById("sponsor-note");
    if (!list || !wrap || !toggle) return;

    let all = [];
    let open = false;
    let keyword = "";

    const fmt = (s) => {
      const tier = (s.tier || "").trim();
      const date = (s.date || "").trim();
      const tail = [tier, date].filter(Boolean).join(" · ");
      return `<span class="sponsor-item"><b>${esc(s.name || "匿名")}</b>${
        tail ? `<small>${esc(tail)}</small>` : ""
      }</span>`;
    };

    function esc(t) {
      return String(t).replace(/[&<>"']/g, (c) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
      }[c]));
    }

    function render() {
      const kw = keyword.trim().toLowerCase();
      const shown = kw ? all.filter((s) => String(s.name || "").toLowerCase().includes(kw)) : all;

      if (!shown.length) {
        list.innerHTML = kw
          ? `<div class="sponsor-empty">没搜到叫「${esc(keyword.trim())}」的赞助者</div>`
          : `<div class="sponsor-empty">还没有赞助者。想第一个上榜，去爱发电搜「MaestroCore」支持一下，名字会出现在这里。</div>`;
        wrap.classList.remove("open");
        wrap.classList.add("short");
        tools.hidden = all.length > SPONSOR_FOLD ? false : true;
        return;
      }

      list.innerHTML = shown.map((s, i) =>
        fmt(s).replace("<span class=\"sponsor-item\"",
          `<span class="sponsor-item" style="animation-delay:${Math.min(i, 14) * 26}ms"`)
      ).join("");

      const few = shown.length <= SPONSOR_FOLD || kw;
      wrap.classList.toggle("short", few);
      wrap.classList.toggle("open", !few && open);
      toggle.textContent = open ? "收起" : "展开全部";
      tools.hidden = all.length <= SPONSOR_FOLD && !kw;
    }

    toggle.addEventListener("click", () => {
      open = !open;
      wrap.classList.remove("short");
      wrap.classList.toggle("open", open);
      toggle.textContent = open ? "收起" : "展开全部";
      if (!open) wrap.scrollTop = 0;
    });

    if (search) {
      search.addEventListener("input", () => {
        keyword = search.value;
        if (keyword.trim()) open = true;   // 一搜就直接摊开，免得藏在折叠里
        render();
      });
    }

    const apply = (data) => {
      const arr = Array.isArray(data) ? data : (data && data.sponsors) || [];
      all = arr
        .filter((s) => s && (s.name || "").trim())
        .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
      if (countEl) {
        countEl.textContent = all.length
          ? `${all.length} 位，按时间从新到旧`
          : "在爱发电支持过 MaestroCore 的人";
      }
      if (note) {
        note.innerHTML = "只放名字；不想上榜的跟我说一声就撤掉。";
      }
      render();
    };

    MC.get("/api/sponsors").then(apply).catch(() => apply({ sponsors: [] }));
  }

  function boot() {
    const glassHost = document.getElementById("glass-opts");
    if (glassHost) {
      selectButtons(glassHost,
        [["frosted", "毛玻璃"], ["liquid", "液态玻璃"], ["none", "不用玻璃"]],
        MC.island ? MC.island.getGlass() : "liquid",
        (v) => MC.island && MC.island.setGlass(v));
    }

    bindSwitch("sw-anim", MC.island ? MC.island.getAnim() : true,
      (v) => MC.island && MC.island.setAnim(v));


    bindAi();

    renderThemes();
    initSponsors();

    // 主题解锁状态是异步拿的，拿到之后必须重画一遍，
    // 否则第一次渲染时 MC.themeUnlocked 还是 undefined，五套主题会被当成上锁
    if (MC.applyTheme) {
      MC.applyTheme().then(() => {
        // 普通账号只有默认配色：极光靠兑换码，其余是彩蛋，有人说清楚免得乱找
        const hint = document.getElementById("theme-card-hint");
        if (hint && !MC.themeAdmin) {
          hint.textContent = "极光用爱发电兑换码换；其余隐藏主题是彩蛋，条件到了自己出现";
        }
        renderThemes();
        initRedeemAdmin();
      }).catch(() => {});
    }

    /* 管理员发码：一次 100 个，生成完直接复制；列表只显示批次，不铺码 */
    function initRedeemAdmin() {
      const box = document.getElementById("redeem-admin");
      if (!box || !MC.themeAdmin) return;
      box.hidden = false;
      const msg = document.getElementById("redeem-admin-msg");
      const host = document.getElementById("redeem-codes");
      let batches = [];

      const copyText = async (text) => {
        try { await navigator.clipboard.writeText(text); return true; } catch (e) {
          try {
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand("copy");
            ta.remove();
            return ok;
          } catch (_) { return false; }
        }
      };

      const group = (list) => {
        const map = new Map();
        (list || []).forEach((x) => {
          const key = x.batch || ("old:" + (x.note || "") + ":" + (x.created || ""));
          if (!map.has(key)) map.set(key, { key, note: x.note || "未标注", created: x.created || "", items: [] });
          map.get(key).items.push(x);
        });
        return Array.from(map.values()).sort((a, b) => (b.created || "").localeCompare(a.created || ""));
      };

      const draw = (list) => {
        batches = group(list);
        if (!host) return;
        if (!batches.length) { host.innerHTML = '<p style="margin:8px 0 0;font-size:12.5px;color:var(--mc-text-muted)">还没有发过码。</p>'; return; }
        host.innerHTML = batches.slice(0, 8).map((b) => {
          const left = b.items.filter((x) => !x.used).length;
          const used = b.items.length - left;
          return '<div style="display:flex;gap:8px;align-items:center;justify-content:space-between;' +
            'padding:8px 10px;border-radius:10px;margin-top:6px;font-size:12.5px;' +
            'background:color-mix(in srgb, var(--mc-accent) 7%, transparent)">' +
            '<span><b>' + escHtml(b.note) + '</b>' +
            '<span style="color:var(--mc-text-muted)"> · ' + b.items.length + ' 个 · 剩 ' + left +
            (used ? ' · 已用 ' + used : '') + ' · ' + escHtml(b.created) + '</span></span>' +
            '<button class="btn-ghost" data-batch="' + escHtml(b.key) + '" type="button" style="padding:4px 10px;font-size:12px">复制本批</button>' +
            '</div>';
        }).join("") + (batches.length > 8 ? '<p style="margin:8px 0 0;font-size:12px;color:var(--mc-text-muted)">只显示最近 8 批，更早的码还能用，只是不再列出来。</p>' : "");
      };

      const escHtml = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
        ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

      const copyBatch = async (key) => {
        const b = batches.find((x) => x.key === key);
        if (!b) return false;
        const unused = b.items.filter((x) => !x.used).map((x) => x.code);
        if (!unused.length) { if (msg) msg.textContent = "这一批已经没有未用的码了。"; return false; }
        const ok = await copyText(unused.join("\n"));
        if (msg) {
          msg.textContent = ok ? "已复制「" + b.note + "」这一批 " + unused.length + " 个码。" : "浏览器不让自动复制，再点一次试试。";
          msg.style.color = ok ? "var(--mc-success)" : "var(--mc-danger)";
        }
        return ok;
      };

      if (host) host.onclick = (e) => {
        const btn = e.target && e.target.closest ? e.target.closest("button[data-batch]") : null;
        if (!btn) return;
        copyBatch(btn.getAttribute("data-batch"));
      };

      const load = async () => {
        try {
          const r = await MC.get("/api/redeem/list");
          draw(r.list || []);
        } catch (e) { if (msg) msg.textContent = "读取发码记录失败：" + e.message; }
      };

      const issue = document.getElementById("redeem-issue");
      const copyBtn = document.getElementById("redeem-copy");
      if (copyBtn) copyBtn.onclick = () => { if (batches[0]) copyBatch(batches[0].key); };

      if (issue) issue.onclick = async () => {
        const note = ((document.getElementById("redeem-note") || {}).value || "").trim();
        issue.disabled = true;
        try {
          const r = await MC.post("/api/redeem/issue", { count: 100, note });
          const codes = r.codes || [];
          const ok = await copyText(codes.join("\n"));
          if (msg) {
            msg.textContent = ok
              ? "已生成 " + codes.length + " 个并复制到剪贴板" + (note ? "（" + note + "）" : "") + "，直接粘到爱发电对应档位。"
              : "已生成 " + codes.length + " 个，但浏览器没让复制，点下面这一批的「复制本批」。";
            msg.style.color = ok ? "var(--mc-success)" : "var(--mc-danger)";
          }
          await load();
        } catch (e) {
          if (msg) { msg.textContent = "生成失败：" + e.message; msg.style.color = "var(--mc-danger)"; }
        } finally {
          issue.disabled = false;
        }
      };
      load();
    }

    const btn = document.getElementById("redeem");
    if (btn) {
      btn.onclick = async () => {
        const code = document.getElementById("code").value.trim();
        const msg = document.getElementById("redeem-msg");
        if (!code) { msg.textContent = "先填兑换码。"; return; }
        try {
          const r = await MC.post("/api/redeem", { code });
          msg.textContent = (r.ok ? "✓ " : "✗ ") + (r.msg || "");
          msg.style.color = r.ok ? "var(--mc-success)" : "var(--mc-danger)";
          if (r.ok) { await MC.applyTheme(); renderThemes(); }
        } catch (err) {
          msg.textContent = "兑换失败：" + err.message;
        }
      };
    }

    // 隐私说明入口：点开就地弹窗，跟更新说明一个手感、能往下翻，不再跳单独网址
    const priv = document.getElementById("btn-privacy");
    if (priv) priv.onclick = openPrivacy;

    // 进设置页就在后台把 privacy.html 拉好解析好，点的时候直接画，不出现「加载中」。
    // 内容仍以 privacy.html 为单一来源，改隐私页弹窗自动跟着变。
    let privCache = null;
    const parsePrivacy = (html) => {
      const doc = new DOMParser().parseFromString(html, "text/html");
      const main = doc.querySelector("main.doc");
      if (!main) return null;
      const h1 = main.querySelector("h1"); if (h1) h1.remove();
      const srcStyle = doc.querySelector("style");
      return { html: main.outerHTML, css: srcStyle ? srcStyle.textContent : "" };
    };
    fetch("privacy.html", { cache: "no-cache" }).then((r) => r.text())
      .then((html) => { privCache = parsePrivacy(html); }).catch(() => {});

    // 隐私说明弹窗：复用更新说明那套玻璃弹窗（mc-rel-*）。点空白、右上角 ×、Esc 都能关；
    // 打开时把背景冻在原滚动位置，不跳顶；内容带和更新说明一样的逐条上浮动画。
    function openPrivacy() {
      if (document.querySelector(".mc-rel-mask")) return;
      if (!document.querySelector('link[href*="release.css"]')) {
        const l = document.createElement("link");
        l.rel = "stylesheet"; l.href = "assets/release.css?v=1289";
        document.head.appendChild(l);
      }
      const mask = document.createElement("div");
      mask.className = "mc-rel-mask";
      mask.setAttribute("role", "dialog");
      mask.setAttribute("aria-modal", "true");
      mask.setAttribute("aria-label", "隐私说明");
      const card = document.createElement("div");
      card.className = "mc-rel-card";
      card.innerHTML =
        '<div class="mc-rel-head"><span class="mc-rel-kicker">隐私说明</span>' +
        '<button class="mc-rel-x" type="button" data-close aria-label="关闭隐私说明" title="关闭" style="margin-left:auto">' +
        '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>' +
        '</button></div>' +
        '<div class="mc-rel-body" id="mc-priv-body" style="padding-top:6px;padding-bottom:26px"></div>';
      mask.appendChild(card);
      document.body.appendChild(mask);

      // 锁背景：只关 overflow 并把 body.scrollTop 按回原位（真实滚动条在 body 上），
      // 背景冻在原地不跳顶，玻璃照旧能糊到背后的字
      const scrollY = document.body.scrollTop || document.documentElement.scrollTop || window.scrollY || 0;
      document.documentElement.classList.add("mc-rel-lock");
      document.body.scrollTop = scrollY;
      requestAnimationFrame(() => requestAnimationFrame(() => mask.classList.add("on")));

      const body = card.querySelector("#mc-priv-body");
      const render = (data) => {
        body.innerHTML = "";
        const flat = document.createElement("style");
        flat.textContent =
          "#mc-priv-body .mc-priv-h{margin:16px 0 6px;font-size:14px;font-weight:700;color:var(--mc-text);}" +
          "#mc-priv-body .mc-priv-h:first-child{margin-top:2px;}" +
          "#mc-priv-body .mc-rel-item{align-items:flex-start;}" +
          "#mc-priv-body .mc-priv-txt{flex:1 1 auto;min-width:0;overflow-wrap:anywhere;}" +
          "#mc-priv-body .mc-rel-sum{margin-bottom:10px;}" +
          "#mc-priv-body a{color:inherit;}" +
          "#mc-priv-body code{font-size:12.5px;padding:1px 5px;border-radius:5px;background:rgba(127,127,127,.14);}" +
          "#mc-priv-body .mc-priv-anim{opacity:1;transform:none;}" +
          ".mc-rel-mask.on #mc-priv-body .mc-priv-anim{animation:mcRelUp .5s cubic-bezier(.2,.9,.25,1) backwards;animation-delay:calc(var(--i,0)*55ms + 150ms);}" +
          "[data-anim='off'] #mc-priv-body .mc-priv-anim{animation:none;opacity:1;transform:none;}";
        body.appendChild(flat);
        // 不再搬 privacy.html 的 .doc 样式和内层卡片：直接改用更新说明那套 mc-rel-* 排版，
        // 只是把字换掉，渲染路径与更新说明完全一致，字边不再落在透明层上
        const wrap = document.createElement("div");
        wrap.innerHTML = data.html;
        const doc = wrap.firstElementChild;
        let i = 0;
        const push = (el) => { el.classList.add("mc-priv-anim"); el.style.setProperty("--i", i++); body.appendChild(el); };
        const item = (html) => {
          const d = document.createElement("div");
          d.className = "mc-rel-item";
          d.innerHTML = '<span class="mc-rel-dot"></span><span class="mc-priv-txt">' + html + "</span>";
          push(d);
        };
        const walk = (node) => {
          Array.from(node.children).forEach((el) => {
            const tag = el.tagName;
            if (tag === "H1") return;
            if (tag === "H2" || tag === "H3") {
              const h = document.createElement("div");
              h.className = "mc-priv-h"; h.textContent = el.textContent; push(h);
            } else if (tag === "UL" || tag === "OL") {
              Array.from(el.children).forEach((li) => item(li.innerHTML));
            } else if (el.classList.contains("sub")) {
              const s = document.createElement("p");
              s.className = "mc-rel-sum"; s.innerHTML = el.innerHTML; push(s);
            } else if (el.classList.contains("card")) {
              walk(el);
            } else {
              item(el.innerHTML);
            }
          });
        };
        walk(doc);
      };
      if (privCache) render(privCache);
      else {
        body.innerHTML = '<p style="font-size:13px;color:var(--mc-text-muted)">加载中…</p>';
        fetch("privacy.html", { cache: "no-cache" }).then((r) => r.text()).then((html) => {
          const data = parsePrivacy(html);
          if (!data) { body.innerHTML = '<p style="font-size:13px;color:var(--mc-danger)">加载失败，请稍后再试。</p>'; return; }
          privCache = data; render(data);
        }).catch(() => { body.innerHTML = '<p style="font-size:13px;color:var(--mc-danger)">加载失败，请稍后再试。</p>'; });
      }

      let closed = false;
      const close = () => {
        if (closed) return; closed = true;
        mask.classList.remove("on");
        document.documentElement.classList.remove("mc-rel-lock");
        document.body.scrollTop = scrollY;
        document.documentElement.scrollTop = scrollY;
        const done = () => mask.remove();
        if (document.documentElement.getAttribute("data-anim") === "off") done();
        else setTimeout(done, 320);
      };
      card.addEventListener("click", (e) => { if (e.target.closest("[data-close]")) close(); });
      mask.addEventListener("click", (e) => { if (e.target === mask) close(); });
      document.addEventListener("keydown", function keys(e) {
        if (!document.contains(mask)) { document.removeEventListener("keydown", keys); return; }
        if (e.key === "Escape") { close(); document.removeEventListener("keydown", keys); }
      });
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();


