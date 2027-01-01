const Local = (() => {
  "use strict";
  const C = Campus, key = "campus.timeline.v1";
  const extension = !!globalThis.chrome?.runtime?.id && location.protocol === "chrome-extension:";
  const worker = typeof document === "undefined";
  const companion = !extension && !worker &&
    typeof location !== "undefined" &&
    /^https?:$/.test(location.protocol) &&
    !!document.querySelector('meta[name="campus-companion"]');

  let daemonInfo = null;
  const daemonListeners = new Set();
  function setDaemonInfo(next) {
    daemonInfo = next || null;
    for (const fn of daemonListeners) {
      try { fn(daemonInfo); } catch {}
    }
  }

  async function requestCompanion(pathname, init = {}) {
    const res = await fetch(pathname, {
      cache: "no-store",
      credentials: "same-origin",
      ...init,
      headers: {
        "X-Campus-Client": "companion-web",
        ...(init.headers || {})
      }
    });
    let payload = null;
    try { payload = await res.json(); } catch {}
    if (!res.ok || !payload || payload.error) {
      throw Error(payload?.error || ("本机后台服务响应异常 (" + res.status + ")"));
    }
    if (payload.daemon !== undefined) setDaemonInfo(payload.daemon);
    return payload;
  }

  async function load() {
    if (companion) {
      const payload = await requestCompanion("/api/state");
      if (payload.state && payload.state.version !== 1) {
        throw Error("存档版本不同，请保留当前数据");
      }
      return payload.state || null;
    }
    const data = extension
      ? (await chrome.storage.local.get(key))[key]
      : JSON.parse(localStorage.getItem(key) || "null");
    if (data && data.version !== 1) throw Error("存档版本不同，请保留当前浏览器中的数据");
    return data;
  }

  function store(data) {
    if (extension) return chrome.storage.local.set({ [key]: data });
    localStorage.setItem(key, JSON.stringify(data));
  }

  async function deliverLocalNotifications(state, now) {
    if (companion) return false; // Companion web UI delegates OS notifications strictly to the Node.js background daemon.
    const canDeliverInCurrentContext = (extension && worker) || (!extension && !worker);
    if (!canDeliverInCurrentContext || !state.notifications) return false;

    const pending = C.pendingDeliveries(state, now, { enabled: state.notifications });
    if (!pending.length) return false;

    // Persist pending state before invoking external notification APIs.
    await store(state);

    for (const entry of pending) {
      C.markDeliverySending(state, entry.key, now, extension ? "extension" : "web");
      try {
        if (extension && worker) {
          await chrome.notifications.create(entry.id, {
            type: "basic",
            iconUrl: chrome.runtime.getURL("icon.png"),
            title: entry.title,
            message: entry.text
          });
        } else {
          if (!("Notification" in window) || Notification.permission !== "granted") {
            throw Error("Permission unavailable");
          }
          const message = new Notification(entry.title, { body: entry.text, tag: entry.id });
          message.onclick = () => { window.focus(); message.close(); };
        }
        C.recordDelivery(state, entry.key, { ok: true, channel: extension ? "extension" : "web" }, Date.now());
      } catch (err) {
        C.recordDelivery(
          state,
          entry.key,
          { ok: false, channel: extension ? "extension" : "web", error: err?.message || String(err) },
          Date.now()
        );
      }
    }
    await store(state);
    return true;
  }

  async function commit(action) {
    const now = Date.now();
    const prior = await load();
    const state = prior || C.initial(now);
    const snapshotProgress = () => JSON.stringify([
      state.demoDate,
      state.reports[0]?.created,
      state.sent,
      state.deliveryError,
      state.deliveries
    ]);
    const was = action.type === "tick" ? snapshotProgress() : "";
    const alerts = C.apply(state, action, now);
    if (alerts.length) {
      C.queueAlerts(state, alerts, now, { enabled: state.notifications });
    } else if (state.deliveries && Object.keys(state.deliveries).length) {
      C.reconcileDeliveries(state, now);
    }

    const deliveredOrAttempted = await deliverLocalNotifications(state, now);
    if (!deliveredOrAttempted && (!prior || action.type !== "tick" || was !== snapshotProgress())) {
      await store(state);
    }
    return { state, alerts };
  }

  let queue = Promise.resolve();
  function send(action) {
    if (companion) {
      const execute = () => requestCompanion("/api/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action })
      });
      queue = queue.then(execute, execute);
      return queue;
    }
    if (extension && !worker) {
      return chrome.runtime.sendMessage({ action }).then(res => {
        if (!res || res.error) throw Error(res?.error || "未连接到扩展，请重新打开页面");
        return res;
      });
    }
    const execute = () => !extension && globalThis.navigator?.locks
      ? navigator.locks.request(key, () => commit(action))
      : commit(action);
    queue = queue.then(execute, execute);
    return queue;
  }

  function subscribe(callback) {
    if (companion && typeof EventSource !== "undefined") {
      const es = new EventSource("/api/events");
      es.addEventListener("state", ev => {
        try {
          const payload = JSON.parse(ev.data);
          if (payload.daemon !== undefined) setDaemonInfo(payload.daemon);
          if (payload.state) callback(payload.state);
        } catch {}
      });
      es.addEventListener("daemon", ev => {
        try {
          const payload = JSON.parse(ev.data);
          setDaemonInfo(payload);
        } catch {}
      });
      es.onerror = () => {
        if (daemonInfo && daemonInfo.running) {
          setDaemonInfo({ ...daemonInfo, sseConnected: false });
        }
      };
      return () => es.close();
    }
    if (extension) {
      chrome.storage.onChanged.addListener((changes, space) => {
        if (space === "local" && changes[key]?.newValue) callback(changes[key].newValue);
      });
    } else if (typeof window !== "undefined") {
      window.addEventListener("storage", e => {
        if (e.key === key && e.newValue) callback(JSON.parse(e.newValue));
      });
    }
    return () => {};
  }

  function getDaemonInfo() {
    return daemonInfo;
  }

  function subscribeDaemon(callback) {
    daemonListeners.add(callback);
    return () => daemonListeners.delete(callback);
  }

  return {
    send,
    subscribe,
    extension,
    companion,
    load,
    getDaemonInfo,
    subscribeDaemon
  };
})();
if (typeof module !== "undefined") module.exports = Local;
