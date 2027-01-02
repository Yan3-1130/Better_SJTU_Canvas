"use strict";
// Service Worker for Campus Timeline F2 Web Push PWA.
// Strictly satisfies iOS Safari WebKit requirements:
// 1. Every push event immediately calls self.registration.showNotification(...) inside event.waitUntil.
// 2. Notification clicks ONLY route to strictly same-origin detail URLs (never arbitrary payload URLs).
// 3. Static shell is cached so tapping a notification on cellular/offline always opens the detail page.

importScripts("./idb.js");

const CACHE_PREFIX = "campus-timeline-f2-";
const CACHE_NAME = CACHE_PREFIX + "v4";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./crypto.js",
  "./idb.js",
  "./app.js",
  "./mark.svg",
  "./manifest.webmanifest",
  "./icon-180.png",
  "./icon-192.png",
  "./icon-512.png"
];

const SAFE_EVENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function sanitizeEventId(raw) {
  const s = String(raw || "").trim();
  if (SAFE_EVENT_ID_RE.test(s)) return s;
  return "f2-fallback-" + Date.now();
}

function getScopeUrl() {
  const raw = self.registration?.scope || (self.location.origin + "/");
  const u = new URL(raw, self.location.origin);
  if (!u.pathname.endsWith("/")) u.pathname += "/";
  return u;
}

function isInScope(rawUrl) {
  try {
    const scope = getScopeUrl();
    const target = new URL(rawUrl, scope);
    if (target.origin !== scope.origin) return false;
    const scopePath = scope.pathname;
    const scopeNoSlash = scopePath.length > 1 ? scopePath.slice(0, -1) : "/";
    return target.pathname.startsWith(scopePath) || target.pathname === scopeNoSlash;
  } catch {
    return false;
  }
}

function buildSafeDetailUrl(eventId) {
  const scope = getScopeUrl();
  const url = new URL("./", scope);
  url.searchParams.set("view", "detail");
  url.searchParams.set("eventId", eventId);
  if (!isInScope(url.toString())) {
    throw new Error("拒绝超出当前 PWA 作用域的通知跳转");
  }
  return url.toString();
}

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(
      SHELL_ASSETS.map(asset => cache.add(asset).catch(() => {}))
    );
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      // Strictly limit cache cleanup to this app's namespace so sibling apps on shared origins are untouched.
      keys
        .filter(k => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
        .map(k => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;
  if (!isInScope(req.url)) return;
  const url = new URL(req.url);
  if (url.pathname.includes("/api/") || url.pathname.endsWith("/config.json")) return;

  // Navigation requests (including ?view=detail&eventId=...) serve cached index.html cleanly offline.
  if (req.mode === "navigate") {
    event.respondWith((async () => {
      try {
        const net = await fetch(req);
        return net;
      } catch {
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match("./index.html")) || (await cache.match("./")) || Response.error();
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req);
    if (cached) return cached;
    try {
      const net = await fetch(req);
      if (net && net.ok) {
        cache.put(req, net.clone()).catch(() => {});
      }
      return net;
    } catch {
      return Response.error();
    }
  })());
});

self.addEventListener("push", event => {
  event.waitUntil((async () => {
    const nowMs = Date.now();
    let raw = null;
    try {
      if (event.data) {
        raw = event.data.json();
      }
    } catch {
      try {
        const text = event.data ? event.data.text() : "";
        raw = text ? { body: text } : null;
      } catch {
        raw = null;
      }
    }

    const eventId = sanitizeEventId(raw?.eventId);
    const title = String(raw?.title || "校园时间轴 · 测试提醒").slice(0, 80);
    const body = String(raw?.body || "收到一条来自电脑端的合成测试提醒，点击查看详情。").slice(0, 180);

    const record = {
      eventId,
      isSynthetic: raw?.isSynthetic !== false,
      title,
      body,
      course: String(raw?.course || "示例课程").slice(0, 48),
      taskTitle: String(raw?.taskTitle || title).slice(0, 80),
      deadlineText: String(raw?.deadlineText || "未提供具体时刻").slice(0, 64),
      remainingText: String(raw?.remainingText || "-").slice(0, 32),
      statusText: String(raw?.statusText || "尚未完成").slice(0, 32),
      sourceLabel: String(raw?.sourceLabel || "合成测试提醒（非真实课程）").slice(0, 64),
      sentAtMs: Number.isFinite(raw?.sentAtMs) ? raw.sentAtMs : null,
      sentAtBjt: String(raw?.sentAtBjt || "未提供").slice(0, 64),
      receivedAtMs: nowMs,
      receivedAtBjt: self.CampusF2Db.formatBeijingTime(nowMs)
    };

    const detailUrl = buildSafeDetailUrl(eventId);

    // Always invoke showNotification immediately (iOS WebKit revokes permission if push is silent).
    const showPromise = self.registration.showNotification(title, {
      body,
      icon: "./icon-192.png",
      badge: "./icon-192.png",
      tag: eventId,
      data: {
        eventId,
        detailPath: `./?view=detail&eventId=${encodeURIComponent(eventId)}`
      }
    });

    const persistPromise = self.CampusF2Db.saveEvent(record).catch(() => null);
    const notifyClientsPromise = self.clients.matchAll({ type: "window", includeUncontrolled: true })
      .then(list => {
        for (const client of list) {
          if (!isInScope(client.url)) continue;
          try {
            client.postMessage({ type: "F2_PUSH_RECEIVED", event: record, detailUrl });
          } catch {}
        }
      })
      .catch(() => {});

    await Promise.all([showPromise, persistPromise, notifyClientsPromise]);
  })());
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const rawId = event.notification?.data?.eventId;
    const safeId = sanitizeEventId(rawId);
    const targetUrl = buildSafeDetailUrl(safeId);

    const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of list) {
      if (!isInScope(client.url)) continue;

      try {
        client.postMessage({ type: "F2_OPEN_EVENT", eventId: safeId });
      } catch {}
      if ("focus" in client) {
        await client.focus().catch(() => {});
      }
      if ("navigate" in client && client.url !== targetUrl) {
        await client.navigate(targetUrl).catch(() => {});
      }
      return;
    }

    if (self.clients.openWindow) {
      await self.clients.openWindow(targetUrl);
    }
  })());
});

self.addEventListener("pushsubscriptionchange", event => {
  event.waitUntil(
    self.CampusF2Db.setMeta("subscriptionNeedsRepair", true).catch(() => {})
  );
});
