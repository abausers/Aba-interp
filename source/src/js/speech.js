// 음성 인식: 브라우저 Web Speech API. 기기 내 인식(processLocally, Chrome 139+, 언어팩 필요)을 우선 사용하고
// 없으면(설정에서 허용 시) Google 서버 인식. 끊기면 자동으로 다시 시작한다.
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
export const speechSupported = !!SR;
export const LOCALES = { ko: 'ko-KR', en: 'en-US', zh: 'zh-CN' };

/** 기기 내 인식 상태: available | downloadable | downloading | unavailable | unsupported */
export async function localStatus(lang) {
  if (!SR?.available) return 'unsupported';
  try { return await SR.available({ langs: [LOCALES[lang]], processLocally: true }); } catch { return 'unsupported'; }
}
export async function installLocal(langs) {
  if (!SR?.install) return false;
  try { return await SR.install({ langs: langs.map(l => LOCALES[l]), processLocally: true }); } catch { return false; }
}

export class Speech {
  /** clock(): 세션 타임라인 초. onFinal({text,start,end}) onInterim(text) onState(state, detail) */
  constructor({ clock, onInterim, onFinal, onState }) {
    Object.assign(this, { clock, onInterim, onFinal, onState });
    this.want = false; this.rec = null; this.lang = 'ko'; this.local = false;
    this.phraseStart = null; this.lastFinal = ''; this.fastEnds = 0; this.startedAt = 0; this.timer = null;
  }

  start(lang, local) { this.want = true; this.lang = lang; this.local = local; this._start(); }

  _start() {
    if (!SR || !this.want || this.rec) return;
    const r = new SR(); const lang = this.lang;   // 이 인식기가 듣는 언어(언어 전환 중 끝난 문장도 올바르게 표시)
    r.lang = LOCALES[lang]; r.continuous = true; r.interimResults = true; r.maxAlternatives = 1;
    if (this.local) { try { r.processLocally = true; } catch {} }
    this.lastFinal = '';
    r.onresult = e => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i]; let t = (res[0]?.transcript || '').trim();
        if (!res.isFinal) { interim += (interim ? ' ' : '') + t; continue; }
        // 안드로이드 Chrome 연속 모드: 이전 확정 문장이 앞에 반복돼 오는 경우 제거
        if (this.lastFinal && t.startsWith(this.lastFinal)) t = t.slice(this.lastFinal.length).trim();
        if (!t) continue;
        this.lastFinal = (res[0].transcript || '').trim();
        const end = this.clock();
        const start = this.phraseStart ?? Math.max(0, end - Math.min(12, 0.5 + t.length * 0.12));
        this.phraseStart = null;
        this.onFinal?.({ text: t, start, end, lang });
      }
      if (interim) {
        if (this.lastFinal && interim.startsWith(this.lastFinal)) interim = interim.slice(this.lastFinal.length).trim();
        if (interim && this.phraseStart == null) this.phraseStart = Math.max(0, this.clock() - 0.6);
      }
      this.onInterim?.(interim);
    };
    r.onerror = e => {
      const c = e.error;
      if (c === 'no-speech' || c === 'aborted') return;
      if (c === 'not-allowed') { this.want = false; this.onState?.('denied'); return; }
      if (c === 'audio-capture') { this.onState?.('mic-busy'); return; }
      if (c === 'network') { this.onState?.('network'); return; }
      if (c === 'service-not-allowed' || c === 'language-not-supported') { this.onState?.('local-missing', this.lang); return; }
      this.onState?.('error', c);
    };
    r.onstart = () => { this.startedAt = Date.now(); this.onState?.('listening', this.local ? 'local' : 'server'); };
    r.onend = () => {
      this.rec = null; this.onInterim?.('');
      if (!this.want) { this.onState?.('stopped'); return; }
      if (document.hidden) { this.onState?.('paused-hidden'); return; }   // 화면이 보이면 app.js가 다시 시작
      const quick = Date.now() - this.startedAt < 1500;
      this.fastEnds = quick ? this.fastEnds + 1 : 0;
      const wait = this.fastEnds > 4 ? 3000 : 250;                         // 계속 바로 끝나면 천천히 재시도
      clearTimeout(this.timer); this.timer = setTimeout(() => this._start(), wait);
    };
    this.rec = r;
    try { r.start(); } catch (err) { this.rec = null; this.onState?.('error', String(err)); }
  }

  /** 언어 바꾸기: 진행 중 문장은 버리지 않고 끝맺은 뒤 새 언어로 재시작 */
  setLang(lang) {
    if (lang === this.lang) return;
    this.lang = lang;
    if (this.rec) { try { this.rec.stop(); } catch {} } // onend → 새 언어로 _start
  }
  resumeIfWanted() { if (this.want && !this.rec) this._start(); }
  stop() { this.want = false; clearTimeout(this.timer); try { this.rec?.stop(); } catch {} }
  get running() { return !!this.rec; }
}
