// The story workflow: ideas → brief → outline → draft → checks → read → revise/sync.
import * as store from './store.js';
import { P, context, parseOutline, sectionPath, planOf, ISSUE_SCHEMA } from './prompts.js';
import { runAgent, complete, findUnique, PATH_RE, shrinks, words } from './agent.js';
import { chat, parseJSONLoose } from './llm.js';
import * as db from './db.js';

// ---------- status events and per-story run state ----------
const listeners = new Set();
export function onStatus(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function status(storyId, text, extra = {}) { for (const fn of listeners) fn({ storyId, text, ...extra }); }

const running = new Map(); // storyId -> AbortController
export function isRunning(storyId) { return running.has(storyId); }
export function stop(storyId) { running.get(storyId)?.abort(); }

async function guard(storyId, fn) {
  if (running.has(storyId)) throw new Error('Something is already running for this story.');
  const ac = new AbortController();
  running.set(storyId, ac);
  status(storyId, 'Working…', { busy: true });
  let lock = null;
  try { lock = await navigator.wakeLock?.request('screen'); } catch { /* unsupported or denied */ }
  try { return await fn(ac.signal); }
  catch (e) {
    if (e.name === 'AbortError') { status(storyId, 'Stopped.', { busy: false }); return; }
    status(storyId, e.message, { busy: false, error: true });
    throw e;
  } finally {
    lock?.release?.().catch(() => {});
    running.delete(storyId);
    status(storyId, '', { busy: false, done: true });
  }
}

// ---------- context ----------
export async function load(storyId) {
  const story = await store.getStory(storyId);
  const [brief, outline, notes, characters] = await Promise.all(['brief.md', 'outline.md', 'notes.md', 'characters.md'].map((p) => store.readFile(storyId, p)));
  const sections = await store.sectionFiles(storyId);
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
      let system = (issue ? P.issue() : step === 'revise' ? P.revise() : P.outlineEdit()) + '\n\nCurrent files:\n' +
        context({ notes: c.notes, brief: c.brief, characters: c.characters, outline: c.outline, story: c.sections.length ? c.storyText : null });
      if (issue) system += `\n\nThe issue:\nFile: ${issue.file}\nPassage: "${issue.quote}"\nProblem: ${issue.problem}`;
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
function toolStatus(e) {
  const verbs = { read_file: 'Reading', write_file: 'Writing', edit_file: 'Editing', delete_file: 'Deleting', search: 'Searching', list_files: 'Listing files' };
  return `${verbs[e.name] || e.name} ${e.path || ''}`.trim() + '…';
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
export async function syncDraft(storyId) {
  await store.saveJob({ storyId, type: 'sync', then: 'checks' });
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
    while (job) {
      if (job.type === 'draft') await jobDraft(settings, job, signal);
      else if (job.type === 'checks') await jobChecks(settings, job, signal);
      else if (job.type === 'sync') await jobSync(settings, job, signal);
      else if (job.type === 'notes') await jobNotes(settings, job, signal);
      if (job.then === 'checks' && settings.checks.passes.length) {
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
      system: P.sync() + '\n\nCurrent files:\n' + context({ notes: c.notes, brief: c.brief, story: c.storyText }),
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
  const c = await load(storyId);
  const notes = (await store.notes(storyId)).filter((n) => noteScope(n) === scope);
  if (!notes.length) return;
  const outline = scope === 'outline';
  const model = store.stepModel(settings, c.story, outline ? 'outline' : 'notes');
  status(storyId, `Working through ${notes.length} ${outline ? 'outline ' : ''}note${notes.length > 1 ? 's' : ''}…`, { busy: true });
  const list = notes.map((n, i) => `${i + 1}. In ${n.file}, on the passage "${n.quote}":\n   ${n.note}`).join('\n');
  const change = store.beginChange(storyId, `${outline ? 'Outline' : 'Reader'} notes (${notes.length})`);
  try {
    const r = await runAgent({ settings, storyId, model, signal, change, temperature: settings.temps.editing, maxSteps: 30,
      system: (outline ? P.outlineNotes() : P.notes()) + '\n\nCurrent files:\n' + context({ notes: c.notes, brief: c.brief, characters: c.characters, outline: c.outline, story: outline ? null : c.storyText }),
      messages: [{ role: 'user', content: `My notes on the ${outline ? 'outline' : 'story'}:\n` + list }],
      onEvent: (e) => status(storyId, toolStatus(e), { busy: true }) });
    await store.addChat(storyId, 'user', `${outline ? 'Outline' : 'Reader'} notes:\n` + list);
    await store.addChat(storyId, 'assistant', r.final || 'Notes addressed.');
  } finally { await report(storyId, await store.commitChange(change)); }
  for (const n of notes) await store.deleteNote(n.id);
}

// ---------- checks ----------
export function fingerprint(file, quote) {
  return file + '|' + (quote || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 120);
}

async function jobChecks(settings, job, signal) {
  const { storyId } = job;
  for (; job.i < job.passes.length; job.i++) {
    const pass = job.passes[job.i];
    const model = store.modelByKey(settings, pass.model) || settings.models[0];
    status(storyId, `Check ${job.i + 1} of ${job.passes.length}: ${pass.type} (${model.label})`, { busy: true, progress: [job.i, job.passes.length] });
    const c = await load(storyId);
    const existing = await store.issues(storyId);
    const ignored = existing.filter((i) => i.status === 'ignored');
    const known = new Set(existing.map((i) => i.fp));
    const found = await checkPass(settings, model, storyId, pass, c, ignored, signal);
    const change = store.beginChange(storyId, `Check fixes: ${pass.type} (${model.label})`);
    for (const it of found) {
      if (!PATH_RE.test(it.file) || !/^story\//.test(it.file)) continue;
      const fp = fingerprint(it.file, it.quote);
      if (known.has(fp)) continue;
      known.add(fp);
      const rec = { storyId, file: it.file, quote: it.quote, problem: it.problem, type: pass.type, model: model.label, ts: Date.now(), fp };
      if (it.fix_type === 'auto' && shrinks(it.quote, it.replacement, { minWords: 25, ratio: 0.6 })) {
        it.fix_type = 'needs_author';
        rec.problem += ' (The suggested fix would cut text, so it was held for you.)';
      }
      if (it.fix_type === 'auto' && it.replacement) {
        const text = await store.readFile(storyId, it.file);
        const hit = text != null ? findUnique(text, it.quote) : { error: 'missing file' };
        if (!hit.error) {
          await store.writeFile(storyId, it.file, text.slice(0, hit.start) + it.replacement + text.slice(hit.end), change);
          await store.saveIssue({ ...rec, status: 'fixed', replacement: it.replacement });
          job.fixed++;
          continue;
        }
        rec.problem += ' (An automatic fix was suggested but couldn\'t be applied.)';
      }
      await store.saveIssue({ ...rec, status: 'open' });
      job.flagged++;
    }
    await store.commitChange(change);
    await store.saveJob({ ...job, i: job.i + 1 });
  }
  await store.addChat(storyId, 'system', `Checks done: ${job.fixed} fixed automatically, ${job.flagged} need you.`);
}

async function checkPass(settings, model, storyId, pass, c, ignored, signal) {
  const system = P.check(pass.type, settings.checks.custom, ignored);
  const messages = [{ role: 'system', content: system }, { role: 'user', content: context({ notes: c.notes, brief: c.brief, characters: c.characters, outline: c.outline, story: c.storyText }) }];
  const base = { messages, temperature: settings.temps.checks };
  let res;
  try {
    res = await chat(settings, model, { ...base, response_format: { type: 'json_schema', json_schema: { name: 'issues', strict: true, schema: ISSUE_SCHEMA } } }, { signal });
  } catch (e) {
    if (e.status !== 400) throw e;
    res = await chat(settings, model, { ...base, response_format: { type: 'json_object' } }, { signal });
  }
  await store.addUsage(storyId, model, res.usage);
  const j = parseJSONLoose(res.choices[0].message?.content || '');
  if (!j) throw new Error(`${model.label} returned a check report that wasn't valid JSON${res.choices[0].finish_reason === 'length' ? ' (it was cut off)' : ''}.`);
  return Array.isArray(j.issues) ? j.issues.filter((i) => i && i.file && i.quote && i.problem) : [];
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
