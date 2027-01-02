"use strict";
// Shared IndexedDB storage for F2 PWA (used by both app.js and sw.js via importScripts).
// Stores received synthetic test events and non-secret pairing metadata locally on the phone.

(function initCampusF2Db(globalScope) {
  const DB_NAME = "campus-timeline-f2";
  const DB_VERSION = 1;
  const MAX_EVENTS = 100;

  function openDb() {
    return new Promise((resolve, reject) => {
      if (!globalScope.indexedDB) {
        reject(new Error("当前环境不支持 IndexedDB"));
        return;
      }
      const req = globalScope.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("events")) {
          const store = db.createObjectStore("events", { keyPath: "eventId" });
          store.createIndex("receivedAtMs", "receivedAtMs", { unique: false });
        }
        if (!db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta", { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("IndexedDB 打开失败"));
    });
  }

  async function withStore(storeName, mode, fn) {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        let result;
        try {
          result = fn(store);
        } catch (err) {
          reject(err);
          return;
        }
        tx.oncomplete = () => resolve(result?._resolvedValue !== undefined ? result._resolvedValue : result);
        tx.onerror = () => reject(tx.error || new Error("IndexedDB 事务失败"));
        tx.onabort = () => reject(tx.error || new Error("IndexedDB 事务中止"));
      });
    } finally {
      db.close();
    }
  }

  function reqPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function getMeta(key) {
    const db = await openDb();
    try {
      const tx = db.transaction("meta", "readonly");
      const rec = await reqPromise(tx.objectStore("meta").get(key));
      return rec ? rec.value : null;
    } finally {
      db.close();
    }
  }

  async function setMeta(key, value) {
    await withStore("meta", "readwrite", store => {
      store.put({ key, value, updatedAt: Date.now() });
    });
  }

  async function deleteMeta(key) {
    await withStore("meta", "readwrite", store => {
      store.delete(key);
    });
  }

  async function saveEvent(eventRecord) {
    const db = await openDb();
    try {
      const tx = db.transaction("events", "readwrite");
      const store = tx.objectStore("events");
      const existing = await reqPromise(store.get(eventRecord.eventId));
      const merged = existing
        ? { ...existing, ...eventRecord, duplicateCount: (existing.duplicateCount || 0) + 1 }
        : { ...eventRecord, duplicateCount: 0 };
      store.put(merged);
      const all = await reqPromise(store.getAll());
      if (all.length > MAX_EVENTS) {
        all.sort((a, b) => (a.receivedAtMs || 0) - (b.receivedAtMs || 0));
        for (const old of all.slice(0, all.length - MAX_EVENTS)) {
          store.delete(old.eventId);
        }
      }
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      return { record: merged, wasDuplicate: Boolean(existing) };
    } finally {
      db.close();
    }
  }

  async function getEvent(eventId) {
    const db = await openDb();
    try {
      const tx = db.transaction("events", "readonly");
      return (await reqPromise(tx.objectStore("events").get(eventId))) || null;
    } finally {
      db.close();
    }
  }

  async function listEvents(limit = 30) {
    const db = await openDb();
    try {
      const tx = db.transaction("events", "readonly");
      const all = await reqPromise(tx.objectStore("events").getAll());
      return all
        .sort((a, b) => (b.receivedAtMs || 0) - (a.receivedAtMs || 0))
        .slice(0, limit);
    } finally {
      db.close();
    }
  }

  async function clearEvents() {
    await withStore("events", "readwrite", store => {
      store.clear();
    });
  }

  function formatBeijingTime(ms) {
    const shifted = new Date(Number(ms || Date.now()) + 8 * 3600 * 1000);
    const pad = n => String(n).padStart(2, "0");
    return (
      shifted.getUTCFullYear() + "-" +
      pad(shifted.getUTCMonth() + 1) + "-" +
      pad(shifted.getUTCDate()) + " " +
      pad(shifted.getUTCHours()) + ":" +
      pad(shifted.getUTCMinutes()) + ":" +
      pad(shifted.getUTCSeconds()) + " (北京时间)"
    );
  }

  globalScope.CampusF2Db = {
    getMeta,
    setMeta,
    deleteMeta,
    saveEvent,
    getEvent,
    listEvents,
    clearEvents,
    formatBeijingTime
  };
})(typeof self !== "undefined" ? self : window);
