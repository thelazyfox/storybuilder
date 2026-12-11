// Shared helpers for edits: path rules, word counts, passage matching, plain completions.
// (Edits no longer use a tool-calling loop; see jobEdit in workflow.js.)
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

export async function complete({ settings, storyId, model, system, messages, temperature = 0.8, signal, extra = {}, onDelta }) {
  const res = await chat(settings, model, { messages: [{ role: 'system', content: system }, ...messages], temperature, ...extra }, { signal, onDelta, tag: storyId });
  await store.addUsage(storyId, model, res.usage);
  if (res.choices[0].finish_reason === 'length') {
    const e = new LLMError(`${model.label} hit its output limit before finishing, so the result was not saved.`);
    e.details = [`Model: ${model.label}${model.step ? ` (step: ${model.step}, thinking: ${settings.thinking?.[model.step] || 'default'})` : ''}`, `Output limit sent: ${settings.maxOutputTokens ? settings.maxOutputTokens.toLocaleString() + ' tokens (Settings → Max output tokens)' : 'none'}`, ...usageLines(res)].join('\n');
    throw e;
  }
  return (res.choices[0].message?.content || '').trim();
}
