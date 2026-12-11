// 播放设置页：倍速 + 并发（v5.0 从首页顶栏迁入）。
// 并发保留非会员置灰/钳制逻辑，与 runner 层、/api/concurrency 硬限制三层一致。
const $ = (s) => document.querySelector(s);
const FREE_CONCURRENCY_LIMIT = 3;

// ---- 侧边栏（各页自绑，sidebar.js 不绑汉堡）----
const sidebar = $("#sidebar");
const mask = $("#sidebarMask");
if (sidebar && mask) {
  const openSb = () => { if (sidebar && mask) { sidebar.classList.add("open"); mask.classList.add("show"); } };
  const closeSb = () => { if (sidebar && mask) { sidebar.classList.remove("open"); mask.classList.remove("show"); } };
  $("#btnToggle")?.addEventListener("click", openSb);
  mask?.addEventListener("click", closeSb);
}
$("#btnLogout")?.addEventListener("click", async () => {
  await fetch("/api/logout", { method: "POST" });
  location.href = "/login";
});
(async () => {
  try {
    const st = await (await fetch("/api/status")).json();
    if (st.cn_name) { const el = $(".sb-user-name"); if (el) el.textContent = st.cn_name; }
  } catch (_) {}
})();

function postForm(url, data = {}) {
  const body = new URLSearchParams(data);
  return fetch(url, { method: "POST", body }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  });
}

function flash(msg, ok = true) {
  const el = $("#psMsg");
  if (!el) return;
  el.textContent = msg;
  el.className = "msg ps-flash " + (ok ? "ok" : "err");
  if (ok) setTimeout(() => { el.textContent = ""; el.className = "msg"; }, 2000);
}

const speedSel = $("#speed");
const concSel = $("#concurrency");
const memberHint = $("#memberHint");

// 根据会员态置灰并发选项：非会员仅 1/2/3 可选，「无限制(0)」与 >3 禁用
function applyConcurrencyPlan(membership) {
  if (!concSel) return true;
  const isMember =
    !!(membership && membership.active && membership.plan === "member") ||
    (membership && membership.private);
  Array.from(concSel.options).forEach((opt) => {
    const v = parseInt(opt.value, 10);
    const locked = !isMember && (v === 0 || v > FREE_CONCURRENCY_LIMIT);
    opt.disabled = locked;
    opt.title = locked ? `非会员最大并发 ${FREE_CONCURRENCY_LIMIT}，升级会员可解锁` : "";
  });
  if (!isMember) {
    const cur = parseInt(concSel.value, 10);
    if (isNaN(cur) || cur === 0 || cur > FREE_CONCURRENCY_LIMIT) {
      concSel.value = String(FREE_CONCURRENCY_LIMIT);
    }
    if (memberHint) {
      memberHint.className = "ps-member-hint free";
      memberHint.innerHTML =
        '🔒 非会员：单节刷课同时最多 <b>3</b> 个视频，<a href="/redeem">升级会员</a>可解锁更高并发与无限制';
    }
    return false;
  }
  if (memberHint) {
    memberHint.className = "ps-member-hint member";
    memberHint.innerHTML = "👑 会员：并发与无限制全部可用";
  }
  return true;
}

if (speedSel) {
  speedSel.addEventListener("change", async (e) => {
    try {
      await postForm("/api/speed", { value: e.target.value });
      flash("倍速已保存");
    } catch (err) {
      flash(err.message, false);
    }
  });
}

if (concSel) {
  concSel.addEventListener("change", async (e) => {
    const opt = concSel.selectedOptions[0];
    if (opt && opt.disabled) {
      alert(`非会员同时最多刷 ${FREE_CONCURRENCY_LIMIT} 个视频，升级会员可解锁更高并发`);
      const valid = Array.from(concSel.options).find((o) => !o.disabled);
      if (valid) concSel.value = valid.value;
      return;
    }
    try {
      await postForm("/api/concurrency", { value: e.target.value });
      flash("并发设置已保存");
    } catch (err) {
      flash(err.message, false);
      // 保存失败（如服务端硬限制），用后端真值回填
      initSettings();
    }
  });
}

// 拉取后端当前值 + 会员态，回填并置灰
async function initSettings() {
  try {
    const st = await (await fetch("/api/status")).json();
    if (speedSel && st.speed != null) speedSel.value = String(st.speed);
    const isMember = applyConcurrencyPlan(st.membership);
    // 仅会员回填后端高值；非会员已在 applyConcurrencyPlan 内钳回 3
    if (concSel && st.concurrency != null && isMember) {
      concSel.value = String(st.concurrency);
    }
  } catch (_) {}
}

initSettings();
