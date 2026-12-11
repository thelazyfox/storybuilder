import * as db from './db.js';
import * as store from './store.js';
import * as wf from './workflow.js';
import { listModels, onThinking as llmOnThinking } from './llm.js';
import { checkModel } from './modelcheck.js';
import { exportZip, importZip } from './backup.js';
import { importVeniceChat } from './veniceimport.js';
import { DEFAULT_SYSTEM_PROMPT, parseOutline, outlineSections, fileLabel } from './prompts.js';

export const VERSION = '0.5.5';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const view = $('view');
const ls = {
  get(k, d) { try { const v = localStorage.getItem('sb_' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('sb_' + k, JSON.stringify(v)); } catch { /* ignore */ } },
};

// ---------- tiny markdown ----------
function inline(s) {
  return esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*(?!\s)(.+?)\*/g, '$1<em>$2</em>').replace(/(^|\W)_(?!\s)(.+?)_(?=\W|$)/g, '$1<em>$2</em>');
}
function md(text) {
  const out = []; let list = false, para = [];
  const flush = () => { if (para.length) { out.push('<p>' + inline(para.join(' ')) + '</p>'); para = []; } };
  const endList = () => { if (list) { out.push('</ul>'); list = false; } };
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trimEnd();
    let m;
    if (!line.trim()) { flush(); endList(); continue; }
    if ((m = line.match(/^(#{1,3})\s+(.*)/))) { flush(); endList(); out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); continue; }
    if (/^\s*(\* \* \*|\*\*\*|---)\s*$/.test(line)) { flush(); endList(); out.push('<hr>'); continue; }
    if ((m = line.match(/^\s*[-*]\s+(.*)/))) { flush(); if (!list) { out.push('<ul>'); list = true; } out.push('<li>' + inline(m[1]) + '</li>'); continue; }
    endList(); para.push(line.trim());
  }
  flush(); endList();
  return out.join('');
}

// ---------- ui helpers ----------
let toastT;
function toast(msg, ms = 3200) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), ms);
}
function sheet(html, onMount) {
  $('sheet').innerHTML = html; $('sheetWrap').hidden = false;
  onMount?.($('sheet'));
}
function closeSheet() { $('sheetWrap').hidden = true; $('sheet').innerHTML = ''; }
$('sheetWrap').addEventListener('click', (e) => { if (e.target.id === 'sheetWrap') closeSheet(); });
function confirmSheet(text, okLabel = 'OK', danger = false) {
  return new Promise((res) => {
    sheet(`<p>${esc(text)}</p><div class="row"><button class="btn ${danger ? 'bad' : 'pri'}" data-a="ok">${esc(okLabel)}</button><button class="btn" data-a="no">Cancel</button></div>`, (el) => {
      el.addEventListener('click', (e) => { const a = e.target.dataset.a; if (a) { closeSheet(); res(a === 'ok'); } });
    });
  });
}
function ago(ts) {
  if (!ts) return 'never';
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'just now'; if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago'; return Math.round(s / 86400) + ' d ago';
}
function money(n) { return n < 0.01 ? '<$0.01' : '$' + n.toFixed(2); }
function modelOptions(settings, selected, { allowDefault = false, needTools = false } = {}) {
  return (allowDefault ? `<option value="">Use default</option>` : '') + settings.models.map((m) =>
    `<option value="${esc(m.key)}" ${m.key === selected ? 'selected' : ''}>${esc(m.label)}${m.tools === 'fail' ? ' (text only)' : ''}${needTools && m.tools === 'fail' ? ' ⚠' : ''}</option>`).join('');
}
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
async function act(storyId, fn) {
  try { await fn(); }
  catch (e) { if (e.name !== 'AbortError' && !(e.shownInStatus && cur.storyId === storyId)) toast(e.message, 6000); }
  finally { if (cur.storyId === storyId) render(); }
}

// ---------- status bar ----------
let lastStatus = {};
wf.onStatus((s) => {
  if (s.storyId !== cur.storyId) return;
  const bar = $('statusbar');
  if (s.error) { lastStatus = { error: s.text, details: s.details }; }
  else if (s.busy) { lastStatus = { busy: s.text }; }
  else if (s.done) { lastStatus = lastStatus.error ? lastStatus : {}; }
  else if (s.text) { lastStatus = { info: s.text }; }
  paintStatus();
  if (s.done) render();
});
// Live thinking, shown under the chat progress while a request reasons. Display only:
// it's never stored, and it's cleared when the request ends.
const thinking = new Map(); // storyId -> { id, text }
let thinkFrame = 0;
llmOnThinking((e) => {
  if (e.done) { const t = thinking.get(e.tag); if (t && t.id === e.id) thinking.delete(e.tag); }
  else thinking.set(e.tag, { id: e.id, text: e.text });
  if (e.tag === cur.storyId && !thinkFrame) thinkFrame = requestAnimationFrame(() => { thinkFrame = 0; paintThinking(); });
});
function paintThinking() {
  const pre = cur.tab === 'chat' && document.querySelector('#chatStatus .think');
  if (!pre) return;
  const t = lastStatus.busy ? thinking.get(cur.storyId) : null;
  pre.hidden = !t?.text;
  if (!t?.text) { pre.textContent = ''; return; }
  const stick = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
  pre.textContent = t.text.length > 6000 ? '…' + t.text.slice(-6000) : t.text;
  if (stick) pre.scrollTop = pre.scrollHeight;
  const nearBottom = innerHeight + scrollY >= document.body.scrollHeight - 220;
  if (nearBottom) window.scrollTo(0, document.body.scrollHeight);
}
function paintStatus() {
  const bar = $('statusbar');
  const st = cur.storyId ? lastStatus : {};
  const text = st.busy || st.error || st.info;
  const inChat = cur.tab === 'chat' && $('chatStatus');
  if (inChat) {
    const box = $('chatStatus');
    const nearBottom = innerHeight + scrollY >= document.body.scrollHeight - 160;
    box.hidden = !text;
    box.classList.toggle('error', !!st.error);
    if (!box.querySelector('.srow')) box.innerHTML = '<div class="srow"></div><pre class="think" hidden></pre>';
    box.querySelector('.srow').innerHTML = text ? `${st.busy ? '<span class="spin"></span>' : ''}<span class="t">${esc(text)}</span>${st.error && st.details ? '<button class="link" data-st="details">Details</button>' : ''}<button class="link" data-st="stop">${st.busy ? 'Stop' : 'Dismiss'}</button>` : '';
    if (!st.busy) paintThinking();
    if (text && nearBottom) window.scrollTo(0, document.body.scrollHeight);
  }
  bar.hidden = !text || !!inChat;
  bar.classList.toggle('error', !!st.error);
  $('statusText').innerHTML = text ? (st.busy ? '<span class="row" style="flex-wrap:nowrap"><span class="spin"></span><span>' + esc(text) + '</span></span>' : esc(text)) : '';
  $('stopBtn').textContent = st.busy ? 'Stop' : 'Dismiss';
  $('detailsBtn').hidden = !(st.error && st.details);
}
function showDetails() {
  const d = lastStatus.details || '';
  sheet(`<h2>Error details</h2><p>${esc(lastStatus.error)}</p><pre class="raw">${esc(d)}</pre><div class="row" style="margin-top:10px"><button class="btn" id="errCopy">Copy</button><button class="btn" id="errX">Close</button></div>`, (el) => {
    el.querySelector('#errX').onclick = closeSheet;
    el.querySelector('#errCopy').onclick = async () => { try { await navigator.clipboard.writeText(lastStatus.error + '\n\n' + d); toast('Copied.'); } catch { toast("Couldn't copy."); } };
  });
}
function stopOrDismiss() {
  if (lastStatus.busy && cur.storyId) wf.stop(cur.storyId).then(() => render());
  else { lastStatus = {}; paintStatus(); }
}
$('detailsBtn').addEventListener('click', showDetails);
$('stopBtn').addEventListener('click', stopOrDismiss);

// ---------- routing ----------
const cur = { storyId: null, tab: 'chat' };
window.addEventListener('hashchange', () => { closeSheet(); render(); });
async function render() {
  const h = location.hash.replace(/^#\/?/, '');
  const parts = h.split('/');
  $('tabs').hidden = true; $('back').hidden = true; $('back').href = '#/'; $('settingsLink').hidden = false;
  document.body.className = '';
  view.onclick = null; window.onscroll = null; document.onselectionchange = null;
  if (parts[0] === 's' && parts[1]) {
    if (cur.storyId !== parts[1]) lastStatus = {};
    cur.storyId = parts[1]; cur.tab = parts[2] || 'chat';
    await renderStory();
  } else {
    cur.storyId = null; lastStatus = {};
    if (parts[0] === 'settings') await renderSettings(parts[1]);
    else await renderLibrary();
  }
  paintStatus();
}

// ---------- library ----------
async function renderLibrary() {
  $('title').textContent = 'Storybuilder';
  const [stories, settings] = await Promise.all([store.listStories(), store.getSettings()]);
  const rows = [];
  for (const s of stories) {
    const c = await wf.load(s.id);
    const words = await store.wordCount(s.id);
    const phase = { ideas: 'Ideas', outline: 'Outline', revise: 'Draft' }[wf.phaseOf(c)];
    rows.push(`<a class="card story-item" href="#/s/${esc(s.id)}"><div class="row"><h3>${esc(s.title)}</h3><span class="badge">${phase}</span></div>
      <div class="muted">${words ? words.toLocaleString() + ' words · ' : ''}${ago(s.updated)}${wf.outOfSync(c) ? ' · <span class="badge warn">Out of sync</span>' : ''}</div></a>`);
  }
  const needKey = !settings.providers.some((p) => p.key);
  const stale = stories.length && (!settings.lastExport || Date.now() - settings.lastExport > 14 * 864e5);
  view.innerHTML = `
    ${needKey ? `<div class="banner"><span>Add your Venice API key to get started.</span><a class="btn pri" href="#/settings">Settings</a></div>` : ''}
    ${stale ? `<div class="banner"><span>Last backup: ${ago(settings.lastExport)}. Your stories only live on this device.</span><button class="btn" id="expAll">Export all</button></div>` : ''}
    <div id="importCard"></div>
    <div class="actions"><button class="btn pri" id="newStory">New story</button><label class="btn" style="display:inline-grid;place-items:center">Import Venice chat<input type="file" id="vImp" accept=".txt,.md,.json,text/plain,application/json" hidden></label></div>
    ${rows.join('') || '<div class="empty">No stories yet.</div>'}`;
  $('newStory').onclick = async () => {
    const s = await store.createStory('Untitled story');
    location.hash = `#/s/${s.id}`;
  };
  $('expAll')?.addEventListener('click', exportAll);
  $('vImp').onchange = (e) => { const f = e.target.files[0]; if (f) importOptions(f); e.target.value = ''; };
  paintImport();
}
// ---------- Venice import (runs in the background; navigation doesn't stop it) ----------
const IMPORT_STEPS = { read: 'Read the file', find: 'Find the conversation', model: 'Pick out the outline and prose', create: 'Create the story', align: 'Line up parts with the outline' };
let imp = null; // { name, steps: {id: {state, detail}}, error, storyId, done }
function importOptions(file) {
  if (imp && !imp.done) return toast('An import is already running.');
  sheet(`<h2>Import ${esc(file.name)}</h2>
    <label class="f">What to import</label>
    <label class="chk-row"><input type="radio" name="impWhat" value="all" checked> Outline, characters and prose</label>
    <label class="chk-row"><input type="radio" name="impWhat" value="outline"> Outline and characters only</label>
    <label class="f">Instructions for the importer (optional)</label>
    <textarea id="impInstr" rows="5" placeholder="e.g. The outline is split across two versions: an older one around the middle of the chat that has full detail for the early sections, and a newer one near the end that adds the later sections. Combine them: keep the older version's detail for early sections and take the later sections from the newer one."></textarea>
    <div class="row" style="margin-top:12px"><button class="btn pri" id="impGo">Import</button><button class="btn" id="impNo">Cancel</button></div>`, (el) => {
    el.querySelector('#impNo').onclick = closeSheet;
    el.querySelector('#impGo').onclick = () => {
      const outlineOnly = el.querySelector('input[name=impWhat]:checked').value === 'outline';
      const instructions = el.querySelector('#impInstr').value;
      closeSheet(); startImport(file, { outlineOnly, instructions });
    };
  });
}
async function startImport(file, opts = {}) {
  if (imp && !imp.done) return toast('An import is already running.');
  imp = { name: file.name, steps: {}, done: false, outlineOnly: !!opts.outlineOnly };
  paintImport();
  const lock = await wakeLock();
  try {
    const story = await importVeniceChat(file, (id, state, detail) => { imp.steps[id] = { state, detail }; paintImport(); }, opts);
    imp.storyId = story.id; imp.title = story.title;
    if (!location.hash.replace(/^#\/?/, '')) render();
    else toast(`Imported “${story.title}”.`, 5000);
  } catch (e) {
    imp.error = e.message; imp.raw = e.raw ?? null; imp.finish = e.finish ?? null; imp.details = e.details ?? null;
  } finally {
    imp.done = true; lock?.release?.().catch(() => {}); paintImport();
  }
}
function paintImport() {
  const el = $('importCard'); if (!el) return;
  if (!imp) { el.innerHTML = ''; return; }
  const icon = { done: '✓', active: '<span class="spin"></span>', error: '✕' };
  el.innerHTML = `<div class="card import">
    <div class="row" style="justify-content:space-between"><h3>Importing ${esc(imp.name)}</h3>${imp.done ? '<button class="link" id="impClose">Close</button>' : ''}</div>
    ${Object.entries(IMPORT_STEPS).filter(([id]) => id !== 'align' || imp.steps.align).map(([id, label]) => { if (id === 'model' && imp.outlineOnly) label = 'Pick out the outline'; const st = imp.steps[id]; return `<div class="step ${st?.state || 'todo'}"><span class="ic">${st ? icon[st.state] : '○'}</span><div><div>${label}</div>${st?.detail ? `<div class="muted">${esc(st.detail)}</div>` : ''}</div></div>`; }).join('')}
    ${imp.error ? `<p class="bad">${esc(imp.error)}</p>` : ''}
    ${imp.details ? `<details open><summary class="muted">Details</summary><pre class="raw">${esc(imp.details)}</pre></details>` : ''}
    ${imp.raw != null ? `<details><summary class="muted">What the model returned (${imp.raw.length.toLocaleString()} characters${imp.finish ? `, finish: ${esc(imp.finish)}` : ''})</summary><pre class="raw">${esc(imp.raw.slice(0, 4000))}${imp.raw.length > 4000 ? '\n…' : ''}</pre></details>` : ''}
    ${imp.storyId ? `<div class="row" style="margin-top:8px"><a class="btn pri" href="#/s/${esc(imp.storyId)}/${imp.outlineOnly ? 'outline' : 'read'}">Open “${esc(imp.title)}”</a></div>` : ''}
    ${!imp.done ? '<p class="muted" style="margin:8px 0 0">Keep the app open until this finishes. You can browse elsewhere in the app meanwhile.</p>' : ''}</div>`;
  $('impClose')?.addEventListener('click', () => { imp = null; paintImport(); });
}
async function wakeLock() {
  try { return await navigator.wakeLock?.request('screen'); } catch { return null; }
}

async function exportAll() {
  const ids = (await store.listStories()).map((s) => s.id);
  if (!ids.length) return toast('Nothing to export.');
  download(await exportZip(ids), `storybuilder-${new Date().toLocaleDateString('en-CA')}.zip`);
  toast('Exported. Keep the file somewhere safe.');
  render();
}

// ---------- story ----------
const TABS = [['chat', '💬', 'Chat'], ['outline', '☰', 'Outline'], ['read', '📖', 'Read'], ['issues', '⚑', 'Issues'], ['more', '⋯', 'More']];
async function renderStory() {
  const id = cur.storyId;
  const c = await wf.load(id);
  if (!c.story) { location.hash = '#/'; return; }
  $('title').textContent = c.story.title;
  $('back').hidden = false;
  const issues = await store.issues(id);
  const open = issues.filter((i) => i.status === 'open').length;
  const nav = $('tabs'); nav.hidden = false;
  nav.innerHTML = TABS.map(([k, icon, label]) => `<a href="#/s/${esc(id)}/${k}" class="${cur.tab === k ? 'on' : ''}"><b>${icon}</b>${label}${k === 'issues' && open ? `<span class="dot">${open}</span>` : ''}</a>`).join('');
  if (wf.isRunning(id) && !lastStatus.busy) lastStatus = { busy: 'Working…' };
  const job = await store.getJob(id);
  const resume = job && !wf.isRunning(id)
    ? `<div class="banner"><span>${job.stopped ? 'Stopped' : 'Paused'}: ${esc(jobLabel(job))}</span><button class="btn pri sm" id="resumeJob">Resume</button><button class="btn sm" id="dropJob">Discard</button></div>` : '';
  const fn = { chat: tabChat, outline: tabOutline, read: tabRead, issues: tabIssues, more: tabMore }[cur.tab] || tabChat;
  await fn(c, resume, issues);
  $('resumeJob')?.addEventListener('click', () => act(id, () => wf.runJob(id)));
  $('dropJob')?.addEventListener('click', async () => { await store.clearJob(id); render(); });
}
function jobLabel(j) {
  if (j.type === 'draft') return `drafting, ${j.i} of ${j.sections.length} sections done`;
  if (j.type === 'checks') return `checks, ${j.i} of ${j.passes.length} passes done`;
  if (j.type === 'sync') return 'updating the draft to match the outline';
  if (j.type === 'humanize') return `humanizer, ${(j.done || []).length} parts done`;
  if (j.type === 'notes') return j.scope === 'outline' ? 'applying outline notes' : 'applying reader notes';
  return j.type;
}

async function tabChat(c, resume) {
  const id = c.story.id;
  const busy = wf.isRunning(id);
  const phase = wf.phaseOf(c);
  const log = await store.chatLog(id);
  const snapIds = new Set((await store.history(id)).map((h) => h.id));
  const allNotes = await store.notes(id);
  const notes = scoped(allNotes, 'story'), oNotes = scoped(allNotes, 'outline');
  const issue = c.story.activeIssue ? (await store.issues(id)).find((i) => i.id === c.story.activeIssue) : null;
  const acts = [];
  const dis = busy ? 'disabled' : '';
  if (phase === 'ideas') {
    acts.push(`<button class="btn pri sm" id="aLock" ${dis || (log.some((m) => m.role === 'user') ? '' : 'disabled')}>Lock idea: draft characters and outline</button>`);
    acts.push(`<button class="btn sm" id="aRefs" ${dis}>References (${(c.story.refs || []).length})</button>`);
  } else if (!c.sections.length) {
    acts.push(`<button class="btn pri sm" id="aDraft" ${dis}>Draft story</button>`);
    if (oNotes.length) acts.push(`<button class="btn sm" id="aONotes" ${dis}>Send ${oNotes.length} outline note${oNotes.length > 1 ? 's' : ''}</button>`);
  } else {
    if (oNotes.length) acts.push(`<button class="btn pri sm" id="aONotes" ${dis}>Send ${oNotes.length} outline note${oNotes.length > 1 ? 's' : ''}</button>`);
    if (wf.needsDraft(c)) acts.push(`<button class="btn pri sm" id="aSync" ${dis}>Draft story</button>`);
    if (notes.length) acts.push(`<button class="btn pri sm" id="aNotes" ${dis}>Send ${notes.length} story note${notes.length > 1 ? 's' : ''}</button>`);
  }
  const hint = {
    ideas: 'Talk through story ideas. When one is settled, lock it in to draft the characters and outline.',
    outline: 'Give feedback on the outline. When it\'s right, draft the story.',
    revise: 'Tell the agent what to change in the story or the outline.',
  }[phase];
  view.innerHTML = `${resume}
    ${issue ? `<div class="banner"><span><b>Discussing an issue:</b> ${esc(issue.problem)}</span><button class="btn sm" id="iDone">Mark resolved</button><button class="btn sm" id="iClose">Stop discussing</button></div>` : ''}
    <div class="chat" id="chatLog">${log.length ? log.map((m) => m.role === 'assistant' ? `<div class="msg assistant">${md(m.content)}</div>` : m.role === 'report' ? reportHtml(m, snapIds, c.outline) : m.role === 'trace' ? `<details class="trace"><summary>${m.steps} step${m.steps === 1 ? '' : 's'}: what the agent did</summary><pre class="raw">${esc(m.content)}</pre></details>` : `<div class="msg ${m.role}">${esc(m.content)}</div>`).join('') : `<div class="empty">${esc(hint)}</div>`}</div>
    <div class="chat-status" id="chatStatus" hidden></div>
    <div class="chat-pad" style="height:${acts.length ? 140 : 90}px"></div>
    <div class="composer"><div class="wrap">${acts.length ? `<div class="actions">${acts.join('')}</div>` : ''}<div class="in"><textarea id="msgIn" rows="1" placeholder="${esc(issue ? 'How should this be handled?' : hint)}"></textarea><button class="btn pri" id="sendBtn" ${dis}>Send</button></div></div></div>`;
  const ta = $('msgIn');
  ta.value = ls.get('draft_' + id, '');
  // Keep the space under the chat equal to the (fixed) composer's height, so the last
  // message can always scroll above it however tall the input grows.
  const pad = view.querySelector('.chat-pad'), comp = view.querySelector('.composer');
  const fitPad = () => { const atBottom = innerHeight + scrollY >= document.body.scrollHeight - 40; pad.style.height = comp.offsetHeight + 16 + 'px'; if (atBottom) window.scrollTo(0, document.body.scrollHeight); };
  new ResizeObserver(fitPad).observe(comp);
  const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, innerHeight * 0.4) + 'px'; };
  ta.addEventListener('input', () => { ls.set('draft_' + id, ta.value); grow(); });
  grow();
  const sendNow = () => {
    const t = ta.value.trim(); if (!t || wf.isRunning(id)) return;
    ta.value = ''; ls.set('draft_' + id, '');
    act(id, () => wf.send(id, t));
    setTimeout(render, 50);
  };
  $('sendBtn').onclick = sendNow;
  window.scrollTo(0, document.body.scrollHeight);
  $('aLock')?.addEventListener('click', () => act(id, async () => { await wf.lockIdea(id); await titleFromOutline(id); }));
  $('aRefs')?.addEventListener('click', () => refsSheet(c.story));
  $('aDraft')?.addEventListener('click', () => draftStoryClick(c));
  $('aSync')?.addEventListener('click', () => draftStoryClick(c));
  $('aNotes')?.addEventListener('click', () => act(id, () => wf.sendNotes(id, 'story')));
  $('aONotes')?.addEventListener('click', () => act(id, () => wf.sendNotes(id, 'outline')));
  $('chatStatus').onclick = (e) => { const b = e.target.closest('[data-st]'); if (!b) return; b.dataset.st === 'details' ? showDetails() : stopOrDismiss(); };
  paintStatus();
  $('chatLog').onclick = async (e) => {
    const sid = +e.target.dataset.undoSnap; if (!sid) return;
    const newer = (await store.history(id)).filter((h) => h.id > sid).length;
    if (!(await confirmSheet(newer ? `Undo this change? The ${newer} change${newer > 1 ? 's' : ''} made after it will be undone too.` : 'Undo this change?', 'Undo'))) return;
    const n = await store.undoTo(id, sid); toast(`Undone (${n} change${n > 1 ? 's' : ''}).`); render();
  };
  $('iDone')?.addEventListener('click', async () => { await wf.setIssue(issue.id, 'fixed'); render(); });
  $('iClose')?.addEventListener('click', async () => { await wf.closeIssueChat(id); render(); });
}
function reportHtml(m, snapIds, outline) {
  const fmt = (n) => n == null ? '—' : n.toLocaleString();
  const rows = (m.rows || []).map((r) => {
    const what = r.before == null ? `new, ${fmt(r.after)} words` : r.after == null ? `deleted (${fmt(r.before)} words)` : r.before === r.after ? `${fmt(r.after)} words` : `${fmt(r.before)} → ${fmt(r.after)} words`;
    return `<div class="${r.shrank ? 'shrank' : ''}">${r.shrank ? '⚠ ' : ''}${esc(fileLabel(r.path, outline))}: ${what}${r.shrank ? ` (−${Math.round((1 - r.after / r.before) * 100)}%)` : ''}</div>`;
  }).join('');
  const live = snapIds.has(m.snapshotId);
  return `<div class="report">${rows}${live ? `<button class="link" data-undo-snap="${m.snapshotId}">Undo</button>` : '<span class="muted">Undone</span>'}</div>`;
}
async function titleFromOutline(id) {
  const story = await store.getStory(id);
  const o = await store.readFile(id, 'outline.md');
  const m = o?.match(/^#\s+(.+)$/m);
  if (m && story.title === 'Untitled story') { story.title = m[1].trim(); await store.saveStory(story); }
}

async function refsSheet(story) {
  const others = (await store.listStories()).filter((s) => s.id !== story.id);
  sheet(`<h2>Reference stories</h2><p class="muted">Their full text is sent with idea discussions.</p>
    ${others.map((s) => `<label class="list-row"><input type="checkbox" value="${esc(s.id)}" ${(story.refs || []).includes(s.id) ? 'checked' : ''}><div>${esc(s.title)}</div></label>`).join('') || '<p class="muted">No other stories yet.</p>'}
    <div class="row" style="margin-top:12px"><button class="btn pri" id="refSave">Save</button></div>`, (el) => {
    el.querySelector('#refSave').onclick = async () => {
      const s = await store.getStory(story.id);
      s.refs = [...el.querySelectorAll('input:checked')].map((i) => i.value);
      await store.saveStory(s); closeSheet(); render();
    };
  });
}

async function tabOutline(c, resume) {
  const id = c.story.id;
  const sync = wf.outOfSync(c);
  const need = wf.needsDraft(c);
  const busy = wf.isRunning(id);
  const notes = scoped(await store.notes(id), 'outline');
  const secWords = Object.fromEntries(c.sections.map((f) => [+f.path.match(/\d+/)[0], f.content.trim() ? f.content.trim().split(/\s+/).length : 0]));
  view.innerHTML = `${resume}${alignBanner(c)}
    ${sync ? `<div class="banner"><span><span class="badge warn">Out of sync</span> The outline changed since the draft was written.</span></div>` : ''}
    <div class="reader-bar">${notes.length ? `<button class="btn pri sm" id="oSend" ${busy ? 'disabled' : ''}>Send ${notes.length} note${notes.length > 1 ? 's' : ''}</button><button class="btn sm" id="oList">Notes</button>` : ''}<button class="btn ${need && !notes.length ? 'pri' : ''} sm" id="oDraft" ${busy || !need ? 'disabled' : ''}>Draft story</button></div>
    ${c.outline && !need ? '<p class="muted" style="text-align:right;margin:-4px 0 8px">The draft matches this outline.</p>' : ''}
    <div class="row" style="justify-content:flex-end;margin-bottom:6px"><button class="link" id="foldAll">Collapse all</button><button class="link" id="openAll">Expand all</button></div>
    <div id="planDoc">
      <div class="card" data-file="characters.md"><h3 class="fold-title">Characters</h3>${c.characters?.trim() ? foldDoc(c.characters, { id, file: 'characters.md' }) : '<p class="muted">No characters yet. They\'re drafted along with the outline, or ask for them in Chat.</p>'}</div>
      <div class="card" data-file="outline.md">${c.outline ? foldDoc(c.outline, { id, file: 'outline.md', words: secWords }) : '<p class="muted">No outline yet.</p>'}</div>
    </div>
    <p class="muted">Select text in the characters or outline to leave a note for the agent, or describe a change in Chat.</p>
    <button class="btn pri fab" id="noteFab" hidden>Note for agent</button>`;
  $('oSend')?.addEventListener('click', () => act(id, () => wf.sendNotes(id, 'outline')));
  $('oList')?.addEventListener('click', () => notesSheet(id, 'outline'));
  $('oDraft')?.addEventListener('click', () => draftStoryClick(c));
  bindFolds(id); bindAlign(c);
  if (c.outline || c.characters) { noteSelection(id, 'outline', $('planDoc'), '[data-file]'); await showNoteHighlights(id, 'outline', $('planDoc'), '[data-file]'); }
}

// Outline and characters as foldable blocks: one per "## " heading, header always visible.
// Fold state is remembered per story and file.
function foldDoc(text, { id, file, words = {} }) {
  const state = ls.get(`fold_${id}_${file}`, {});
  const lines = String(text).split('\n');
  let starts;
  if (file === 'outline.md') starts = outlineSections(text).map((x) => ({ line: x.line, title: x.heading, n: x.n }));
  else starts = lines.map((l, i) => { const m = l.match(/^##\s+(.*)$/); return m ? { line: i, title: m[1].trim() } : null; }).filter(Boolean);
  const first = starts.length ? starts[0].line : lines.length;
  let pre = lines.slice(0, first);
  if (file === 'characters.md') pre = pre.filter((l) => !/^#\s+/.test(l));
  const head = pre.join('\n').trim() ? `<div class="md">${md(pre.join('\n'))}</div>` : '';
  return head + starts.map((b, i) => {
    const body = lines.slice(b.line + 1, i + 1 < starts.length ? starts[i + 1].line : lines.length).join('\n').trim();
    const w = file === 'outline.md' && b.n && words[b.n] != null ? `<span class="muted fold-meta">${words[b.n].toLocaleString()} words</span>` : '';
    const open = state[i] ?? false;
    return `<details class="fold" data-fold="${i}" data-file-key="${esc(file)}" ${open ? 'open' : ''}><summary><span class="fold-name">${inline(b.title)}</span>${w}</summary><div class="md fold-body">${body ? md(body) : '<p class="muted">Empty.</p>'}</div></details>`;
  }).join('');
}
function bindFolds(id) {
  const save = (d) => { const k = `fold_${id}_${d.dataset.fileKey}`; const st = ls.get(k, {}); st[d.dataset.fold] = d.open; ls.set(k, st); };
  view.querySelectorAll('details.fold').forEach((d) => d.addEventListener('toggle', () => save(d)));
  const all = (open) => view.querySelectorAll('details.fold').forEach((d) => { d.open = open; save(d); });
  $('foldAll')?.addEventListener('click', () => all(false));
  $('openAll')?.addEventListener('click', () => all(true));
}

function alignBanner(c) {
  if (!wf.partsMismatch(c)) return '';
  const n = parseOutline(c.outline).length;
  return `<div class="banner"><span><span class="badge warn">Parts don't match</span> The prose is in ${c.sections.length} part${c.sections.length > 1 ? 's' : ''} but the outline has ${n} sections.</span><button class="btn pri sm" data-align ${wf.isRunning(c.story.id) ? 'disabled' : ''}>Line up parts</button></div>`;
}
function bindAlign(c) {
  view.querySelector('[data-align]')?.addEventListener('click', async () => {
    if (await confirmSheet('Split the prose into one part per outline section? The agent only finds where each section starts; the text itself is not changed, and you can undo it from History.', 'Line up parts')) act(c.story.id, () => wf.alignParts(c.story.id));
  });
}

// Draft story: writes the draft if there is none, otherwise updates it to match the outline.
async function draftStoryClick(c) {
  const id = c.story.id;
  const fresh = await wf.load(id);
  if (!fresh.sections.length) {
    if (await confirmSheet('Draft the story from this outline now?', 'Draft story')) act(id, () => wf.draftStory(id));
  } else if (await confirmSheet('Update the draft to match the current outline? The agent rewrites what the change affects, including knock-on effects in later sections, and leaves the rest as it is.', 'Draft story')) {
    act(id, () => wf.syncDraft(id));
  }
}

// Notes for the agent: select text, tap the button, write the note.
function scoped(notes, scope) { return notes.filter((n) => (['outline.md', 'characters.md'].includes(n.file) ? 'outline' : 'story') === scope); }
function noteSelection(id, tab, container, fileSel) {
  const fab = $('noteFab');
  let sel = null;
  document.onselectionchange = () => {
    if (cur.tab !== tab) return;
    const s = document.getSelection();
    const text = s?.toString().trim();
    const node = s?.anchorNode?.parentElement?.closest(fileSel);
    if (text && node && container.contains(node)) { sel = { file: node.dataset.file, quote: text }; fab.hidden = false; }
    else if (!$('sheetWrap').hidden) { /* keep selection while the sheet is open */ }
    else fab.hidden = true;
  };
  fab.onclick = () => {
    if (!sel) return;
    const pick = sel;
    sheet(`<h2>Note for agent</h2><blockquote class="muted" style="font-family:var(--serif)">${esc(pick.quote.length > 400 ? pick.quote.slice(0, 400) + '…' : pick.quote)}</blockquote>
      <textarea id="noteIn" rows="4" placeholder="What should change here?"></textarea>
      <div class="row" style="margin-top:10px"><button class="btn pri" id="noteSave">Add note</button><button class="btn" id="noteCancel">Cancel</button></div>`, (el) => {
      el.querySelector('#noteIn').focus();
      el.querySelector('#noteCancel').onclick = closeSheet;
      el.querySelector('#noteSave').onclick = async () => {
        const note = el.querySelector('#noteIn').value.trim(); if (!note) return;
        await store.saveNote({ storyId: id, file: pick.file, quote: pick.quote, note, ts: Date.now() });
        closeSheet(); document.getSelection()?.removeAllRanges(); fab.hidden = true;
        toast('Note added.'); render();
      };
    });
  };
}

// ---------- reader ----------
const RS = { sizes: [16, 17, 18, 19, 20, 22, 24, 26], spacing: [1.5, 1.7, 1.9] };
async function tabRead(c, resume) {
  const id = c.story.id;
  const pref = ls.get('reader', { size: 3, spacing: 1, theme: 'auto' });
  if (pref.theme !== 'auto') document.body.classList.add('r-' + pref.theme);
  const notes = scoped(await store.notes(id), 'story');
  const titles = parseOutline(c.outline);
  const showParts = pref.parts !== false;
  const sections = c.sections.map((f) => {
    const n = +f.path.match(/\d+/)[0];
    const t = titles[n - 1]?.title;
    const paras = []; let first = true;
    for (const block of f.content.split(/\n\s*\n/)) {
      const b = block.trim(); if (!b) continue;
      if (/^(\* \* \*|\*\*\*|---)$/.test(b)) { paras.push('<hr>'); first = true; continue; }
      paras.push(`<p class="${first ? 'first' : ''}">${inline(b.replace(/\n/g, ' '))}</p>`); first = false;
    }
    const head = showParts ? `<h2 class="part"><span>${n}</span>${t ? esc(t) : ''}</h2>` : '';
    return `<section data-file="${esc(f.path)}" class="${showParts ? 'with-part' : ''}">${head}${paras.join('')}</section>`;
  }).join('');
  view.innerHTML = `${resume}${alignBanner(c)}
    <div class="reader-bar">
      ${notes.length ? `<button class="btn pri sm" id="rSend" ${wf.isRunning(id) ? 'disabled' : ''}>Send ${notes.length} note${notes.length > 1 ? 's' : ''}</button><button class="btn sm" id="rList">Notes</button>` : ''}
      <button class="btn sm" id="rA" aria-label="Text settings">Aa</button>
    </div>
    ${c.sections.length ? `<article class="reader" id="reader" style="--rs:${RS.sizes[pref.size]}px;--rl:${RS.spacing[pref.spacing]}"><h1 class="rt">${esc(c.story.title)}</h1>${sections}</article>`
      : '<div class="empty">Nothing to read yet. Draft the story first.</div>'}
    <button class="btn pri fab" id="noteFab" hidden>Note for agent</button>`;
  const key = 'pos_' + id;
  const pos = ls.get(key, 0);
  requestAnimationFrame(() => window.scrollTo(0, pos * document.body.scrollHeight));
  const onScroll = () => { if (cur.tab === 'read' && cur.storyId === id) ls.set(key, window.scrollY / Math.max(1, document.body.scrollHeight)); };
  window.onscroll = onScroll;
  $('rA').onclick = () => readerSettings(pref);
  bindAlign(c);
  $('rSend')?.addEventListener('click', () => act(id, () => wf.sendNotes(id, 'story')));
  $('rList')?.addEventListener('click', () => notesSheet(id, 'story'));
  if ($('reader')) { noteSelection(id, 'read', $('reader'), 'section[data-file]'); await showNoteHighlights(id, 'story', $('reader'), 'section[data-file]'); }
}
function readerSettings(pref) {
  const save = () => { ls.set('reader', pref); render(); };
  sheet(`<h2>Text</h2>
    <label class="f">Size</label><div class="row"><button class="btn" data-a="s-">A−</button><button class="btn" data-a="s+">A+</button></div>
    <label class="f">Line spacing</label><div class="row">${['Compact', 'Normal', 'Loose'].map((l, i) => `<button class="btn ${pref.spacing === i ? 'pri' : ''}" data-sp="${i}">${l}</button>`).join('')}</div>
    <label class="f">Part titles</label><div class="row"><button class="btn ${pref.parts !== false ? 'pri' : ''}" data-pt="1">Show</button><button class="btn ${pref.parts === false ? 'pri' : ''}" data-pt="0">Hide</button></div>
    <label class="f">Theme</label><div class="row">${['auto', 'light', 'sepia', 'dark'].map((t) => `<button class="btn ${pref.theme === t ? 'pri' : ''}" data-th="${t}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div>`, (el) => {
    el.onclick = (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.a === 's-') pref.size = Math.max(0, pref.size - 1);
      if (b.dataset.a === 's+') pref.size = Math.min(RS.sizes.length - 1, pref.size + 1);
      if (b.dataset.sp) pref.spacing = +b.dataset.sp;
      if (b.dataset.th) pref.theme = b.dataset.th;
      if (b.dataset.pt) pref.parts = b.dataset.pt === '1';
      save(); readerSettings(pref);
    };
  });
}
// Pending notes show as highlights on their passages. Tap one to read, edit or remove it.
// Matching ignores whitespace, so a note still finds its passage across paragraph breaks.
function highlightQuote(root, quote, attrs) {
  const nodes = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n; (n = walker.nextNode());) if (!n.parentElement.closest('summary, h2.part')) nodes.push(n);
  const map = []; let flat = '';
  nodes.forEach((n, ni) => { for (let k = 0; k < n.data.length; k++) if (!/\s/.test(n.data[k])) { map.push([ni, k]); flat += n.data[k]; } });
  const q = quote.replace(/\s+/g, '').replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  const i = flat.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").indexOf(q);
  if (!q || i < 0) return false;
  const [sn, so] = map[i], [en, eo] = map[i + q.length - 1];
  for (let ni = en; ni >= sn; ni--) {
    let node = nodes[ni];
    const a = ni === sn ? so : 0, b = ni === en ? eo + 1 : node.data.length;
    if (b <= a || !node.data.slice(a, b).trim()) continue;
    if (b < node.data.length) node.splitText(b);
    if (a > 0) node = node.splitText(a);
    const mark = document.createElement('mark');
    mark.className = 'note-hl';
    for (const [k, v] of Object.entries(attrs)) mark.dataset[k] = v;
    node.parentNode.insertBefore(mark, node); mark.appendChild(node);
  }
  return true;
}
async function showNoteHighlights(id, scope, container, fileSel) {
  const notes = scoped(await store.notes(id), scope);
  for (const n of notes) {
    const box = [...container.querySelectorAll(fileSel)].find((el) => el.dataset.file === n.file);
    if (box) highlightQuote(box, n.quote, { note: n.id });
  }
  container.querySelectorAll('details.fold').forEach((d) => { if (d.querySelector('mark.note-hl')) d.classList.add('has-note'); });
  container.addEventListener('click', (e) => {
    const m = e.target.closest('mark.note-hl');
    if (!m || String(document.getSelection()).trim()) return;
    e.preventDefault();
    editNoteSheet(id, +m.dataset.note);
  });
}
async function editNoteSheet(id, noteId) {
  const n = (await store.notes(id)).find((x) => x.id === noteId);
  if (!n) return render();
  sheet(`<h2>Note for agent</h2><blockquote class="muted" style="font-family:var(--serif)">${esc(n.quote.length > 400 ? n.quote.slice(0, 400) + '…' : n.quote)}</blockquote>
    <textarea id="noteEdit" rows="4">${esc(n.note)}</textarea>
    <div class="row" style="margin-top:10px"><button class="btn pri" id="noteUpd">Save</button><button class="btn bad" id="noteDel">Remove note</button><button class="btn" id="noteX">Close</button></div>`, (el) => {
    el.querySelector('#noteX').onclick = closeSheet;
    el.querySelector('#noteUpd').onclick = async () => {
      const t = el.querySelector('#noteEdit').value.trim(); if (!t) return;
      await store.saveNote({ ...n, note: t }); closeSheet(); toast('Note updated.'); render();
    };
    el.querySelector('#noteDel').onclick = async () => { await store.deleteNote(n.id); closeSheet(); toast('Note removed.'); render(); };
  });
}

async function notesSheet(id, scope) {
  const notes = scoped(await store.notes(id), scope);
  sheet(`<h2>${scope === 'outline' ? 'Outline notes' : 'Story notes'} for the agent</h2>${notes.map((n) => `<div class="list-row"><div data-go="${n.id}" style="cursor:pointer"><div class="muted" style="font-family:var(--serif)">“${esc(n.quote.slice(0, 160))}${n.quote.length > 160 ? '…' : ''}”</div><div>${esc(n.note)}</div></div><button class="btn sm" data-edit="${n.id}">Edit</button></div>`).join('') || '<p class="muted">No notes.</p>'}`, (el) => {
    el.onclick = async (e) => {
      const ed = e.target.closest('[data-edit]')?.dataset.edit, go = e.target.closest('[data-go]')?.dataset.go;
      if (ed) { editNoteSheet(id, +ed); return; }
      if (go) {
        closeSheet();
        const m = view.querySelector(`mark.note-hl[data-note="${go}"]`);
        if (m) { m.closest('details')?.setAttribute('open', ''); m.scrollIntoView({ block: 'center', behavior: 'smooth' }); m.classList.add('flash'); setTimeout(() => m.classList.remove('flash'), 1200); }
      }
    };
  });
}

// ---------- issues ----------
async function tabIssues(c, resume, issues) {
  const id = c.story.id;
  const open = issues.filter((i) => i.status === 'open');
  const pending = issues.filter((i) => i.status === 'pending');
  const fixed = issues.filter((i) => i.status === 'fixed').reverse();
  const ignored = issues.filter((i) => i.status === 'ignored');
  const busy = wf.isRunning(id);
  const item = (i, btns) => `<div class="card issue"><div class="row" style="justify-content:space-between"><span class="badge">${esc(i.type)}</span><span class="muted">${esc(i.file ? fileLabel(i.file, c.outline) : 'Whole story')} · ${esc(i.model)}</span></div>
    <div style="margin-top:6px">${esc(i.problem)}</div>${i.quote ? `<blockquote>${esc(i.quote)}</blockquote>` : ''}${i.note ? `<div class="issue-note"><b>Your note:</b> ${esc(i.note)}</div>` : ''}${i.replacement && i.status === 'fixed' ? `<div class="muted">Replaced with: <span style="font-family:var(--serif)">${esc(i.replacement)}</span></div>` : ''}
    ${btns ? `<div class="row" style="margin-top:8px">${btns}</div>` : ''}</div>`;
  view.innerHTML = `${resume}
    <div class="actions"><button class="btn pri sm" id="iRun" ${busy || !c.sections.length ? 'disabled' : ''}>Run checks</button><button class="btn sm" id="iOut" ${busy || !c.outline?.trim() ? 'disabled' : ''}>Check outline</button><button class="btn sm" id="iHum" ${busy || !c.sections.length ? 'disabled' : ''}>Run humanizer</button></div>
    <h2>Open (${open.length})</h2>
    ${open.length ? '<p class="muted">Add a note to say how to handle an issue; it moves to Pending. Resolve them all in one run.</p>' : ''}
    ${open.map((i) => item(i, `<button class="btn pri sm" data-note="${i.id}">Add note</button><button class="btn sm" data-disc="${i.id}">Discuss</button><button class="btn sm" data-fix="${i.id}">Resolved</button><button class="btn sm" data-ign="${i.id}">Ignore</button>`)).join('') || '<p class="muted">Nothing needs you.</p>'}
    <h2>Pending (${pending.length})</h2>
    ${pending.length ? `<div class="actions"><button class="btn pri sm" id="iResolve" ${busy ? 'disabled' : ''}>Resolve ${pending.length} pending</button></div>` : ''}
    ${pending.map((i) => item(i, `<button class="btn sm" data-note="${i.id}">Edit note</button><button class="btn sm" data-unnote="${i.id}">Remove note</button>`)).join('') || '<p class="muted">No notes yet.</p>'}
    <details class="card"><summary>Fixed automatically and resolved (${fixed.length})</summary><div style="margin-top:10px">${fixed.map((i) => item(i, '')).join('') || '<p class="muted">None yet.</p>'}</div></details>
    <details class="card"><summary>Ignored (${ignored.length})</summary><div style="margin-top:10px">${ignored.map((i) => item(i, `<button class="btn sm" data-reopen="${i.id}">Reopen</button>`)).join('') || '<p class="muted">None.</p>'}</div></details>`;
  $('iRun').onclick = () => act(id, () => wf.runChecks(id));
  $('iHum').onclick = () => act(id, () => wf.runHumanizer(id));
  $('iOut').onclick = () => act(id, () => wf.checkOutline(id));
  if ($('iResolve')) $('iResolve').onclick = () => act(id, () => wf.resolvePending(id));
  view.onclick = async (e) => {
    const d = e.target.dataset;
    if (d.note) {
      const it = issues.find((x) => x.id === +d.note);
      sheet(`<h2>How should this be handled?</h2><p class="muted">${esc(it.problem)}</p><textarea id="inote" rows="5" placeholder="e.g. Keep her answer but move it after the storm.">${esc(it.note || '')}</textarea><div class="row" style="margin-top:10px"><button class="btn pri" id="inSave">Save</button><button class="btn" id="inX">Cancel</button></div>`, (el) => {
        const ta = el.querySelector('#inote'); ta.focus();
        el.querySelector('#inX').onclick = closeSheet;
        el.querySelector('#inSave').onclick = async () => {
          const note = ta.value.trim(); if (!note) return;
          await store.saveIssue({ ...it, note, status: 'pending' }); closeSheet(); render();
        };
      });
    }
    else if (d.unnote) { const it = issues.find((x) => x.id === +d.unnote); const { note, ...rest } = it; await store.saveIssue({ ...rest, status: 'open' }); render(); }
    else if (d.disc) { await wf.openIssueChat(id, +d.disc); location.hash = `#/s/${id}/chat`; }
    else if (d.fix) { await wf.setIssue(+d.fix, 'fixed'); render(); }
    else if (d.ign) { await wf.setIssue(+d.ign, 'ignored'); render(); }
    else if (d.reopen) { await wf.setIssue(+d.reopen, 'open'); render(); }
  };
}

// ---------- more ----------
async function tabMore(c, resume) {
  view.onclick = null;
  const id = c.story.id;
  const settings = await store.getSettings();
  const hist = await store.history(id);
  const u = c.story.usage || { in: 0, out: 0, cost: 0 };
  const words = await store.wordCount(id);
  const busy = wf.isRunning(id);
  view.innerHTML = `${resume}
    <h2>Title</h2>
    <div class="row"><input type="text" id="mTitle" value="${esc(c.story.title)}"><button class="btn" id="mTitleSave">Rename</button></div>
    <h2>Standing instructions</h2>
    <p class="muted">Sent with every request for this story: voice, point of view, tense, length, things to avoid.</p>
    <textarea id="mNotes" rows="5" placeholder="e.g. Close third person, past tense. Spare, concrete prose. No epilogues.">${esc(c.notes || '')}</textarea>
    <div class="row" style="margin-top:8px"><button class="btn" id="mNotesSave">Save instructions</button></div>
    <h2>History</h2>
    <p class="muted">Every agent change is recorded. Restoring undoes that change and everything after it.</p>
    <div class="card">${hist.slice(0, 40).map((h, i) => `<div class="list-row"><div><div>${esc(h.label)}</div><div class="muted">${ago(h.ts)} · ${Object.keys(h.files).map((f) => esc(fileLabel(f, c.outline))).join(', ')}</div></div><button class="btn sm" data-undo="${h.id}" ${busy ? 'disabled' : ''}>${i === 0 ? 'Undo' : 'Restore before'}</button></div>`).join('') || '<p class="muted">No changes yet.</p>'}</div>
    <h2>Models for this story</h2>
    ${Object.entries(store.STEP_NAMES).map(([k, n]) => `<label class="f">${n}</label><select data-step="${k}">${modelOptions(settings, c.story.models?.[k], { allowDefault: true })}</select>`).join('')}
    <h2>Usage</h2>
    <table class="kv"><tr><td>Words</td><td>${words.toLocaleString()}</td></tr><tr><td>Tokens in / out</td><td>${u.in.toLocaleString()} / ${u.out.toLocaleString()}</td></tr><tr><td>Estimated cost</td><td>${money(u.cost)}</td></tr></table>
    <h2>Story</h2>
    <div class="row">
      <button class="btn" id="mExport">Export story</button>
      <button class="btn" id="mRedraft" ${busy || !c.outline ? 'disabled' : ''}>Redraft from outline</button>
      <button class="btn" id="mClearChat">Clear chat</button>
      <button class="btn bad" id="mDelete">Delete story</button>
    </div>`;
  $('mTitleSave').onclick = async () => { const s = await store.getStory(id); s.title = $('mTitle').value.trim() || s.title; await store.saveStory(s); toast('Renamed.'); render(); };
  $('mNotesSave').onclick = async () => {
    const ch = store.beginChange(id, 'Standing instructions');
    await store.writeFile(id, 'notes.md', $('mNotes').value, ch); await store.commitChange(ch); toast('Saved.');
  };
  view.querySelectorAll('select[data-step]').forEach((sel) => sel.onchange = async () => {
    const s = await store.getStory(id); s.models = s.models || {};
    if (sel.value) s.models[sel.dataset.step] = sel.value; else delete s.models[sel.dataset.step];
    await store.saveStory(s); toast('Saved.');
  });
  view.querySelectorAll('[data-undo]').forEach((b) => b.onclick = async () => {
    const n = await store.undoTo(id, +b.dataset.undo); toast(`Restored (${n} change${n > 1 ? 's' : ''} undone).`); render();
  });
  $('mExport').onclick = async () => download(await exportZip([id]), `${c.story.title.replace(/[^\w -]+/g, '').trim() || 'story'}.zip`);
  $('mRedraft').onclick = async () => { if (await confirmSheet('Redraft the whole story from the current outline? The current draft can be restored from History.', 'Redraft')) act(id, () => wf.draftStory(id)); };
  $('mClearChat').onclick = async () => { if (await confirmSheet('Clear the chat log? Files are not affected.', 'Clear')) { await store.clearChat(id); render(); } };
  $('mDelete').onclick = async () => { if (await confirmSheet(`Delete "${c.story.title}" and everything in it? This can't be undone.`, 'Delete', true)) { await db.deleteStory(id); location.hash = '#/'; } };
}

// ---------- settings ----------
const CHECK_TYPES = { structural: 'Structural', continuity: 'Continuity', prose: 'Prose', custom: 'Custom' };
async function renderSettings(sub) {
  $('back').hidden = false; $('settingsLink').hidden = true;
  if (sub === 'add') return renderAddModel();
  $('title').textContent = 'Settings';
  const s = await store.getSettings();
  view.onclick = null;
  view.innerHTML = `
    <h2>System prompt</h2>
    <p class="muted">Your standing instructions, sent with every request for every story. Each story can add its own under More → Standing instructions.</p>
    <textarea id="sysPrompt" rows="8">${esc(s.systemPrompt)}</textarea>
    <div class="row" style="margin-top:8px"><button class="btn" id="sysSave">Save</button><button class="btn" id="sysReset">Reset to default</button></div>

    <h2>Providers</h2>
    ${s.providers.map((p, i) => `<div class="card"><h3>${esc(p.name)}</h3><div class="muted">${esc(p.baseUrl)}</div>
      <label class="f">API key</label><input type="password" data-key="${i}" value="${esc(p.key)}" autocomplete="off" placeholder="Paste key">
      ${p.id !== 'venice' ? `<div class="row" style="margin-top:8px"><button class="btn sm bad" data-delprov="${i}">Remove provider</button></div>` : ''}</div>`).join('')}
    <details class="card"><summary>Add an OpenAI-compatible provider</summary>
      <label class="f">Name</label><input type="text" id="pName" placeholder="NanoGPT">
      <label class="f">Base URL</label><input type="text" id="pUrl" placeholder="https://…/v1">
      <div class="row" style="margin-top:10px"><button class="btn" id="pAdd">Add provider</button></div></details>

    <h2>My models</h2>
    <div class="card">${s.models.map((m, i) => `<div class="list-row"><div><div>${esc(m.label)}</div><div class="muted">${esc(m.provider)} · ${esc(m.id)}${m.price ? ` · $${m.price.in}/$${m.price.out}` : ''}</div></div>
      <span class="badge ${m.tools === 'ok' ? 'ok' : m.tools === 'fail' ? 'bad' : 'warn'}">${m.tools === 'ok' ? 'Edits OK' : m.tools === 'fail' ? 'Text only' : 'Untested'}</span>
      <button class="btn sm" data-test="${i}">Test</button><button class="btn sm" data-rm="${i}" aria-label="Remove">✕</button></div>`).join('')}
      <div class="row" style="margin-top:10px"><a class="btn pri" href="#/settings/add">Add model</a></div></div>

    <h2>Default model for each step</h2>
    ${Object.entries(store.STEP_NAMES).map(([k, n]) => `<label class="f">${n}</label><select data-step="${k}">${modelOptions(s, s.steps[k], { needTools: k !== 'ideas' && k !== 'draft' })}</select>`).join('')}

    <h2>Thinking level</h2>
    <p class="muted">How much a reasoning model thinks before answering, per step. <b>Model's default</b> sends nothing (DeepSeek V4.1 Flash defaults to high). Lower is faster and cheaper; higher plans more. Not every model accepts every level; a model that rejects one shows an error naming it.</p>
    ${Object.entries(store.THINKING_STEPS).map(([k, n]) => `<label class="f">${n}</label><select data-think="${k}">${Object.entries(store.THINKING_LEVELS).map(([v, l]) => `<option value="${v}" ${(s.thinking[k] || 'default') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`).join('')}

    <h2>Check pipeline</h2>
    <p class="muted">Each pass reviews the whole story, fixes what it can and flags the rest. Passes run in order; the list repeats.</p>
    <div id="passes">${s.checks.passes.map((p, i) => `<div class="pass"><select data-ptype="${i}">${Object.entries(CHECK_TYPES).map(([k, n]) => `<option value="${k}" ${p.type === k ? 'selected' : ''}>${n}</option>`).join('')}</select><select data-pmodel="${i}">${modelOptions(s, p.model)}</select><button class="btn" data-prm="${i}" aria-label="Remove pass">✕</button></div>`).join('')}</div>
    <div class="row"><button class="btn sm" id="passAdd">Add pass</button></div>
    <label class="f">Repeat the list</label><input type="number" id="repeats" min="1" max="5" value="${s.checks.repeats}">
    <label class="f">Most issues reported per pass</label><input type="number" id="maxIssues" min="5" max="200" value="${s.checks.maxIssues}">
    <label class="row" style="margin-top:12px;gap:8px"><input type="checkbox" id="outlineFirst" ${s.checks.outlineFirst !== false ? 'checked' : ''}> Check the outline's structure first; if it has problems, stop and report them instead of checking the prose</label>
    <label class="f">Custom check instructions (for "Custom" passes)</label><textarea id="custom" rows="3">${esc(s.checks.custom)}</textarea>

    <h2>Humanizer</h2>
    <p class="muted">Runs on demand from a story's Issues tab (<b>Run humanizer</b>). Rewords AI-writing patterns in the prose as targeted edits, using a fiction adaptation of the <a href="https://github.com/blader/humanizer">Humanizer</a> skill. It may trim padding but never description; edits that would cut a passage by more than 40% are held for you in Issues.</p>
    <label class="f">Humanizer model</label><select id="humModel">${modelOptions(s, s.humanizer.model)}</select>
    <details class="card" style="margin-top:12px"><summary>Humanizer instructions${s.humanizer.skill?.trim() ? ' (edited)' : ''}</summary>
      <textarea id="humSkill" rows="16" style="margin-top:10px;font-size:14px" placeholder="Loading…"></textarea>
      <div class="row" style="margin-top:8px"><button class="btn" id="humSave">Save</button><button class="btn" id="humReset">Reset to default</button></div></details>

    <h2>Writing</h2>
    <label class="f">Temperature for drafting and ideas</label><input type="number" id="tW" step="0.1" min="0" max="2" value="${s.temps.writing}">
    <label class="f">Temperature for edits</label><input type="number" id="tE" step="0.1" min="0" max="2" value="${s.temps.editing}">
    <label class="f">Temperature for checks</label><input type="number" id="tC" step="0.1" min="0" max="2" value="${s.temps.checks}">
    <label class="f">Max output tokens per request (guards against runaway generation; includes thinking)</label><input type="number" id="maxOut" min="4000" step="1000" value="${s.maxOutputTokens}">
    <label class="f">Chat turns sent with each request</label><input type="number" id="hist" min="2" max="40" value="${s.historyTurns}">

    <h2>Backup</h2>
    <p class="muted">Last export: ${ago(s.lastExport)}</p>
    <div class="row"><button class="btn" id="expAll2">Export all stories</button><label class="btn" style="display:inline-grid;place-items:center">Import<input type="file" id="imp" accept=".zip" hidden></label></div>
    <p class="muted" style="margin-top:24px">Storybuilder ${VERSION}</p>`;

  const save = async () => { await store.saveSettings(s); };
  $('sysSave').onclick = async () => { s.systemPrompt = $('sysPrompt').value; await save(); toast('System prompt saved.'); };
  $('sysReset').onclick = async () => { if (await confirmSheet('Replace your system prompt with the default?', 'Reset')) { s.systemPrompt = DEFAULT_SYSTEM_PROMPT; await save(); render(); } };
  view.querySelectorAll('[data-key]').forEach((el) => el.onchange = async () => { s.providers[+el.dataset.key].key = el.value.trim(); await save(); toast('Key saved.'); });
  view.querySelectorAll('[data-delprov]').forEach((el) => el.onclick = async () => { s.providers.splice(+el.dataset.delprov, 1); await save(); render(); });
  $('pAdd').onclick = async () => {
    const name = $('pName').value.trim(), url = $('pUrl').value.trim();
    if (!name || !/^https:\/\//.test(url)) return toast('Enter a name and an https:// base URL.');
    s.providers.push({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + Date.now().toString(36).slice(-3), name, baseUrl: url, key: '' });
    await save(); render();
  };
  view.querySelectorAll('[data-rm]').forEach((el) => el.onclick = async () => {
    if (s.models.length <= 1) return toast('Keep at least one model.');
    const m = s.models[+el.dataset.rm];
    if (!(await confirmSheet(`Remove ${m.label} from My models?`, 'Remove'))) return;
    s.models.splice(+el.dataset.rm, 1);
    for (const k of Object.keys(s.steps)) if (s.steps[k] === m.key) s.steps[k] = s.models[0].key;
    for (const p of s.checks.passes) if (p.model === m.key) p.model = s.models[0].key;
    await save(); render();
  });
  view.querySelectorAll('[data-test]').forEach((el) => el.onclick = () => runModelCheck(s, s.models[+el.dataset.test]));
  $('maxIssues').onchange = async (e) => { const v = Math.max(5, Math.min(200, +e.target.value || 50)); s.checks.maxIssues = v; e.target.value = v; await save(); toast('Saved.'); };
  $('outlineFirst').onchange = async (e) => { s.checks.outlineFirst = e.target.checked; await save(); toast('Saved.'); };
  view.querySelectorAll('select[data-think]').forEach((el) => el.onchange = async () => { s.thinking[el.dataset.think] = el.value; await save(); toast('Saved.'); });
  view.querySelectorAll('select[data-step]').forEach((el) => el.onchange = async () => { s.steps[el.dataset.step] = el.value; await save(); toast('Saved.'); });
  view.querySelectorAll('[data-ptype]').forEach((el) => el.onchange = async () => { s.checks.passes[+el.dataset.ptype].type = el.value; await save(); });
  view.querySelectorAll('[data-pmodel]').forEach((el) => el.onchange = async () => { s.checks.passes[+el.dataset.pmodel].model = el.value; await save(); });
  view.querySelectorAll('[data-prm]').forEach((el) => el.onclick = async () => { s.checks.passes.splice(+el.dataset.prm, 1); await save(); render(); });
  $('passAdd').onclick = async () => { s.checks.passes.push({ type: 'continuity', model: s.models[0].key }); await save(); render(); };
  const num = (id, set) => $(id).onchange = async () => { const v = parseFloat($(id).value); if (!Number.isNaN(v)) { set(v); await save(); toast('Saved.'); } };
  num('repeats', (v) => (s.checks.repeats = Math.max(1, Math.min(5, Math.round(v)))));
  num('tW', (v) => (s.temps.writing = v)); num('tE', (v) => (s.temps.editing = v)); num('tC', (v) => (s.temps.checks = v));
  num('hist', (v) => (s.historyTurns = Math.max(2, Math.round(v))));
  num('maxOut', (v) => (s.maxOutputTokens = Math.max(4000, Math.round(v))));
  wf.bundledHumanizer().then((t) => { const el = $('humSkill'); if (el) el.value = s.humanizer.skill?.trim() ? s.humanizer.skill : t; }).catch(() => {});
  $('humSave').onclick = async () => { const t = $('humSkill').value; const def = await wf.bundledHumanizer(); s.humanizer.skill = t.trim() === def.trim() ? null : t; await save(); toast('Humanizer instructions saved.'); };
  $('humReset').onclick = async () => { if (await confirmSheet('Replace your humanizer instructions with the default?', 'Reset')) { s.humanizer.skill = null; await save(); render(); } };
  $('humModel').onchange = async () => { s.humanizer.model = $('humModel').value; await save(); toast('Saved.'); };
  $('custom').onchange = async () => { s.checks.custom = $('custom').value; await save(); toast('Saved.'); };
  $('expAll2').onclick = exportAll;
  $('imp').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try { const names = await importZip(f); toast(`Imported ${names.length} stor${names.length === 1 ? 'y' : 'ies'}.`); }
    catch (err) { toast(err.message, 6000); }
  };
}

async function runModelCheck(s, m) {
  sheet(`<h2>Testing ${esc(m.label)}</h2><p class="muted" id="mcStep">Starting…</p><div id="mcRes"></div>`, async (el) => {
    try {
      const r = await checkModel(s, m, (name) => { el.querySelector('#mcStep').textContent = `Running: ${name}…`; });
      const fresh = await store.getSettings();
      const mm = fresh.models.find((x) => x.key === m.key);
      if (mm) { mm.tools = r.tools; mm.json = r.json; await store.saveSettings(fresh); }
      el.querySelector('#mcStep').textContent = r.tools === 'ok' ? 'This model can edit files.' : 'This model failed the edit tests; it will be used for text only.';
      el.querySelector('#mcRes').innerHTML = `<table class="kv">${r.results.map((x) => `<tr><td>${esc(x.name)}</td><td><span class="badge ${x.pass ? 'ok' : 'bad'}">${x.pass ? 'Pass' : 'Fail'}</span> <span class="muted">${esc(x.detail || '')}</span></td></tr>`).join('')}</table><div class="row" style="margin-top:12px"><button class="btn pri" id="mcOk">Done</button></div>`;
      el.querySelector('#mcOk').onclick = () => { closeSheet(); render(); };
    } catch (e) {
      el.querySelector('#mcStep').textContent = e.message;
    }
  });
}

let catalog = { provider: null, list: [] };
async function renderAddModel() {
  $('title').textContent = 'Add model';
  $('back').href = '#/settings';
  const s = await store.getSettings();
  const p = s.providers.find((x) => x.id === (catalog.provider || s.providers[0].id)) || s.providers[0];
  view.innerHTML = `
    <label class="f">Provider</label><select id="cProv">${s.providers.map((x) => `<option value="${esc(x.id)}" ${x.id === p.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
    <div class="row" style="margin-top:10px"><button class="btn" id="cLoad">Load model list</button></div>
    <label class="f">Search</label><input type="search" id="cQ" placeholder="deepseek, uncensored, glm…">
    <div id="cList" class="card" style="margin-top:10px"><p class="muted">Load the model list to browse.</p></div>`;
  const paint = () => {
    const q = $('cQ').value.toLowerCase();
    const have = new Set(s.models.map((m) => m.key));
    const rows = catalog.provider === p.id ? catalog.list.filter((m) => !q || (m.id + ' ' + m.label).toLowerCase().includes(q)) : [];
    $('cList').innerHTML = rows.length ? rows.slice(0, 150).map((m) => `<div class="list-row"><div><div>${esc(m.label)}</div><div class="muted">${esc(m.id)}${m.price ? ` · $${m.price.in}/$${m.price.out} per 1M` : ''}</div></div>
      ${have.has(p.id + ':' + m.id) ? '<span class="badge">Added</span>' : `<button class="btn sm pri" data-add="${esc(m.id)}">Add</button>`}</div>`).join('') : `<p class="muted">${catalog.list.length ? 'No matches.' : 'Load the model list to browse.'}</p>`;
  };
  $('cProv').onchange = () => { catalog = { provider: $('cProv').value, list: [] }; render(); };
  $('cLoad').onclick = async () => {
    $('cList').innerHTML = '<p class="muted">Loading…</p>';
    try { catalog = { provider: p.id, list: await listModels(p) }; paint(); }
    catch (e) { $('cList').innerHTML = `<p class="muted">${esc(e.message)}</p>`; }
  };
  $('cQ').oninput = paint;
  $('cList').onclick = async (e) => {
    const id = e.target.dataset.add; if (!id) return;
    const m = catalog.list.find((x) => x.id === id);
    const entry = { key: p.id + ':' + id, provider: p.id, id, label: m.label, tools: 'unknown', price: m.price };
    s.models.push(entry); await store.saveSettings(s); paint();
    runModelCheck(s, entry);
  };
  paint();
}

// ---------- service worker & boot ----------
async function boot() {
  await db.open();
  db.persist();
  await store.getSettings();
  if ('serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.register('sw.js');
      let wantReload = false;
      const prompt = (w) => { $('updateBar').hidden = false; $('updateBtn').onclick = () => { wantReload = true; w.postMessage('skipWaiting'); }; };
      if (reg.waiting && navigator.serviceWorker.controller) prompt(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        w?.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) prompt(w); });
      });
      navigator.serviceWorker.addEventListener('controllerchange', () => { if (wantReload) { wantReload = false; location.reload(); } });
      setInterval(() => reg.update().catch(() => {}), 30 * 60 * 1000);
    } catch { /* offline or unsupported */ }
  }
  render();
  setTimeout(async () => { const ids = await wf.resumeInterrupted(); if (ids.length) toast('Picking up where it left off…'); }, 1500);
}
boot();
