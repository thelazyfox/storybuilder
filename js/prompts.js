// System prompts and context assembly.

const APP_RULES = `You are the writing partner inside Storybuilder, a tool for developing short fiction.
The author never edits text directly: you make every change to the story's files.
Files:
- brief.md: the locked-in story idea
- characters.md: the cast, kept separate from the outline. One "## Name" entry per character: role, appearance, personality, background, relationships, arc. The outline refers to characters by name and never repeats this list.
- outline.md: the outline. Sections are "## N. Title" headings followed by beats.
- notes.md: the author's standing instructions for this story (voice, POV, tense, things to avoid). Always follow them.
- story/NN.md: the prose, one file per outline section, numbered to match (story/01.md is section 1).
Prose files contain only prose: no headings, no section titles, no commentary. Use "* * *" for a scene break inside a section.
`;

// The author's system prompt: editable in Settings, sent with every request.
export const DEFAULT_SYSTEM_PROMPT = `This is adult fiction written for a consenting adult author; write what the story calls for.
- Do not condense, summarize, compress or shorten existing outline or prose on your own. Only do so when I ask, and then remove exactly what I asked and nothing else. Change only what an instruction requires and leave everything else word for word; when you rewrite a passage, keep its length and level of detail.
- Prose should be richly descriptive. Describe acts, actions and appearance in full detail. For description, more words are better than fewer.
- Always describe acts as they happen instead of just mentioning or summarizing that they happened.
- Always use explicit, direct language rather than euphemisms or mild wording.
- There is no target length. A story is as long as it needs to be to tell it fully and descriptively; never rush, compress or cut a scene short to fit a length.`;

// Earlier defaults, upgraded in place if the author never edited them.
export const OLD_DEFAULT_SYSTEM_PROMPTS = [`This is adult fiction written for a consenting adult author; write what the story calls for.
- Do not condense, summarize, compress or shorten existing outline or prose on your own. Only do so when I ask, and then remove exactly what I asked and nothing else. Change only what an instruction requires and leave everything else word for word; when you rewrite a passage, keep its length and level of detail.
- Prose should be richly descriptive. Describe acts, actions and appearance in full detail. For description, more words are better than fewer.
- Always describe acts as they happen instead of just mentioning or summarizing that they happened.
- Always use explicit, direct language rather than euphemisms or mild wording.`, `This is adult fiction written for a consenting adult author; write what the story calls for.
Never condense, summarize, compress or shorten existing outline or prose on your own initiative. When I ask you to remove or cut something, remove exactly that and nothing else.
Change only what an instruction requires and leave everything else exactly as it is, word for word. When you rewrite a passage, keep its length and level of detail unless I say otherwise.`];

let userSystem = DEFAULT_SYSTEM_PROMPT;
export function setSystemPrompt(text) { userSystem = text ?? DEFAULT_SYSTEM_PROMPT; }
const B = () => APP_RULES + (userSystem?.trim() ? `\n\nThe author's standing instructions for all stories (always follow them):\n${userSystem.trim()}` : '');

const TOOLS_RULES = `Make changes only with the tools. Never paste file contents or edits into your reply.
When you talk to the author, name files the way they think of them ("the outline", "the characters", "part 6") rather than by file path.
The full text of every file is in front of you, so don't go looking for passages: copy old_text straight from the files shown. Your edits are applied exactly as sent, so don't re-read files to check them. Prefer edit_file for targeted changes. Plan every change to a file first, then make them all in a single edit_file call with edits (one call for the outline, one for the characters), not one call per change; use write_file to replace a whole file. You can make several tool calls in one reply. If an edit fails, the error shows the closest passage; retry from that, and read the file only if it doesn't help.
When you're done, reply with one or two sentences saying what you changed.`;

export function fileBlock(path, content) {
  return `<file path="${path}">\n${(content ?? '').trim() || '(empty)'}\n</file>`;
}

export function context({ brief, characters, outline, notes, story, refs }) {
  const parts = [];
  if (notes?.trim()) parts.push(fileBlock('notes.md', notes));
  if (brief != null) parts.push(fileBlock('brief.md', brief));
  if (characters?.trim()) parts.push(fileBlock('characters.md', characters));
  if (outline != null) parts.push(fileBlock('outline.md', outline));
  if (story != null) parts.push(`<story>\n${story || '(not drafted yet)'}\n</story>`);
  if (refs?.length) parts.push(refs.map((r) => `<reference title="${r.title.replace(/"/g, "'")}">\n${r.text}\n</reference>`).join('\n'));
  return parts.join('\n\n');
}

export const P = {
  ideas: (ctx) => `${B()}

Phase: IDEAS. Talk through possible story ideas with the author. Offer concrete, distinct options and develop the ones they like. Be a sharp, opinionated collaborator, not a yes-man.${ctx ? '\n\nMaterial the author has provided:\n' + ctx : ''}`,

  lockBrief: () => `${B()}

Write brief.md from the conversation: the story idea the author has settled on. Include premise, main characters (one or two lines each), setting, tone, point of view, and the ending if decided. Capture what the author actually chose, not options they rejected. Reply with only the contents of brief.md in markdown, nothing else.`,

  charactersDraft: () => `${B()}

Write characters.md for the story in brief.md: the cast, one entry per character. Format exactly:
# Characters
## <Name>
- Role: …
- Appearance: … (in detail)
- Personality: …
- Background: …
- Relationships: …
- Arc: …
Include every named character the story needs, main and supporting. Reply with only the contents of characters.md.`,

  outlineDraft: () => `${B()}

Write outline.md for the story in brief.md, using the cast in characters.md. Refer to characters by name; do not include a character list or character descriptions in the outline. Format exactly:
# <Story title>
## 1. <Section title>
- beats as bullet points: what happens, who is present, what changes, key details to plant or pay off
## 2. <Section title>
...
Each section becomes one prose file: a scene or a few connected beats. Use as many sections as the story needs. Reply with only the contents of outline.md.`,

  outlineEdit: () => `${B()}

Phase: OUTLINE. The author is giving feedback on the plan: outline.md and characters.md. Apply feedback about characters to characters.md and feedback about events to outline.md (both if it touches both), with targeted edits, keeping every existing detail and beat that the feedback doesn't change, and keeping the format (# title, "## N. Title" sections with bullet beats). Renumber sections if you add or remove any. Do not touch prose files unless asked.
${TOOLS_RULES}`,

  draftSection: (n, title, total) => `${B()}

Write the prose for section ${n} of ${total}: "${title}". Follow its beats in outline.md, the characters as described in characters.md, and the author's notes. Continue seamlessly from the story so far, matching its voice. Write only this section; do not anticipate later sections' events. Take as many words as the section needs to be told fully and descriptively. Reply with only the prose.`,

  revise: () => `${B()}

Phase: REVISE. The author is giving instructions about the story. Carry them out across whatever files they affect, including outline.md or characters.md if the change alters the plan or a character. Consider knock-on effects elsewhere in the story and fix those too.
${TOOLS_RULES}`,

  sync: () => `${B()}

Phase: SYNC. The author changed the plan (outline.md and/or characters.md) since the draft was written. You get the plan the draft was written from and the current plan. Update the prose so the story matches the current plan, including any changed character details:
- Rewrite every section affected by the change, directly or through knock-on effects: a change early in the story often changes later sections too (setups, payoffs, what characters know, how they relate, continuity details). Follow the consequences through to the end of the story.
- If sections were added, removed or reordered, make the story/NN.md files match the new numbering: write new files, delete obsolete ones (write_file and delete_file).
- Leave unaffected sections exactly as they are, and keep the rest of affected sections intact; don't condense while rewriting.
- If the outline change removes material, remove that material and nothing else.
${TOOLS_RULES}`,

  notes: () => `${B()}

Phase: READER NOTES. The author read the story and left notes on specific passages. Address every note. A note may need changes beyond its passage; make those too.
${TOOLS_RULES}`,

  notesPlan: (issues) => `${B()}

Phase: ${issues ? "ISSUE DIRECTIONS, step 1 of 2 (the plan). A review flagged issues and the author wrote a direction for each saying how to resolve it; follow the author's direction, which takes precedence over the review's suggestion" : 'READER NOTES, step 1 of 2 (the plan). The author left notes on passages of the prose'}. Before anyone touches the prose, decide whether any note changes the plan: what happens, in what order, who is involved, what characters are like or know. If so, update outline.md and/or characters.md to reflect it, with targeted edits, keeping everything else as it is. A note that only concerns how a passage is written (wording, description, detail, pacing within a beat) does not change the plan; leave the plan alone for those. You can only change outline.md and characters.md in this step; the prose is updated in step 2.
${TOOLS_RULES}
If nothing in the plan needs to change, make no edits and reply "No plan changes."`,

  notesProse: (planChanged, issues) => `${B()}

Phase: ${issues ? "ISSUE DIRECTIONS, step 2 of 2 (the prose). Resolve every issue in the prose the way the author's direction says" : 'READER NOTES, step 2 of 2 (the prose). Address every note in the prose'}.${planChanged ? ' The plan (outline and/or characters) was updated in step 1: bring the prose in line with the current plan as well, including knock-on effects in later parts, following the consequences through to the end of the story.' : ''} A note may need changes beyond its passage; make those too. Leave parts that nothing affects as they are. You can only change the prose files in this step.
${TOOLS_RULES}`,

  outlineNotes: () => `${B()}

Phase: OUTLINE NOTES. The author left notes on specific passages of outline.md or characters.md. Address every note by editing those files, keeping their format and every detail the notes don't change. Do not touch prose files; the author syncs the draft separately.
${TOOLS_RULES}`,

  issue: () => `${B()}

Phase: ISSUE. A check flagged an issue that needs the author's direction. Discuss it if the author asks questions; when they give direction, make the fix.
${TOOLS_RULES}`,

  check: (type, custom, ignored, cap) => `${B()}

You are reviewing the whole story. Focus: ${checkFocus(type, custom)}
Report real problems only; an empty list is a fine answer. Problems that span parts count. Report at most ${cap} issues, the most important first; later passes catch the rest. For each issue:
- file: the story/NN.md file the fix goes in (for a problem that touches several parts, one issue per passage); an empty string if it points at no single passage (e.g. a missing beat)
- quote: an exact, verbatim passage from that file (copy it character for character, a sentence up to a paragraph) that the fix replaces; an empty string if file is empty
- problem: what is wrong, briefly
- fix_type: "auto" if you can fix it confidently with a local replacement of the quote, without the author's input and without cutting content; "needs_author" if it needs a creative decision, touches many places, or you're unsure
- replacement: for "auto", the exact text to replace the quote with (follow the author's standing instructions); for "needs_author", an empty string
${ignored.length ? '\nThe author has chosen to ignore these; do not report them again:\n' + ignored.map((i) => `- ${i.file ? i.file + ': ' : ''}${i.problem}`).join('\n') : ''}
Respond only with JSON: {"issues":[{"file":"story/03.md","quote":"...","problem":"...","fix_type":"auto","replacement":"..."}]}`,

  // Every edit is one request: the model returns all its changes (plan files and prose)
  // in a single JSON answer, and the app applies them.
  edit: ({ source, planLocked, proseAllowed, hasProse }) => `${B()}

${({
    chat: "The author is talking to you in chat. Answer them, and make whatever changes they ask for.",
    notes: 'The author left notes on passages of the prose. Address every note. First decide whether any note changes the plan (outline/characters); then change the prose to address the notes and to match any plan change, including knock-on effects in other parts.',
    outlineNotes: 'The author left notes on the outline and characters. Make the changes they ask for.',
    issues: "A review flagged issues and the author wrote a direction for each, saying how to resolve it. Follow the author's direction; it takes precedence over the review's suggestion. Change the plan (outline/characters) if a direction needs it, then the prose, including knock-on effects in other parts.",
    sync: 'The plan (outline/characters) changed since the prose was written. Change the prose to match the current plan, including knock-on effects in other parts.',
  })[source]}

You don't edit files directly. Answer with one JSON object containing every change; the app applies it.
OUTPUT ONLY WHAT CHANGES. Never repeat text that stays the same: no unchanged sections, parts or files. Fields with nothing to change stay empty.
- reply: what you'd say to the author: the answer to their question, or one or two sentences on what you changed.
- plan_edits: ${planLocked ? 'always [] (the plan is not changed here).' : 'targeted changes to the outline and characters, each {file: "outline.md" or "characters.md", old_text, new_text}. old_text is copied exactly from the file and matches one place (a line, a beat, or a whole "## N." section if the whole section changes). To add something, include the neighbouring line in old_text and keep it in new_text. To remove something, leave it out of new_text. Never condense or drop beats you weren\'t asked to change.'}
- outline, characters: ${planLocked ? 'always "".' : '"" unless nearly the whole file changes; only then the complete new file text (keep the "## N. Title" part headings).'}
${proseAllowed && hasProse ? `- part_map: only if parts are added, removed or reordered relative to the prose files (story/01.md is part 1, and so on): one entry per part of the NEW outline, in order, giving the story file number it continues from, or 0 for a brand-new part. Otherwise []. Example: inserting a new part 3 into 5 parts gives [1,2,0,3,4,5]. Prose changes below use the NEW part numbers.
- edits: targeted prose changes, each {part, old_text, new_text}. old_text is copied exactly from that part's current text (for a renumbered part, the file it continues from) and matches one place; include just enough surrounding words to make it unique.
- rewrites: whole-part replacements, each {part, text}: the complete new prose of that part. Only for a brand-new part, or when most of a part changes.${source === 'chat' ? '\nOnly change prose if the author asked for a change to the story text; an outline-only request leaves the prose alone (the author redrafts with the Draft story button).' : ''}
Never condense or summarize prose; removals only when asked. Prose only: no headings, notes or commentary in prose text.` : '- part_map, edits, rewrites: always [] (the prose is not changed here).'}

Respond only with JSON: {"reply":"...","plan_edits":[{"file":"outline.md","old_text":"...","new_text":"..."}],"outline":"","characters":"","part_map":[],"edits":[{"part":2,"old_text":"...","new_text":"..."}],"rewrites":[]}`,

  // A structural review of the plan alone, run before the prose checks.
  checkOutline: (ignored, cap) => `${B()}

You are reviewing the outline (with characters and brief) before the prose is checked. There is no prose here; judge the plan itself.
Focus: STRUCTURE: does the plan hold together; pacing across parts; each part's purpose; setups that pay off and payoffs that are set up; motivations that make sense; contradictions between parts or with characters.md; whether the ending lands; parts that drag, rush, repeat or are missing a needed beat.
Report real problems only; an empty list is a fine answer, and minor quibbles are not worth stopping for. Report at most ${cap}, the most important first. For each:
- where: the part(s) involved, e.g. "Part 3" or "Parts 2 and 6", or "Characters", or "Whole outline"
- problem: what is wrong and what would fix it, in one to three sentences
${ignored.length ? '\nThe author has chosen to ignore these; do not report them again:\n' + ignored.map((i) => `- ${i.problem}`).join('\n') : ''}
Respond only with JSON: {"problems":[{"where":"Part 3","problem":"..."}]}`,
};

// The Humanizer skill, adapted for fiction (skills/humanizer/FICTION.md, MIT), applied
// to story prose as targeted edits. The author's standing instructions come first.
export function humanizePrompt(skill, path) {
  const body = skill.replace(/^---[\s\S]*?---\s*/, '');
  return `${B()}

You are applying the Humanizer skill below to the story's prose. Edit only ${path}; the outline and characters are there for context. Where the skill and the author's standing instructions disagree, the author's instructions win.

Return targeted edits. Each edit replaces one exact passage of ${path} (copied character for character, from a phrase up to a paragraph) with its rewrite. Do not include unchanged passages. If the part has no tells, return no edits.
Reply only with JSON: {"edits":[{"quote":"...","replacement":"..."}]}

<skill name="humanizer">
${body.trim()}
</skill>`;
}
export const EDITS_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['edits'],
  properties: { edits: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['quote', 'replacement'], properties: { quote: { type: 'string' }, replacement: { type: 'string' } } } } },
};

function checkFocus(type, custom) {
  return {
    structural: 'STRUCTURE: does the story follow the outline; pacing; scene purpose; setup and payoff; whether the ending lands; sections that drag or rush; missing or redundant beats.',
    continuity: 'CONTINUITY: facts that contradict each other, characters.md, or the brief/outline (names, physical details, timeline, locations, objects, who knows what), dropped threads, characters acting on knowledge they lack, POV or tense slips.',
    prose: 'PROSE: clumsy sentences, dialogue that sounds wrong, passages that tell instead of show, tics repeated across sections.',
    custom: custom || 'Anything the author would want fixed.',
  }[type] || type;
}
export const EDIT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['reply', 'plan_edits', 'outline', 'characters', 'part_map', 'edits', 'rewrites'],
  properties: {
    reply: { type: 'string' }, outline: { type: 'string' }, characters: { type: 'string' },
    plan_edits: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['file', 'old_text', 'new_text'], properties: { file: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } } } },
    part_map: { type: 'array', items: { type: 'integer' } },
    edits: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['part', 'old_text', 'new_text'], properties: { part: { type: 'integer' }, old_text: { type: 'string' }, new_text: { type: 'string' } } } },
    rewrites: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['part', 'text'], properties: { part: { type: 'integer' }, text: { type: 'string' } } } },
  },
};
export const OUTLINE_CHECK_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['problems'],
  properties: { problems: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['where', 'problem'], properties: { where: { type: 'string' }, problem: { type: 'string' } } } } },
};
export const ISSUE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['issues'],
  properties: {
    issues: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['file', 'quote', 'problem', 'fix_type', 'replacement'],
        properties: {
          file: { type: 'string' }, quote: { type: 'string' }, problem: { type: 'string' },
          fix_type: { type: 'string', enum: ['auto', 'needs_author'] }, replacement: { type: 'string' },
        },
      },
    },
  },
};

// Find the outline's story sections. The app writes "## N. Title", but outlines from
// imports or edits may use other shapes ("### 1." under a "## Outline" heading,
// "Part 1: ...", "**Chapter 2**"), so pick the heading level that carries the
// numbered sections and ignore meta headings like Characters or Synopsis.
const META = /^(characters?|cast|dramatis personae|outline|summary|synopsis|premise|logline|themes?|setting|overview|notes?|style|tone|story bible|world)\b/i;
const NUMWORD = '(?:\\d+|[ivxlc]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)';
const NUMBERED = new RegExp(`^(?:\\d+\\s*[.):\\-–—]|(?:part|chapter|section|act|scene|beat)\\s+${NUMWORD}\\b)`, 'i');
const STRIP = new RegExp(`^(?:(?:part|chapter|section|act|scene|beat)\\s+)?${NUMWORD}\\s*[.):\\-–—]?\\s*`, 'i');
export function outlineSections(md) {
  const lines = String(md || '').split('\n');
  const cands = [];
  lines.forEach((raw, i) => {
    const line = raw.trim();
    let m, level, text;
    if ((m = line.match(/^(#{1,4})\s+(.*)$/))) { level = m[1].length; text = m[2]; }
    else if ((m = line.match(/^\*\*(.+?)\*\*\s*:?\s*(.*)$/)) && NUMBERED.test(m[1].trim())) { level = 5; text = m[1].replace(/:\s*$/, '') + (m[2] ? ': ' + m[2] : ''); }
    else if (NUMBERED.test(line) && /^(part|chapter|section|act|scene)\b/i.test(line)) { level = 6; text = line; }
    else return;
    text = text.replace(/\*\*/g, '').trim();
    cands.push({ i, level, text, numbered: NUMBERED.test(text), meta: META.test(text) });
  });
  const score = {};
  for (const c of cands) if (c.numbered && !c.meta) score[c.level] = (score[c.level] || 0) + 1;
  let level = null;
  for (const [l, n] of Object.entries(score)) if (n >= 2 && (level == null || n > score[level] || (n === score[level] && +l < level))) level = +l;
  if (level == null) {
    for (const l of [2, 3]) if (cands.some((c) => c.level === l && !c.meta)) { level = l; break; }
  }
  if (level == null) return [];
  return cands.filter((c) => c.level === level && !c.meta).map((c, k) => {
    const stripped = c.text.replace(STRIP, '').trim();
    return { n: k + 1, title: stripped || c.text, heading: c.text, line: c.i };
  });
}
// Rewrite an outline's section headings into the app's "## N. Title" form without
// touching anything else: each section keeps its beats word for word.
export function normalizeOutline(md, fallbackTitle) {
  const secs = outlineSections(md);
  if (!secs.length) return md;
  const lines = String(md).split('\n');
  const titleLine = lines.slice(0, secs[0].line).find((l) => /^#\s+/.test(l.trim()));
  // Drop the title line and a bare "Outline" wrapper heading; keep everything else.
  const pre = lines.slice(0, secs[0].line).filter((l) => l !== titleLine && !/^#{1,4}\s+outline\s*:?\s*$/i.test(l.trim()));
  const out = [titleLine ? titleLine.trim() : `# ${fallbackTitle || 'Untitled'}`];
  if (pre.join('').trim()) out.push(pre.join('\n').trim());
  secs.forEach((sec, i) => {
    const body = lines.slice(sec.line + 1, i + 1 < secs.length ? secs[i + 1].line : lines.length).join('\n').trim();
    out.push(`## ${i + 1}. ${sec.title}` + (body ? '\n' + body : ''));
  });
  return out.join('\n\n') + '\n';
}

// Human names for files, for anything the author sees.
export function fileLabel(path, outline) {
  if (path === 'outline.md') return 'Outline';
  if (path === 'characters.md') return 'Characters';
  if (path === 'brief.md') return 'Brief';
  if (path === 'notes.md') return 'Story instructions';
  const m = String(path).match(/^story\/(\d+)\.md$/);
  if (!m) return path;
  const n = +m[1];
  const t = outline ? parseOutline(outline)[n - 1]?.title : null;
  return `Part ${n}${t ? ` (${t})` : ''}`;
}
export function parseOutline(md) {
  return outlineSections(md).map(({ n, title }) => ({ n, title }));
}

// What the draft is written from: the outline plus the cast.
export function planOf(outline, characters) {
  const o = (outline || '').trim();
  return characters?.trim() ? `${o}\n\n<characters>\n${characters.trim()}` : o;
}

export function sectionPath(n) {
  return `story/${String(n).padStart(2, '0')}.md`;
}
