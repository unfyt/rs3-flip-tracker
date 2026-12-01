/** IndexedDB wrapper for RS3 Flip Tracker. */
(function (global) {
  const DB_NAME = "rs3-flip-tracker";
  const DB_VERSION = 2;
  const STORES = ["settings", "items", "flips", "lots", "queue", "watch", "prices", "meta"];
  let dbPromise = null;

  const DEFAULT_SETTINGS = {
    id: "settings",
    geTaxRate: 0.02,
    slotCount: 8,
    cashOnHand: 0,
    displayName: "Ralph",
    lastBackupAt: null,
    pricesProxyUrl: "",
    importedOnce: false
  };

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function (ev) {
        const db = req.result;
        const from = ev.oldVersion || 0;
        STORES.forEach(function (name) {
          if (!db.objectStoreNames.contains(name)) {
            const store = db.createObjectStore(name, { keyPath: "id" });
            if (name === "flips") {
              store.createIndex("status", "status", { unique: false });
              store.createIndex("itemName", "itemName", { unique: false });
              store.createIndex("openedAt", "openedAt", { unique: false });
              store.createIndex("importHash", "importHash", { unique: false });
              store.createIndex("kind", "kind", { unique: false });
            }
            if (name === "lots") store.createIndex("flipId", "flipId", { unique: false });
            if (name === "items") store.createIndex("name", "name", { unique: false });
            if (name === "prices") store.createIndex("fetchedAt", "fetchedAt", { unique: false });
          }
        });
        if (from < 2 && db.objectStoreNames.contains("flips")) {
          const store = req.transaction.objectStore("flips");
          if (!store.indexNames.contains("kind")) {
            store.createIndex("kind", "kind", { unique: false });
          }
          store.openCursor().onsuccess = function (e) {
            const cursor = e.target.result;
            if (!cursor) return;
            const v = cursor.value;
            if (!v.kind) {
              v.kind = "flip";
              cursor.update(v);
            }
            cursor.continue();
          };
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return dbPromise;
  }

  function txDone(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
      tx.onabort = function () { reject(tx.error || new Error("aborted")); };
    });
  }

  function reqToPromise(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  async function withStore(storeName, mode, fn) {
    const db = await openDb();
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const result = fn(store, tx);
    await txDone(tx);
    return result;
  }

  async function getAll(storeName) {
    return withStore(storeName, "readonly", function (store) { return reqToPromise(store.getAll()); });
  }

  async function get(storeName, id) {
    return withStore(storeName, "readonly", function (store) { return reqToPromise(store.get(id)); });
  }

  async function put(storeName, value) {
    return withStore(storeName, "readwrite", function (store) {
      store.put(value);
      return value;
    });
  }

  async function putMany(storeName, values) {
    const db = await openDb();
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    values.forEach(function (v) { store.put(v); });
    await txDone(tx);
    return values.length;
  }

  async function del(storeName, id) {
    return withStore(storeName, "readwrite", function (store) { store.delete(id); });
  }

  async function clearStore(storeName) {
    return withStore(storeName, "readwrite", function (store) { store.clear(); });
  }

  async function getByIndex(storeName, indexName, value) {
    return withStore(storeName, "readonly", function (store) {
      return reqToPromise(store.index(indexName).getAll(value));
    });
  }

  async function getSettings() {
    const s = await get("settings", "settings");
    return Object.assign({}, DEFAULT_SETTINGS, s || {});
  }

  async function saveSettings(partial) {
    const cur = await getSettings();
    const next = Object.assign({}, cur, partial, { id: "settings" });
    await put("settings", next);
    return next;
  }

  async function exportBackup() {
    const settings = await getSettings();
    const items = await getAll("items");
    const flips = await getAll("flips");
    const lots = await getAll("lots");
    const queue = await getAll("queue");
    const watch = await getAll("watch");
    const prices = await getAll("prices");
    const meta = await getAll("meta");
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      settings: settings,
      items: items,
      flips: flips,
      lots: lots,
      queue: queue,
      watch: watch,
      prices: prices,
      meta: meta
    };
  }

  async function importBackup(data, opts) {
    opts = opts || {};
    const replace = opts.replace !== false;
    if (!data || data.version !== 1) throw new Error("Invalid backup file");
    const names = ["settings", "items", "flips", "lots", "queue", "watch", "prices", "meta"];
    if (replace) {
      for (const n of names) await clearStore(n);
    }
    if (data.settings) await put("settings", Object.assign({}, DEFAULT_SETTINGS, data.settings, { id: "settings" }));
    for (const n of names) {
      if (n === "settings") continue;
      let arr = data[n];
      if (!Array.isArray(arr) || !arr.length) continue;
      if (n === "flips") {
        arr = arr.map(function (f) {
          return Object.assign({}, f, { kind: f.kind || "flip" });
        });
      }
      await putMany(n, arr);
    }
  }

  /** Backfill kind on flips that predate v2 (safe to call on every boot). */
  async function migrateFlipKinds() {
    const flips = await getAll("flips");
    const missing = flips.filter(function (f) { return !f.kind; });
    if (!missing.length) return 0;
    await putMany(
      "flips",
      missing.map(function (f) {
        return Object.assign({}, f, { kind: "flip" });
      })
    );
    return missing.length;
  }

  /**
   * Normalize queue rows to attempt lifecycle shape:
   * openedAt, closedAt, qtyFilled, status open|filled|cancelled|promoted.
   */
  async function migrateQueueLifecycle() {
    const queue = await getAll("queue");
    const next = [];
    queue.forEach(function (q) {
      const row = Object.assign({}, q);
      let changed = false;
      if (!row.openedAt) {
        row.openedAt = row.date || new Date().toISOString();
        changed = true;
      }
      if (row.qtyFilled == null && row.qtyBought != null) {
        row.qtyFilled = Number(row.qtyBought) || 0;
        changed = true;
      }
      if (row.qtyFilled == null) {
        row.qtyFilled = 0;
        changed = true;
      }
      if (!row.status) {
        row.status = row.qtyFilled > 0 ? "filled" : "open";
        changed = true;
      }
      // Legacy filled without closedAt → treat as settled history
      if (row.status !== "open" && !row.closedAt) {
        row.closedAt = row.openedAt || row.date || new Date().toISOString();
        changed = true;
      }
      if (row.status === "open") {
        row.closedAt = row.closedAt || null;
      }
      if (changed) next.push(row);
    });
    if (next.length) await putMany("queue", next);
    return next.length;
  }

  global.RS3FT = Object.assign(global.RS3FT || {}, {
    db: {
      openDb: openDb,
      getAll: getAll,
      get: get,
      put: put,
      putMany: putMany,
      del: del,
      clearStore: clearStore,
      getByIndex: getByIndex,
      getSettings: getSettings,
      saveSettings: saveSettings,
      exportBackup: exportBackup,
      importBackup: importBackup,
      migrateFlipKinds: migrateFlipKinds,
      migrateQueueLifecycle: migrateQueueLifecycle,
      DEFAULT_SETTINGS: DEFAULT_SETTINGS
    }
  });
})(window);
