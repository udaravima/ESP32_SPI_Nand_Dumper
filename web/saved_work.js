// Keeps the open work in this browser (IndexedDB), so a reload or restart brings it back.
// The bytes of a dump are written once, under an ID; everything else is one small record.
// Both are written in one transaction, so bytes and page list always belong together.
const VERSION = 1;
const BYTES = "bytes"; // savedId -> Blob
const RECORD = "record"; // "work" -> { version, savedAt, dump, slots, dumps, ... }

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("saved-work", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(BYTES);
      request.result.createObjectStore(RECORD);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const answer = (request) => new Promise((resolve) => {
  request.onsuccess = () => resolve(request.result);
});

async function inTransaction(mode, steps) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction([BYTES, RECORD], mode);
      let result;
      let failure;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure || tx.error);
      steps(tx.objectStore(BYTES), tx.objectStore(RECORD)).then(
        (value) => { result = value; },
        (err) => {
          failure = err;
          tx.abort();
        },
      );
    });
  } finally {
    db.close();
  }
}

const newId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/**
 * Stores { dump, slots, ...rest } in place of what was there. `getWork` is called at the
 * moment of writing. A dump keeps its `savedId` until its bytes change; whoever changes
 * them sets `savedId` to null.
 */
export function saveWork(getWork) {
  return inTransaction("readwrite", async (bytes, record) => {
    const present = new Set(await answer(bytes.getAllKeys()));
    // No await from here on: bytes and record must describe the same moment.
    const { dump, slots, ...rest } = getWork();
    const dumps = [...new Set(dump ? [dump, ...slots] : slots)];
    for (const d of dumps) {
      d.savedId ||= newId();
      // Another tab may have replaced our bytes, so check instead of remembering.
      if (!present.delete(d.savedId)) bytes.put(new Blob([d.data]), d.savedId);
    }
    for (const unused of present) bytes.delete(unused);
    record.put({
      ...rest,
      version: VERSION,
      savedAt: Date.now(),
      dump: dump ? dump.savedId : null,
      slots: slots.map((s) => s.savedId),
      dumps: dumps.map(({ data, ...info }) => ({ ...info, size: data.length })),
    }, "work");
  });
}

/** What saveWork() stored, with the bytes back in place, or null. */
export async function loadWork() {
  const found = await inTransaction("readonly", async (bytes, record) => {
    const saved = await answer(record.get("work"));
    if (!saved || saved.version !== VERSION) return null;
    return { saved, blobs: await Promise.all(saved.dumps.map((d) => answer(bytes.get(d.savedId)))) };
  });
  if (!found) return null;
  const { saved, blobs } = found;
  const dumps = new Map();
  for (const [i, { size, ...info }] of saved.dumps.entries()) {
    const data = new Uint8Array(await blobs[i].arrayBuffer());
    if (data.length !== size) throw new Error(`${info.name} is damaged`);
    // Read in an earlier visit, so it says nothing about the chip connected now.
    dumps.set(info.savedId, { ...info, data, captured: false, restored: true });
  }
  return { ...saved, dump: dumps.get(saved.dump) || null, slots: saved.slots.map((id) => dumps.get(id)) };
}

export function clearWork() {
  return inTransaction("readwrite", async (bytes, record) => {
    bytes.clear();
    record.clear();
  });
}
