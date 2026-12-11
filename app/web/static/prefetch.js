/* ============================================================================
 * prefetch.js — v5.6.8 一级 tab 目标页空闲预取（纯前端，不改任何跳转逻辑）
 *
 * 原理：一级页加载完成、浏览器空闲时，后台用 fetch 预取另外三个 tab 的 HTML，
 * 配合 sw.js 的 /static CacheFirst 与浏览器 HTTP 缓存，用户点 tab 整页跳转时
 * 回源请求大概率命中缓存，显著缩短白屏等待。
 *
 * 安全边界（吸取 v5.7.0 SPA 翻车教训，本模块只做预取，绝不拦截/改写导航）：
 *  - 不 preventDefault、不操作 history、不替换 DOM、不重放脚本
 *  - 只发 GET 预取，失败静默忽略，不影响任何现有功能
 *  - 用 requestIdleCallback 退 setTimeout，不抢首屏资源；弱网/省流量模式跳过
 *  - 每页最多预取一次，session 内去重，避免重复请求
 * ========================================================================== */
(function () {
  "use strict";

  // 一级 tab 的四个路由（当前页会自动排除）
  var TAB_ROUTES = ["/", "/learn-board", "/v2/tools", "/v2/mine"];
  var PREFETCHED = {};

  function supportsIdle() {
    return "requestIdleCallback" in window;
  }

  function isSaveData() {
    // 省流量模式或 2G 慢网不预取，避免浪费用户流量
    var conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (!conn) return false;
    if (conn.saveData) return true;
    return conn.effectiveType === "slow-2g" || conn.effectiveType === "2g";
  }

  function prefetch(url) {
    if (PREFETCHED[url]) return;
    PREFETCHED[url] = true;
    // 只预取同源文档；credentials 带上以拿到登录态页面
    fetch(url, { credentials: "same-origin", headers: { "X-Prefetch": "1" } })
      .then(function (res) {
        // 读一次 body 让浏览器真正完成缓存；失败/非 HTML 静默丢弃
        if (res.ok) return res.text();
      })
      .catch(function () { /* 预取失败不影响主流程 */ });
  }

  function schedule() {
    if (isSaveData()) return;
    var here = location.pathname;
    var targets = TAB_ROUTES.filter(function (u) {
      // "/" 与当前路径等价判断
      if (u === here) return false;
      if (here === "/" && u === "/") return false;
      return true;
    });
    var run = function () {
      // 错开 350ms 逐个预取，避免并发抢占
      targets.forEach(function (u, i) {
        setTimeout(function () { prefetch(u); }, i * 350);
      });
    };
    if (supportsIdle()) {
      window.requestIdleCallback(run, { timeout: 2500 });
    } else {
      setTimeout(run, 1200);
    }
  }

  if (document.readyState === "complete") {
    schedule();
  } else {
    window.addEventListener("load", schedule);
  }
})();
