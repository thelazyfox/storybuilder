// OpenAI-compatible client. Calls go straight from the device to the provider.

export class LLMError extends Error {
  constructor(msg, status) { super(msg); this.status = status; }
}

function provider(settings, model) {
  const p = settings.providers.find((x) => x.id === model.provider);
  if (!p) throw new LLMError(`No provider "${model.provider}" for ${model.label || model.id}`);
  if (!p.key) throw new LLMError(`No API key set for ${p.name}. Add it in Settings.`);
  return p;
}

export async function chat(settings, model, body, { signal } = {}) {
  const p = provider(settings, model);
  const full = { model: model.id, ...body };
  if (p.venice) full.venice_parameters = { include_venice_system_prompt: false, ...(body.venice_parameters || {}) };
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    let r;
    try {
      r = await fetch(p.baseUrl.replace(/\/$/, '') + '/chat/completions', {
        method: 'POST', signal,
        headers: { Authorization: 'Bearer ' + p.key, 'Content-Type': 'application/json' },
        body: JSON.stringify(full),
      });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      lastErr = new LLMError('Network error: could not reach ' + p.name);
      await sleep(1500 * (attempt + 1));
      continue;
    }
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    if (r.ok && json?.choices) return json;
    const msg = json?.error?.message || json?.message || text.slice(0, 300) || `HTTP ${r.status}`;
    lastErr = new LLMError(`${p.name}: ${msg}`, r.status);
    // Retry rate limits and server errors; give up on client errors.
    if (r.status === 429 || r.status >= 500) { await sleep(2000 * (attempt + 1)); continue; }
    throw lastErr;
  }
  throw lastErr;
}

export async function listModels(p) {
  const r = await fetch(p.baseUrl.replace(/\/$/, '') + '/models' + (p.venice ? '?type=text' : ''), {
    headers: p.key ? { Authorization: 'Bearer ' + p.key } : {},
  });
  if (!r.ok) throw new LLMError(`${p.name}: HTTP ${r.status} listing models`, r.status);
  const j = await r.json();
  return (j.data || []).map((m) => ({
    id: m.id,
    label: m.model_spec?.name || m.name || m.id,
    price: priceOf(m),
    context: m.model_spec?.availableContextTokens || m.context_length || null,
  }));
}

// Venice: model_spec.pricing.{input,output}.usd per 1M. Others vary; best effort.
function priceOf(m) {
  const vp = m.model_spec?.pricing;
  if (vp?.input?.usd != null) return { in: +vp.input.usd, out: +vp.output.usd };
  if (m.pricing?.prompt != null) return { in: m.pricing.prompt * 1e6, out: m.pricing.completion * 1e6 };
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
