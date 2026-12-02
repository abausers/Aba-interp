import { Minutes, ts, MAP_PROMPT, REDUCE_PROMPT } from '../src/js/minutes.js';
import { validTr, scriptOf } from '../src/js/translate.js';
const assert = (c, m) => { if (!c) { console.error('FAIL', m); process.exitCode = 1; } else console.log('ok ', m); };
const prompts = [];
const fake = { chat: async (sys, p) => { prompts.push(p); return '- 요약' + prompts.length + ' ' + '가'.repeat(380); } };
const utt = i => ({ id: i, start: i * 5, end: i * 5 + 4, lang: 'ko', target: 'en', text: `#${i}# 압축기 예비 방안과 납기 지연 가능성을 다음 주까지 검토하겠습니다`, tr: 'x' });
const covered = () => prompts.filter(p => p.startsWith(MAP_PROMPT)).flatMap(p => [...p.matchAll(/#(\d+)#/g)].map(m => +m[1]));
for (const mins of [60, 120]) {
  prompts.length = 0;
  const m = new Minutes(fake); const items = Array.from({ length: mins * 12 }, (_, i) => utt(i + 1));
  for (let n = 1; n <= items.length; n++) await m.feed(items.slice(0, n), {});
  const during = prompts.length;
  const r = await m.generate(items, {}, false, () => {});
  const after = prompts.length - during;
  const c = covered();
  assert(c.length === items.length && c.every((v, i) => v === i + 1), `${mins}분: 모든 발화 정확히 1번 요약`);
  assert(after <= 5, `${mins}분: 정지 후 LLM 호출 ${after}회`);
  const red = prompts[prompts.length - 1];
  assert(red.startsWith(REDUCE_PROMPT) && red.length - REDUCE_PROMPT.length <= 2000, `${mins}분: 병합 입력 한도 이내`);
  assert(r.how === 'LLM', 'LLM 방식');
}
// 확정 안 된 문장 이후는 요약 안 함(앱은 readyPrefix로 앞부분만 넘김)
prompts.length = 0; const m2 = new Minutes(fake, 300);
const it = Array.from({ length: 20 }, (_, i) => utt(i + 1));
for (let k = 0; k < 10; k++) await m2.feed(it.slice(0, 8), {});
assert(covered().every(v => v <= 8), '확정 앞부분만 요약');
for (let k = 0; k < 10; k++) await m2.feed(it, {});
await m2.generate(it, {}, false, () => {});
const c2 = covered(); assert(new Set(c2).size === c2.length && c2.length === 20, '이어서 요약 — 중복·누락 없음');
const ex = await new Minutes(null).generate(it, {}, false, () => {}); assert(ex.how.startsWith('추출식') && ex.body.includes('## 결정 사항'), '모델 없으면 추출식');
assert(ts(3725) === '1:02:05' && ts(65) === '01:05', '시각 형식');
assert(validTr('압축기 예비 방안을 검토하겠습니다', 'ko', 'We will review the compressor backup plan'), '번역 검증 통과');
assert(!validTr('compressor backup의 예비 방안', 'ko', '压缩机备用方案'), '번역 검증: 원문에 없는 영단어 2개 이상 거름');
assert(!validTr('压缩机', 'ko', 'compressor'), '번역 검증: 한자 거름');
assert(scriptOf('关于储罐')[0] === 'zh', '문자 판별');
