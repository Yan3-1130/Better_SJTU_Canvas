"use strict";
// Windows native notification channel (browser-independent) + mock/test adapter.
// Zero external npm dependencies. Uses PowerShell 5.1 + WinRT ToastNotificationManager on Windows,
// passing all text strictly via environment variables + WinRT XML DOM text nodes (zero injection risk).
// Never includes credentials, grades/scores, or full personal body copy. Never sends demo/sample items.

const crypto = require("node:crypto");
const { execFile } = require("node:child_process");

// Registered system AUMID available on standard Windows 10/11 installations so Action Center accepts Toasts reliably.
const DEFAULT_WINDOWS_APP_ID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

const SETTING_NAMES = Object.freeze({
  0: "Enabled",
  1: "DisabledForApplication",
  2: "DisabledForUser",
  3: "DisabledByGroupPolicy",
  4: "DisabledByManifest"
});

const REDACT_URL_RE = /([?&](?:token|ticket|access_token|session_token|id_token|code|sig|signature)=)[^&\s#]+/gi;
const SCORE_RE = /(?:得分|成绩|分数)\s*[:：=]?\s*\d+(?:\.\d+)?\s*分?/g;

function cleanText(raw, maxLen) {
  const s = String(raw ?? "")
    .replace(REDACT_URL_RE, "$1[REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!s) return "";
  return s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
}

function sanitizeNotificationPayload(entry = {}) {
  if (!entry || entry.sample === true || String(entry.target || "").startsWith("example-")) {
    return null;
  }
  let title = cleanText(entry.title || "校园时间轴提醒", 80);
  let body = cleanText(entry.text || "请打开校园时间轴查看详情。", 140);

  // Respect first-version privacy rule: never expose raw scores on lock screen / desktop banner.
  if (/成绩|分数|绩点/.test(title + " " + body)) {
    title = title.replace(SCORE_RE, "成绩已更新");
    body = body.replace(SCORE_RE, "请打开工具查看详情");
  }

  const rawId = String(entry.id || entry.key || "campus-alert");
  const tag = crypto.createHash("sha1").update(rawId).digest("hex").slice(0, 16);

  return {
    id: rawId,
    tag,
    group: "CampusTimeline",
    title: title || "校园时间轴提醒",
    body: body || "请打开校园时间轴查看详情。",
    attribution: "校园时间轴 · 本机提醒"
  };
}

const WINRT_TOAST_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
  "[Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
  "[Windows.UI.Notifications.NotificationSetting, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
  "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null",
  "$appId = $env:CAMPUS_TOAST_APPID",
  "$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)",
  "$settingCode = [int]$notifier.Setting",
  "if ($env:CAMPUS_TOAST_PROBE_ONLY -eq '1') {",
  "  Write-Output ('{\"ok\":true,\"probe\":true,\"settingCode\":' + $settingCode + '}')",
  "  exit 0",
  "}",
  "if ($settingCode -ne 0) {",
  "  Write-Output ('{\"ok\":false,\"accepted\":false,\"settingCode\":' + $settingCode + '}')",
  "  exit 2",
  "}",
  "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
  "$xml.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text></text><text></text><text placement=\"attribution\"></text></binding></visual></toast>')",
  "$texts = $xml.GetElementsByTagName('text')",
  "$texts.Item(0).AppendChild($xml.CreateTextNode([string]$env:CAMPUS_TOAST_TITLE)) > $null",
  "$texts.Item(1).AppendChild($xml.CreateTextNode([string]$env:CAMPUS_TOAST_BODY)) > $null",
  "$texts.Item(2).AppendChild($xml.CreateTextNode([string]$env:CAMPUS_TOAST_ATTR)) > $null",
  "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
  "if ($env:CAMPUS_TOAST_TAG) { $toast.Tag = $env:CAMPUS_TOAST_TAG }",
  "if ($env:CAMPUS_TOAST_GROUP) { $toast.Group = $env:CAMPUS_TOAST_GROUP }",
  "$notifier.Show($toast)",
  "Write-Output ('{\"ok\":true,\"accepted\":true,\"settingCode\":0,\"tag\":\"' + $env:CAMPUS_TOAST_TAG + '\"}')"
].join("; ");

function runPowerShellToast(envVars, timeoutMs = 8000) {
  return new Promise(resolve => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINRT_TOAST_PS_SCRIPT],
      {
        timeout: timeoutMs,
        windowsHide: true,
        env: {
          ...process.env,
          ...envVars
        }
      },
      (err, stdout, stderr) => {
        const line = String(stdout || "").trim().split(/\r?\n/).filter(Boolean).at(-1) || "";
        let parsed = null;
        try {
          if (line.startsWith("{")) parsed = JSON.parse(line);
        } catch {}

        if (parsed) {
          const setting = SETTING_NAMES[parsed.settingCode] || ("Code_" + parsed.settingCode);
          if (parsed.probe) {
            return resolve({
              ok: parsed.settingCode === 0,
              available: true,
              setting,
              settingCode: parsed.settingCode,
              channel: "windows-toast"
            });
          }
          if (parsed.ok && parsed.accepted) {
            return resolve({
              ok: true,
              accepted: true,
              channel: "windows-toast",
              setting,
              tag: parsed.tag || null
            });
          }
          return resolve({
            ok: false,
            accepted: false,
            channel: "windows-toast",
            setting,
            error: "Windows 系统通知当前未开启 (" + setting + ")，请在系统「设置 → 系统 → 通知」中开启。"
          });
        }

        const errMsg = String(stderr || err?.message || "Windows 通知接口调用失败").trim().slice(0, 200);
        resolve({
          ok: false,
          accepted: false,
          channel: "windows-toast",
          error: errMsg || "Windows 通知接口调用失败"
        });
      }
    );
  });
}

async function probeNotificationSetting(options = {}) {
  if (typeof options.notifyFn === "function" || options.mode === "mock") {
    return { ok: true, available: true, setting: "MockEnabled", settingCode: 0, channel: "mock" };
  }
  if (options.mode === "disabled") {
    return { ok: false, available: false, setting: "DisabledByConfig", settingCode: -1, channel: "disabled" };
  }
  if (process.platform !== "win32") {
    return { ok: false, available: false, setting: "UnsupportedPlatform", settingCode: -1, channel: process.platform };
  }
  return runPowerShellToast(
    {
      CAMPUS_TOAST_APPID: options.appId || DEFAULT_WINDOWS_APP_ID,
      CAMPUS_TOAST_PROBE_ONLY: "1"
    },
    options.timeoutMs || 8000
  );
}

function createNotifier(options = {}) {
  const mode = options.mode || (typeof options.notifyFn === "function" ? "mock" : (process.platform === "win32" ? "windows" : "unsupported"));
  const appId = options.appId || DEFAULT_WINDOWS_APP_ID;
  const timeoutMs = options.timeoutMs || 8000;
  const sentHistory = [];

  async function send(entry) {
    const payload = sanitizeNotificationPayload(entry);
    if (!payload) {
      return { ok: false, skipped: true, channel: mode, error: "skip_sample_or_empty" };
    }
    if (mode === "disabled") {
      return { ok: false, accepted: false, channel: "disabled", error: "本机通知通道已停用" };
    }
    if (typeof options.notifyFn === "function") {
      try {
        const res = await options.notifyFn(payload, entry);
        if (res && res.ok === false) {
          return {
            ok: false,
            accepted: false,
            channel: res.channel || "mock",
            error: String(res.error || "mock_rejected").slice(0, 200)
          };
        }
        const record = { ...payload, acceptedAt: Date.now(), channel: res?.channel || "mock" };
        sentHistory.push(record);
        return { ok: true, accepted: true, channel: record.channel, tag: payload.tag };
      } catch (err) {
        return {
          ok: false,
          accepted: false,
          channel: "mock",
          error: String(err?.message || err || "mock_send_failed").slice(0, 200)
        };
      }
    }
    if (mode === "mock") {
      const record = { ...payload, acceptedAt: Date.now(), channel: "mock" };
      sentHistory.push(record);
      return { ok: true, accepted: true, channel: "mock", tag: payload.tag };
    }
    if (process.platform !== "win32") {
      return {
        ok: false,
        accepted: false,
        channel: process.platform,
        error: "当前操作系统不支持 Windows WinRT 原生通知"
      };
    }

    const result = await runPowerShellToast(
      {
        CAMPUS_TOAST_APPID: appId,
        CAMPUS_TOAST_PROBE_ONLY: "0",
        CAMPUS_TOAST_TITLE: payload.title,
        CAMPUS_TOAST_BODY: payload.body,
        CAMPUS_TOAST_ATTR: payload.attribution,
        CAMPUS_TOAST_TAG: payload.tag,
        CAMPUS_TOAST_GROUP: payload.group
      },
      timeoutMs
    );
    if (result.ok) {
      sentHistory.push({ ...payload, acceptedAt: Date.now(), channel: result.channel });
    }
    return result;
  }

  async function sendTest(now = Date.now()) {
    return send({
      id: "test-notify-" + now,
      key: "test-notify-" + now,
      target: "test",
      title: "校园时间轴 · 本机测试通知",
      text: "虚构示例：高等数学作业 今天 21:00 截止（仅验证通知通道，无需处理）"
    });
  }

  return {
    mode,
    send,
    sendTest,
    probe: () => probeNotificationSetting(options),
    getHistory: () => sentHistory.slice()
  };
}

module.exports = {
  DEFAULT_WINDOWS_APP_ID,
  SETTING_NAMES,
  sanitizeNotificationPayload,
  probeNotificationSetting,
  createNotifier
};
