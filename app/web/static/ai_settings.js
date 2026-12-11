// AI 设置页（aikit 配置 + 连接测试）
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

// ---- 侧边栏（各页自绑，sidebar.js 不绑汉堡）----
const sidebar = $("#sidebar");
const mask = $("#sidebarMask");
if (sidebar && mask) {
  const openSb = () => { if (sidebar && mask) { sidebar.classList.add("open"); mask.classList.add("show"); } };
  const closeSb = () => { if (sidebar && mask) { sidebar.classList.remove("open"); mask.classList.remove("show"); } };
  $("#btnToggle")?.addEventListener("click", openSb);
  mask?.addEventListener("click", closeSb);
  $$(".sb-item.parent").forEach((p) =>
    p.addEventListener("click", () =>
      p.parentElement.querySelector(".sb-submenu")?.classList.toggle("open")));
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

// ---- 配置逻辑 ----
let PRESETS = [];
const $name = $("#afName"), $prov = $("#afProvider"), $key = $("#afKey"),
      $model = $("#afModel"), $base = $("#afBase"), $notes = $("#afNotes"),
      $msg = $("#afMsg"), $list = $("#afList");

function esc(s) {
  return String(s ?? "").replace(/[&<>"]/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}
function setMsg(t, cls) { $msg.className = "msg " + (cls || ""); $msg.textContent = t; }

async function api(path, opts) {
  const r = await fetch(path, opts);
  return r.json().catch(() => ({ ok: false, error: "响应异常" }));
}

function fillPreset() {
  const p = PRESETS.find((x) => x.id === $prov.value) || {};
  if (p.base_url && !$base.dataset.touched) $base.value = p.base_url;
  $model.value = (p.models || [])[0] || "";
  $notes.textContent = p.notes ? "⚠️ " + p.notes
    : (p.docs ? "申请 Key：" + p.docs : "");
}

async function loadPresets() {
  const j = await api("/api/ai/presets");
  PRESETS = j.presets || [];
  $prov.innerHTML = PRESETS.map((p) =>
    `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("");
  fillPreset();
}
$prov.addEventListener("change", () => { $base.dataset.touched = ""; fillPreset(); });
$base.addEventListener("input", () => { $base.dataset.touched = "1"; });

async function refresh() {
  const c = await api("/api/ai/config");
  const names = Object.keys(c.channels || {});
  if (!names.length) {
    $list.innerHTML = '<p class="tip dim">暂无配置，用上方表单添加第一条通道。</p>';
    return;
  }
  $list.innerHTML = names.map((n) => {
    const ch = c.channels[n];
    return `<div class="af-ch">
      <div class="af-ch-top">
        <span class="af-dot ${ch.enabled ? "on" : "off"}"></span>
        <b>${esc(n)}</b>
        <span class="af-tag">${esc(ch.preset_name)}</span>
        <span class="af-tag">${esc(ch.model)}</span>
        ${n === c.default ? '<span class="af-tag def">默认</span>' : ""}
        ${!ch.enabled ? '<span class="af-tag off">已禁用</span>' : ""}
      </div>
      <div class="af-ch-sub">${esc(ch.base_url)} ｜ Key: ${esc(ch.key_hint || "")}</div>
      <div class="af-ch-btns">
        <button class="btn ghost sm" data-act="test" data-n="${esc(n)}">🔌 测试</button>
        ${n !== c.default ? `<button class="btn ghost sm" data-act="def" data-n="${esc(n)}">设默认</button>` : ""}
        <button class="btn ghost sm" data-act="toggle" data-n="${esc(n)}">${ch.enabled ? "禁用" : "启用"}</button>
        <button class="btn ghost sm danger" data-act="del" data-n="${esc(n)}">删除</button>
      </div>
    </div>`;
  }).join("");
}

function collectBody(extra = {}) {
  return {
    name: $name.value.trim(), provider: $prov.value,
    api_key: $key.value.trim(), model: $model.value.trim(),
    base_url: $base.value.trim(), make_default: true, enabled: true, ...extra,
  };
}

$("#afSave")?.addEventListener("click", async () => {
  if (!$name.value.trim()) { setMsg("请填通道名", "err"); return; }
  setMsg("保存中…");
  const j = await api("/api/ai/channels", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(collectBody()),
  });
  if (!j.ok) { setMsg(j.error || "保存失败", "err"); return; }
  $key.value = "";
  setMsg("✅ 已保存并设为默认", "ok");
  refresh();
});

$("#afTestInline")?.addEventListener("click", async () => {
  if (!$key.value.trim()) { setMsg("请先填 Key（测试不落盘）", "err"); return; }
  setMsg("测试连接中…");
  const j = await api("/api/ai/test", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(collectBody({ name: "_test" })),
  });
  renderPing(j.result);
});

$list.addEventListener("click", async (ev) => {
  const b = ev.target.closest("button[data-act]");
  if (!b) return;
  const n = b.dataset.n, act = b.dataset.act, enc = encodeURIComponent(n);
  if (act === "test") {
    setMsg(`测试通道 ${n} 中…`);
    const j = await api("/api/ai/test", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel: n }),
    });
    renderPing(j.result);
  } else if (act === "def") {
    await api(`/api/ai/channels/${enc}/default`, { method: "POST" }); refresh();
  } else if (act === "toggle") {
    await api(`/api/ai/channels/${enc}/toggle`, { method: "POST" }); refresh();
  } else if (act === "del") {
    if (!confirm(`确定删除通道 ${n}？`)) return;
    await api(`/api/ai/channels/${enc}`, { method: "DELETE" }); refresh();
  }
});

function renderPing(r) {
  if (r && r.ok)
    setMsg(`✅ 连接成功｜模型 ${r.model || ""}（${r.provider || ""}）｜延迟 ${r.latency_ms}ms｜回声「${r.reply || ""}」`, "ok");
  else
    setMsg("❌ " + (r?.error || "失败"), "err");
}

(async function init() {
  await loadPresets();
  await refresh();
})();
