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

// With onDelta, the response is streamed and onDelta(textSoFar) is called as
// content arrives; the return value has the same shape either way.
// Live thinking text, for display only (never stored). Listeners get {tag, id, text} while a
// request streams its reasoning, and {tag, id, done: true} when it ends.
const thinkingListeners = new Set();
export function onThinking(fn) { thinkingListeners.add(fn); return () => thinkingListeners.delete(fn); }
const emitThinking = (e) => { for (const fn of thinkingListeners) fn(e); };
let reqSeq = 0;

export async function chat(settings, model, body, { signal, onDelta, tag = null } = {}) {
  const p = provider(settings, model);
  const full = { model: model.id, ...body };
  // Stream whenever someone could watch the thinking, even if the caller doesn't need deltas.
  if (!onDelta && tag) onDelta = () => {};
  if (onDelta) { full.stream = true; full.stream_options = { include_usage: true }; }
  // A high ceiling that guards against runaway generation without cutting off real work.
  if (full.max_tokens == null && settings.maxOutputTokens) full.max_tokens = settings.maxOutputTokens;
  // Per-step thinking level (Settings → Thinking level). 'default' leaves it to the model.
  const effort = model.step && settings.thinking?.[model.step];
  if (effort && effort !== 'default') full.reasoning_effort = effort;
  if (p.venice) full.venice_parameters = { include_venice_system_prompt: false, strip_thinking_response: false, ...(body.venice_parameters || {}) };
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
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
    if (r.ok && onDelta && /event-stream/.test(r.headers.get('content-type') || '')) {
      // A stream can break partway (the provider drops it, or reports an error mid-stream).
      // That's transient: start the request again rather than failing the whole step.
      const id = ++reqSeq;
      try { return await readStream(r, onDelta, tag ? (text) => emitThinking({ tag, id, text }) : null); }
      catch (e) {
        if (e.name === 'AbortError' || signal?.aborted) throw e;
        lastErr = e instanceof LLMError ? e : new LLMError(`${p.name}: the connection dropped mid-answer (${e.message})`);
        lastErr.message = `${lastErr.message} (after ${attempt + 1} attempt${attempt ? 's' : ''})`;
        await sleep(2000 * (attempt + 1));
        continue;
      }
      finally { if (tag) emitThinking({ tag, id, done: true }); }
    }
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    if (r.ok && json?.choices) return tidy(json);
    const msg = json?.error?.message || json?.message || text.slice(0, 300) || `HTTP ${r.status}`;
    lastErr = new LLMError(`${p.name}: ${msg}`, r.status);
    if (r.status === 400 && full.reasoning_effort && /reason/i.test(msg)) {
      throw new LLMError(`${model.label} doesn't accept thinking level "${full.reasoning_effort}". Change it in Settings → Thinking level. (${p.name}: ${msg})`, 400);
    }
    // Some models reject a ceiling above their own maximum: retry without it.
    if (r.status === 400 && full.max_tokens != null && /max.?(completion.?)?tokens|output.?tokens/i.test(msg)) { delete full.max_tokens; continue; }
    // Retry rate limits and server errors; give up on client errors.
    if (r.status === 429 || r.status >= 500) { await sleep(2000 * (attempt + 1)); continue; }
    throw lastErr;
  }
  throw lastErr;
}

async function readStream(r, onDelta, onThink) {
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '', content = '', usage = null, finish = null, reasoningChars = 0, reasoning = '';
  // Some models put their thinking in the content inside <think>…</think>; split it out.
  const split = (c) => {
    const m = c.match(/^\s*<think>([\s\S]*?)(<\/think>\s*|$)/i);
    return m ? { think: m[1], answer: m[2] ? c.slice(m[0].length) : '' } : { think: '', answer: c };
  };
  const calls = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      let j; try { j = JSON.parse(data); } catch { continue; }
      if (j.error) throw new LLMError('Provider error mid-answer: ' + (j.error.message || 'stream error'));
      if (j.usage) usage = j.usage;
      const ch = j.choices?.[0];
      if (!ch) continue;
      if (ch.finish_reason) finish = ch.finish_reason;
      const d = ch.delta || {};
      if (d.content) {
        content += d.content;
        const sp = split(content);
        if (sp.think) { onThink?.(reasoning + sp.think); }
        onDelta(sp.answer, !sp.answer && !!(reasoning || sp.think));
      } else if (d.reasoning_content || d.reasoning) {
        const piece = String(d.reasoning_content || d.reasoning);
        reasoning += piece; reasoningChars += piece.length;
        onThink?.(reasoning);
        onDelta(split(content).answer, true);
      }
      for (const tc of d.tool_calls || []) {
        const c = (calls[tc.index ?? 0] ||= { id: tc.id, type: 'function', function: { name: '', arguments: '' } });
        if (tc.id) c.id = tc.id;
        if (tc.function?.name) c.function.name += tc.function.name;
        if (tc.function?.arguments) c.function.arguments += tc.function.arguments;
      }
    }
  }
  // No finish reason means the stream was cut off rather than finished.
  if (!finish) throw new LLMError('The provider ended the answer early (no finish signal)');
  const message = { role: 'assistant', content: content || null };
  if (calls.length) message.tool_calls = calls.filter(Boolean);
  return tidy({ choices: [{ message, finish_reason: finish }], usage, reasoningChars });
}

// Reasoning models can put their thinking in the content inside <think> tags.
export function stripThinking(s) {
  if (!s) return s;
  return s.replace(/<think>[\s\S]*?<\/think>\s*/gi, '').replace(/^\s*<think>[\s\S]*$/i, '').trim();
}
function tidy(res) {
  const m = res.choices?.[0]?.message;
  if (m?.content) m.content = stripThinking(m.content);
  return res;
}

// Where the output budget went: thinking vs. answer. Used in error details.
export function usageLines(res) {
  const u = res.usage || {};
  const out = u.completion_tokens, think = u.completion_tokens_details?.reasoning_tokens;
  const answer = res.choices?.[0]?.message?.content || '';
  const lines = [];
  if (out != null) lines.push(`Output tokens: ${out.toLocaleString()}${think != null ? ` (thinking ${think.toLocaleString()}, answer ${(out - think).toLocaleString()})` : ''}`);
  else if (res.reasoningChars) lines.push(`Thinking: about ${Math.round(res.reasoningChars / 4).toLocaleString()} tokens`);
  if (u.prompt_tokens != null) lines.push(`Input tokens: ${u.prompt_tokens.toLocaleString()}`);
  lines.push(`Answer: about ${Math.round(answer.length / 4).toLocaleString()} tokens (${answer.split(/\s+/).filter(Boolean).length.toLocaleString()} words)`);
  return lines;
}

// Parse a model's JSON answer and expect a list under `key`. On failure, throw an
// error whose `details` show why: the finish reason, the parser's message, the
// text around the point where parsing failed, or the keys that came back.
export function readJSONList(res, key, who) {
  const raw = res.choices?.[0]?.message?.content || '';
  const finish = res.choices?.[0]?.finish_reason || 'unknown';
  const fail = (summary, lines) => {
    const e = new LLMError(`${who}: ${summary}`);
    e.details = [`Expected: JSON object with a "${key}" list`, `Finish reason: ${finish}${finish === 'length' ? ' (hit the output limit)' : ''}`, `Answer length: ${raw.length.toLocaleString()} characters`, ...usageLines(res), ...lines].join('\n');
    e.raw = raw;
    throw e;
  };
  if (!raw.trim()) fail('the model returned an empty answer.', [res.choices?.[0]?.message?.reasoning_content ? 'It did produce reasoning, but no answer after it.' : '']);
  const t = stripThinking(raw).replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
  let j = null, err = null, body = t;
  try { j = JSON.parse(t); } catch (e1) {
    err = e1;
    const a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a >= 0 && b > a) { body = t.slice(a, b + 1); try { j = JSON.parse(body); err = null; } catch (e2) { err = e2; } }
  }
  if (err) {
    const pos = jsonErrorPos(err, body);
    const lines = [`Parser: ${err.message}`];
    if (pos != null) {
      const from = Math.max(0, pos - 160), to = Math.min(body.length, pos + 160);
      lines.push(`Around character ${pos.toLocaleString()}:`, (from > 0 ? '…' : '') + body.slice(from, pos) + ' ⟦HERE⟧ ' + body.slice(pos, to) + (to < body.length ? '…' : ''));
    }
    if (body !== t) lines.push(`(Parsed the part between the first "{" and last "}"; text before it: ${JSON.stringify(t.slice(0, Math.min(80, t.indexOf('{'))))})`);
    lines.push('Start of answer:', t.slice(0, 300), 'End of answer:', t.slice(-300));
    fail(finish === 'length' ? 'the answer was cut off before the JSON finished.' : "the answer wasn't valid JSON.", lines);
  }
  if (Array.isArray(j?.[key])) return j;
  // Accept the list under another name if it's the only list in the object.
  const arrays = j && typeof j === 'object' ? Object.entries(j).filter(([, v]) => Array.isArray(v)) : [];
  if (arrays.length === 1) return { ...j, [key]: arrays[0][1] };
  if (Array.isArray(j)) return { [key]: j };
  fail(`the answer was JSON but not in the expected shape.`, [`Top-level ${Array.isArray(j) ? 'value is a list' : `keys: ${Object.keys(j || {}).join(', ') || '(none)'}`}`, 'Start of answer:', t.slice(0, 400)]);
}
function jsonErrorPos(err, text) {
  const m = String(err.message).match(/position (\d+)/);
  if (m) return +m[1];
  const lc = String(err.message).match(/line (\d+) column (\d+)/);
  if (lc) { const lines = text.split('\n'); let p = 0; for (let i = 0; i < +lc[1] - 1 && i < lines.length; i++) p += lines[i].length + 1; return p + +lc[2] - 1; }
  if (/end of (json )?input|unterminated/i.test(err.message)) return text.length;
  return null;
}

// Parse JSON that may be wrapped in fences or surrounded by stray text.
export function parseJSONLoose(s) {
  const t = stripThinking(String(s || '')).replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
  try { return JSON.parse(t); } catch { /* fall through */ }
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch { /* fall through */ } }
  return null;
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
