"use strict";
// Authoritative personal state persistence, published-snapshot reconciliation,
// and two-phase notification delivery ledger for the background daemon & companion web UI.
// Zero external dependencies. Atomic writes under serialized async mutex.

const fs = require("node:fs");
const path = require("node:path");
const Campus = require("../app/campus.js");
const Feeds = require("../app/feeds.js");
const builder = require("./build.cjs");
const { defaultPaths, writeJsonAtomic } = require("./session.cjs");

const PERSONAL_STATE_FILE = "personal-state.json";

function snapshotDigestOfPacks(packs) {
  const parsed = packs.map(p => Feeds.parse(p));
  return JSON.stringify(parsed.map(p => [p.key, p.time, p.at, p.status]));
}

function summarizeDeliveries(deliveries = {}) {
  const counts = {
    generated: 0,
    pending: 0,
    sending: 0,
    accepted: 0,
    failed: 0,
    read: 0,
    superseded: 0,
    cancelled: 0,
    expired: 0,
    abandoned: 0
  };
  let lastAcceptedAt = null;
  let lastAttemptAt = null;
  let lastError = null;

  for (const entry of Object.values(deliveries)) {
    if (!entry || typeof entry !== "object") continue;
    if (Object.prototype.hasOwnProperty.call(counts, entry.status)) {
      counts[entry.status]++;
    }
    if (Number.isFinite(entry.acceptedAt) && (lastAcceptedAt === null || entry.acceptedAt > lastAcceptedAt)) {
      lastAcceptedAt = entry.acceptedAt;
    }
    if (Number.isFinite(entry.lastAttemptAt) && (lastAttemptAt === null || entry.lastAttemptAt > lastAttemptAt)) {
      lastAttemptAt = entry.lastAttemptAt;
    }
    if (entry.status === "failed" && entry.lastError) {
      lastError = entry.lastError;
    }
  }

  return {
    counts,
    lastAcceptedAt,
    lastAttemptAt,
    lastError
  };
}

function createStateStore(options = {}) {
  const paths = defaultPaths(options);
  const filePath = path.resolve(options.personalStatePath || path.join(paths.stateDir, PERSONAL_STATE_FILE));
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();
  const defaultNotifications = options.defaultNotifications !== undefined ? !!options.defaultNotifications : true;

  let cached = null;
  let mutex = Promise.resolve();
  const listeners = new Set();

  function runExclusive(fn) {
    const next = mutex.then(fn, fn);
    mutex = next.catch(() => {});
    return next;
  }

  function emitChange(alerts = []) {
    if (!cached) return;
    const copy = structuredClone(cached);
    for (const fn of listeners) {
      try { fn(copy, alerts); } catch {}
    }
  }

  function loadFromDisk() {
    if (cached) return cached;
    const now = nowFn();
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (parsed && parsed.version === 1) {
          if (!parsed.deliveries || typeof parsed.deliveries !== "object") parsed.deliveries = {};
          if (!parsed.sent || typeof parsed.sent !== "object") parsed.sent = {};
          if (!Array.isArray(parsed.reports)) parsed.reports = [];
          if (!Array.isArray(parsed.items)) parsed.items = [];
          if (!Array.isArray(parsed.imported)) parsed.imported = [];
          Campus.reconcileDeliveries(parsed, now);
          cached = parsed;
          return cached;
        }
      } catch {
        // Backup unreadable state file rather than silently overwriting user data without trace
        try {
          fs.copyFileSync(filePath, `${filePath}.corrupt.${now}.bak`);
        } catch {}
      }
    }
    const fresh = Campus.initial(now);
    fresh.notifications = defaultNotifications;
    cached = fresh;
    writeJsonAtomic(filePath, cached);
    return cached;
  }

  function saveToDisk() {
    if (!cached) return;
    writeJsonAtomic(filePath, cached);
  }

  async function getState() {
    return runExclusive(() => structuredClone(loadFromDisk()));
  }

  async function getDeliverySummary() {
    return runExclusive(() => summarizeDeliveries(loadFromDisk().deliveries));
  }

  async function applyAction(action, ms = nowFn()) {
    return runExclusive(() => {
      const state = loadFromDisk();
      const progress = () => JSON.stringify([
        state.demoDate,
        state.reports[0]?.created,
        state.sent,
        state.deliveryError,
        state.deliveries
      ]);
      const before = action.type === "tick" ? progress() : "";
      const alerts = Campus.apply(state, action, ms);
      if (alerts.length) {
        Campus.queueAlerts(state, alerts, ms, { enabled: state.notifications });
      } else {
        Campus.reconcileDeliveries(state, ms);
      }
      const changed = action.type !== "tick" || before !== progress() || alerts.length > 0;
      if (changed) {
        saveToDisk();
        emitChange(alerts);
      }
      return { state: structuredClone(state), alerts, changed };
    });
  }

  async function applyPacks(effectivePacks, ms = nowFn()) {
    if (!Array.isArray(effectivePacks) || !effectivePacks.length) {
      return { state: await getState(), alerts: [], imported: false };
    }
    const inputs = effectivePacks.map(item => (item && item.pack ? item.pack : item));
    return runExclusive(() => {
      const state = loadFromDisk();
      const parsed = inputs.map(d => Feeds.parse(d));
      const snapshot = JSON.stringify(parsed.map(p => [p.key, p.time, p.at, p.status]));
      const freshInputs = inputs.filter((d, i) => {
        const pack = parsed[i];
        const old = state.sources?.[pack.key];
        if (!old) return true;
        if (pack.time < old.time || pack.at < (old.at ?? old.time)) return false;
        return !(old.time === pack.time && (old.at ?? old.time) === pack.at && old.status === pack.status);
      });
      if (!freshInputs.length && state.snapshot === snapshot) {
        return { state: structuredClone(state), alerts: [], imported: false };
      }
      const alerts = freshInputs.length
        ? Campus.apply(state, { type: "sources", inputs: freshInputs, snapshot }, ms)
        : [];
      state.snapshot = snapshot;
      if (alerts.length) {
        Campus.queueAlerts(state, alerts, ms, { enabled: state.notifications });
      } else {
        Campus.reconcileDeliveries(state, ms);
      }
      saveToDisk();
      emitChange(alerts);
      return { state: structuredClone(state), alerts, imported: freshInputs.length > 0 };
    });
  }

  // Ensures published disk snapshots are never missed even if onPacks threw, process crashed right after build,
  // or the user ran `node collector/refresh.cjs --sync` manually in another terminal.
  async function reconcileFromDiskSnapshot(outputDir, ms = nowFn()) {
    const dir = path.resolve(
      outputDir || path.join(__dirname, "..", "private")
    );
    const jsonFile = path.join(dir, "校园消息.json");
    if (!fs.existsSync(dir)) return { reconciled: false, alerts: [] };
    try {
      // Trigger build rollback recovery if an interrupted journal marker was left behind.
      builder.readPacks({ outputDir: dir, dryRun: false });
    } catch {}
    if (!fs.existsSync(jsonFile)) return { reconciled: false, alerts: [] };

    let inputs;
    try {
      const parsedJson = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
      inputs = Array.isArray(parsedJson) ? parsedJson : [parsedJson];
      if (!inputs.length) return { reconciled: false, alerts: [] };
      // Validate before applying
      snapshotDigestOfPacks(inputs);
    } catch {
      return { reconciled: false, alerts: [] };
    }

    const res = await applyPacks(inputs, ms);
    return { reconciled: res.imported, alerts: res.alerts };
  }

  async function queueSystemAlert(alert, ms = nowFn()) {
    return runExclusive(() => {
      const state = loadFromDisk();
      if (!state.deliveries || typeof state.deliveries !== "object") state.deliveries = {};
      const key = String(alert.dedupeKey || alert.id);
      const existing = state.deliveries[key];
      if (existing && (existing.status === "accepted" || existing.status === "read")) {
        return { queued: false, entry: structuredClone(existing) };
      }
      const record = existing || {
        key,
        id: String(alert.id || key),
        target: String(alert.target || "system"),
        title: String(alert.title || "校园时间轴提示"),
        text: String(alert.text || ""),
        status: state.notifications ? "pending" : "generated",
        createdAt: ms,
        updatedAt: ms,
        attempts: 0,
        acceptedAt: null,
        readAt: null,
        lastAttemptAt: null,
        lastError: null,
        channel: null,
        itemDate: null,
        itemTime: null,
        dueMs: null,
        validDate: null
      };
      if (record.status === "generated" && state.notifications) {
        record.status = "pending";
        record.updatedAt = ms;
      }
      state.deliveries[key] = record;
      saveToDisk();
      return { queued: record.status === "pending", entry: structuredClone(record) };
    });
  }

  async function setNotificationsEnabled(enabled, ms = nowFn()) {
    return runExclusive(() => {
      const state = loadFromDisk();
      Campus.apply(state, {
        type: "prefs",
        time: state.digestTime || "20:00",
        reminder: state.reminder || "standard",
        notifications: !!enabled
      }, ms);
      saveToDisk();
      emitChange([]);
      return structuredClone(state);
    });
  }

  // Two-phase notification flush:
  // 1) Re-verify item validity right before each send and persist "sending" marker.
  // 2) Call OS/mock notifier outside data corruption risk, then persist "accepted" or "failed".
  async function flushNotifications(notifier, ms = nowFn()) {
    if (!notifier) return { attempted: 0, accepted: 0, failed: 0, results: [] };

    const candidates = await runExclusive(() => {
      const state = loadFromDisk();
      return Campus.pendingDeliveries(state, ms, { enabled: state.notifications }).map(e => e.key);
    });

    let attempted = 0, accepted = 0, failed = 0;
    const results = [];

    for (const key of candidates) {
      const currentTs = nowFn();
      const entryToSend = await runExclusive(() => {
        const state = loadFromDisk();
        const stillPending = Campus.pendingDeliveries(state, currentTs, { enabled: state.notifications })
          .find(e => e.key === key);
        if (!stillPending) return null;
        Campus.markDeliverySending(state, key, currentTs, notifier.mode);
        saveToDisk();
        return structuredClone(stillPending);
      });

      if (!entryToSend) continue;

      attempted++;
      const outcome = await notifier.send(entryToSend);
      if (outcome.ok) accepted++;
      else failed++;

      await runExclusive(() => {
        const state = loadFromDisk();
        Campus.recordDelivery(
          state,
          key,
          { ok: !!outcome.ok, channel: outcome.channel || notifier.mode, error: outcome.error },
          nowFn()
        );
        saveToDisk();
      });

      results.push({ key, id: entryToSend.id, ...outcome });
    }

    if (attempted > 0) {
      await runExclusive(() => {
        loadFromDisk();
        emitChange([]);
      });
    }

    return { attempted, accepted, failed, results };
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return {
    filePath,
    getState,
    getDeliverySummary,
    applyAction,
    applyPacks,
    reconcileFromDiskSnapshot,
    queueSystemAlert,
    setNotificationsEnabled,
    flushNotifications,
    subscribe
  };
}

module.exports = {
  PERSONAL_STATE_FILE,
  summarizeDeliveries,
  createStateStore
};
