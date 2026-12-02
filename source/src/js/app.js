// Corban 통역 웹앱 — 메인
import { db, storageInfo, askPersist, memoryOnly } from './db.js';
import { Recorder, extOf } from './recorder.js';
import { Speech, speechSupported, localStatus, installLocal } from './speech.js';
import { Llm, gpuInfo, MODEL_CHOICES } from './llm.js';
import { chromeTranslator, chromeTranslatorUsable, llmTranslate, LANG_KO } from './translate.js';
let chromeTr = false;
const hasChromeTranslator = () => chromeTr;
import { Minutes, wrapMinutes, ts, line } from './minutes.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const SPK = ['A', 'B', 'C', 'D', 'E', 'F'];

// ───────── 설정 ─────────
const DEF = {
  koTarget: 'en', xxTarget: 'ko', recog: 'auto', llm: 'large', screen: 'awake',
  bitrate: 64000, format: 'webm', autoMinutes: true, liveSum: true, noticeSeen: false, names: {}
};
const cfg = (() => { try { return { ...DEF, ...JSON.parse(localStorage.getItem('corban-cfg') || '{}') }; } catch { return { ...DEF }; } })();
const saveCfg = () => { try { localStorage.setItem('corban-cfg', JSON.stringify(cfg)); } catch {} };
const targetFor = l => l === 'ko' ? cfg.koTarget : (cfg.xxTarget === l ? 'ko' : cfg.xxTarget);

// ───────── 상태 ─────────
let sess = null;
let recording = false, paused = false;
let acc = 0, runStart = 0;
let rec = null, speech = null, wake = null, hiddenAt = 0, lastChunkBeforeHide = 0;
let curLang = 'ko', curSpk = null, nextId = 1, recogMode = 'server';
const llm = new Llm(); let llmBusy = false, llmState = 'off', llmMsg = '';
let minutes = null, minutesRunning = false;
const cards = new Map();
let liveCard = null, saveTimer = null, autosaveTimer = null;

const clock = () => acc + (recording && !paused ? (Date.now() - runStart) / 1000 : 0);

function toast(m, ms = 3500) {
  const t = $('toast');
  t.textContent = m;
  t.classList.add('on');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('on'), ms);
}

// ───────── 상태 칩 ─────────
function modelCard() {
  const show = !chromeTr && (llmState === 'need' || llmState === 'loading');
  $('modelCard').hidden = !show;
  if (!show) return;
  const loading = llmState === 'loading';
  $('mcText').textContent = loading
    ? `번역 모델 준비 중… ${llmMsg} (처음 한 번만, 받는 동안 화면을 켜 두세요)`
    : '번역하려면 번역 모델을 한 번 받아야 합니다. 받은 뒤에는 인터넷 없이 동작합니다(Wi-Fi 권장).';
  $('mcBtns').hidden = loading;
  $('mcBar').style.width = loading ? (parseFloat(llmMsg) || 0) + '%' : '0';
}
async function getModel(size) { cfg.llm = size; saveCfg(); llmState = 'off'; await prepareLlm(true, true); }
$('mcLarge').onclick = () => getModel('large');
$('mcSmall').onclick = () => getModel('small');

async function chips() {
  modelCard();
  const c = [];
  if (!speechSupported) c.push(['bad', '음성 인식 미지원 브라우저(녹음만)']);
  else c.push([recogMode === 'local' ? 'ok' : 'warn', recogMode === 'local' ? '인식: 기기 안' : '인식: Google 서버']);
  const m = llmState === 'ready' ? 'Qwen3' : llmState === 'loading' ? `모델 준비 ${llmMsg}` : llmState === 'need' ? '모델 받기 필요' : llmState === 'nogpu' ? 'GPU 없음' : '꺼짐';
  if (hasChromeTranslator()) {
    c.push(['ok', '번역: Chrome 내장']);
    c.push([llmState === 'ready' ? 'ok' : 'warn', '회의록: ' + (llmState === 'ready' ? m : m + '(추출식)')]);
  } else {
    c.push([llmState === 'ready' ? 'ok' : 'warn', '번역·회의록: ' + m]);
  }
  if (cfg.screen === 'awake') c.push([wake ? 'ok' : (recording ? 'bad' : ''), wake ? '화면 켜짐 유지 중' : ('wakeLock' in navigator ? '화면 켜짐 유지(녹음 시)' : '화면 켜짐 유지 미지원')]);
  else c.push(['warn', '화면 꺼짐 허용(인식 끊김 주의)']);
  $('chips').innerHTML = c.map(([k, t]) => `<span class="chip ${k}">${esc(t)}</span>`).join('');
}

// ───────── 화면 켜짐(Wake Lock) ─────────
async function acquireWake() {
  if (cfg.screen !== 'awake' || !('wakeLock' in navigator) || wake) return;
  try { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; chips(); }); }
  catch { wake = null; }
  chips();
}
async function releaseWake() { try { await wake?.release(); } catch {} wake = null; chips(); }

document.addEventListener('visibilitychange', async () => {
  if (!recording) return;
  if (document.hidden) { hiddenAt = Date.now(); lastChunkBeforeHide = rec?.lastChunkAt || 0; scheduleSave(0); return; }
  const gapSec = (Date.now() - hiddenAt) / 1000;
  await acquireWake();
  const recordedOn = !!rec && rec.active && (gapSec < 12 || rec.lastChunkAt > lastChunkBeforeHide);
  if (!rec?.active) await reopenMic('화면이 꺼진 동안 마이크가 닫혔습니다');
  if (gapSec >= 3 && !paused) {
    const g = { start: Math.max(0, clock() - gapSec), end: clock(), recorded: recordedOn };
    sess.gaps.push(g); renderGap(g);
    toast(`화면이 ${fmtDur(gapSec)} 동안 꺼져 있었습니다 — 그동안 인식은 멈췄고, 녹음은 ${recordedOn ? '계속됐습니다' : '멈췄을 수 있습니다'}`, 6000);
  }
  if (!paused) speech?.resumeIfWanted();
});
const fmtDur = s => s >= 60 ? `${Math.floor(s / 60)}분 ${Math.round(s % 60)}초` : `${Math.round(s)}초`;

// ───────── 절전 화면 ─────────
let dimTap = 0;
$('btnDim').onclick = () => { $('dim').classList.add('on'); acquireWake(); };
$('dim').addEventListener('click', () => { const n = Date.now(); if (n - dimTap < 450) $('dim').classList.remove('on'); dimTap = n; });

// ───────── 렌더링 ─────────
const metaOf = u => {
  const names = sess?.names || cfg.names;
  const parts = [ts(u.start), u.spk ? `<span class="spk">${esc(names[u.spk] || '화자 ' + u.spk)}</span>` : '', `${LANG_KO[u.lang] || u.lang}→${LANG_KO[u.target] || u.target}`];
  if (u.trBy && u.trBy !== '-') parts.push(esc(u.trBy));
  if (u.edited) parts.push('수정됨');
  return parts.filter(Boolean).join(' · ');
};
function trHtml(u) {
  if (u.tr && String(u.tr).trim()) return `<div class="t">${esc(u.tr)}</div>`;
  const m = {
    wait: (llm.ready || chromeTr) ? '번역 대기…' : (llmState === 'loading' ? '번역 모델 준비 중…' : '번역 대기 — 모델 준비 후 자동 번역됩니다'),
    busy: '번역 중…',
    fail: '번역 실패 — 눌러서 다시 번역',
    none: '번역 없음 — 눌러서 번역 시도'
  }[u.trState] ?? '';
  return m ? `<div class="t wait">${m}</div>${u.trState === 'fail' && u.trErr ? `<div class="small">원인: ${esc(u.trErr)}</div>` : ''}` : '';
}
function cardHtml(u) { return `<div class="m">${metaOf(u)}</div><div class="o">${esc(u.text)}</div>${trHtml(u)}`; }
function renderItem(u) {
  $('empty')?.remove();
  let el = cards.get(u.id);
  if (!el) {
    el = document.createElement('div');
    el.className = 'u';
    el.onclick = () => itemSheet(u.id);
    cards.set(u.id, el);
    $('feed').insertBefore(el, liveCard);
  }
  el.innerHTML = cardHtml(u);
}
function renderGap(g) {
  const d = document.createElement('div');
  d.className = 'gap';
  d.textContent = `⏸ ${ts(g.start)}~${ts(g.end)} 화면 꺼짐/중단 — 인식 없음${g.recorded === false ? ', 녹음도 멈췄을 수 있음' : ''}`;
  $('feed').insertBefore(d, liveCard);
}
function renderAll() {
  $('feed').innerHTML = '';
  cards.clear();
  liveCard = null;
  if (!sess || !sess.items.length) {
    $('feed').innerHTML = '<div class="empty" id="empty">● 시작을 누르면 녹음과 인식이 함께 시작됩니다.<br>말하는 언어 버튼(한·영·中)을 눌러 바꿀 수 있어요.</div>';
  }
  const ev = [...(sess?.items || []).map(u => ['u', u.start, u]), ...(sess?.gaps || []).map(g => ['g', g.start, g])].sort((a, b) => a[1] - b[1]);
  ev.forEach(([k, , x]) => k === 'u' ? renderItem(x) : renderGap(x));
  $('sumText').textContent = (sess?.summary || []).map(x => '• ' + x).join('\n');
  scrollEnd();
}
let follow = true;
$('feed').addEventListener('scroll', () => { const f = $('feed'); follow = f.scrollHeight - f.scrollTop - f.clientHeight < 80; });
const scrollEnd = () => { if (follow) $('feed').scrollTop = $('feed').scrollHeight; };
function setLive(text) {
  if (!text) { liveCard?.remove(); liveCard = null; return; }
  if (!liveCard) {
    liveCard = document.createElement('div');
    liveCard.className = 'u live';
    $('feed').appendChild(liveCard);
    $('empty')?.remove();
  }
  liveCard.innerHTML = `<div class="m">${ts(clock())} · ${LANG_KO[curLang] || curLang} 듣는 중…</div><div class="o">${esc(text)}</div>`;
  scrollEnd();
}
function renderSpk() {
  const names = sess?.names || cfg.names;
  $('spkRow').innerHTML = `<button data-s="" aria-pressed="${!curSpk}">화자 없음</button>` +
    SPK.map(s => `<button data-s="${s}" aria-pressed="${curSpk === s}">${esc(names[s] || s)}</button>`).join('');
}
$('spkRow').onclick = e => { const b = e.target.closest('button'); if (!b) return; curSpk = b.dataset.s || null; renderSpk(); };
document.querySelector('.seg').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  curLang = b.dataset.lang;
  document.querySelectorAll('.seg button').forEach(x => x.setAttribute('aria-pressed', x === b));
  speech?.setLang(curLang);
  if (recording) checkLocal(curLang);
};
setInterval(() => {
  const t = ts(clock());
  $('clock').textContent = t;
  $('dimClock').textContent = t;
  $('clock').classList.toggle('rec', recording && !paused);
}, 500);

// ───────── 저장 ─────────
function scheduleSave(ms = 1500) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => sess && db.putSession(snapshot()).catch(e => toast('저장 실패: ' + e.message)), ms);
}
function snapshot() { sess.durationSec = clock(); sess.mstate = minutes?.state(); return sess; }

// ───────── LLM 준비 ─────────
async function prepareLlm(ask, confirmed = false) {
  if (cfg.llm === 'off') { llmState = 'off'; chips(); return; }
  if (llm.ready || llmState === 'loading') return;
  const g = await gpuInfo();
  if (!g.ok) {
    llmState = 'nogpu';
    chips();
    sess?.items.forEach(u => { if (u.trState === 'wait' && !u.tr) { u.trState = 'none'; renderItem(u); } });
    return;
  }
  const cached = await llm.cached(cfg.llm);
  if (!cached && !ask) {
    llmState = 'need';
    chips();
    sess?.items.forEach(u => { if (u.trState === 'none' && !u.tr) { u.trState = 'wait'; renderItem(u); } });
    return;
  }
  if (!cached && ask && !confirmed && !(await confirmSheet(
    '번역·회의록 모델 받기',
    `${MODEL_CHOICES[cfg.llm].label}을(를) 처음 한 번 받습니다. Wi-Fi에서 받는 것을 권장합니다. 받은 뒤에는 인터넷 없이 동작합니다.`,
    '받기',
    '나중에(번역 없이)'
  ))) {
    llmState = 'need';
    chips();
    return;
  }
  llmState = 'loading';
  llmMsg = '';
  chips();
  try {
    await llm.load(cfg.llm, (p, txt) => {
      const mb = /(\d+)\s*MB fetched/i.exec(txt || '');
      llmMsg = `${Math.round(p * 100)}%` + (mb ? ` · ${mb[1]}MB 받음` : '');
      chips();
      if (!recording) toast('모델 준비 중 ' + llmMsg + ' ' + (txt || '').slice(0, 40), 2500);
    });
    llmState = 'ready';
    chips();
    toast('번역·회의록 모델 준비 완료');
    pump();
  } catch (e) {
    llmState = 'need';
    llmMsg = '';
    chips();
    $('mcText').textContent = '모델 준비 실패: ' + e.message + ' — 다시 받기를 눌러 주세요';
    toast('모델 준비 실패: ' + e.message, 8000);
  }
}

// ───────── 번역·실시간 요약 스케줄러 (한 번에 하나, 최신 문장 우선) ─────────
function contextOf(u) {
  const i = sess.items.indexOf(u);
  return sess.items.slice(Math.max(0, i - 2), i).filter(x => x.lang === u.lang).map(x => x.text);
}

async function translateNow(u) {
  if (!u?.text?.trim()) return false;
  if (u.lang === u.target) {
    u.tr = u.text;
    u.trBy = '원문동일';
    u.trState = 'done';
    u.trErr = '';
    renderItem(u);
    scrollEnd();
    scheduleSave();
    return true;
  }
  if (!chromeTr) return false;
  try {
    const ct = await chromeTranslator(u.lang, u.target);
    if (!ct) return false;
    const res = await ct.translate(u.text);
    const cleaned = String(res || '').trim();
    if (!cleaned) return false;
    u.tr = cleaned;
    u.trBy = 'Chrome';
    u.trState = 'done';
    u.trErr = '';
    renderItem(u);
    scrollEnd();
    scheduleSave();
    return true;
  } catch {
    return false;
  }
}

function readyPrefix() {
  const out = [];
  const now = Date.now();
  for (const u of sess.items) {
    if (u.trState === 'busy' || (u.trState === 'wait' && now - u.created < 60000)) break;
    out.push(u);
  }
  return out;
}

async function pump() {
  if (llmBusy || !llm.ready || !sess || minutesRunning) return;
  if (minutes && !minutes.llm) minutes.llm = llm;
  const waiting = sess.items.filter(u => u.trState === 'wait');
  const now = Date.now();
  llmBusy = true;
  let did = false;
  try {
    const live = recording ? waiting.filter(u => now - u.created < 30000).pop() : null;
    if (live) {
      await trJob(live);
      did = true;
    } else {
      if (recording && cfg.liveSum && minutes?.llm) {
        const first = await minutes.feed(readyPrefix(), sess.names).catch(() => null);
        if (first) {
          sess.summary.push(first);
          $('sumText').textContent += (sess.summary.length > 1 ? '\n' : '') + '• ' + first;
          scheduleSave();
          did = true;
        }
      }
      if (!did && waiting.length) {
        await trJob(recording ? waiting[waiting.length - 1] : waiting[0]);
        did = true;
      }
    }
  } finally {
    llmBusy = false;
  }
  if (did) setTimeout(pump, 0);
}

async function trJob(u) {
  u.trState = 'busy';
  u.trErr = '';
  renderItem(u);
  try {
    const r = await llmTranslate(llm, u.text, u.lang, u.target, contextOf(u));
    const textOut = typeof r === 'string' ? r : r?.text;
    if (!textOut || !String(textOut).trim()) {
      throw new Error('빈 번역 결과');
    }
    u.tr = String(textOut).trim();
    u.trBy = typeof r === 'string' ? 'Qwen3' : 'Qwen3 · 확인 필요';
    u.trState = 'done';
    u.trErr = '';
  } catch (e) {
    u.trState = 'fail';
    u.trErr = String(e?.message || e).slice(0, 140);
  }
  renderItem(u);
  scrollEnd();
  scheduleSave();
}

setInterval(pump, 3000);
setInterval(async () => {
  if (!chromeTr || !sess) return;
  for (const u of sess.items.filter(x => x.trState === 'wait').slice(-5)) {
    if (!(await translateNow(u))) break;
  }
}, 4000);

// ───────── 인식 결과 ─────────
function onFinal({ text, start, end, lang }) {
  if (!sess) return;
  const cleanText = String(text || '').trim();
  if (!cleanText) return;
  const tgt = targetFor(lang);
  const u = {
    id: nextId++,
    start,
    end,
    lang,
    target: tgt,
    text: cleanText,
    tr: '',
    trBy: '',
    trState: 'wait',
    trErr: '',
    spk: curSpk,
    edited: false,
    created: Date.now()
  };
  sess.items.push(u);
  setLive('');
  renderItem(u);
  scrollEnd();
  $('dimLast').textContent = cleanText;

  translateNow(u).then(done => {
    if (done) return;
    if (llm.ready) {
      pump();
    } else if (llmState === 'off' || llmState === 'nogpu') {
      u.trState = 'none';
      renderItem(u);
    } else {
      u.trState = 'wait';
      renderItem(u);
      prepareLlm(false);
    }
  });
  scheduleSave();
}

function onSpeechState(st, d) {
  if (st === 'listening') { recogMode = d; chips(); }
  else if (st === 'denied') toast('마이크/음성 인식 권한이 거부되었습니다', 6000);
  else if (st === 'network') toast('음성 인식 서버에 연결할 수 없습니다 — 인터넷 확인 또는 설정에서 기기 안 인식 언어팩 받기', 6000);
  else if (st === 'local-missing') {
    if (cfg.recog === 'local') {
      speech?.stop();
      toast(`기기 안 인식 언어팩(${LANG_KO[d] || d})이 없어 인식을 멈춥니다(녹음은 계속) — 설정에서 언어팩 받기`, 7000);
    } else {
      toast(`기기 안 인식 언어팩(${LANG_KO[d] || d})이 없어 서버 인식으로 전환합니다`);
      if (speech) speech.local = false;
      recogMode = 'server';
      chips();
    }
  } else if (st === 'mic-busy') {
    const now = Date.now();
    capErrs = capErrs.filter(t => now - t < 30000);
    capErrs.push(now);
    if (capErrs.length >= 3) micConflict('recog');
  }
}

async function checkLocal(lang) {
  if (cfg.recog === 'server') return false;
  const s = await localStatus(lang);
  if (s === 'available') return true;
  if (cfg.recog === 'local') toast(`기기 안 인식(${LANG_KO[lang] || lang}) 언어팩이 필요합니다 — 설정에서 받기`, 5000);
  return false;
}

// ───────── 마이크 동시 사용 점검 ─────────
let conflictShown = false, capErrs = [];
function micConflict(kind) {
  if (conflictShown) return;
  conflictShown = true;
  const msg = kind === 'recog'
    ? '음성 인식이 마이크 소리를 받지 못하고 있습니다. 녹음이 마이크를 차지했기 때문일 수 있습니다(일부 휴대폰은 둘을 동시에 못 함).'
    : '녹음 파일에 소리가 들어오지 않습니다(음성 인식이 마이크를 차지). 이 휴대폰에서는 녹음과 인식을 동시에 못 할 수 있습니다.';
  sheet(`<h2>마이크 동시 사용 문제</h2><p>${msg}</p><p class="small">어느 쪽을 우선할까요? (인식 우선이면 녹음 파일·구간 재생이 없고, 녹음 우선이면 정지 후에도 실시간 자막이 없습니다.)</p>
    <div class="foot"><button data-a="rec">녹음 우선(인식 끄기)</button><button data-a="sr">인식 우선(녹음 끄기)</button><button data-a="keep">그대로</button></div>`, async a => {
    if (a === 'rec') { speech?.stop(); toast('녹음만 계속합니다'); }
    if (a === 'sr') { await rec?.stop(); rec = null; toast('인식만 계속합니다(녹음 파일 없음)'); }
  });
}

// ───────── 마이크를 못 열 때: 원인별 안내 ─────────
function micHelp(e) {
  const n = e?.name || '';
  const win = /Windows/i.test(navigator.userAgent), mobile = /Android|iPhone/i.test(navigator.userAgent);
  let why, fix;
  if (n === 'NotAllowedError' || n === 'SecurityError') {
    why = '브라우저나 운영체제가 마이크 사용을 막았습니다.';
    fix = [
      '주소창 왼쪽 아이콘(ⓘ 또는 자물쇠)을 눌러 <b>마이크 → 허용</b>으로 바꾸고 새로고침하세요.',
      win ? 'Windows <b>설정 → 개인 정보 및 보안 → 마이크</b>에서 "마이크 액세스"와 "데스크톱 앱이 마이크에 액세스하도록 허용"을 켜세요.' : '',
      mobile ? '휴대폰 <b>설정 → 애플리케이션 → Chrome → 권한 → 마이크</b>를 허용하세요.' : ''
    ];
  } else if (n === 'NotFoundError' || n === 'OverconstrainedError') {
    why = '연결된 마이크를 찾지 못했습니다.';
    fix = [
      '데스크톱 PC는 마이크가 없는 경우가 많습니다. 헤드셋·USB 마이크를 연결하세요.',
      win ? 'Windows <b>설정 → 시스템 → 소리 → 입력</b>에 마이크가 보이는지 확인하세요.' : ''
    ];
  } else if (n === 'NotReadableError' || n === 'AbortError') {
    why = '마이크가 있지만 열 수 없습니다(다른 프로그램이 쓰는 중이거나 드라이버 문제).';
    fix = [
      '카카오톡·Zoom·Teams 등 마이크를 쓰는 프로그램의 통화/녹음을 끄고 다시 시도하세요.',
      win ? 'Windows <b>설정 → 개인 정보 및 보안 → 마이크</b>에서 데스크톱 앱 접근이 켜져 있는지 확인하세요.' : ''
    ];
  } else {
    why = '이 방식으로 연 페이지에서는 마이크를 쓸 수 없습니다.';
    fix = ['파일을 <b>Chrome</b>(또는 Edge)으로 직접 여세요. Google Drive·카카오톡 미리보기 안에서 열면 마이크가 막힙니다.'];
  }
  sheet(`<h2>마이크를 켤 수 없습니다</h2><p>${why}</p><ul>${fix.filter(Boolean).map(x => `<li style="margin:6px 0">${x}</li>`).join('')}</ul>
    <p class="small">오류: ${esc(n || '알 수 없음')} ${esc(e?.message || '')}</p><div class="foot"><button data-a="close">확인</button></div>`);
}

// ───────── 녹음 시작/정지 ─────────
async function reopenMic(why) {
  if (!recording || paused) return;
  try {
    if (!rec) return;
    await rec.closePart(); rec.stream?.getTracks().forEach(t => t.stop());
    await rec.openMic(); rec.startPart(clock());
    toast(why + ' — 다시 연결해 이어서 녹음합니다');
  } catch (e) { toast('마이크를 다시 열 수 없습니다: ' + e.message, 6000); }
}

async function start() {
  if (!window.MediaRecorder || !navigator.mediaDevices?.getUserMedia) { toast('이 브라우저는 녹음을 지원하지 않습니다', 6000); return; }
  $('notice').hidden = false; $('notice').classList.add('slim');
  askPersist();
  const id = 's' + Date.now();
  sess = { id, startMs: Date.now(), endMs: 0, status: 'recording', items: [], gaps: [], parts: [], summary: [], minutes: null, names: { ...cfg.names }, durationSec: 0 };
  nextId = 1; minutes = null; conflictShown = false; capErrs = []; $('after').hidden = true;
  renderAll(); renderSpk();
  acc = 0; runStart = Date.now(); recording = true; paused = false;
  rec = new Recorder({
    sid: id, bitrate: cfg.bitrate, format: cfg.format,
    onLevel: (dbv, silentMs) => {
      $('lvl').style.width = Math.max(0, Math.min(100, (dbv + 70) / 60 * 100)) + '%';
      if (silentMs > 6000 && speech?.running && !conflictShown && recording && !paused) micConflict('rec');
    },
    onIssue: (k) => { if (k === 'ended' && !document.hidden) reopenMic('마이크 연결이 끊겼습니다'); if (k === 'save') toast('녹음 조각 저장 실패 — 저장공간 확인', 6000); },
    onPartStart: p => { sess.parts.push({ part: p.part, startSec: p.startSec, mime: p.mime }); scheduleSave(); }
  });
  try { await rec.openMic(); rec.startPart(0); }
  catch (e) { recording = false; rec = null; micHelp(e); return; }
  await acquireWake();
  if (cfg.screen === 'awake' && !wake) toast('이 브라우저에서 화면 켜짐 유지를 못 했습니다 — 휴대폰 화면 자동 꺼짐 시간을 늘려 주세요', 7000);
  if (speechSupported) {
    speech = new Speech({ clock, onInterim: setLive, onFinal, onState: onSpeechState });
    const local = await checkLocal(curLang);
    recogMode = local ? 'local' : 'server';
    if (!local && cfg.recog === 'local') toast('기기 안 인식을 쓸 수 없어 녹음만 합니다', 6000);
    else speech.start(curLang, local);
  }
  minutes = new Minutes(llm.ready ? llm : null);
  $('btnRec').textContent = '■ 정지'; $('btnRec').classList.add('stop'); $('btnPause').disabled = false;
  clearInterval(autosaveTimer); autosaveTimer = setInterval(() => scheduleSave(0), 15000);
  chips(); scheduleSave(0);
  toast(cfg.screen === 'awake' ? '녹음 중에는 화면이 켜진 채로 유지됩니다 · 긴 회의는 [절전 화면]으로 배터리를 아끼세요' : '화면 꺼짐 허용: 화면이 꺼진 동안은 인식이 멈춥니다', 6000);
  prepareLlm(false).then(() => { if (llm.ready && minutes && !minutes.llm) minutes.llm = llm; });
}

async function stop() {
  acc = clock(); recording = false; clearInterval(autosaveTimer);
  speech?.stop(); speech = null; setLive('');
  $('btnRec').disabled = true; toast('정지 중… 녹음 마무리');
  await rec?.stop(); rec = null;
  await releaseWake(); $('dim').classList.remove('on');
  sess.endMs = Date.now(); sess.status = 'done'; sess.durationSec = acc;
  await db.putSession(snapshot());
  $('btnRec').disabled = false; $('btnRec').textContent = '● 시작'; $('btnRec').classList.remove('stop');
  $('btnPause').disabled = true; $('btnPause').textContent = 'Ⅱ 일시정지';
  $('notice').classList.remove('slim'); $('notice').hidden = !!cfg.noticeSeen;
  chips(); afterPanel();
  if (cfg.autoMinutes) runMinutes(false);
}

$('btnRec').onclick = () => { if (!recording && chromeTr) primeChromeTr(); return recording ? stop() : start(); };
function primeChromeTr() {
  [['ko', cfg.koTarget], ['en', 'ko'], ['zh', 'ko']].forEach(([a, b]) => chromeTranslator(a, b));
}
$('btnPause').onclick = () => {
  if (!recording) return;
  if (!paused) acc = clock();
  paused = !paused;
  if (paused) { rec?.pause(); speech?.stop(); $('btnPause').textContent = '▶ 재개'; toast('일시정지 — 녹음·인식 멈춤'); }
  else {
    runStart = Date.now(); rec?.resume();
    speech = new Speech({ clock, onInterim: setLive, onFinal, onState: onSpeechState });
    speech.start(curLang, recogMode === 'local'); $('btnPause').textContent = 'Ⅱ 일시정지';
  }
};

// ───────── 회의록 ─────────
function afterPanel() { $('after').hidden = false; $('aMinutes').disabled = !sess?.minutes; $('afterStage').textContent = sess?.minutes ? '회의록 있음' : '회의록을 만들 수 있습니다'; }
async function runMinutes(full) {
  if (!sess || minutesRunning) return;
  minutesRunning = true; afterPanel(); $('aRegen').disabled = true;
  const prog = (s, t, l) => { $('afterBar').style.width = (t ? s / t * 100 : 100) + '%'; $('afterStage').textContent = l; };
  try {
    while (llmBusy) await new Promise(r => setTimeout(r, 200));
    if (!llm.ready && cfg.llm !== 'off') await prepareLlm(true);
    const m = minutes && !full ? minutes : new Minutes(null);
    m.llm = llm.ready ? llm : null; if (!minutes) m.restore(sess.mstate);
    minutes = m;
    const t0 = Date.now();
    const { body, how } = await m.generate(sess.items, sess.names, full, prog);
    sess.minutes = wrapMinutes(sess, body, how === 'LLM' ? llm.id.replace(/-MLC$/, '') : how, sess.names);
    await db.putSession(snapshot());
    prog(1, 1, `회의록 완료 (${Math.round((Date.now() - t0) / 1000)}초)`);
    $('aMinutes').disabled = false; showMinutes();
  } catch (e) { $('afterStage').textContent = '회의록 실패: ' + e.message; }
  minutesRunning = false; $('aRegen').disabled = false; pump();
}
$('aRegen').onclick = () => runMinutes(true);
$('aMinutes').onclick = () => showMinutes();
$('aExport').onclick = () => exportSheet();
function showMinutes() {
  sheet(`<h2>회의록</h2><div class="md">${mdHtml(sess.minutes)}</div><div class="foot"><button data-a="copy">복사</button><button data-a="save">저장·공유</button><button data-a="close">닫기</button></div>`, a => {
    if (a === 'copy') navigator.clipboard?.writeText(sess.minutes).then(() => toast('복사했습니다'), () => toast('복사 실패'));
    if (a === 'save') exportSheet();
  });
}

function mdHtml(md) {
  return esc(md).split('\n').map(l => {
    const b = x => x.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
    if (/^# /.test(l)) return `<h3 style="margin:4px 0;color:inherit;font-size:18px">${b(l.slice(2))}</h3>`;
    if (/^## /.test(l)) return `<h4 style="margin:12px 0 4px">${b(l.slice(3))}</h4>`;
    if (/^---/.test(l)) return '<hr>';
    if (/^\s*[-•] /.test(l)) return `<div style="padding-left:1em;text-indent:-.8em">• ${b(l.replace(/^\s*[-•] /, ''))}</div>`;
    return l ? `<div>${b(l)}</div>` : '<div style="height:6px"></div>';
  }).join('');
}

// ───────── 내보내기 ─────────
const stampOf = s => { const d = new Date(s.startMs), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`; };
function transcriptMd(s) {
  const names = s.names || {};
  return `# 통역 기록 ${stampOf(s)}\n\n` + s.items.map(u => `- [${ts(u.start)}]${u.spk ? `[${names[u.spk] || '화자 ' + u.spk}]` : ''}[${LANG_KO[u.lang] || u.lang}]${u.edited ? '[수정됨]' : ''} ${u.text}\n  - → ${u.tr || ''}`).join('\n') +
    `\n\n## 실시간 요약\n${(s.summary || []).map(x => '- ' + x).join('\n')}\n`;
}
async function audioFiles(s) {
  const parts = await db.getParts(s.id); const out = [];
  for (const [p, blobs] of parts) {
    const meta = s.parts.find(x => x.part === p) || {}; const mime = meta.mime || blobs[0]?.type || 'audio/webm';
    out.push(new File(blobs, `녹음_${stampOf(s)}${parts.size > 1 ? '_' + (p + 1) : ''}.${extOf(mime)}`, { type: mime.split(';')[0] }));
  }
  return out;
}
async function exportSheet() {
  const s = sess; if (!s) return;
  const st = stampOf(s);
  const files = {
    min: () => s.minutes && [new File([s.minutes], `회의록_${st}.md`, { type: 'text/markdown' }), new File([s.minutes.replace(/[#*]+ ?/g, '')], `회의록_${st}.txt`, { type: 'text/plain' })],
    tr: () => [new File([transcriptMd(s)], `대본_${st}.md`, { type: 'text/markdown' })],
    json: () => [new File([JSON.stringify({ app: 'CorbanInterpWeb', version: 1, ...s, mstate: undefined }, null, 1)], `세션_${st}.json`, { type: 'application/json' })],
  };
  sheet(`<h2>저장·공유</h2><p class="small">'저장'은 휴대폰 다운로드 폴더에, '공유'는 카카오톡·메일 등으로 보냅니다.</p>
    <div class="list">
      <button data-a="min">회의록 (md + txt)</button><button data-a="tr">대본 + 번역 (md)</button>
      <button data-a="audio">녹음 파일</button><button data-a="json">세션 파일 (json, 다시 열기용)</button><button data-a="all">전부 공유</button>
    </div><div class="foot"><button data-a="close">닫기</button></div>`, async a => {
    if (a === 'close') return;
    let list = a === 'audio' ? await audioFiles(s) : a === 'all' ? [...(files.min() || []), ...files.tr(), ...files.json(), ...await audioFiles(s)] : files[a]?.();
    if (!list || !list.length) { toast('저장할 내용이 없습니다'); return; }
    if (navigator.canShare?.({ files: list })) { try { await navigator.share({ files: list, title: `회의 ${st}` }); return; } catch (e) { if (e.name === 'AbortError') return; } }
    list.forEach((f, i) => setTimeout(() => { const url = URL.createObjectURL(f); const el = document.createElement('a'); el.href = url; el.download = f.name; document.body.appendChild(el); el.click(); el.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000); }, i * 400));
    toast(`${list.length}개 파일 저장 — 다운로드 폴더`);
  }, true);
}

// ───────── 구간 재생 ─────────
const audioUrls = new Map(); const player = new Audio(); let stopAt = 0;
player.addEventListener('timeupdate', () => { if (stopAt && player.currentTime >= stopAt) { player.pause(); stopAt = 0; } });
async function partUrl(s, p) {
  const k = s.id + ':' + p; if (audioUrls.has(k)) return audioUrls.get(k);
  const parts = await db.getParts(s.id); const blobs = parts.get(p); if (!blobs) return null;
  const url = URL.createObjectURL(new Blob(blobs, { type: blobs[0].type })); audioUrls.set(k, url); return url;
}
function ensureDuration() {
  return new Promise(res => {
    if (isFinite(player.duration) && player.duration > 0) return res();
    const done = () => { player.removeEventListener('durationchange', on); res(); };
    const on = () => { if (isFinite(player.duration)) { player.currentTime = 0; done(); } };
    player.addEventListener('durationchange', on); player.currentTime = 1e101; setTimeout(done, 4000);
  });
}
async function playSeg(u) {
  if (recording) { toast('녹음 중에는 재생할 수 없습니다'); return; }
  const part = [...sess.parts].reverse().find(p => p.startSec <= u.start + 0.01) || sess.parts[0];
  if (!part) { toast('녹음 파일이 없습니다'); return; }
  const url = await partUrl(sess, part.part); if (!url) { toast('녹음 파일이 없습니다'); return; }
  if (player.src !== url) { player.src = url; await new Promise(r => { player.onloadedmetadata = r; setTimeout(r, 3000); }); await ensureDuration(); }
  player.currentTime = Math.max(0, u.start - part.startSec - 0.4); stopAt = u.end - part.startSec + 0.6;
  try { await player.play(); } catch (e) { toast('재생 실패: ' + e.message); }
}

// ───────── 문장 메뉴 ─────────
function itemSheet(id) {
  const u = sess.items.find(x => x.id === id); if (!u) return;
  sheet(`<h2>${esc(u.text.slice(0, 40))}</h2><p class="small">${metaOf(u)}</p><div class="list">
    ${sess.parts.length ? '<button data-a="play">▶ 이 구간 재생</button>' : ''}
    <button data-a="eo">원문 고치기</button><button data-a="et">번역 고치기</button><button data-a="rt">다시 번역</button>
    <button data-a="spk">화자 지정</button><button data-a="lang">언어 바꾸기</button><button data-a="del">이 문장 삭제</button>
  </div><div class="foot"><button data-a="close">닫기</button></div>`, a => {
    if (a === 'play') playSeg(u);
    if (a === 'eo' || a === 'et') editSheet(u, a === 'et');
    if (a === 'rt') retranslate(u);
    if (a === 'spk') sheet(`<h2>화자 지정</h2><div class="list"><button data-a="">(없음)</button>${SPK.map(s => `<button data-a="${s}">${esc(sess.names[s] || '화자 ' + s)}</button>`).join('')}</div>`,
      s => { if (s === 'close') return; u.spk = s || null; u.edited = true; renderItem(u); scheduleSave(0); });
    if (a === 'lang') sheet(`<h2>원문 언어</h2><div class="list">${['ko', 'en', 'zh'].map(l => `<button data-a="${l}">${LANG_KO[l]}</button>`).join('')}</div>`,
      l => { if (l === 'close') return; u.lang = l; u.target = targetFor(l); u.edited = true; retranslate(u); });
    if (a === 'del') confirmSheet('문장 삭제', '이 문장을 삭제할까요? 되돌릴 수 없습니다.', '삭제', '취소').then(ok => {
      if (!ok) return; sess.items = sess.items.filter(x => x !== u); cards.get(u.id)?.remove(); cards.delete(u.id); scheduleSave(0); });
  });
}
function editSheet(u, isTr) {
  sheet(`<h2>${isTr ? '번역' : '원문'} 고치기</h2><textarea id="edT">${esc(isTr ? u.tr : u.text)}</textarea>
    <div class="foot"><button data-a="close">취소</button><button data-a="ok">저장</button></div>`, a => {
    if (a !== 'ok') return; const v = $('edT').value.trim();
    if (isTr) { u.tr = v; u.trState = 'done'; u.trBy = '수정'; } else { u.text = v; }
    u.edited = true; renderItem(u); scheduleSave(0);
    if (!isTr) confirmSheet('다시 번역', '고친 원문으로 다시 번역할까요?', '예', '아니오').then(ok => ok && retranslate(u));
  });
}
async function retranslate(u) {
  u.tr = ''; u.trState = 'wait'; u.trErr = ''; u.created = Date.now(); renderItem(u);
  if (await translateNow(u)) return;
  if (!llm.ready) await prepareLlm(true);
  if (!llm.ready) { u.trState = (llmState === 'off' || llmState === 'nogpu') ? 'none' : 'wait'; renderItem(u); return; }
  pump();
}

// ───────── 시트(대화상자) ─────────
function sheet(html, onAct, keepOpen = false) {
  const d = $('dlg'); $('sheet').innerHTML = html;
  $('sheet').onclick = async e => {
    const b = e.target.closest('button[data-a]'); if (!b) return;
    if (!keepOpen || b.dataset.a === 'close') d.close();
    await onAct?.(b.dataset.a);
  };
  if (!d.open) d.showModal();
}
function confirmSheet(title, msg, yes, no) {
  return new Promise(res => sheet(`<h2>${esc(title)}</h2><p>${esc(msg)}</p><div class="foot"><button data-a="no">${esc(no)}</button><button data-a="yes">${esc(yes)}</button></div>`, a => res(a === 'yes')));
}
$('dlg').addEventListener('click', e => { if (e.target === $('dlg')) $('dlg').close(); });

// ───────── 지난 세션 ─────────
$('btnSessions').onclick = async () => {
  if (recording) { toast('녹음 중에는 열 수 없습니다'); return; }
  const list = await db.listSessions();
  const rows = await Promise.all(list.map(async s => {
    const mb = (await db.chunkBytes(s.id)) / 1e6;
    return `<button data-a="o:${esc(s.id)}"><b>${esc(new Date(s.startMs).toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' }))}</b><br><span class="small">${ts(s.durationSec || 0)} · ${s.items.length}문장 · ${mb ? mb.toFixed(1) + 'MB 녹음' : '녹음 없음'}${s.minutes ? ' · 회의록' : ''}${s.status === 'interrupted' ? ' · 복구됨' : ''}</span></button>`;
  }));
  const info = await storageInfo();
  sheet(`<h2>지난 세션</h2><p class="small">이 브라우저에 저장됨 · 사용 ${(info.usage / 1e6).toFixed(0)}MB${info.quota ? ' / 가능 ' + (info.quota / 1e9).toFixed(1) + 'GB' : ''}${info.persisted ? ' · 자동 삭제 보호됨' : ''}</p>
    <div class="list">${rows.join('') || '<p class="small">아직 없습니다.</p>'}</div>
    <div class="foot"><button data-a="imp">세션 파일 가져오기</button><button data-a="close">닫기</button></div>`, async a => {
    if (a === 'imp') { $('dlg').close(); importJson(); return; }
    if (!a.startsWith('o:')) return;
    const s = await db.getSession(a.slice(2)); if (!s) return;
    sheet(`<h2>${esc(new Date(s.startMs).toLocaleString('ko-KR'))}</h2><div class="list"><button data-a="open">열기</button><button data-a="delA">녹음만 삭제(공간 확보)</button><button data-a="del">세션 전체 삭제</button></div><div class="foot"><button data-a="close">닫기</button></div>`, async b => {
      if (b === 'open') openSession(s);
      if (b === 'delA' && await confirmSheet('녹음 삭제', '녹음 파일만 삭제합니다. 대본·회의록은 남습니다. 되돌릴 수 없습니다.', '삭제', '취소')) { await db.deleteAudio(s.id); s.parts = []; await db.putSession(s); toast('녹음을 삭제했습니다'); }
      if (b === 'del' && await confirmSheet('세션 삭제', '대본·회의록·녹음을 모두 삭제합니다. 되돌릴 수 없습니다.', '삭제', '취소')) { await db.deleteSession(s.id); if (sess?.id === s.id) { sess = null; renderAll(); } toast('삭제했습니다'); }
    });
  });
};
function openSession(s) {
  s.gaps = s.gaps || []; s.summary = s.summary || []; s.names = s.names || {}; s.parts = s.parts || [];
  sess = s; acc = s.durationSec || 0; nextId = Math.max(0, ...s.items.map(u => u.id)) + 1;
  minutes = new Minutes(llm.ready ? llm : null); minutes.restore(s.mstate);
  renderAll(); renderSpk(); afterPanel(); pump();
}
function importJson() {
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.json,application/json';
  inp.onchange = async () => {
    try {
      const s = JSON.parse(await inp.files[0].text());
      if (s.app !== 'CorbanInterpWeb') throw new Error('Corban 웹 세션 파일이 아닙니다');
      s.id = 's' + Date.now(); s.parts = []; s.status = 'done'; await db.putSession(s); openSession(s); toast('가져왔습니다(녹음 없음)');
    } catch (e) { toast('가져오기 실패: ' + e.message, 5000); }
  };
  inp.click();
}

// ───────── 설정 ─────────
async function settingsSheet() {
  const g = await gpuInfo(); const info = await storageInfo();
  const loc = {}; for (const l of ['ko', 'en', 'zh']) loc[l] = await localStatus(l);
  const locTxt = Object.entries(loc).map(([l, s]) => `${LANG_KO[l] || l} ${({ available: '✅', downloadable: '받기 가능', downloading: '받는 중', unavailable: '불가', unsupported: '미지원' })[s] || s}`).join(' · ');
  const sel = (k, opts) => `<select id="c_${k}">${opts.map(([v, t]) => `<option value="${v}" ${String(cfg[k]) === String(v) ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
  const cached = g.ok ? await llm.cached(cfg.llm) : false;
  sheet(`<h2>설정</h2>
    <h3>화면 켜짐 (녹음 중)</h3>
    <label><span>화면 동작</span>${sel('screen', [['awake', '화면 켜짐 유지 (권장)'], ['off', '화면 꺼짐 허용']])}</label>
    <p class="small">웹앱은 화면이 꺼지면 음성 인식이 멈추고 녹음도 끊길 수 있습니다. '화면 켜짐 유지'는 녹음하는 동안 화면이 자동으로 꺼지지 않게 하고, 긴 회의에는 아래 '절전 화면'(검은 화면, 두 번 눌러 해제)을 쓰면 배터리를 아낄 수 있습니다. '화면 꺼짐 허용'을 고르면 꺼져 있던 구간은 자막에 '화면 꺼짐'으로 표시되고, 다시 켜면 자동으로 이어서 인식합니다. 화면을 끈 채 1시간 이상 녹음해야 한다면 안드로이드 앱(v8)을 쓰세요.</p>
    <h3>언어</h3>
    <label><span>영어·중국어 발화 → 번역</span>${sel('xxTarget', [['ko', '한국어']])}</label>
    <label><span>한국어 발화 → 번역</span>${sel('koTarget', [['en', '영어'], ['zh', '중국어']])}</label>
    <h3>음성 인식</h3>
    <label><span>인식 방식</span>${sel('recog', [['auto', '기기 안 우선, 없으면 서버'], ['local', '기기 안만 (인터넷 불필요)'], ['server', 'Google 서버']])}</label>
    <p class="small">기기 안 언어팩: ${locTxt}</p>
    <div class="foot" style="justify-content:flex-start"><button data-a="instLoc">기기 안 인식 언어팩 받기 (한·영·中)</button></div>
    <h3>번역·회의록 모델 (브라우저 안)</h3>
    <label><span>모델</span>${sel('llm', [['large', MODEL_CHOICES.large.label], ['small', MODEL_CHOICES.small.label], ['off', '사용 안 함 (번역 없음, 추출식 회의록)']])}</label>
    <p class="small">${hasChromeTranslator() ? '이 브라우저는 Chrome 내장 번역을 씁니다. ' : ''}${g.ok ? `WebGPU 사용 가능${g.f16 ? '(f16)' : ''} · ${cached ? '모델 받음 ✅' : '모델 아직 안 받음'} · 상태: ${llmState}` : 'WebGPU 없음: ' + esc(g.why)}</p>
    <div class="foot" style="justify-content:flex-start"><button data-a="getM">모델 받기/불러오기</button><button data-a="delM">모델 삭제</button></div>
    <label><span>회의 중 실시간 요약</span><input type="checkbox" id="c_liveSum" ${cfg.liveSum ? 'checked' : ''}></label>
    <label><span>정지하면 회의록 자동 작성</span><input type="checkbox" id="c_autoMinutes" ${cfg.autoMinutes ? 'checked' : ''}></label>
    <h3>녹음</h3>
    <label><span>음질</span>${sel('bitrate', [[64000, '보통 64kbps (1시간 약 29MB)'], [128000, '높음 128kbps (1시간 약 58MB)']])}</label>
    <label><span>형식</span>${sel('format', [['webm', 'webm/Opus (권장)'], ['m4a', 'm4a (지원 시)']])}</label>
    <h3>화자 이름</h3>
    ${SPK.map(s => `<label><span>${s}</span><input type="text" id="n_${s}" value="${esc(cfg.names[s] || '')}" placeholder="화자 ${s}" style="max-width:55%"></label>`).join('')}
    <p class="small">저장 공간: 사용 ${(info.usage / 1e6).toFixed(0)}MB${info.quota ? ' / ' + (info.quota / 1e9).toFixed(1) + 'GB' : ''} · ${info.persisted ? '자동 삭제 보호됨' : '브라우저가 공간 부족 시 지울 수 있음(앱 설치 시 보호)'}</p>
    <div class="foot"><button data-a="close">취소</button><button data-a="save">저장</button></div>`, async a => {
    if (a === 'instLoc') { toast('언어팩 받는 중…'); const ok = await installLocal(['ko', 'en', 'zh']); toast(ok ? '기기 안 인식 언어팩 준비됨' : '언어팩을 받을 수 없습니다(이 브라우저 미지원)', 5000); return; }
    if (a === 'getM') { readCfg(); $('dlg').close(); prepareLlm(true); return; }
    if (a === 'delM') { if (await confirmSheet('모델 삭제', '받은 번역·회의록 모델을 삭제합니다. 다시 쓰려면 다시 받아야 합니다.', '삭제', '취소')) { await llm.unload(); await llm.remove(cfg.llm); llmState = 'need'; chips(); toast('삭제했습니다'); } return; }
    if (a === 'save') { const before = cfg.llm; readCfg(); if (before !== cfg.llm) { await llm.unload(); llmState = 'off'; prepareLlm(false); } chips(); renderSpk(); toast('저장했습니다'); $('dlg').close(); }
  }, true);
}
function readCfg() {
  for (const k of ['screen', 'xxTarget', 'koTarget', 'recog', 'llm', 'format']) { const e = $('c_' + k); if (e) cfg[k] = e.value; }
  cfg.bitrate = +($('c_bitrate')?.value || cfg.bitrate);
  for (const k of ['liveSum', 'autoMinutes']) { const e = $('c_' + k); if (e) cfg[k] = e.checked; }
  SPK.forEach(s => { const v = $('n_' + s)?.value.trim(); if (v) cfg.names[s] = v; else delete cfg.names[s]; });
  if (sess && !recording) sess.names = { ...sess.names, ...cfg.names };
  if (sess && recording) sess.names = { ...cfg.names };
  saveCfg();
  if (recording) { if (cfg.screen === 'awake') acquireWake(); else releaseWake(); }
}
$('btnSettings').onclick = settingsSheet;
$('nSetAwake').onclick = settingsSheet;
$('nHide').onclick = () => { cfg.noticeSeen = true; saveCfg(); $('notice').hidden = true; };
$('nDim').onclick = () => $('btnDim').click();

// ───────── 실행 환경 점검(파일로 열었을 때 등) ─────────
function envCheck() {
  const mic = !!(window.isSecureContext && navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  const mobile = /Android|iPhone|iPad/i.test(navigator.userAgent);
  const msgs = [];
  if (!mic) msgs.push(mobile
    ? '휴대폰에서 파일로 열면 Chrome이 마이크 사용을 막습니다. 휴대폰에서는 인터넷 주소(https://…)로 열어야 녹음·인식이 됩니다.'
    : '이 주소는 보안 연결이 아니어서 마이크를 쓸 수 없습니다. PC에서는 이 파일을 Chrome으로 직접 열거나(더블클릭), https:// 주소로 여세요.');
  if (!speechSupported) msgs.push('이 브라우저는 음성 인식을 지원하지 않습니다(Chrome 권장). 녹음만 됩니다.');
  if (memoryOnly) msgs.push('이 방식으로 열면 브라우저 저장소를 쓸 수 없어, 창을 닫으면 기록이 사라집니다. 정지 후 바로 [저장·공유]로 파일을 저장하세요.');
  if (!msgs.length) return;
  const n = document.createElement('section'); n.className = 'notice'; n.style.background = 'light-dark(#ffecec,#2a1414)'; n.style.borderColor = 'light-dark(#ffb3b3,#6a2a2a)';
  n.innerHTML = '<b>이 환경에서 안 되는 기능이 있습니다</b>' + msgs.map(m => `<div style="margin-top:4px">• ${esc(m)}</div>`).join('');
  $('notice').before(n);
  if (!mic) { $('btnRec').disabled = true; $('btnRec').textContent = '녹음 불가'; }
}

// ───────── 시작 시: 비정상 종료 복구 + 서비스 워커 ─────────
(async () => {
  $('notice').hidden = !!cfg.noticeSeen;
  renderSpk(); chips();
  try {
    const list = await db.listSessions();
    for (const s of list.filter(x => x.status === 'recording')) {
      s.status = 'interrupted'; s.endMs = s.endMs || (s.startMs + (s.durationSec || 0) * 1000); await db.putSession(s);
      toast('이전 녹음이 비정상 종료되어 복구했습니다 — 🗂 지난 세션에서 열 수 있어요', 7000);
    }
  } catch {}
  chromeTr = await chromeTranslatorUsable(); chips();
  prepareLlm(false);
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
  envCheck();
})();
if (new URLSearchParams(location.search).has('selftest')) window.__t = {
  onFinal, get llmState() { return llmState; }, get llmId() { return llm.id; },
  testSession() {
    sess = { id: 't' + Date.now(), startMs: Date.now(), endMs: 0, status: 'test', items: [], gaps: [], parts: [], summary: [], minutes: null, names: {}, durationSec: 0 };
    nextId = 1; renderAll(); return true;
  },
  get sess() { return sess; }, get minutes() { return minutes; },
  fakeLlm(reply) {
    llm.engine = { chat: { completions: { create: async b => { await new Promise(r => setTimeout(r, 300)); return { choices: [{ message: { content: reply(b.messages[1].content) } }] }; } } } };
    llm.id = 'FAKE-MLC'; llmState = 'ready'; chips(); pump();
  }
};
window.addEventListener('beforeunload', e => { if (recording) { scheduleSave(0); e.preventDefault(); e.returnValue = ''; } });
