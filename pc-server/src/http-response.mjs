import { createHash } from "node:crypto";
import { gzip } from "node:zlib";

export const GZIP_MIN_BYTES = 1024;
const MAX_CONCURRENT_ASYNC_GZIP = 3;
let activeAsyncGzipCount = 0;
const pendingJsonResponses = new WeakSet();

export function compressBufferAsync(buffer, { level = 1 } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || "");
  if (activeAsyncGzipCount >= MAX_CONCURRENT_ASYNC_GZIP) {
    return Promise.resolve({ body: buf, compressed: false });
  }
  activeAsyncGzipCount += 1;
  return new Promise((resolveCompress) => {
    gzip(buf, { level }, (err, out) => {
      activeAsyncGzipCount = Math.max(0, activeAsyncGzipCount - 1);
      if (err || !out) {
        resolveCompress({ body: buf, compressed: false });
        return;
      }
      resolveCompress({ body: out, compressed: true });
    });
  });
}

export function matchesIfNoneMatch(headerValue, etag) {
  if (!headerValue || !etag) return false;
  const raw = String(headerValue).trim();
  if (!raw) return false;
  if (raw === "*") return true;
  const stripWeak = (v) => v.trim().replace(/^W\//i, "");
  const target = stripWeak(etag);
  return raw.split(",").some((token) => stripWeak(token) === target);
}

export function acceptsGzip(headerValue) {
  const raw = String(headerValue || "").toLowerCase();
  if (!raw) return false;
  for (const part of raw.split(",")) {
    const segments = part.trim().split(";").map((s) => s.trim()).filter(Boolean);
    if (segments[0] !== "gzip") continue;
    const qSeg = segments.find((s) => s.startsWith("q="));
    if (qSeg) {
      const qVal = Number(qSeg.slice(2));
      if (Number.isFinite(qVal) && qVal <= 0) return false;
    }
    return true;
  }
  return false;
}

export function isCompressibleContentType(contentType) {
  const mime = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (!mime || mime === "text/event-stream") return false;
  return (
    mime === "application/json"
    || mime === "text/html"
    || mime === "application/javascript"
    || mime === "text/javascript"
    || mime === "text/css"
    || mime === "image/svg+xml"
    || mime === "text/plain"
    || mime === "application/xml"
    || mime === "text/xml"
  );
}

export function mergeVaryHeader(existing, token = "Accept-Encoding") {
  const parts = String(existing || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const lowerToken = String(token).toLowerCase();
  if (!parts.some((p) => p.toLowerCase() === lowerToken)) {
    parts.push(token);
  }
  return parts.join(", ");
}

export function sendJson(response, status, payload, { requestId, request = null } = {}) {
  if (response.headersSent || response.writableEnded || response.destroyed || pendingJsonResponses.has(response)) {
    return false;
  }
  const req = request || response?.req || null;
  if (status === 204 || status === 304) {
    response.writeHead(status, {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      Vary: "Accept-Encoding",
      ...(requestId ? { "X-Request-Id": requestId } : {}),
    });
    response.end();
    return true;
  }
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  const method = String(req?.method || "GET").toUpperCase();
  const isGetOrHead = method === "GET" || method === "HEAD";
  const etag = (status === 200 && isGetOrHead)
    ? `W/"${raw.length}-${createHash("sha1").update(raw).digest("base64url").slice(0, 16)}"`
    : "";
  if (etag && matchesIfNoneMatch(req?.headers?.["if-none-match"], etag)) {
    response.writeHead(304, {
      "Cache-Control": "no-store",
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      Vary: "Accept-Encoding",
      ...(requestId ? { "X-Request-Id": requestId } : {}),
    });
    response.end();
    return true;
  }
  const isHead = method === "HEAD";
  const writeFinal = (body, compressed) => {
    if (response.headersSent || response.writableEnded || response.destroyed) return false;
    response.writeHead(status, {
      "Cache-Control": "no-store",
      ...(etag ? { ETag: etag } : {}),
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(body.length),
      "X-Content-Type-Options": "nosniff",
      Vary: "Accept-Encoding",
      ...(compressed ? { "Content-Encoding": "gzip" } : {}),
      ...(requestId ? { "X-Request-Id": requestId } : {}),
    });
    response.end(isHead ? undefined : body);
    return true;
  };
  const shouldGzip = !isHead && raw.length >= GZIP_MIN_BYTES && acceptsGzip(req?.headers?.["accept-encoding"]);
  if (!shouldGzip || activeAsyncGzipCount >= MAX_CONCURRENT_ASYNC_GZIP) {
    return writeFinal(raw, false);
  }
  pendingJsonResponses.add(response);
  activeAsyncGzipCount += 1;
  gzip(raw, { level: 1 }, (err, compressed) => {
    activeAsyncGzipCount = Math.max(0, activeAsyncGzipCount - 1);
    pendingJsonResponses.delete(response);
    if (err || !compressed) {
      writeFinal(raw, false);
      return;
    }
    writeFinal(compressed, true);
  });
  return true;
}
