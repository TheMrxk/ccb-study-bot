// 基本培训模块（240 学时，v5.3.1）
// 口径：只有党性教育资源库（服务端固定 type=9）专题班计入基本培训。
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

function postForm(url, data = {}) {
  const body = new URLSearchParams(data);
  return fetch(url, { method: "POST", body }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  });
}

// ---------- 侧边栏（v2 子页面已移除侧边栏，DOM 不存在时安全跳过，不阻断业务） ----------
const sidebar = $("#sidebar"), mask = $("#sidebarMask");
const btnToggle = $("#btnToggle"), btnLogout = $("#btnLogout");
function openSb() { if (sidebar && mask) { sidebar.classList.add("open"); mask.classList.add("show"); } }
function closeSb() { if (sidebar && mask) { sidebar.classList.remove("open"); mask.classList.remove("show"); } }
btnToggle?.addEventListener("click", openSb);
mask?.addEventListener("click", closeSb);
$$(".sb-item.parent").forEach((p) => {
  p.addEventListener("click", () => {
    p.parentElement.querySelector(".sb-submenu")?.classList.toggle("open");
  });
});
$$(".placeholder").forEach((el) => {
  el.addEventListener("click", (e) => {
    e.preventDefault();
    alert(el.dataset.placeholder || "功能开发中");
  });
});
btnLogout?.addEventListener("click", async () => {
  await postForm("/api/logout");
  location.href = "/login";
});

// ---------- A. 学时仪表盘 ----------
async function loadHours() {
  try {
    const j = await (await fetch("/api/basic-train/hours")).json();
    if (!j.ok || !j.data) {
      $("#btRange").textContent = "学时读取失败";
      return null;
    }
    const d = j.data;
    $("#btActual").textContent = Number(d.actual).toFixed(2);
    $("#btStandard").textContent = Number(d.standard).toFixed(0);
    $("#btGap").textContent = Number(d.gap).toFixed(2);
    $("#btRange").textContent = `${d.date_value || ""} 周期`;
    const pct = Math.min(100, Number(d.rate_pct) || 0);
    $("#btProgInner").style.width = pct + "%";
    $("#btProgTxt").textContent = pct.toFixed(1) + "%";
    return d;
  } catch (err) {
    $("#btRange").textContent = "学时读取失败";
    return null;
  }
}

// ---------- B. 党性教育资源库（单池，换一换跨轮去重累积） ----------
const pool = new Map(); // knowledgeId -> item

function fmtHours(v) {
  const n = parseFloat(v);
  return isNaN(n) ? "—" : n.toFixed(1);
}

function cardHtml(it) {
  const cover = it.cover
    ? `<img class="cover-img" src="${it.cover}" alt="" loading="lazy">`
    : `<div class="cover-noimg">🎓</div>`;
  const meta = [
    it.hours != null ? `<span class="cover-meta-row">⏱ ${fmtHours(it.hours)} 学时</span>` : "",
    it.study_num != null ? `<span class="cover-meta-row">👥 ${Number(it.study_num).toLocaleString()} 人报名</span>` : "",
  ].filter(Boolean).join("");
  let btn;
  if (it.local_state === "playing") {
    btn = `<button class="btn small cover-locked" type="button" disabled>▶ 观看中</button>`;
  } else if (it.local_state === "done") {
    btn = `<button class="btn small ghost" type="button" disabled>✓ 已完成</button>`;
  } else if (it.local_state === "added") {
    btn = `<button class="btn small primary cover-learn js-learn" data-id="${it.id}">继续</button>`;
  } else {
    btn = `<button class="btn small primary cover-learn js-learn" data-id="${it.id}">学习</button>`;
  }
  return `
  <div class="cover-card${it.local_state === "playing" ? " is-playing" : ""}" data-id="${it.id}">
    <div class="cover-media">${cover}</div>
    <div class="cover-title" title="${it.title}">${it.title}</div>
    <div class="cover-meta cover-meta-stack">${meta}</div>
    ${btn}
  </div>`;
}

function skeleton(n = 6) {
  return Array.from({ length: n }, () => `
  <div class="cover-card sk-card" aria-hidden="true">
    <div class="cover-media sk-shimmer"></div>
    <div class="sk-shimmer sk-line" style="width:88%"></div>
    <div class="sk-shimmer sk-line" style="width:56%"></div>
    <div class="sk-shimmer sk-btn"></div>
  </div>`).join("");
}

function renderPool() {
  const grid = $("#btGrid"), msg = $("#btMsg");
  const items = Array.from(pool.values());
  $("#btPoolInfo").textContent = items.length
    ? `已累积 ${items.length} 个不重复专题班`
    : "";
  if (!items.length) {
    grid.innerHTML = `<p class="empty">暂无可学专题班。</p>`;
    msg.textContent = "";
    return;
  }
  grid.innerHTML = items.map(cardHtml).join("");
  msg.textContent = "";
}

async function fetchList(flag) {
  const grid = $("#btGrid"), msg = $("#btMsg");
  msg.textContent = ""; msg.className = "msg";
  const skTimer = setTimeout(() => { grid.innerHTML = skeleton(6); }, 250);
  try {
    const j = await (await fetch(
      `/api/basic-train/list?flag=${flag}`)).json();
    clearTimeout(skTimer);
    if (!j.ok) throw new Error(j.error || "加载失败");
    let added = 0;
    (j.items || []).forEach((it) => {
      if (!pool.has(it.id)) { pool.set(it.id, it); added += 1; }
      else { pool.set(it.id, { ...pool.get(it.id), ...it }); }
    });
    if (flag === 1 && added === 0) {
      msg.textContent = "换一换没有新班了，可重置列表后再试。";
      msg.className = "msg";
    }
    renderPool();
  } catch (err) {
    clearTimeout(skTimer);
    grid.innerHTML = "";
    msg.textContent = "加载失败：" + err.message;
    msg.className = "msg err";
  }
}

$("#btnShuffle")?.addEventListener("click", () => fetchList(1));
$("#btnReset")?.addEventListener("click", () => {
  pool.clear();
  fetchList(2);
});

// 学习：复用现有 /api/workshops/learn（报名+同步+开刷），成功跳主页
$("#btGrid")?.addEventListener("click", async (e) => {
  const btn = e.target.closest(".js-learn");
  if (!btn) return;
  const id = btn.dataset.id;
  btn.disabled = true;
  btn.textContent = "报名中…";
  try {
    await postForm("/api/workshops/learn", { workshop_id: id });
    btn.textContent = "已开始";
    location.href = window.v2go ? window.v2go("/") : "/";
  } catch (err) {
    btn.disabled = false;
    btn.textContent = "学习";
    alert("启动失败：" + err.message);
  }
});

// ---------- C. 一键补齐缺口 ----------
let fillTimer = null;
const fillModal = $("#fillModal"), fillProgressModal = $("#fillProgressModal");
function showModal(el) { el.classList.add("show"); }
function hideModal(el) { el.classList.remove("show"); }

$("#btnFillGap")?.addEventListener("click", async () => {
  const d = await loadHours();
  if (!d) { alert("学时数据读取失败，请稍后再试"); return; }
  if (d.gap <= 0) {
    $("#fillModalText").textContent = "当前基本培训学时已达标，无需补齐 🎉";
    $("#fillConfirm").classList.add("hidden");
  } else {
    $("#fillModalText").innerHTML =
      `当前还差 <b>${Number(d.gap).toFixed(2)} 学时</b>（已完成 ${Number(d.actual).toFixed(2)} / ${Number(d.standard).toFixed(0)}）。`;
    $("#fillConfirm").classList.remove("hidden");
  }
  showModal(fillModal);
});
$("#fillCancel")?.addEventListener("click", () => hideModal(fillModal));

const STAGE_TEXT = {
  init: "初始化…", hours: "读取学时缺口中…", collect: "换一换累积候选专题班…",
  learning: "报名并开刷中…", finished: "已完成", "already-complete": "学时已达标",
  "empty-pool": "候选池为空", "no-plan": "无可选计划", "token-expired": "登录已失效",
  "rate-limited": "触发平台限流，已暂停", fatal: "任务异常",
};

$("#fillConfirm")?.addEventListener("click", async () => {
  hideModal(fillModal);
  try {
    const j = await postForm("/api/basic-train/fill-gap");
    showModal(fillProgressModal);
    pollFill(j.job_id);
  } catch (err) {
    alert("启动补齐失败：" + err.message);
  }
});

function pollFill(jobId) {
  if (fillTimer) clearInterval(fillTimer);
  fillTimer = setInterval(async () => {
    try {
      const j = await (await fetch(
        `/api/basic-train/fill-gap/${jobId}/status`)).json();
      if (!j.ok) throw new Error(j.error || "状态读取失败");
      const job = j;
      $("#fillStage").textContent = STAGE_TEXT[job.stage] || job.stage;
      const detail = [];
      if (job.gap) detail.push(`缺口 ${Number(job.gap).toFixed(2)} 学时`);
      if (job.collected) detail.push(`候选 ${job.collected} 个`);
      if (job.total) detail.push(`计划 ${job.index || 0}/${job.total} 班`);
      if (job.current) detail.push(`当前：${job.current}`);
      $("#fillDetail").textContent = detail.join(" · ");
      const pct = job.total ? Math.min(100, Math.round((job.index / job.total) * 100)) : 0;
      $("#fillProgInner").style.width = pct + "%";
      $("#fillProgTxt").textContent = pct + "%";

      if (job.status === "done" || job.status === "error") {
        clearInterval(fillTimer); fillTimer = null;
        const ok = job.succeeded?.length || 0;
        const skip = job.skipped?.length || 0;
        const fail = job.errors?.length || 0;
        let html = `<p>✅ 成功报名开刷 <b>${ok}</b> 个班` +
          (job.planned_hours ? `，累计约 <b>${Number(job.planned_hours).toFixed(1)}</b> 学时` : "") +
          `。</p>`;
        if (skip) html += `<p>⏭️ ${skip} 个班无可刷视频已跳过。</p>`;
        if (fail) html += `<p style="color:#d9534f">⚠️ ${fail} 个班失败（见下）。</p>`;
        if (job.stage === "token-expired")
          html = `<p style="color:#d9534f">登录已失效，请重新登录后再试。</p>` + html;
        if (job.stage === "rate-limited")
          html = `<p style="color:#d9534f">触发平台限流，任务已安全暂停（已完成的班不受影响）。请稍后重新点击补齐，会从候选池继续。</p>` + html;
        if (job.stage === "empty-pool" || job.stage === "no-plan")
          html = `<p>资源库候选不足，无法凑满缺口，请多换几轮或手动选课。</p>`;
        if (job.skipped?.length) {
          html += `<div class="bt-fill-err">` +
            job.skipped.slice(0, 8).map((e) =>
              `<div>· ${e.title || e.id}：${e.reason}</div>`).join("") + `</div>`;
        }
        if (job.errors?.length) {
          html += `<div class="bt-fill-err">` +
            job.errors.slice(0, 8).map((e) =>
              `<div>· ${e.title || e.id}：${e.error}</div>`).join("") + `</div>`;
        }
        html += `<p class="bt-tip">学时到账有分钟级延迟，完成后关闭此窗可刷新页面查看最新进度。</p>`;
        $("#fillResult").innerHTML = html;
        $("#fillDoneBtn").classList.remove("hidden");
        loadHours();
      }
    } catch (err) {
      clearInterval(fillTimer); fillTimer = null;
      $("#fillStage").textContent = "状态读取失败：" + err.message;
    }
  }, 2000);
}

$("#fillDoneBtn")?.addEventListener("click", () => {
  hideModal(fillProgressModal);
  $("#fillDoneBtn").classList.add("hidden");
  $("#fillResult").innerHTML = "";
  fetchList(2);
});

// ---------- 初始化 ----------
loadHours();
fetchList(2);
