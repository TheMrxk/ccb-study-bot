// 全站搜索（课程/微课/专题班）——复用封面卡 + /api/capture 拉取链路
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

// ---- 搜索状态 ----
let keyword = "", kind = "course", page = 1, loading = false, hasMore = false, total = 0;
const LIMIT = 20;
const grid = $("#sqGrid"), msg = $("#sqMsg"), moreBtn = $("#btnMore");

// 进入时若 URL 带 q（首页搜索框跳来），自动填入并搜索
const initQ = new URLSearchParams(location.search).get("q") || "";
if (initQ) { $("#searchInput").value = initQ; keyword = initQ; }

function fmt(v, d = "—") {
  const n = parseFloat(v);
  return isNaN(n) ? d : n.toFixed(1);
}

function cardHtml(it) {
  const cover = it.cover
    ? `<img class="cover-img" src="${it.cover}" alt="" loading="lazy" onerror="this.outerHTML='<div class=cover-noimg>📘</div>'">`
    : `<div class="cover-noimg">${it.kind === "workshop" ? "🏛️" : "📘"}</div>`;
  // 学时、人数拆成独立两行，避免长度换行导致卡片高低不一、学习按钮错位
  const metaHtml = [
    it.hours ? `<span class="cover-meta-row">⏱ ${fmt(it.hours)} 学时</span>` : "",
    it.persons ? `<span class="cover-meta-row">👥 ${it.persons} 人学过</span>` : "",
  ].filter(Boolean).join("");
  const label = it.kind === "workshop" ? "加入并学习" : "学习";
  const btn = `<button class="btn small primary cover-learn"
      data-url="${encodeURI(it.knowledge_url)}" data-kind="${it.kind}">${label}</button>`;
  return `
  <div class="cover-card">
    <div class="cover-media">${cover}</div>
    <div class="cover-title" title="${it.title}">${it.title}</div>
    <div class="cover-meta cover-meta-stack">${metaHtml}</div>
    <div class="cover-author">${it.author ? "🎤 " + it.author : (it.dept || "")}</div>
    ${btn}
  </div>`;
}

function skeletonHtml(n = 8) {
  return Array.from({ length: n }, () => `
  <div class="cover-card sk-card" aria-hidden="true">
    <div class="cover-media sk-shimmer"></div>
    <div class="sk-shimmer sk-line" style="width:88%"></div>
    <div class="sk-shimmer sk-line" style="width:56%"></div>
    <div class="sk-shimmer sk-btn"></div>
  </div>`).join("");
}

async function load(reset = false) {
  if (loading) return;
  if (!keyword) { msg.textContent = "请输入关键词后再搜索。"; return; }
  loading = true;
  moreBtn.disabled = true;
  let skTimer = null;
  if (reset) {
    page = 1;
    skTimer = setTimeout(() => { grid.innerHTML = skeletonHtml(8); msg.textContent = ""; }, 250);
  }
  try {
    const q = new URLSearchParams(
      { q: keyword, kind, page, page_size: LIMIT });
    const j = await (await fetch(`/api/search?${q}`)).json();
    if (!j.ok) throw new Error(j.error);
    if (skTimer) clearTimeout(skTimer);
    if (reset) grid.innerHTML = "";
    grid.insertAdjacentHTML("beforeend", j.items.map(cardHtml).join(""));
    total = j.total || 0;
    hasMore = page * LIMIT < total && j.items.length > 0;
    if (reset) {
      msg.textContent = j.items.length
        ? `「${j.label}」共找到 ${total} 条与「${keyword}」相关的内容`
        : `没有找到与「${keyword}」相关的${j.label}，换个关键词或分类试试。`;
    }
  } catch (err) {
    if (skTimer) clearTimeout(skTimer);
    if (reset) grid.innerHTML = "";
    msg.textContent = "搜索失败：" + err.message;
    hasMore = false;
  } finally {
    loading = false;
    moreBtn.style.display = hasMore ? "" : "none";
    moreBtn.disabled = false;
  }
}

// 提交搜索
$("#searchForm")?.addEventListener("submit", (e) => {
  e.preventDefault();
  const kw = $("#searchInput").value.trim();
  if (!kw) { msg.textContent = "请输入关键词。"; return; }
  keyword = kw;
  load(true);
});

// 品类切换
document.querySelectorAll("#kindTabs .search-kind").forEach((b) => {
  b.addEventListener("click", () => {
    if (b.classList.contains("active")) return;
    document.querySelectorAll("#kindTabs .search-kind").forEach((x) => x.classList.remove("active"));
    b.classList.add("active");
    kind = b.dataset.kind;
    if (keyword) load(true);
  });
});

// 加载更多
moreBtn.addEventListener("click", () => { page += 1; load(false); });

// 点「学习/加入并学习」：复用 /api/capture（专题班链接含 workshop 关键字自动分流报名+同步+开刷）
grid.addEventListener("click", async (e) => {
  const btn = e.target.closest(".cover-learn");
  if (!btn) return;
  const url = decodeURIComponent(btn.dataset.url);
  const k = btn.dataset.kind;
  btn.disabled = true;
  btn.textContent = "开始中…";
  try {
    await postForm("/api/capture", { url, kind: k === "workshop" ? "" : k });
    location.href = window.v2go ? window.v2go("/") : "/";
  } catch (err) {
    btn.disabled = false;
    btn.textContent = k === "workshop" ? "加入并学习" : "学习";
    alert("启动失败：" + err.message);
  }
});

// 首页带 q 跳来时自动搜一次
if (initQ) load(true);
