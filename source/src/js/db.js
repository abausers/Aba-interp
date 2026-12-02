// IndexedDB 저장소: 세션(메타·문장·회의록)과 녹음 조각(10초 단위)을 따로 저장.
// 녹음 조각은 도착하는 즉시 저장하므로 브라우저가 갑자기 닫혀도 그 시점까지의 녹음이 남는다.
const DB_NAME = 'corban-web', DB_VER = 1;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('sessions')) d.createObjectStore('sessions', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('chunks')) {
        const c = d.createObjectStore('chunks', { keyPath: ['sid', 'part', 'seq'] });
        c.createIndex('sid', 'sid');
      }
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}

function tx(store, mode, fn) {
  return open().then(d => new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    Promise.resolve(fn(s)).then(v => { out = v; });
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  }));
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

// 브라우저 저장소를 못 쓰는 환경(휴대폰에서 파일로 연 경우 등)에서는 메모리에만 보관 → 화면을 닫으면 사라짐
export let memoryOnly = false;
const mem = { sessions: new Map(), chunks: [] };
async function safe(fn, fallback) { if (!memoryOnly) { try { return await fn(); } catch { memoryOnly = true; } } return fallback(); }

const idb = {
  putSession: s => tx('sessions', 'readwrite', st => { st.put(JSON.parse(JSON.stringify(s))); }),
  getSession: id => tx('sessions', 'readonly', st => req(st.get(id))),
  listSessions: () => tx('sessions', 'readonly', st => req(st.getAll())).then(a => a.sort((x, y) => y.startMs - x.startMs)),
  putChunk: (sid, part, seq, blob) => tx('chunks', 'readwrite', st => { st.put({ sid, part, seq, blob }); }),
  async getParts(sid) {
    const rows = await tx('chunks', 'readonly', st => req(st.index('sid').getAll(sid)));
    const parts = new Map();
    rows.sort((a, b) => a.part - b.part || a.seq - b.seq).forEach(r => {
      if (!parts.has(r.part)) parts.set(r.part, []);
      parts.get(r.part).push(r.blob);
    });
    return parts;            // part → [Blob]
  },
  async chunkBytes(sid) {
    const rows = await tx('chunks', 'readonly', st => req(st.index('sid').getAll(sid)));
    return rows.reduce((n, r) => n + (r.blob?.size || 0), 0);
  },
  async deleteSession(sid) {
    await tx('sessions', 'readwrite', st => { st.delete(sid); });
    const keys = await tx('chunks', 'readonly', st => req(st.index('sid').getAllKeys(sid)));
    await tx('chunks', 'readwrite', st => { keys.forEach(k => st.delete(k)); });
  },
  async deleteAudio(sid) {
    const keys = await tx('chunks', 'readonly', st => req(st.index('sid').getAllKeys(sid)));
    await tx('chunks', 'readwrite', st => { keys.forEach(k => st.delete(k)); });
  },
};

export const db = {
  putSession: s => safe(() => idb.putSession(s), () => { mem.sessions.set(s.id, JSON.parse(JSON.stringify(s))); }),
  getSession: id => safe(() => idb.getSession(id), () => mem.sessions.get(id)),
  listSessions: () => safe(() => idb.listSessions(), () => [...mem.sessions.values()].sort((x, y) => y.startMs - x.startMs)),
  putChunk: (sid, part, seq, blob) => safe(() => idb.putChunk(sid, part, seq, blob), () => { mem.chunks.push({ sid, part, seq, blob }); }),
  getParts: sid => safe(() => idb.getParts(sid), () => { const m = new Map(); mem.chunks.filter(r => r.sid === sid).sort((a, b) => a.part - b.part || a.seq - b.seq).forEach(r => { if (!m.has(r.part)) m.set(r.part, []); m.get(r.part).push(r.blob); }); return m; }),
  chunkBytes: sid => safe(() => idb.chunkBytes(sid), () => mem.chunks.filter(r => r.sid === sid).reduce((n, r) => n + r.blob.size, 0)),
  deleteSession: sid => safe(() => idb.deleteSession(sid), () => { mem.sessions.delete(sid); mem.chunks = mem.chunks.filter(r => r.sid !== sid); }),
  deleteAudio: sid => safe(() => idb.deleteAudio(sid), () => { mem.chunks = mem.chunks.filter(r => r.sid !== sid); }),
};

export async function storageInfo() {
  try {
    const persisted = navigator.storage?.persisted ? await navigator.storage.persisted() : false;
    const est = navigator.storage?.estimate ? await navigator.storage.estimate() : {};
    return { persisted, usage: est.usage || 0, quota: est.quota || 0 };
  } catch { return { persisted: false, usage: 0, quota: 0 }; }
}
export async function askPersist() { try { return await navigator.storage?.persist?.(); } catch { return false; } }
