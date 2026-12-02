// 회의록 생성기 — 안드로이드 v8 MinutesGenerator 이식.
//  회의 중 미리 부분 요약(발화 id로 범위 추적) → 부분 요약이 쌓이면 구간 요약으로 합침 → 정지 후 남은 1청크 + 병합 1~2회.
export const MAP_PROMPT = '다음은 회의 대본 일부입니다. 핵심 논의·결정·할 일(담당자/기한)을 한국어 글머리표 최대 6개로 짧게 요약하세요. 대본에 없는 내용은 쓰지 마세요.\n\n';
export const SECTION_PROMPT = '다음은 회의 한 구간의 부분 요약들입니다. 중복을 합쳐 핵심 논의·결정·할 일(담당자/기한)을 한국어 글머리표 최대 8개로 정리하세요. 근거 없는 내용은 쓰지 마세요.\n\n';
export const REDUCE_PROMPT = '다음 부분 요약들을 하나의 한국어 회의록으로 합치세요. 반드시 아래 제목 형식만 사용하고, 근거 없는 내용은 쓰지 마세요.\n## 제목/주제\n## 주요 논의 사항\n## 결정 사항\n## 실행 항목 (Action Items)\n\n부분 요약:\n';
const SYS = '당신은 회의 기록 담당자입니다. 한국어로 간결하게 쓰고, 입력에 없는 내용은 만들지 마세요.';

export const ts = sec => { sec = Math.max(0, Math.floor(sec)); const p = n => String(n).padStart(2, '0');
  return sec >= 3600 ? `${Math.floor(sec / 3600)}:${p(Math.floor(sec / 60) % 60)}:${p(sec % 60)}` : `${p(Math.floor(sec / 60))}:${p(sec % 60)}`; };

export const koLine = u => u.lang === 'ko' ? u.text : (u.target === 'ko' && u.tr ? u.tr : (u.tr || u.text));
export const line = (u, names = {}) => `[${ts(u.start)}]` + (u.spk ? `[${names[u.spk] || '화자 ' + u.spk}]` : '') + ' ' + koLine(u);

// ── 추출식(모델 없이) ──
const STOP = new Set(['그리고', '그런데', '그래서', 'the', 'a', 'an', 'is', 'are', 'to', 'of', 'and', '我们', '这个', '那个']);
export function terms(s) {
  const out = [];
  s.toLowerCase().split(/[\s,.!?。，！？、]+/).filter(w => w && !STOP.has(w)).forEach(w => {
    if (/[一-鿿]/.test(w)) for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2));
    else out.push(w.length > 2 && /^[가-힣]/.test(w) ? w.slice(0, 2) : w);
  });
  return out;
}
export function pick(ss, k) {
  ss = ss.filter(Boolean); if (ss.length <= k) return ss;
  const tf = new Map(); ss.forEach(s => terms(s).forEach(t => tf.set(t, (tf.get(t) || 0) + 1)));
  return ss.map((s, i) => { const t = terms(s); return [i, s, t.length ? t.reduce((a, x) => a + tf.get(x), 0) / Math.sqrt(t.length) : 0]; })
    .sort((a, b) => b[2] - a[2]).slice(0, k).sort((a, b) => a[0] - b[0]).map(x => x[1]);
}
const DECISION = ['결정', '확정', '합의', '하기로', '승인', 'decide', 'agreed', '决定', '确定', '同意'];
const ACTION = ['까지', '담당', '해 주세요', '해주세요', '하겠습니다', '보내', '준비', 'will ', 'by ', 'action', '负责', '完成', '发送'];
export function extractive(items) {
  const ko = items.map(koLine);
  const key = pick(ko, Math.min(8, Math.max(3, Math.floor(ko.length / 5))));
  const dec = ko.filter(s => DECISION.some(d => s.toLowerCase().includes(d))).slice(0, 8);
  const act = ko.filter(s => ACTION.some(d => s.toLowerCase().includes(d))).slice(0, 8);
  const cnt = new Map(); terms(ko.join(' ')).forEach(t => cnt.set(t, (cnt.get(t) || 0) + 1));
  const title = [...cnt].sort((a, b) => b[1] - a[1]).slice(0, 3).map(x => x[0]).join(', ');
  const list = x => x.length ? x.map(s => `- ${s}\n`).join('') : '- (자동 추출 없음 — 확인 필요)\n';
  return `## 제목/주제\n${title} (추출식 키워드, 확인 필요)\n\n## 주요 논의 사항\n${list(key)}\n## 결정 사항\n${list(dec)}\n## 실행 항목 (Action Items)\n${list(act)}`;
}

export class Minutes {
  /** llm: {chat(system,user,maxTokens)} 또는 null(추출식) */
  constructor(llm, chunkChars = 2000) { this.llm = llm; this.chunk = chunkChars; this.reset(); }
  reset() { this.partials = []; this.sections = []; this.coveredId = -1; this.calls = 0; this.avgMs = 0; }
  state() { return { partials: this.partials, sections: this.sections, coveredId: this.coveredId }; }
  restore(s) { if (s) { this.partials = s.partials || []; this.sections = s.sections || []; this.coveredId = s.coveredId ?? -1; } }

  async timed(p, max) {
    const t0 = performance.now(); const r = (await this.llm.chat(SYS, p, max)).trim();
    const ms = performance.now() - t0; this.calls++; this.avgMs = this.calls === 1 ? ms : this.avgMs * 0.6 + ms * 0.4; return r;
  }
  eta(n) { return this.calls ? Math.round(this.avgMs * n / 1000) : -1; }
  pending(items) { return items.filter(u => u.id > this.coveredId && u.text.trim()); }
  fit(xs, limit) {
    const j = xs.join('\n\n'); if (j.length <= limit) return j;
    const per = Math.max(150, Math.floor(limit / Math.max(1, xs.length)));
    return xs.map(x => x.length > per ? x.slice(0, per) + '…' : x).join('\n\n');
  }

  /** items = 앞에서부터 연속으로 확정된 발화. 청크가 차면 1청크 요약해 첫 줄 반환 */
  async feed(items, names, force = false) {
    if (!this.llm) return null;
    const pend = this.pending(items); if (!pend.length) return null;
    if (!force && pend.reduce((n, u) => n + line(u, names).length + 1, 0) < this.chunk) return null;
    const take = []; let n = 0;
    for (const u of pend) { const l = line(u, names).length + 1; if (n + l > this.chunk && take.length) break; take.push(u); n += l; }
    const out = await this.timed(MAP_PROMPT + take.map(u => line(u, names).slice(0, this.chunk)).join('\n'), 300);
    this.partials.push(out); this.coveredId = take[take.length - 1].id;
    await this.rollup(false);
    return (out.split('\n').find(x => x.trim()) || '').replace(/^[\s\-•*]+/, '');
  }
  async rollup(force) {
    const tot = this.partials.reduce((n, p) => n + p.length + 2, 0);
    if (this.partials.length < 2 || (!force && tot <= this.chunk)) return false;
    const take = []; let n = 0;
    for (const p of this.partials) { if (n + p.length > this.chunk && take.length >= 2) break; take.push(p); n += p.length + 2; }
    this.sections.push(await this.timed(SECTION_PROMPT + this.fit(take, this.chunk), 450));
    this.partials.splice(0, take.length); return true;
  }

  /** 최종 회의록 본문(markdown). onProg(step,total,label) */
  async generate(items, names, full, onProg = () => {}) {
    const all = items.filter(u => u.text.trim());
    if (!all.length) return { body: '(기록된 발화가 없습니다)', how: '-' };
    if (!this.llm) { onProg(1, 1, '완료'); return { body: extractive(all), how: '추출식(모델 없음)' }; }
    if (full) this.reset();
    let chunks = 0, n = 0;
    for (const u of this.pending(all)) { const l = line(u, names).length + 1; if (n + l > this.chunk && n) { chunks++; n = 0; } n += l; }
    if (n) chunks++;
    const total = chunks + 2; let step = 0;
    const eta = k => { const s = this.eta(k); return s < 0 ? '' : ` · 약 ${s >= 60 ? `${Math.floor(s / 60)}분 ${s % 60}초` : `${s}초`} 남음`; };
    const reused = this.partials.length + this.sections.length;
    if (reused) onProg(0, total, `회의 중 미리 요약한 ${reused}개 재사용`);
    while (this.pending(all).length) { onProg(step, total, `남은 부분 요약 ${step + 1}/${chunks}${eta(total - step)}`); await this.feed(all, names, true); step++; }
    onProg(step, total, '구간 요약 정리' + eta(2));
    let guard = 0;
    while ([...this.sections, ...this.partials].reduce((a, x) => a + x.length + 2, 0) > this.chunk && guard++ < 12) {
      if (this.partials.length >= 2) { await this.rollup(true); continue; }
      if (this.sections.length >= 2) {
        const take = []; let k = 0;
        for (const s of this.sections) { if (k + s.length > this.chunk && take.length >= 2) break; take.push(s); k += s.length + 2; }
        const out = await this.timed(SECTION_PROMPT + this.fit(take, this.chunk), 450);
        this.sections.splice(0, take.length, out); continue;
      }
      break;
    }
    onProg(total - 1, total, '최종 회의록 작성' + eta(1));
    const body = await this.timed(REDUCE_PROMPT + this.fit([...this.sections, ...this.partials], this.chunk), 700);
    onProg(total, total, '완료');
    return { body, how: 'LLM' };
  }
}

export function wrapMinutes(sess, body, how, names) {
  const d = new Date(sess.startMs), e = new Date(sess.endMs || Date.now());
  const p = n => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} ~ ${p(e.getHours())}:${p(e.getMinutes())}`;
  const items = sess.items.filter(u => u.text.trim());
  const spk = [...new Set(items.map(u => u.spk).filter(Boolean))].sort();
  const langs = [...new Set(items.map(u => ({ ko: '한국어', en: '영어', zh: '중국어' })[u.lang]))].join(', ');
  return `# 회의록\n\n- **일시:** ${date}\n- **참석자:** ${spk.length ? spk.map(s => names[s] || '화자 ' + s).join(', ') : '화자 구분 없음'}\n- **사용 언어:** ${langs}\n- **생성 방식:** ${how} · 브라우저 안에서 처리\n\n${String(body).trim()}\n\n---\n## 부록: 전체 대본(한국어 기준)\n\n${items.map(u => '- ' + line(u, names)).join('\n')}\n`;
}
