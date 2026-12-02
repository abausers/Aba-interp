// 번역: (1) Chrome 내장 Translator API 시도 → 실패/미지원 시 (2) 브라우저 안 WebLLM(Qwen3)으로 폴백
export const LANG_NAME = { ko: 'Korean', en: 'English', zh: 'Simplified Chinese' };
export const LANG_KO = { ko: '한국어', en: '영어', zh: '중국어' };

export function scriptOf(t) {
  let h = 0, c = 0, l = 0;
  for (const ch of String(t || '')) {
    const u = ch.codePointAt(0);
    if ((u >= 0xac00 && u <= 0xd7a3) || (u >= 0x3131 && u <= 0x318e)) h++;
    else if (u >= 0x4e00 && u <= 0x9fff) c++;
    else if (/[a-z]/i.test(ch)) l++;
  }
  const tot = h + c + l;
  if (!tot) return [null, 0];
  const m = Math.max(h, c, l);
  return [m === h ? 'ko' : m === c ? 'zh' : 'en', m / tot];
}

function shareOf(t, lang) {
  let h = 0, c = 0, l = 0;
  for (const ch of String(t || '')) {
    const u = ch.codePointAt(0);
    if ((u >= 0xac00 && u <= 0xd7a3) || (u >= 0x3131 && u <= 0x318e)) h++;
    else if (u >= 0x4e00 && u <= 0x9fff) c++;
    else if (/[a-z]/i.test(ch)) l++;
  }
  const tot = h + c + l;
  if (!tot) return 0;
  return (lang === 'ko' ? h : lang === 'zh' ? c : l) / tot;
}

export function validTr(out, tgt, src) {
  if (!out || !String(out).trim()) return false;
  if (out.length > src.length * 4 + 80) return false;
  if (/Previous sentences|번역:|Translation:/i.test(out)) return false;
  if (tgt === 'ko') {
    if (/[\u4e00-\u9fff]/.test(out)) return false;
    const sw = new Set(String(src || '').toLowerCase().split(/[^a-z&]+/).filter(Boolean));
    const extraWords = out.toLowerCase().split(/[^a-z&]+/).filter(w => w.length > 2 && !sw.has(w));
    if (extraWords.length > 2) return false;
  }
  return shareOf(out, tgt) >= (tgt === 'en' ? 0.5 : 0.25);
}

const trCache = new Map();
const withTimeout = (p, ms) => Promise.race([p, new Promise(r => setTimeout(() => r(null), ms))]);

export async function chromeTranslator(src, tgt) {
  if (!src || !tgt || src === tgt) return null;
  if (!('Translator' in self)) return null;
  const k = `${src}>${tgt}`;
  if (trCache.has(k)) return trCache.get(k);
  try {
    const avail = await withTimeout(self.Translator.availability({ sourceLanguage: src, targetLanguage: tgt }), 4000);
    if (!avail || avail === 'unavailable') {
      trCache.set(k, null);
      return null;
    }
    const translator = await withTimeout(self.Translator.create({ sourceLanguage: src, targetLanguage: tgt }), 15000);
    if (!translator) return null;
    trCache.set(k, translator);
    return translator;
  } catch {
    return null;
  }
}

export async function chromeTranslatorUsable() {
  if (!('Translator' in self)) return false;
  try {
    const a = await withTimeout(self.Translator.availability({ sourceLanguage: 'en', targetLanguage: 'ko' }), 3000);
    return !!a && a !== 'unavailable';
  } catch {
    return false;
  }
}

function prompt(text, src, tgt, ctx) {
  const c = (ctx || []).filter(Boolean).slice(-2);
  return 'You are a professional simultaneous interpreter for business and engineering meetings. ' +
    (c.length ? 'Previous sentences (context only, do not translate):\n' + c.map(x => '- ' + x).join('\n') + '\n' : '') +
    `Translate the following ${LANG_NAME[src] || src} sentence into natural, polite ${LANG_NAME[tgt] || tgt}. Keep numbers, units and codes unchanged. Output only the translation.\n\n${text}`;
}

const tidy = s => String(s || '')
  .split('\n')
  .map(x => x.trim())
  .filter(Boolean)
  .join(' ')
  .replace(/^(번역|Translation)\s*[:：]\s*/i, '')
  .replace(/^["“”'`]+|["“”'`]+$/g, '')
  .trim();

export async function llmTranslate(llm, text, src, tgt, ctx = []) {
  const cleanSrc = String(text || '').trim();
  if (!cleanSrc) throw new Error('번역할 원문이 비어 있습니다');
  if (src === tgt) return cleanSrc;

  const sys = 'Output only the translation.';
  const max = Math.min(400, Math.max(96, cleanSrc.length * 3 + 64));

  let out = tidy(await llm.chat(sys, prompt(cleanSrc, src, tgt, ctx), max));
  if (validTr(out, tgt, cleanSrc)) return out;

  if (ctx?.length) {
    const o2 = tidy(await llm.chat(sys, prompt(cleanSrc, src, tgt, []), max));
    if (validTr(o2, tgt, cleanSrc)) return o2;
    if (o2) out = o2;
  }

  if (out && !(tgt === 'ko' && /[\u4e00-\u9fff]/.test(out))) {
    return { text: out, unsure: true };
  }
  throw new Error('번역 결과 검증 실패: ' + (out || '').slice(0, 80));
}
