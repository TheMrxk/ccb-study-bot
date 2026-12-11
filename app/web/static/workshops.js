// 专题班广场
const $ = (s) => document.querySelector(s);

function postForm(url, data = {}) {
  const body = new URLSearchParams(data);
  return fetch(url, { method: "POST", body }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  });
}

// ---------- 侧边栏（复用 index 行为） ----------
const sidebar = $("#sidebar"), mask = $("#sidebarMask");
function openSb() { if (sidebar && mask) { sidebar.classList.add("open"); mask.classList.add("show"); } }
function closeSb() { if (sidebar && mask) { sidebar.classList.remove("open"); mask.classList.remove("show"); } }
$("#btnToggle")?.addEventListener("click", openSb);
mask?.addEventListener("click", closeSb);
// 折叠分组
document.querySelectorAll(".sb-item.parent").forEach((p) => {
  p.addEventListener("click", () => {
    p.parentElement.querySelector(".sb-submenu")?.classList.toggle("open");
  });
});
// 占位提示
document.querySelectorAll(".placeholder").forEach((el) => {
  el.addEventListener("click", (e) => {
    e.preventDefault();
    alert(el.dataset.placeholder || "功能开发中");
  });
});
$("#btnLogout")?.addEventListener("click", async () => {
  await postForm("/api/logout");
  location.href = "/login";
});

// ---------- 列表 ----------
const grid = $("#wsGrid"), msg = $("#wsMsg");
let showMode = "unlearned";

// 未学/全部 开关
document.querySelectorAll("#segShow .seg-btn").forEach((b) => {
  b.addEventListener("click", () => {
    if (b.classList.contains("active")) return;
    document.querySelectorAll("#segShow .seg-btn").forEach((x) => x.classList.remove("active"));
    b.classList.add("active");
    showMode = b.dataset.show;
    load();
  });
});

function fmtHours(v) {
  const n = parseFloat(v);
  return isNaN(n) ? "—" : n.toFixed(1);
}

function cardHtml(it) {
  const cover = it.cover
    ? `<img class="cover-img" src="${it.cover}" alt="" loading="lazy">`
    : `<div class="cover-noimg">📘</div>`;
  // 节数、课时拆独立两行，统一卡片高度，避免按钮错位
  const meta = [
    it.course_count ? `<span class="cover-meta-row">📚 ${it.course_count} 节课</span>` : "",
    it.total_hours ? `<span class="cover-meta-row">⏱ ${fmtHours(it.total_hours)} 课时</span>` : "",
  ].filter(Boolean).join("");
  // 已报名：显示真实进度；未报名：按钮即报名+开始
  const prog = (it.joined && it.my_progress != null)
    ? `<div class="cover-prog"><i style="width:${Math.min(100, it.my_progress)}%"></i><b>${Math.round(it.my_progress)}%</b></div>`
    : (it.joined ? `<div class="cover-joined">已报名</div>` : "");
  // 进程锁：本地在播 -> 「观看中」锁定；已添加未在播 -> 继续
  let btn;
  if (it.local_state === "playing") {
    btn = `<button class="btn small cover-locked" type="button" disabled>▶ 观看中</button>`;
  } else if (it.local_state === "added") {
    btn = `<button class="btn small primary cover-learn js-learn" data-id="${it.id}">继续</button>`;
  } else if (it.joined) {
    btn = `<button class="btn small primary cover-learn js-learn" data-id="${it.id}">继续学习</button>`;
  } else {
    btn = `<button class="btn small primary cover-learn js-learn" data-id="${it.id}">学习</button>`;
  }
  return `
  <div class="cover-card${it.local_state === "playing" ? " is-playing" : ""}" data-id="${it.id}">
    <div class="cover-media">${cover}</div>
    <div class="cover-title" title="${it.title}">${it.title}</div>
    <div class="cover-meta cover-meta-stack">${meta}</div>
    ${prog}
    ${btn}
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
  msg.textContent = ""; msg.className = "msg";
  const skTimer = setTimeout(() => { grid.innerHTML = coverSkeleton(6); }, 250);
  try {
    const j = await (await fetch(`/api/workshops?show=${showMode}`)).json();
    clearTimeout(skTimer);
    if (!j.items || !j.items.length) {
      grid.innerHTML = `<p class="empty">暂无可学专题班。</p>`;
    } else {
      grid.innerHTML = j.items.map(cardHtml).join("");
    }
    msg.textContent = "";
  } catch (err) {
    clearTimeout(skTimer);
    grid.innerHTML = "";
    msg.textContent = "加载失败：" + err.message;
    msg.className = "msg err";
  }
}

// 学习：报名 + 同步 + 刷课，完成后跳主页正在观看
grid.addEventListener("click", async (e) => {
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

$("#btnReload")?.addEventListener("click", load);
load();
