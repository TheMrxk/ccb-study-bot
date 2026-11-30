// /redeem 页：会员状态渲染 + 卡密兑换 + 侧边栏抽屉/退出（本页自包含）。
(function () {
  const $ = (id) => document.getElementById(id);

  function fmtExpire(ts) {
    if (!ts) return "";
    const d = new Date(typeof ts === "number" && ts < 1e12 ? ts * 1000 : ts);
    if (isNaN(d.getTime())) return "";
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  async function loadStatus() {
    const box = $("statusBody");
    try {
      const r = await fetch("/api/status");
      const d = await r.json();
      const m = d.membership;
      if (!m) {
        box.innerHTML = '<p class="msg">未登录</p>';
        return;
      }
      if (m.private) {
        box.innerHTML =
          '<div class="redeem-badge private">🛡️ 私有部署</div>' +
          '<p class="tip">当前为私有部署，全部功能已解锁，无需兑换。</p>';
        return;
      }
      if (m.active && m.plan === "member") {
        const exp = fmtExpire(m.expires_at);
        const featName = {
          course: "刷课", exam: "考试", ai_exam: "AI 考试",
          qr: "二维码", camp: "训练营",
        };
        const feats = (m.features || []).map((f) => featName[f] || f).join("、");
        box.innerHTML =
          '<div class="redeem-badge member">👑 会员有效</div>' +
          `<p class="tip">到期时间：<b>${exp || "长期有效"}</b></p>` +
          `<p class="dim">已开通：${feats || "全部功能"}</p>`;
      } else {
        box.innerHTML =
          '<div class="redeem-badge free">🔒 未开通会员</div>' +
          '<p class="tip">当前可浏览、加课与单节刷课（同时最多 3 个）。兑换卡密解锁全部批量功能。</p>';
      }
    } catch (e) {
      box.innerHTML = '<p class="msg">状态加载失败，请刷新重试</p>';
    }
  }

  async function onRedeem(e) {
    e.preventDefault();
    const code = $("cardCode").value.trim().toUpperCase();
    const msg = $("redeemMsg");
    const btn = $("redeemBtn");
    if (!code) {
      msg.textContent = "请输入卡密";
      msg.className = "msg err";
      return;
    }
    btn.disabled = true;
    btn.textContent = "兑换中…";
    msg.textContent = "";
    try {
      const r = await fetch("/api/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ card_code: code }),
      });
      const d = await r.json();
      if (r.ok && d.ok) {
        msg.textContent = "🎉 兑换成功，会员已生效！";
        msg.className = "msg ok";
        $("cardCode").value = "";
        loadStatus();
      } else {
        msg.textContent = d.error || "兑换失败";
        msg.className = "msg err";
      }
    } catch (err) {
      msg.textContent = "网络异常，请稍后重试";
      msg.className = "msg err";
    } finally {
      btn.disabled = false;
      btn.textContent = "立即兑换";
    }
  }

  // ---- 侧边栏抽屉（与各页 index.js 同逻辑，本页自带避免再引大脚本）----
  function initDrawer() {
    const sidebar = $("sidebar");
    const mask = $("sidebarMask");
    const toggle = $("btnToggle");
    if (!sidebar || !mask || !toggle) return;
    const open = () => {
      sidebar.classList.add("open");
      mask.classList.add("show");
    };
    const close = () => {
      sidebar.classList.remove("open");
      mask.classList.remove("show");
    };
    toggle.addEventListener("click", () =>
      sidebar.classList.contains("open") ? close() : open());
    mask.addEventListener("click", close);
  }

  async function initLogout() {
    const btn = $("btnLogout");
    if (!btn) return;
    btn.addEventListener("click", async () => {
      await fetch("/api/logout", { method: "POST" }).catch(() => {});
      location.href = "/login";
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    initDrawer();
    initLogout();
    $("redeemForm").addEventListener("submit", onRedeem);
    loadStatus();
  });
})();
