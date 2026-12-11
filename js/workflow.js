// The story workflow: ideas → brief → outline → draft → checks → read → revise/sync.
import * as store from './store.js';
import { P, context, fileBlock, parseOutline, sectionPath, planOf, ISSUE_SCHEMA, OUTLINE_CHECK_SCHEMA, EDIT_SCHEMA, humanizePrompt, EDITS_SCHEMA, fileLabel } from './prompts.js';
import { complete, findUnique, PATH_RE, shrinks, words } from './agent.js';
import { chat, parseJSONLoose, readJSONList } from './llm.js';
import * as db from './db.js';

// ---------- status events and per-story run state ----------
const listeners = new Set();
export function onStatus(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function status(storyId, text, extra = {}) { for (const fn of listeners) fn({ storyId, text, ...extra }); }

const running = new Map(); // storyId -> AbortController
export function isRunning(storyId) { return running.has(storyId); }
export async function stop(storyId) {
  // A job the author stops stays paused until they resume it; it is not auto-resumed.
  const job = await store.getJob(storyId);
  if (job) await store.saveJob({ ...job, stopped: true });
  running.get(storyId)?.abort();
}

// Keep the screen awake while anything runs; the browser drops the lock whenever
// the app is hidden, so take it again when the app comes back.
let wake = null;
async function holdWake() {
  if (!running.size || wake || document.visibilityState !== 'visible') return;
  try { wake = await navigator.wakeLock?.request('screen'); wake?.addEventListener('release', () => { wake = null; }); } catch { wake = null; }
}
function dropWake() { if (!running.size && wake) { wake.release().catch(() => {}); wake = null; } }

// Resume interrupted jobs (for example after the screen turned off) when the app is visible again.
export async function resumeInterrupted() {
  if (document.visibilityState !== 'visible') return [];
  const resumed = [];
  for (const job of await (await import('./db.js')).all('jobs')) {
    if (job.stopped || running.has(job.storyId)) continue;
    resumed.push(job.storyId);
    runJob(job.storyId).catch(() => {});
  }
  return resumed;
}
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { holdWake(); setTimeout(() => resumeInterrupted(), 1500); } });

async function guard(storyId, fn) {
  if (running.has(storyId)) throw new Error('Something is already running for this story.');
  const ac = new AbortController();
  running.set(storyId, ac);
  status(storyId, 'Working…', { busy: true });
  holdWake();
  try { return await fn(ac.signal); }
  catch (e) {
    if (e.name === 'AbortError') { status(storyId, 'Stopped.', { busy: false }); return; }
    status(storyId, e.message, { busy: false, error: true, details: e.details || null });
    e.shownInStatus = true;
    throw e;
  } finally {
    running.delete(storyId);
    dropWake();
    status(storyId, '', { busy: false, done: true });
  }
}

// ---------- context ----------
export async function load(storyId) {
  const story = await store.getStory(storyId);
  const [brief, outline, notes, characters] = await Promise.all(['brief.md', 'outline.md', 'notes.md', 'characters.md'].map((p) => store.readFile(storyId, p)));
  const sections = await store.sectionFiles(storyId);
  statusOutline = outline;
  return { story, brief, outline, notes, characters, plan: planOf(outline, characters), sections, storyText: await store.fullStory(storyId) };
}
async function refsFor(story) {
  const out = [];
  for (const id of story.refs || []) {
    const r = await store.getStory(id);
    if (!r) continue;
    const text = (await store.fullStory(id)) || (await store.readFile(id, 'brief.md')) || '';
    if (text) out.push({ title: r.title, text });
  }
  return out;
}
export function phaseOf(c) {
  if (!c.brief) return 'ideas';
  if (!c.outline) return 'outline';
  if (!c.sections.length) return 'outline';
  return 'revise';
}
// Draft story is available when there's an outline and the prose wasn't drafted from it.
export function needsDraft(c) {
  if (!c.outline?.trim()) return false;
  if (!c.sections.length) return true;
  return c.story.syncedOutline == null || c.story.syncedOutline.trim() !== c.plan;
}
export function outOfSync(c) {
  return !!(c.sections.length && c.story.syncedOutline != null && c.outline != null && c.story.syncedOutline.trim() !== c.plan);
}
async function recentTurns(storyId, settings) {
  const log = await store.chatLog(storyId);
  return log.filter((m) => m.role === 'user' || m.role === 'assistant')
    .slice(-settings.historyTurns).map((m) => ({ role: m.role, content: m.content }));
}

// ---------- chat ----------
export async function send(storyId, text) {
  const settings = await store.getSettings();
  await store.addChat(storyId, 'user', text);
  const r = await guard(storyId, async (signal) => {
    const c = await load(storyId);
    const phase = phaseOf(c);
    const turns = await recentTurns(storyId, settings);
    let reply;
    if (phase === 'ideas') {
      const model = store.stepModel(settings, c.story, 'ideas');
      status(storyId, 'Thinking…', { busy: true });
      const refs = await refsFor(c.story);
      reply = await complete({ settings, storyId, model, signal, temperature: settings.temps.writing,
        onDelta: (t) => status(storyId, `Replying · ${words(t).toLocaleString()} words`, { busy: true }),
        system: P.ideas(context({ notes: c.notes, refs })), messages: turns });
    } else {
      await store.saveJob({ storyId, type: 'edit', source: 'chat' });
      return 'job';
    }
    await store.addChat(storyId, 'assistant', reply);
    return reply;
  });
  return r === 'job' ? runJob(storyId) : r;
}
let statusOutline = null; // set while an agent runs, for readable status text
// ---------- ideas → brief → outline ----------
export async function lockIdea(storyId) {
  const settings = await store.getSettings();
  return guard(storyId, async (signal) => {
    const c = await load(storyId);
    const model = store.stepModel(settings, c.story, 'ideas');
    const log = (await store.chatLog(storyId)).filter((m) => m.role === 'user' || m.role === 'assistant').slice(-40)
      .map((m) => ({ role: m.role, content: m.content }));
    if (!log.length) throw new Error('Talk through an idea first.');
    status(storyId, 'Writing the brief…', { busy: true });
    const brief = await complete({ settings, storyId, model, signal, temperature: 0.4,
      onDelta: (t) => status(storyId, `Writing the brief · ${words(t).toLocaleString()} words`, { busy: true }),
      system: P.lockBrief() + (c.notes ? '\n\n' + context({ notes: c.notes }) : ''),
      messages: [...log, { role: 'user', content: 'Write brief.md for the idea we settled on.' }] });
    const change = store.beginChange(storyId, 'Lock idea');
    await store.writeFile(storyId, 'brief.md', stripFence(brief), change);
    await store.commitChange(change);
    await store.addChat(storyId, 'system', 'Idea locked. Brief saved.');
  });
}

export async function draftOutline(storyId) {
  const settings = await store.getSettings();
  return guard(storyId, async (signal) => {
    let c = await load(storyId);
    const model = store.stepModel(settings, c.story, 'outline');
    const change = store.beginChange(storyId, 'Draft characters and outline');
    try {
      if (!c.characters?.trim()) {
        status(storyId, 'Drafting the characters…', { busy: true });
        const chars = await complete({ settings, storyId, model, signal, temperature: 0.7,
          onDelta: (t) => status(storyId, `Drafting the characters · ${words(t).toLocaleString()} words`, { busy: true }),
          system: P.charactersDraft() + '\n\n' + context({ notes: c.notes, brief: c.brief }),
          messages: [{ role: 'user', content: 'Write the characters.' }] });
        await store.writeFile(storyId, 'characters.md', stripFence(chars), change);
        c = await load(storyId);
      }
      status(storyId, 'Drafting the outline…', { busy: true });
      const outline = await complete({ settings, storyId, model, signal, temperature: 0.7,
        onDelta: (t) => status(storyId, `Drafting the outline · ${words(t).toLocaleString()} words`, { busy: true }),
        system: P.outlineDraft() + '\n\n' + context({ notes: c.notes, brief: c.brief, characters: c.characters }),
        messages: [{ role: 'user', content: 'Write the outline.' }] });
      await store.writeFile(storyId, 'outline.md', stripFence(outline), change);
    } finally { await store.commitChange(change); }
    await store.addChat(storyId, 'system', 'Characters and outline drafted. Give feedback in chat, or leave notes on the Outline tab.');
  });
}

// ---------- jobs (resumable) ----------
export async function draftStory(storyId) {
  const c = await load(storyId);
  const sections = parseOutline(c.outline);
  if (!sections.length) throw new Error('The outline has no "## " sections to draft.');
  await store.saveJob({ storyId, type: 'draft', sections, i: 0, outline: c.plan, then: 'checks' });
  return runJob(storyId);
}
export async function runChecks(storyId) {
  const settings = await store.getSettings();
  const passes = [];
  for (let r = 0; r < Math.max(1, settings.checks.repeats); r++) for (const p of settings.checks.passes) passes.push(p);
  if (!passes.length) throw new Error('No check passes configured. Add some in Settings.');
  await store.saveJob({ storyId, type: 'checks', passes, i: 0, fixed: 0, flagged: 0 });
  return runJob(storyId);
}
export async function checkOutline(storyId) {
  const c = await load(storyId);
  if (!c.outline?.trim()) throw new Error('There is no outline to check yet.');
  const settings = await store.getSettings();
  if (!settings.checks.passes.length && !settings.models.length) throw new Error('No model configured.');
  await store.saveJob({ storyId, type: 'outlineCheck', passes: settings.checks.passes.length ? settings.checks.passes : [{ type: 'structural', model: settings.models[0].key }], force: true });
  return runJob(storyId);
}
export async function runHumanizer(storyId) {
  if (!(await store.sectionFiles(storyId)).length) throw new Error('There is no prose to humanize yet.');
  await store.saveJob({ storyId, type: 'humanize', i: 0, fixed: 0, held: 0 });
  return runJob(storyId);
}
export async function syncDraft(storyId) {
  await store.saveJob({ storyId, type: 'sync', then: 'checks' });
  return runJob(storyId);
}
export async function resolvePending(storyId) {
  if (!(await store.issues(storyId)).some((i) => i.status === 'pending')) throw new Error('No issues have notes yet.');
  await store.saveJob({ storyId, type: 'issues' });
  return runJob(storyId);
}
const noteScope = (n) => (['outline.md', 'characters.md'].includes(n.file) ? 'outline' : 'story');
export async function sendNotes(storyId, scope = 'story') {
  if (!(await store.notes(storyId)).some((n) => noteScope(n) === scope)) throw new Error('No notes to send.');
  await store.saveJob({ storyId, type: 'notes', scope, then: scope === 'story' ? 'checks' : null });
  return runJob(storyId);
}

export async function runJob(storyId) {
  const settings = await store.getSettings();
  return guard(storyId, async (signal) => {
    let job = await store.getJob(storyId);
    if (job?.stopped) { delete job.stopped; await store.saveJob(job); }
    while (job) {
      if (job.type === 'draft') await jobDraft(settings, job, signal);
      else if (job.type === 'checks') await jobChecks(settings, job, signal);
      else if (['edit', 'sync', 'notes', 'issues'].includes(job.type)) { if (await jobEdit(settings, job, signal) === 'stop') job.then = null; }
      else if (job.type === 'humanize') await jobHumanize(settings, job, signal);
      else if (job.type === 'outlineCheck') await outlineCheck(settings, job, signal);
      // Older saved jobs may still say 'humanize'; the humanizer only runs on demand now.
      if ((job.then === 'checks' || job.then === 'humanize') && settings.checks.passes.length) {
        const passes = [];
        for (let r = 0; r < Math.max(1, settings.checks.repeats); r++) for (const p of settings.checks.passes) passes.push(p);
        job = { storyId, type: 'checks', passes, i: 0, fixed: 0, flagged: 0 };
        await store.saveJob(job);
      } else { await store.clearJob(storyId); job = null; }
    }
  });
}

async function jobDraft(settings, job, signal) {
  const { storyId, sections } = job;
  const story = await store.getStory(storyId);
  const model = store.stepModel(settings, story, 'draft');
  if (job.i === 0) { // clear prose beyond the new section count
    const change = store.beginChange(storyId, 'Clear old draft');
    for (const f of await store.sectionFiles(storyId)) {
      const n = +f.path.match(/\d+/)[0];
      if (n > sections.length) await store.deleteFile(storyId, f.path, change);
    }
    await store.commitChange(change);
  }
  for (; job.i < sections.length; job.i++) {
    const s = sections[job.i];
    status(storyId, `Drafting section ${s.n} of ${sections.length}: ${s.title}`, { busy: true, progress: [job.i, sections.length] });
    const c = await load(storyId);
    const sofar = (await store.sectionFiles(storyId)).filter((f) => +f.path.match(/\d+/)[0] < s.n)
      .map((f) => `=== ${f.path} ===\n${f.content.trim()}`).join('\n\n');
    const label = `Drafting section ${s.n} of ${sections.length}: ${s.title}`;
    const prose = await complete({ settings, storyId, model, signal, temperature: settings.temps.writing,
      onDelta: (t) => status(storyId, `${label} · ${words(t).toLocaleString()} words`, { busy: true, progress: [job.i, sections.length] }),
      system: P.draftSection(s.n, s.title, sections.length) + '\n\n' + context({ notes: c.notes, brief: c.brief, characters: c.characters, outline: c.outline, story: sofar }),
      messages: [{ role: 'user', content: `Write section ${s.n}: ${s.title}` }] });
    const change = store.beginChange(storyId, `Draft section ${s.n}`);
    await store.writeFile(storyId, sectionPath(s.n), cleanProse(prose), change);
    await store.commitChange(change);
    await store.saveJob({ ...job, i: job.i + 1 });
  }
  story.syncedOutline = job.outline;
  await store.saveStory(story);
  await store.addChat(storyId, 'system', `Drafted ${sections.length} sections.`);
}

// ---------- edits: one request ----------
// Every edit (chat, notes, outline notes, issue directions, updating the draft to the
// outline) is one request with everything in front of the model. It answers with all its
// changes in one JSON object (new outline/characters, a renumbering map if parts were added
// or removed, prose edits and whole-part rewrites) and the app applies them. Edits whose
// text doesn't match go back once, together, with the closest passage; anything still
// unapplied is reported in chat.
const EDIT_STEP = { notes: 'notes', issues: 'notes', sync: 'sync', outlineNotes: 'outline' };

async function jobEdit(settings, job, signal) {
  const { storyId } = job;
  let c = await load(storyId);
  if (job.v !== 3) job = await startEdit(settings, job, c);
  if (!job) return;
  const model = store.stepModel(settings, c.story, job.step);
  const hasProse = c.sections.length > 0;
  const prose = job.proseAllowed && hasProse;
  const sysText = P.edit({ source: job.source, planLocked: !!job.planLocked, proseAllowed: !!job.proseAllowed, hasProse })
    + '\n\nCurrent files:\n' + context({ notes: c.notes, brief: c.brief, characters: c.characters, outline: c.outline, story: job.withStory && hasProse ? c.storyText : null })
    + (prose && job.oldPlan && job.oldPlan.trim() !== c.plan ? `\n\nThe plan the prose was written from:\n<old_plan>\n${job.oldPlan}\n</old_plan>` : '');
  const messages = [{ role: 'system', content: sysText }, ...(job.messages || []), { role: 'user', content: job.request }];
  const body = { messages, temperature: settings.temps.editing };
  const j = await ask(settings, model, storyId, body, 'edits', EDIT_SCHEMA, signal, 'Working on it', 'Edit');
  const change = store.beginChange(storyId, job.label);
  const failed = [];
  let reply = j.reply || '';
  try {
    if (!job.planLocked) {
      if (j.outline?.trim() && j.outline.trim() !== (c.outline || '').trim()) await store.writeFile(storyId, 'outline.md', j.outline.trim() + '\n', change);
      if (j.characters?.trim() && j.characters.trim() !== (c.characters || '').trim()) await store.writeFile(storyId, 'characters.md', j.characters.trim() + '\n', change);
      failed.push(...await applyEdits(storyId, (j.plan_edits || []).filter((e) => !(e.file === 'outline.md' && j.outline?.trim()) && !(e.file === 'characters.md' && j.characters?.trim())), change));
    }
    if (prose) {
      // Renumber first so edits and rewrites (in new part numbers) land on the right files.
      const map = Array.isArray(j.part_map) ? j.part_map.map(Number) : [];
      if (map.length) await renumberParts(storyId, map, change);
      const rewrites = new Map((j.rewrites || []).filter((r) => r && +r.part > 0 && r.text?.trim()).map((r) => [+r.part, r.text]));
      for (const [n, t] of rewrites) await store.writeFile(storyId, sectionPath(n), cleanProse(t), change);
      failed.push(...await applyEdits(storyId, (j.edits || []).filter((e) => !rewrites.has(+e.part)), change));
    }
    if (failed.length) {
      // One retry for everything that didn't match, plan and prose together.
      const list = [];
      for (const [i, e] of failed.entries()) {
        const path = e.file || sectionPath(+e.part);
        list.push(`${i + 1}. ${e.file ? 'plan_edits, file ' + e.file : 'edits, part ' + e.part}: old_text "${e.old_text}" (${e.error})${closestPara((await store.readFile(storyId, path)) || '', e.old_text)}\n   new_text: "${e.new_text}"`);
      }
      const j2 = await ask(settings, model, storyId, { ...body, messages: [...messages, { role: 'assistant', content: JSON.stringify(j) }, { role: 'user', content: `Everything else was applied, but these edits didn't match the text:\n${list.join('\n')}\n\nReturn corrected versions of only these edits (in plan_edits or edits, as before), with old_text copied exactly from the passage shown. Everything else stays empty.` }] },
        'edits', EDIT_SCHEMA, signal, 'Fixing edits that didn\'t match', 'Edit (retry)');
      failed.length = 0;
      if (!job.planLocked) failed.push(...await applyEdits(storyId, j2.plan_edits || [], change));
      if (prose) failed.push(...await applyEdits(storyId, j2.edits || [], change));
    }
  } finally { await report(storyId, await store.commitChange(change)); }
  await finishEdit(settings, { ...job, reply, failed });
  return failed.length ? 'stop' : undefined;
}

async function applyEdits(storyId, edits, change) {
  const bad = [];
  const byPart = new Map();
  const keyOf = (e) => (e.file ? (['outline.md', 'characters.md'].includes(e.file) ? e.file : null) : +e.part > 0 ? sectionPath(+e.part) : null);
  for (const e of edits) {
    const k = e && e.old_text ? keyOf(e) : null;
    if (k) (byPart.get(k) || byPart.set(k, []).get(k)).push(e);
    else if (e?.old_text) bad.push({ ...e, error: 'unknown file or part' });
  }
  for (const [path, list] of byPart) {
    const cur = await store.readFile(storyId, path);
    if (cur == null) { bad.push(...list.map((e) => ({ ...e, error: "that file doesn't exist" }))); continue; }
    let text = cur;
    for (const e of list) {
      const hit = findUnique(text, e.old_text);
      if (hit.error) { bad.push({ ...e, error: hit.error }); continue; }
      text = text.slice(0, hit.start) + (e.new_text ?? '') + text.slice(hit.end);
    }
    if (text !== cur) await store.writeFile(storyId, path, text, change);
  }
  return bad;
}

// Build the edit job's request from its source. Returns null if there's nothing to do.
async function startEdit(settings, job, c) {
  const { storyId } = job;
  const src = job.source || (job.type === 'notes' ? (job.scope === 'outline' ? 'outlineNotes' : 'notes') : job.type);
  const base = { storyId, type: 'edit', then: job.then ?? null, v: 3, source: src, oldPlan: c.story.syncedOutline ?? c.plan, step: EDIT_STEP[src] || (c.sections.length ? 'revise' : 'outline') };
  let out;
  if (src === 'chat') {
    const issue = c.story.activeIssue ? (await store.issues(storyId)).find((i) => i.id === c.story.activeIssue) : null;
    const turns = await recentTurns(storyId, settings);
    const last = turns.pop();
    out = { ...base, label: issue ? 'Issue: ' + issue.problem.slice(0, 50) : 'Chat: ' + (last?.content || '').slice(0, 50), messages: turns, withStory: true, proseAllowed: true,
      request: (last?.content || '') + (issue ? `\n\n(We're discussing this issue: ${issue.file ? fileLabel(issue.file, c.outline) : 'whole story'}${issue.quote ? `, passage "${issue.quote}"` : ''}: ${issue.problem})` : '') };
  } else if (src === 'notes' || src === 'outlineNotes') {
    const scope = src === 'notes' ? 'story' : 'outline';
    const notes = (await store.notes(storyId)).filter((n) => noteScope(n) === scope);
    if (!notes.length) return null;
    const shown = notes.map((n, i) => `${i + 1}. ${fileLabel(n.file, c.outline)}, on "${n.quote}":\n   ${n.note}`).join('\n');
    await store.addChat(storyId, 'user', (scope === 'story' ? 'Reader notes:\n' : 'Outline notes:\n') + shown);
    out = { ...base, label: `${scope === 'story' ? 'Notes' : 'Outline notes'} (${notes.length})`, noteIds: notes.map((n) => n.id), withStory: scope === 'story', proseAllowed: scope === 'story',
      request: (scope === 'story' ? 'My notes from reading the story' : 'My notes on the outline') + ':\n' + notes.map((n, i) => `${i + 1}. In ${n.file}, on the passage "${n.quote}":\n   ${n.note}`).join('\n') };
  } else if (src === 'issues') {
    const pend = (await store.issues(storyId)).filter((i) => i.status === 'pending');
    if (!pend.length) return null;
    await store.addChat(storyId, 'user', 'Resolve these issues:\n' + pend.map((i, n) => `${n + 1}. ${i.file ? fileLabel(i.file, c.outline) : 'Whole story'}: ${i.problem}\n   → ${i.note}`).join('\n'));
    out = { ...base, label: `Issues (${pend.length})`, issueIds: pend.map((i) => i.id), withStory: true, proseAllowed: true,
      request: 'Issues and my directions:\n' + pend.map((i, n) => `${n + 1}. [${i.type}] ${i.file || 'whole story'}${i.quote ? `, on the passage "${i.quote}"` : ''}:\n   Issue: ${i.problem}\n   My direction: ${i.note}`).join('\n') };
  } else if (src === 'sync') {
    out = { ...base, label: 'Update draft to outline', withStory: true, proseAllowed: true, planLocked: true,
      request: c.story.syncedOutline != null && c.story.syncedOutline.trim() !== c.plan
        ? 'Update the story to match the current plan (compare it with the plan the prose was written from).'
        : "The draft has no record of which plan it was written from. Compare the story with the current plan and fix any place where the prose doesn't follow it." };
  } else return null;
  await store.saveJob(out);
  return out;
}

// Apply a part map: move prose files to their new part numbers, empty files for new
// parts (the model rewrites them), delete parts that were removed.
async function renumberParts(storyId, map, change) {
  const c = await load(storyId);
  const n = parseOutline(c.outline).length;
  const old = {};
  for (const f of c.sections) old[+f.path.match(/\d+/)[0]] = f.content;
  if (map.length !== n || map.some((x) => x < 0 || (x > 0 && old[x] == null))) {
    await store.addChat(storyId, 'system', `The renumbering the model sent didn't fit the outline (${map.length} entries for ${n} parts), so the prose files kept their numbers.`);
    return;
  }
  for (let i = 0; i < n; i++) {
    const want = map[i] ? old[map[i]] : '';
    if (old[i + 1] !== want) await store.writeFile(storyId, sectionPath(i + 1), want, change);
  }
  for (const k of Object.keys(old).map(Number)) if (k > n) await store.deleteFile(storyId, sectionPath(k), change);
}

function closestPara(text, needle) {
  const want = new Set(String(needle || '').toLowerCase().match(/[a-z']+/g) || []);
  let best = null, score = 0;
  for (const para of text.split(/\n+/)) {
    const w = para.toLowerCase().match(/[a-z']+/g) || [];
    const sc = w.filter((x) => want.has(x)).length / Math.max(want.size, 1);
    if (sc > score) { score = sc; best = para; }
  }
  return best && score >= 0.4 ? `\n   Closest passage in the part: "${best}"` : '';
}

async function finishEdit(settings, job) {
  const { storyId } = job;
  const c = await load(storyId);
  if (job.reply) await store.addChat(storyId, 'assistant', job.reply);
  const ok = !job.failed.length;
  if (!ok) {
    await store.addChat(storyId, 'system', `${job.failed.length} edit${job.failed.length === 1 ? '' : 's'} couldn't be applied because the text didn't match:\n` +
      job.failed.map((f) => `- ${fileLabel(f.file || sectionPath(f.part), c.outline)}: "${f.old_text.slice(0, 120)}" → "${String(f.new_text || '').slice(0, 200)}"`).join('\n') +
      (job.noteIds ? '\nThe notes are kept; send them again to finish.' : job.issueIds ? '\nThe issues stay in Pending; resolve them again to finish.' : ''));
  }
  // The prose now follows the plan if this run reconciled it (notes, issues, sync).
  if (ok && c.sections.length && ['notes', 'issues', 'sync'].includes(job.source)) {
    const story = await store.getStory(storyId);
    story.syncedOutline = c.plan;
    await store.saveStory(story);
  }
  if (ok && job.noteIds) for (const id of job.noteIds) await store.deleteNote(id);
  if (ok && job.issueIds) for (const id of job.issueIds) {
    const i = await db.get('issues', id);
    if (i && i.status === 'pending') await store.saveIssue({ ...i, status: 'fixed', resolvedTs: Date.now() });
  }
}

// A JSON request with a live timer in the status line.
async function ask(settings, model, storyId, body, key, schema, signal, label, who) {
  let got = 0, thinking = false;
  const t0 = Date.now();
  const tick = () => label && status(storyId, `${label} (${model.label}) · ${Math.round((Date.now() - t0) / 1000)}s${got ? ` · ${Math.round(got / 4).toLocaleString()} tokens` : thinking ? ' · thinking' : ''}`, { busy: true });
  const timer = label ? setInterval(tick, 1000) : null; tick();
  try { return await structured(settings, model, storyId, body, key, schema, signal, (t, th) => { got = t.length; thinking = !!th && !t; }, who); }
  finally { if (timer) clearInterval(timer); }
}

// ---------- humanizer ----------
let bundledSkill = null;
export async function bundledHumanizer() {
  if (bundledSkill) return bundledSkill;
  const r = await fetch(new URL('../skills/humanizer/FICTION.md', import.meta.url));
  if (!r.ok) throw new Error("Couldn't load the Humanizer skill.");
  return (bundledSkill = await r.text());
}
async function humanizerSkill(settings) {
  return settings.humanizer.skill?.trim() ? settings.humanizer.skill : bundledHumanizer();
}
// Parts are independent here, so several run at once, each with only its own text
// plus the outline and characters for context.
async function jobHumanize(settings, job, signal) {
  const { storyId } = job;
  const skill = await humanizerSkill(settings);
  const model = { ...(store.modelByKey(settings, settings.humanizer.model) || settings.models[0]), step: 'humanizer' };
  const files = await store.sectionFiles(storyId);
  const c = await load(storyId);
  job.done = job.done || [];
  const todo = files.filter((f) => !job.done.includes(f.path));
  let active = 0;
  const tick = () => status(storyId, `Humanizer: ${job.done.length} of ${files.length} parts done (${model.label})`, { busy: true, progress: [job.done.length, files.length] });
  tick();
  const one = async (f) => {
    const path = f.path;
    const base = { messages: [{ role: 'system', content: humanizePrompt(skill, path) },
      { role: 'user', content: context({ notes: c.notes, characters: c.characters, outline: c.outline }) + `\n\n${fileBlock(path, f.content)}\n\nEdit only ${path}.` }], temperature: settings.temps.editing };
    let res;
    try { res = await chat(settings, model, { ...base, response_format: { type: 'json_schema', json_schema: { name: 'edits', strict: true, schema: EDITS_SCHEMA } } }, { signal }); }
    catch (e) { if (e.status !== 400) throw e; res = await chat(settings, model, { ...base, response_format: { type: 'json_object' } }, { signal }); }
    await store.addUsage(storyId, model, res.usage);
    const j = readJSONList(res, 'edits', `Humanizer (${model.label}), ${fileLabel(path, c.outline)}`);
    const change = store.beginChange(storyId, `Humanizer: ${path}`);
    for (const ed of j.edits) {
      if (!ed?.quote || ed.replacement == null || ed.quote === ed.replacement) continue;
      const text = await store.readFile(storyId, path);
      const hit = findUnique(text, ed.quote);
      if (hit.error) continue; // stale or misquoted: skip quietly
      const rec = { storyId, file: path, quote: ed.quote, type: 'humanizer', model: model.label, ts: Date.now(), fp: fingerprint(path, ed.quote) };
      // Trimming padding is allowed; a big cut to a long passage is held for the author.
      if (shrinks(ed.quote, ed.replacement, { minWords: 30, ratio: 0.6 })) {
        await store.saveIssue({ ...rec, status: 'open', problem: `The Humanizer suggested a much shorter version, so it was held for you. Suggested: "${ed.replacement}"` });
        job.held++;
        continue;
      }
      await store.writeFile(storyId, path, text.slice(0, hit.start) + ed.replacement + text.slice(hit.end), change);
      await store.saveIssue({ ...rec, status: 'fixed', problem: 'Reworded to remove AI-writing patterns.', replacement: ed.replacement });
      job.fixed++;
    }
    const snap = await store.commitChange(change);
    if (snap) await report(storyId, snap);
    job.done.push(path);
    await store.saveJob({ ...job });
    tick();
  };
  // Run up to 4 parts at a time.
  const queue = [...todo];
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) { active++; try { await one(queue.shift()); } finally { active--; } }
  });
  await Promise.all(workers);
  await store.addChat(storyId, 'system', `Humanizer done: ${job.fixed} passage${job.fixed === 1 ? '' : 's'} reworded${job.held ? `, ${job.held} held for you (they would have cut text)` : ''}.`);
}

// ---------- lining up prose parts with outline sections ----------
// The model only says where each outline section's prose begins; the app cuts the
// existing prose at those points, so the text itself never changes.
export function partsMismatch(c) {
  const n = parseOutline(c.outline).length;
  return !!(n && c.sections.length && n !== c.sections.length);
}
const ALIGN_SCHEMA = { type: 'object', additionalProperties: false, required: ['parts'], properties: { parts: { type: 'array', items: {
  type: 'object', additionalProperties: false, required: ['section', 'start'], properties: { section: { type: 'integer' }, start: { type: 'string' } } } } } };

export async function alignParts(storyId) {
  const settings = await store.getSettings();
  return guard(storyId, async (signal) => {
    const c = await load(storyId);
    const secs = parseOutline(c.outline);
    if (!secs.length) throw new Error('The outline has no "## N." sections to line up with.');
    const prose = c.sections.map((f) => f.content.trim()).join('\n\n');
    const model = store.stepModel(settings, c.story, 'outline');
    status(storyId, `Finding where each of the ${secs.length} outline sections starts in the prose…`, { busy: true });
    const system = `You are lining up a story's prose with its outline. The outline has ${secs.length} sections. For each section, give the first 8 to 12 words of the prose where that section begins, copied exactly from the prose, character for character. Sections must start in order. Section 1 starts at the very beginning of the prose. If a section has no prose at all, use an empty string for its start. Reply only with JSON: {"parts":[{"section":1,"start":"..."}, ...]}`;
    const user = `<outline>\n${c.outline}\n</outline>\n\n<prose>\n${prose}\n</prose>`;
    const base = { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], temperature: 0 };
    let res;
    try { res = await chat(settings, model, { ...base, response_format: { type: 'json_schema', json_schema: { name: 'parts', strict: true, schema: ALIGN_SCHEMA } } }, { signal }); }
    catch (e) { if (e.status !== 400) throw e; res = await chat(settings, model, { ...base, response_format: { type: 'json_object' } }, { signal }); }
    await store.addUsage(storyId, model, res.usage);
    const j = readJSONList(res, 'parts', `Line up parts (${model.label})`);
    const starts = secs.map((s) => (j.parts.find((p) => p.section === s.n)?.start || '').trim());
    // Locate each start in order, then cut.
    const cuts = [0];
    let from = 0;
    for (let i = 1; i < starts.length; i++) {
      if (!starts[i]) { cuts.push(null); continue; }
      const hit = findFrom(prose, starts[i], from);
      if (hit < 0) throw new Error(`Couldn't find where section ${i + 1} ("${secs[i].title}") begins. Nothing was changed.`);
      cuts.push(hit); from = hit;
    }
    const parts = [];
    for (let i = 0; i < secs.length; i++) {
      if (cuts[i] == null) { parts.push(''); continue; }
      let next = prose.length;
      for (let k = i + 1; k < cuts.length; k++) if (cuts[k] != null) { next = cuts[k]; break; }
      parts.push(prose.slice(cuts[i], next).trim());
    }
    const norm = (t) => t.replace(/\s+/g, ' ').trim();
    if (norm(parts.filter(Boolean).join(' ')) !== norm(prose)) throw new Error('The split would have changed the text, so nothing was changed.');
    const change = store.beginChange(storyId, 'Line up parts with the outline');
    for (const f of c.sections) await store.deleteFile(storyId, f.path, change);
    for (let i = 0; i < parts.length; i++) await store.writeFile(storyId, sectionPath(i + 1), parts[i] ? parts[i] + '\n' : '', change);
    const snap = await store.commitChange(change);
    const empty = parts.map((p, i) => (p ? null : i + 1)).filter(Boolean);
    await store.addChat(storyId, 'system', `Lined up the prose with the outline's ${secs.length} sections. The text itself is unchanged.` + (empty.length ? ` Section${empty.length > 1 ? 's' : ''} ${empty.join(', ')} had no prose.` : ''));
    await report(storyId, snap);
  });
}
function findFrom(text, phrase, from) {
  const pat = phrase.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/["“”]/g, '["“”]').replace(/['‘’]/g, "['‘’]").replace(/[-–—]/g, '[-–—]')).join('\\s+');
  const re = new RegExp(pat, 'g');
  re.lastIndex = from;
  const m = re.exec(text);
  return m ? m.index : -1;
}

// ---------- checks ----------
export function fingerprint(file, quote) {
  return file + '|' + (quote || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 120);
}

// Structural review of the plan before the prose checks. Returns false (and reports)
// if the outline has problems, so the prose checks don't run on a broken plan.
async function outlineCheck(settings, job, signal) {
  const { storyId } = job;
  const c = await load(storyId);
  if (!c.outline.trim()) return true;
  // Skip when this exact plan already passed.
  if (!job.force && c.story.outlineCheckedOk === c.plan) return true;
  const pass = job.passes.find((p) => p.type === 'structural') || job.passes[0];
  const model = { ...(store.modelByKey(settings, pass.model) || settings.models[0]), step: 'checks' };
  const existing = await store.issues(storyId);
  const ignored = existing.filter((i) => i.status === 'ignored' && i.file === 'outline.md');
  let got = 0, thinking = false;
  const t0 = Date.now();
  const tick = () => status(storyId, `Checking the outline's structure (${model.label}) · ${Math.round((Date.now() - t0) / 1000)}s${got ? ` · ${Math.round(got / 4)} tokens` : thinking ? ' · thinking' : ''}`, { busy: true });
  const timer = setInterval(tick, 1000); tick();
  let j;
  try {
    j = await structured(settings, model, storyId, {
      messages: [{ role: 'system', content: P.checkOutline(ignored, settings.checks.maxIssues || 50) },
        { role: 'user', content: context({ notes: c.notes, brief: c.brief, characters: c.characters, outline: c.outline }) }],
      temperature: settings.temps.checks }, 'problems', OUTLINE_CHECK_SCHEMA, signal, (t, th) => { got = t.length; thinking = !!th && !t; }, 'Outline check');
  } finally { clearInterval(timer); }
  const problems = j.problems.filter((p) => p && p.problem);
  const story = await store.getStory(storyId);
  if (!problems.length) {
    story.outlineCheckedOk = c.plan; await store.saveStory(story);
    await store.addChat(storyId, 'system', job.force ? 'Outline check: no structural problems.' : 'Outline check: no structural problems. Checking the prose…');
    return true;
  }
  const known = new Set(existing.map((i) => i.fp));
  let added = 0;
  for (const p of problems) {
    const text = p.where ? `${p.where}: ${p.problem}` : p.problem;
    const fp = 'outline|' + fingerprint('outline.md', p.problem);
    if (known.has(fp)) continue;
    known.add(fp);
    await store.saveIssue({ storyId, file: 'outline.md', quote: '', problem: text, type: 'outline structure', model: model.label, ts: Date.now(), fp, status: 'open' });
    added++;
  }
  await store.addChat(storyId, 'system', `Outline check found ${problems.length} structural problem${problems.length === 1 ? '' : 's'} in the plan${added < problems.length ? ` (${problems.length - added} already in Issues)` : ''}${job.force ? '' : ', so the prose checks were skipped'}. They're in Issues: add a note to each and resolve them, or fix the outline in chat${c.sections.length ? ', then Draft story again' : ''}.`);
  return false;
}

async function jobChecks(settings, job, signal) {
  const { storyId } = job;
  if (settings.checks.outlineFirst !== false && job.i === 0 && !job.outlineDone) {
    if (!(await outlineCheck(settings, job, signal))) return;
    job = { ...job, outlineDone: true };
    await store.saveJob(job);
  }
  for (; job.i < job.passes.length; job.i++) {
    const pass = job.passes[job.i];
    const model = { ...(store.modelByKey(settings, pass.model) || settings.models[0]), step: 'checks' };
    const label = `Check ${job.i + 1} of ${job.passes.length}: ${pass.type} (${model.label})`;
    const c = await load(storyId);
    const existing = await store.issues(storyId);
    const ignored = existing.filter((i) => i.status === 'ignored');
    const known = new Set(existing.map((i) => i.fp));
    // One whole-story request per pass: the model finds problems and writes the fixes.
    let got = 0, thinking = false;
    const t0 = Date.now();
    const tick = () => status(storyId, `${label} · ${Math.round((Date.now() - t0) / 1000)}s${got ? ` · ${Math.round(got / 4)} tokens` : thinking ? ' · thinking' : ''}`, { busy: true, progress: [job.i, job.passes.length] });
    const timer = setInterval(tick, 1000); tick();
    let j;
    try {
      j = await structured(settings, model, storyId, {
        messages: [{ role: 'system', content: P.check(pass.type, settings.checks.custom, ignored, settings.checks.maxIssues || 50) },
          { role: 'user', content: context({ notes: c.notes, brief: c.brief, characters: c.characters, outline: c.outline, story: c.storyText }) }],
        temperature: settings.temps.checks }, 'issues', ISSUE_SCHEMA, signal, (t, th) => { got = t.length; thinking = !!th && !t; });
    } finally { clearInterval(timer); }
    const found = j.issues.filter((i) => i && i.problem);
    const change = store.beginChange(storyId, `Check fixes: ${pass.type} (${model.label})`);
    for (const it of found) {
      const file = PATH_RE.test(it.file || '') && /^story\//.test(it.file) ? it.file : '';
      const fp = file ? fingerprint(file, it.quote || '') : 'problem|' + fingerprint('', it.problem);
      if (known.has(fp)) continue;
      known.add(fp);
      const rec = { storyId, file, quote: file ? it.quote || '' : '', problem: it.problem, type: pass.type, model: model.label, ts: Date.now(), fp };
      let auto = it.fix_type === 'auto' && file && it.quote && it.replacement;
      if (auto && shrinks(it.quote, it.replacement, { minWords: 25, ratio: 0.6 })) {
        auto = false; rec.problem += ' (The suggested fix would cut text, so it was held for you.)';
      }
      if (auto) {
        const text = await store.readFile(storyId, file);
        const hit = text != null ? findUnique(text, it.quote) : { error: 'missing file' };
        if (!hit.error) {
          await store.writeFile(storyId, file, text.slice(0, hit.start) + it.replacement + text.slice(hit.end), change);
          await store.saveIssue({ ...rec, status: 'fixed', replacement: it.replacement });
          job.fixed++;
          continue;
        }
        rec.problem += " (An automatic fix was suggested but couldn't be applied.)";
      }
      await store.saveIssue({ ...rec, status: 'open' });
      job.flagged++;
    }
    const snap = await store.commitChange(change);
    if (snap) await report(storyId, snap);
    job = { ...job, i: job.i + 1, stage: null, problems: null, fixDone: null };
    await store.saveJob(job);
    job.i--; // the for-loop increments
  }
  await store.addChat(storyId, 'system', `Checks done: ${job.fixed} fixed automatically, ${job.flagged} need you.`);
}

// A JSON-structured request: strict schema where supported, plain JSON otherwise.
async function structured(settings, model, storyId, body, key, schema, signal, onDelta, who = 'Check') {
  let res;
  try { res = await chat(settings, model, { ...body, response_format: { type: 'json_schema', json_schema: { name: key, strict: true, schema } } }, { signal, onDelta }); }
  catch (e) { if (e.status !== 400) throw e; res = await chat(settings, model, { ...body, response_format: { type: 'json_object' } }, { signal, onDelta }); }
  await store.addUsage(storyId, model, res.usage);
  return readJSONList(res, key, `${who} (${model.label})`);
}

export async function setIssue(issueId, statusVal) {
  const all = await db.get('issues', issueId);
  if (!all) return;
  all.status = statusVal;
  await store.saveIssue(all);
  const story = await store.getStory(all.storyId);
  if (story.activeIssue === issueId) { story.activeIssue = null; await store.saveStory(story); }
}
export async function openIssueChat(storyId, issueId) {
  const story = await store.getStory(storyId);
  story.activeIssue = issueId;
  await store.saveStory(story);
}
export async function closeIssueChat(storyId) {
  const story = await store.getStory(storyId);
  story.activeIssue = null;
  await store.saveStory(story);
}

// A per-change report in the chat: which files changed and by how many words,
// flagging large shrinkage so silent condensing is visible and one tap from undo.
async function report(storyId, snap) {
  if (!snap) return;
  const rows = [];
  for (const [path, before] of Object.entries(snap.files)) {
    const now = await store.readFile(storyId, path);
    rows.push({ path, before: before == null ? null : words(before), after: now == null ? null : words(now), shrank: !!shrinks(before, now, { minWords: 40, ratio: 0.85 }) });
  }
  await store.addChat(storyId, 'report', '', { rows, snapshotId: snap.id });
}

// ---------- helpers ----------
export function stripFence(s) {
  return s.trim().replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '').trim();
}
function cleanProse(s) {
  return stripFence(s).replace(/^#{1,6} .*\n+/, '').trim() + '\n';
}
