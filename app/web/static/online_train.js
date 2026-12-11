// 网络自学独立页（年度学时，v5.4.1）
// 数据源：knowledge/centre/list 微课广场（分页，非换一换）；
// 单课学习走 /api/capture（capture 同步入库开刷）；
// 一键极速刷满复用 /api/auto-fill-online-fast（只刷微课、从短到长全并发）。
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const KIND = "wk";  // 本页只呈现微课

function postForm(url, data = {}) {
  const body = new URLSearchParams(data);
  return fetch(url, { method: "POST", body }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  });
}

// ---------- 侧边栏 ----------
const sidebar = $("#sidebar"), mask = $("#sidebarMask");
function openSb() { if (sidebar && mask) { sidebar.classList.add("open"); mask.classList.add("show"); } }
function closeSb() { if (sidebar && mask) { sidebar.classList.remove("open"); mask.classList.remove("show"); } }
$("#btnToggle")?.addEventListener("click", openSb);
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
$("#btnLogout")?.addEventListener("click", async () => {
  await postForm("/api/logout");
  location.href = "/login";
});

// ---------- A. 学时仪表盘（直读字段） ----------
async function loadHours() {
  try {
    const j = await (await fetch("/api/online-train/hours")).json();
    if (!j.ok || !j.data) {
      $("#otRange").textContent = "学时读取失败";
      return null;
    }
    const d = j.data;
    $("#otActual").textContent = Number(d.actual).toFixed(2);
    $("#otTarget").textContent = Number(d.target).toFixed(0);
    $("#otGap").textContent = Number(d.gap).toFixed(2);
    const pct = Math.min(100, Number(d.pct) || 0);
    $("#otProgInner").style.width = pct + "%";
    $("#otProgTxt").textContent = pct.toFixed(1) + "%";
    return d;
  } catch (err) {
    $("#otRange").textContent = "学时读取失败";
    return null;
  }
}

// ---------- B. 微课广场（分页 + 加载更多，跨页去重） ----------
const seen = new Set();
let offset = 0;
let loading = false;
let hasMore = true;
const PAGE = 20;

function fmtHours(v) {
  const n = parseFloat(v);
  return isNaN(n) ? "—" : n.toFixed(1);
}

function cardHtml(it) {
  const cover = it.cover
    ? `<img class="cover-img" src="${it.cover}" alt="" loading="lazy">`
    : `<div class="cover-noimg">🌐</div>`;
  const meta = [
    it.hours != null ? `<span class="cover-meta-row">⏱ ${fmtHours(it.hours)} 学时</span>` : "",
    it.persons != null ? `<span class="cover-meta-row">👥 ${Number(it.persons).toLocaleString()} 人学过</span>` : "",
  ].filter(Boolean).join("");
  let btn;
  if (it.local_state === "playing") {
    btn = `<button class="btn small cover-locked" type="button" disabled>▶ 观看中</button>`;
  } else if (it.local_state === "done") {
    btn = `<button class="btn small ghost" type="button" disabled>✓ 已完成</button>`;
  } else if (it.local_state === "added") {
    btn = `<button class="btn small primary cover-learn js-learn" data-url="${it.knowledge_url}">继续</button>`;
  } else {
    btn = `<button class="btn small primary cover-learn js-learn" data-url="${it.knowledge_url}">学习</button>`;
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

async function loadPage(reset = false) {
  if (loading || (!hasMore && !reset)) return;
  const grid = $("#btGrid"), msg = $("#btMsg"), moreBtn = $("#btnMore");
  loading = true;
  moreBtn.disabled = true;
  moreBtn.textContent = "加载中…";
  if (reset) {
    seen.clear(); offset = 0; hasMore = true; grid.innerHTML = "";
  }
  const skTimer = setTimeout(() => { if (!grid.children.length) grid.innerHTML = skeleton(6); }, 250);
  try {
    const q = new URLSearchParams({ offset: String(offset), limit: String(PAGE), show: "unlearned" });
    const j = await (await fetch(`/api/square/${KIND}?${q}`)).json();
    clearTimeout(skTimer);
    if (!j.ok) throw new Error(j.error || "加载失败");
    // 关键：数据返回前骨架可能已插入（接口慢时 250ms 定时器先触发），
    // 追加真实卡片前必须清掉所有残留骨架，否则骨架永久停在顶部闪烁。
    grid.querySelectorAll(".sk-card").forEach((el) => el.remove());
    const fresh = (j.items || []).filter((it) => !seen.has(it.id));
    fresh.forEach((it) => seen.add(it.id));
    if (fresh.length) grid.insertAdjacentHTML("beforeend", fresh.map(cardHtml).join(""));
    offset += (j.items || []).length;
    hasMore = !!j.has_more && (j.items || []).length >= PAGE;
    $("#btPoolInfo").textContent = `已加载 ${seen.size} 节未学微课`;
    msg.textContent = "";
    if (!seen.size) grid.innerHTML = `<p class="empty">暂无可学微课。</p>`;
  } catch (err) {
    clearTimeout(skTimer);
    grid.querySelectorAll(".sk-card").forEach((el) => el.remove());
    if (!grid.children.length) grid.innerHTML = "";
    msg.textContent = "加载失败：" + err.message;
    msg.className = "msg err";
  } finally {
    loading = false;
    moreBtn.disabled = !hasMore;
    moreBtn.textContent = hasMore ? "加载更多" : "没有更多了";
  }
}

$("#btnMore")?.addEventListener("click", () => loadPage(false));
$("#btnReload")?.addEventListener("click", () => loadPage(true));

// 单课学习：capture 同步入库并整课开刷，成功跳主页
$("#btGrid")?.addEventListener("click", async (e) => {
  const btn = e.target.closest(".js-learn");
  if (!btn) return;
  const path = btn.dataset.url;
  btn.disabled = true;
  btn.textContent = "添加中…";
  try {
    await postForm("/api/capture", { url: "https://u.ccb.com" + path, kind: KIND });
    btn.textContent = "已开始";
    location.href = window.v2go ? window.v2go("/") : "/";
  } catch (err) {
    btn.disabled = false;
    btn.textContent = "学习";
    alert("启动失败：" + err.message);
  }
});

// ---------- C. 一键极速刷满（同步接口 + 倒计时锁定） ----------
const fillModal = $("#fillModal"), fillProgressModal = $("#fillProgressModal");
function showModal(el) { el.classList.add("show"); }
function hideModal(el) { el.classList.remove("show"); }
let countdownTimer = null;

$("#btnFillGap")?.addEventListener("click", async () => {
  const d = await loadHours();
  if (!d) { alert("学时数据读取失败，请稍后再试"); return; }
  if (d.gap <= 0) {
    $("#fillModalText").textContent = "当前网络自学学时已达标，无需刷满 🎉";
    $("#fillConfirm").classList.add("hidden");
  } else {
    $("#fillModalText").innerHTML =
      `当前还差 <b>${Number(d.gap).toFixed(2)} 学时</b>（已完成 ${Number(d.actual).toFixed(2)} / ${Number(d.target).toFixed(0)}）。`;
    $("#fillConfirm").classList.remove("hidden");
  }
  showModal(fillModal);
});
$("#fillCancel")?.addEventListener("click", () => hideModal(fillModal));

function startCountdown(seconds) {
  const t0 = Date.now();
  const render = () => {
    const elapsed = (Date.now() - t0) / 1000;
    if (elapsed >= seconds) {
      clearInterval(countdownTimer); countdownTimer = null;
      $("#fillStage").textContent = "数据仍在处理中，请勿退出页面…";
      return;
    }
    const left = Math.max(0, seconds - Math.floor(elapsed));
    const m = String(Math.floor(left / 60)).padStart(2, "0");
    const s = String(left % 60).padStart(2, "0");
    $("#fillStage").textContent = `正在选课并开刷，排队处理中 ${m}:${s}，请勿退出…`;
  };
  render();
  countdownTimer = setInterval(render, 500);
}

$("#fillConfirm")?.addEventListener("click", async () => {
  hideModal(fillModal);
  showModal(fillProgressModal);
  $("#fillResult").innerHTML = "";
  $("#fillDoneBtn").classList.add("hidden");
  startCountdown(120);  // 极速接口同步返回，2 分钟锁定兜底
  try {
    const res = await postForm("/api/auto-fill-online-fast");
    if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
    if (res.already_done) {
      hideModal(fillProgressModal);
      alert(res.message || "网络自学学时已满，无需补齐");
      return;
    }
    let html = `<p>当前已有 <b>${res.done_hours}</b> 学时，本次自动添加 <b>${res.started}</b> 节微课，` +
      `预计新增 <b>${res.got_hours}</b> 学时。</p>`;
    if (res.failed) html += `<p style="color:#d9534f;font-size:13px">${res.failed} 节添加失败，不影响其余微课。</p>`;
    html += `<p class="bt-tip">即将进入「正在观看」，学时到账有分钟级延迟。</p>`;
    $("#fillStage").textContent = "✅ 选课完成，已自动开刷";
    $("#fillResult").innerHTML = html;
    $("#fillDoneBtn").classList.remove("hidden");
    loadHours();
    loadPage(true);
  } catch (err) {
    if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
    $("#fillStage").textContent = "处理失败";
    $("#fillResult").innerHTML = `<p style="color:#d9534f">${err.message}</p>`;
    $("#fillDoneBtn").classList.remove("hidden");
  }
});

$("#fillDoneBtn")?.addEventListener("click", () => {
  hideModal(fillProgressModal);
  $("#fillResult").innerHTML = "";
});

// ---------- 初始化 ----------
loadHours();
loadPage(true);
