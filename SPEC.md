# Storybuilder — spec

Status: approved; v0.1.0 implemented

A personal Android writing harness for short fiction. The author never edits text directly: he gives instructions, and an AI agent edits files. The outline and the story live as stored files, not as chat history, so they never degrade as a conversation grows.

## Principles

1. **Files are the source of truth; chat is disposable.** Every model request rebuilds its context from stored files plus only the last few chat turns.
2. **The author instructs, the agent edits.** No manual text editing anywhere in the app.
3. **Every agent change is undoable.**
4. **No silent condensing.** The agent never shortens outline or prose on its own initiative; when told to remove something it removes exactly that. Nothing blocks cuts, since removal is often what the author asked for. Instead, after every agent action the chat shows a change report (each file changed, word count before and after) with large shrinkage flagged and a one-tap Undo. Automatic check fixes that would cut text are held for the author instead of applied.
5. **Long operations are one tap.** Drafting, check pipelines and outline syncs run end to end without further clicks.

## Platform and delivery

- Installable web app (PWA) for Chrome on Android, plain HTML/CSS/JS with no build step.
- Hosted on GitHub Pages from the root of `thelazyfox/storybuilder` on `main`. The origin must never change: browser storage is tied to it.
- Service worker caches the app shell for offline use; an update banner offers "Reload to update" when new code is deployed.
- All data is stored on the device in IndexedDB. App updates never touch it.
- Data schema carries a version number with forward migrations, so updates upgrade stored data in place.
- Requests `navigator.storage.persist()` to protect against eviction.
- The app calls model providers directly from the phone. No backend.

## System prompt

Settings has an editable **system prompt**: the author's standing instructions for every story, sent with every request (drafting, edits, checks, imports). It starts with defaults: adult-fiction framing, no condensing unless asked, richly descriptive prose, acts described rather than mentioned, explicit rather than euphemistic language, and no target length; **Reset to default** restores them. The app's own mechanics (file layout, tool usage) stay in code so they always match the app. Each story can add its own instructions in `notes.md` (More → Standing instructions).

## Providers and models

- Providers are OpenAI-compatible endpoints: name, base URL, API key. Venice is preconfigured (`https://api.venice.ai/api/v1`); others (e.g. NanoGPT, Cleus) can be added.
- Venice requests send `venice_parameters.include_venice_system_prompt: false`.
- **My models**: a short curated list. Every model picker shows only this list. The full provider catalog (`GET /models`) appears only on an "Add model" screen, with search.
- **Tool check on add**: adding a model runs a short tool-calling test (read, multi-step edit, long write, JSON schema). Models that fail are marked *text-only* and are never used for steps that edit files.
- Initial list: `deepseek-v4-1-flash-1017-uncensored` (verified: all tool tests pass), `abliteration-abliterated-model-large-v2`, `qwen-3-6-plus`.
- **Thinking level per step** (Ideas, Outline, Draft, Revise, Sync, Notes, Checks, Humanizer): Model's default (sends nothing; the default), None, Low, Medium, High, Max, sent as `reasoning_effort`. A model that rejects a level gets an error naming the setting.
- **Per-step model settings** (global defaults, overridable per story): Ideas, Outline, Draft, Revise, Sync, Notes. Checks take a list of models (see Checks).
- Show token usage and estimated cost per turn and per story, using prices from the provider's model list where available.

## Data model

A **library** of stories. Each story has:

| File | Purpose |
|---|---|
| `characters.md` | The cast, kept separate from the outline: one entry per character |
| `outline.md` | The outline, section by section; refers to characters by name |
| `story/NN.md` | One file per section or scene, numbered in reading order |
| `notes.md` | Standing instructions for this story (voice, POV, tense, length target, things to avoid) |

Plus non-file state:

- **References**: other stories in the library used as source material (full text is sent).
- **Snapshots**: a copy of each changed file before every agent edit, grouped per agent action. "Undo last change" restores the most recent group; a history list allows restoring any earlier one.
- **Issues**: structured check findings with status `open`, `pending` (the author added a note saying how to handle it), `fixed`, `ignored`.
- **Reader notes**: passages selected in the reader with the author's note on each.
- **Sync marker**: the outline version the draft was last synced to.
- **Chat log**: kept for display only; requests use just the most recent turns.

## Live thinking

Requests stream with Venice's `strip_thinking_response: false`, so a reasoning model's thinking arrives as it's produced (in `reasoning_content`, or inside `<think>` tags in the content, which are split out). While a request thinks, the chat progress box shows the thinking live in a small scrolling window. It is display only: never stored in chat history, files or exports, and cleared when the request ends. Final answers are always stripped of thinking before use.

## Edits

Every edit (chat, reader notes, outline notes, issue directions, Draft story on an existing draft) is **one request** with everything in front of the model: characters, outline, the full story (left out for outline notes), and the request. There is no tool-calling loop. The model answers with one JSON object:
- `reply`: the answer, or what it changed.
- `plan_edits`: `{file, old_text, new_text}` targeted changes to outline.md or characters.md. `outline`, `characters`: the complete new file, only when nearly all of it changes. The prompt tells the model to output only what changes and never repeat unchanged text. (Plan fields are empty when updating a draft to the outline.)
- `part_map`: when parts are added, removed or reordered, the old file each new part continues from (0 = new). The app renumbers the prose files.
- `edits`: `{part, old_text, new_text}` targeted prose changes; `rewrites`: `{part, text}` whole-part replacements (new parts, or parts that mostly change).

The app applies it all in one change group with a change report and Undo. Edits whose `old_text` doesn't match (after whitespace/quote/dash-tolerant matching) go back in one retry request, with the closest paragraph; anything still unapplied is listed in chat with its intended text, and the notes/issues are kept. Chat changes the prose only when asked to: an outline-only chat request leaves the prose for Draft story. Notes, issues and draft updates mark the draft in sync with the plan. The job is saved before the request, so an interrupted edit re-runs.

## Workflow

### 1. Ideas
Chat to explore story ideas. Inputs: the author's prompt and optionally one or more reference stories. **Lock idea** drafts `characters.md`, then `outline.md`, straight from the conversation. (There is no brief: an earlier version wrote `brief.md` first, but the outline and characters supersede it. Older stories' brief files stay in storage, unread and not shown.)

### 2. Outline
The Outline tab shows the characters above the outline, each character and each outline section as a foldable block (fold state remembered, Expand all / Collapse all, prose word count per section); both take notes for the agent. Changes to either mark the draft out of sync. Each piece of feedback is a chat turn that edits `outline.md` in place. The outline view always shows the current file. Loop until satisfied.

**Outline notes**: select text in the outline, add a note; **Send notes** applies them all to the outline/characters in one edit request. Outline notes never touch prose and never trigger drafting or syncing; those stay manual so the outline can go through several rounds first.

### 3. Draft
**Draft story**, one tap: writes each section to `story/NN.md` in sequence, one request per section, each with the outline, characters, notes and everything drafted so far. Then runs the check pipeline automatically. Sets the sync marker.

### 3b. Humanizer
On demand only: **Run humanizer** on the Issues tab. A fiction adaptation of the [Humanizer](https://github.com/blader/humanizer) skill (`skills/humanizer/FICTION.md`; the original is kept alongside) runs over each part as targeted edits (exact passage → rewrite) applied by the app. Its length policy: description is never padding; only restating, inflating or staging words may be trimmed. The author's system prompt still wins. Edits that cut a long passage by more than 40% are held in Open issues. The instructions are editable in Settings (Reset restores the bundled version). Each applied edit is logged as a fixed issue and shows in the change report. It has its own model setting.

### 4. Checks
A **pipeline** is a list of passes. Each pass has a check type (structural, continuity, or custom prompt) and a model; the pipeline repeats N times. One tap runs it all.

**Outline check first** (on by default): before any prose pass, one structural review of the outline and characters. If it finds problems, they go to Open issues (labelled Outline, type "outline structure"), the prose checks are skipped, and chat says to fix the outline and Draft story again. A plan that passed is remembered and not re-checked until it changes. **Check outline** on the Issues tab runs this review on its own, any time (also before any prose exists), and always re-checks.

Each pass reports at most **50 issues** (Settings → Most issues reported per pass), most important first; later passes catch the rest. Each pass:
1. One request with the full story, outline and characters returns structured issues: `{file, quote, problem, fix_type: auto | needs_author, replacement}`. Problems spanning parts are reported once per passage; problems that point at no passage (a missing beat) have an empty file and go to Open issues. Elapsed time and tokens stream in the status bar. (A find-then-fix split was tried and dropped: the second round of thinking made checks slower overall.)
2. Applies `auto` issues immediately as one snapshot group per pass (with a change report), logged as fixed. Fixes that would cut text are held for the author.
3. Adds `needs_author` issues to **Open issues**, deduplicated against existing open and ignored issues.

Later passes see the text as already fixed by earlier passes.

**Issue notes**: on any open issue, **Add note** says how to handle it and moves it to **Pending** (edit or remove the note there). **Resolve N pending** runs one edit request (see Edits) covering every pending issue: plan changes if a direction needs them, then the prose, including knock-on effects. Then the issues are marked resolved and the draft is marked in sync. It does not run checks afterwards.

**Open issues** list: tapping an issue opens a chat turn with the issue and passage preloaded; the author gives instructions; resolving it marks it fixed. **Ignore** marks it ignored, and later passes don't raise it again.

### 5. Read
A reader view with part headings that mirror the outline (number and section title at the start of each part; can be hidden under Aa), clean typography, adjustable size and spacing, light, dark and sepia themes, remembered reading position, subtle section breaks, no file names.

**Note for agent**: long-press to select a passage, add a note. Pending notes show as highlights on their passages (in the reader and on the Outline tab); tap one to read, edit or remove it until it is sent. Notes collect while reading. **Send notes** is one edit request (see Edits): the model decides whether any note changes the plan and returns the new outline/characters if so, plus the prose changes that address every note and match any plan change, including knock-on effects. The draft is then marked in sync with the plan, and the check pipeline runs.

**Parts stay mirrored with the outline**: one prose file per outline section. If the counts differ (e.g. an import), the Read and Outline tabs show **Line up parts**: the model only identifies where each section's prose begins, and the app splits the existing prose at those points, verifying the text is unchanged. Undoable.

### 6. Revise
- Free-form instructions in chat edit the story directly.
- Outline changes: editing the outline after a draft exists shows an **Out of sync** badge. Any number of outline rounds can happen first. **Draft story** (always on the Outline tab; enabled only when the prose wasn't drafted from the current outline; also in Chat when needed) sends the diff from the synced outline to the current one plus the full story; one edit request changes every part affected directly or through knock-on effects (renumbering parts if sections were added or removed), then runs the check pipeline and moves the sync marker.

## Import from Venice chat

Before importing, a sheet asks what to bring in (outline, characters and prose; or outline and characters only) and takes optional **instructions for the importer**, which override the defaults (e.g. how to combine an older and a newer outline).

Import an exported Venice chat (the .txt export; JSON chat exports also work) as a new story. The importer searches the file for the conversation rather than assuming one exact format. A model (the Outline step's model) identifies the title, characters, latest outline, standing style instructions, and which assistant messages hold the final accepted prose for each section, with the exact first and last words of each. The app copies that prose verbatim into `story/NN.md`; the model never rewrites it. Sections whose boundaries can't be matched use the whole message and are flagged. The imported outline is then normalized to `## N. Title` headings (beats untouched), and if the prose parts still don't match the outline's sections, the import runs **Line up parts** automatically.

## Backup

- **Export** a story or the whole library as a .zip of markdown files plus a JSON manifest; **Import** the same format.
- A reminder to export appears if the last export is more than 14 days old.

## Out of scope for v1

- Cloud sync between devices.
- Manual text editing.
- EPUB export (possible later).
- Streaming text into the reader while drafting (progress is shown per section instead).
