// 考试助手：侧边栏 + 侦察 + 弹窗式考试流程（考试中/确认/完成 全在一个 modal）
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

function postForm(url, data = {}) {
  const body = new URLSearchParams(data);
  return fetch(url, { method: "POST", body }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  });
}
const get = (u) => fetch(u).then((r) => r.json());

// ---- 侧边栏 ----
const sidebar = $("#sidebar"), mask = $("#sidebarMask");
const openSb = () => { if (sidebar && mask) { sidebar.classList.add("open"); mask.classList.add("show"); } };
const closeSb = () => { if (sidebar && mask) { sidebar.classList.remove("open"); mask.classList.remove("show"); } };
$("#btnToggle")?.addEventListener("click", openSb);
mask?.addEventListener("click", closeSb);
$$(".sb-item.parent").forEach((p) => {
  p.addEventListener("click", () => {
    p.parentElement.querySelector(".sb-submenu")?.classList.toggle("open");
  });
});
$("#btnLogout")?.addEventListener("click", async () => {
  await postForm("/api/logout");
  location.href = "/login";
});
// ---- 关于：真实版本信息 ----
$("#openAbout")?.addEventListener("click", async (e) => {
  e.preventDefault();
  try {
    const v = await get("/api/version");
    $("#aboutBody").innerHTML =
      `<div class="about-ver">${v.version || "-"}</div>` +
      `<div class="about-name">考试助手模块 · 建行学习</div>` +
      `<p class="tip dim">仅供个人学习与技术研究使用，请遵守平台规则，风险自负。</p>`;
    $("#aboutModal").classList.remove("hidden");
  } catch (err) { /* ignore */ }
});
$("#btnAboutClose")?.addEventListener("click", () => $("#aboutModal").classList.add("hidden"));
$("#aboutModal")?.addEventListener("click", (e) => { if (e.target.id === "aboutModal") $("#aboutModal").classList.add("hidden"); });

// ---- 版本公告：更新后首次打开自动弹（与主页同一后端已读状态）----
(async function initAnnouncement() {
  try {
    const r = await get("/api/announcement");
    if (!r || !r.show) return;
    $("#announceVer").textContent = `${r.version} · ${r.date}`;
    $("#announceList").innerHTML = (r.items || []).map((t) => `<li>${t}</li>`).join("");
    const m = $("#announceModal");
    m.classList.add("show");
    const close = async () => {
      m.classList.remove("show");
      try { await postForm("/api/announcement/read", {}); } catch (e) {}
    };
    $("#closeAnnounce")?.addEventListener("click", close);
  } catch (err) { /* 公告失败不影响主功能 */ }
})();

// ---- 卡片切换（只有 输入 / 信息 两种，不再有长页面）----
function showCard(name) {
  $("#stepInput").classList.toggle("hidden", name !== "input");
  $("#stepInfo").classList.toggle("hidden", name !== "info");
  if (name === "input") resetExamQrHint();
}

// ---- 弹窗 ----
const modal = $("#examModal");
function openModal() { modal.classList.remove("hidden"); document.body.classList.add("exam-modal-open"); }
function closeModal() { modal.classList.add("hidden"); document.body.classList.remove("exam-modal-open"); }
function modalPane(name) {
  ["mRunning", "mDone", "mError"].forEach((id) => $("#" + id).classList.add("hidden"));
  $("#" + name).classList.remove("hidden");
}

// ---- 考试二维码本地解码（与首页同款 jsQR，后端零图像依赖；支持微信端考试码）----
// v5.0.1 增强：多尺度 + 灰度/对比度预处理，对抗屏摄摩尔纹/反光/水印/透视畸变；
// HEIC/HEIF（iPhone 默认格式）浏览器 canvas 画不出，给明确提示而非笼统的“未识别”。
function _jsqrFromCanvas(cx, w, h) {
  try {
    const data = cx.getImageData(0, 0, w, h);
    return window.jsQR
      ? window.jsQR(data.data, w, h, { inversionAttempts: "attemptBoth" })
      : null;
  } catch (err) {
    return null;
  }
}

// 灰度 + 对比度拉伸（直方图归一化），削弱摩尔纹/反光、强化码块边缘
function _enhanceContrast(cx, w, h) {
  const img = cx.getImageData(0, 0, w, h);
  const d = img.data;
  let min = 255, max = 0;
  for (let i = 0; i < d.length; i += 4) {
    const g = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
    if (g < min) min = g;
    if (g > max) max = g;
  }
  const span = max - min || 1;
  for (let i = 0; i < d.length; i += 4) {
    const g = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
    const v = Math.round(((g - min) / span) * 255);
    d[i] = d[i + 1] = d[i + 2] = v; // 灰度
  }
  cx.putImageData(img, 0, 0);
}

async function decodeExamQrFile(file) {
  if (window.ensureJsQR) await window.ensureJsQR();   // v5.6.7 按需加载 jsQR
  return new Promise((resolve) => {
    // HEIC/HEIF：iPhone 默认拍照格式，浏览器无法解码到 canvas
    if (/image\/hei(c|f)/i.test(file.type) || /\.(hei(c|f))$/i.test(file.name || "")) {
      resolve({ text: "", heic: true });
      return;
    }
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      try {
        const N = Math.max(img.width, img.height);
        // 多尺度：原图 + 若干降采样，任一成功即返回（屏摄容错）
        const scales = [1, 1600 / N, 1100 / N, 760 / N]
          .map((s) => Math.min(1, s))
          .filter((s, i, arr) => s > 0.2 && arr.indexOf(s) === i);
        let text = "";
        for (const s of scales) {
          const w = Math.max(1, Math.round(img.width * s));
          const h = Math.max(1, Math.round(img.height * s));
          // 第一轮：原图直接解
          const c = document.createElement("canvas");
          c.width = w; c.height = h;
          const cx = c.getContext("2d", { willReadFrequently: true });
          cx.drawImage(img, 0, 0, w, h);
          let code = _jsqrFromCanvas(cx, w, h);
          if (code && code.data) { text = code.data; break; }
          // 第二轮：灰度+对比度增强后再解（对抗摩尔纹/反光/水印）
          _enhanceContrast(cx, w, h);
          code = _jsqrFromCanvas(cx, w, h);
          if (code && code.data) { text = code.data; break; }
        }
        URL.revokeObjectURL(url);
        resolve({ text: text || "", heic: false });
      } catch (err) {
        URL.revokeObjectURL(url);
        resolve({ text: "", heic: false });
      }
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve({ text: "", heic: false }); };
    img.src = url;
  });
}

const btnExamQrPick = $("#btnExamQrPick");
const examQrFile = $("#examQrFile");
const examQrHint = $("#examQrHint");
const EXAM_QR_HINT_DEFAULT = "支持粘贴链接，或上传考试二维码自动识别（含微信端考试码）";
let examQrHintTimer = null;
function resetExamQrHint() {
  if (examQrHint) {
    examQrHint.textContent = EXAM_QR_HINT_DEFAULT;
    examQrHint.className = "add-hint";
  }
}
if (btnExamQrPick && examQrFile) {
  btnExamQrPick.addEventListener("click", () => examQrFile.click());
  examQrFile.addEventListener("change", async () => {
    const f = examQrFile.files && examQrFile.files[0];
    if (!f) return;
    btnExamQrPick.disabled = true;
    examQrHint.textContent = "正在识别二维码…";
    examQrHint.className = "add-hint";
    clearTimeout(examQrHintTimer);
    try {
      const r = await decodeExamQrFile(f);
      if (r.heic) {
        examQrHint.textContent = "iPhone 的 HEIC 照片无法直接识别，请改用截图，或在「设置→相机→格式」选兼容性最好后重拍";
        examQrHint.className = "add-hint err";
        return;
      }
      const text = r.text || "";
      const m = text.match(/https?:\/\/[^\s"'<>]+/);
      const link = m ? m[0] : text.trim();
      if (link) {
        $("#examUrl").value = link;
        examQrHint.textContent = "识别成功，确认后点「获取考试信息」或「AI 拉取答题」";
        examQrHint.className = "add-hint ok";
        $("#examUrl").focus();
        // 成功提示 4 秒后自动恢复默认，避免考试结束返回后仍挂在前台
        examQrHintTimer = setTimeout(resetExamQrHint, 4000);
      } else {
        examQrHint.textContent = "未识别到有效链接：请尽量正对屏幕、避免反光，或直接手动粘贴链接";
        examQrHint.className = "add-hint err";
      }
    } finally {
      btnExamQrPick.disabled = false;
      examQrFile.value = "";
    }
  });
}

let ctx = { arrangeId: "", mapId: "" };
let pollTimer = null;

function fmtTime(sec) {
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

// ---- 侦察 ----
$("#btnInspect")?.addEventListener("click", async () => {
  const url = $("#examUrl").value.trim();
  const m = $("#inspectMsg");
  if (!url) { m.textContent = "请粘贴考试链接"; m.className = "msg"; return; }
  m.className = "msg"; m.textContent = "正在获取考试信息…";
  $("#btnInspect").disabled = true;
  try {
    const j = await postForm("/api/exam/inspect", { url });
    ctx = { arrangeId: j.arrangeId, mapId: j.mapId };
    $("#examName").textContent = j.name || "考试信息";
    const meta = [
      ["试题数量", `${j.total ?? "-"} 题`],
      ["总分 / 合格", `${j.maxScore ?? "-"} / ${j.passScore ?? "-"} 分`],
      ["考试次数", (j.examTimes && j.examTimes >= 1) ? `仅 ${j.examTimes} 次` : "不限次数"],
      ["交卷后查看答案", j.showAnswer === 1 ? "允许" : "不允许"],
      ["当前状态", j.userStatus || "-"],
    ].map(([k, v]) => `<div class="exam-meta-row"><span>${k}</span><b>${v}</b></div>`).join("");
    $("#examMeta").innerHTML = meta;
    if (j.feasible) {
      $("#feasibleBox").classList.remove("hidden");
      $("#blockedBox").classList.add("hidden");
      // 查询本地共享题库，决定直接考试面板状态
      await refreshBankPresence(j.arrangeId);
    } else {
      // 红灯：只显示红框，阈值/开始一律不出现
      $("#feasibleBox").classList.add("hidden");
      $("#blockedBox").classList.remove("hidden");
      $("#blockReason").textContent = "⛔ " + j.reason + "。该考试无法自动作答。";
    }
    m.textContent = "";
    resetModeTabs();
    showCard("info");
  } catch (e) {
    m.className = "msg err"; m.textContent = e.message;
  } finally {
    $("#btnInspect").disabled = false;
  }
});

$("#btnBack")?.addEventListener("click", () => {
  showCard("input"); $("#inspectMsg").textContent = "";
});

// ---- AI 拉取答题（所有考试通用，不依赖题库/可重考）----
async function aiReady() {
  try { return await get("/api/ai/status"); }
  catch (e) { return { enabled: false }; }
}
function aiRiskConfirm() {
  return confirm(
    "AI 答题风险提示：\n" +
    "1) 答案由大模型生成，不保证满分或一定通过；\n" +
    "2) 限次考试只会交一次卷，若答错会占用考试机会；\n" +
    "3) 功能仅供个人学习研究，请自行评估风险。\n\n确定开始 AI 答题？"
  );
}
$("#btnAiExam")?.addEventListener("click", async () => {
  const url = $("#examUrl").value.trim();
  const m = $("#inspectMsg");
  if (!url) { m.className = "msg err"; m.textContent = "请先粘贴考试链接"; return; }

  const btn = $("#btnAiExam");
  btn.disabled = true;
  try {
    // 1) 开通检测
    m.className = "msg"; m.textContent = "正在检查 AI 配置…";
    const st = await aiReady();
    if (!st || !st.enabled) {
      if (confirm((st && st.error ? st.error + "\n\n" : "尚未配置 AI 模型通道。\n") +
                  "是否现在去「AI 设置」配置或测试模型？"))
        location.href = window.v2go ? window.v2go("/ai-settings") : "/ai-settings";
      return;
    }
    // 2) 风险确认
    if (!aiRiskConfirm()) { m.textContent = ""; m.className = "msg"; return; }

    // 3) 解析考试 ID + 只读侦察：仅当限次卷次数确实用完才在前端提示（不消耗机会）。
    //    userStatus=Done 只代表交过一次，可重考卷仍有剩余次数，不能据此拦（与后端 v4.17.3 对齐）。
    const ids = await postForm("/api/exam/inspect", { url }).catch((e) => { throw e; });
    ctx = { arrangeId: ids.arrangeId, mapId: ids.mapId };
    const used = ids.usedTimes || 0;
    if (ids.examTimes >= 1 && used >= ids.examTimes) {
      if (!confirm(
        `⚠️ 该考试仅允许 ${ids.examTimes} 次，你已交卷 ${used} 次，次数已用完。\n\n` +
        `仍要尝试开始吗？（若平台拒绝，本次不会额外消耗机会）`
      )) { m.textContent = ""; m.className = "msg"; return; }
    }

    // 4) 启动 AI 答题（后台任务）
    const r = await postForm("/api/exam/ai/start",
      { arrangeId: ids.arrangeId, mapId: ids.mapId || "" });
    if (r && r.need_ai) {
      if (confirm("尚未配置 AI 模型通道。是否现在去配置？")) location.href = window.v2go ? window.v2go("/ai-settings") : "/ai-settings";
      return;
    }
    // 5) 进入进度弹窗前清掉底部「正在检查 AI 配置…」提示，避免考完仍残留
    m.textContent = ""; m.className = "msg";
    modalPane("mRunning");
    $("#mConfirm").classList.add("hidden");
    $("#mFarmInfo").classList.add("hidden");
    $("#mIcon").textContent = "🤖";
    $("#mTitle").textContent = "AI 答题中，请勿退出";
    $("#mCountdown").textContent = "···";
    openModal();
    startPolling();
  } catch (e) {
    m.className = "msg err"; m.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
});

// ---- 打法模式切换：直接考试 / 攒题模式 ----
$$("#modeSwitch .mode-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    $$("#modeSwitch .mode-tab").forEach((t) => t.classList.toggle("active", t === tab));
    const mode = tab.dataset.mode;
    $("#panelDirect").classList.toggle("hidden", mode !== "direct");
    $("#panelFarm").classList.toggle("hidden", mode !== "farm");
  });
});
function resetModeTabs() {
  // 默认落在攒题模式（生产者）；用户可手动切到直接考试
  const f = document.querySelector('#modeSwitch .mode-tab[data-mode="farm"]');
  f && f.click();
}

// 查询某考试的共享题库是否存在，渲染直接考试面板的来源/缺库提示
let bankPresent = false;
async function refreshBankPresence(arrangeId) {
  bankPresent = false;
  try {
    const list = await (await fetch("/api/bank/list")).json();
    const item = (list.items || []).find((x) => x.arrangeId === arrangeId);
    const src = $("#bankSource"), miss = $("#bankMissing"), ready = $("#directReady");
    if (item) {
      bankPresent = true;
      src.classList.remove("hidden");
      miss.classList.add("hidden");
      ready.classList.remove("hidden-disabled");
      const by = item.updatedBy || item.createdBy || "某账号";
      src.innerHTML =
        `<div class="bs-row"><span>📦 已有关联题库</span><b>${item.questionCount} 题 · ${item.sizeText}</b></div>` +
        `<div class="bs-row"><span>攒取贡献者</span><b>${by}</b></div>` +
        `<div class="bs-row"><span>最近更新</span><b>${item.updatedAt || "-"}</b></div>`;
    } else {
      src.classList.add("hidden");
      miss.classList.remove("hidden");
    }
  } catch (e) { /* 题库查询失败不阻塞侦察 */ }
}
// 攒题节奏：切换拟真/快速时更新下方说明
const FARM_PACE_HINT = {
  "0": "🐢 拟真：每场真实作答 1~2 分钟，会的题正常答，每张卷都是合格成绩、无 0 分记录。",
  "1": "⚡ 快速：探题白卷秒交、攒库最快（会留多条 0 分记录）；达标后的正式作答仍会等 1~2 分钟确保计分，成绩不受影响。",
};
document.querySelectorAll('input[name="farmFast"]').forEach((radio) => {
  radio.addEventListener("change", () => {
    const h = document.querySelector("#farmPaceHint");
    if (h) h.textContent = FARM_PACE_HINT[radio.value] || "";
  });
});

// ---- 开始：打开弹窗进入考试（纯消费者，依赖题库）----
$("#btnStart")?.addEventListener("click", async () => {
  if (!bankPresent) {
    alert("未检测到本场考试的题库，请先用「📚 攒题模式」考取题库。");
    return;
  }
  const thr = document.querySelector('input[name="threshold"]:checked')?.value || 0;
  try {
    await postForm("/api/exam/start", { arrangeId: ctx.arrangeId, mapId: ctx.mapId, threshold: thr });
    modalPane("mRunning");
    $("#mConfirm").classList.add("hidden");
    $("#mFarmInfo").classList.add("hidden");
    $("#mIcon").textContent = "🔒";
    $("#mTitle").textContent = "正在考试，请勿退出";
    openModal();
    startPolling();
  } catch (e) {
    alert(e.message);
  }
});

// ---- 攒题模式 ----
$("#btnFarm")?.addEventListener("click", async () => {
  const target = document.querySelector('input[name="farmTarget"]:checked')?.value || "80";
  const fast = document.querySelector('input[name="farmFast"]:checked')?.value || "0";
  const warn = fast === "1"
    ? "⚡快速模式：探题白卷秒交、攒库快，但会留多条 0 分记录、机器特征明显；达标后正式作答仍会等待 1~2 分钟确保计分。确定开始？"
    : `🐢拟真模式：每场真实作答约1~2分钟、会的题正常答，每张探题卷都是合格成绩，直到本场覆盖率达到 ${target}% 后自动正式交卷。确定开始？`;
  if (!confirm(warn)) return;
  try {
    await postForm("/api/exam/farm/start", { arrangeId: ctx.arrangeId, mapId: ctx.mapId, target, fast });
    modalPane("mRunning");
    $("#mConfirm").classList.add("hidden");
    $("#mFarmInfo").classList.remove("hidden");
    $("#mIcon").textContent = fast === "1" ? "⚡" : "📚";
    $("#mTitle").textContent = "攒题模式运行中，请勿退出";
    $("#mCountdown").textContent = "···";
    openModal();
    startPolling();
  } catch (e) { alert(e.message); }
});
$("#btnFarmStop")?.addEventListener("click", async () => {
  $("#btnFarmStop").disabled = true;
  try { await postForm("/api/exam/farm/stop"); } catch (e) { alert(e.message); }
});

// 阈值未达标决策
$("#btnForceSubmit")?.addEventListener("click", async () => {
  $("#mConfirm").classList.add("hidden");
  $("#mPhase").textContent = "已确认，继续交卷…";
  try { await postForm("/api/exam/continue", { action: "submit" }); }
  catch (e) { alert(e.message); }
});
$("#btnCancelExam")?.addEventListener("click", async () => {
  try {
    await postForm("/api/exam/continue", { action: "cancel" });
    finishPolling();
    $("#mErrorTitle").textContent = "已取消";
    $("#mErrorText").innerHTML = "本场未交卷，保持进行中状态，可前往平台自行处理，或切到攒题模式补库。";
    modalPane("mError");
  } catch (e) { alert(e.message); }
});
// 取消并转攒题：后端保留已开考卷，随后直接启动攒题整合
$("#btnToFarm")?.addEventListener("click", async () => {
  try {
    await postForm("/api/exam/continue", { action: "tofarm" });
    // 直接在同一弹窗内进入攒题模式（pending_paper 会被当作首场整合）
    const target = document.querySelector('input[name="farmTarget"]:checked')?.value || "80";
    const fast = document.querySelector('input[name="farmFast"]:checked')?.value || "0";
    await postForm("/api/exam/farm/start",
      { arrangeId: ctx.arrangeId, mapId: ctx.mapId, target, fast });
    finishPolling();
    $("#mConfirm").classList.add("hidden");
    $("#mFarmInfo").classList.remove("hidden");
    $("#mIcon").textContent = "📚";
    $("#mTitle").textContent = "已转攒题模式，正在整合当前试卷…";
    startPolling();
  } catch (e) { alert(e.message); }
});

// ---- 轮询 ----
function startPolling() {
  window.onbeforeunload = () => "考试正在进行中，确定要离开吗？";
  pollTimer = setInterval(poll, 1500);
  poll();
}
function finishPolling() {
  clearInterval(pollTimer); pollTimer = null;
  window.onbeforeunload = null;
}

async function poll() {
  let s;
  try { s = await get("/api/exam/status"); } catch (e) { return; }
  $("#mPhase").textContent = s.message || "处理中…";

  if (s.phase === "confirm") {
    $("#mCountdown").textContent = "⚠️";
    $("#mProgress").style.width = "100%";
    const p = s.predict || {};
    $("#mDetail").textContent = `可自动作答 ${p.answered ?? s.answered}/${p.total ?? s.total} 题 · 预期最高 ${p.rate ?? "-"}%`;
    $("#mConfirmText").textContent = s.message;
    $("#mConfirm").classList.remove("hidden");
    return;
  }
  $("#mConfirm").classList.add("hidden");

  // AI 整卷作答：阶段化进度
  if (s.mode === "ai") {
    const ph = s.aiPhase;
    const total = s.total || 0, answered = s.answered || 0;
    let pct = 10, detail = "准备中…";
    if (ph === "opening") { pct = 8; detail = "正在开始考试、读取试卷…"; }
    else if (ph === "thinking") {
      pct = total ? 55 : 30;
      detail = total ? `AI 正在阅读全部 ${total} 题并作答…` : "AI 阅读试卷中…";
    }
    else if (ph === "mapping") { pct = 80; detail = "正在把答案映射到本场试题…"; }
    else if (ph === "submitting") {
      pct = 92; detail = `已生成 ${answered}/${total} 题答案，提交交卷中…`;
    }
    else if (s.phase === "waiting") {
      pct = 97; detail = `已交卷（作答 ${answered}/${total} 题），等待平台批改…`;
    }
    $("#mCountdown").textContent = "···";
    $("#mProgress").style.width = pct + "%";
    $("#mDetail").textContent = detail;
    $("#mPhase").textContent = s.message || "AI 答题中…";
    if (s.phase === "done") { finishPolling(); renderDone(s); }
    if (s.phase === "error") { finishPolling(); renderFail(s); }
    return;
  }

  if (s.mode === "bank" && (s.phase === "farming" || s.phase === "waiting" || s.phase === "answering")) {
    const cov = s.bankCover || {};
    $("#fRound").textContent = s.bankRound;
    $("#fPool").textContent = `${s.bankTotal} 题${s.bankPool ? " / 预估 " + s.bankPool : ""}`;
    $("#fNew").textContent = `+${s.bankNew}`;
    $("#fCover").textContent = cov.rate != null
      ? `${cov.rate}%（${cov.matched_q ?? "-"}/${cov.total_q ?? "-"} 题）` : "--%";
    const sc = s.bankScores || [];
    if (sc.length) {
      const last = sc[sc.length - 1];
      $("#fLastWrap").style.display = "flex";
      $("#fLast").textContent = `${last.score} 分`;
      $("#fScores").innerHTML = "场次得分：" + sc.slice(-8).map(x =>
        `<span class="trend-chip${x.score >= 60 ? " ok" : ""}">${x.score}</span>`).join(" ");
    }
    if (s.phase === "waiting" && s.duration > 0) {
      // 拟真探题场/正式场：显示真实作答倒计时
      const left = Math.max(0, s.duration - s.elapsed);
      $("#mCountdown").textContent = fmtTime(left);
      $("#mProgress").style.width = Math.min(100, s.elapsed / s.duration * 100) + "%";
      $("#mDetail").textContent = s.bankFast
        ? `目标覆盖率 ${s.bankTarget}% · 达标后自动正式作答`
        : `真实作答中（约1~2分钟/场）…`;
    } else if (s.phase === "farming") {
      $("#mCountdown").textContent = "···";
      $("#mProgress").style.width = Math.min(100, (s.bankTarget ? cov.rate / s.bankTarget * 100 : 0)) + "%";
      $("#mDetail").textContent = `目标覆盖率 ${s.bankTarget}% · 达标后自动正式作答`;
    }
  } else {
    $("#mFarmInfo").classList.add("hidden");
  }

  if (s.phase === "waiting" && s.mode !== "bank" && s.duration > 0) {
    const left = Math.max(0, s.duration - s.elapsed);
    $("#mCountdown").textContent = fmtTime(left);
    $("#mProgress").style.width = Math.min(100, (s.elapsed / s.duration) * 100) + "%";
    $("#mDetail").textContent = `共 ${s.total} 题 · 已匹配 ${s.answered} 题 · 用题库作答中`;
  } else if (s.phase === "probing" || s.phase === "answering") {
    $("#mCountdown").textContent = "···";
    $("#mDetail").textContent = s.answered ? `已匹配 ${s.answered}/${s.total} 题` : "请稍候";
  }

  if (s.phase === "done") { finishPolling(); renderDone(s); }
  if (s.phase === "error") { finishPolling(); renderFail(s); }
  if (s.phase === "cancelled") {
    finishPolling();
    $("#mErrorTitle").textContent = "已取消";
    $("#mErrorText").innerHTML = "第二场考试未交卷，保持进行中状态。";
    modalPane("mError");
  }
}

function renderDone(s) {
  $("#mFarmInfo").classList.add("hidden");
  const sc = s.score || {};
  const head = sc.score_hidden
    ? `<div class="er-big er-done"><span class="er-check">✅</span><small>已交卷</small></div>
    <div class="er-pass no" style="background:#f3f4f6;color:#6b7280">该考试不允许查看成绩</div>`
    : `<div class="er-big">${sc.score ?? "-"}<small> / ${sc.maxScore ?? ""} 分</small></div>
    <div class="er-pass ${sc.isPass === 1 ? "ok" : "no"}">${sc.isPass === 1 ? "✅ 合格" : "❌ 未合格"}</div>`;
  const attemptsTxt = s.mode === "bank"
    ? `${s.attempts} 场（探题攒库 + 正式作答）`
    : s.mode === "ai"
      ? "AI 大模型整卷作答（1 场）"
      : `1 场（用题库直接作答，无白卷）`;
  const stats = [
    ["参加场次", attemptsTxt],
    ["试题总数", `${s.total} 题`],
    ["自动作答", `${s.answered} 题`],
    ["跳过题数", `${(s.skipped || []).length} 题`],
    ["正确率", sc.correctRate != null ? sc.correctRate + "%" : "-"],
  ].map(([k, v]) => `<div class="exam-meta-row"><span>${k}</span><b>${v}</b></div>`).join("");
  $("#mResult").innerHTML = head + stats;

  const skips = s.skipped || [];
  $("#mSkips").innerHTML = skips.length
    ? `<h3>⚠️ 以下 ${skips.length} 题未自动作答</h3><ul class="skip-list">${
        skips.map((q) => `<li><span class="sk-tag">${q.type}</span> 第${q.index}题 · ${q.reason} · ${q.stem}</li>`).join("")
      }</ul>`
    : `<p class="tip">全部题目均已自动作答，无跳过题。</p>`;

  modalPane("mDone");
}

function renderFail(s) {
  $("#mErrorTitle").textContent = "考试失败";
  // AI 模式不走白卷探路，且 TimeLimited 在开考阶段被拒、不消耗机会——不追加误导文案
  const isAi = s.mode === "ai";
  const isLimited = /TimeLimited|次数|开放时间/.test(s.error || "");
  let tail = "";
  if (isAi && isLimited) {
    tail = "<br><br>本次在开考前就被平台拒绝，未交卷、不消耗考试机会；请前往平台确认该考试的剩余次数与开放时间。";
  } else if (!isAi) {
    tail = "<br><br>白卷探路可能已消耗一次考试机会，请前往平台确认当前考试状态。";
  }
  $("#mErrorText").innerHTML = (s.error || "未知错误") + tail;
  modalPane("mError");
}

$("#btnCloseDone")?.addEventListener("click", () => {
  closeModal();
  $("#examUrl").value = "";
  showCard("input");
});
$("#btnCloseError")?.addEventListener("click", () => {
  closeModal();
  showCard("input");
});
