/* 二维码浏览量助手
 *
 * v4.4.1 改动：
 *  - 重进页面兜底：先用 localStorage 的 qv_last_job_id 起一个"恢复中…"
 *    遮罩，不再空白等 10+ 秒；后台去 /api/qr/current 求证后接管或关掉。
 *  - 竞态保护：qvStart 点击时若 5s 内 IIFE 正在查 current，
 *    qvStart 直接退避（不再发新 start），避免与恢复路径打架。
 *  - 侧边栏 cn_name：DOMContentLoaded 后异步从 /api/status 补，
 *    不再卡 SSR 模板渲染。
 */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);

  // ---------- 侧边栏抽屉开关（本页此前漏绑，汉堡点击无效） ----------
  const qvSidebar = document.getElementById("sidebar");
  const qvMask = document.getElementById("sidebarMask");
  const qvToggle = document.getElementById("btnToggle");
  const qvOpenSb = () => {
    if (qvSidebar) qvSidebar.classList.add("open");
    if (qvMask) qvMask.classList.add("show");
  };
  const qvCloseSb = () => {
    if (qvSidebar) qvSidebar.classList.remove("open");
    if (qvMask) qvMask.classList.remove("show");
  };
  if (qvToggle) qvToggle.addEventListener("click", qvOpenSb);
  if (qvMask) qvMask.addEventListener("click", qvCloseSb);

  const state = { entries: [], count: 50, jobId: null, timer: null };
  const JOB_LS_KEY = "qv_last_job_id";
  const RACE_WINDOW_MS = 5000;
  let recoverInflight = false;   // IIFE 正在查 /api/qr/current
  let recoverStartAt = 0;        // IIFE 起始时间（用于 5s 窗口）

  // ---------- 次数选择 ----------
  const counts = $("qvCounts");
  counts.addEventListener("click", (e) => {
    const b = e.target.closest(".th-opt");
    if (!b) return;
    counts.querySelectorAll(".th-opt").forEach((x) => x.classList.remove("qv-sel"));
    b.classList.add("qv-sel");
    if (b.dataset.n === "custom") {
      $("qvCustom").hidden = false;
      $("qvCustom").focus();
    } else {
      $("qvCustom").hidden = true;
      state.count = parseInt(b.dataset.n, 10);
    }
  });
  $("qvCustom").addEventListener("input", (e) => {
    let v = parseInt(e.target.value || "0", 10);
    if (v > 1000) v = 1000;
    state.count = v;
  });

  // ---------- 收集链接 ----------
  function gatherLinks() {
    const txt = ($("qvLinks").value || "")
      .split(/[\s,;，；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return txt;
  }

  // ---------- 图片本地解码 ----------
  async function decodeFile(file) {
    if (window.ensureJsQR) await window.ensureJsQR();   // v5.6.7 按需加载 jsQR
    return new Promise((resolve) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        try {
          const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
          const w = Math.round(img.width * scale);
          const h = Math.round(img.height * scale);
          const c = document.createElement("canvas");
          c.width = w; c.height = h;
          const ctx = c.getContext("2d", { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, w, h);
          const data = ctx.getImageData(0, 0, w, h);
          const code = window.jsQR ? window.jsQR(data.data, w, h, { inversionAttempts: "attemptBoth" }) : null;
          URL.revokeObjectURL(url);
          resolve(code && code.data ? code.data : "");
        } catch (err) {
          URL.revokeObjectURL(url);
          resolve("");
        }
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(""); };
      img.src = url;
    });
  }

  $("qvPick").addEventListener("click", () => $("qvFile").click());
  $("qvShoot").addEventListener("click", () => $("qvCamera").click());

  async function handleFiles(files) {
    files = Array.from(files || []);
    if (!files.length) return;
    $("qvFileHint").textContent = `解码 ${files.length} 张图中…`;
    const got = [];
    for (const f of files) {
      const d = await decodeFile(f);
      if (d) got.push(d);
    }
    // 合并进 textarea（去重）
    const existing = new Set(gatherLinks());
    const merged = gatherLinks();
    got.forEach((g) => { if (!existing.has(g)) { merged.push(g); existing.add(g); } });
    $("qvLinks").value = merged.join("\n");
    $("qvFileHint").textContent = `识别 ${got.length}/${files.length}，已加入${got.length ? "" : "（有图未识别，可手动粘贴）"}`;
    await validate();
  }

  $("qvFile").addEventListener("change", (e) => handleFiles(e.target.files));
  $("qvCamera").addEventListener("change", (e) => handleFiles(e.target.files));

  // ---------- 校验并列出码 ----------
  async function validate() {
    const entries = [...new Set(gatherLinks())];
    const msg = $("qvDecodeMsg");
    const list = $("qvList");
    list.innerHTML = "";
    state.entries = [];
    if (!entries.length) { msg.textContent = ""; return []; }
    msg.className = "msg";
    msg.textContent = "识别码类型中…";
    try {
      const r = await fetch("/api/qr/resolve", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entries }),
      });
      const j = await r.json();
      if (!r.ok) { msg.textContent = j.error || "识别失败"; return []; }
      const good = [];
      j.items.forEach((it) => {
        const div = document.createElement("div");
        div.className = "qv-item " + (it.ok ? "ok" : "bad");
        let tag;
        if (it.kind === "hall") tag = "数字展馆";
        else if (it.kind === "activity") tag = it.activity_id.slice(-8);
        else tag = "";
        div.textContent = (it.ok ? "✅ " : "⚠️ 不支持 ") +
          (tag ? tag + " · " : "") + it.entry.slice(0, 42);
        list.appendChild(div);
        if (it.ok) good.push(it.entry);
      });
      state.entries = good;
      const badN = j.items.length - good.length;
      msg.className = "msg " + (good.length ? "ok" : "");
      msg.textContent = good.length
        ? `可刷 ${good.length} 个活动码` + (badN ? `，${badN} 个不支持已忽略` : "")
        : "没有可刷的云工作室活动码";
      return good;
    } catch (err) {
      msg.textContent = "识别请求失败：" + err.message;
      return [];
    }
  }
  $("qvLinks").addEventListener("blur", validate);

  function fmtEta(sec) {
    if (!sec || sec <= 0) return "即将完成";
    const m = Math.round(sec / 60);
    if (m < 1) return "约 1 分钟";
    return `约 ${m} 分钟`;
  }

  // ---------- 锁定卡 ----------
  function showLock() {
    $("qvLock").hidden = false;
    document.body.classList.add("qv-locked");
  }
  function hideLock() {
    $("qvLock").hidden = true;
    document.body.classList.remove("qv-locked");
  }

  function renderState(s, finishedText) {
    $("qvDone").textContent = s.done;
    $("qvOk").textContent = s.ok;
    $("qvTotal").textContent = s.total;
    $("qvBarIn").style.width = Math.round((s.done / s.total) * 100) + "%";
    if (s.logs && s.logs.length) $("qvLockLog").textContent = s.logs.slice(-4).join("\n");
    if (finishedText) {
      $("qvLockTitle").textContent = finishedText;
      $("qvLockEta").textContent = "";
    } else {
      $("qvLockTitle").textContent = "正在刷浏览量…";
      $("qvLockEta").textContent = "预估剩余 " + fmtEta(s.eta_seconds);
    }
  }

  function startPolling(jobId) {
    state.jobId = jobId;
    try { localStorage.setItem(JOB_LS_KEY, jobId); } catch (_) {}
    clearInterval(state.timer);
    const tick = async () => {
      try {
        const r = await fetch(`/api/qr/status/${jobId}`);
        const s = await r.json();
        if (s.error) { finish(`查询失败：${s.error}`); return; }
        if (s.status === "running") { renderState(s); return; }
        renderState(s, s.status === "cancelled"
          ? `已停止（完成 ${s.done}/${s.total}，成功 ${s.ok}）`
          : s.status === "error"
            ? "任务异常：" + ((s.logs && s.logs.slice(-1)[0]) || "")
            : `✅ 全部完成！成功 ${s.ok}/${s.total}。浏览量约 20–40 分钟后到账，请稍后核对。`);
        finish(null);
      } catch (err) { /* 网络抖动继续 */ }
    };
    state.timer = setInterval(tick, 3000);
    tick();
  }

  function finish(text) {
    clearInterval(state.timer); state.timer = null;
    if (text) $("qvLockTitle").textContent = text;
    $("qvStop").textContent = "完成";
    $("qvStop").classList.add("qv-done-btn");
    state.jobId = null;
    try { localStorage.removeItem(JOB_LS_KEY); } catch (_) {}
  }

  $("qvStop").addEventListener("click", async () => {
    if (state.jobId) {
      await fetch(`/api/qr/cancel/${state.jobId}`, { method: "POST" });
    } else {
      hideLock();
      $("qvStop").textContent = "停止任务";
      $("qvStop").classList.remove("qv-done-btn");
    }
  });

  // ---------- 开始（v4.4.1：5s 竞态窗口保护） ----------
  $("qvStart").addEventListener("click", async () => {
    // 若 IIFE 正在查 /api/qr/current 且仍在 5s 窗口内 → 不重复提交，交给恢复路径
    if (recoverInflight && (Date.now() - recoverStartAt) < RACE_WINDOW_MS) {
      return;
    }
    const good = await validate();
    if (!good.length) { alert("请先添加可识别的二维码（活动码或数字展馆码）"); return; }
    let n = state.count;
    if (!$("qvCustom").hidden) n = parseInt($("qvCustom").value || "0", 10);
    if (!n || n < 1) { alert("请输入有效的次数（1-1000）"); return; }
    state.count = n;
    $("qvStop").textContent = "停止任务";
    $("qvStop").classList.remove("qv-done-btn");
    $("qvLockTitle").textContent = "正在刷浏览量…";
    showLock();
    try {
      const r = await fetch("/api/qr/start", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entries: good, count: n, gap_min: 10, gap_max: 20 }),
      });
      const j = await r.json();
      if (!r.ok || j.error) { hideLock(); alert(j.error || "启动失败"); return; }
      renderState(j.state);
      startPolling(j.job_id);
    } catch (err) {
      hideLock(); alert("启动失败：" + err.message);
    }
  });

  // ---------- 重进页面：localStorage 兜底 + 服务器求证（v4.4.1） ----------
  (async () => {
    recoverInflight = true;
    recoverStartAt = Date.now();
    let lastFromLs = null;
    try {
      // (1) 立即用 localStorage 兜底 —— 即使 worker 慢也给用户"没死"反馈
      try { lastFromLs = localStorage.getItem(JOB_LS_KEY); } catch (_) {}
      if (lastFromLs) {
        $("qvStop").textContent = "停止任务";
        $("qvStop").classList.remove("qv-done-btn");
        $("qvLockTitle").textContent = "正在恢复上次任务…";
        $("qvLockEta").textContent = "";
        showLock();
        startPolling(lastFromLs);
      }
      // (2) 后台去服务器求证 —— 命中 running 接管；不存在/已结束关兜底
      const r = await fetch("/api/qr/current");
      const j = await r.json();
      const job = j && j.job;
      if (!job) {
        if (lastFromLs) { hideLock(); try { localStorage.removeItem(JOB_LS_KEY); } catch (_) {} }
        return;
      }
      if (job.status === "running") {
        $("qvLockTitle").textContent = "正在刷浏览量…";
        startPolling(job.job_id);
      } else {
        // 已结束：若 localStorage 兜底还在，关掉；并在锁屏标题里给个轻提示
        if (lastFromLs) {
          hideLock();
          try { localStorage.removeItem(JOB_LS_KEY); } catch (_) {}
        }
        if (job.status === "cancelled" || job.status === "error") {
          $("qvLockTitle").textContent =
            `上次任务${job.status === "cancelled" ? "已停止" : "异常"}（${job.done}/${job.total}，成功 ${job.ok}）`;
        }
      }
    } catch (err) {
      // 网络问题 —— 兜底遮罩继续轮询兜底 jobId，不打扰用户
    } finally {
      recoverInflight = false;
    }
  })();

  // ---------- 历史流水（v4.5） ----------
  const STATUS_META = {
    done: { dot: "ok", text: "成功" },
    running: { dot: "run", text: "进行中" },
    cancelled: { dot: "warn", text: "已停止" },
    error: { dot: "bad", text: "失败" },
  };

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function kindLabel(it) {
    if (it.kind === "hall") return "数字展馆";
    return it.label ? "活动 " + esc(it.label.slice(-8)) : "云工作室活动";
  }

  function rowHtml(it) {
    // 成功粒度：ok==count 全成功 / 0 全失败 / 中间部分成功
    let cls = it.status;
    let dot = (STATUS_META[it.status] || {}).dot || "run";
    let stText = (STATUS_META[it.status] || {}).text || it.status;
    if (it.status === "done") {
      if (it.ok <= 0) { dot = "bad"; stText = "失败"; }
      else if (it.ok < it.count) { dot = "warn"; stText = "部分成功"; }
    }
    const time = it.ended_at && it.ended_at !== it.started_at
      ? `${esc(it.started_at)} → ${esc(it.ended_at)}`
      : esc(it.started_at || "");
    return (
      `<div class="qh-row qh-${esc(cls)}">` +
        `<div class="qh-row-top">` +
          `<span class="qh-dot qh-dot-${dot}"></span>` +
          `<span class="qh-kind">${kindLabel(it)}</span>` +
          `<span class="qh-stat qh-stat-${dot}">${stText}</span>` +
        `</div>` +
        `<a class="qh-url" href="${esc(it.full_url)}" target="_blank" rel="noopener" title="${esc(it.full_url)}">${esc(it.full_url)}</a>` +
        `<div class="qh-row-bot">` +
          `<span class="qh-count">成功 ${it.ok}/${it.count} 次</span>` +
          `<span class="qh-time">${time}</span>` +
        `</div>` +
      `</div>`
    );
  }

  async function openHistory() {
    const mask = $("qhMask"), body = $("qhBody");
    if (!mask || !body) return;
    mask.hidden = false;
    body.innerHTML = '<div class="qh-empty">加载中…</div>';
    try {
      const r = await fetch("/api/qr/history?limit=30");
      const j = await r.json();
      if (!r.ok) { body.innerHTML = `<div class="qh-empty">${esc(j.error || "加载失败")}</div>`; return; }
      const items = j.items || [];
      if (!items.length) {
        body.innerHTML = '<div class="qh-empty">还没有刷码记录，跑完一次就会出现在这里 📈</div>';
        return;
      }
      body.innerHTML = items.map(rowHtml).join("");
    } catch (err) {
      body.innerHTML = `<div class="qh-empty">加载失败：${esc(err.message)}</div>`;
    }
  }

  function closeHistory() {
    const mask = $("qhMask");
    if (mask) mask.hidden = true;
  }

  const qhBtn = $("qvHistoryBtn");
  if (qhBtn) qhBtn.addEventListener("click", openHistory);
  const qhClose = $("qhClose");
  if (qhClose) qhClose.addEventListener("click", closeHistory);
  const qhMaskEl = $("qhMask");
  if (qhMaskEl) {
    qhMaskEl.addEventListener("click", (e) => { if (e.target === qhMaskEl) closeHistory(); });
  }

  // ---------- 侧边栏 cn_name 异步补全（v4.4.1：不阻塞首屏） ----------
  document.addEventListener("DOMContentLoaded", async () => {
    try {
      const r = await fetch("/api/status");
      const j = await r.json();
      if (j && j.cn_name) {
        const nameNode = document.querySelector(".sb-user-name");
        if (nameNode) nameNode.textContent = j.cn_name;
      }
    } catch (err) { /* 离线不打扰 */ }
  });
})();
