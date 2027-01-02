"use strict";
// Minimal HTTP wrapper around relay-core.cjs.
// Binds ONLY to 127.0.0.1 by default, exposes ONLY /api/pair/* and /healthz (NEVER serves local files or daemon APIs).

const http = require("node:http");
const { createRelayCore } = require("./relay-core.cjs");

const MAX_BODY_BYTES = 16 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("请求体超过限制"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error("JSON 格式无效"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function buildCorsHeaders(req, allowedOrigins) {
  const origin = req.headers.origin;
  const headers = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  };
  if (!origin) return headers;
  if (allowedOrigins === "*") {
    headers["Access-Control-Allow-Origin"] = "*";
  } else if (Array.isArray(allowedOrigins) && allowedOrigins.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  }
  if (headers["Access-Control-Allow-Origin"]) {
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type";
    headers["Access-Control-Max-Age"] = "600";
  }
  return headers;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders
  });
  res.end(body);
}

function createRelayHandler(options = {}) {
  const core = options.core || createRelayCore(options);
  const allowedOrigins = options.allowedOrigins !== undefined ? options.allowedOrigins : "*";

  async function handleRequest(req, res) {
    const corsHeaders = buildCorsHeaders(req, allowedOrigins);
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    const clientKey = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "local").split(",")[0].trim();

    if (req.method === "OPTIONS" && pathname.startsWith("/api/pair/")) {
      res.writeHead(204, corsHeaders);
      res.end();
      return true;
    }

    if (req.method === "GET" && pathname === "/healthz") {
      sendJson(res, 200, { ok: true, service: "campus-timeline-f2-pair-relay", ...core.stats() }, corsHeaders);
      return true;
    }

    if (req.method === "GET" && pathname === "/api/pair/offer") {
      const result = core.getOffer(url.searchParams.get("sessionId"), clientKey);
      sendJson(res, result.status, result.body, corsHeaders);
      return true;
    }

    if (req.method === "POST" && (
      pathname === "/api/pair/create" ||
      pathname === "/api/pair/complete" ||
      pathname === "/api/pair/poll" ||
      pathname === "/api/pair/cancel"
    )) {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, code: "BAD_REQUEST", message: err.message }, corsHeaders);
        return true;
      }
      let result;
      if (pathname === "/api/pair/create") result = core.createSession(body);
      else if (pathname === "/api/pair/complete") result = core.completeSession(body, clientKey);
      else if (pathname === "/api/pair/poll") result = core.pollSession(body);
      else result = core.cancelSession(body);
      sendJson(res, result.status, result.body, corsHeaders);
      return true;
    }

    return false;
  }

  return { core, handleRequest };
}

function startRelayServer(options = {}) {
  const host = options.host || "127.0.0.1";
  const port = options.port !== undefined ? options.port : 0;
  const { core, handleRequest } = createRelayHandler(options);

  const server = http.createServer(async (req, res) => {
    const handled = await handleRequest(req, res);
    if (!handled) {
      sendJson(res, 404, { ok: false, code: "NOT_FOUND", message: "仅提供 F2 配对接口" }, { "Cache-Control": "no-store" });
    }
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
  createRelayHandler,
  startRelayServer
};
