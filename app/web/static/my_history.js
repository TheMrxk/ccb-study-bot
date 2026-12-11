// 历史课程（hf「学习足迹 · 全部」实时数据）
const $ = (s) => document.querySelector(s);

function postForm(url, data = {}) {
  const body = new URLSearchParams(data);
  return fetch(url, { method: "POST", body }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  });
}

// ---- 侧边栏 ----
const sidebar = $("#sidebar"), mask = $("#sidebarMask");
const openSb = () => { if (sidebar && mask) { sidebar.classList.add("open"); mask.classList.add("show"); } };
const closeSb = () => { if (sidebar && mask) { sidebar.classList.remove("open"); mask.classList.remove("show"); } };
$("#btnToggle")?.addEventListener("click", openSb);
mask?.addEventListener("click", closeSb);
document.querySelectorAll(".sb-item.parent").forEach((p) =>
  p.addEventListener("click", () =>
    p.parentElement.querySelector(".sb-submenu")?.classList.toggle("open")));
$("#btnLogout")?.addEventListener("click", async () => {
  await postForm("/api/logout");
  location.href = "/login";
});

// 侧边栏用户名异步补全（SSR 传空，避免首屏阻塞）
(async function fillName() {
  try {
    const st = await (await fetch("/api/status")).json();
    if (st.cn_name) {
      const el = document.querySelector(".sb-user-name");
      if (el) el.textContent = st.cn_name;
    }
  } catch (_) {}
})();

// ---- 状态 ----
const KIND_LABEL = { workshop: "专题班", wk: "微课", course: "课程" };
const listEl = $("#mhList"), msgEl = $("#mhMsg"), moreBtn = $("#btnMore");
const typeBar = $("#mhTypes");
let page = 1, type = "", keyword = "", loading = false, hasMore = false;
const SIZE = 20;

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function timeOf(d) {
  // updateDate 形如 "2026-10-19 14:23:11"
  const m = String(d || "").match(/(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}))?/);
  return m ? { date: m[1], time: m[2] || "" } : { date: "", time: "" };
}

function rowHtml(it) {
  const { date, time } = timeOf(it.update_date);
  const cover = it.cover
    ? `<img class="mh-cover" src="${esc(it.cover)}" alt="" loading="lazy"
        onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'mh-cover mh-noimg',textContent:'📘'}))">`
    : `<div class="mh-cover mh-noimg">📘</div>`;
  let action;
  if (it.parseable) {
    const url = it.pc_url || it.h5_url || "";
    action = `<button class="btn small primary mh-learn" type="button"
        data-kind="${esc(it.kind)}"
        data-url="${esc(url)}" data-id="${esc(it.resource_id)}">学习</button>`;
  } else {
    action = `<span class="mh-na" title="该类型暂不支持自动学习">无法解析此课程</span>`;
  }
  const tag = it.parseable
    ? `<span class="kind-tag ${esc(it.kind)}">${KIND_LABEL[it.kind] || "课程"}</span>`
    : "";
  return `
  <div class="mh-row" data-date="${esc(date)}">
    ${cover}
    <div class="mh-info">
      <div class="mh-title-line">
        <span class="mh-title">${esc(it.name)}</span>
      </div>
      <div class="mh-sub">
        ${tag}
        ${it.duration ? `<span class="mh-dur">⏱ ${esc(it.duration)}</span>` : ""}
        <span class="mh-time">${esc(time)}</span>
      </div>
    </div>
    <div class="mh-action">${action}</div>
  </div>`;
}

// 按日期分组渲染（与建行足迹页一致：同一天归到同一日期标题下）
function render(items, reset) {
  if (reset) listEl.innerHTML = "";
  let lastDate = null;
  const existing = listEl.querySelector(".mh-day:last-child .mh-day-label")?.textContent;
  if (!reset && existing) lastDate = existing;
  const html = [];
  for (const it of items) {
    const { date } = timeOf(it.update_date);
    if (date && date !== lastDate) {
      html.push(`<div class="mh-day"><div class="mh-day-label">${esc(date)}</div></div>`);
      lastDate = date;
    }
    html.push(rowHtml(it));
  }
  listEl.insertAdjacentHTML("beforeend", html.join(""));
}

function rowSkeleton(n = 7) {
  return Array.from({ length: n }, () => `
  <div class="mh-row sk-row" aria-hidden="true">
    <div class="sk-shimmer sk-avatar"></div>
    <div class="sk-body">
      <div class="sk-shimmer" style="height:13px;width:85%;border-radius:5px"></div>
      <div class="sk-shimmer" style="height:11px;width:48%;border-radius:5px"></div>
    </div>
    <div class="sk-shimmer sk-action"></div>
  </div>`).join("");
}

async function load(reset = false) {
  if (loading) return;
  loading = true;
  let skTimer = null;
  if (reset) {
    page = 1; msgEl.textContent = ""; msgEl.className = "msg";
    skTimer = setTimeout(() => { listEl.innerHTML = rowSkeleton(7); }, 250);
  }
  moreBtn.disabled = true;
  try {
    const q = new URLSearchParams(
      { page, size: SIZE, type, keyword });
    const j = await (await fetch(`/api/my-history?${q}`)).json();
    if (skTimer) clearTimeout(skTimer);
    if (!j.ok) throw new Error(j.error || "加载失败");
    render(j.items, reset);
    hasMore = !!j.has_more;
    if (reset && !j.items.length) {
      msgEl.textContent = keyword ? "没有找到相关内容。" : "暂无学习足迹。";
    } else {
      msgEl.textContent = "";
    }
    page += 1;
  } catch (err) {
    if (skTimer) { clearTimeout(skTimer); listEl.innerHTML = ""; }
    if (reset) msgEl.textContent = "加载失败：" + err.message;
    else alert("加载失败：" + err.message);
  } finally {
    loading = false;
    moreBtn.hidden = !hasMore;
    moreBtn.disabled = false;
  }
}

// 类型筛选条
async function loadTypes() {
  try {
    const j = await (await fetch("/api/my-history/types")).json();
    if (!j.ok || !Array.isArray(j.types)) return;
    // 去重，「全部」常驻首位
    const seen = new Set();
    const chips = j.types
      .filter((t) => t.resourceType && !seen.has(t.resourceType) && seen.add(t.resourceType))
      .map((t) => `<button type="button" class="mh-type" data-type="${esc(t.resourceType)}">${esc(t.name)}</button>`)
      .join("");
    typeBar.insertAdjacentHTML("beforeend", chips);
  } catch (_) { /* 筛选条失败不阻塞列表 */ }
}

typeBar.addEventListener("click", (e) => {
  const b = e.target.closest(".mh-type");
  if (!b || b.classList.contains("active")) return;
  typeBar.querySelectorAll(".mh-type").forEach((x) => x.classList.remove("active"));
  b.classList.add("active");
  type = b.dataset.type || "";
  load(true);
});

$("#searchForm")?.addEventListener("submit", (e) => {
  e.preventDefault();
  keyword = $("#searchInput").value.trim();
  load(true);
});

$("#btnRefresh")?.addEventListener("click", () => load(true));
moreBtn.addEventListener("click", () => load(false));

// 学习：直接拉取并自动开刷，成功跳主页
listEl.addEventListener("click", async (e) => {
  const btn = e.target.closest(".mh-learn");
  if (!btn) return;
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = "拉取中…";
  try {
    await postForm("/api/my-history/learn", {
      url: btn.dataset.url || "",
      resource_id: btn.dataset.id || "",
      kind: btn.dataset.kind || "",
    });
    location.href = window.v2go ? window.v2go("/") : "/";
  } catch (err) {
    btn.disabled = false;
    btn.textContent = old;
    alert("启动失败：" + err.message);
  }
});

loadTypes();
load(true);
