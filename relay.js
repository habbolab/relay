import config from "./relay.json" with { type: "json" };

const schemes = { "ws:": "http:", "wss:": "https:" };
const sockets = { "http:": "ws:", "https:": "wss:" };

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const [, name = "", ...rest] = url.pathname.split("/");
    const target = Object.hasOwn(config.targets, name) ? config.targets[name] : null;
    if (!target) return new Response("404 page not found\n", { status: 404 });
    if (config.origins?.length && !config.origins.includes(request.headers.get("Origin")))
      return new Response("origin not allowed\n", { status: 403 });

    const to = new URL(target.url);
    to.protocol = schemes[to.protocol] ?? to.protocol;
    to.pathname = `${to.pathname.replace(/\/$/, "")}/${rest.join("/")}`;
    to.search = url.search;
    const headers = new Headers(request.headers);
    for (const [header, value] of Object.entries(target.headers ?? {})) headers.set(header, value);

    if (typeof Deno === "undefined") return fetch(to, { method: request.method, headers, body: request.body });
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") return relay(request, to, target.headers ?? {});
    headers.delete("Host");
    return fetch(to, { method: request.method, headers, body: request.body, redirect: "manual" });
  },
};

async function relay(request, to, headers) {
  to.protocol = sockets[to.protocol];
  const protocols = request.headers.get("Sec-WebSocket-Protocol")?.split(",").map((p) => p.trim()) ?? [];
  const upstream = new WebSocket(to, { protocols, headers });
  upstream.binaryType = "arraybuffer";
  const opened = await new Promise((resolve) => {
    upstream.onopen = () => resolve(true);
    upstream.onerror = () => resolve(false);
  });
  if (!opened) return new Response("bad gateway\n", { status: 502 });

  let upgraded;
  try {
    upgraded = Deno.upgradeWebSocket(request, { protocol: upstream.protocol || undefined });
  } catch {
    upstream.close();
    return new Response("bad request\n", { status: 400 });
  }
  const { socket, response } = upgraded;
  socket.binaryType = "arraybuffer";
  const pending = [];
  socket.onopen = () => pending.splice(0).forEach((data) => socket.send(data));
  upstream.onmessage = ({ data }) => socket.readyState === WebSocket.OPEN ? socket.send(data) : pending.push(data);
  socket.onmessage = ({ data }) => upstream.send(data);
  const close = ({ code, reason }) => {
    const valid = code === 1000 || (code >= 3000 && code < 5000);
    for (const ws of [socket, upstream]) if (ws.readyState < WebSocket.CLOSING) valid ? ws.close(code, reason) : ws.close();
  };
  socket.onclose = socket.onerror = upstream.onclose = upstream.onerror = close;
  return response;
}
