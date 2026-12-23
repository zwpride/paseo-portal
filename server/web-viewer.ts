import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { WebSocket } from "ws";
import type {
  WebPageCsp,
  WebPageSnapshot,
  WebProxyFetchInput,
  WebProxyFetchOutput,
  WebSseEvent,
  WebWsCloseInput,
  WebWsSendInput,
  WebWsServerEvent,
} from "../shared/types.js";
import { rawDataToUint8Array, safeCloseWebSocket } from "./ws-utils.js";

const MAX_REDIRECTS = 5;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_INLINE_BUDGET_BYTES = 2.5 * 1024 * 1024;
const MAX_INLINE_IMAGE_BYTES = 512 * 1024;
const MAX_INLINE_CSS_ASSET_BYTES = 128 * 1024;
const MAX_PROXY_BODY_BYTES = 3 * 1024 * 1024;
const MAX_DECOMPRESS_BYTES = 8 * 1024 * 1024;
const ASSET_TIMEOUT_MS = 3_000;
const PAGE_TIMEOUT_MS = 10_000;
const PROXY_FETCH_TIMEOUT_MS = 25_000;
const MAX_CSP_DOMAINS = 24;
const MAX_SSE_BUFFER_CHARS = 512 * 1024;
const MAX_WS_SESSIONS = 32;

const CSP_ORIGIN_PATTERN =
  /^(https|wss):\/\/(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::([0-9]{1,5}))?\/$/i;

const STRIPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "content-security-policy",
  "content-security-policy-report-only",
  "x-frame-options",
]);

const STRIPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "accept-encoding",
  "origin",
  "referer",
]);

export interface VirtualBridgeUrlResult {
  isLocal: boolean;
  port: number;
  pathWithQuery: string;
  fullUrl: string;
  protocol: string;
}

export interface WebViewerServiceOptions {
  isBlockedPort: (port: number) => boolean;
}

interface LoopbackResponse {
  status: number;
  statusText: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  truncated: boolean;
  host: "127.0.0.1" | "::1";
}

function validateSafePort(port: number, isBlockedPort: (port: number) => boolean): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }
  if (isBlockedPort(port)) {
    throw new Error(`Port ${port} is reserved by Paseo Portal and cannot be opened in Web Viewer.`);
  }
}

export function validateLoopbackPath(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "/";
  if (trimmed.includes("\r") || trimmed.includes("\n") || trimmed.includes("\0")) {
    throw new Error("Invalid path: control characters are not allowed.");
  }
  if (trimmed.startsWith("//")) {
    throw new Error("Invalid path: protocol-relative paths are not allowed.");
  }
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function isLoopbackHostname(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return clean === "127.0.0.1" || clean === "localhost" || clean === "::1";
}

function normalizeCspOrigin(rawUrl: string): { list: "resource" | "connect"; source: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== "https:" && proto !== "wss:") return null;
  const host = parsed.hostname.toLowerCase();
  if (!host || isLoopbackHostname(host)) return null;
  if (/^[0-9.]+$/.test(host) || host.includes(":")) return null;
  const parts = host.split(".");
  if (parts.length < 2 || /^[0-9]+$/.test(parts[parts.length - 1])) return null;
  const source = `${proto}//${host}${parsed.port ? `:${Number(parsed.port)}` : ""}/`;
  if (!CSP_ORIGIN_PATTERN.test(source)) return null;
  return { list: proto === "wss:" ? "connect" : "resource", source };
}

export function resolveVirtualBridgeUrl(
  raw: unknown,
  currentVirtualUrl: string,
  defaultPort: number,
): VirtualBridgeUrlResult | null {
  if (raw === null || raw === undefined) return null;
  let str = String(raw).trim();
  if (!str) return null;
  if (
    /^(?:data|blob|javascript|mailto|tel):/i.test(str) ||
    str.startsWith("#")
  ) {
    return { isLocal: false, port: defaultPort, pathWithQuery: "", fullUrl: str, protocol: "" };
  }

  let base: URL;
  try {
    base = new URL(currentVirtualUrl);
  } catch {
    base = new URL(`http://127.0.0.1:${defaultPort}/`);
  }

  // Handle about:srcdoc quirks where location.origin === "null" or location.host === "".
  if (str.startsWith("null/") || str.startsWith("null?") || str.startsWith("null#")) {
    str = `http://127.0.0.1:${defaultPort}${str.slice(4)}`;
  } else if (str.startsWith("about:///")) {
    str = `http://127.0.0.1:${defaultPort}/${str.slice(9)}`;
  } else if (str.startsWith("ws:///")) {
    str = `ws://127.0.0.1:${defaultPort}/${str.slice(6)}`;
  } else if (str.startsWith("wss:///")) {
    str = `ws://127.0.0.1:${defaultPort}/${str.slice(7)}`;
  } else if (str.startsWith("http:///")) {
    str = `http://127.0.0.1:${defaultPort}/${str.slice(8)}`;
  } else if (str.startsWith("https:///")) {
    str = `http://127.0.0.1:${defaultPort}/${str.slice(9)}`;
  } else if (str.startsWith("///")) {
    str = `http://127.0.0.1:${defaultPort}/${str.slice(3)}`;
  } else if (str.startsWith("//")) {
    str = `https:${str}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(str, base);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const proto = parsed.protocol.toLowerCase();
  const parsedPort = parsed.port
    ? Number(parsed.port)
    : proto === "https:" || proto === "wss:"
      ? 443
      : 80;

  const isLocalHost = host === "127.0.0.1" || host === "localhost" || host === "::1";
  const isLocal =
    isLocalHost &&
    parsedPort === defaultPort &&
    (proto === "http:" || proto === "https:" || proto === "ws:" || proto === "wss:");

  if (!isLocal) {
    return {
      isLocal: false,
      port: parsedPort,
      pathWithQuery: `${parsed.pathname}${parsed.search}`,
      fullUrl: parsed.href,
      protocol: proto,
    };
  }

  const pathWithQuery = `${parsed.pathname || "/"}${parsed.search}`;
  const isWs = proto === "ws:" || proto === "wss:";
  const normalizedProto = isWs ? "ws:" : "http:";
  return {
    isLocal: true,
    port: defaultPort,
    pathWithQuery,
    fullUrl: `${normalizedProto}//127.0.0.1:${defaultPort}${pathWithQuery}`,
    protocol: normalizedProto,
  };
}

function decompressBody(buf: Buffer, encodingHeader: string | undefined): Buffer {
  if (!encodingHeader || buf.length === 0) return buf;
  const enc = encodingHeader.trim().toLowerCase();
  try {
    if (enc === "gzip" || enc === "x-gzip") {
      return gunzipSync(buf, { maxOutputLength: MAX_DECOMPRESS_BYTES });
    }
    if (enc === "deflate") {
      return inflateSync(buf, { maxOutputLength: MAX_DECOMPRESS_BYTES });
    }
    if (enc === "br") {
      return brotliDecompressSync(buf, { maxOutputLength: MAX_DECOMPRESS_BYTES });
    }
  } catch {
    return buf;
  }
  return buf;
}

function firstHeader(headers: IncomingHttpHeaders, name: string): string | undefined {
  const val = headers[name.toLowerCase()];
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val[0];
  return undefined;
}

function normalizeMime(contentType: string | undefined, fallbackPath: string): string {
  const base = contentType?.split(";")[0]?.trim().toLowerCase();
  if (base) return base;
  const ext = fallbackPath.split("?")[0].split("#")[0].toLowerCase();
  if (ext.endsWith(".png")) return "image/png";
  if (ext.endsWith(".jpg") || ext.endsWith(".jpeg")) return "image/jpeg";
  if (ext.endsWith(".gif")) return "image/gif";
  if (ext.endsWith(".svg")) return "image/svg+xml";
  if (ext.endsWith(".webp")) return "image/webp";
  if (ext.endsWith(".ico")) return "image/x-icon";
  if (ext.endsWith(".woff2")) return "font/woff2";
  if (ext.endsWith(".woff")) return "font/woff";
  if (ext.endsWith(".ttf")) return "font/ttf";
  if (ext.endsWith(".css")) return "text/css";
  if (ext.endsWith(".js") || ext.endsWith(".mjs")) return "text/javascript";
  if (ext.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeClosingScript(code: string): string {
  return code.replace(/<\/(script)/gi, "<\\/$1");
}

function extractHtmlAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const match = re.exec(attrs);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? null;
}

function hasBooleanOrTruthyRel(attrs: string, token: string): boolean {
  const rel = extractHtmlAttr(attrs, "rel");
  if (!rel) return false;
  return rel.toLowerCase().split(/\s+/).includes(token.toLowerCase());
}

function stripAttr(attrs: string, name: string): string {
  const re = new RegExp(`\\s+${name}\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]+)`, "gi");
  return attrs.replace(re, "");
}

function replaceAttr(attrs: string, name: string, value: string): string {
  const cleaned = stripAttr(attrs, name).trim();
  const escaped = value.replace(/"/g, "&quot;");
  return cleaned ? `${cleaned} ${name}="${escaped}"` : `${name}="${escaped}"`;
}

function isConnRefusedOrUnavail(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ECONNREFUSED" || code === "EADDRNOTAVAIL" || code === "ENETUNREACH";
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function extractTitle(html: string, fallback: string): string {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return fallback;
  const decoded = decodeHtmlEntities(match[1].replace(/\s+/g, " ").trim());
  return decoded || fallback;
}

export function buildVirtualBrowserBridgeScript(meta: {
  port: number;
  path: string;
  origin: string;
  virtualUrl: string;
}): string {
  const safePort = JSON.stringify(meta.port);
  const safeVirtualUrl = JSON.stringify(meta.virtualUrl);
  const safeOrigin = JSON.stringify(meta.origin);
  // Plain ES6 self-contained runtime; runs before every page script inside HtmlFrame.
  return `(function(){
  if (window.__portalBridgeInstalled) return;
  window.__portalBridgeInstalled = true;

  var DEFAULT_PORT = ${safePort};
  var VIRTUAL_ORIGIN = ${safeOrigin};
  var VIRTUAL_URL = ${safeVirtualUrl};
  var pendingFetch = new Map();
  var activeSse = new Map();
  var activeWs = new Map();
  var seq = 0;

  function nextId(prefix) {
    seq += 1;
    return prefix + "_" + Date.now().toString(36) + "_" + seq;
  }

  function post(payload) {
    try {
      payload.__portalBridge = 1;
      window.parent.postMessage(payload, "*");
    } catch (e) {}
  }

  function uint8ToBase64(bytes) {
    if (!bytes || !bytes.byteLength) return "";
    var chunk = 0x8000;
    var parts = [];
    for (var i = 0; i < bytes.byteLength; i += chunk) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)));
    }
    return btoa(parts.join(""));
  }

  function base64ToUint8(b64) {
    if (!b64) return new Uint8Array(0);
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function resolveVirtualUrl(raw) {
    if (raw === null || raw === undefined) return null;
    var str = String(raw).trim();
    if (!str) return null;
    if (/^(?:data|blob|javascript|mailto|tel):/i.test(str) || str.charAt(0) === "#") {
      return { isLocal: false, port: DEFAULT_PORT, pathWithQuery: "", fullUrl: str, protocol: "" };
    }
    var base;
    try { base = new URL(VIRTUAL_URL); } catch (e) { base = new URL(VIRTUAL_ORIGIN + "/"); }
    if (str.indexOf("null/") === 0 || str.indexOf("null?") === 0 || str.indexOf("null#") === 0) {
      str = "http://127.0.0.1:" + DEFAULT_PORT + str.slice(4);
    } else if (str.indexOf("about:///") === 0) {
      str = "http://127.0.0.1:" + DEFAULT_PORT + "/" + str.slice(9);
    } else if (str.indexOf("ws:///") === 0) {
      str = "ws://127.0.0.1:" + DEFAULT_PORT + "/" + str.slice(6);
    } else if (str.indexOf("wss:///") === 0) {
      str = "ws://127.0.0.1:" + DEFAULT_PORT + "/" + str.slice(7);
    } else if (str.indexOf("http:///") === 0) {
      str = "http://127.0.0.1:" + DEFAULT_PORT + "/" + str.slice(8);
    } else if (str.indexOf("https:///") === 0) {
      str = "http://127.0.0.1:" + DEFAULT_PORT + "/" + str.slice(9);
    } else if (str.indexOf("///") === 0) {
      str = "http://127.0.0.1:" + DEFAULT_PORT + "/" + str.slice(3);
    } else if (str.indexOf("//") === 0) {
      str = "https:" + str;
    }
    var parsed;
    try { parsed = new URL(str, base); } catch (e) { return null; }
    var host = parsed.hostname.toLowerCase().replace(/^\\[|\\]$/g, "");
    var proto = parsed.protocol.toLowerCase();
    var pPort = parsed.port ? Number(parsed.port) : (proto === "https:" || proto === "wss:" ? 443 : 80);
    var isLocalHost = host === "127.0.0.1" || host === "localhost" || host === "::1";
    var isLocal = isLocalHost && pPort === DEFAULT_PORT && (proto === "http:" || proto === "https:" || proto === "ws:" || proto === "wss:");
    if (!isLocal) {
      return { isLocal: false, port: pPort, pathWithQuery: parsed.pathname + parsed.search, fullUrl: parsed.href, protocol: proto };
    }
    var pathWithQuery = (parsed.pathname || "/") + parsed.search;
    var normProto = (proto === "ws:" || proto === "wss:") ? "ws:" : "http:";
    return {
      isLocal: true,
      port: DEFAULT_PORT,
      pathWithQuery: pathWithQuery,
      fullUrl: normProto + "//127.0.0.1:" + DEFAULT_PORT + pathWithQuery,
      protocol: normProto
    };
  }

  function serializeHeaders(h) {
    var out = {};
    if (!h) return out;
    if (typeof Headers !== "undefined" && h instanceof Headers) {
      h.forEach(function (v, k) { out[k] = v; });
    } else if (Array.isArray(h)) {
      for (var i = 0; i < h.length; i++) out[String(h[i][0])] = String(h[i][1]);
    } else if (typeof h === "object") {
      Object.keys(h).forEach(function (k) { out[k] = String(h[k]); });
    }
    return out;
  }

  function bodyToBase64(body) {
    if (body === null || body === undefined) return Promise.resolve(null);
    if (typeof body === "string") {
      return Promise.resolve(uint8ToBase64(new TextEncoder().encode(body)));
    }
    if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
      return Promise.resolve(uint8ToBase64(new TextEncoder().encode(body.toString())));
    }
    if (body instanceof ArrayBuffer) {
      return Promise.resolve(uint8ToBase64(new Uint8Array(body)));
    }
    if (ArrayBuffer.isView(body)) {
      return Promise.resolve(uint8ToBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)));
    }
    if (typeof Blob !== "undefined" && body instanceof Blob) {
      return body.arrayBuffer().then(function (ab) { return uint8ToBase64(new Uint8Array(ab)); });
    }
    return Promise.resolve(uint8ToBase64(new TextEncoder().encode(String(body))));
  }

  function proxyFetchRaw(pathWithQuery, method, headers, bodyBase64, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) {
        return reject(new DOMException("The operation was aborted.", "AbortError"));
      }
      var id = nextId("f");
      var timer = setTimeout(function () {
        if (pendingFetch.has(id)) {
          pendingFetch.delete(id);
          reject(new TypeError("Portal fetch timed out"));
        }
      }, 30000);
      var onAbort = function () {
        if (pendingFetch.has(id)) {
          clearTimeout(timer);
          pendingFetch.delete(id);
          reject(new DOMException("The operation was aborted.", "AbortError"));
        }
      };
      if (signal && signal.addEventListener) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      pendingFetch.set(id, {
        resolve: function (res) {
          clearTimeout(timer);
          if (signal && signal.removeEventListener) signal.removeEventListener("abort", onAbort);
          resolve(res);
        },
        reject: function (err) {
          clearTimeout(timer);
          if (signal && signal.removeEventListener) signal.removeEventListener("abort", onAbort);
          reject(err);
        }
      });
      post({
        type: "fetch",
        id: id,
        port: DEFAULT_PORT,
        path: pathWithQuery,
        method: method || "GET",
        headers: headers || {},
        bodyBase64: bodyBase64 || null
      });
    });
  }

  // ---- Console & runtime error capture ----
  function safeStringify(val) {
    if (typeof val === "string") return val.slice(0, 500);
    if (val instanceof Error) return (val.name + ": " + val.message).slice(0, 500);
    try { return JSON.stringify(val).slice(0, 500); } catch (e) { return String(val).slice(0, 500); }
  }
  ["log", "info", "warn", "error"].forEach(function (level) {
    var orig = console[level];
    console[level] = function () {
      try {
        var args = Array.prototype.slice.call(arguments).map(safeStringify).join(" ");
        post({ type: "console", level: level, message: args.slice(0, 1200), ts: Date.now() });
      } catch (e) {}
      if (typeof orig === "function") return orig.apply(console, arguments);
    };
  });
  window.addEventListener("error", function (ev) {
    post({
      type: "console",
      level: "error",
      message: (ev.message || "Script error") + (ev.lineno ? " (line " + ev.lineno + ")" : ""),
      ts: Date.now()
    });
  });
  window.addEventListener("unhandledrejection", function (ev) {
    post({
      type: "console",
      level: "error",
      message: "Unhandled rejection: " + safeStringify(ev.reason),
      ts: Date.now()
    });
  });

  // ---- window.fetch shim ----
  var nativeFetch = typeof window.fetch === "function" ? window.fetch.bind(window) : null;
  window.fetch = function (input, init) {
    var urlRaw = (typeof Request !== "undefined" && input instanceof Request) ? input.url : input;
    var resolved = resolveVirtualUrl(urlRaw);
    if (!resolved || !resolved.isLocal) {
      if (nativeFetch) return nativeFetch(input, init);
      return Promise.reject(new TypeError("Network request blocked"));
    }
    var reqMethod = (init && init.method) || ((typeof Request !== "undefined" && input instanceof Request) ? input.method : "GET");
    reqMethod = String(reqMethod || "GET").toUpperCase();
    var reqHeaders = Object.assign(
      {},
      (typeof Request !== "undefined" && input instanceof Request) ? serializeHeaders(input.headers) : {},
      serializeHeaders(init && init.headers)
    );
    var signal = (init && init.signal) || ((typeof Request !== "undefined" && input instanceof Request) ? input.signal : undefined);
    var bodyPromise = (init && init.body !== undefined)
      ? bodyToBase64(init.body)
      : ((typeof Request !== "undefined" && input instanceof Request && reqMethod !== "GET" && reqMethod !== "HEAD")
          ? input.clone().arrayBuffer().then(function (ab) { return uint8ToBase64(new Uint8Array(ab)); }).catch(function () { return null; })
          : Promise.resolve(null));
    return bodyPromise.then(function (b64) {
      return proxyFetchRaw(resolved.pathWithQuery, reqMethod, reqHeaders, b64, signal);
    }).then(function (msg) {
      if (msg.error) throw new TypeError(msg.error);
      var bytes = base64ToUint8(msg.bodyBase64 || "");
      var status = msg.status || 200;
      var nullBody = status === 204 || status === 205 || status === 304 || reqMethod === "HEAD";
      var resp = new Response(nullBody ? null : bytes, {
        status: status,
        statusText: msg.statusText || "",
        headers: msg.headers || {}
      });
      try {
        Object.defineProperty(resp, "url", { value: resolved.fullUrl });
      } catch (e) {}
      return resp;
    });
  };

  // ---- window.XMLHttpRequest shim ----
  var NativeXHR = window.XMLHttpRequest;
  function PortalXHR() {
    this._listeners = {};
    this._reqHeaders = {};
    this._respHeaders = {};
    this._method = "GET";
    this._url = null;
    this._resolved = null;
    this._native = null;
    this._aborted = false;
    this.readyState = 0;
    this.status = 0;
    this.statusText = "";
    this.responseText = "";
    this.response = "";
    this.responseType = "";
    this.responseURL = "";
    this.withCredentials = false;
    this.timeout = 0;
    this.upload = { addEventListener: function () {}, removeEventListener: function () {} };
    this.onreadystatechange = null;
    this.onload = null;
    this.onerror = null;
    this.onabort = null;
    this.onloadend = null;
    this.onprogress = null;
  }
  PortalXHR.UNSENT = 0;
  PortalXHR.OPENED = 1;
  PortalXHR.HEADERS_RECEIVED = 2;
  PortalXHR.LOADING = 3;
  PortalXHR.DONE = 4;
  PortalXHR.prototype._emit = function (type) {
    var ev = { type: type, target: this, currentTarget: this };
    var handler = this["on" + type];
    if (typeof handler === "function") {
      try { handler.call(this, ev); } catch (e) {}
    }
    var list = this._listeners[type];
    if (list) {
      list.slice().forEach(function (fn) {
        try { fn.call(this, ev); } catch (e) {}
      }, this);
    }
  };
  PortalXHR.prototype.addEventListener = function (type, fn) {
    if (this._native) return this._native.addEventListener.apply(this._native, arguments);
    if (!this._listeners[type]) this._listeners[type] = [];
    this._listeners[type].push(fn);
  };
  PortalXHR.prototype.removeEventListener = function (type, fn) {
    if (this._native) return this._native.removeEventListener.apply(this._native, arguments);
    var list = this._listeners[type];
    if (!list) return;
    var idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  };
  PortalXHR.prototype.open = function (method, url, asyncFlag) {
    var resolved = resolveVirtualUrl(url);
    if (!resolved || !resolved.isLocal) {
      this._native = new NativeXHR();
      return this._native.open(method, url, asyncFlag !== false);
    }
    this._method = String(method || "GET").toUpperCase();
    this._url = url;
    this._resolved = resolved;
    this._reqHeaders = {};
    this._aborted = false;
    this.readyState = 1;
    this._emit("readystatechange");
  };
  PortalXHR.prototype.setRequestHeader = function (k, v) {
    if (this._native) return this._native.setRequestHeader(k, v);
    this._reqHeaders[k] = String(v);
  };
  PortalXHR.prototype.overrideMimeType = function () {
    if (this._native) return this._native.overrideMimeType.apply(this._native, arguments);
  };
  PortalXHR.prototype.getResponseHeader = function (k) {
    if (this._native) return this._native.getResponseHeader(k);
    var target = String(k || "").toLowerCase();
    var keys = Object.keys(this._respHeaders);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === target) return this._respHeaders[keys[i]];
    }
    return null;
  };
  PortalXHR.prototype.getAllResponseHeaders = function () {
    if (this._native) return this._native.getAllResponseHeaders();
    return Object.keys(this._respHeaders).map(function (k) { return k + ": " + this._respHeaders[k]; }, this).join("\\r\\n");
  };
  PortalXHR.prototype.abort = function () {
    this._aborted = true;
    if (this._native) return this._native.abort();
    if (this.readyState !== 0 && this.readyState !== 4) {
      this.readyState = 4;
      this._emit("readystatechange");
      this._emit("abort");
      this._emit("loadend");
    }
  };
  PortalXHR.prototype.send = function (body) {
    var self = this;
    if (this._native) {
      this._native.responseType = this.responseType;
      this._native.withCredentials = this.withCredentials;
      this._native.timeout = this.timeout;
      ["readystatechange", "load", "error", "abort", "loadend", "progress"].forEach(function (evName) {
        self._native["on" + evName] = function (ev) {
          self.readyState = self._native.readyState;
          self.status = self._native.status;
          self.statusText = self._native.statusText;
          self.responseURL = self._native.responseURL;
          try { self.response = self._native.response; } catch (e) {}
          try { self.responseText = self._native.responseText; } catch (e) {}
          self._emit(evName);
        };
      });
      return this._native.send(body);
    }
    if (!this._resolved) return;
    bodyToBase64(body).then(function (b64) {
      return proxyFetchRaw(self._resolved.pathWithQuery, self._method, self._reqHeaders, b64);
    }).then(function (msg) {
      if (self._aborted) return;
      if (msg.error) {
        self.readyState = 4;
        self.status = 0;
        self._emit("readystatechange");
        self._emit("error");
        self._emit("loadend");
        return;
      }
      self._respHeaders = msg.headers || {};
      self.status = msg.status || 200;
      self.statusText = msg.statusText || "";
      self.responseURL = self._resolved.fullUrl;
      self.readyState = 2;
      self._emit("readystatechange");
      var bytes = base64ToUint8(msg.bodyBase64 || "");
      var text = new TextDecoder().decode(bytes);
      self.responseText = (self.responseType === "" || self.responseType === "text") ? text : "";
      if (self.responseType === "arraybuffer") {
        self.response = bytes.buffer;
      } else if (self.responseType === "blob") {
        self.response = new Blob([bytes], { type: self.getResponseHeader("content-type") || "application/octet-stream" });
      } else if (self.responseType === "json") {
        try { self.response = JSON.parse(text); } catch (e) { self.response = null; }
      } else {
        self.response = text;
      }
      self.readyState = 3;
      self._emit("readystatechange");
      self._emit("progress");
      self.readyState = 4;
      self._emit("readystatechange");
      self._emit("load");
      self._emit("loadend");
    }).catch(function () {
      if (self._aborted) return;
      self.readyState = 4;
      self.status = 0;
      self._emit("readystatechange");
      self._emit("error");
      self._emit("loadend");
    });
  };
  window.XMLHttpRequest = PortalXHR;

  // ---- window.EventSource shim ----
  function PortalEventSource(url, options) {
    var resolved = resolveVirtualUrl(url);
    this.url = resolved ? resolved.fullUrl : String(url);
    this.withCredentials = Boolean(options && options.withCredentials);
    this.readyState = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this._listeners = {};
    this._id = nextId("sse");
    if (!resolved || !resolved.isLocal) {
      var self = this;
      setTimeout(function () {
        self.readyState = 2;
        self._dispatch("error", { type: "error" });
      }, 0);
      return;
    }
    activeSse.set(this._id, this);
    post({ type: "sse:open", id: this._id, port: DEFAULT_PORT, path: resolved.pathWithQuery });
  }
  PortalEventSource.CONNECTING = 0;
  PortalEventSource.OPEN = 1;
  PortalEventSource.CLOSED = 2;
  PortalEventSource.prototype.CONNECTING = 0;
  PortalEventSource.prototype.OPEN = 1;
  PortalEventSource.prototype.CLOSED = 2;
  PortalEventSource.prototype.addEventListener = function (type, fn) {
    if (!this._listeners[type]) this._listeners[type] = [];
    this._listeners[type].push(fn);
  };
  PortalEventSource.prototype.removeEventListener = function (type, fn) {
    var list = this._listeners[type];
    if (!list) return;
    var idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  };
  PortalEventSource.prototype.dispatchEvent = function (ev) {
    this._dispatch(ev.type, ev);
    return true;
  };
  PortalEventSource.prototype._dispatch = function (type, ev) {
    var handler = this["on" + type];
    if (typeof handler === "function") {
      try { handler.call(this, ev); } catch (e) {}
    }
    var list = this._listeners[type];
    if (list) {
      list.slice().forEach(function (fn) {
        try { fn.call(this, ev); } catch (e) {}
      }, this);
    }
  };
  PortalEventSource.prototype.close = function () {
    if (this.readyState === 2) return;
    this.readyState = 2;
    activeSse.delete(this._id);
    post({ type: "sse:close", id: this._id });
  };
  window.EventSource = PortalEventSource;

  // ---- window.WebSocket shim ----
  function PortalWebSocket(url, protocols) {
    var resolved = resolveVirtualUrl(url);
    this.url = resolved ? resolved.fullUrl : String(url);
    this.readyState = 0;
    this.protocol = "";
    this.extensions = "";
    this.bufferedAmount = 0;
    this.binaryType = "blob";
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    this._listeners = {};
    this._id = nextId("ws");
    var protoList = [];
    if (typeof protocols === "string" && protocols) protoList = [protocols];
    else if (Array.isArray(protocols)) protoList = protocols.map(String);
    if (!resolved || !resolved.isLocal) {
      var self = this;
      setTimeout(function () {
        self.readyState = 3;
        self._dispatch("error", { type: "error" });
        self._dispatch("close", { type: "close", code: 1006, reason: "External WebSocket blocked", wasClean: false });
      }, 0);
      return;
    }
    activeWs.set(this._id, this);
    post({
      type: "ws:open",
      id: this._id,
      port: DEFAULT_PORT,
      path: resolved.pathWithQuery,
      protocols: protoList
    });
  }
  PortalWebSocket.CONNECTING = 0;
  PortalWebSocket.OPEN = 1;
  PortalWebSocket.CLOSING = 2;
  PortalWebSocket.CLOSED = 3;
  PortalWebSocket.prototype.CONNECTING = 0;
  PortalWebSocket.prototype.OPEN = 1;
  PortalWebSocket.prototype.CLOSING = 2;
  PortalWebSocket.prototype.CLOSED = 3;
  PortalWebSocket.prototype.addEventListener = function (type, fn) {
    if (!this._listeners[type]) this._listeners[type] = [];
    this._listeners[type].push(fn);
  };
  PortalWebSocket.prototype.removeEventListener = function (type, fn) {
    var list = this._listeners[type];
    if (!list) return;
    var idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  };
  PortalWebSocket.prototype.dispatchEvent = function (ev) {
    this._dispatch(ev.type, ev);
    return true;
  };
  PortalWebSocket.prototype._dispatch = function (type, ev) {
    var handler = this["on" + type];
    if (typeof handler === "function") {
      try { handler.call(this, ev); } catch (e) {}
    }
    var list = this._listeners[type];
    if (list) {
      list.slice().forEach(function (fn) {
        try { fn.call(this, ev); } catch (e) {}
      }, this);
    }
  };
  PortalWebSocket.prototype.send = function (data) {
    if (this.readyState !== 1) {
      throw new DOMException("WebSocket is not open.", "InvalidStateError");
    }
    var id = this._id;
    if (typeof data === "string") {
      post({ type: "ws:send", id: id, isBinary: false, data: data });
      return;
    }
    if (data instanceof ArrayBuffer) {
      post({ type: "ws:send", id: id, isBinary: true, data: uint8ToBase64(new Uint8Array(data)) });
      return;
    }
    if (ArrayBuffer.isView(data)) {
      post({ type: "ws:send", id: id, isBinary: true, data: uint8ToBase64(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)) });
      return;
    }
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      data.arrayBuffer().then(function (ab) {
        post({ type: "ws:send", id: id, isBinary: true, data: uint8ToBase64(new Uint8Array(ab)) });
      }).catch(function () {});
      return;
    }
    post({ type: "ws:send", id: id, isBinary: false, data: String(data) });
  };
  PortalWebSocket.prototype.close = function (code, reason) {
    if (this.readyState === 2 || this.readyState === 3) return;
    this.readyState = 2;
    post({ type: "ws:close", id: this._id, code: code, reason: reason });
  };
  window.WebSocket = PortalWebSocket;

  // ---- history.pushState / replaceState ----
  function wrapHistory(name) {
    var orig = history[name];
    if (typeof orig !== "function") return;
    history[name] = function (state, title, url) {
      if (url !== undefined && url !== null) {
        var resolved = resolveVirtualUrl(url);
        if (resolved && resolved.isLocal) {
          VIRTUAL_URL = resolved.fullUrl;
          post({ type: "url:changed", url: resolved.fullUrl, path: resolved.pathWithQuery });
        }
      }
      try { return orig.call(history, state, title, url); } catch (e) { return undefined; }
    };
  }
  wrapHistory("pushState");
  wrapHistory("replaceState");

  // ---- Link click & form submit interceptors ----
  document.addEventListener("click", function (ev) {
    var target = ev.target;
    if (!target || typeof target.closest !== "function") return;
    var anchor = target.closest("a[href]");
    if (!anchor) return;
    var rawHref = anchor.getAttribute("href") || "";
    if (!rawHref || rawHref.charAt(0) === "#" || /^javascript:/i.test(rawHref)) return;
    var resolved = resolveVirtualUrl(rawHref);
    if (!resolved) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (resolved.isLocal) {
      post({ type: "navigate", path: resolved.pathWithQuery });
    } else if (/^https?:|^mailto:/i.test(resolved.fullUrl)) {
      post({ type: "open-external", url: resolved.fullUrl });
    }
  }, true);

  document.addEventListener("submit", function (ev) {
    var form = ev.target;
    if (!form || form.tagName !== "FORM") return;
    var action = form.getAttribute("action") || VIRTUAL_URL;
    var resolved = resolveVirtualUrl(action);
    if (!resolved || !resolved.isLocal) {
      ev.preventDefault();
      return;
    }
    var method = String(form.getAttribute("method") || "GET").toUpperCase();
    if (method === "GET") {
      ev.preventDefault();
      try {
        var fd = new FormData(form);
        var params = new URLSearchParams();
        fd.forEach(function (v, k) { params.append(k, String(v)); });
        var sep = resolved.pathWithQuery.indexOf("?") >= 0 ? "&" : "?";
        var q = params.toString();
        post({ type: "navigate", path: q ? resolved.pathWithQuery + sep + q : resolved.pathWithQuery });
      } catch (e) {}
    } else {
      ev.preventDefault();
    }
  }, true);

  // ---- Dynamic <img> relative URL proxy ----
  function proxyImg(img) {
    if (!img || img.tagName !== "IMG" || img.dataset.portalProxied) return;
    var rawSrc = img.getAttribute("src");
    if (!rawSrc || /^(?:data|blob):/i.test(rawSrc)) return;
    var resolved = resolveVirtualUrl(rawSrc);
    if (!resolved || !resolved.isLocal) return;
    img.dataset.portalProxied = "1";
    window.fetch(resolved.fullUrl).then(function (r) {
      if (!r.ok) return null;
      return r.blob();
    }).then(function (blob) {
      if (blob) img.src = URL.createObjectURL(blob);
    }).catch(function () {});
  }
  function scanImgs(root) {
    if (!root || typeof root.querySelectorAll !== "function") return;
    if (root.tagName === "IMG") proxyImg(root);
    root.querySelectorAll("img[src]").forEach(proxyImg);
  }
  if (typeof MutationObserver !== "undefined") {
    var mo = new MutationObserver(function (mutations) {
      mutations.forEach(function (m) {
        if (m.type === "attributes" && m.target.tagName === "IMG") {
          if (m.attributeName === "src" && !String(m.target.getAttribute("src") || "").startsWith("blob:")) {
            delete m.target.dataset.portalProxied;
            proxyImg(m.target);
          }
        }
        m.addedNodes.forEach(scanImgs);
      });
    });
    if (document.documentElement) {
      mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
    }
  }
  document.addEventListener("DOMContentLoaded", function () { scanImgs(document); });

  // ---- Parent -> iframe message router ----
  window.addEventListener("message", function (ev) {
    var data = ev.data;
    if (!data || typeof data !== "object" || data.__portalBridge !== 1) return;
    if (data.type === "fetch:res") {
      var entry = pendingFetch.get(data.id);
      if (entry) {
        pendingFetch.delete(data.id);
        entry.resolve(data);
      }
      return;
    }
    if (data.type === "sse:event") {
      var es = activeSse.get(data.id);
      if (!es) return;
      var payload = data.event || {};
      if (payload.kind === "open") {
        es.readyState = 1;
        es._dispatch("open", { type: "open" });
      } else if (payload.kind === "event") {
        var evName = payload.event || "message";
        es._dispatch(evName, {
          type: evName,
          data: payload.data || "",
          lastEventId: payload.id || "",
          origin: VIRTUAL_ORIGIN
        });
      } else if (payload.kind === "error") {
        es._dispatch("error", { type: "error" });
      } else if (payload.kind === "closed") {
        es.readyState = 2;
        activeSse.delete(data.id);
        es._dispatch("error", { type: "error" });
      }
      return;
    }
    if (data.type === "ws:event") {
      var ws = activeWs.get(data.id);
      if (!ws) return;
      var w = data.event || {};
      if (w.kind === "open") {
        ws.readyState = 1;
        ws.protocol = w.protocol || "";
        ws._dispatch("open", { type: "open" });
      } else if (w.kind === "message") {
        var msgData;
        if (w.isBinary) {
          var bytes = base64ToUint8(w.data || "");
          msgData = ws.binaryType === "arraybuffer" ? bytes.buffer : new Blob([bytes]);
        } else {
          msgData = w.data || "";
        }
        ws._dispatch("message", { type: "message", data: msgData, origin: VIRTUAL_ORIGIN });
      } else if (w.kind === "error") {
        ws._dispatch("error", { type: "error" });
      } else if (w.kind === "close") {
        ws.readyState = 3;
        activeWs.delete(data.id);
        ws._dispatch("close", {
          type: "close",
          code: w.code || 1000,
          reason: w.reason || "",
          wasClean: (w.code || 1000) === 1000
        });
      }
    }
  });
})();`;
}

export class PortalWebViewerService {
  readonly #isBlockedPort: (port: number) => boolean;
  readonly #activeWs = new Map<string, WebSocket>();
  readonly #activeSseAbort = new Set<AbortController>();
  #stopped = false;

  constructor(options: WebViewerServiceOptions) {
    this.#isBlockedPort = options.isBlockedPort;
  }

  stop(): void {
    this.#stopped = true;
    for (const ctrl of this.#activeSseAbort) {
      ctrl.abort();
    }
    this.#activeSseAbort.clear();
    for (const ws of this.#activeWs.values()) {
      safeCloseWebSocket(ws, 1001, "Portal plugin stopped");
    }
    this.#activeWs.clear();
  }

  async openPage(rawPort: number, rawPath?: string): Promise<WebPageSnapshot> {
    const startMs = Date.now();
    validateSafePort(rawPort, this.#isBlockedPort);
    let currentPath = validateLoopbackPath(rawPath);
    let res: LoopbackResponse | null = null;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      res = await this.#fetchLoopback({
        port: rawPort,
        path: currentPath,
        method: "GET",
        headers: {
          Accept: "text/html,application/xhtml+xml,application/json,text/plain,*/*;q=0.8",
        },
        maxBytes: MAX_HTML_BYTES,
        timeoutMs: PAGE_TIMEOUT_MS,
      });

      if (isRedirectStatus(res.status)) {
        const location = firstHeader(res.headers, "location");
        if (!location) break;
        const resolved = resolveVirtualBridgeUrl(
          location,
          `http://127.0.0.1:${rawPort}${currentPath}`,
          rawPort,
        );
        if (!resolved || !resolved.isLocal) break;
        currentPath = validateLoopbackPath(resolved.pathWithQuery);
        continue;
      }
      break;
    }

    if (!res) {
      throw new Error(`No response from 127.0.0.1:${rawPort}${currentPath}`);
    }

    const origin = `http://127.0.0.1:${rawPort}`;
    const virtualUrl = `${origin}${currentPath}`;
    const rawContentType = firstHeader(res.headers, "content-type") ?? "";
    const mime = normalizeMime(rawContentType, currentPath);
    const bridgeScript = `<script>${buildVirtualBrowserBridgeScript({
      port: rawPort,
      path: currentPath,
      origin,
      virtualUrl,
    })}<${"/script"}>`;

    if (mime.startsWith("image/")) {
      const b64 = res.body.toString("base64");
      const title = `127.0.0.1:${rawPort}${currentPath}`;
      const html = `<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>${bridgeScript}<style>body{margin:0;background:#0d1117;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:16px;box-sizing:border-box}img{max-width:100%;max-height:92vh;border-radius:6px;background:#161b22}</style></head><body><img src="data:${mime};base64,${b64}" alt="${escapeHtml(title)}"></body></html>`;
      return {
        virtualUrl,
        origin,
        port: rawPort,
        path: currentPath,
        status: res.status,
        statusText: res.statusText,
        contentType: rawContentType || mime,
        title,
        html,
        csp: { resourceDomains: [], connectDomains: [] },
        latencyMs: Date.now() - startMs,
      };
    }

    const isHtml = mime === "text/html" || mime === "application/xhtml+xml";
    if (!isHtml) {
      const text = res.body.toString("utf8");
      let displayText = text;
      if (mime === "application/json" || mime.endsWith("+json")) {
        try {
          displayText = JSON.stringify(JSON.parse(text), null, 2);
        } catch {
          displayText = text;
        }
      }
      const title = `127.0.0.1:${rawPort}${currentPath}`;
      const html = `<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>${bridgeScript}<style>body{margin:0;background:#0d1117;color:#e6edf3;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;padding:16px;line-height:1.5}pre{margin:0;white-space:pre-wrap;word-break:break-word}</style></head><body><pre>${escapeHtml(displayText)}</pre></body></html>`;
      return {
        virtualUrl,
        origin,
        port: rawPort,
        path: currentPath,
        status: res.status,
        statusText: res.statusText,
        contentType: rawContentType || mime,
        title,
        html,
        csp: { resourceDomains: [], connectDomains: [] },
        latencyMs: Date.now() - startMs,
      };
    }

    const cspSets = {
      resource: new Set<string>(),
      connect: new Set<string>(),
    };
    const recordCsp = (urlStr: string) => {
      const entry = normalizeCspOrigin(urlStr);
      if (!entry) return;
      const targetSet = entry.list === "connect" ? cspSets.connect : cspSets.resource;
      if (targetSet.size < MAX_CSP_DOMAINS) {
        targetSet.add(entry.source);
      }
    };

    let html = res.body.toString("utf8");
    if (html.startsWith("\ufeff")) html = html.slice(1);
    html = html.replace(/^\s*<!doctype[^>]*>/i, "");
    html = html.replace(/<meta\b[^>]*http-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy)[^>]*>/gi, "");

    const title = extractTitle(html, `127.0.0.1:${rawPort}${currentPath}`);
    const budget = { remaining: MAX_INLINE_BUDGET_BYTES };

    const fetchAsset = async (
      rawUrl: string,
      maxBytes: number,
    ): Promise<{ body: Buffer; mime: string; path: string } | null> => {
      if (budget.remaining <= 0) return null;
      const resolved = resolveVirtualBridgeUrl(rawUrl, virtualUrl, rawPort);
      if (!resolved) return null;
      if (!resolved.isLocal) {
        recordCsp(resolved.fullUrl);
        return null;
      }
      try {
        const assetPath = validateLoopbackPath(resolved.pathWithQuery);
        const cap = Math.min(maxBytes, budget.remaining);
        const asset = await this.#fetchLoopback({
          port: rawPort,
          path: assetPath,
          method: "GET",
          headers: {},
          maxBytes: cap,
          timeoutMs: ASSET_TIMEOUT_MS,
        });
        if (asset.status < 200 || asset.status >= 300 || asset.truncated) return null;
        budget.remaining -= asset.body.byteLength;
        return {
          body: asset.body,
          mime: normalizeMime(firstHeader(asset.headers, "content-type"), assetPath),
          path: assetPath,
        };
      } catch {
        return null;
      }
    };

    const inlineCssUrls = async (cssText: string, cssPath: string): Promise<string> => {
      const cssBaseUrl = `http://127.0.0.1:${rawPort}${cssPath}`;
      const urlRegex = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)/gi;
      const matches = [...cssText.matchAll(urlRegex)];
      if (matches.length === 0) return cssText;
      const replacements = new Map<string, string>();
      await Promise.all(
        matches.map(async (m) => {
          const full = m[0];
          const rawRef = (m[1] ?? m[2] ?? m[3] ?? "").trim();
          if (!rawRef || /^(?:data|blob|#):/i.test(rawRef) || rawRef.startsWith("#")) return;
          if (replacements.has(full)) return;
          const resolved = resolveVirtualBridgeUrl(rawRef, cssBaseUrl, rawPort);
          if (!resolved) return;
          if (!resolved.isLocal) {
            recordCsp(resolved.fullUrl);
            return;
          }
          const asset = await fetchAsset(resolved.fullUrl, MAX_INLINE_CSS_ASSET_BYTES);
          if (!asset) return;
          replacements.set(full, `url("data:${asset.mime};base64,${asset.body.toString("base64")}")`);
        }),
      );
      return cssText.replace(urlRegex, (full) => replacements.get(full) ?? full);
    };

    const inlineModuleImports = async (
      jsCode: string,
      modulePath: string,
      depth: number,
      seen: Set<string>,
    ): Promise<string> => {
      if (depth <= 0 || budget.remaining <= 0) return jsCode;
      const modBaseUrl = `http://127.0.0.1:${rawPort}${modulePath}`;
      const importRe = /((?:import|export)\s+(?:[\s\S]*?\s+from\s+)?|import\s*\(\s*)(["'])(\.\.?\/[^"']+|\/[^"']+)\2/g;
      const matches = [...jsCode.matchAll(importRe)];
      if (matches.length === 0) return jsCode;
      const replacements = new Map<string, string>();
      await Promise.all(
        matches.map(async (m) => {
          const specifier = m[3];
          if (replacements.has(specifier)) return;
          const resolved = resolveVirtualBridgeUrl(specifier, modBaseUrl, rawPort);
          if (!resolved || !resolved.isLocal || seen.has(resolved.pathWithQuery)) return;
          seen.add(resolved.pathWithQuery);
          const asset = await fetchAsset(resolved.fullUrl, MAX_HTML_BYTES);
          if (!asset) return;
          const subCode = await inlineModuleImports(
            asset.body.toString("utf8"),
            asset.path,
            depth - 1,
            seen,
          );
          const dataUrl = `data:text/javascript;base64,${Buffer.from(subCode, "utf8").toString("base64")}`;
          replacements.set(specifier, dataUrl);
        }),
      );
      return jsCode.replace(importRe, (full, prefix: string, quote: string, spec: string) => {
        const next = replacements.get(spec);
        return next ? `${prefix}${quote}${next}${quote}` : full;
      });
    };

    // Replace <link rel="stylesheet" href="..."> and <link rel="icon" href="...">
    const linkRe = /<link\b([^>]*)>/gi;
    const linkMatches = [...html.matchAll(linkRe)];
    const linkReplacements = await Promise.all(
      linkMatches.map(async (m) => {
        const attrs = m[1];
        const href = extractHtmlAttr(attrs, "href");
        if (!href || /^(?:data|blob):/i.test(href)) return { raw: m[0], next: m[0] };
        if (hasBooleanOrTruthyRel(attrs, "stylesheet")) {
          const asset = await fetchAsset(href, MAX_HTML_BYTES);
          if (!asset) return { raw: m[0], next: m[0] };
          const css = await inlineCssUrls(asset.body.toString("utf8"), asset.path);
          return { raw: m[0], next: `<style>${css.replace(/<\/style/gi, "<\\/style")}</style>` };
        }
        if (hasBooleanOrTruthyRel(attrs, "icon") || hasBooleanOrTruthyRel(attrs, "shortcut")) {
          const asset = await fetchAsset(href, MAX_INLINE_IMAGE_BYTES);
          if (!asset) return { raw: m[0], next: m[0] };
          const dataUrl = `data:${asset.mime};base64,${asset.body.toString("base64")}`;
          return { raw: m[0], next: `<link ${replaceAttr(attrs, "href", dataUrl)}>` };
        }
        const resolved = resolveVirtualBridgeUrl(href, virtualUrl, rawPort);
        if (resolved && !resolved.isLocal) recordCsp(resolved.fullUrl);
        return { raw: m[0], next: m[0] };
      }),
    );
    let linkIdx = 0;
    html = html.replace(linkRe, () => linkReplacements[linkIdx++]?.next ?? "");

    // Replace <img ... src="...">
    const imgRe = /<img\b([^>]*)>/gi;
    const imgMatches = [...html.matchAll(imgRe)];
    const imgReplacements = await Promise.all(
      imgMatches.map(async (m) => {
        const attrs = m[1];
        const src = extractHtmlAttr(attrs, "src");
        if (!src || /^(?:data|blob):/i.test(src)) return m[0];
        const asset = await fetchAsset(src, MAX_INLINE_IMAGE_BYTES);
        if (!asset) return m[0];
        const dataUrl = `data:${asset.mime};base64,${asset.body.toString("base64")}`;
        return `<img ${replaceAttr(attrs, "src", dataUrl)}>`;
      }),
    );
    let imgIdx = 0;
    html = html.replace(imgRe, () => imgReplacements[imgIdx++] ?? "");

    // Replace <script ... src="..."></script>
    const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
    const scriptMatches = [...html.matchAll(scriptRe)];
    const scriptReplacements = await Promise.all(
      scriptMatches.map(async (m) => {
        const attrs = m[1];
        const src = extractHtmlAttr(attrs, "src");
        if (!src || /^(?:data|blob):/i.test(src)) return m[0];
        const asset = await fetchAsset(src, MAX_HTML_BYTES);
        if (!asset) return m[0];
        let code = asset.body.toString("utf8");
        const scriptType = (extractHtmlAttr(attrs, "type") ?? "").toLowerCase();
        if (scriptType === "module") {
          code = await inlineModuleImports(code, asset.path, 2, new Set([asset.path]));
        }
        const cleanedAttrs = stripAttr(attrs, "src").replace(/\bintegrity\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "").trim();
        const openTag = cleanedAttrs ? `<script ${cleanedAttrs}>` : "<script>";
        return `${openTag}/* portal-inlined:${escapeHtml(asset.path)} */\n${escapeClosingScript(code)}<${"/script"}>`;
      }),
    );
    let scriptIdx = 0;
    html = html.replace(scriptRe, () => scriptReplacements[scriptIdx++] ?? "");

    // Inject virtual browser bridge script BEFORE all page scripts.
    if (/<head\b[^>]*>/i.test(html)) {
      html = html.replace(/<head\b[^>]*>/i, (headTag) => `${headTag}\n${bridgeScript}`);
    } else {
      html = `${bridgeScript}\n${html}`;
    }

    const csp: WebPageCsp = {
      resourceDomains: [...cspSets.resource],
      connectDomains: [...cspSets.connect],
    };

    return {
      virtualUrl,
      origin,
      port: rawPort,
      path: currentPath,
      status: res.status,
      statusText: res.statusText,
      contentType: rawContentType || mime,
      title,
      html,
      csp,
      latencyMs: Date.now() - startMs,
    };
  }

  async proxyFetch(input: WebProxyFetchInput): Promise<WebProxyFetchOutput> {
    const startMs = Date.now();
    validateSafePort(input.port, this.#isBlockedPort);
    const path = validateLoopbackPath(input.path);
    const reqHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.headers ?? {})) {
      const lower = k.toLowerCase();
      if (STRIPPED_REQUEST_HEADERS.has(lower)) continue;
      reqHeaders[k] = v;
    }
    const bodyBuf =
      input.bodyBase64 && input.method !== "GET" && input.method !== "HEAD"
        ? Buffer.from(input.bodyBase64, "base64")
        : undefined;

    const res = await this.#fetchLoopback({
      port: input.port,
      path,
      method: input.method,
      headers: reqHeaders,
      body: bodyBuf,
      maxBytes: MAX_PROXY_BODY_BYTES,
      timeoutMs: PROXY_FETCH_TIMEOUT_MS,
    });

    const outHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers)) {
      const lower = k.toLowerCase();
      if (STRIPPED_RESPONSE_HEADERS.has(lower) || v === undefined) continue;
      outHeaders[lower] = Array.isArray(v) ? v.join(", ") : v;
    }

    return {
      status: res.status,
      statusText: res.statusText,
      headers: outHeaders,
      bodyBase64: res.body.toString("base64"),
      truncated: res.truncated,
      latencyMs: Date.now() - startMs,
    };
  }

  subscribeSse(
    port: number,
    rawPath: string,
    push: (event: WebSseEvent) => void,
    signal: AbortSignal,
  ): () => void {
    let cleaned = false;
    const abortCtrl = new AbortController();
    this.#activeSseAbort.add(abortCtrl);
    let activeReq: ReturnType<typeof httpRequest> | null = null;
    let activeRes: IncomingMessage | null = null;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      this.#activeSseAbort.delete(abortCtrl);
      abortCtrl.abort();
      activeRes?.destroy();
      activeReq?.destroy();
    };

    const onParentAbort = () => cleanup();
    if (signal.aborted) {
      cleanup();
      return cleanup;
    }
    signal.addEventListener("abort", onParentAbort, { once: true });

    let safePath: string;
    try {
      validateSafePort(port, this.#isBlockedPort);
      safePath = validateLoopbackPath(rawPath);
    } catch (err) {
      push({ kind: "error", message: err instanceof Error ? err.message : String(err) });
      push({ kind: "closed" });
      cleanup();
      return cleanup;
    }

    const connect = (host: "127.0.0.1" | "::1", allowFallback: boolean) => {
      if (cleaned || this.#stopped) return;
      const req = httpRequest(
        {
          host,
          port,
          path: safePath,
          method: "GET",
          headers: {
            Accept: "text/event-stream",
            "Cache-Control": "no-cache",
            "Accept-Encoding": "identity",
            Host: `127.0.0.1:${port}`,
          },
        },
        (res) => {
          activeRes = res;
          if ((res.statusCode ?? 500) >= 400) {
            push({ kind: "error", message: `SSE HTTP ${res.statusCode ?? 500}` });
            push({ kind: "closed" });
            cleanup();
            return;
          }
          push({ kind: "open" });
          res.setEncoding("utf8");
          let buffer = "";
          let curEvent = "";
          let curData: string[] = [];
          let curId: string | undefined;
          let curRetry: number | undefined;

          const flushEvent = () => {
            if (curData.length === 0 && !curEvent && curId === undefined && curRetry === undefined) {
              return;
            }
            const ev: WebSseEvent = {
              kind: "event",
              event: curEvent || "message",
              data: curData.join("\n"),
              ...(curId !== undefined ? { id: curId } : {}),
              ...(curRetry !== undefined ? { retry: curRetry } : {}),
            };
            curEvent = "";
            curData = [];
            curId = undefined;
            curRetry = undefined;
            if (!cleaned) push(ev);
          };

          res.on("data", (chunk: string) => {
            if (cleaned) return;
            buffer += chunk;
            if (buffer.length > MAX_SSE_BUFFER_CHARS) {
              push({ kind: "error", message: "SSE frame exceeded buffer limit" });
              cleanup();
              return;
            }
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? "";
            for (const line of lines) {
              if (line === "") {
                flushEvent();
                continue;
              }
              if (line.startsWith(":")) continue;
              const colonIdx = line.indexOf(":");
              const field = colonIdx >= 0 ? line.slice(0, colonIdx) : line;
              let value = colonIdx >= 0 ? line.slice(colonIdx + 1) : "";
              if (value.startsWith(" ")) value = value.slice(1);
              if (field === "event") curEvent = value;
              else if (field === "data") curData.push(value);
              else if (field === "id") curId = value;
              else if (field === "retry") {
                const n = Number(value);
                if (Number.isInteger(n) && n >= 0) curRetry = n;
              }
            }
          });

          res.on("end", () => {
            if (!cleaned) {
              flushEvent();
              push({ kind: "closed" });
              cleanup();
            }
          });
          res.on("error", (err) => {
            if (!cleaned) {
              push({ kind: "error", message: err.message });
              push({ kind: "closed" });
              cleanup();
            }
          });
        },
      );
      activeReq = req;
      req.on("error", (err) => {
        if (cleaned) return;
        if (allowFallback && isConnRefusedOrUnavail(err)) {
          connect("::1", false);
          return;
        }
        push({ kind: "error", message: err.message });
        push({ kind: "closed" });
        cleanup();
      });
      req.end();
    };

    connect("127.0.0.1", true);
    return () => {
      signal.removeEventListener("abort", onParentAbort);
      cleanup();
    };
  }

  subscribeWs(
    input: { sessionId: string; port: number; path: string; protocols: string[] },
    push: (event: WebWsServerEvent) => void,
    signal: AbortSignal,
  ): () => void {
    let cleaned = false;
    let currentWs: WebSocket | null = null;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (this.#activeWs.get(input.sessionId) === currentWs) {
        this.#activeWs.delete(input.sessionId);
      }
      if (currentWs) {
        safeCloseWebSocket(currentWs, 1000, "closed");
        currentWs = null;
      }
    };

    const onParentAbort = () => cleanup();
    if (signal.aborted) {
      cleanup();
      return cleanup;
    }
    signal.addEventListener("abort", onParentAbort, { once: true });

    let safePath: string;
    try {
      validateSafePort(input.port, this.#isBlockedPort);
      safePath = validateLoopbackPath(input.path);
      if (this.#activeWs.size >= MAX_WS_SESSIONS) {
        throw new Error("Maximum active WebSocket sessions reached.");
      }
    } catch (err) {
      push({ kind: "error", message: err instanceof Error ? err.message : String(err) });
      push({ kind: "close", code: 1008, reason: "Rejected" });
      cleanup();
      return cleanup;
    }

    // Tear down any stale session sharing the same ID.
    const existing = this.#activeWs.get(input.sessionId);
    if (existing) {
      safeCloseWebSocket(existing, 1000, "replaced");
      this.#activeWs.delete(input.sessionId);
    }

    const connect = (host: "127.0.0.1" | "::1", allowFallback: boolean) => {
      if (cleaned || this.#stopped) return;
      const hostFormatted = host === "::1" ? `[::1]` : host;
      const url = `ws://${hostFormatted}:${input.port}${safePath}`;
      const ws = new WebSocket(url, input.protocols.length > 0 ? input.protocols : undefined, {
        perMessageDeflate: false,
        maxPayload: 16 * 1024 * 1024,
        handshakeTimeout: 5_000,
        headers: {
          Host: `127.0.0.1:${input.port}`,
          Origin: `http://127.0.0.1:${input.port}`,
        },
      });
      currentWs = ws;
      this.#activeWs.set(input.sessionId, ws);

      let opened = false;
      ws.on("open", () => {
        opened = true;
        if (cleaned) {
          safeCloseWebSocket(ws, 1000, "closed");
          return;
        }
        push({ kind: "open", protocol: ws.protocol || "" });
      });

      ws.on("message", (data, isBinary) => {
        if (cleaned) return;
        if (isBinary) {
          const bytes = rawDataToUint8Array(data);
          push({
            kind: "message",
            isBinary: true,
            data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
          });
        } else {
          const text = Array.isArray(data)
            ? Buffer.concat(data).toString("utf8")
            : Buffer.isBuffer(data)
              ? data.toString("utf8")
              : Buffer.from(data).toString("utf8");
          push({ kind: "message", isBinary: false, data: text });
        }
      });

      ws.on("error", (err) => {
        if (cleaned) return;
        if (!opened && allowFallback && isConnRefusedOrUnavail(err)) {
          this.#activeWs.delete(input.sessionId);
          connect("::1", false);
          return;
        }
        push({ kind: "error", message: err.message });
      });

      ws.on("close", (code, reason) => {
        if (this.#activeWs.get(input.sessionId) === ws) {
          this.#activeWs.delete(input.sessionId);
        }
        if (!cleaned) {
          if (!opened && allowFallback && code === 1006) {
            return;
          }
          push({ kind: "close", code, reason: reason.toString("utf8") });
          cleaned = true;
          signal.removeEventListener("abort", onParentAbort);
        }
      });
    };

    connect("127.0.0.1", true);
    return () => {
      signal.removeEventListener("abort", onParentAbort);
      cleanup();
    };
  }

  sendWs(input: WebWsSendInput): boolean {
    const ws = this.#activeWs.get(input.sessionId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      if (input.isBinary) {
        ws.send(Buffer.from(input.data, "base64"), { binary: true });
      } else {
        ws.send(input.data, { binary: false });
      }
      return true;
    } catch {
      return false;
    }
  }

  closeWs(input: WebWsCloseInput): boolean {
    const ws = this.#activeWs.get(input.sessionId);
    if (!ws) return false;
    this.#activeWs.delete(input.sessionId);
    const code =
      input.code === 1000 || (input.code !== undefined && input.code >= 3000 && input.code <= 4999)
        ? input.code
        : 1000;
    safeCloseWebSocket(ws, code, input.reason ?? "closed");
    return true;
  }

  async #fetchLoopback(opts: {
    port: number;
    path: string;
    method: string;
    headers: Record<string, string>;
    body?: Buffer;
    maxBytes: number;
    timeoutMs: number;
  }): Promise<LoopbackResponse> {
    try {
      return await this.#fetchLoopbackHost("127.0.0.1", opts);
    } catch (err) {
      if (isConnRefusedOrUnavail(err)) {
        return await this.#fetchLoopbackHost("::1", opts);
      }
      throw err;
    }
  }

  #fetchLoopbackHost(
    host: "127.0.0.1" | "::1",
    opts: {
      port: number;
      path: string;
      method: string;
      headers: Record<string, string>;
      body?: Buffer;
      maxBytes: number;
      timeoutMs: number;
    },
  ): Promise<LoopbackResponse> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };

      const reqHeaders: Record<string, string> = {
        ...opts.headers,
        Host: `127.0.0.1:${opts.port}`,
        "Accept-Encoding": "identity",
      };
      if (opts.body && opts.body.byteLength > 0) {
        reqHeaders["Content-Length"] = String(opts.body.byteLength);
      }

      const req = httpRequest(
        {
          host,
          port: opts.port,
          path: opts.path,
          method: opts.method,
          headers: reqHeaders,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          let truncated = false;

          res.on("data", (chunk: Buffer) => {
            if (truncated) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (total + buf.byteLength > opts.maxBytes) {
              const remain = opts.maxBytes - total;
              if (remain > 0) chunks.push(buf.subarray(0, remain));
              total = opts.maxBytes;
              truncated = true;
              res.destroy();
              done(() =>
                resolve({
                  status: res.statusCode ?? 200,
                  statusText: res.statusMessage ?? "",
                  headers: res.headers,
                  body: Buffer.concat(chunks),
                  truncated: true,
                  host,
                }),
              );
              return;
            }
            total += buf.byteLength;
            chunks.push(buf);
          });

          res.on("end", () => {
            const rawBody = Buffer.concat(chunks);
            const enc = firstHeader(res.headers, "content-encoding");
            const body = truncated ? rawBody : decompressBody(rawBody, enc);
            done(() =>
              resolve({
                status: res.statusCode ?? 200,
                statusText: res.statusMessage ?? "",
                headers: res.headers,
                body,
                truncated,
                host,
              }),
            );
          });

          res.on("error", (err) => done(() => reject(err)));
        },
      );

      const timer = setTimeout(() => {
        req.destroy(new Error(`Loopback request timed out (${opts.timeoutMs}ms)`));
      }, opts.timeoutMs);
      timer.unref?.();

      req.on("error", (err) => done(() => reject(err)));

      if (opts.body && opts.body.byteLength > 0) {
        req.write(opts.body);
      }
      req.end();
    });
  }
}
