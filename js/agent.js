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
  fn('edit_file', 'Replace one passage in a file. old_text must match exactly one place in the file; include enough surrounding text to make it unique.', { path: str(), old_text: str(), new_text: str() }, ['path', 'old_text', 'new_text']),
  fn('delete_file', 'Delete a story/NN.md file (e.g. when sections are removed).', { path: str() }, ['path']),
  fn('search', 'Find lines containing text across all files (case-insensitive).', { query: str() }, ['query']),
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
  return { error: 'text not found; read the file and copy the passage exactly' };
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
      const c = await store.readFile(storyId, p);
      if (c == null) return `ERROR: ${p} does not exist`;
      const hit = findUnique(c, String(args.old_text ?? ''));
      if (hit.error) return `ERROR: old_text ${hit.error}`;
      await store.writeFile(storyId, p, c.slice(0, hit.start) + String(args.new_text ?? '') + c.slice(hit.end), change);
      return `OK: edited ${p}`;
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

// Run the loop until the model stops calling tools. Returns the final reply text.
// maxSteps is a round, not a hard stop: when a round runs out, the model is told to
// carry on, for up to `rounds` rounds. It stops early if a whole round changes nothing.
export async function runAgent({ settings, storyId, model, system, messages, change, temperature = 0.5, maxSteps = 16, rounds = 5, onEvent = () => {}, signal, allow = null }) {
  const convo = [{ role: 'system', content: system }, ...messages];
  let step = 0;
  for (let round = 1; round <= rounds; round++) {
    let edits = 0;
    for (let k = 0; k < maxSteps; k++, step++) {
      const res = await chat(settings, model, { messages: convo, tools: TOOLS, tool_choice: 'auto', temperature }, { signal });
      await store.addUsage(storyId, model, res.usage);
      const m = res.choices[0].message || {};
      const calls = m.tool_calls || [];
      convo.push({ role: 'assistant', content: m.content ?? null, ...(calls.length ? { tool_calls: calls } : {}) });
      if (!calls.length) return { final: (m.content || '').trim(), steps: step + 1 };
      for (const tc of calls) {
        let args = {}, out;
        try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { out = 'ERROR: arguments were not valid JSON'; }
        if (!out) {
          onEvent({ type: 'tool', name: tc.function?.name, path: args.path, query: args.query, step: step + 1 });
          out = await execTool(storyId, tc.function?.name, args, change, allow);
          if (/^(write_file|edit_file|delete_file)$/.test(tc.function?.name) && !/^ERROR/.test(out)) edits++;
        }
        convo.push({ role: 'tool', tool_call_id: tc.id, content: out });
      }
    }
    if (!edits) break; // a full round without a single change: it's stuck, not busy
    if (round < rounds) convo.push({ role: 'user', content: `You've used ${step} tool steps. Keep going from where you left off and finish everything that's left. Don't redo finished work. When it's all done, reply without calling tools.` });
  }
  return { final: '(Stopped before finishing: the agent kept working past its step budget or stopped making changes. Some of the work may be incomplete.)', steps: step, incomplete: true };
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
