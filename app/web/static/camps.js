// 训练营广场（我报名进行中的营）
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
(async function fillName() {
  try {
    const st = await (await fetch("/api/status")).json();
    if (st.cn_name) {
      const el = $(".sb-user-name");
      if (el) el.textContent = st.cn_name;
    }
  } catch (_) {}
})();

const grid = $("#cpGrid"), msg = $("#cpMsg");
let scope = "mine";

// 我的 / 全部 切换
document.querySelectorAll("#cpScope .seg-btn").forEach((b) => {
  b.addEventListener("click", () => {
    if (b.classList.contains("active")) return;
    document.querySelectorAll("#cpScope .seg-btn").forEach((x) => x.classList.remove("active"));
    b.classList.add("active");
    scope = b.dataset.scope;
    load();
  });
});

function pct(v) {
  const n = parseFloat(v);
  return isNaN(n) ? 0 : Math.round(n);
}

function cardHtml(it) {
  const cover = it.cover
    ? `<img class="cover-img" src="${it.cover}" alt="" loading="lazy"
        onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'cover-noimg',textContent:'🎯'}))">`
    : `<div class="cover-noimg">🎯</div>`;
  const done = pct(it.process);
  // 已报名：进度条+进入学习；未报名（仅“全部”里出现）：加入并学习按钮
  const body = it.joined
    ? `<div class="camp-bar"><i style="width:${done}%"></i></div>
       <div class="cover-author">进度 ${done}%</div>
       <a class="btn small primary camp-enter" href="/camps/${it.id}">进入学习 ›</a>`
    : `<div class="cover-joined">未加入</div>
       <button type="button" class="btn small primary camp-join js-join" data-id="${it.id}" data-name="${(it.title||"").replace(/"/g,"")}">加入并学习</button>`;
  return `
  <div class="cover-card camp-card" data-id="${it.id}">
    <div class="cover-media">${cover}</div>
    <div class="cover-title" title="${it.title}">${it.title}</div>
    <div class="cover-meta cover-meta-stack">
      <span class="cover-meta-row">⏱ ${Number(it.hours || 0).toFixed(1)} 学时</span>
      ${it.joined && it.done_hours ? `<span class="cover-meta-row">✓ 已得 ${Number(it.done_hours).toFixed(1)}</span>` : ""}
    </div>
    ${body}
  </div>`;
}

function coverSkeleton(n = 6) {
  return Array.from({ length: n }, () => `
  <div class="cover-card sk-card" aria-hidden="true">
    <div class="cover-media sk-shimmer"></div>
    <div class="sk-shimmer sk-line" style="width:88%"></div>
    <div class="sk-shimmer sk-line" style="width:56%"></div>
    <div class="sk-shimmer sk-btn"></div>
  </div>`).join("");
}

async function load() {
  msg.textContent = "";
  msg.className = "msg";
  const skTimer = setTimeout(() => { grid.innerHTML = coverSkeleton(6); }, 250);
  try {
    const j = await (await fetch(`/api/camps?scope=${scope}`)).json();
    clearTimeout(skTimer);
    if (!j.ok) throw new Error(j.error || "加载失败");
    if (!j.items.length) {
      grid.innerHTML = "";
      msg.textContent = scope === "mine"
        ? "你还没有加入进行中的训练营，切到「全部训练营」看看。"
        : "暂无进行中的训练营。";
      return;
    }
    grid.innerHTML = j.items.map(cardHtml).join("");
    msg.textContent = "";
  } catch (err) {
    clearTimeout(skTimer);
    grid.innerHTML = "";
    msg.textContent = "加载失败：" + err.message;
  }
}

// 加入训练营：二次确认后报名，成功跳详情
grid.addEventListener("click", async (e) => {
  const btn = e.target.closest(".js-join");
  if (!btn) return;
  const id = btn.dataset.id;
  const name = btn.dataset.name || "该训练营";
  if (!confirm(`确定加入「${name}」吗？\n\n加入后该训练营（含可能的学习任务/考核）会出现在你的名下。`))
    return;
  btn.disabled = true;
  btn.textContent = "加入中…";
  try {
    const j = await postForm(`/api/camps/${id}/join`, {});
    if (j.ok) location.href = window.v2go ? window.v2go(`/camps/${id}`) : `/camps/${id}`;
    else throw new Error(j.error || "加入失败");
  } catch (err) {
    btn.disabled = false;
    btn.textContent = "加入并学习";
    alert("加入失败：" + err.message);
  }
});

$("#btnRefresh")?.addEventListener("click", load);
load();
