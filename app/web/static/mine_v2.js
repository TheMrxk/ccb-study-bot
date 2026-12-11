// v5.5 「我的」页 /v2/mine：个人信息 + 会员卡 + 功能权限 + 关于 + 退出。
// 数据全部复用侧边栏同款接口：/api/status（含 membership）、/api/version、/api/announcement、/api/logout。
const $m = (s) => document.querySelector(s);

const FEATURE_LABEL = {
  course: "课程刷课",
  exam: "自动考试",
  ai_exam: "AI 考试",
  qr: "二维码营销",
  camp: "训练营",
};

function fmtExpire(ts) {
  if (!ts) return "";
  const d = new Date(typeof ts === "number" && ts < 1e12 ? ts * 1000 : ts);
  if (isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function initProfile() {
  let data;
  try {
    data = await fetch("/api/status").then((r) => r.json());
  } catch (e) {
    $m("#mineName").textContent = "信息加载失败";
    return;
  }

  // 个人信息
  const cn = data.cn_name || data.ccb_user || "用户";
  $m("#mineName").textContent = cn;
  $m("#mineAccount").textContent = data.ccb_user || "";
  $m("#mineAvatar").textContent = cn.slice(0, 1);

  // 会员身份（与 sidebar.js renderMemberCard 同口径）
  const m = data.membership;
  const card = $m("#mineVipCard");
  const badge = $m("#mineVipBadge");
  const vipGo = $m("#mineVipGo");
  const featBox = $m("#mineFeatures");

  let feats = (m && m.features) || [];
  const renderFeats = () => {
    featBox.innerHTML = feats.length
      ? feats.map((f) => `<span class="id-feat">${FEATURE_LABEL[f] || f}</span>`).join("")
      : '<span class="id-feat dim">暂无已解锁功能</span>';
  };

  // 徽章三档：会员丨永久有效 / 会员丨有效期 xxxx-xx-xx / 非会员
  if (!m) {
    $m("#mineIdCard").classList.add("is-free");
    badge.textContent = "非会员"; badge.classList.add("free");
  } else if (m.private) {
    $m("#mineIdCard").classList.add("is-private");
    badge.textContent = "会员丨永久有效"; badge.classList.add("member");
    vipGo.textContent = "";
    card.removeAttribute("href");
    card.style.cursor = "default";
  } else if (m.active && m.plan === "member") {
    $m("#mineIdCard").classList.add("is-member");
    const exp = fmtExpire(m.expires_at);
    badge.textContent = exp ? `会员丨有效期 ${exp}` : "会员丨永久有效";
    badge.classList.add("member");
  } else {
    $m("#mineIdCard").classList.add("is-free");
    badge.textContent = "非会员"; badge.classList.add("free");
  }
  renderFeats();
}

// 关于弹窗（复用版本 + 公告接口）
const aboutModal = $m("#mineAboutModal");
const aboutBody = $m("#mineAboutBody");
$m("#mineAbout").addEventListener("click", async () => {
  aboutModal.classList.add("show");
  aboutBody.innerHTML = '<p class="tip dim">加载中…</p>';
  try {
    const [vRes, aRes] = await Promise.all([
      fetch("/api/version"),
      fetch("/api/announcement"),
    ]);
    const v = await vRes.json();
    const a = await aRes.json();
    const items = (a.items || []).map((t) => `<li>${t}</li>`).join("");
    aboutBody.innerHTML =
      `<p style="font-weight:700;font-size:16px;margin-bottom:2px">${v.name || "建行学习 · 所向无敌"}</p>` +
      `<p class="tip dim" style="margin-bottom:10px">当前版本：${v.version}${a.date ? " · " + a.date : ""}</p>` +
      (items ? `<ul class="announce-list">${items}</ul>` : "") +
      '<p class="tip dim" style="margin-top:12px">学习有风险，使用后请及时修改密码。</p>';
  } catch (e) {
    aboutBody.innerHTML = '<p style="color:#d94438">信息加载失败，请稍后重试</p>';
  }
});
$m("#mineAboutClose").addEventListener("click", () => aboutModal.classList.remove("show"));
aboutModal.addEventListener("click", (e) => { if (e.target === aboutModal) aboutModal.classList.remove("show"); });

// 退出登录（复用 /api/logout）
$m("#mineLogout").addEventListener("click", async () => {
  if (!confirm("确定退出登录？")) return;
  try {
    await fetch("/api/logout", { method: "POST" });
  } catch (e) { /* 即使接口异常也跳登录 */ }
  location.href = "/login";
});

initProfile();
