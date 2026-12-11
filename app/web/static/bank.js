// 题库管理页：列表 / 单个导出·删除 / 批量导出·删除 / 查看贡献流水
const $ = (s) => document.querySelector(s);

async function api(url, opts) {
  const r = await fetch(url, opts);
  if (r.redirected) { location.href = r.url; return null; }
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `HTTP ${r.status}`); }
  return r;
}
async function getJSON(url) { const r = await api(url); return r ? r.json() : null; }
async function postForm(url, data) {
  const body = new URLSearchParams(data);
  const r = await api(url, { method: "POST", body });
  return r ? r.json() : null;
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

let banks = [];

function bankSkeleton(n = 4) {
  return Array.from({ length: n }, () => `
  <div class="bank-card sk-row" aria-hidden="true">
    <div class="sk-shimmer sk-avatar" style="width:18px;height:18px;border-radius:4px"></div>
    <div class="sk-body">
      <div class="sk-shimmer" style="height:13px;width:70%;border-radius:5px"></div>
      <div class="sk-shimmer" style="height:11px;width:40%;border-radius:5px"></div>
    </div>
    <div class="sk-shimmer sk-action"></div>
  </div>`).join("");
}

async function load() {
  $("#bankMsg").textContent = "";
  const listEl = $("#bankList");
  const skTimer = setTimeout(() => { listEl.innerHTML = bankSkeleton(4); }, 250);
  try {
    const j = await getJSON("/api/bank/list");
    clearTimeout(skTimer);
    banks = j.items || [];
    render();
  } catch (e) {
    clearTimeout(skTimer);
    $("#bankList").innerHTML = `<p class="msg err">${esc(e.message)}</p>`;
  }
}

function render() {
  if (!banks.length) {
    $("#bankList").innerHTML = `<div class="bank-empty">📭<p>还没有任何题库。去「自动考试」用攒题模式攒一份吧。</p></div>`;
    return;
  }
  $("#bankList").innerHTML = banks.map((b) => `
    <div class="bank-card" data-id="${esc(b.arrangeId)}">
      <label class="bank-pick"><input type="checkbox" class="bank-chk" value="${esc(b.arrangeId)}"></label>
      <div class="bank-info">
        <div class="bank-name">${esc(b.examName)}</div>
        <div class="bank-meta-line">
          <span>${b.questionCount} 题</span><i>·</i>
          <span>${esc(b.sizeText)}</span><i>·</i>
          <span title="贡献者">${esc(b.updatedBy || b.createdBy || "-")}</span>
        </div>
        <div class="bank-meta-line dim">更新 ${esc(b.updatedAt || "-")} ｜ 建立 ${esc(b.createdAt || "-")}</div>
      </div>
      <div class="bank-actions">
        <button class="btn sm" data-act="log" type="button">流水</button>
        <button class="btn sm" data-act="export" type="button">导出</button>
        <button class="btn sm danger" data-act="delete" type="button">删除</button>
      </div>
    </div>`).join("");
}

function selected() {
  return [...document.querySelectorAll(".bank-chk:checked")].map((c) => c.value);
}

$("#bankList")?.addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const card = btn.closest(".bank-card");
  const id = card.dataset.id;
  const bank = banks.find((x) => x.arrangeId === id);
  const act = btn.dataset.act;

  if (act === "export") {
    window.location.href = window.v2go ? window.v2go(`/api/bank/export?arrangeId=${encodeURIComponent(id)}`) : `/api/bank/export?arrangeId=${encodeURIComponent(id)}`;
  } else if (act === "delete") {
    if (!confirm(`确定删除题库「${bank.examName}」（${bank.questionCount} 题）？不可恢复。`)) return;
    try { await postForm("/api/bank/delete", { arrangeIds: id }); load(); }
    catch (err) { alert(err.message); }
  } else if (act === "log") {
    showContrib(id, bank.examName);
  }
});

async function showContrib(id, name) {
  try {
    const j = await getJSON(`/api/bank/contributions?arrangeId=${encodeURIComponent(id)}`);
    const rows = (j.items || []).map((r) => `
      <div class="log-row">
        <span class="log-time">${esc(r.createdAt)}</span>
        <span class="log-acct">${esc(r.account || "-")}</span>
        <span class="log-add ${r.added > 0 ? "plus" : ""}">${r.added > 0 ? "+" + r.added : "无新增"}</span>
        <span class="log-total">累计 ${r.totalAfter}</span>
      </div>`).join("") || `<p class="tip dim">暂无流水</p>`;
    const box = document.createElement("div");
    box.className = "log-modal-mask";
    box.innerHTML = `<div class="log-modal">
      <h3>「${esc(name)}」贡献流水</h3>
      <div class="log-head"><span>时间</span><span>账号</span><span>本次新增</span><span>库总量</span></div>
      <div class="log-body">${rows}</div>
      <button class="btn primary" id="logClose" type="button">关闭</button>
    </div>`;
    document.body.appendChild(box);
    box.addEventListener("click", (ev) => { if (ev.target === box || ev.target.id === "logClose") box.remove(); });
  } catch (e) { alert(e.message); }
}

$("#chkAll")?.addEventListener("change", () => {
  document.querySelectorAll(".bank-chk").forEach((c) => (c.checked = $("#chkAll").checked));
});
$("#btnExportSel")?.addEventListener("click", () => {
  const ids = selected();
  if (!ids.length) return alert("请先勾选题库");
  if (ids.length === 1) {
    window.location.href = window.v2go ? window.v2go(`/api/bank/export?arrangeId=${encodeURIComponent(ids[0])}`) : `/api/bank/export?arrangeId=${encodeURIComponent(ids[0])}`;
  } else {
    const f = document.createElement("form");
    f.method = "POST"; f.action = "/api/bank/export-batch";
    const inp = document.createElement("input"); inp.name = "arrangeIds"; inp.value = ids.join(",");
    f.appendChild(inp); document.body.appendChild(f); f.submit(); f.remove();
  }
});
$("#btnDeleteSel")?.addEventListener("click", async () => {
  const ids = selected();
  if (!ids.length) return alert("请先勾选题库");
  if (!confirm(`确定删除选中的 ${ids.length} 个题库？不可恢复。`)) return;
  try {
    const r = await postForm("/api/bank/delete", { arrangeIds: ids.join(",") });
    $("#bankMsg").className = "msg ok";
    $("#bankMsg").textContent = `已删除 ${r.deletedBanks} 个题库（${r.deletedQuestions} 题）`;
    $("#chkAll").checked = false;
    load();
  } catch (e) { alert(e.message); }
});

// 侧边栏 / 退出（与主页面一致）
$("#btnToggle")?.addEventListener("click", () => $("#sidebar").classList.toggle("open"));
$("#sidebarMask")?.addEventListener("click", () => $("#sidebar").classList.remove("open"));
$("#btnLogout")?.addEventListener("click", async () => {
  if (!confirm("退出登录？")) return;
  await postForm("/api/logout", {}); location.href = "/login";
});

// ---- 从已考成绩导入题库（v5.2，只读建行不重新开考） ----
const importForm = $("#importForm");
const importLink = $("#importLink");
const importBtn = $("#btnImport");
const importMsg = $("#importMsg");
if (importForm) {
  importForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const link = importLink.value.trim();
    if (!link) { importMsg.className = "msg err"; importMsg.textContent = "请先粘贴考试链接"; return; }
    importBtn.disabled = true;
    const oldText = importBtn.textContent;
    importBtn.textContent = "整理中…";
    importMsg.className = "msg";
    importMsg.textContent = "正在读取历史成绩并整理标准答案，请勿关闭页面…";
    try {
      const r = await fetch("/api/bank/import-history", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ link }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
      importMsg.className = "msg ok";
      importMsg.textContent =
        `✅ 已整理「${j.exam_name || j.arrange_id}」：本次新增 ${j.added} 题，题库共 ${j.total} 题` +
        (j.picked_score != null ? `（取自 ${j.picked_score} 分的历史场次，共 ${j.attempts} 场可查）` : "");
      importLink.value = "";
      load();  // 刷新题库列表
    } catch (err) {
      importMsg.className = "msg err";
      importMsg.textContent = err.message;
    } finally {
      importBtn.disabled = false;
      importBtn.textContent = oldText;
    }
  });
}

load();
