// 建行学习 · 所向无敌 · 首页交互
const $ = (s) => document.querySelector(s);

function postForm(url, data = {}) {
  const body = new URLSearchParams(data);
  return fetch(url, { method: "POST", body }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  });
}

// 退出
$("#btnLogout").addEventListener("click", async () => {
  await postForm("/api/logout");
  location.href = "/login";
});

// 倍速/并发控件已迁至「系统设置 → 播放设置」页（/play-settings），
// 对应交互见 play_settings.js；本页不再渲染这两个下拉，相关逻辑随之移除。

// 添加课程
// 添加课程：手动链接 / 二维码识别后一键拉取
const addInput = $("#addInput");

// 二维码本地解码（复用 qr-visit 的 jsQR 方案，后端零图像依赖）
function decodeQrFile(file) {
  return new Promise((resolve) => {
    // HEIC/HEIF（iPhone 默认格式）浏览器无法解码到 canvas
    if (/image\/hei(c|f)/i.test(file.type) || /\.(hei(c|f))$/i.test(file.name || "")) {
      resolve("");
      return;
    }
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      try {
        const N = Math.max(img.width, img.height);
        // 多尺度 + 灰度/对比度增强，对抗屏摄摩尔纹/反光/水印（与考试扫码同款）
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
          // 灰度 + 对比度拉伸后再解一次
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
          } catch (e) { /* 预处理失败则继续下一尺度 */ }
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

const btnQrPick = $("#btnQrPick");
const qrFile = $("#qrFile");
const qrHint = $("#qrHint");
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
      // 二维码可能是纯链接，也可能是一段文本里夹着链接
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

$("#addForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = $("#addMsg");
  const val = addInput.value.trim();
  if (!val) {
    msg.textContent = "请先粘贴链接或扫码识别";
    msg.className = "msg err";
    return;
  }
  msg.textContent = "正在拉取，请稍候…";
  msg.className = "msg";
  try {
    const j = await postForm("/api/courses", {
      package_id: val,
      title: "",
    });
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

// 集中培训「一键刷满」按钮在 index.html 内用 onclick 直接跳 /central-train，
// 不再需要扫描绑定（旧 /api/scan 后端保留备用，主页入口已下线）。

// Tab 切换
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
    tab.classList.add("active");
    $("#pane-" + tab.dataset.tab).classList.add("active");
  });
});

// 单个课程开始 / 停止（事件委托）
document.addEventListener("click", async (e) => {
  const startBtn = e.target.closest(".js-start");
  const stopBtn = e.target.closest(".js-stop");
  if (startBtn) {
    const id = startBtn.dataset.course;
    startBtn.disabled = true;
    startBtn.textContent = "…";
    try {
      await postForm(`/api/courses/${id}/start`);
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
          postForm(`/api/videos/${v.id}/pause`).catch(() => {})
        )
      );
      setTimeout(() => location.reload(), 600);
    } catch (err) {
      alert("停止失败：" + err.message);
      stopBtn.disabled = false;
    }
  }
});

// 准备观看：全部开始
const startAll = $("#btnStartAllReady");
if (startAll) {
  startAll.addEventListener("click", async () => {
    const ids = [...document.querySelectorAll("#pane-ready .js-start")].map(
      (b) => b.dataset.course
    );
    if (!ids.length) return;
    startAll.disabled = true;
    startAll.textContent = "启动中…";
    for (const id of ids) {
      await postForm(`/api/courses/${id}/start`).catch(() => {});
    }
    location.reload();
  });
}

// 定时静默刷新进度：只更新进度条/数字，绝不整页刷新
async function silentUpdate() {
  try {
    const rows = await fetch("/api/my-courses").then((r) => r.json());
    (rows.courses || []).forEach((c) => {
      const row = document.querySelector(
        `.course-row[data-course="${c.id}"]`
      );
      if (!row) return;
      const bar = row.querySelector(".js-bar");
      const sub = row.querySelector(".js-sub");
      if (bar) bar.style.width = c.pct + "%";
      if (sub)
        sub.textContent =
          `${c.done}/${c.total} 个视频 · ${c.pct}%`;
    });
  } catch {
    /* 静默失败，不打扰 */
  }
}
setInterval(silentUpdate, 5000);

/* 网络自学一键刷满已迁移到独立页 /online-train（v5.4.1），
   主页 #btnOnlineFill 用 onclick 直接跳转，旧弹窗/倒计时逻辑移除。 */

/* ==================== 侧边栏 ==================== */

const sidebar = $("#sidebar");
const mask = $("#sidebarMask");
const PIN_KEY = "ccb_sb_pinned";
const isDesktop = () => window.innerWidth >= 900;

function openSidebar() {
  sidebar.classList.add("open");
  if (isDesktop()) {
    document.body.classList.add("sb-pinned");
  } else {
    mask.classList.add("show");
  }
}
function closeSidebar() {
  sidebar.classList.remove("open");
  mask.classList.remove("show");
  if (isDesktop()) document.body.classList.remove("sb-pinned");
}

// 桌面默认固定；手机默认收起
if (localStorage.getItem(PIN_KEY) !== "0" && isDesktop()) {
  openSidebar();
}

$("#btnToggle").addEventListener("click", () => {
  if (sidebar.classList.contains("open")) closeSidebar();
  else openSidebar();
});
mask.addEventListener("click", closeSidebar);

// 侧边栏分组展开/收起与“当前组自动展开”统一由公共 /static/sidebar.js 负责，
// 这里不再默认展开第一个分组，保证与其他页面行为一致。

// 占位项
document.querySelectorAll(".placeholder").forEach((el) => {
  el.addEventListener("click", (e) => {
    e.preventDefault();
    alert(el.dataset.placeholder || "功能开发中");
  });
});

/* ==================== 关于（已收口到公共 sidebar.js，全站统一，首页不再单独绑定） ==================== */

/* ==================== 清除记录 ==================== */

document.querySelectorAll(".js-clear").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const bucket = btn.dataset.bucket;
    const label = bucket === "done" ? "已观看" : "准备观看";
    if (!confirm(`确定清除「${label}」的全部本地记录吗？\n仅删除本面板记录，不影响建行平台。`))
      return;
    btn.disabled = true;
    try {
      const r = await postForm("/api/courses/clear", { bucket });
      alert(`已清除 ${r.deleted} 条记录`);
      location.reload();
    } catch (err) {
      alert("清除失败：" + err.message);
      btn.disabled = false;
    }
  });
});

/* ==================== 版本公告弹窗 ==================== */
(async function initAnnouncement() {
  const modal = document.getElementById("announceModal");
  if (!modal) return;
  try {
    const r = await fetch("/api/announcement").then((r) => r.json());
    if (!r.show) return;
    document.getElementById("announceVer").textContent =
      `${r.version} · ${r.date}`;
    document.getElementById("announceList").innerHTML = (r.items || [])
      .map((t) => `<li>${t}</li>`)
      .join("");
    modal.classList.add("show");
    const close = async () => {
      modal.classList.remove("show");
      await fetch("/api/announcement/read", { method: "POST" }).catch(() => {});
    };
    document.getElementById("closeAnnounce").addEventListener("click", close);
  } catch (err) {
    /* 公告失败不影响主功能 */
  }
})();

// 全站搜索入口：回车/点搜索 → 跳搜索结果页（与一键拉取区分，不直接加课）
(function () {
  const form = document.getElementById("globalSearchForm");
  const input = document.getElementById("globalSearchInput");
  if (!form || !input) return;
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const kw = input.value.trim();
    if (!kw) { input.focus(); return; }
    location.href = "/search?q=" + encodeURIComponent(kw);
  });
})();
