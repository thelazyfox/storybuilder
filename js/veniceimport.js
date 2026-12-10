// Import a story from an exported Venice chat (text export, or JSON). The file is searched for
// the conversation rather than assuming one exact format. A model then picks out
// the final outline and which assistant messages hold the finished prose; the
// prose itself is copied verbatim, never rewritten.
import * as store from './store.js';
import { chat, parseJSONLoose } from './llm.js';
import { sectionPath, parseOutline, planOf, normalizeOutline } from './prompts.js';
import { partsMismatch, alignParts, load } from './workflow.js';

const ROLE_KEYS = ['role', 'sender', 'author', 'from', 'speaker', 'type'];
const TEXT_KEYS = ['content', 'text', 'message', 'body', 'parts', 'value'];

function roleOf(o) {
  for (const k of ROLE_KEYS) {
    let v = o[k];
    if (v && typeof v === 'object') v = v.role || v.name;
    if (typeof v !== 'string') continue;
    v = v.toLowerCase();
    if (/^(user|human|me|you|person)$/.test(v)) return 'user';
    if (/^(assistant|ai|bot|model|venice|character|gpt|claude|system_ai)$/.test(v)) return 'assistant';
  }
  if (typeof o.isUser === 'boolean') return o.isUser ? 'user' : 'assistant';
  if (typeof o.is_user === 'boolean') return o.is_user ? 'user' : 'assistant';
  return null;
}
function textOf(o) {
  for (const k of TEXT_KEYS) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return v;
    if (Array.isArray(v)) {
      const t = v.map((p) => (typeof p === 'string' ? p : p?.text || p?.content || '')).filter(Boolean).join('\n');
      if (t.trim()) return t;
    }
    if (v && typeof v === 'object' && typeof v.text === 'string') return v.text;
  }
  return null;
}

// Find the array that looks most like a conversation.
export function extractMessages(json) {
  let best = [];
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 12 || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      const msgs = [];
      for (const it of node) {
        if (it && typeof it === 'object' && !Array.isArray(it)) {
          const role = roleOf(it), text = textOf(it);
          if (role && text) msgs.push({ role, text });
        }
      }
      if (msgs.length > best.length) best = msgs;
      node.forEach((n) => walk(n, depth + 1));
    } else {
      Object.values(node).forEach((n) => walk(n, depth + 1));
    }
  };
  walk(json, 0);
  return best;
}
// Venice's text export:
//   # Conversation: <title>
//   ***12/10/2026, 10:41:04 AM - User:***
//   <message>
//   ---
//   ***12/10/2026, 10:41:11 AM - Venice:***
//   <message>
export function parseVeniceText(txt) {
  const lines = txt.replace(/\r\n?/g, '\n').split('\n');
  const head = /^\*\*\*(.*?)\s-\s([^*]+?):\*\*\*\s*$/;
  const title = (lines.find((l) => /^#\s+Conversation:/i.test(l)) || '').replace(/^#\s+Conversation:\s*/i, '').trim() || null;
  const msgs = [];
  let cur = null;
  const close = () => {
    if (!cur) return;
    const body = cur.lines.join('\n').replace(/\n\s*---\s*\n*$/, '').trim();
    if (body) msgs.push({ role: cur.role, text: body });
  };
  for (const l of lines) {
    const m = l.match(head);
    if (m) { close(); cur = { role: /^user$/i.test(m[2].trim()) ? 'user' : 'assistant', lines: [] }; continue; }
    if (cur) cur.lines.push(l);
  }
  close();
  return { title, msgs };
}

function titleOf(json) {
  for (const k of ['title', 'name', 'chatTitle', 'conversationTitle']) if (typeof json?.[k] === 'string' && json[k].trim()) return json[k].trim();
  return null;
}

const SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['title', 'brief', 'characters', 'outline', 'segments', 'notes'],
  properties: {
    title: { type: 'string' },
    brief: { type: 'string' },
    characters: { type: 'string' },
    outline: { type: 'string' },
    notes: { type: 'string' },
    segments: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['message', 'start', 'end'],
        properties: { message: { type: 'integer' }, start: { type: 'string' }, end: { type: 'string' } },
      },
    },
  },
};

const PROMPT = `You are importing a story that an author developed in a chat with an AI. The transcript's messages are numbered [#N].
Work out the final state of the story and reply with JSON:
- title: the story's title (make one up from the content if none was given)
- brief: brief.md, a short markdown summary of the settled idea: premise, main characters, setting, tone, point of view
- characters: characters.md, the cast, kept out of the outline. Take every character description from the chat (including any character list that sits inside the outline) and keep all their details. Format:
  # Characters
  ## <Name>
  - details as bullets (role, appearance, personality, background, relationships, arc: whatever the chat gives)
- outline: outline.md in exactly this format:
  # <Title>
  ## 1. <Section title>
  - beats
  ## 2. ...
  Start from the last iteration of the outline in the chat and reproduce it in full: keep its wording and every detail, beat and note; do not summarize or shorten it. Only reshape it into this format, and apply any changes the author asked for after that iteration. Move any character list or character descriptions out of the outline into characters; the outline's sections are story sections only. If the prose departs from the outline, keep the outline as written. If the chat has no outline, write one from the prose. It must have exactly one "## N." section per segment below, in the same order.
- segments: the finished prose, in reading order, one entry per section. For each: message = the [#N] number of the assistant message holding the final accepted version of that section's prose; start = the first 6 to 10 words of that prose, copied exactly; end = the last 6 to 10 words, copied exactly. Leave out any chatter before or after the prose. When a section was rewritten several times, use the last version the author accepted.
- notes: standing style instructions the author gave (voice, tense, POV, things to avoid), as short markdown bullets; empty string if none.`;

function locate(text, phrase, fromEnd) {
  if (!phrase) return -1;
  const norm = (s) => s.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/[–—]/g, '-');
  const t = norm(text), p = norm(phrase.trim());
  const i = fromEnd ? t.lastIndexOf(p) : t.indexOf(p);
  if (i >= 0) return fromEnd ? i + p.length : i;
  // whitespace-insensitive retry
  const re = new RegExp(p.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'g');
  const hits = [...t.matchAll(re)];
  if (!hits.length) return -1;
  const h = fromEnd ? hits[hits.length - 1] : hits[0];
  return fromEnd ? h.index + h[0].length : h.index;
}

// onStep(id, state, detail): id is one of read | find | model | create; state is active | done | error.
// opts.instructions: the author's guidance for this import. opts.outlineOnly: skip the prose.
export async function importVeniceChat(file, onStep = () => {}, opts = {}) {
  const outlineOnly = !!opts.outlineOnly;
  onStep('read', 'active', file.name);
  const raw = await file.text();
  let json = null, msgs, fileTitle = null;
  try { json = JSON.parse(raw); } catch { /* not JSON: try the text export */ }
  if (json) { msgs = extractMessages(json); fileTitle = titleOf(json); }
  else { const t = parseVeniceText(raw); msgs = t.msgs; fileTitle = t.title; }
  onStep('read', 'done', `${(raw.length / 1024).toFixed(0)} KB`);
  onStep('find', 'active');
  if (msgs.filter((m) => m.role === 'assistant').length < 1) { onStep('find', 'error', 'No conversation found'); throw new Error("Couldn't find a conversation in that file."); }
  const totalWords = msgs.reduce((n, m) => n + m.text.split(/\s+/).length, 0);
  onStep('find', 'done', `${msgs.length} messages, ${totalWords.toLocaleString()} words${fileTitle ? ` · “${fileTitle}”` : ''}`);
  const settings = await store.getSettings();
  const model = store.stepModel(settings, null, 'outline');
  const transcript = msgs.map((m, i) => `[#${i}] ${m.role.toUpperCase()}:\n${m.text}`).join('\n\n');
  let sys = PROMPT + (settings.systemPrompt?.trim() ? `\n\nThe author's standing instructions (follow them):\n${settings.systemPrompt.trim()}` : '');
  if (outlineOnly) sys += '\n\nThis import is for the plan only: produce title, brief, characters, outline and notes, and return an empty segments list. Do not look for prose.';
  if (opts.instructions?.trim()) sys += `\n\nThe author's instructions for this import. They take priority over the defaults above, including where to find the outline and how to combine versions of it:\n${opts.instructions.trim()}`;
  const base = { messages: [{ role: 'system', content: sys }, { role: 'user', content: transcript }], temperature: 0.1 };
  const t0 = Date.now();
  let got = 0, thinking = false;
  const tick = setInterval(() => onStep('model', 'active', progressText(model, t0, got, thinking)), 1000);
  onStep('model', 'active', progressText(model, t0, 0));
  const onDelta = (t, isThinking) => { got = t.length; thinking = !!isThinking && !t; };
  let res;
  try {
    try {
      res = await chat(settings, model, { ...base, response_format: { type: 'json_schema', json_schema: { name: 'story_import', strict: true, schema: SCHEMA } } }, { onDelta });
    } catch (e) {
      if (e.status !== 400) throw e;
      res = await chat(settings, model, { ...base, response_format: { type: 'json_object' } }, { onDelta });
    }
  } catch (e) { clearInterval(tick); onStep('model', 'error', e.message); throw e; }
  clearInterval(tick);
  const answer = res.choices[0].message?.content || '';
  const out = parseJSONLoose(answer);
  if (!out) {
    const cut = res.choices[0].finish_reason === 'length';
    const why = !answer.trim() ? 'The model returned an empty answer.' : cut ? 'The answer was cut off before it finished.' : "The answer wasn't valid JSON.";
    onStep('model', 'error', why);
    const err = new Error(`${model.label}: ${why} Try again, or set a different Outline model in Settings.`);
    err.raw = answer; err.finish = res.choices[0].finish_reason;
    throw err;
  }
  if (outlineOnly) out.segments = [];
  else if (!Array.isArray(out.segments) || !out.segments.length) { onStep('model', 'error', 'No prose found'); throw new Error('No finished prose was found in that chat. To bring in just the outline, choose "Outline and characters only".'); }
  if (!out.outline?.trim()) { onStep('model', 'error', 'No outline'); throw new Error('No outline came back from that chat.'); }
  onStep('model', 'done', outlineOnly ? `Outline with ${parseOutline(out.outline).length} sections in ${Math.round((Date.now() - t0) / 1000)}s` : `${out.segments.length} sections found in ${Math.round((Date.now() - t0) / 1000)}s`);

  onStep('create', 'active');
  if (out.outline) out.outline = normalizeOutline(out.outline, out.title || fileTitle);
  const story = await store.createStory(out.title || fileTitle || 'Imported story');
  const change = store.beginChange(story.id, 'Import from Venice chat');
  let approx = 0;
  for (const [i, seg] of out.segments.entries()) {
    const src = msgs[seg.message];
    if (!src) continue;
    let text = src.text;
    const a = locate(text, seg.start, false), b = locate(text, seg.end, true);
    if (a >= 0 && b > a) text = text.slice(a, b);
    else approx++;
    await store.writeFile(story.id, sectionPath(i + 1), text.trim() + '\n', change);
  }
  if (out.brief) await store.writeFile(story.id, 'brief.md', out.brief.trim() + '\n', change);
  if (out.characters?.trim()) await store.writeFile(story.id, 'characters.md', out.characters.trim() + '\n', change);
  if (out.outline) await store.writeFile(story.id, 'outline.md', out.outline.trim() + '\n', change);
  if (out.notes?.trim()) await store.writeFile(story.id, 'notes.md', out.notes.trim() + '\n', change);
  await store.commitChange(change);
  const s = await store.getStory(story.id);
  s.syncedOutline = out.outline && !outlineOnly ? planOf(out.outline, out.characters) : null;
  await store.saveStory(s);
  await store.addUsage(story.id, model, res.usage);
  const outlineCount = parseOutline(out.outline).length;
  if (opts.instructions?.trim()) await store.addChat(story.id, 'user', 'Import instructions:\n' + opts.instructions.trim());
  await store.addChat(story.id, 'system', outlineOnly ? `Imported the outline and characters from a Venice chat (${outlineCount} sections). Review them on the Outline tab, then Draft story when ready.` : `Imported from a Venice chat: ${out.segments.length} sections from ${msgs.length} messages.` +
    (approx ? ` For ${approx} section${approx > 1 ? 's' : ''} the exact start or end couldn't be matched, so the whole message was used; check those in the reader.` : ''));
  onStep('create', 'done', `“${out.title || 'Imported story'}”${approx ? `, ${approx} section(s) used whole messages` : ''}`);
  const c = await load(story.id);
  if (!outlineOnly && partsMismatch(c)) {
    onStep('align', 'active', `${c.sections.length} prose part(s), ${outlineCount} outline sections`);
    try { await alignParts(story.id); onStep('align', 'done', `Split into ${outlineCount} parts; text unchanged`); }
    catch (e) { onStep('align', 'error', `${e.message} You can retry with Line up parts.`); }
  }
  return story;
}

function progressText(model, t0, chars, thinking) {
  const sec = Math.round((Date.now() - t0) / 1000);
  return `${model.label} · ${sec}s · ${chars ? `receiving (${Math.round(chars / 4).toLocaleString()} tokens)` : thinking ? 'thinking' : 'reading the chat'}`;
}
