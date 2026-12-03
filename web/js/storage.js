/* HumScore — IndexedDB project storage (multi-song, autosave) */
const DB_NAME = 'hummer-and-summer';
const DB_VERSION = 1;
const STORE = 'songs';

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) return reject(new Error('IndexedDB unavailable'));
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(db, mode = 'readonly') {
  return db.transaction(STORE, mode).objectStore(STORE);
}

function wrap(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveSong(project, audioBlob = null) {
  const db = await openDB();
  const record = JSON.parse(JSON.stringify({ ...project, audio: undefined }));
  record.updatedAt = Date.now();
  if (audioBlob) record.audio = audioBlob;
  else {
    // keep an existing audio blob if we are only updating notes
    const existing = await wrap(tx(db).get(record.id));
    if (existing && existing.audio) record.audio = existing.audio;
  }
  await wrap(tx(db, 'readwrite').put(record));
  return record;
}

export async function listSongs() {
  try {
    const db = await openDB();
    const all = await wrap(tx(db).getAll());
    return (all || [])
      .map(({ audio, ...rest }) => rest)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } catch (e) {
    return [];
  }
}

export async function loadSong(id) {
  const db = await openDB();
  return await wrap(tx(db).get(id));
}

export async function deleteSong(id) {
  const db = await openDB();
  await wrap(tx(db, 'readwrite').delete(id));
}

export async function saveSetting(key, value) {
  try {
    const db = await openDB();
    const store = db.transaction(STORE, 'readwrite').objectStore(STORE);
    await wrap(store.put({ id: '__setting__' + key, value, updatedAt: Date.now() }));
  } catch (e) { /* ignore */ }
}

export async function readSetting(key) {
  try {
    const db = await openDB();
    const row = await wrap(tx(db).get('__setting__' + key));
    return row ? row.value : null;
  } catch (e) {
    return null;
  }
}
