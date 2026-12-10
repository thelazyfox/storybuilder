// IndexedDB storage. Data lives on the device; app updates never touch it.
// IDB_VERSION changes the object stores; SCHEMA runs data migrations in place.

const DB_NAME = 'storybuilder';
const IDB_VERSION = 1;
export const SCHEMA = 1;

let dbp = null;

function req(r) {
  return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}

export function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, IDB_VERSION);
    r.onupgradeneeded = (e) => {
      const db = r.result;
      if (e.oldVersion < 1) {
        db.createObjectStore('kv', { keyPath: 'key' });
        db.createObjectStore('stories', { keyPath: 'id' });
        const files = db.createObjectStore('files', { keyPath: ['storyId', 'path'] });
        files.createIndex('storyId', 'storyId');
        for (const name of ['snapshots', 'issues', 'notes', 'chat']) {
          const s = db.createObjectStore(name, { keyPath: 'id', autoIncrement: true });
          s.createIndex('storyId', 'storyId');
        }
        db.createObjectStore('jobs', { keyPath: 'storyId' });
      }
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  }).then(async (db) => { await migrate(db); return db; });
  return dbp;
}

// Data migrations, keyed by the schema version they upgrade *to*.
const MIGRATIONS = {
  // 2: async (db) => { ... }
};

async function migrate(db) {
  const t = db.transaction('kv', 'readonly');
  const cur = (await req(t.objectStore('kv').get('schema')))?.value ?? 0;
  for (let v = Math.max(cur, 1) + 1; v <= SCHEMA; v++) if (MIGRATIONS[v]) await MIGRATIONS[v](db);
  if (cur !== SCHEMA) {
    const w = db.transaction('kv', 'readwrite');
    w.objectStore('kv').put({ key: 'schema', value: SCHEMA });
    await done(w);
  }
}

function done(t) {
  return new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });
}

export async function get(store, key) {
  const db = await open();
  return req(db.transaction(store).objectStore(store).get(key));
}
export async function put(store, value) {
  const db = await open();
  const t = db.transaction(store, 'readwrite');
  const k = await req(t.objectStore(store).put(value));
  await done(t);
  return k;
}
export async function del(store, key) {
  const db = await open();
  const t = db.transaction(store, 'readwrite');
  t.objectStore(store).delete(key);
  await done(t);
}
export async function all(store) {
  const db = await open();
  return req(db.transaction(store).objectStore(store).getAll());
}
export async function byStory(store, storyId) {
  const db = await open();
  return req(db.transaction(store).objectStore(store).index('storyId').getAll(storyId));
}
export async function deleteStory(storyId) {
  const db = await open();
  const stores = ['files', 'snapshots', 'issues', 'notes', 'chat'];
  const t = db.transaction([...stores, 'stories', 'jobs'], 'readwrite');
  for (const s of stores) {
    const idx = t.objectStore(s).index('storyId');
    const keys = await req(idx.getAllKeys(storyId));
    for (const k of keys) t.objectStore(s).delete(k);
  }
  t.objectStore('stories').delete(storyId);
  t.objectStore('jobs').delete(storyId);
  await done(t);
}

export async function kvGet(key, fallback = null) {
  return (await get('kv', key))?.value ?? fallback;
}
export async function kvSet(key, value) {
  return put('kv', { key, value });
}

export async function persist() {
  try { return navigator.storage?.persist ? await navigator.storage.persist() : false; } catch { return false; }
}
