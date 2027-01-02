"use strict";
// Builds the deployable static PWA directory (copies pwa/* + generates crisp PNG icons + optional config.json).
// Also exports a localhost-only preview server for automated browser tests and local smoke verification.

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { generateIconPng } = require("./icon-gen.cjs");
const { createRelayHandler } = require("./relay-server.cjs");

const PWA_SRC_DIR = path.resolve(__dirname, "..", "..", "pwa");
const ICON_SIZES = [180, 192, 512];

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png"
};

function buildPwaBundle({ outDir, relayBase = "", srcDir = PWA_SRC_DIR }) {
  const target = path.resolve(outDir);
  fs.mkdirSync(target, { recursive: true });

  const files = fs.readdirSync(srcDir);
  const copied = [];
  for (const name of files) {
    const full = path.join(srcDir, name);
    if (!fs.statSync(full).isFile()) continue;
    fs.copyFileSync(full, path.join(target, name));
    copied.push(name);
  }

  for (const size of ICON_SIZES) {
    const iconName = `icon-${size}.png`;
    fs.writeFileSync(path.join(target, iconName), generateIconPng(size));
    copied.push(iconName);
  }

  const config = {
    relayBase: String(relayBase || "").trim().replace(/\/+$/, ""),
    builtAt: new Date().toISOString()
  };
  fs.writeFileSync(path.join(target, "config.json"), JSON.stringify(config, null, 2) + "\n", "utf8");
  copied.push("config.json");

  return { outDir: target, files: copied };
}

function startLocalPreviewServer(options = {}) {
  const host = options.host || "127.0.0.1";
  const port = options.port !== undefined ? options.port : 0;
  const srcDir = options.srcDir || PWA_SRC_DIR;
  const relayBase = options.relayBase !== undefined ? options.relayBase : "";
  const iconCache = new Map();
  for (const size of ICON_SIZES) {
    iconCache.set(`/icon-${size}.png`, generateIconPng(size));
  }

  const { core, handleRequest } = createRelayHandler({
    nowFn: options.nowFn,
    allowedOrigins: options.allowedOrigins !== undefined ? options.allowedOrigins : "*"
  });

  const server = http.createServer(async (req, res) => {
    const handledByRelay = await handleRequest(req, res);
    if (handledByRelay) return;

    const url = new URL(req.url || "/", "http://127.0.0.1");
    let pathname = url.pathname;
    if (pathname === "/" || pathname === "/pwa" || pathname === "/pwa/") {
      pathname = "/index.html";
    } else if (pathname.startsWith("/pwa/")) {
      pathname = pathname.slice(4);
    }

    if (pathname === "/config.json") {
      const body = JSON.stringify({ relayBase });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      });
      res.end(body);
      return;
    }

    if (iconCache.has(pathname)) {
      const buf = iconCache.get(pathname);
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": buf.length,
        "Cache-Control": "public, max-age=3600"
      });
      res.end(buf);
      return;
    }

    const safeRel = path.normalize(pathname).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
    const targetFile = path.resolve(srcDir, safeRel);
    if (!targetFile.startsWith(path.resolve(srcDir) + path.sep) || !fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(targetFile).toLowerCase();
    const content = fs.readFileSync(targetFile);
    const headers = {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Content-Length": content.length,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": pathname === "/sw.js" ? "no-cache" : "no-store"
    };
    if (pathname === "/sw.js") {
      headers["Service-Worker-Allowed"] = "/";
    }
    res.writeHead(200, headers);
    res.end(content);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        server,
        core,
        host,
        port: addr.port,
        baseUrl: `http://${host}:${addr.port}`,
        close: () => new Promise(done => server.close(() => done()))
      });
    });
  });
}

module.exports = {
  PWA_SRC_DIR,
  ICON_SIZES,
  buildPwaBundle,
  startLocalPreviewServer
};
