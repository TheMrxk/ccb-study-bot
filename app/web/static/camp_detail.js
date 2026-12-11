// 训练营详情：模块→主题页→视频/考试/作业
const CAMP_ID = window.CAMP_ID;
const $ = (s) => document.querySelector(s);

function postForm(url, data = {}) {
  const body = new URLSearchParams(data);
  return fetch(url, { method: "POST", body }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  });
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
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
    if (st.cn_name) { const el = $(".sb-user-name"); if (el) el.textContent = st.cn_name; }
  } catch (_) {}
})();

let TREE = null;
const treeEl = $("#cpTree");
const msg = $("#cpMsg");

function stateBadge(state) {
  if (state === "playing") return `<span class="cd-state play">▶ 观看中</span>`;
  if (state === "done") return `<span class="cd-state done">✓ 已完成</span>`;
  if (state === "added") return `<span class="cd-state added">已加入</span>`;
  return "";
}

function videoRow(v) {
  const st = stateBadge(v.local_state);
  return `<div class="cd-item cd-video">
    <span class="cd-ico">🎬</span>
    <span class="cd-name" title="${esc(v.title)}">${esc(v.title)}</span>
    ${v.hours ? `<span class="cd-hours">${v.hours}学时</span>` : ""}
    ${st}
  </div>`;
}
function examRow(e, isCert, pageFinished) {
  // 整包已完成（finishFlag=1）：考试不再给按钮，显示已通过标
  if (pageFinished) {
    return `<div class="cd-item cd-exam is-done">
      <span class="cd-ico">${isCert ? "🏆" : "📝"}</span>
      <span class="cd-name">${esc(e.name)}</span>
      <span class="cd-state done">✓ 已完成</span>
    </div>`;
  }
  if (isCert || !e.arrange_id) {
    return `<div class="cd-item cd-exam">
      <span class="cd-ico">${isCert ? "🏆" : "📝"}</span>
      <span class="cd-name">${esc(e.name)}</span>
      <span class="cd-tag ${isCert ? "cert" : "quiz"}">${isCert ? "认证考试·需手动" : "考试"}</span>
    </div>`;
  }
  // 未完成且是非认证考试：需要答题（在页头有整包「完成学习」按钮，这里只标记待答）
  return `<div class="cd-item cd-exam">
    <span class="cd-ico">📝</span>
    <span class="cd-name">${esc(e.name)}</span>
    <span class="cd-tag quiz-todo">待答题</span>
  </div>`;
}
function taskRow(t, pageId) {
  if (t.done) {
    return `<div class="cd-item cd-task is-done">
      <span class="cd-ico">🛠</span>
      <span class="cd-name">${esc(t.name)}</span>
      <span class="cd-tag task-done">✓ 已提交</span>
    </div>`;
  }
  const submitUrl = `/api/camps/${encodeURIComponent(CAMP_ID)}/page/${encodeURIComponent(pageId)}/task/${encodeURIComponent(t.component_map_id)}/submit`;
  return `<div class="cd-item cd-task">
    <span class="cd-ico">🛠</span>
    <span class="cd-name">${esc(t.name)}</span>
    <span class="cd-task-actions">
      <button type="button" class="btn small primary cd-task-auto" data-url="${submitUrl}">📄 空白文档提交</button>
    </span>
  </div>`;
}

function isCertExam(page, exam) {
  const s = (page.title + exam.name);
  return /认证|正式|期末|结业/.test(s);
}

// 课程包（页）整体状态
function pageFinishUi(p) {
  if (p.finished) {
    return { cls: " is-finished",
      head: `<span class="cd-page-badge done">✓ 恭喜您，已完成本课程学习</span>`,
      action: "" };
  }
  const hasTask = (p.tasks || []).length > 0;
  const hasQuiz = p.exams.some((e) => e.arrange_id);
  // 大题量/随机抽题卷 → AI；名字带「认证」不代表特殊（真机确认属性同普通考试）
  const aiQuiz = p.exams.some((e) => e.arrange_id && e.ai_preferred);
  // 实操作业包：网页自行完成（不含需要答题的考试时才走此分支）
  const manualLink = `https://u.ccb.com/traincamp/#/traincamp/study/${encodeURIComponent(CAMP_ID)}/${encodeURIComponent(p.page_id)}`;
  if (hasTask && !hasQuiz) {
    return { cls: " is-manual", head: `<span class="cd-page-badge manual">🛠 含实操作业，需自行完成</span>`,
      action: `<a class="btn small cd-manual-btn" href="${manualLink}" target="_blank" rel="noopener">在网页完成作业 ›</a>` };
  }
  if (aiQuiz) {
    // 随机抽题/大题量：AI 整卷作答并完成
    return { cls: "", head: "",
      action: `<button type="button" class="btn small cd-ai-btn" data-page="${esc(p.page_id)}">🤖 AI 答题并完成学习</button>` };
  }
  if (hasQuiz) {
    // 可一键把考试考到通过并提交完成
    return { cls: "", head: "",
      action: `<button type="button" class="btn small primary cd-finish-btn" data-page="${esc(p.page_id)}">✅ 答题并完成学习</button>` };
  }
  // 纯视频包：等视频刷满后由一键完成自动提交，这里只给同样的完成按钮（后端会判视频是否刷满）
  return { cls: "", head: "",
    action: `<button type="button" class="btn small primary cd-finish-btn" data-page="${esc(p.page_id)}">✅ 完成学习</button>` };
}

function render() {
  const { pages, stats } = TREE;
  $("#cpTitle").textContent = "训练营学习旅程";
  $("#cpStats").innerHTML = `
    <span>🎬 ${stats.videos} 个视频 · ${stats.video_hours} 学时</span>
    <span>📝 ${stats.exams} 个考试</span>
    <span>✅ ${stats.finished_pages || 0}/${stats.pages} 课程包已完成</span>`;

  // 按模块层级分组：一级模块（蓝条）→ 二级子模块（小标题）→ 课程包
  let html = "";
  const l1 = new Map();
  for (const p of pages) {
    const top = p.path[0] || "其它";
    if (!l1.has(top)) l1.set(top, []);
    l1.get(top).push(p);
  }
  for (const [mod, ps] of l1) {
    html += `<div class="cd-module"><div class="cd-module-head">${esc(mod)}</div><div class="cd-module-body">`;
    // 二级分组：同属一个二级子模块的课程包归到一起
    const subGroups = new Map();
    for (const p of ps) {
      const sub2 = p.path.length > 2 ? (p.path[1] || "") : "";
      if (!subGroups.has(sub2)) subGroups.set(sub2, []);
      subGroups.get(sub2).push(p);
    }
    for (const [sub2, sps] of subGroups) {
      if (sub2) html += `<div class="cd-subhead">${esc(sub2)}</div>`;
      for (const p of sps) {
        const pf = pageFinishUi(p);
        html += `<div class="cd-page${pf.cls}">
          <div class="cd-page-head">
            <div class="cd-page-titles">
              <span class="cd-page-title">${esc(p.title)}</span>
            </div>
            ${pf.head}
          </div>`;
        html += p.videos.map(videoRow).join("");
        for (const e of p.exams) html += examRow(e, false, p.finished);
        html += p.tasks.map(t => taskRow(t, p.page_id)).join("");
        for (const o of p.others) {
          if (o.code === "cuBook")
            html += `<div class="cd-item cd-other"><span class="cd-ico">📖</span><span class="cd-name">${esc(o.name)}</span><span class="cd-tag">电子书·不计视频</span></div>`;
        }
        if (pf.action) html += `<div class="cd-page-foot">${pf.action}</div>`;
        html += `</div>`;
      }
    }
    html += `</div></div>`;
  }
  treeEl.innerHTML = html;
}

// 刷视频类按钮的营级进程锁：当前营在刷时置灰（只针对本营，不影响别的营）
const DOALL_LABEL = "🎯 一键完成全部（视频+考试）";
const LEARN_LABEL = "⚡ 只刷视频";
let _lockedState = null;      // 已渲染的锁状态，避免无变化时重写 DOM
let _unlockStreak = 0;        // 连续判定“未在刷”的次数（迟滞防抖）
let _jobRunning = false;      // 一键完成任务运行中（运行期强制锁定）
function setCampLock(playing, force) {
  const b1 = $("#btnDoAll"), b2 = $("#btnLearnAll");
  if (!b1 || !b2) return;
  // 一键任务运行中一律锁；否则解锁需连续两次确认，防止调度瞬时抖动导致蓝灰闪烁
  if (_jobRunning) playing = true;
  if (!playing && !force) {
    _unlockStreak += 1;
    if (_unlockStreak < 2) return;   // 先维持锁定，下一轮仍 false 才真解
  } else {
    _unlockStreak = 0;
  }
  if (playing === _lockedState && !force) return;  // 状态没变，不动 DOM
  _lockedState = playing;
  if (playing) {
    b1.disabled = true; b2.disabled = true;
    b1.classList.add("btn-locked");
    b2.classList.add("btn-locked");
    b1.textContent = "本营正在刷课，请勿重复提交";
    b2.textContent = "正在刷课中…";
  } else {
    b1.disabled = false; b2.disabled = false;
    b1.classList.remove("btn-locked");
    b2.classList.remove("btn-locked");
    b1.textContent = DOALL_LABEL;
    b2.textContent = LEARN_LABEL;
  }
}

function treeSkeleton() {
  const mod = (items) => `
  <div class="sk-module" aria-hidden="true">
    <div class="sk-shimmer sk-mod-head"></div>
    ${items.map((w) => `<div class="sk-shimmer sk-mod-item" style="width:${w}%"></div>`).join("")}
  </div>`;
  return [mod([92, 78, 85, 64]), mod([88, 70, 52]), mod([95, 80])].join("");
}

async function load() {
  msg.textContent = "";
  const skTimer = setTimeout(() => { treeEl.innerHTML = treeSkeleton(); }, 250);
  try {
    const j = await (await fetch(`/api/camps/${CAMP_ID}/tree`)).json();
    clearTimeout(skTimer);
    if (!j.ok) throw new Error(j.error);
    TREE = j;
    render();
    setCampLock(!!j.camp_playing, true);
    msg.textContent = "";
    refreshAiGate();
  } catch (err) {
    clearTimeout(skTimer);
    treeEl.innerHTML = "";
    msg.textContent = "加载失败：" + err.message;
  }
}

// 一键刷课的「允许 AI」开关：只有已配置 AI 通道才可勾选，否则禁用并引导去设置
let _aiGateKnown = null;
async function refreshAiGate() {
  const box = $("#cpUseAi"), opt = $("#cpAiOpt"), tip = $("#cpAiTip");
  if (!box) return;
  try {
    const s = await (await fetch("/api/ai/status")).json();
    _aiGateKnown = !!s.enabled;
    if (s.enabled) {
      box.disabled = false;
      opt && opt.classList.remove("disabled");
      if (tip) tip.innerHTML = "";
    } else {
      box.checked = false;
      box.disabled = true;
      opt && opt.classList.add("disabled");
      if (tip) tip.innerHTML =
        (s.error ? escAiTip(s.error) : "未配置 AI 模型") +
        '，已禁用。<a href="/ai-settings" target="_blank">去 AI 设置配置 →</a>';
    }
  } catch (_) { /* 检测失败不阻塞主流程 */ }
}
function escAiTip(t) { const d = document.createElement("div"); d.textContent = t; return d.innerHTML; }

// 每 8 秒静默刷新营级锁状态，刷完自动解锁（带迟滞；任务运行中不解锁）
setInterval(async () => {
  try {
    const j = await (await fetch(`/api/camps/${CAMP_ID}/tree`)).json();
    if (j.ok) setCampLock(!!j.camp_playing);
  } catch (_) {}
}, 8000);

$("#btnLearnAll")?.addEventListener("click", async () => {
  const btn = $("#btnLearnAll");
  if (!confirm(`将自动刷完本营全部 ${TREE.stats.videos} 个视频（约 ${TREE.stats.video_hours} 学时），考试不处理。继续？`)) return;
  btn.disabled = true;
  btn.textContent = "正在拉取并开刷…";
  msg.textContent = "正在逐个拉取视频课程，时间较长…";
  msg.className = "msg";
  try {
    const j = await postForm(`/api/camps/${CAMP_ID}/learn`, {});
    const n = (j.learned || []).length;
    const f = (j.failed || []).length;
    msg.textContent = `已加入并开刷 ${n} 个视频${f ? `，${f} 个失败` : ""}，跳转主页查看进度`;
    msg.className = f ? "msg err" : "msg ok";
    btn.textContent = `✓ 已启动 ${n} 个`;
    setTimeout(() => location.href = window.v2go ? window.v2go("/") : "/", 1200);
  } catch (err) {
    msg.textContent = "失败：" + err.message;
    msg.className = "msg err";
    btn.disabled = false;
    btn.textContent = LEARN_LABEL;
  }
});

// ---- 一键完成全部：后台任务 + 轮询进度（先刷视频 → 再随机答考试） ----
let doAllTimer = null;
function renderDoAllResult(j) {
  const v = j.videos || {}, ex = j.exams || {}, pg = j.pages || {};
  const vf = (v.failed || []).length;
  const row = (it, cls, tag) =>
    `<div class="qv-row ${cls}"><span class="qv-tag">${tag}</span>
      <span class="qv-name">${esc(it.name || it.title || "")}<small>${esc(it.page || "")}${it.score != null ? ` · ${it.score}/${it.max}分` : ""}${it.reason ? " · " + esc(it.reason) : ""}${it.error ? " · " + esc(it.error) : ""}</small></span></div>`;
  const fin = pg.finished || [], blk = pg.blocked || [];
  const tk = j.tasks || {};
  const tDone = (tk.submitted || []).length, tFail = (tk.failed || []).length;
  return `<div class="qv-sum">🎬 视频：成功 ${v.learned ?? 0}/${v.total ?? 0}${vf ? `，失败 ${vf}` : ""}　·　📝 考试：通过 ${(ex.passed||[]).length} / 未通过 ${(ex.failed||[]).length} / 跳过 ${(ex.skipped||[]).length}　·　📄 作业：提交 ${tDone}${tFail ? `，失败 ${tFail}` : ""}　·　📦 课程包已提交 ${fin.length}/${pg.total ?? 0}</div>` +
    fin.map((x) => row(x, "ok", "已完成")).join("") +
    blk.map((x) => row(x, "warn", "待手动")).join("") +
    (ex.passed||[]).map((x) => row(x, "ok", "考通过")).join("") +
    (ex.failed||[]).map((x) => row(x, "fail", "未通过")).join("") +
    (ex.skipped||[]).map((x) => row(x, "skip", "跳过")).join("") +
    ((ex.errors||[]).map((x) => row(x, "err", "异常")).join("")) +
    ((tk.submitted||[]).map((x) => row({title:x.file, page:x.page}, "ok", "作业已交")).join("")) +
    ((tk.failed||[]).map((x) => row(x, "fail", "作业失败")).join("")) +
    (vf ? (v.failed||[]).map((x) => row(x, "err", "视频失败")).join("") : "") +
    `<p class="qv-tip">课程包「已完成」= 已点完成学习、建行进度提交成功。刚提交的作业/考试建行结算有几秒延迟，页面会自动补刷；若仍标「待手动」可稍后回本页再点一次一键完成收尾。</p>`;
}

$("#btnDoAll")?.addEventListener("click", async () => {
  const btn = $("#btnDoAll");
  const nv = TREE.stats.videos || 0, ne = TREE.stats.exams || 0, np = (TREE.pages || []).length;
  const useAi = $("#cpUseAi") && $("#cpUseAi").checked && !$("#cpUseAi").disabled;
  const aiLine = useAi
    ? "\n4) 自研算法过不了的随机/大题量考试用 AI 大模型作答（AI 答案不保证满分，限次考试会占用机会）"
    : "";
  if (!confirm(`一键完整完成本营：\n1) 刷完全部 ${nv} 个视频\n2) ${ne} 个随堂/模拟测自动考到通过（单选/判断用基线差分、多选回退枚举，每场约1秒；单卷最多试30次，没过的转「待手动」）\n3) 自动点每个课程包的「完成学习」提交进度（共 ${np} 个包）${aiLine}\n含实操作业的包会列出待你手动。\n后台运行、可离开本页。继续？`)) return;
  btn.disabled = true;
  _jobRunning = true;
  msg.className = "msg";
  try {
    const started = await postForm(`/api/camps/${CAMP_ID}/do-all`,
      useAi ? { use_ai: "1" } : {});
    const jobId = started.job_id;
    if (doAllTimer) clearInterval(doAllTimer);
    doAllTimer = setInterval(async () => {
      try {
        const s = await (await fetch(`/api/camps/do-all/${jobId}/status`)).json();
        if (!s.ok) return;
        if (s.stage === "video") {
          setCampLock(true);
          msg.textContent = `⏳ 正在加入视频课程：${s.index}/${s.total}（${s.current}）…`;
        } else if (s.stage === "exam") {
          msg.textContent = `⏳ 视频已加入后台刷课；正在把必做考试考到通过 ${s.index}/${s.total}（${s.current}）…`;
        } else if (s.stage === "task") {
          msg.textContent = `📄 正在自动提交实操作业 ${s.index}/${s.total}（${s.current}）…`;
        } else if (s.stage === "finish") {
          // 视频/考试已处理完，进入只读收尾轮询：解除强制锁，交给真实营状态。
          // 视频仍在后台刷时 camp_playing=true 会自然置灰；刷完自动解锁，不干等。
          if (_jobRunning) { _jobRunning = false; load(); }
          const manualTxt = s.manual_total ? `，另有 ${s.manual_total} 个含认证考/作业需你在网页完成` : "";
          msg.textContent = `⏳ 后台收尾：自动提交课程包 ${s.current || ""}${manualTxt}（视频刷满自动结算，本页可正常操作）`;
          msg.className = "msg";
        } else if (s.stage === "done") {
          clearInterval(doAllTimer); doAllTimer = null;
          _jobRunning = false;
          openQuizResult(renderDoAllResult(s.result));
          const pg = s.result.pages || {};
          msg.textContent = `完成：课程包已提交 ${(pg.finished||[]).length}/${pg.total}，考试通过 ${s.result.exams.passed.length}；待手动 ${(pg.blocked||[]).length} 个`;
          msg.className = "msg ok";
          // clickFinish 后建行 finishFlag 结算有秒级~分钟级延迟，立即 load 常拿到旧树。
          // 立即刷一次，随后再延迟补刷几次，让页面自动反映最终成功态（无需手动返回重进）。
          load();
          let extra = 0;
          const fixTimer = setInterval(async () => {
            extra += 1;
            await load();
            if (extra >= 4) clearInterval(fixTimer);
          }, 4000);
        } else if (s.stage === "error") {
          clearInterval(doAllTimer); doAllTimer = null;
          _jobRunning = false;
          msg.textContent = "一键完成出错：" + (s.error || "");
          msg.className = "msg err";
        }
      } catch (_) {}
    }, 2000);
  } catch (err) {
    _jobRunning = false;
    msg.textContent = "一键完成失败：" + err.message;
    msg.className = "msg err";
  }
});

// ---- 结果弹层（一键完成全部 用） ----
const quizMask = $("#quizResult"), quizBody = $("#qrBody");
function openQuizResult(html) {
  quizBody.innerHTML = html;
  quizMask.hidden = false;
  document.body.classList.add("qv-lock");
}
function closeQuizResult() {
  quizMask.hidden = true;
  document.body.classList.remove("qv-lock");
}
$("#qrClose")?.addEventListener("click", closeQuizResult);
quizMask?.addEventListener("click", (e) => { if (e.target === quizMask) closeQuizResult(); });

// ---- 单个课程包「答题并完成学习」 / 实操作业「空白文档提交」 ----
treeEl.addEventListener("click", async (ev) => {
  // 实操作业：空白 docx 自动提交
  const taskBtn = ev.target.closest(".cd-task-auto");
  if (taskBtn) {
    if (!confirm("将上传一份合法空白 Word 文档并提交该实操作业（内容不参与考核，仅满足文件要求）。确定提交？")) return;
    const oldText = taskBtn.textContent;
    taskBtn.disabled = true;
    taskBtn.textContent = "提交中…";
    msg.className = "msg";
    msg.textContent = "正在上传空白文档并提交作业…";
    try {
      const j = await postForm(taskBtn.dataset.url, {});
      if (j.submitted || j.already) {
        msg.textContent = j.already ? "该作业此前已提交。" : `✅「${j.title}」已用空白文档提交（${j.file || ""}）`;
        msg.className = "msg ok";
        await load();
      } else {
        taskBtn.disabled = false;
        taskBtn.textContent = oldText;
        msg.textContent = j.error || "作业提交失败，请改用网页手动提交";
        msg.className = "msg err";
      }
    } catch (err) {
      taskBtn.disabled = false;
      taskBtn.textContent = oldText;
      msg.textContent = "作业提交失败：" + err.message;
      msg.className = "msg err";
    }
    return;
  }

  // 训练营：AI 答题并完成学习（静默）
  const aiBtn = ev.target.closest(".cd-ai-btn");
  if (aiBtn) {
    // 1) 开通检测
    let st;
    try { st = await (await fetch("/api/ai/status")).json(); }
    catch { st = { enabled: false }; }
    if (!st || !st.enabled) {
      if (confirm((st && st.error ? st.error + "\n\n" : "尚未配置 AI 模型通道。\n") +
                  "是否现在去「AI 设置」配置或测试模型？"))
        location.href = window.v2go ? window.v2go("/ai-settings") : "/ai-settings";
      return;
    }
    // 2) 风险确认
    if (!confirm("AI 答题风险提示：答案由大模型生成、不保证通过；限次考试会占用一次机会；仅供学习研究。确定开始？"))
      return;
    const old = aiBtn.textContent;
    aiBtn.disabled = true;
    aiBtn.textContent = "答题中…";
    msg.className = "msg";
    msg.textContent = "🤖 AI 正在答题并完成学习，约需 10–40 秒，可离开本页…";
    try {
      const j = await postForm(
        `/api/camps/${CAMP_ID}/page/${aiBtn.dataset.page}/ai-finish`, {});
      if (j.finished) {
        msg.textContent = j.already ? "该课程包此前已完成。"
          : `✅「${j.title}」AI 已答完考试并完成学习！`;
        msg.className = "msg ok";
        await load();
      } else if (j.quiz_done) {
        // 考试已答完，仅差视频刷满
        msg.textContent = `✅「${j.title}」AI 已答完考试（${(j.quizzes||[]).map(q=>`${q.answered}/${q.total}`).join("，")} 题）。${j.hint || "等视频刷完即可完成学习。"}`;
        msg.className = "msg ok";
        await load();
      } else if (j.need_ai) {
        aiBtn.disabled = false; aiBtn.textContent = old;
        if (confirm("尚未配置 AI 模型通道。是否现在去配置？")) location.href = window.v2go ? window.v2go("/ai-settings") : "/ai-settings";
      } else {
        aiBtn.disabled = false; aiBtn.textContent = old;
        const map = {
          video: j.hint || "AI 已答完考试，但视频未刷完，请先刷视频后再来",
          cert: "含认证考试，需手动通过后再提交",
          ai: `AI 答题失败（${j.exam || ""}）：${j.error || "模型或网络错误，可稍后重试"}`,
        };
        msg.textContent = `「${j.title}」${map[j.need_manual] || "暂无法完成"}`;
        msg.className = "msg err";
      }
    } catch (err) {
      aiBtn.disabled = false; aiBtn.textContent = old;
      msg.textContent = "AI 答题失败：" + err.message;
      msg.className = "msg err";
    }
    return;
  }

  const btn = ev.target.closest(".cd-finish-btn");
  if (!btn) return;
  const pageId = btn.dataset.page;
  const oldText = btn.textContent;
  btn.disabled = true;
  btn.textContent = "答题提交中…";
  msg.className = "msg";
  msg.textContent = "正在把本课程包的考试考到通过并提交完成…（约几秒，多选卷最多约15秒）";
  try {
    const j = await postForm(`/api/camps/${CAMP_ID}/page/${pageId}/finish`, {});
    if (j.finished) {
      msg.textContent = j.already ? "该课程包此前已完成。" : `✅「${j.title}」已完成本课程学习！`;
      msg.className = "msg ok";
      await load();   // 刷新树，整包变完成态
    } else {
      btn.disabled = false;
      btn.textContent = oldText;
      const map = {
        quiz: "该课程包的考试在 30 次内没能自动通过，请手动答题",
        video: j.hint || "视频尚未刷完，请先一键完成刷视频",
        cert: "含认证考试，需手动通过后再提交",
        task: "含实操作业，需手动完成后再提交",
      };
      msg.textContent = `「${j.title}」${map[j.need_manual] || "暂无法完成"}`;
      msg.className = "msg err";
    }
  } catch (err) {
    btn.disabled = false;
    btn.textContent = oldText;
    msg.textContent = "完成失败：" + err.message;
    msg.className = "msg err";
  }
});

load();
