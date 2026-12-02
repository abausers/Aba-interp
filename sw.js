// 오프라인 실행용: 앱 파일과 WebLLM 라이브러리(CDN)를 저장. 모델 파일은 WebLLM이 따로 보관.
const V = 'aba-interp-v4';
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V && k.startsWith('aba-interp')).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  const same = u.origin === location.origin, lib = /(^|\.)esm\.run$|cdn\.jsdelivr\.net$/.test(u.hostname);
  if (!same && !lib) return;
  e.respondWith(caches.open(V).then(async c => {
    const hit = await c.match(e.request);
    const net = fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; }).catch(() => hit);
    return same ? (await net) || hit : hit || net;
  }));
});
