// Export and import stories as .zip files of markdown plus a JSON manifest.
import * as store from './store.js';
import * as db from './db.js';

const slug = (s) => (s || 'story').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'story';

async function addStory(zip, storyId) {
  const story = await store.getStory(storyId);
  const dir = zip.folder(`${slug(story.title)}-${story.id}`);
  const files = await store.listFiles(storyId);
  for (const f of files) dir.file(f.path, f.content);
  dir.file('storybuilder.json', JSON.stringify({
    format: 1, schema: db.SCHEMA, story,
    issues: await store.issues(storyId), notes: await store.notes(storyId), chat: await store.chatLog(storyId),
  }, null, 1));
}

export async function exportZip(storyIds) {
  const zip = new window.JSZip();
  for (const id of storyIds) await addStory(zip, id);
  const blob = await zip.generateAsync({ type: 'blob' });
  const s = await store.getSettings();
  s.lastExport = Date.now();
  await store.saveSettings(s);
  return blob;
}

export async function importZip(file) {
  const zip = await window.JSZip.loadAsync(file);
  const manifests = Object.keys(zip.files).filter((p) => p.endsWith('storybuilder.json'));
  if (!manifests.length) throw new Error('No Storybuilder stories found in that file.');
  const imported = [];
  for (const mp of manifests) {
    const base = mp.slice(0, -'storybuilder.json'.length);
    const m = JSON.parse(await zip.file(mp).async('string'));
    const story = { ...m.story };
    if (await store.getStory(story.id)) { story.id = store.newId(); story.title += ' (imported)'; }
    story.activeIssue = null;
    await db.put('stories', story);
    for (const p of Object.keys(zip.files)) {
      if (!p.startsWith(base) || zip.files[p].dir || p === mp) continue;
      const rel = p.slice(base.length);
      await db.put('files', { storyId: story.id, path: rel, content: await zip.file(p).async('string'), updated: Date.now() });
    }
    for (const i of m.issues || []) { const { id, ...rest } = i; await db.put('issues', { ...rest, storyId: story.id }); }
    for (const n of m.notes || []) { const { id, ...rest } = n; await db.put('notes', { ...rest, storyId: story.id }); }
    for (const c of m.chat || []) { const { id, ...rest } = c; await db.put('chat', { ...rest, storyId: story.id }); }
    imported.push(story.title);
  }
  return imported;
}
