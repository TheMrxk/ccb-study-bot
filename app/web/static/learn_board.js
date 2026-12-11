// v5.5 观看进度独立页 /learn-board 交互
// 从旧 index.js 迁移：二维码识别、一键拉取、三 tab、单课开始/停止、全部开始、清除、静默刷新。
// 抽屉/退出/玻璃 tab/占位已在公共 home_v2.js，这里只做看板业务。
const $lb = (s) => document.querySelector(s);

function lbPost(url, data = {}) {
  const body = new URLSearchParams(data);
  return fetch(url, { method: "POST", body }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  });
}

/* ---------------- 二维码本地解码（与旧 index.js 同方案，jsQR 懒加载） ---------------- */
async function decodeQrFile(file) {
  if (window.ensureJsQR) await window.ensureJsQR();   // v5.6.7 按需加载 jsQR
  return new Promise((resolve) => {
    if (/image\/hei(c|f)/i.test(file.type) || /\.(hei(c|f))$/i.test(file.name || "")) {
      resolve("");
      return;
    }
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      try {
        const N = Math.max(img.width, img.height);
        const scales = [1, 1600 / N, 1100 / N, 760 / N]
          .map((s) => Math.min(1, s))
          .filter((s, i, arr) => s > 0.2 && arr.indexOf(s) === i);
        let text = "";
        for (const s of scales) {
          const w = Math.max(1, Math.round(img.width * s));
          const h = Math.max(1, Math.round(img.height * s));
          const c = document.createElement("canvas");
          c.width = w; c.height = h;
          const ctx = c.getContext("2d", { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, w, h);
          let code = window.jsQR
            ? window.jsQR(ctx.getImageData(0, 0, w, h).data, w, h,
                           { inversionAttempts: "attemptBoth" })
            : null;
          if (code && code.data) { text = code.data; break; }
          try {
            const im = ctx.getImageData(0, 0, w, h), d = im.data;
            let mn = 255, mx = 0;
            for (let i = 0; i < d.length; i += 4) {
              const g = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
              if (g < mn) mn = g; if (g > mx) mx = g;
            }
            const span = mx - mn || 1;
            for (let i = 0; i < d.length; i += 4) {
              const g = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
              const v = Math.round(((g - mn) / span) * 255);
              d[i] = d[i + 1] = d[i + 2] = v;
            }
            ctx.putImageData(im, 0, 0);
            code = window.jsQR
              ? window.jsQR(ctx.getImageData(0, 0, w, h).data, w, h,
                            { inversionAttempts: "attemptBoth" })
              : null;
            if (code && code.data) { text = code.data; break; }
          } catch (e) { /* 预处理失败继续下一尺度 */ }
        }
        URL.revokeObjectURL(url);
        resolve(text);
      } catch (err) {
        URL.revokeObjectURL(url);
        resolve("");
      }
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(""); };
    img.src = url;
  });
}

const addInput = $lb("#addInput");
const btnQrPick = $lb("#btnQrPick");
const qrFile = $lb("#qrFile");
const qrHint = $lb("#qrHint");
if (btnQrPick && qrFile) {
  btnQrPick.addEventListener("click", () => qrFile.click());
  qrFile.addEventListener("change", async () => {
    const f = qrFile.files && qrFile.files[0];
    if (!f) return;
    btnQrPick.disabled = true;
    qrHint.textContent = "正在识别二维码…";
    qrHint.className = "add-hint";
    try {
      const text = await decodeQrFile(f);
      const m = text.match(/https?:\/\/[^\s"'<>]+/);
      const link = m ? m[0] : text.trim();
      if (link) {
        addInput.value = link;
        qrHint.textContent = "识别成功，确认后点「一键拉取」";
        qrHint.className = "add-hint ok";
        addInput.focus();
      } else {
        qrHint.textContent = "未识别到有效链接，可手动粘贴";
        qrHint.className = "add-hint err";
      }
    } finally {
      btnQrPick.disabled = false;
      qrFile.value = "";
    }
  });
}

$lb("#addForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = $lb("#addMsg");
  const val = addInput.value.trim();
  if (!val) {
    msg.textContent = "请先粘贴链接或扫码识别";
    msg.className = "msg err";
    return;
  }
  msg.textContent = "正在拉取，请稍候…";
  msg.className = "msg";
  try {
    const j = await lbPost("/api/courses", { package_id: val, title: "" });
    const label = { workshop: "专题班", wk: "微课", course: "课程" }[j.kind] || "课程";
    msg.textContent = j.videos
      ? `拉取成功（${label}），共 ${j.videos} 个视频`
      : `拉取成功（${label}）`;
    msg.className = "msg ok";
    setTimeout(() => location.reload(), 700);
  } catch (err) {
    msg.textContent = "失败：" + err.message;
    msg.className = "msg err";
  }
});

/* ---------------- Tab 切换 ---------------- */
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
    tab.classList.add("active");
    $lb("#pane-" + tab.dataset.tab).classList.add("active");
  });
});

/* ---------------- 单课开始 / 停止（事件委托） ---------------- */
document.addEventListener("click", async (e) => {
  const startBtn = e.target.closest(".js-start");
  const stopBtn = e.target.closest(".js-stop");
  if (startBtn) {
    const id = startBtn.dataset.course;
    startBtn.disabled = true;
    startBtn.textContent = "…";
    try {
      await lbPost(`/api/courses/${id}/start`);
      location.reload();
    } catch (err) {
      alert("启动失败：" + err.message);
      startBtn.disabled = false;
    }
  }
  if (stopBtn) {
    const id = stopBtn.dataset.course;
    stopBtn.disabled = true;
    try {
      const rows = await fetch(`/api/courses/${id}/videos`).then((r) => r.json());
      await Promise.all(
        (rows.videos || []).map((v) =>
          lbPost(`/api/videos/${v.id}/pause`).catch(() => {}))
      );
      setTimeout(() => location.reload(), 600);
    } catch (err) {
      alert("停止失败：" + err.message);
      stopBtn.disabled = false;
    }
  }
});

/* ---------------- 准备观看：全部开始 ---------------- */
const startAll = $lb("#btnStartAllReady");
if (startAll) {
  startAll.addEventListener("click", async () => {
    const ids = [...document.querySelectorAll("#pane-ready .js-start")]
      .map((b) => b.dataset.course);
    if (!ids.length) return;
    startAll.disabled = true;
    startAll.textContent = "启动中…";
    for (const id of ids) {
      await lbPost(`/api/courses/${id}/start`).catch(() => {});
    }
    location.reload();
  });
}

/* ---------------- 清除记录 ---------------- */
document.querySelectorAll(".js-clear").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const bucket = btn.dataset.bucket;
    const label = bucket === "done" ? "已观看" : "准备观看";
    if (!confirm(`确定清除「${label}」的全部本地记录吗？\n仅删除本面板记录，不影响建行平台。`))
      return;
    btn.disabled = true;
    try {
      const r = await lbPost("/api/courses/clear", { bucket });
      alert(`已清除 ${r.deleted} 条记录`);
      location.reload();
    } catch (err) {
      alert("清除失败：" + err.message);
      btn.disabled = false;
    }
  });
});

/* ---------------- 定时静默刷新进度（只更新进度条/数字） ---------------- */
async function silentUpdate() {
  try {
    const rows = await fetch("/api/my-courses").then((r) => r.json());
    (rows.courses || []).forEach((c) => {
      const row = document.querySelector(`.course-row[data-course="${c.id}"]`);
      if (!row) return;
      const bar = row.querySelector(".js-bar");
      const sub = row.querySelector(".js-sub");
      if (bar) bar.style.width = c.pct + "%";
      if (sub) sub.textContent = `${c.done}/${c.total} 个视频 · ${c.pct}%`;
    });
  } catch { /* 静默失败 */ }
}
setInterval(silentUpdate, 5000);
