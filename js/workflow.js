// The story workflow: ideas → brief → outline → draft → checks → read → revise/sync.
import * as store from './store.js';
import { P, context, fileBlock, parseOutline, sectionPath, planOf, ISSUE_SCHEMA, OUTLINE_CHECK_SCHEMA, humanizePrompt, EDITS_SCHEMA, fileLabel } from './prompts.js';
import { runAgent, complete, findUnique, PATH_RE, PLAN_FILES, PROSE_FILES, shrinks, words } from './agent.js';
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
  return guard(storyId, async (signal) => {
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
      const issue = c.story.activeIssue ? (await store.issues(storyId)).find((i) => i.id === c.story.activeIssue) : null;
      const step = c.sections.length ? 'revise' : 'outline';
      const model = store.stepModel(settings, c.story, step);
      if (model.tools === 'fail') throw new Error(`${model.label} failed the tool check and can't edit files. Pick another model for ${step}.`);
      const system = async () => {
        const f = await load(storyId);
        let t = (issue ? P.issue() : step === 'revise' ? P.revise() : P.outlineEdit()) + '\n\nCurrent files:\n' +
          context({ notes: f.notes, brief: f.brief, characters: f.characters, outline: f.outline, story: f.sections.length ? f.storyText : null });
        if (issue) t += `\n\nThe issue:\nFile: ${issue.file}\nPassage: "${issue.quote}"\nProblem: ${issue.problem}`;
        return t;
      };
      const change = store.beginChange(storyId, issue ? 'Issue: ' + issue.problem.slice(0, 60) : 'Chat: ' + text.slice(0, 60));
      let snap;
      try {
        const r = await runAgent({ settings, storyId, model, system, messages: turns, change, signal, temperature: settings.temps.editing,
          onEvent: (e) => status(storyId, toolStatus(e), { busy: true }) });
        reply = r.final || 'Done.';
      } finally { snap = await store.commitChange(change); }
      await store.addChat(storyId, 'assistant', reply);
      await report(storyId, snap);
      return reply;
    }
    await store.addChat(storyId, 'assistant', reply);
    return reply;
  });
}
let statusOutline = null; // set while an agent runs, for readable status text
function toolStatus(e) {
  const n = e.step ? ` · step ${e.step}` : '';
  if (e.name === 'search') return `Searching the story files for "${String(e.query || '').slice(0, 60)}", then thinking…${n}`;
  const verbs = { read_file: 'Reading', write_file: 'Writing', edit_file: 'Editing', delete_file: 'Deleting', list_files: 'Listing files' };
  return `${verbs[e.name] || e.name} ${e.path ? fileLabel(e.path, statusOutline) : ''}`.trim() + '…' + n;
}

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
      else if (job.type === 'sync') await jobSync(settings, job, signal);
      else if (job.type === 'notes') { if (await jobNotes(settings, job, signal) === 'stop') job.then = null; }
      else if (job.type === 'issues') await jobIssues(settings, job, signal);
      else if (job.type === 'humanize') await jobHumanize(settings, job, signal);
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

async function jobSync(settings, job, signal) {
  const { storyId } = job;
  const c = await load(storyId);
  const model = store.stepModel(settings, c.story, 'sync');
  status(storyId, 'Updating the draft to match the outline…', { busy: true });
  const change = store.beginChange(storyId, 'Update draft to outline');
  try {
    const r = await runAgent({ settings, storyId, model, signal, change, temperature: settings.temps.editing, maxSteps: 30,
      system: async () => { const f = await load(storyId); return P.sync() + '\n\nCurrent files:\n' + context({ notes: f.notes, brief: f.brief, story: f.storyText }); },
      messages: [{ role: 'user', content: (c.story.syncedOutline && c.story.syncedOutline.trim() !== c.plan
        ? `Plan the draft was written from:\n<old_plan>\n${c.story.syncedOutline}\n</old_plan>\n\nCurrent plan:\n<new_plan>\n${c.plan}\n</new_plan>\n\n`
        : `Current plan:\n<new_plan>\n${c.plan}\n</new_plan>\n\nThe draft has no record of which plan it was written from. Check the story against the current plan and fix any place where the prose doesn't follow it.\n\n`) + 'Update the story to match the current plan.' }],
      onEvent: (e) => status(storyId, toolStatus(e), { busy: true }) });
    await store.addChat(storyId, 'assistant', r.final || 'Draft synced to the outline.');
  } finally { await report(storyId, await store.commitChange(change)); }
  const story = await store.getStory(storyId);
  const after = await load(storyId);
  story.syncedOutline = after.plan;
  await store.saveStory(story);
}

async function jobNotes(settings, job, signal) {
  const { storyId } = job;
  const scope = job.scope || 'story';
  if (scope === 'outline') return jobOutlineNotes(settings, job, signal);
  // Story notes follow the same order as any update: plan first, then prose.
  let c = await load(storyId);
  const notes = (await store.notes(storyId)).filter((n) => noteScope(n) === scope);
  if (!notes.length && !job.phase) return;
  const model = store.stepModel(settings, c.story, 'notes');
  const list = notes.map((n, i) => `${i + 1}. In ${n.file}, on the passage "${n.quote}":\n   ${n.note}`).join('\n');
  if (!job.phase) {
    const shown = notes.map((n, i) => `${i + 1}. ${fileLabel(n.file, c.outline)}, on "${n.quote}":\n   ${n.note}`).join('\n');
    await store.addChat(storyId, 'user', 'Reader notes:\n' + shown);
    // The prose was last written from this plan; step 2 updates it to whatever the plan is after step 1.
    job = { ...job, phase: 'plan', oldPlan: c.story.syncedOutline ?? c.plan, list, noteIds: notes.map((n) => n.id) };
    await store.saveJob(job);
  }
  if (job.phase === 'plan') {
    status(storyId, 'Checking whether the notes change the outline or characters…', { busy: true });
    const change = store.beginChange(storyId, `Reader notes: outline (${job.noteIds.length})`);
    let r;
    try {
      r = await runAgent({ settings, storyId, model, signal, change, temperature: settings.temps.editing, maxSteps: 20, allow: PLAN_FILES, items: true,
        system: async () => { const f = await load(storyId); return P.notesPlan() + '\n\nCurrent files:\n' + context({ notes: f.notes, brief: f.brief, characters: f.characters, outline: f.outline, story: f.storyText }); },
        messages: [{ role: 'user', content: 'My notes from reading:\n' + job.list }],
        onEvent: (e) => status(storyId, toolStatus(e), { busy: true }) });
    } finally { await report(storyId, await store.commitChange(change)); }
    await store.addChat(storyId, 'assistant', r.final || 'No plan changes.');
    if (r.incomplete) {
      await store.addChat(storyId, 'system', `The outline step didn't finish (${r.reason}), so the notes are kept and the prose wasn't touched. Check the changes above, then Send notes again.`);
      await store.saveJob({ ...job, phase: 'done' });
      return 'stop';
    }
    job = { ...job, phase: 'prose' };
    await store.saveJob(job);
    c = await load(storyId);
  }
  if (job.phase === 'prose') {
    const planChanged = (job.oldPlan || '').trim() !== c.plan;
    status(storyId, 'Updating the prose…', { busy: true });
    const change = store.beginChange(storyId, `Reader notes: prose (${job.noteIds.length})`);
    let r;
    try {
      r = await runAgent({ settings, storyId, model, signal, change, temperature: settings.temps.editing, maxSteps: 30, allow: PROSE_FILES, items: true,
        system: async () => { const f = await load(storyId); return P.notesProse(planChanged) + '\n\nCurrent files:\n' + context({ notes: f.notes, brief: f.brief, characters: f.characters, outline: f.outline, story: f.storyText }); },
        messages: [{ role: 'user', content: 'My notes from reading:\n' + job.list + (planChanged ? `\n\nThe plan the prose was written from:\n<old_plan>\n${job.oldPlan}\n</old_plan>\n\nThe current plan:\n<new_plan>\n${c.plan}\n</new_plan>` : '') }],
        onEvent: (e) => status(storyId, toolStatus(e), { busy: true }) });
    } finally { await report(storyId, await store.commitChange(change)); }
    await store.addChat(storyId, 'assistant', r.final || 'Notes addressed.');
    if (r.incomplete) {
      await store.addChat(storyId, 'system', `The notes weren't all addressed (${r.reason}), so they're kept. Check the changes above, then Send notes again to finish.`);
      await store.saveJob({ ...job, phase: 'done' });
      return 'stop';
    }
    const story = await store.getStory(storyId);
    story.syncedOutline = (await load(storyId)).plan;
    await store.saveStory(story);
    for (const id of job.noteIds) await store.deleteNote(id);
    await store.saveJob({ ...job, phase: 'done' });
  }
}

// Pending issues: the author wrote a direction on each; resolve them all the same way
// reader notes are handled (plan first, then prose), then mark them resolved.
async function jobIssues(settings, job, signal) {
  const { storyId } = job;
  let c = await load(storyId);
  const model = store.stepModel(settings, c.story, 'notes');
  if (!job.phase) {
    const pend = (await store.issues(storyId)).filter((i) => i.status === 'pending');
    if (!pend.length) return;
    const where = (i) => i.file ? fileLabel(i.file, c.outline) : 'Whole story';
    const list = pend.map((i, n) => `${n + 1}. [${i.type}] ${i.file || 'whole story'}${i.quote ? `, on the passage "${i.quote}"` : ''}:\n   Issue: ${i.problem}\n   Author's direction: ${i.note}`).join('\n');
    await store.addChat(storyId, 'user', 'Resolve these issues:\n' + pend.map((i, n) => `${n + 1}. ${where(i)}: ${i.problem}\n   → ${i.note}`).join('\n'));
    job = { ...job, phase: 'plan', oldPlan: c.story.syncedOutline ?? c.plan, list, issueIds: pend.map((i) => i.id) };
    await store.saveJob(job);
  }
  if (job.phase === 'plan') {
    status(storyId, 'Checking whether the issues change the outline or characters…', { busy: true });
    const change = store.beginChange(storyId, `Issues: outline (${job.issueIds.length})`);
    let r;
    try {
      r = await runAgent({ settings, storyId, model, signal, change, temperature: settings.temps.editing, maxSteps: 20, allow: PLAN_FILES, items: true,
        system: async () => { const f = await load(storyId); return P.notesPlan(true) + '\n\nCurrent files:\n' + context({ notes: f.notes, brief: f.brief, characters: f.characters, outline: f.outline, story: f.storyText }); },
        messages: [{ role: 'user', content: 'Issues and my directions:\n' + job.list }],
        onEvent: (e) => status(storyId, toolStatus(e), { busy: true }) });
    } finally { await report(storyId, await store.commitChange(change)); }
    await store.addChat(storyId, 'assistant', r.final || 'No plan changes.');
    if (r.incomplete) {
      await store.addChat(storyId, 'system', `The outline step didn't finish (${r.reason}), so the issues stay in Pending and the prose wasn't touched. Check the changes above, then Resolve again.`);
      await store.saveJob({ ...job, phase: 'done' });
      return;
    }
    job = { ...job, phase: 'prose' };
    await store.saveJob(job);
    c = await load(storyId);
  }
  if (job.phase === 'prose') {
    const planChanged = (job.oldPlan || '').trim() !== c.plan;
    if (c.sections.length) {
      status(storyId, 'Updating the prose…', { busy: true });
      const change = store.beginChange(storyId, `Issues: prose (${job.issueIds.length})`);
      let r;
      try {
        r = await runAgent({ settings, storyId, model, signal, change, temperature: settings.temps.editing, maxSteps: 30, allow: PROSE_FILES, items: true,
          system: async () => { const f = await load(storyId); return P.notesProse(planChanged, true) + '\n\nCurrent files:\n' + context({ notes: f.notes, brief: f.brief, characters: f.characters, outline: f.outline, story: f.storyText }); },
          messages: [{ role: 'user', content: 'Issues and my directions:\n' + job.list + (planChanged ? `\n\nThe plan the prose was written from:\n<old_plan>\n${job.oldPlan}\n</old_plan>\n\nThe current plan:\n<new_plan>\n${c.plan}\n</new_plan>` : '') }],
          onEvent: (e) => status(storyId, toolStatus(e), { busy: true }) });
      } finally { await report(storyId, await store.commitChange(change)); }
      await store.addChat(storyId, 'assistant', r.final || 'Issues resolved.');
      if (r.incomplete) {
        await store.addChat(storyId, 'system', `The issues weren't all resolved (${r.reason}), so they stay in Pending. Check the changes above, then Resolve again to finish.`);
        await store.saveJob({ ...job, phase: 'done' });
        return;
      }
      const story = await store.getStory(storyId);
      story.syncedOutline = (await load(storyId)).plan;
      await store.saveStory(story);
    }
    for (const id of job.issueIds) {
      const i = await db.get('issues', id);
      if (i && i.status === 'pending') await store.saveIssue({ ...i, status: 'fixed', resolvedTs: Date.now() });
    }
    await store.saveJob({ ...job, phase: 'done' });
  }
}

async function jobOutlineNotes(settings, job, signal) {
  const { storyId } = job;
  const c = await load(storyId);
  const notes = (await store.notes(storyId)).filter((n) => noteScope(n) === 'outline');
  if (!notes.length) return;
  const model = store.stepModel(settings, c.story, 'outline');
  status(storyId, `Working through ${notes.length} outline note${notes.length > 1 ? 's' : ''}…`, { busy: true });
  const list = notes.map((n, i) => `${i + 1}. In ${n.file}, on the passage "${n.quote}":\n   ${n.note}`).join('\n');
  const change = store.beginChange(storyId, `Outline notes (${notes.length})`);
  try {
    const r = await runAgent({ settings, storyId, model, signal, change, temperature: settings.temps.editing, maxSteps: 30, allow: PLAN_FILES, items: true,
      system: async () => { const f = await load(storyId); return P.outlineNotes() + '\n\nCurrent files:\n' + context({ notes: f.notes, brief: f.brief, characters: f.characters, outline: f.outline }); },
      messages: [{ role: 'user', content: 'My notes on the outline:\n' + list }],
      onEvent: (e) => status(storyId, toolStatus(e), { busy: true }) });
    const shown = notes.map((n, i) => `${i + 1}. ${fileLabel(n.file, c.outline)}, on "${n.quote}":\n   ${n.note}`).join('\n');
    await store.addChat(storyId, 'user', 'Outline notes:\n' + shown);
    await store.addChat(storyId, 'assistant', r.final || 'Notes addressed.');
  } finally { await report(storyId, await store.commitChange(change)); }
  for (const n of notes) await store.deleteNote(n.id);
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
  if (c.story.outlineCheckedOk === c.plan) return true;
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
    await store.addChat(storyId, 'system', 'Outline check: no structural problems. Checking the prose…');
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
  await store.addChat(storyId, 'system', `Outline check found ${problems.length} structural problem${problems.length === 1 ? '' : 's'} in the plan${added < problems.length ? ` (${problems.length - added} already in Issues)` : ''}, so the prose checks were skipped. They're in Issues. Fix the outline (notes on the Outline tab, or ask in chat), then Draft story again.`);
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
