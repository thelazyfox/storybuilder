// Tool-calling agent loop over a story's files.
import * as store from './store.js';
import { chat, LLMError, usageLines } from './llm.js';

export const PATH_RE = /^(brief|characters|outline|notes)\.md$|^story\/\d{2,3}\.md$/;
export const PLAN_FILES = /^(outline|characters)\.md$/;
export const PROSE_FILES = /^story\/\d{2,3}\.md$/;

export const TOOLS = [
  fn('list_files', 'List the story files with their word counts.', {}),
  fn('read_file', 'Read a file.', { path: str() }, ['path']),
  fn('write_file', 'Create or completely replace a file with the given content.', { path: str(), content: str() }, ['path', 'content']),
  fn('edit_file', 'Replace passages in a file. Give old_text/new_text for one change, or edits for several changes to the same file in one call. Each old_text must match exactly one place in the file (include enough surrounding text to make it unique).', { path: str(), old_text: str(), new_text: str(), edits: { type: 'array', items: { type: 'object', properties: { old_text: str(), new_text: str() }, required: ['old_text', 'new_text'] } } }, ['path']),
  fn('delete_file', 'Delete a story/NN.md file (e.g. when sections are removed).', { path: str() }, ['path']),
];
function fn(name, description, properties, required = []) {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } };
}
function str() { return { type: 'string' }; }

// Used to flag (not block) changes that shrink text a lot; see the change report.
export const words = (t) => (String(t || '').trim() ? String(t).trim().split(/\s+/).length : 0);
export function shrinks(before, after, { minWords = 40, ratio = 0.85 } = {}) {
  const b = words(before), a = words(after);
  return b >= minWords && a < b * ratio ? { before: b, after: a } : null;
}

// Locate `needle` in `text` exactly once. Falls back to matching that ignores
// differences in whitespace and quote/dash styles, which models often get wrong.
export function findUnique(text, needle) {
  if (!needle) return { error: 'empty text to find' };
  const exact = text.split(needle).length - 1;
  if (exact === 1) { const s = text.indexOf(needle); return { start: s, end: s + needle.length }; }
  if (exact > 1) return { error: `found ${exact} times; include more surrounding text so it matches once` };
  const pat = needle.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/["“”]/g, '["“”]').replace(/['‘’]/g, "['‘’]").replace(/[-–—]/g, '[-–—]')).join('\\s+');
  const re = new RegExp(pat, 'g');
  const hits = [...text.matchAll(re)];
  if (hits.length === 1) return { start: hits[0].index, end: hits[0].index + hits[0][0].length };
  if (hits.length > 1) return { error: `found ${hits.length} times; include more surrounding text so it matches once` };
  return { error: 'text not found' };
}

function fileBlockLite(path, content) { return `<file path="${path}">\n${content.trim()}\n</file>`; }

// For a failed edit: the paragraph that shares the most words with what the model
// was looking for, so it can retry without re-reading the whole file.
function closest(text, needle) {
  const want = new Set(String(needle || '').toLowerCase().match(/[a-z']+/g) || []);
  if (!want.size) return '';
  let best = null, score = 0;
  for (const para of text.split(/\n\s*\n|\n/)) {
    const w = para.toLowerCase().match(/[a-z']+/g) || [];
    const sc = w.filter((x) => want.has(x)).length / Math.max(want.size, 1);
    if (sc > score) { score = sc; best = para; }
  }
  return best && score >= 0.4 ? `. The closest passage in the file is:\n<<<\n${best}\n>>>\nCopy old_text from it exactly.` : '';
}

export async function execTool(storyId, name, args, change, allow = null) {
  const p = args?.path;
  if (allow && ['write_file', 'edit_file', 'delete_file'].includes(name) && !allow.test(p || '')) {
    return `ERROR: in this step you may only change ${allow === PLAN_FILES ? 'outline.md and characters.md' : 'the prose files (story/NN.md)'}.`;
  }
  if (['read_file', 'write_file', 'edit_file', 'delete_file'].includes(name) && !PATH_RE.test(p || '')) {
    return `ERROR: invalid path "${p}". Allowed: brief.md, characters.md, outline.md, notes.md, story/NN.md`;
  }
  switch (name) {
    case 'list_files': {
      const files = await store.listFiles(storyId);
      return files.map((f) => `${f.path} (${f.content.trim() ? f.content.trim().split(/\s+/).length : 0} words)`).join('\n') || '(no files)';
    }
    case 'read_file': {
      const c = await store.readFile(storyId, p);
      return c == null ? `ERROR: ${p} does not exist` : c;
    }
    case 'write_file': {
      await store.writeFile(storyId, p, String(args.content ?? ''), change);
      return `OK: wrote ${p}`;
    }
    case 'edit_file': {
      let c = await store.readFile(storyId, p);
      if (c == null) return `ERROR: ${p} does not exist`;
      const list = Array.isArray(args.edits) && args.edits.length ? args.edits : [{ old_text: args.old_text, new_text: args.new_text }];
      const res = [];
      let ok = 0;
      list.forEach((e, i) => {
        const tag = list.length > 1 ? `edit ${i + 1}: ` : '';
        const hit = findUnique(c, String(e?.old_text ?? ''));
        if (hit.error) { res.push(`ERROR: ${tag}old_text ${hit.error}${/not found/.test(hit.error) ? closest(c, e?.old_text) : ''}`); return; }
        c = c.slice(0, hit.start) + String(e?.new_text ?? '') + c.slice(hit.end);
        ok++; res.push(`OK: ${tag}applied`);
      });
      if (ok) await store.writeFile(storyId, p, c, change);
      if (ok && PLAN_FILES.test(p)) return res.join('\n') + `\n${p} saved. Its full current text is below, so there's no need to read it:\n${fileBlockLite(p, c)}`;
      return res.join('\n') + (ok ? `\n${p} saved. The rest of the file is unchanged; no need to re-read it.` : '');
    }
    case 'delete_file':
      if (!/^story\//.test(p)) return 'ERROR: only story/NN.md files can be deleted';
      await store.deleteFile(storyId, p, change);
      return `OK: deleted ${p}`;
    case 'search': {
      const q = String(args.query || '').toLowerCase();
      const out = [];
      for (const f of await store.listFiles(storyId)) {
        f.content.split('\n').forEach((l, i) => { if (l.toLowerCase().includes(q)) out.push(`${f.path}:${i + 1}: ${l.slice(0, 300)}`); });
      }
      return out.slice(0, 60).join('\n') || 'No matches';
    }
    default:
      return `ERROR: unknown tool ${name}`;
  }
}

export const MARK_DONE = fn('mark_done', 'Record that numbered items from the task list are fully finished. Call it as soon as each item is done.', { items: { type: 'array', items: { type: 'integer' } } }, ['items']);
const ITEMS_RULE = '\n\nThe task is a numbered list. When you finish items, call mark_done with their numbers in the same reply as the edits that finish them (not as a separate reply), so the work can be picked up correctly if it is split across requests.';

// Run the loop until the model stops calling tools. Returns the final reply text.
// The work runs in requests of up to `maxSteps` tool steps. If one runs out, a new
// request starts with freshly loaded files plus a record of what's already done
// (items marked done and the edits made), so it carries on instead of starting over.
// `system` can be a string or an async function that rebuilds it from current files.
export async function runAgent({ settings, storyId, model, system, messages, change, temperature = 0.5, maxSteps = 16, onEvent = () => {}, signal, allow = null, items = false }) {
  const sys = typeof system === 'function' ? system : async () => system;
  const tools = items ? [...TOOLS, MARK_DONE] : TOOLS;
  const done = new Set(), log = [], trace = [];
  let step = 0;
  const finish = async (r) => { if (trace.length) await store.addChat(storyId, 'trace', trace.join('\n'), { steps: step }); return r; };
  for (let round = 1; ; round++) {
    const sysText = await sys();
    const convo = [{ role: 'system', content: sysText + (items ? ITEMS_RULE : '') }, ...messages];
    if (round > 1) convo.push({ role: 'user', content: progressNote(done, log, items) });
    let progress = 0;
    const touched = new Set(); // files changed in this request; others are exactly as shown in the prompt
    for (let k = 0; k < maxSteps; k++, step++) {
      const res = await chat(settings, model, { messages: convo, tools, tool_choice: 'auto', temperature }, { signal });
      await store.addUsage(storyId, model, res.usage);
      const m = res.choices[0].message || {};
      const calls = m.tool_calls || [];
      convo.push({ role: 'assistant', content: m.content ?? null, ...(calls.length ? { tool_calls: calls } : {}) });
      if (!calls.length) { step++; trace.push(`${step}. reply`); return finish({ final: (m.content || '').trim(), steps: step }); }
      const think = res.usage?.completion_tokens_details?.reasoning_tokens;
      const line = [];
      for (const tc of calls) {
        const name = tc.function?.name;
        let args = {}, out;
        try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { out = 'ERROR: arguments were not valid JSON'; }
        if (!out && name === 'mark_done') {
          const nums = (Array.isArray(args.items) ? args.items : []).map(Number).filter((n) => n > 0);
          nums.forEach((n) => done.add(n)); progress += nums.length;
          out = 'OK';
        } else if (!out && name === 'read_file' && !touched.has(args.path) && (sysText.includes(`<file path="${args.path}">`) || sysText.includes(`=== ${args.path} ===`))) {
          out = `${args.path} is unchanged since this request started; its full current text is already in the prompt above. Use that.`;
        } else if (!out && name === 'read_file' && touched.has(args.path) && PLAN_FILES.test(args.path || '')) {
          out = `Your last edit_file result for ${args.path} already shows its full current text. Use that.`;
        } else if (!out && name === 'read_file' && allow === PLAN_FILES && PROSE_FILES.test(args.path || '')) {
          out = 'This step works on the outline and characters only; the prose is not needed.';
        } else if (!out) {
          if (/^(write_file|edit_file|delete_file)$/.test(name)) touched.add(args.path);
          onEvent({ type: 'tool', name, path: args.path, query: args.query, step: step + 1 });
          out = await execTool(storyId, name, args, change, allow);
          if (/^(write_file|edit_file|delete_file)$/.test(name) && !/^ERROR/.test(out)) { progress++; log.push(describeEdit(name, args)); }
        }
        convo.push({ role: 'tool', tool_call_id: tc.id, content: out });
        line.push(`${name}${args.path ? ' ' + args.path : ''}${Array.isArray(args.edits) ? ` (${args.edits.length} edits)` : ''}${name === 'mark_done' ? ' ' + JSON.stringify(args.items) : ''} → ${String(out).split('\n')[0].slice(0, 120)}`);
      }
      trace.push(`${step + 1}. ${line.join(' | ')}${think ? ` (thinking ${think} tokens)` : ''}`);
    }
    trace.push(`— request ${round} used its ${maxSteps} steps —`);
    // A whole request with no edits and no finished items is stuck, not busy.
    if (!progress) return finish({ final: 'Stopped before finishing: it stopped making changes.', steps: step, incomplete: true, reason: 'it stopped making changes' });
  }
}

function clip(t, n = 90) { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; }
function describeEdit(name, a) {
  if (name === 'edit_file') return `edited ${a.path}: "${clip(a.old_text)}" → "${clip(a.new_text)}"`;
  if (name === 'write_file') return `rewrote ${a.path} (${words(a.content)} words)`;
  return `deleted ${a.path}`;
}
function progressNote(done, log, items) {
  const parts = ['An earlier request was working on this task and ran out of room before finishing. The files above already include its changes.'];
  if (items) parts.push(done.size ? `Items already finished: ${[...done].sort((x, y) => x - y).join(', ')}. Don't redo them.` : 'No items were marked finished yet.');
  if (log.length) parts.push('Edits already made:\n' + log.slice(-60).map((l) => '- ' + l).join('\n'));
  parts.push('Carry on from there and finish everything that is left. When it is all done, reply without calling tools.');
  return parts.join('\n\n');
}

// One-shot completion without tools.
export async function complete({ settings, storyId, model, system, messages, temperature = 0.8, signal, extra = {}, onDelta }) {
  const res = await chat(settings, model, { messages: [{ role: 'system', content: system }, ...messages], temperature, ...extra }, { signal, onDelta });
  await store.addUsage(storyId, model, res.usage);
  if (res.choices[0].finish_reason === 'length') {
    const e = new LLMError(`${model.label} hit its output limit before finishing, so the result was not saved.`);
    e.details = [`Model: ${model.label}${model.step ? ` (step: ${model.step}, thinking: ${settings.thinking?.[model.step] || 'default'})` : ''}`, `Output limit sent: ${settings.maxOutputTokens ? settings.maxOutputTokens.toLocaleString() + ' tokens (Settings → Max output tokens)' : 'none'}`, ...usageLines(res)].join('\n');
    throw e;
  }
  return (res.choices[0].message?.content || '').trim();
}
