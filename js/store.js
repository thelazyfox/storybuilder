// Stories, files, change groups (undo), settings.
import * as db from './db.js';
import { DEFAULT_SYSTEM_PROMPT, OLD_DEFAULT_SYSTEM_PROMPTS, setSystemPrompt } from './prompts.js';

export const DEFAULT_SETTINGS = {
  providers: [
    { id: 'venice', name: 'Venice', baseUrl: 'https://api.venice.ai/api/v1', key: '', venice: true },
  ],
  models: [
    { key: 'venice:deepseek-v4-1-flash-1017-uncensored', provider: 'venice', id: 'deepseek-v4-1-flash-1017-uncensored', label: 'DeepSeek V4.1 Flash Uncensored', tools: 'ok', price: { in: 0.33, out: 1.32 } },
    { key: 'venice:abliteration-abliterated-model-large-v2', provider: 'venice', id: 'abliteration-abliterated-model-large-v2', label: 'Abliterated Large V2', tools: 'unknown', price: { in: 3, out: 5 } },
    { key: 'venice:qwen-3-6-plus', provider: 'venice', id: 'qwen-3-6-plus', label: 'Qwen 3.6 Plus Uncensored', tools: 'unknown', price: { in: 0.625, out: 3.75 } },
  ],
  steps: {
    ideas: 'venice:deepseek-v4-1-flash-1017-uncensored',
    outline: 'venice:deepseek-v4-1-flash-1017-uncensored',
    draft: 'venice:deepseek-v4-1-flash-1017-uncensored',
    revise: 'venice:deepseek-v4-1-flash-1017-uncensored',
    sync: 'venice:deepseek-v4-1-flash-1017-uncensored',
    notes: 'venice:deepseek-v4-1-flash-1017-uncensored',
  },
  thinking: { ideas: 'default', outline: 'default', draft: 'default', revise: 'default', sync: 'default', notes: 'default', checks: 'default', humanizer: 'default' },
  checks: {
    passes: [
      { type: 'structural', model: 'venice:deepseek-v4-1-flash-1017-uncensored' },
      { type: 'continuity', model: 'venice:deepseek-v4-1-flash-1017-uncensored' },
    ],
    repeats: 1,
    custom: '',
    maxIssues: 50,
    outlineFirst: true,
  },
  temps: { writing: 0.8, editing: 0.5, checks: 0.2 },
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  humanizer: { model: 'venice:deepseek-v4-1-flash-1017-uncensored', skill: null },
  maxOutputTokens: 64000,
  historyTurns: 8,
  lastExport: null,
};

export const STEP_NAMES = { ideas: 'Ideas', outline: 'Outline', draft: 'Draft', revise: 'Revise', sync: 'Draft story (updating a draft)', notes: 'Reader notes' };
// Thinking level per step. 'default' sends nothing, so each model uses its provider default.
export const THINKING_STEPS = { ...STEP_NAMES, checks: 'Checks', humanizer: 'Humanizer' };
export const THINKING_LEVELS = { default: "Model's default", none: 'None', low: 'Low', medium: 'Medium', high: 'High', max: 'Max' };

let settingsCache = null;
export async function getSettings() {
  if (settingsCache) return settingsCache;
  const s = await db.kvGet('settings');
  settingsCache = mergeDefaults(s);
  setSystemPrompt(settingsCache.systemPrompt);
  return settingsCache;
}
function mergeDefaults(s) {
  const d = structuredClone(DEFAULT_SETTINGS);
  if (!s) return d;
  if (s.systemPrompt == null || OLD_DEFAULT_SYSTEM_PROMPTS.includes(s.systemPrompt)) s.systemPrompt = DEFAULT_SYSTEM_PROMPT;
  return {
    ...d, ...s,
    steps: { ...d.steps, ...(s.steps || {}) },
    checks: { ...d.checks, ...(s.checks || {}) },
    temps: { ...d.temps, ...(s.temps || {}) },
    humanizer: { ...d.humanizer, ...(s.humanizer || {}) },
    thinking: { ...d.thinking, ...(s.thinking || {}) },
  };
}
export async function saveSettings(s) {
  settingsCache = s;
  setSystemPrompt(s.systemPrompt);
  await db.kvSet('settings', s);
}

export function modelByKey(settings, key) {
  return settings.models.find((m) => m.key === key) || null;
}
export function stepModel(settings, story, step) {
  const key = story?.models?.[step] || settings.steps[step];
  const m = modelByKey(settings, key) || settings.models[0] || null;
  return m && { ...m, step };
}

// ---------- stories ----------
export function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}
export async function listStories() {
  const s = await db.all('stories');
  return s.sort((a, b) => b.updated - a.updated);
}
export async function getStory(id) { return db.get('stories', id); }
export async function saveStory(story) {
  story.updated = Date.now();
  await db.put('stories', story);
  return story;
}
export async function createStory(title) {
  const story = { id: newId(), title: title || 'Untitled story', created: Date.now(), updated: Date.now(), refs: [], models: {}, syncedOutline: null, usage: { in: 0, out: 0, cost: 0 } };
  await db.put('stories', story);
  return story;
}

// ---------- files ----------
export const SECTION_RE = /^story\/(\d+)\.md$/;
export async function listFiles(storyId) {
  const f = await db.byStory('files', storyId);
  return f.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
}
export async function readFile(storyId, path) {
  return (await db.get('files', [storyId, path]))?.content ?? null;
}
export async function sectionFiles(storyId) {
  return (await listFiles(storyId)).filter((f) => SECTION_RE.test(f.path));
}
export async function fullStory(storyId) {
  const s = await sectionFiles(storyId);
  return s.map((f) => `=== ${f.path} ===\n${f.content.trim()}`).join('\n\n');
}
export async function wordCount(storyId) {
  const s = await sectionFiles(storyId);
  return s.reduce((n, f) => n + (f.content.trim() ? f.content.trim().split(/\s+/).length : 0), 0);
}

// A change group records each file's content before its first change, so the
// whole group can be undone. Every agent action runs inside one.
export function beginChange(storyId, label) {
  return { storyId, label, files: {}, ts: Date.now() };
}
async function remember(change, path) {
  if (!change || path in change.files) return;
  change.files[path] = await readFile(change.storyId, path);
}
export async function writeFile(storyId, path, content, change) {
  await remember(change, path);
  await db.put('files', { storyId, path, content, updated: Date.now() });
}
export async function deleteFile(storyId, path, change) {
  await remember(change, path);
  await db.del('files', [storyId, path]);
}
export async function commitChange(change) {
  if (!change || !Object.keys(change.files).length) return null;
  // Drop entries where nothing actually changed.
  const real = {};
  for (const [p, before] of Object.entries(change.files)) {
    const now = await readFile(change.storyId, p);
    if (now !== before) real[p] = before;
  }
  if (!Object.keys(real).length) return null;
  const snap = { storyId: change.storyId, label: change.label, ts: change.ts, files: real };
  snap.id = await db.put('snapshots', snap);
  return snap;
}
export async function history(storyId) {
  return (await db.byStory('snapshots', storyId)).sort((a, b) => b.id - a.id);
}
// Restore the story to how it was before snapshot `id` (undoing it and everything after it).
export async function undoTo(storyId, id) {
  const snaps = (await history(storyId)).filter((s) => s.id >= id);
  for (const s of snaps) { // newest first
    for (const [path, before] of Object.entries(s.files)) {
      if (before == null) await db.del('files', [storyId, path]);
      else await db.put('files', { storyId, path, content: before, updated: Date.now() });
    }
    await db.del('snapshots', s.id);
  }
  return snaps.length;
}

// ---------- chat, issues, notes, jobs ----------
export async function addChat(storyId, role, content, extra = {}) {
  return db.put('chat', { storyId, role, content, ts: Date.now(), ...extra });
}
export async function chatLog(storyId) {
  return (await db.byStory('chat', storyId)).sort((a, b) => a.id - b.id);
}
export async function clearChat(storyId) {
  for (const c of await db.byStory('chat', storyId)) await db.del('chat', c.id);
}
export async function issues(storyId) {
  return (await db.byStory('issues', storyId)).sort((a, b) => a.id - b.id);
}
export async function saveIssue(i) { return db.put('issues', i); }
export async function notes(storyId) {
  return (await db.byStory('notes', storyId)).sort((a, b) => a.id - b.id);
}
export async function saveNote(n) { return db.put('notes', n); }
export async function deleteNote(id) { return db.del('notes', id); }
export async function getJob(storyId) { return db.get('jobs', storyId); }
export async function saveJob(job) { return db.put('jobs', job); }
export async function clearJob(storyId) { return db.del('jobs', storyId); }

export async function addUsage(storyId, model, usage) {
  if (!usage) return;
  const story = await getStory(storyId);
  if (!story) return;
  const i = usage.prompt_tokens || 0, o = usage.completion_tokens || 0;
  const cost = model?.price ? (i * model.price.in + o * model.price.out) / 1e6 : 0;
  story.usage = story.usage || { in: 0, out: 0, cost: 0 };
  story.usage.in += i; story.usage.out += o; story.usage.cost += cost;
  await db.put('stories', story); // don't bump `updated` for usage
}
