// v5.6.7 service worker：导航 network-first（保离线壳）+ 静态资源 CacheFirst（二次访问秒开）
// 缓存版本随发版 bump：activate 清掉所有旧缓存，避免标题/静态资源残留。
// 静态资源 URL 都带 ?v=版本号，内容变更必换 URL，CacheFirst 不会读到旧文件。
const CACHE = "ccb-shell-v10";
const STATIC_CACHE = "ccb-static-v10";
self.addEventListener("install", (e) => { self.skipWaiting(); });
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((k) => k !== CACHE && k !== STATIC_CACHE).map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;                 // POST 刷课/动作请求一律放行，不缓存
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;      // 跨域（CF 统计等）不拦截

  // 静态资源：CacheFirst，命中直接返回，未命中走网络并回填（带版本号天然防陈旧）
  if (url.pathname.startsWith("/static/")) {
    e.respondWith(
      caches.open(STATIC_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      })
    );
    return;
  }

  // 仅对导航请求做 network-first，API 一律放行，不缓存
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
