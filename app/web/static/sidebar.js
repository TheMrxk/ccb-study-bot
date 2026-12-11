// 公共侧边栏：分组展开/收起 + 当前页高亮 + v5.0 会员卡片渲染。
// 抽屉(汉堡)开关仍由各页面自己的脚本绑定，这里不重复绑定，避免一次点击触发两次。
(function () {
  // v5.7 全局会话守卫：任何 API 返回 401（未登录/会话过期/被篡改）自动跳登录页。
  // 登录页本身不拦截，避免循环跳转。
  if (!location.pathname.startsWith("/login")) {
    const _fetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const resp = await _fetch(...args);
      if (resp.status === 401) {
        const url = typeof args[0] === "string" ? args[0] : (args[0] && args[0].url) || "";
        if (url.startsWith("/api/")) location.href = "/login";
      }
      return resp;
    };
  }

  document.querySelectorAll(".sb-group .parent").forEach((p) => {
    p.addEventListener("click", (e) => {
      e.stopPropagation();
      p.parentElement.classList.toggle("open");
    });
  });

  // 默认全部收起；仅自动展开“当前页对应子菜单项”所在的分组
  const here = (location.pathname || "/").replace(/\/+$/, "") || "/";
  document.querySelectorAll(".sb-subitem").forEach((a) => {
    const href = (a.getAttribute("href") || "").replace(/\/+$/, "");
    if (href && href === here) {
      a.classList.add("active");
      const g = a.closest(".sb-group");
      if (g) g.classList.add("open");
    }
  });

  // ---- v5.0 会员卡片：从 /api/status 拉 membership 渲染到 #memberCard ----
  function fmtExpire(ts) {
    if (!ts) return "";
    const d = new Date(typeof ts === "number" && ts < 1e12 ? ts * 1000 : ts);
    if (isNaN(d.getTime())) return "";
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  async function renderMemberCard() {
    const box = document.getElementById("memberCard");
    if (!box) return;
    let data;
    try {
      const r = await fetch("/api/status");
      if (!r.ok) return;
      data = await r.json();
    } catch (e) {
      return; // 静默降级，不挡侧边栏
    }
    const m = data && data.membership;
    if (!m) return;

    if (m.private) {
      box.className = "mb-card private";
      box.href = "#";
      box.onclick = (e) => e.preventDefault();
      box.innerHTML =
        '<div class="mb-badge">🛡️</div><div class="mb-info">' +
        '<div class="mb-title">私有部署</div>' +
        '<div class="mb-desc">全部功能已解锁</div></div>';
      return;
    }

    if (m.active && m.plan === "member") {
      const exp = fmtExpire(m.expires_at);
      box.className = "mb-card member";
      box.href = "/redeem";
      box.innerHTML =
        '<div class="mb-badge">👑</div><div class="mb-info">' +
        '<div class="mb-title">会员有效</div>' +
        '<div class="mb-desc">' + (exp ? exp + " 到期" : "长期有效") +
        "</div></div><div class=\"mb-go\">›</div>";
    } else {
      box.className = "mb-card free";
      box.href = "/redeem";
      box.innerHTML =
        '<div class="mb-badge">🔒</div><div class="mb-info">' +
        '<div class="mb-title">非会员</div>' +
        '<div class="mb-desc">单节刷课 · 同时最多 3 个</div></div>' +
        '<div class="mb-go">升级会员</div>';
    }
  }

  // 侧边栏菜单加会员兑换入口：固定放在「主页」项之后（v5.0 按开哥要求调整位置）
  const nav = document.querySelector(".sb-nav");
  if (nav && !nav.querySelector('a[href="/redeem"]')) {
    const redeemLink = document.createElement("a");
    redeemLink.className = "sb-item";
    redeemLink.href = "/redeem";
    redeemLink.innerHTML = '<span class="sb-ico">💳</span>会员兑换';
    const homeLink = nav.querySelector('a.sb-item[href="/"]');
    if (homeLink && homeLink.nextSibling) {
      nav.insertBefore(redeemLink, homeLink.nextSibling);
    } else if (homeLink) {
      homeLink.after(redeemLink);
    } else {
      nav.insertBefore(redeemLink, nav.firstChild);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", renderMemberCard);
  } else {
    renderMemberCard();
  }

  /* ==================== 全局「关于」弹窗（v5.0 收口到公共脚本，所有页面统一） ==================== */
  // 历史问题：关于链接每个侧边栏都有，但弹窗 DOM/事件只在首页，导致其他页面点击无反应。
  // 现在由公共脚本动态注入弹窗并绑定，任何页面点「关于」都能弹出，内容同步公告板。
  function buildAboutModal() {
    if (document.getElementById("aboutModal")) return document.getElementById("aboutModal");
    const mask = document.createElement("div");
    mask.className = "modal-mask";
    mask.id = "aboutModal";
    mask.innerHTML =
      '<div class="modal-box">' +
      '  <div class="modal-title">关于</div>' +
      '  <div class="modal-body" id="aboutBody"><p class="tip dim">加载中…</p></div>' +
      '  <div class="modal-footer"><button class="btn primary" id="closeAbout" type="button">关闭</button></div>' +
      "</div>";
    document.body.appendChild(mask);
    mask.addEventListener("click", (e) => {
      if (e.target === mask) mask.classList.remove("show");
    });
    document.getElementById("closeAbout").addEventListener("click", () =>
      mask.classList.remove("show")
    );
    return mask;
  }

  async function openAbout() {
    const modal = buildAboutModal();
    const body = document.getElementById("aboutBody");
    body.innerHTML = '<p class="tip dim">加载中…</p>';
    modal.classList.add("show");
    try {
      // 并行拉版本与公告（公告即更新条目，关于与公告板共用同一数据源）
      const [vRes, aRes] = await Promise.all([
        fetch("/api/version"),
        fetch("/api/announcement"),
      ]);
      const v = await vRes.json();
      const a = await aRes.json();
      const items = (a.items || [])
        .map((t) => `<li>${t}</li>`)
        .join("");
      body.innerHTML =
        `<p style="font-weight:700;font-size:16px;margin-bottom:2px">${v.name || "建行学习 · 所向无敌"}</p>` +
        `<p class="tip dim" style="margin-bottom:10px">当前版本：${v.version}${a.date ? " · " + a.date : ""}</p>` +
        (items
          ? `<div class="about-update-title">本版本更新</div><ul class="announce-list about-list">${items}</ul>`
          : "") +
        '<p class="tip dim" style="margin-top:12px">学习有风险，使用后请及时修改密码。</p>';
    } catch (e) {
      body.innerHTML = '<p style="color:#d94438">信息加载失败，请稍后重试。</p>';
    }
  }

  function bindAboutLinks() {
    document.querySelectorAll("#openAbout").forEach((link) => {
      if (link.dataset.aboutBound) return;
      link.dataset.aboutBound = "1";
      link.addEventListener("click", (e) => {
        e.preventDefault();
        openAbout();
      });
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindAboutLinks);
  } else {
    bindAboutLinks();
  }
})();
