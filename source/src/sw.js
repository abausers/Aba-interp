// 오프라인 실행용 서비스 워커: 앱 파일은 미리 저장, WebLLM 라이브러리(CDN)는 처음 받을 때 저장.
// (번역·회의록 모델 파일은 WebLLM이 직접 브라우저 저장소에 보관)
const V = 'corban-web-v1';
const SHELL = ['./', './index.html', './manifest.webmanifest', './js/app.js', './js/db.js', './js/recorder.js', './js/speech.js',
  './js/llm.js', './js/translate.js', './js/minutes.js', './icons/icon-192.png', './icons/icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V && k.startsWith('corban-web')).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  const same = u.origin === location.origin;
  const lib = /(^|\.)esm\.run$|cdn\.jsdelivr\.net$/.test(u.hostname);
  if (!same && !lib) return;                       // 모델 파일 등은 건드리지 않음
  e.respondWith(caches.open(V).then(async c => {
    const hit = await c.match(e.request);
    const net = fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; }).catch(() => hit);
    return same ? (await net.catch(() => null)) || hit : hit || net;   // 앱 파일: 최신 우선, 라이브러리: 저장본 우선
  }));
});
