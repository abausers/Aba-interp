// 녹음: getUserMedia → MediaRecorder(10초 조각을 즉시 IndexedDB에 저장) + 음량 측정.
// 마이크가 끊기면(다른 앱이 가져감 등) 새 '파트'로 이어서 녹음한다. 파트마다 독립 파일.
import { db } from './db.js';

export function pickMime(pref) {
  const list = pref === 'm4a'
    ? ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/webm']
    : ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4'];
  return list.find(m => window.MediaRecorder?.isTypeSupported?.(m)) || '';
}
export const extOf = mime => (mime || '').includes('mp4') ? 'm4a' : 'webm';

export class Recorder {
  constructor({ sid, bitrate = 64000, format = 'webm', onLevel, onIssue, onPartStart }) {
    Object.assign(this, { sid, bitrate, format, onLevel, onIssue, onPartStart });
    this.part = -1; this.seq = 0; this.stream = null; this.mr = null; this.ctx = null;
    this.lastChunkAt = 0; this.silentMs = 0; this.levelTimer = null; this.stopping = false;
    this.pendingSaves = new Set();
  }

  async openMic() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    const tr = this.stream.getAudioTracks()[0];
    tr.onended = () => { if (!this.stopping) this.onIssue?.('ended'); };
    tr.onmute = () => { if (!this.stopping) this.onIssue?.('muted'); };
    tr.onunmute = () => this.onIssue?.('unmuted');
    this.meter();
    return this.stream;
  }

  meter() {
    try {
      this.ctx = this.ctx || new AudioContext();
      this.ctx.resume?.();
      const src = this.ctx.createMediaStreamSource(this.stream);
      const an = this.ctx.createAnalyser(); an.fftSize = 2048; src.connect(an);
      const buf = new Float32Array(an.fftSize);
      clearInterval(this.levelTimer);
      this.levelTimer = setInterval(() => {      // setInterval: 화면이 가려져도 동작(rAF는 멈춤)
        an.getFloatTimeDomainData(buf);
        let e = 0; for (const v of buf) e += v * v;
        const db = 10 * Math.log10(e / buf.length + 1e-12);
        this.silentMs = db < -100 ? this.silentMs + 100 : 0;   // 디지털 무음(0) = 다른 쪽이 마이크를 차지
        this.onLevel?.(db, this.silentMs);
      }, 100);
    } catch { /* 음량 표시는 선택 기능 */ }
  }

  /** 새 파트 시작. startSec = 세션 타임라인(일시정지 제외) 기준 시작 시각 */
  startPart(startSec) {
    const mime = pickMime(this.format);
    this.part += 1; this.seq = 0; this.mime = mime;
    const mr = new MediaRecorder(this.stream, { mimeType: mime || undefined, audioBitsPerSecond: this.bitrate });
    const part = this.part;
    mr.ondataavailable = e => {
      if (!e.data || !e.data.size) return;
      this.lastChunkAt = Date.now();
      const p = db.putChunk(this.sid, part, this.seq++, e.data).catch(err => this.onIssue?.('save', err));
      this.pendingSaves.add(p); p.finally(() => this.pendingSaves.delete(p));
    };
    mr.onerror = ev => this.onIssue?.('recorder', ev.error);
    mr.start(10000);
    this.mr = mr; this.lastChunkAt = Date.now();
    this.onPartStart?.({ part, startSec, mime: mr.mimeType || mime });
  }

  pause() { try { if (this.mr?.state === 'recording') this.mr.pause(); } catch {} }
  resume() { try { if (this.mr?.state === 'paused') this.mr.resume(); } catch {} }
  get active() { return this.mr?.state === 'recording' && this.stream?.getAudioTracks()[0]?.readyState === 'live'; }

  /** 현재 파트만 닫음(마이크 재연결 전) */
  async closePart() {
    const mr = this.mr; this.mr = null;
    if (mr && mr.state !== 'inactive') await new Promise(r => { mr.onstop = r; try { mr.stop(); } catch { r(); } });
    await Promise.allSettled([...this.pendingSaves]);
  }

  async stop() {
    this.stopping = true;
    await this.closePart();
    clearInterval(this.levelTimer);
    this.stream?.getTracks().forEach(t => t.stop());
    try { await this.ctx?.close(); } catch {}
    this.stream = null; this.ctx = null;
  }
}
