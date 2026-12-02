// 브라우저 안 LLM(WebLLM, WebGPU) — Qwen3 하나로 번역과 회의록을 함께 처리(v8 앱과 같은 구조).
// 모델은 처음 한 번 받으면 브라우저 저장소에 캐시되어 이후엔 인터넷 없이 로드된다.
export const WEBLLM_URL = 'https://esm.run/@mlc-ai/web-llm@0.2.84';
export const MODEL_CHOICES = {
  large: { base: 'Qwen3-1.7B', label: 'Qwen3 1.7B (권장, 약 1GB)' },
  small: { base: 'Qwen3-0.6B', label: 'Qwen3 0.6B (가벼움, 약 0.35GB)' },
};
const FALLBACK = { large: 'Qwen2.5-1.5B-Instruct', small: 'Qwen2.5-0.5B-Instruct' };

export async function gpuInfo() {
  if (!navigator.gpu) return { ok: false, why: '이 브라우저는 WebGPU를 지원하지 않습니다' };
  try {
    const a = await navigator.gpu.requestAdapter();
    if (!a) return { ok: false, why: 'GPU를 사용할 수 없습니다' };
    return { ok: true, f16: a.features.has('shader-f16') };
  } catch (e) { return { ok: false, why: String(e) }; }
}

let lib = null;
const loadLib = () => lib || (lib = import(WEBLLM_URL));

async function pickId(size) {
  const w = await loadLib(); const g = await gpuInfo();
  const ids = new Set(w.prebuiltAppConfig.model_list.map(m => m.model_id));
  const qs = g.f16 ? ['q4f16_1', 'q4f32_1'] : ['q4f32_1', 'q4f16_1'];
  for (const base of [MODEL_CHOICES[size].base, FALLBACK[size]])
    for (const q of qs) { const id = `${base}-${q}-MLC`; if (ids.has(id)) return id; }
  throw new Error('사용 가능한 모델을 찾지 못했습니다');
}

export const clean = s => String(s || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<\/?think>/g, '').trim();

export class Llm {
  constructor() { this.engine = null; this.id = ''; this.chain = Promise.resolve(); this.loading = null; }
  get ready() { return !!this.engine; }

  async cached(size) { try { const w = await loadLib(); return await w.hasModelInCache(await pickId(size)); } catch { return false; } }

  load(size, onProgress) {
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const g = await gpuInfo(); if (!g.ok) throw new Error(g.why);
      const w = await loadLib();
      const id = await pickId(size);
      const opts = { initProgressCallback: p => onProgress?.(p.progress || 0, p.text || '') };
      if (location.protocol === 'file:') {
        // 파일로 연 경우: 작업자(Worker)를 만들 수 없어 화면 스레드에서 실행(생성 중 화면이 잠깐 느려질 수 있음)
        this.engine = await w.CreateMLCEngine(id, opts);
      } else {
        const src = `import { WebWorkerMLCEngineHandler } from '${WEBLLM_URL}'; const h = new WebWorkerMLCEngineHandler(); self.onmessage = m => h.onmessage(m);`;
        const worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })), { type: 'module' });
        this.engine = await w.CreateWebWorkerMLCEngine(worker, id, opts);
      }
      this.id = id; return id;
    })().catch(e => { this.loading = null; throw e; });
    return this.loading;
  }

  async unload() { try { await this.engine?.unload(); } catch {} this.engine = null; this.loading = null; }
  async remove(size) { try { const w = await loadLib(); await w.deleteModelAllInfoInCache(await pickId(size)); return true; } catch { return false; } }

  /** 한 번에 하나씩(직렬). 생각 모드 끔 */
  chat(system, user, maxTokens = 400) {
    const run = async () => {
      if (!this.engine) throw new Error('모델이 아직 준비되지 않았습니다');
      const body = { messages: [{ role: 'system', content: system }, { role: 'user', content: '/no_think\n' + user }], temperature: 0, max_tokens: maxTokens };
      let r;
      try { r = await this.engine.chat.completions.create({ ...body, extra_body: { enable_thinking: false } }); }
      catch (e) { if (!/extra_body|enable_thinking/i.test(String(e))) throw e; r = await this.engine.chat.completions.create(body); }
      return clean(r.choices?.[0]?.message?.content);
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }
}
