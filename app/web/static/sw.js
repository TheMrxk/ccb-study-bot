// 最小 service worker：提供安装条件 + 离线壳，不拦截刷课请求
// 缓存版本随发版 bump：activate 时清掉所有旧版本壳，避免标题/静态资源残留
const CACHE = "ccb-shell-v2";
self.addEventListener("install", (e) => { self.skipWaiting(); });
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});
// 仅对导航请求做 network-first，API 一律放行，不缓存
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.mode === "navigate") {
    e.respondWith(
      fetch(req)
        .then((res) => {
          // 网络成功：刷新离线壳缓存，始终保持最新
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put("/", copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match("/"))
    );
  }
});
