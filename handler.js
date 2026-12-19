export const CONNECT_TIMEOUT = 10_000;
export const MAX_BUFFER = 8 * 1024 * 1024;
const PREFLIGHT_MAX_AGE = 86_400;
const NO_BODY = new Set([101, 204, 205, 304]);
const DECODED = new Set(["gzip", "br"]);
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];
const schemes = { "ws:": "http:", "wss:": "https:" };
const sockets = { "http:": "ws:", "https:": "wss:" };
// Cloudflare Workers have no Deno global and pass WebSocket upgrades through fetch.
const deno = typeof Deno !== "undefined";

const text = (body, status, headers) => new Response(`${body}\n`, { status, headers });

export function locate(config, url) {
  const [, name = "", ...rest] = url.pathname.split("/");
  if (!Object.hasOwn(config.targets, name)) return null;
  const { url: base, headers = {} } = config.targets[name];
  const to = new URL(base);
  to.protocol = schemes[to.protocol] ?? to.protocol;
  const root = to.pathname.replace(/\/$/, "");
  to.pathname = `${root}/${rest.join("/")}`;
  if (!to.pathname.startsWith(`${root}/`)) return null;
  to.search = url.search;
  return { name, to, root: new URL(`${root}/`, to), prefix: `/${name}/`, headers };
}

export const allowed = (config, origin) => !config.origins?.length || config.origins.includes(origin);

export function forwarded(incoming, set, upgrade = false) {
  const headers = new Headers(incoming);
  const listed = headers.get("Connection")?.split(",").map((h) => h.trim().toLowerCase()) ?? [];
  for (const header of [...HOP_BY_HOP, ...listed, "host", "cookie"])
    if (!(upgrade && (header === "connection" || header === "upgrade"))) headers.delete(header);
  for (const [header, value] of Object.entries(set)) headers.set(header, value);
  return headers;
}

function cors(headers, origin) {
  if (!origin) return headers;
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Expose-Headers", "*");
  headers.append("Vary", "Origin");
  return headers;
}

function relocate(location, route, base) {
  if (!location) return location;
  const to = new URL(location, base);
  const { origin, pathname: root } = route.root;
  const inside = to.pathname.startsWith(root) || `${to.pathname}/` === root;
  if (to.origin !== origin || !inside) return to.href;
  return route.prefix + to.pathname.slice(root.length) + to.search + to.hash;
}

function failed(route, method, error) {
  const timedOut = error.name === "AbortError";
  console.error(`relay ${route.name} ${method} ${route.to.pathname}: ${timedOut ? "timeout" : error.message}`);
  return timedOut ? text("gateway timeout", 504) : text("bad gateway", 502);
}

async function connect(to, init, timeout) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeout);
  try {
    return await fetch(to, { ...init, redirect: "manual", signal: abort.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function createRelay(config, { connectTimeout = CONNECT_TIMEOUT, maxBuffer = MAX_BUFFER } = {}) {
  return {
    async fetch(request) {
      const url = new URL(request.url);
      const route = locate(config, url);
      if (!route) return text("404 page not found", 404);
      const origin = request.headers.get("Origin");
      if (!allowed(config, origin)) return text("origin not allowed", 403);

      if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
        if (deno) return bridge(request, route, { connectTimeout, maxBuffer });
        try {
          return await connect(route.to, { method: request.method, headers: forwarded(request.headers, route.headers, true) }, connectTimeout);
        } catch (error) {
          return failed(route, request.method, error);
        }
      }

      if (request.method === "OPTIONS" && request.headers.has("Access-Control-Request-Method")) {
        const headers = cors(new Headers({ "Access-Control-Max-Age": `${PREFLIGHT_MAX_AGE}` }), origin);
        headers.set("Access-Control-Allow-Methods", request.headers.get("Access-Control-Request-Method"));
        const asked = request.headers.get("Access-Control-Request-Headers");
        if (asked) headers.set("Access-Control-Allow-Headers", asked);
        return new Response(null, { status: 204, headers });
      }

      const body = request.method === "GET" || request.method === "HEAD" ? undefined : request.body;
      const incoming = new Headers(request.headers);
      if (deno) incoming.delete("accept-encoding");
      let upstream;
      try {
        upstream = await connect(route.to, { method: request.method, headers: forwarded(incoming, route.headers), body }, connectTimeout);
      } catch (error) {
        return failed(route, request.method, error);
      }
      const headers = new Headers(upstream.headers);
      if (deno && DECODED.has(headers.get("content-encoding")?.toLowerCase())) {
        headers.delete("content-encoding");
        headers.delete("content-length");
      }
      for (const header of [...headers.keys()]) if (header.startsWith("access-control-")) headers.delete(header);
      headers.delete("set-cookie");
      if (headers.has("location")) headers.set("location", relocate(headers.get("location"), route, route.to));
      return new Response(NO_BODY.has(upstream.status) ? null : upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: cors(headers, origin) });
    },
  };
}

function handshake(request) {
  return request.method === "GET" && request.headers.get("Sec-WebSocket-Version") === "13" && !!request.headers.get("Sec-WebSocket-Key");
}

async function bridge(request, route, { connectTimeout, maxBuffer }) {
  if (!handshake(request)) return text("bad request", 400);
  const to = new URL(route.to);
  to.protocol = sockets[to.protocol];
  const protocols = request.headers.get("Sec-WebSocket-Protocol")?.split(",").map((p) => p.trim()).filter(Boolean) ?? [];
  const upstream = new WebSocket(to, { protocols, headers: route.headers });
  upstream.binaryType = "arraybuffer";
  let timer;
  const opened = await new Promise((resolve) => {
    timer = setTimeout(() => resolve("timeout"), connectTimeout);
    upstream.onopen = () => resolve("open");
    upstream.onerror = () => resolve("error");
  });
  clearTimeout(timer);
  if (opened !== "open") {
    upstream.onopen = upstream.onerror = null;
    if (upstream.readyState < WebSocket.CLOSING) upstream.close();
    console.error(`relay ${route.name} websocket: ${opened}`);
    return opened === "timeout" ? text("gateway timeout", 504) : text("bad gateway", 502);
  }

  let upgraded;
  try {
    upgraded = Deno.upgradeWebSocket(request, { protocol: upstream.protocol || undefined });
  } catch {
    upstream.close();
    return text("bad request", 400);
  }
  const { socket, response } = upgraded;
  socket.binaryType = "arraybuffer";
  const pending = [];
  let held = 0;
  let ended = false;
  const size = (data) => typeof data === "string" ? data.length * 3 : data.byteLength;
  const close = ({ code, reason } = {}) => {
    ended = true;
    const valid = code === 1000 || (code >= 3000 && code < 5000);
    for (const ws of [socket, upstream]) if (ws.readyState < WebSocket.CLOSING) valid ? ws.close(code, reason) : ws.close();
  };
  const overflow = (side) => {
    console.error(`relay ${route.name} websocket: ${side} buffer over ${maxBuffer} bytes`);
    close();
  };
  socket.onopen = () => {
    if (ended) return socket.close();
    pending.splice(0).forEach((data) => socket.send(data));
    held = 0;
  };
  upstream.onmessage = ({ data }) => {
    if (ended) return;
    if (socket.readyState === WebSocket.OPEN) {
      if (socket.bufferedAmount + size(data) > maxBuffer) return overflow("client");
      return socket.send(data);
    }
    if ((held += size(data)) > maxBuffer) return overflow("client");
    pending.push(data);
  };
  socket.onmessage = ({ data }) => {
    if (ended) return;
    if (upstream.bufferedAmount + size(data) > maxBuffer) return overflow("upstream");
    upstream.send(data);
  };
  socket.onclose = socket.onerror = upstream.onclose = upstream.onerror = close;
  return response;
}
