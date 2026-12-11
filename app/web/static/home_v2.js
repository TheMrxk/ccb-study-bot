// v5.5 新版页面（home_v2 / learn_board）公共脚本
// 职责：右侧抽屉开关、lg-navbar 玻璃透镜参数、底部 tab 跳转、搜索、公告通知、占位、退出。
// 侧边栏分组/会员卡/关于仍由公共 sidebar.js 负责，这里不重复绑定。
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

/* ---------------- jsQR 按需加载（v5.6.7 懒加载，避免 251K 随页全量加载） ----------------
   业务代码解码前 await ensureJsQR()，首次调用才动态插入脚本，之后复用全局 window.jsQR。
   返回 window.jsQR，失败返回 null（业务原本就有 null 兜底，不影响降级）。 */
let _jsqrPromise = null;
window.ensureJsQR = function () {
  if (window.jsQR) return Promise.resolve(window.jsQR);
  if (!_jsqrPromise) {
    _jsqrPromise = new Promise((resolve) => {
      const s = document.createElement("script");
      s.src = "/static/jsqr.min.js?v=" + (window.JSQR_BUILD || "20261211x");
      s.onload = () => resolve(window.jsQR || null);
      s.onerror = () => { _jsqrPromise = null; resolve(null); };
      document.body.appendChild(s);
    });
  }
  return _jsqrPromise;
};

function postForm(url, data = {}) {
  const body = new URLSearchParams(data);
  return fetch(url, { method: "POST", body }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  });
}

/* ---------------- v2 跳转适配 helper ----------------
   业务 JS 新旧页共用，里面写死的 location.href="/"、"/camps/id" 等旧路由，
   在 v2 页面里会把用户带回旧版。v2go() 在 /v2/ 上下文自动映射到对应 v2 路由，
   旧页面（非 /v2）调用时原样返回，零影响。挂到 window 供所有业务脚本共用。 */
const V2_ROUTE_MAP = {
  "/": "/",
  "/home-v2": "/",
  "/legacy": "/legacy",
  "/ai-settings": "/v2/ai-settings",
  "/play-settings": "/v2/play-settings",
  "/search": "/v2/search",
  "/capture": "/v2/capture",
  "/my-history": "/v2/my-history",
  "/qr-visit": "/v2/qr-visit",
  "/redeem": "/v2/redeem", // 会员兑换 v2 页
};
window.v2go = function (rawUrl) {
  const inV2 = location.pathname.startsWith("/v2/") ||
    location.pathname === "/home-v2" || location.pathname === "/" ||
    location.pathname === "/learn-board";
  if (!inV2) return rawUrl;
  // 精确命中
  if (V2_ROUTE_MAP[rawUrl] !== undefined) return V2_ROUTE_MAP[rawUrl];
  // 带查询串（如 /search?q=）
  const [path, qs] = rawUrl.split("?");
  if (V2_ROUTE_MAP[path] !== undefined) {
    return V2_ROUTE_MAP[path] + (qs ? "?" + qs : "");
  }
  // 动态前缀：/camps/{id}、/square/{kind}、/learn/{kind}、/exam/bank 等
  const dyn = ["/camps/", "/square/", "/learn/", "/central-train", "/online-train",
    "/basic-train", "/exam", "/workshops"];
  const hit = dyn.find((d) => path === d || path.startsWith(d));
  if (hit) {
    // 已经是 /v2 前缀则原样
    if (path.startsWith("/v2/")) return rawUrl;
    return "/v2" + path + (qs ? "?" + qs : "");
  }
  return rawUrl;
};

/* ---------------- v2 子页面顶部返回键：有历史回上一页，无历史兜底回枢纽 ---------------- */
(function initBack() {
  const btn = $("#btnV2Back");
  if (!btn) return;
  btn.addEventListener("click", () => {
    // 直接打开/无来源（history.length<=1）时回新主页枢纽，否则正常返回上一页
    if (document.referrer && history.length > 1) {
      history.back();
    } else {
      location.href = "/";
    }
  });
})();

/* ---------------- 右侧抽屉（手机优先，不做桌面固定） ---------------- */
(function initDrawer() {
  const sidebar = $("#sidebar");
  const mask = $("#sidebarMask");
  const btn = $("#btnToggle");
  if (!sidebar || !btn) return;
  const open = () => { sidebar.classList.add("open"); mask.classList.add("show"); };
  const close = () => { sidebar.classList.remove("open"); mask.classList.remove("show"); };
  btn.addEventListener("click", () =>
    sidebar.classList.contains("open") ? close() : open());
  mask.addEventListener("click", close);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close();
  });
})();

/* ---------------- 退出登录（复用旧 /api/logout） ---------------- */
const btnLogout = $("#btnLogout");
if (btnLogout) {
  btnLogout.addEventListener("click", async () => {
    await postForm("/api/logout").catch(() => {});
    location.href = "/login";
  });
}

/* ---------------- 占位项（学习排行 / 工具 / 我的 / 训练营二期） ---------------- */
document.addEventListener("click", (e) => {
  const el = e.target.closest(".js-placeholder, .sb-subitem.placeholder");
  if (!el) return;
  e.preventDefault();
  alert(el.dataset.placeholder || "功能开发中，敬请期待");
});

/* ---------------- 底部 lg-navbar：跳转 + 玻璃透镜参数注入 ---------------- */
(function initNavbar() {
  const nav = $("#nav");
  if (!nav) return;

  // 带 data-go 的按钮直接跳路由
  nav.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-go]");
    if (b) { location.href = b.dataset.go; }
  });

  // 组件硬编码 refraction:8，等 nav.glass 就绪后注入定稿参数 17-0.5-0.2-0.5
  const boost = () => {
    if (nav.glass) {
      nav.glass.update({
        refraction: 17, bezel: 0.5, curvature: 4,
        chroma: 0.2, specular: 0.5, specularWidth: 2,
      });
      return true;
    }
    return false;
  };
  if (!boost()) {
    let tries = 0;
    const timer = setInterval(() => {
      if (boost() || ++tries > 40) clearInterval(timer);
    }, 50);
  }
  nav.addEventListener("click", () => requestAnimationFrame(boost));
})();

/* ---------------- 顶部搜索：回车跳 v2 全站搜索 ---------------- */
(function initSearch() {
  const form = $("#topSearch");
  if (!form) return;
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("input", form);
    const kw = (input.value || "").trim();
    if (!kw) { input.focus(); return; }
    location.href = "/v2/search?q=" + encodeURIComponent(kw);
  });
})();

/* ---------------- 消息通知：复用公告模块 /api/announcement ---------------- */
(function initNotice() {
  const btn = $("#btnNotice");
  const modal = $("#noticeModal");
  if (!btn || !modal) return;
  const body = $("#noticeBody");
  const close = () => modal.classList.remove("show");
  btn.addEventListener("click", async () => {
    modal.classList.add("show");
    body.innerHTML = '<p class="tip dim">加载中…</p>';
    try {
      const a = await fetch("/api/announcement").then((r) => r.json());
      const items = a.items || [];
      body.innerHTML = items.length
        ? `<p class="tip dim" style="margin-bottom:8px">${a.version || ""} · ${a.date || ""}</p>` +
          `<ul class="announce-list">${items.map((t) => `<li>${t}</li>`).join("")}</ul>`
        : '<p class="tip dim">暂无新消息通知</p>';
    } catch (err) {
      body.innerHTML = '<p style="color:#d94438">通知加载失败，请稍后重试</p>';
    }
  });
  $("#closeNotice").addEventListener("click", close);
  modal.addEventListener("click", (e) => { if (e.target === modal) close(); });
})();

/* ---------------- 「+」自定义快捷功能占位弹层 ---------------- */
(function initCustom() {
  const btn = $("#btnCustom");
  const modal = $("#customModal");
  if (!btn || !modal) return;
  const close = () => modal.classList.remove("show");
  btn.addEventListener("click", () => modal.classList.add("show"));
  $("#closeCustom").addEventListener("click", close);
  modal.addEventListener("click", (e) => { if (e.target === modal) close(); });
})();

/* ---------------- 新主页 hero：环形按总学时加权，徽章按各列达标 ---------------- */
(function initHeroRing() {
  const ringNum = $("#ringNum");
  const ringProg = $("#ringProg");
  const badge = $("#heroBadge");
  const subtip = $("#heroSubtip");
  if (!ringProg) return;

  const metrics = $$(".metrics .metric");
  const isPlaceholder = (m) => {
    const t = $(".mstat", m).textContent;
    return t.includes("待接入") || t.includes("登录失效");
  };
  const countable = metrics.filter((m) => !isPlaceholder(m));
  let reached = 0;
  countable.forEach((m) => { if ($(".mstat.done", m)) reached++; });
  const CIRC = 238.76;

  // 三列都无数据（登录失效，hours_cards 为空）：不显示误导性进度
  if (!countable.length) {
    ringNum.textContent = "--";
    ringProg.style.strokeDashoffset = String(CIRC);
    badge.textContent = "学时暂不可用";
    subtip.textContent = "建行登录态失效，重新登录后恢复学时数据";
    return;
  }

  // 环形弧长：后端按 240+90+50 总目标加权算出的 ring_pct（每项达标封顶为 1 份）
  const ringPct = parseFloat(ringProg.dataset.ringPct || "0") || 0;
  ringProg.style.strokeDashoffset = String(CIRC * (1 - Math.min(100, ringPct) / 100));
  ringNum.textContent = ringPct.toFixed(1).replace(/\.0$/, "") + "%";

  const doneNames = metrics
    .filter((m) => $(".mstat.done", m))
    .map((m) => $(".mname", m).textContent);
  if (reached === countable.length) {
    badge.textContent = "✓ " + doneNames.join(" · ") + "已达标";
    subtip.textContent = "全部学时均已达标，再接再厉";
  } else if (reached > 0) {
    badge.textContent = doneNames.join(" · ") + "已达标";
    subtip.textContent = "部分学时已达标，其余进行中";
  } else {
    badge.textContent = "学时进行中";
    subtip.textContent = "本年度学时努力攒进度中";
  }
})();
