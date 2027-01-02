"use strict";
// Main UI controller for Campus Timeline F2 PWA.
// Handles compatibility detection, iOS Home Screen guidance, E2E-encrypted pairing,
// single-gesture Notification + PushManager subscription, detail routing, and unpairing.

(function initCampusF2App() {
  const $ = id => document.getElementById(id);
  const SAFE_EVENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  const BRIDGE_COOKIE_NAME = "campus_f2_bridge";
  const BRIDGE_COOKIE_TTL_SECONDS = 300; // 5-minute max bridge window for Safari -> Home Screen handoff

  const state = {
    swRegistration: null,
    defaultRelayBase: "",
    pendingOffer: null,
    pairedMeta: null,
    forcePairView: false
  };

  function detectEnvironment() {
    const ua = navigator.userAgent || "";
    const isIOS = /iPhone|iPad|iPod/i.test(ua) ||
      (navigator.platform === "MacIntel" && Number(navigator.maxTouchPoints || 0) > 1);
    const isStandalone = Boolean(
      (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
      window.navigator.standalone === true
    );
    const isSecure = Boolean(window.isSecureContext);
    const hasServiceWorker = "serviceWorker" in navigator;
    const hasPushManager = "PushManager" in window;
    const hasNotification = "Notification" in window;
    const hasWebCrypto = Boolean(window.crypto && window.crypto.subtle);
    const permission = hasNotification ? Notification.permission : "unsupported";

    return {
      isIOS,
      isStandalone,
      isSecure,
      hasServiceWorker,
      hasPushManager,
      hasNotification,
      hasWebCrypto,
      permission,
      supported: isSecure && hasServiceWorker && hasPushManager && hasNotification && hasWebCrypto
    };
  }

  function showBanner(message, type = "info") {
    const el = $("alertBanner");
    if (!message) {
      el.hidden = true;
      el.textContent = "";
      el.className = "banner";
      return;
    }
    el.hidden = false;
    el.textContent = message;
    el.className = "banner" + (type === "error" ? " is-error" : type === "warn" ? " is-warn" : "");
  }

  function setStatusPill(text, kind = "neutral") {
    const el = $("statusPill");
    el.textContent = text;
    el.className = "pill pill-" + kind;
  }

  function hideAllViews() {
    for (const id of ["detailView", "iosInstallView", "unsupportedView", "deniedView", "pairView", "pairedView"]) {
      $(id).hidden = true;
    }
  }

  function getScopeCookiePath() {
    try {
      const p = new URL("./", location.href).pathname;
      return p.endsWith("/") ? p : p + "/";
    } catch {
      return "/";
    }
  }

  function readBridgeCookie() {
    try {
      const parts = document.cookie.split(";").map(s => s.trim());
      for (const p of parts) {
        if (p.startsWith(BRIDGE_COOKIE_NAME + "=")) {
          const parsed = JSON.parse(decodeURIComponent(p.slice(BRIDGE_COOKIE_NAME.length + 1)));
          if (!parsed || typeof parsed !== "object") {
            clearBridgeCookie();
            return null;
          }
          if (Number.isFinite(parsed.expiresAt) && Date.now() >= parsed.expiresAt) {
            clearBridgeCookie();
            return null;
          }
          return parsed;
        }
      }
    } catch {
      clearBridgeCookie();
    }
    return null;
  }

  function writeBridgeCookie(obj) {
    try {
      const scopePath = getScopeCookiePath();
      const secure = location.protocol === "https:" ? "; Secure" : "";
      const payload = {
        code: obj.code || "",
        relay: obj.relay || "",
        expiresAt: Date.now() + BRIDGE_COOKIE_TTL_SECONDS * 1000
      };
      document.cookie = `${BRIDGE_COOKIE_NAME}=${encodeURIComponent(JSON.stringify(payload))}; Max-Age=${BRIDGE_COOKIE_TTL_SECONDS}; Path=${scopePath}; SameSite=Strict${secure}`;
    } catch {}
  }

  function clearBridgeCookie() {
    try {
      const scopePath = getScopeCookiePath();
      const secure = location.protocol === "https:" ? "; Secure" : "";
      document.cookie = `${BRIDGE_COOKIE_NAME}=; Max-Age=0; Path=${scopePath}; SameSite=Strict${secure}`;
      if (scopePath !== "/") {
        // Also clear any legacy root-scoped cookie from older sessions.
        document.cookie = `${BRIDGE_COOKIE_NAME}=; Max-Age=0; Path=/; SameSite=Lax${secure}`;
      }
    } catch {}
  }

  function consumeBridgeCookie() {
    const data = readBridgeCookie();
    if (data) {
      clearBridgeCookie();
    }
    return data;
  }

  function scrubPairingSecretsFromUrl() {
    try {
      const u = new URL(location.href);
      let changed = false;
      if (u.searchParams.has("code")) {
        u.searchParams.delete("code");
        changed = true;
      }
      if (u.searchParams.has("relay")) {
        u.searchParams.delete("relay");
        changed = true;
      }
      if (u.hash && /(?:^|[#&])(code|relay)=/i.test(u.hash)) {
        const hashParams = new URLSearchParams(u.hash.replace(/^#/, ""));
        hashParams.delete("code");
        hashParams.delete("relay");
        const nextHash = hashParams.toString();
        u.hash = nextHash ? "#" + nextHash : "";
        changed = true;
      }
      if (changed && window.history && typeof window.history.replaceState === "function") {
        window.history.replaceState(history.state, "", u.toString());
      }
    } catch {}
  }

  function parseInitialParams() {
    const query = new URLSearchParams(location.search);
    const hashParams = new URLSearchParams(location.hash.replace(/^#/, ""));
    const view = query.get("view") || "";
    const eventId = query.get("eventId") || "";
    // Prefer URL fragment (#code=...&relay=...) so pairing secrets never travel in HTTP requests.
    const code = hashParams.get("code") || query.get("code") || "";
    const relay = hashParams.get("relay") || query.get("relay") || "";
    if (code || relay) {
      scrubPairingSecretsFromUrl();
    }
    return { view, eventId, code, relay };
  }

  function sanitizeRelayBase(raw) {
    const candidate = String(raw || "").trim().replace(/\/+$/, "");
    if (!candidate) return location.origin;
    let u;
    try {
      u = new URL(candidate);
    } catch {
      throw new Error("配对中继地址格式无效");
    }
    const isLocal = u.hostname === "127.0.0.1" || u.hostname === "localhost";
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLocal)) {
      throw new Error("配对中继地址必须使用 HTTPS");
    }
    return u.toString().replace(/\/+$/, "");
  }

  function getActiveRelayBase() {
    const inputVal = $("relayUrlInput").value.trim();
    return sanitizeRelayBase(inputVal || state.defaultRelayBase || location.origin);
  }

  function formatInputCode(raw) {
    const clean = String(raw || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 8);
    return clean.length > 4 ? clean.slice(0, 4) + "-" + clean.slice(4) : clean;
  }

  function makeDeviceId() {
    if (crypto.randomUUID) {
      return "dev-" + crypto.randomUUID().replace(/-/g, "").slice(0, 20);
    }
    const bytes = crypto.getRandomValues(new Uint8Array(10));
    return "dev-" + Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
  }

  function detectDeviceLabel(env) {
    if (env.isIOS) return "iPhone · Safari PWA";
    const ua = navigator.userAgent || "";
    if (/Android/i.test(ua)) return "Android · PWA";
    return "桌面浏览器 · PWA";
  }

  async function loadConfig() {
    try {
      const res = await fetch("./config.json?t=" + Date.now(), { cache: "no-store" });
      if (res.ok) {
        const cfg = await res.json();
        if (cfg && typeof cfg.relayBase === "string" && cfg.relayBase.trim()) {
          state.defaultRelayBase = cfg.relayBase.trim().replace(/\/+$/, "");
          $("relayUrlInput").value = state.defaultRelayBase;
        }
      }
    } catch {}
  }

  async function ensureServiceWorker() {
    if (!("serviceWorker" in navigator)) return null;
    try {
      const reg = await navigator.serviceWorker.register("./sw.js", { scope: "./" });
      state.swRegistration = reg;
      return reg;
    } catch (err) {
      showBanner("Service Worker 注册失败：" + err.message, "error");
      return null;
    }
  }

  function renderUnsupported(env) {
    hideAllViews();
    $("unsupportedView").hidden = false;
    setStatusPill("不支持", "danger");
    if (!env.isSecure) {
      $("unsupportedTitle").textContent = "需要通过受信任的 HTTPS 访问";
      $("unsupportedReason").textContent = "浏览器要求在 HTTPS 安全上下文中才能注册 Service Worker 和接收 Web Push 系统通知。";
    } else {
      $("unsupportedTitle").textContent = "当前浏览器未开放 Web Push 接口";
      $("unsupportedReason").textContent = "请使用 iOS 16.4 及以上版本的 Safari 添加到主屏幕后打开，或使用现代桌面浏览器进行本地验证。";
    }
    const checks = [
      ["HTTPS 安全上下文", env.isSecure],
      ["Service Worker 支持", env.hasServiceWorker],
      ["PushManager 接口", env.hasPushManager],
      ["Notification 接口", env.hasNotification],
      ["Web Crypto 加密", env.hasWebCrypto]
    ];
    const list = $("envChecklist");
    list.innerHTML = "";
    for (const [label, ok] of checks) {
      const li = document.createElement("li");
      const nameSpan = document.createElement("span");
      nameSpan.textContent = label;
      const stateSpan = document.createElement("strong");
      stateSpan.textContent = ok ? "已支持" : "不支持";
      stateSpan.style.color = ok ? "var(--forest)" : "var(--red)";
      li.append(nameSpan, stateSpan);
      list.appendChild(li);
    }
  }

  function renderIosInstallGuide(prefillCode) {
    hideAllViews();
    $("iosInstallView").hidden = false;
    setStatusPill("待添加至主屏幕", "warn");
    if (prefillCode) {
      $("iosPrefillBox").hidden = false;
      $("iosPrefillCode").textContent = formatInputCode(prefillCode);
    } else {
      $("iosPrefillBox").hidden = true;
    }
  }

  function renderPermissionDenied(env) {
    hideAllViews();
    $("deniedView").hidden = false;
    setStatusPill("权限已拒绝", "danger");
    const steps = $("deniedSteps");
    steps.innerHTML = "";
    const items = env.isIOS
      ? [
          "打开 iPhone 系统「设置」→「通知」→ 找到「校园时间轴」。",
          "开启「允许通知」，并确认勾选「锁定屏幕」「通知中心」「横幅」。",
          "如需立即弹出提示，建议将横幅风格设为「持续」或「临时」，并检查是否处于「专注模式」或静音状态。",
          "返回主屏幕重新打开「校园时间轴」，点击下方「重新检测」。"
        ]
      : [
          "点击浏览器地址栏左侧的站点权限图标。",
          "将「通知（Notifications）」权限从「阻止」改为「允许」。",
          "点击下方「重新检测」继续配对。"
        ];
    for (const text of items) {
      const li = document.createElement("li");
      li.textContent = text;
      steps.appendChild(li);
    }
  }

  async function renderDetailView(eventId) {
    hideAllViews();
    $("detailView").hidden = false;
    setStatusPill("提醒详情", "ok");

    const cleanId = SAFE_EVENT_ID_RE.test(String(eventId || "")) ? String(eventId) : "";
    const rec = cleanId ? await window.CampusF2Db.getEvent(cleanId).catch(() => null) : null;

    if (!rec) {
      $("detailBadge").textContent = "未找到本地缓存";
      $("detailTitle").textContent = "测试提醒详情";
      $("detailBody").textContent = cleanId
        ? `已匹配通知事件编号 ${cleanId}，但本机缓存中暂无该事件的完整正文（可能已被清理或来自旧会话）。`
        : "缺少有效的事件编号参数。";
      $("detailEventId").textContent = cleanId || "无效编号";
      $("detailCourse").textContent = "-";
      $("detailDeadline").textContent = "-";
      $("detailStatus").textContent = "-";
      $("detailSentAt").textContent = "-";
      $("detailReceivedAt").textContent = "-";
      return;
    }

    $("detailBadge").textContent = rec.sourceLabel || "合成测试提醒";
    $("detailTitle").textContent = rec.title;
    $("detailBody").textContent = rec.body;
    $("detailEventId").textContent = rec.eventId;
    $("detailCourse").textContent = rec.course || "-";
    $("detailDeadline").textContent = rec.deadlineText || "-";
    $("detailStatus").textContent = [rec.remainingText, rec.statusText].filter(Boolean).join(" · ") || "-";
    $("detailSentAt").textContent = rec.sentAtBjt || "-";

    let recvText = rec.receivedAtBjt || "-";
    if (Number.isFinite(rec.sentAtMs) && Number.isFinite(rec.receivedAtMs)) {
      const diffSec = Math.max(0, ((rec.receivedAtMs - rec.sentAtMs) / 1000)).toFixed(1);
      recvText += `（延迟约 ${diffSec} 秒）`;
    }
    $("detailReceivedAt").textContent = recvText;
  }

  async function renderPairedDashboard(env) {
    hideAllViews();
    $("pairedView").hidden = false;

    const meta = state.pairedMeta;
    const reg = state.swRegistration || (await ensureServiceWorker());
    let sub = null;
    try {
      sub = reg?.pushManager ? await reg.pushManager.getSubscription() : null;
    } catch {}
    const needsRepair = Boolean(await window.CampusF2Db.getMeta("subscriptionNeedsRepair").catch(() => false));

    const healthy = env.permission === "granted" && Boolean(sub) && !needsRepair;
    setStatusPill(healthy ? "已就绪" : "需重新配对", healthy ? "ok" : "warn");

    $("pairedConfirmBadge").textContent = meta?.confirmCode ? `核对码 ${meta.confirmCode}` : "";
    $("dashPermState").textContent = env.permission === "granted" ? "已允许" : env.permission;
    $("dashSubState").textContent = sub && !needsRepair ? "有效（已注册推送端点）" : "已失效，请重新配对";
    $("dashPairedAt").textContent = meta?.pairedAt ? window.CampusF2Db.formatBeijingTime(meta.pairedAt) : "-";
    $("dashDeviceId").textContent = meta?.deviceId || "-";
    $("repairWarning").hidden = healthy;

    const events = await window.CampusF2Db.listEvents(20).catch(() => []);
    const listEl = $("eventList");
    listEl.innerHTML = "";
    if (!events.length) {
      const empty = document.createElement("div");
      empty.className = "empty-box";
      empty.textContent = "暂未收到测试提醒。在电脑端运行 send 命令后，通知会直接弹出并记录在这里。";
      listEl.appendChild(empty);
      return;
    }

    for (const ev of events) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "event-item";
      const t = document.createElement("div");
      t.className = "event-item-title";
      t.textContent = ev.title;
      const b = document.createElement("div");
      b.className = "event-item-body";
      b.textContent = ev.body;
      const m = document.createElement("div");
      m.className = "event-item-meta";
      const idSpan = document.createElement("span");
      idSpan.className = "mono";
      idSpan.textContent = ev.eventId;
      const timeSpan = document.createElement("span");
      timeSpan.textContent = ev.receivedAtBjt || "";
      m.append(idSpan, timeSpan);
      btn.append(t, b, m);
      btn.addEventListener("click", () => {
        const nextUrl = new URL(location.href);
        nextUrl.searchParams.set("view", "detail");
        nextUrl.searchParams.set("eventId", ev.eventId);
        history.pushState({ eventId: ev.eventId }, "", nextUrl.toString());
        renderDetailView(ev.eventId);
      });
      listEl.appendChild(btn);
    }
  }

  function renderPairView(prefillCode) {
    hideAllViews();
    $("pairView").hidden = false;
    setStatusPill("待配对", "warn");
    if (prefillCode && !$("pairCodeInput").value) {
      $("pairCodeInput").value = formatInputCode(prefillCode);
    }
  }

  async function lookupPairingOffer() {
    showBanner("");
    $("confirmStep").hidden = true;
    state.pendingOffer = null;

    let params;
    let relayBase;
    try {
      params = await window.CampusF2Crypto.deriveSessionParams($("pairCodeInput").value);
      $("pairCodeInput").value = params.formattedCode;
      relayBase = getActiveRelayBase();
    } catch (err) {
      showBanner(err.message, "error");
      return;
    }

    const btn = $("lookupOfferBtn");
    btn.disabled = true;
    btn.textContent = "正在核对…";

    try {
      const res = await fetch(`${relayBase}/api/pair/offer?sessionId=${encodeURIComponent(params.sessionId)}`, {
        method: "GET",
        cache: "no-store"
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        throw new Error(data?.message || `核对失败 (HTTP ${res.status})`);
      }

      const offer = await window.CampusF2Crypto.decryptJson(
        params.encKey,
        "campus-f2-pair-offer:v1:" + params.sessionId,
        data.offerCiphertext
      );

      if (!offer || typeof offer.vapidPublicKey !== "string" || !offer.vapidPublicKey) {
        throw new Error("电脑端配对信封缺少公钥信息");
      }
      if (Number.isFinite(offer.expiresAt) && Date.now() >= offer.expiresAt) {
        throw new Error("该配对码已过期，请在电脑端重新生成");
      }

      const localConfirm = await window.CampusF2Crypto.computeConfirmCode(params.pairCode, offer.vapidPublicKey);
      if (offer.confirmCode && offer.confirmCode !== localConfirm) {
        throw new Error("双端核对码校验不一致，已终止配对");
      }

      // Pre-check existing subscription now so the subsequent user click stays strictly synchronous before requestPermission().
      const reg = state.swRegistration || (await ensureServiceWorker());
      if (reg?.pushManager) {
        const oldSub = await reg.pushManager.getSubscription().catch(() => null);
        if (oldSub) {
          await oldSub.unsubscribe().catch(() => {});
        }
      }

      state.pendingOffer = {
        ...params,
        relayBase,
        vapidPublicKey: offer.vapidPublicKey,
        confirmCode: localConfirm,
        expiresAt: offer.expiresAt || data.expiresAt
      };

      $("confirmCodeValue").textContent = localConfirm;
      const remainMin = Math.max(1, Math.ceil(((state.pendingOffer.expiresAt || Date.now()) - Date.now()) / 60000));
      $("offerExpiryText").textContent = `约 ${remainMin} 分钟内有效`;
      $("confirmStep").hidden = false;
      showBanner("已找到电脑端配对会话，请确认核对码一致后点击「允许通知并完成配对」。", "info");
    } catch (err) {
      showBanner(err.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "核对配对码";
    }
  }

  async function grantNotificationAndPair() {
    const offer = state.pendingOffer;
    if (!offer) {
      showBanner("请先输入 8 位配对码并点击「核对配对码」。", "warn");
      return;
    }
    if (offer.expiresAt && Date.now() >= offer.expiresAt) {
      state.pendingOffer = null;
      $("confirmStep").hidden = true;
      showBanner("配对码已过期，请在电脑端重新发起配对。", "error");
      return;
    }

    const env = detectEnvironment();
    const btn = $("grantAndPairBtn");
    btn.disabled = true;
    btn.textContent = "正在申请通知权限…";
    showBanner("");

    try {
      // CRITICAL for iOS Safari: call Notification.requestPermission() FIRST inside user click gesture!
      const permission = await Notification.requestPermission();
      if (permission === "denied") {
        renderPermissionDenied(detectEnvironment());
        return;
      }
      if (permission !== "granted") {
        showBanner("你尚未允许通知权限。如需接收锁屏提醒，请重新点击并选择「允许」。", "warn");
        return;
      }

      btn.textContent = "正在向推送服务注册…";
      const reg = state.swRegistration || (await navigator.serviceWorker.ready);
      if (!reg || !reg.pushManager) {
        throw new Error("Service Worker 未就绪，请刷新后重试");
      }

      const appServerKey = window.CampusF2Crypto.fromBase64Url(offer.vapidPublicKey);
      const subscription = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey
      });

      const subJson = typeof subscription.toJSON === "function"
        ? subscription.toJSON()
        : { endpoint: subscription.endpoint, keys: subscription.keys };

      btn.textContent = "正在加密回传至电脑…";
      const deviceId = makeDeviceId();
      const deviceLabel = detectDeviceLabel(env);
      const pairedAt = Date.now();

      const replyCiphertext = await window.CampusF2Crypto.encryptJson(
        offer.encKey,
        "campus-f2-pair-reply:v1:" + offer.sessionId,
        {
          v: 1,
          deviceId,
          deviceLabel,
          confirmCode: offer.confirmCode,
          pairedAt,
          subscription: subJson
        }
      );

      const res = await fetch(`${offer.relayBase}/api/pair/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: offer.sessionId,
          replyCiphertext
        })
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        // Roll back local push subscription if pairing handoff failed.
        await subscription.unsubscribe().catch(() => {});
        throw new Error(data?.message || `回传配对失败 (HTTP ${res.status})`);
      }

      const pairedMeta = {
        deviceId,
        deviceLabel,
        confirmCode: offer.confirmCode,
        pairedAt,
        relayBase: offer.relayBase
      };
      await window.CampusF2Db.setMeta("pairedDevice", pairedMeta);
      await window.CampusF2Db.deleteMeta("subscriptionNeedsRepair");
      clearBridgeCookie();

      state.pairedMeta = pairedMeta;
      state.pendingOffer = null;
      state.forcePairView = false;
      $("confirmStep").hidden = true;
      $("pairCodeInput").value = "";

      showBanner("配对成功！电脑端已收到加密订阅信息，现在可以测试锁屏推送。", "info");
      await renderPairedDashboard(detectEnvironment());
    } catch (err) {
      showBanner("配对未完成：" + err.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "允许通知并完成配对";
    }
  }

  async function unpairThisDevice() {
    showBanner("");
    const btn = $("unpairBtn");
    btn.disabled = true;
    try {
      if (!("serviceWorker" in navigator)) {
        throw new Error("当前环境无法访问 Service Worker，无法确认推送订阅是否已注销");
      }
      const reg = state.swRegistration || (await navigator.serviceWorker.getRegistration("./"));
      if (!reg || !reg.pushManager) {
        throw new Error("未找到本应用的 Service Worker 注册，无法确认推送订阅是否已注销");
      }
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        const ok = await sub.unsubscribe();
        if (ok !== true) {
          throw new Error("浏览器未能注销推送订阅（unsubscribe 返回 false），订阅可能仍然有效");
        }
        const remaining = await reg.pushManager.getSubscription();
        if (remaining) {
          throw new Error("注销后推送订阅仍然存在，未能确认解除成功");
        }
      }
      await window.CampusF2Db.deleteMeta("pairedDevice");
      await window.CampusF2Db.deleteMeta("subscriptionNeedsRepair");
      clearBridgeCookie();
      state.pairedMeta = null;
      state.pendingOffer = null;
      state.forcePairView = false;
      showBanner("已确认注销推送订阅并解除本机配对。建议同时在电脑端执行 revoke 命令同步擦除。", "info");
      renderPairView("");
    } catch (err) {
      // Keep local paired state intact whenever unsubscription cannot be confirmed!
      const detail = err?.message || "未知错误";
      const devId = state.pairedMeta?.deviceId || "<设备ID>";
      showBanner(
        `解除配对未确认成功（本地配对记录已保留，避免误报）：${detail}。` +
        `请点击「解除本机配对」重试；如需立即停收，请在电脑端运行 revoke ${devId}，或在系统「设置 → 通知 → 校园时间轴」关闭通知。`,
        "error"
      );
      if (state.pairedMeta) {
        await renderPairedDashboard(detectEnvironment());
      }
    } finally {
      btn.disabled = false;
    }
  }

  async function route() {
    const env = detectEnvironment();
    const params = parseInitialParams();

    // If Safari on iOS (not standalone yet), write a short-lived path-scoped bridge cookie
    // (SameSite=Strict, 5 min TTL) and show Add-to-Home-Screen guide.
    if (env.isIOS && !env.isStandalone) {
      const existingBridge = readBridgeCookie();
      const effectiveCode = params.code || existingBridge?.code || "";
      const effectiveRelay = params.relay || existingBridge?.relay || state.defaultRelayBase || "";
      if (params.code || params.relay) {
        writeBridgeCookie({ code: effectiveCode, relay: effectiveRelay });
      }
      if (effectiveRelay && !$("relayUrlInput").value) {
        $("relayUrlInput").value = effectiveRelay;
      }
      renderIosInstallGuide(effectiveCode);
      return;
    }

    // In standalone PWA / desktop mode, consume (read-once & immediately expire) any bridge cookie.
    const bridged = consumeBridgeCookie();
    const effectiveRelay = params.relay || bridged?.relay || state.defaultRelayBase || "";
    if (effectiveRelay && !$("relayUrlInput").value) {
      $("relayUrlInput").value = effectiveRelay;
    }
    const effectiveCode = params.code || bridged?.code || "";

    // Detail view can always render even offline.
    if (params.view === "detail" && params.eventId) {
      await renderDetailView(params.eventId);
      return;
    }

    if (!env.supported) {
      renderUnsupported(env);
      return;
    }

    await ensureServiceWorker();

    if (env.permission === "denied") {
      renderPermissionDenied(env);
      return;
    }

    state.pairedMeta = await window.CampusF2Db.getMeta("pairedDevice").catch(() => null);
    if (state.pairedMeta && !state.forcePairView) {
      await renderPairedDashboard(env);
      return;
    }

    renderPairView(effectiveCode);
    if (effectiveCode && effectiveCode.replace(/[\s-]+/g, "").length === 8 && !state.pendingOffer) {
      await lookupPairingOffer();
    }
  }

  function wireEvents() {
    $("pairCodeInput").addEventListener("input", e => {
      const formatted = formatInputCode(e.target.value);
      e.target.value = formatted;
      state.pendingOffer = null;
      $("confirmStep").hidden = true;
    });

    $("lookupOfferBtn").addEventListener("click", () => {
      lookupPairingOffer();
    });

    $("grantAndPairBtn").addEventListener("click", () => {
      grantNotificationAndPair();
    });

    $("recheckPermBtn").addEventListener("click", () => {
      route();
    });

    $("startRepairBtn").addEventListener("click", async () => {
      state.forcePairView = true;
      showBanner("");
      await loadConfig();
      renderPairView("");
    });

    $("unpairBtn").addEventListener("click", () => {
      unpairThisDevice();
    });

    $("clearEventsBtn").addEventListener("click", async () => {
      await window.CampusF2Db.clearEvents().catch(() => {});
      showBanner("已清空本机测试提醒记录。", "info");
      await renderPairedDashboard(detectEnvironment());
    });

    $("backHomeBtn").addEventListener("click", () => {
      const home = new URL("./", location.href);
      history.pushState({}, "", home.toString());
      route();
    });

    window.addEventListener("popstate", () => {
      route();
    });

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", event => {
        const msg = event.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "F2_OPEN_EVENT" && msg.eventId) {
          const nextUrl = new URL(location.href);
          nextUrl.searchParams.set("view", "detail");
          nextUrl.searchParams.set("eventId", msg.eventId);
          history.pushState({ eventId: msg.eventId }, "", nextUrl.toString());
          renderDetailView(msg.eventId);
        } else if (msg.type === "F2_PUSH_RECEIVED") {
          if (!$("pairedView").hidden) {
            renderPairedDashboard(detectEnvironment());
          }
        }
      });
    }
  }

  document.addEventListener("DOMContentLoaded", async () => {
    wireEvents();
    await loadConfig();
    await route();
  });
})();
