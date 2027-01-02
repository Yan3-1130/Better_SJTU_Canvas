#!/usr/bin/env node
"use strict";
// Independent F2 CLI for pairing iPhone PWA, sending synthetic Web Push reminders,
// listing/revoking devices, building static PWA bundle, and running localhost preview/relay.
// Never reads real school snapshots, tokens, or collector/daemon personal state.

const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { createF2Store } = require("./state-store.cjs");
const { startPairingSession, pollPairingOnce, cancelPairingSession } = require("./pairing-client.cjs");
const { sendSyntheticEvent, createWebPushTransport } = require("./push-sender.cjs");
const { buildPwaBundle, startLocalPreviewServer } = require("./build-pwa.cjs");
const { startRelayServer } = require("./relay-server.cjs");
const { redactDeviceSummary, formatBeijingTime } = require("./validation.cjs");

function parseArgs(argv) {
  const cmd = argv[0] || "help";
  const positional = [];
  const flags = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[a.slice(2)] = next;
          i++;
        } else {
          flags[a.slice(2)] = true;
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { cmd, positional, flags };
}

function loadQrModule() {
  try {
    return require(path.resolve(__dirname, "node_modules", "qrcode"));
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function startLocalPairDisplayPage({ qrSvg, pairLink, pwaUrl, formattedCode, confirmCode, expiresAt }) {
  let state = { status: "waiting", message: "等待手机端完成添加到主屏幕并点击「允许通知并完成配对」…" };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/status") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(state));
      return;
    }
    const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>校园时间轴 · F2 手机配对</title>
  <style>
    body{font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:#f6faf7;color:#143b34;margin:0;padding:28px}
    .card{max-width:560px;margin:0 auto;background:#fff;border:1px solid #deebe4;border-radius:20px;padding:28px;box-shadow:0 6px 24px rgba(8,103,87,.06)}
    h1{margin:0 0 8px;font-size:22px;color:#086757}
    .sub{color:#57716a;font-size:14px;margin:0 0 20px}
    .qr{display:flex;justify-content:center;padding:14px;background:#fff;border:1px solid #deebe4;border-radius:16px;margin-bottom:18px}
    .qr svg{width:240px;height:240px}
    .codes{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:16px}
    .box{background:#ecf5ef;border-radius:14px;padding:12px 14px;text-align:center}
    .box small{display:block;color:#57716a;font-size:12px;margin-bottom:4px}
    .box b{font-size:22px;letter-spacing:.08em;color:#086757;font-family:ui-monospace,Consolas,monospace}
    .status{padding:12px 14px;border-radius:12px;background:#f6f9f7;border:1px solid #deebe4;font-size:14px}
    .status.ok{background:#e0f0ec;border-color:#086757;color:#086757;font-weight:600}
    .status.err{background:#fcedea;border-color:#b7402c;color:#b7402c}
    .url{word-break:break-all;font-size:12px;color:#57716a;margin-top:12px}
  </style>
</head>
<body>
  <div class="card">
    <h1>校园时间轴 · 手机推送配对</h1>
    <p class="sub">使用 iPhone 相机扫码在 Safari 打开页面，按提示「添加到主屏幕」后，从桌面图标打开并核对下方配对码。有效期至 ${escapeHtml(formatBeijingTime(expiresAt))}。</p>
    <div class="qr">${qrSvg || "<p>二维码模块未安装</p>"}</div>
    <div class="codes">
      <div class="box"><small>8 位一次性配对码</small><b>${escapeHtml(formattedCode)}</b></div>
      <div class="box"><small>双端核对码</small><b>${escapeHtml(confirmCode)}</b></div>
    </div>
    <div id="status" class="status">${escapeHtml(state.message)}</div>
    <p class="url">PWA 入口：${escapeHtml(pwaUrl || pairLink)}</p>
  </div>
  <script>
    setInterval(async () => {
      try {
        const r = await fetch('/status');
        const d = await r.json();
        const el = document.getElementById('status');
        el.textContent = d.message;
        el.className = 'status' + (d.status === 'completed' ? ' ok' : d.status === 'error' ? ' err' : '');
      } catch {}
    }, 1500);
  </script>
</body>
</html>`;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(html);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    update(status, message) {
      state = { status, message };
    },
    close: () => new Promise(done => server.close(() => done()))
  };
}

function printHelp() {
  console.log(`校园时间轴 F2 独立推送测试工具（仅合成数据，与日常后台隔离）

用法：
  node tools/f2/cli.cjs init
      初始化本机 VAPID 密钥对并显示脱敏状态

  node tools/f2/cli.cjs pair --pwa-url <HTTPS入口> (--relay-url <HTTPS中继> | --ephemeral-relay) [--ttl 600] [--local-page]
      发起一次性端到端加密配对，生成二维码、8 位配对码和 4 位双端核对码
      使用 --ephemeral-relay 时仅在本次配对窗口临时开启纯内存加密中继，配对完成或中断后立即关闭

  node tools/f2/cli.cjs devices [--json]
      查看已配对/已撤销/已失效设备列表（自动脱敏，不输出密钥与完整端点）

  node tools/f2/cli.cjs send [--device <设备ID>] [--event-id <编号>] [--title <标题>] [--body <正文>] [--proxy <代理URL>] [--json]
      向已激活设备发送一条虚构测试推送（默认「高等数学 · 作业即将截止」）

  node tools/f2/cli.cjs revoke <设备ID>
      撤销指定设备配对并立即擦除本机订阅信息

  node tools/f2/cli.cjs reset [--keep-vapid]
      清理 F2 测试状态（设备与投递记录）

  node tools/f2/cli.cjs build-pwa --out <输出目录> [--relay-url <默认中继URL>]
      生成包含 PNG 图标的静态 PWA 部署包

  node tools/f2/cli.cjs preview [--port 8787]
      仅在 127.0.0.1 启动本机预览服务（静态 PWA + 本地配对中继），供本地自测

  node tools/f2/cli.cjs relay [--port 8788] [--allow-origin <Origin>]
      仅在 127.0.0.1 启动独立配对中继服务（不含任何静态文件或后台管理接口）
`);
}

async function startEphemeralRelayTunnel(pwaOrigin) {
  const relaySrv = await startRelayServer({
    host: "127.0.0.1",
    port: 0,
    allowedOrigins: pwaOrigin ? [pwaOrigin] : "*"
  });

  const ssh = spawn(
    "ssh",
    [
      "-T",
      "-o", "StrictHostKeyChecking=no",
      "-o", "UserKnownHostsFile=NUL",
      "-o", "ServerAliveInterval=15",
      "-o", "ConnectTimeout=10",
      "-R", `80:127.0.0.1:${relaySrv.port}`,
      "nokey@localhost.run"
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );

  const cleanup = async () => {
    try { ssh.kill(); } catch {}
    await relaySrv.close().catch(() => {});
  };

  try {
    const publicRelayUrl = await new Promise((resolve, reject) => {
      let buf = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("建立临时 HTTPS 配对通道超时"));
        }
      }, 15000);

      const scan = chunk => {
        if (settled) return;
        buf += chunk.toString("utf8");
        const urls = buf.match(/https:\/\/[a-z0-9.-]+/gi) || [];
        const match = urls.find(u =>
          !u.includes("admin.localhost.run") &&
          !u.includes("localhost.run/docs") &&
          (u.includes(".lhr.life") || u.includes(".localhost.run"))
        );
        if (match) {
          settled = true;
          clearTimeout(timer);
          resolve(match);
        }
      };

      ssh.stdout.on("data", scan);
      ssh.stderr.on("data", scan);
      ssh.once("error", err => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
      ssh.once("exit", code => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`临时配对通道提前退出 (code=${code})`));
        }
      });
    });

    return { publicRelayUrl, localRelayUrl: relaySrv.baseUrl, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

async function main() {
  const { cmd, positional, flags } = parseArgs(process.argv.slice(2));
  const store = createF2Store(flags["state-dir"] ? { stateDir: flags["state-dir"] } : {});

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }

  if (cmd === "init") {
    const vapid = store.ensureVapid(flags.subject);
    const out = {
      ok: true,
      stateDir: store.stateDir,
      vapidPublicKeyPrefix: vapid.publicKey.slice(0, 12) + "…",
      vapidCreatedAt: formatBeijingTime(vapid.createdAt),
      activeDevices: store.listDevices().filter(d => d.status === "active").length
    };
    if (flags.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log("F2 本地状态已就绪：");
      console.log("  状态目录：", out.stateDir);
      console.log("  VAPID 公钥前缀：", out.vapidPublicKeyPrefix, "（私钥仅保存在本机，不输出）");
      console.log("  创建时间：", out.vapidCreatedAt);
      console.log("  当前已激活设备数：", out.activeDevices);
    }
    return;
  }

  if (cmd === "devices") {
    const list = store.listDevices().map(redactDeviceSummary);
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, devices: list }, null, 2));
      return;
    }
    if (!list.length) {
      console.log("当前没有已登记的 F2 测试设备。");
      return;
    }
    for (const d of list) {
      console.log(
        `- ${d.deviceId} | ${d.label} | 状态=${d.status} | 核对码=${d.confirmCode || "-"} | 推送服务=${d.endpointHost || "[已擦除]"} | 配对=${d.pairedAt}` +
        (d.lastError ? ` | 最近错误=${d.lastError}` : "")
      );
    }
    return;
  }

  if (cmd === "revoke") {
    const id = positional[0] || flags.device;
    if (!id) {
      console.error("请提供要解除配对的设备编号：node tools/f2/cli.cjs revoke <设备ID>");
      process.exitCode = 1;
      return;
    }
    const revoked = store.revokeDevice(id);
    if (!revoked) {
      console.error("未找到设备：", id);
      process.exitCode = 1;
      return;
    }
    const summary = redactDeviceSummary(revoked);
    if (flags.json) console.log(JSON.stringify({ ok: true, device: summary }, null, 2));
    else console.log(`已解除设备 ${summary.deviceId} (${summary.label}) 的配对并擦除本机订阅信息，后续不再向该设备投递。`);
    return;
  }

  if (cmd === "reset") {
    store.resetAll({ keepVapid: Boolean(flags["keep-vapid"]) });
    console.log(flags["keep-vapid"] ? "已清理 F2 设备与投递记录（保留本机 VAPID 密钥）。" : "已清空全部 F2 本地测试状态。");
    return;
  }

  if (cmd === "build-pwa") {
    const outDir = flags.out || positional[0];
    if (!outDir) {
      console.error("请指定输出目录：node tools/f2/cli.cjs build-pwa --out <目录>");
      process.exitCode = 1;
      return;
    }
    const res = buildPwaBundle({ outDir, relayBase: flags["relay-url"] || "" });
    console.log(`已生成静态 PWA 发布包到 ${res.outDir}（共 ${res.files.length} 个文件）。`);
    return;
  }

  if (cmd === "preview") {
    const port = flags.port ? Number(flags.port) : 8787;
    const srv = await startLocalPreviewServer({ host: "127.0.0.1", port, relayBase: flags["relay-url"] || "" });
    console.log(`F2 本地预览服务已启动（仅限本机访问）：${srv.baseUrl}`);
    console.log("按 Ctrl+C 停止。");
    process.on("SIGINT", async () => { await srv.close(); process.exit(0); });
    return;
  }

  if (cmd === "relay") {
    const port = flags.port ? Number(flags.port) : 8788;
    const allowedOrigins = flags["allow-origin"] ? String(flags["allow-origin"]).split(",").map(s => s.trim()) : "*";
    const srv = await startRelayServer({ host: "127.0.0.1", port, allowedOrigins });
    console.log(`F2 独立配对中继已启动（仅监听 127.0.0.1，不含文件或后台接口）：${srv.baseUrl}`);
    console.log("按 Ctrl+C 停止。");
    process.on("SIGINT", async () => { await srv.close(); process.exit(0); });
    return;
  }

  if (cmd === "pair") {
    const pwaUrl = String(flags["pwa-url"] || "").trim();
    const useEphemeral = Boolean(flags["ephemeral-relay"]);
    let relayUrl = String(flags["relay-url"] || "").trim();
    if (!pwaUrl || (!relayUrl && !useEphemeral)) {
      console.error("请提供 --pwa-url 以及 --relay-url（或 --ephemeral-relay）参数。");
      process.exitCode = 1;
      return;
    }
    const ttlSeconds = flags.ttl ? Number(flags.ttl) : 600;
    const allowLocalHttp = Boolean(flags["allow-local-http"]);

    let ephemeral = null;
    if (useEphemeral) {
      const pwaOrigin = new URL(pwaUrl).origin;
      console.log("正在启动仅本次配对有效的纯内存加密中继与临时 HTTPS 通道…");
      ephemeral = await startEphemeralRelayTunnel(pwaOrigin);
      relayUrl = ephemeral.publicRelayUrl;
      console.log("临时配对通道已就绪（仅传输端到端密文，配对后立即关闭）：", relayUrl);
    }

    let localPage = null;
    let session = null;
    let cancelled = false;
    const onSigint = async () => {
      cancelled = true;
      console.log("\n正在取消配对会话并关闭临时通道…");
      if (session) await cancelPairingSession(session);
      if (localPage) await localPage.close();
      if (ephemeral) await ephemeral.cleanup();
      process.exit(130);
    };
    process.once("SIGINT", onSigint);

    try {
      session = await startPairingSession({
        store,
        relayUrl: ephemeral ? ephemeral.localRelayUrl : relayUrl,
        pwaUrl,
        ttlSeconds,
        allowLocalHttp: allowLocalHttp || Boolean(ephemeral)
      });
      // When using ephemeral tunnel, point the phone's QR link to the public HTTPS relay URL,
      // while PC polls its own local 127.0.0.1 relay directly!
      if (ephemeral) {
        const u = new URL(pwaUrl);
        u.searchParams.set("code", session.formattedCode);
        u.searchParams.set("relay", ephemeral.publicRelayUrl);
        session.pairLink = u.toString();
      }

      const QRCode = loadQrModule();
      let qrTerminal = "";
      let qrSvg = "";
      const qrTarget = session.pairLink || pwaUrl;
      if (QRCode) {
        qrTerminal = await QRCode.toString(qrTarget, { type: "terminal", small: true });
        qrSvg = await QRCode.toString(qrTarget, { type: "svg", margin: 1 });
      }

      if (flags["local-page"]) {
        localPage = await startLocalPairDisplayPage({
          qrSvg,
          pairLink: session.pairLink,
          pwaUrl,
          formattedCode: session.formattedCode,
          confirmCode: session.confirmCode,
          expiresAt: session.expiresAt
        });
      }

      console.log("\n=== 校园时间轴 · F2 手机配对已启动 ===");
      console.log("PWA 入口：            ", pwaUrl);
      console.log("扫码链接（含中继）：   ", session.pairLink);
      console.log("一次性配对码（8 位）：", session.formattedCode);
      console.log("双端核对码（4 位）：  ", session.confirmCode);
      console.log("有效期至：            ", formatBeijingTime(session.expiresAt));
      if (localPage) {
        console.log("本机二维码展示页：    ", localPage.url);
      }
      if (qrTerminal) {
        console.log("\n请用 iPhone 相机扫描下方二维码（或直接打开上方链接）：\n");
        console.log(qrTerminal);
      }
      console.log("正在等待手机端完成「添加到主屏幕 → 核对配对码 → 允许通知并完成配对」…（按 Ctrl+C 取消）");

      while (!cancelled) {
        const result = await pollPairingOnce({ session, store });
        if (result.status === "completed") {
          const summary = redactDeviceSummary(result.device);
          console.log("\n配对成功！已保存设备（脱敏摘要）：");
          console.log(JSON.stringify(summary, null, 2));
          if (localPage) {
            localPage.update("completed", `配对成功！设备 ${summary.label} (${summary.deviceId}) 已登记，可以关闭此页。`);
            await sleep(2500);
          }
          return;
        }
        if (result.status === "expired") {
          console.error("\n配对已过期：", result.message);
          if (localPage) localPage.update("error", result.message);
          process.exitCode = 1;
          return;
        }
        await sleep(2000);
      }
    } finally {
      process.removeListener("SIGINT", onSigint);
      if (localPage) await localPage.close();
      if (ephemeral) {
        await ephemeral.cleanup();
        console.log("已关闭临时配对通道与纯内存配对中继。");
      }
    }
  }

  if (cmd === "send") {
    const transport = createWebPushTransport({ proxy: flags.proxy });
    const res = await sendSyntheticEvent({
      store,
      deviceId: flags.device || null,
      eventOverrides: {
        eventId: flags["event-id"],
        title: flags.title,
        body: flags.body,
        course: flags.course,
        taskTitle: flags["task-title"],
        deadlineText: flags.deadline,
        remainingText: flags.remaining,
        statusText: flags.status
      },
      transport
    });

    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log("\n=== 校园时间轴 · F2 合成推送发送结果 ===");
      console.log("事件编号：", res.event.eventId);
      console.log("通知标题：", res.event.title);
      console.log("通知正文：", res.event.body);
      console.log("发送时刻：", res.event.sentAtBjt);
      if (!res.results.length) {
        console.log("结果：", res.reason);
      } else {
        for (const r of res.results) {
          console.log(
            `- 设备 ${r.deviceId} (${r.deviceLabel || "-"}) | 结果=${r.outcome}` +
            (r.httpStatus ? ` | HTTP=${r.httpStatus}` : "") +
            (r.endpointHost ? ` | 服务=${r.endpointHost}` : "") +
            (r.reason ? ` | 说明=${r.reason}` : "")
          );
        }
        console.log("\n提示：推送服务返回 HTTP 201 仅代表推送服务已受理；手机是否实际弹出通知与点击跳转须以真机观察为准。");
      }
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }

  console.error("未知命令：", cmd);
  printHelp();
  process.exitCode = 1;
}

if (require.main === module) {
  main().catch(err => {
    console.error("执行失败：", err.message);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs };
