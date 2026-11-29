// 英語口（独立版）の Service Worker。
// アプリの殻（HTML / JS / CSS / 設定）をキャッシュし、オフラインでも
// 起動できるようにする。教材データの控えは IndexedDB、音声は
// Cache Storage（アプリ側の audio.ts が eigokuchi-audio-v1 を使用）。
// 殻を更新したら CACHE の版を上げること。
const CACHE = "eigokuchi-shell-v5";
const SHELL = [
  "./",
  "./index.html",
  "./app.js",
  "./styles.css",
  "./config.json",
  "./manifest.webmanifest",
  "./icon.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith("eigokuchi-shell-") && k !== CACHE)
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // 設定は新しいものを優先し、だめならキャッシュで続ける
  if (url.pathname.endsWith("/config.json")) {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(request);
          const cache = await caches.open(CACHE);
          cache.put(request, res.clone());
          return res;
        } catch {
          const hit = await caches
            .open(CACHE)
            .then((c) => c.match(request, { ignoreSearch: true }));
          if (hit) return hit;
          throw new Error("config unavailable");
        }
      })(),
    );
    return;
  }

  // 殻はキャッシュ優先（無ければ通信して次回用に残す）
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(request, { ignoreSearch: true });
      if (hit) return hit;
      const res = await fetch(request);
      if (res.ok) cache.put(request, res.clone());
      return res;
    })(),
  );
});
