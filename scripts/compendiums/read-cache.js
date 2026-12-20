let generation = 0;
let documents = new WeakMap();
let indexes = new WeakMap();
let hooksRegistered = false;

export function getCompendiumReadCacheVersion() {
  return generation;
}

export function invalidateCompendiumReadCache() {
  generation += 1;
  documents = new WeakMap();
  indexes = new WeakMap();
}

function ensureHooks() {
  if (hooksRegistered || typeof globalThis.Hooks?.on !== 'function') return;
  hooksRegistered = true;
  Hooks.on('updateCompendium', invalidateCompendiumReadCache);
  for (const name of ['Item', 'JournalEntry', 'JournalEntryPage']) {
    for (const action of ['create', 'update', 'delete']) {
      Hooks.on(`${action}${name}`, (document) => {
        if (document?.pack || document?.parent?.pack || (!document?.parent && name !== 'JournalEntryPage')) {
          invalidateCompendiumReadCache();
        }
      });
    }
  }
}

export function getCachedPackDocuments(pack) {
  ensureHooks();
  if (!pack) return Promise.resolve([]);
  if (documents.has(pack)) return documents.get(pack);
  const cache = documents;
  const pending = Promise.resolve().then(() => pack.getDocuments()).catch((error) => {
    if (cache.get(pack) === pending) cache.delete(pack);
    throw error;
  });
  cache.set(pack, pending);
  return pending;
}

export function getCachedPackIndex(pack, { fields = [] } = {}) {
  ensureHooks();
  if (!pack) return Promise.resolve([]);
  const required = new Set(['_id', 'name', 'type', ...fields]);
  const entries = indexes.get(pack) ?? [];
  const cached = entries.find((entry) => [...required].every((field) => entry.fields.has(field)));
  if (cached) return cached.pending;
  const entry = { fields: required, pending: null };
  entry.pending = Promise.resolve().then(() => pack.getIndex({ fields })).catch((error) => {
    const index = entries.indexOf(entry);
    if (index >= 0) entries.splice(index, 1);
    throw error;
  });
  entries.push(entry);
  indexes.set(pack, entries);
  return entry.pending;
}
