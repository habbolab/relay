import assert from "node:assert/strict";
import { allowed, createRelay, forwarded, locate } from "./handler.js";
import relay from "./relay.js";
import config from "./relay.json" with { type: "json" };

const ORIGIN = "https://habbolab.github.io";
const UPSTREAM_ORIGIN = "https://www.habbo.com";
const TIMEOUT = 200;
const SLOW = 3 * TIMEOUT;
const SMALL_BUFFER = 16;
const LARGE_BUFFER = 1024 * 1024;
const FRAME = 60_000;
const CLOSE_FRAME = 0x88;
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC11B5B";
const KEY = "dGhlIHNhbXBsZSBub25jZQ==";
const PLAIN = "x".repeat(5000);
const GZIPPED = new Uint8Array(await new Response(new Blob([PLAIN]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());

function serve(handler) {
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, handler);
  return { server, url: `http://127.0.0.1:${server.addr.port}` };
}

function setup(targets, options) {
  const relayed = serve(createRelay({ origins: [ORIGIN, "null"], targets }, options).fetch);
  return relayed;
}

function echo() {
  const seen = [];
  const upstream = serve((request) => {
    seen.push({ method: request.method, url: request.url, headers: new Headers(request.headers) });
    const url = new URL(request.url);
    if (request.headers.get("Upgrade") === "websocket") {
      const { socket, response } = Deno.upgradeWebSocket(request, { protocol: request.headers.get("Sec-WebSocket-Protocol")?.split(",")[0].trim() });
      socket.onmessage = ({ data }) => data === "close" ? socket.close(4001, "bye") : socket.send(data);
      return response;
    }
    if (url.pathname === "/base/moved") return new Response(null, { status: 302, headers: { Location: "/base/there?x=1" } });
    if (url.pathname === "/base/away") return new Response(null, { status: 302, headers: { Location: "https://example.com/" } });
    if (url.pathname === "/base/login") return new Response(null, { status: 302, headers: { Location: "/login" } });
    if (url.pathname === "/base/top") return new Response(null, { status: 302, headers: { Location: "/base?y=2" } });
    if (url.pathname === "/base/gzip") return new Response(GZIPPED, { headers: { "Content-Encoding": "gzip" } });
    if (url.pathname === "/base/slow") return new Promise((done) => setTimeout(() => done(new Response()), SLOW));
    return Response.json({ path: url.pathname + url.search, headers: Object.fromEntries(request.headers), body: request.body ? "body" : null }, {
      headers: { "Access-Control-Allow-Origin": UPSTREAM_ORIGIN, "Set-Cookie": "a=b", "X-Up": "1" },
    });
  });
  return { ...upstream, seen };
}

const opened = (ws) => new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = () => reject(new Error("websocket failed"));
});
const message = (ws) => new Promise((resolve) => ws.onmessage = ({ data }) => resolve(data));
const closed = (ws) => new Promise((resolve) => ws.onclose = resolve);

Deno.test("locate maps names to targets", () => {
  const targets = { us: { url: "wss://game-us.habbo.com:30001" }, sub: { url: "https://h.example/base/" } };
  assert.deepEqual(locate({ targets }, new URL("http://r/us/websocket?a=1")).to.href, "https://game-us.habbo.com:30001/websocket?a=1");
  assert.deepEqual(locate({ targets }, new URL("http://r/us")).to.href, "https://game-us.habbo.com:30001/");
  assert.deepEqual(locate({ targets }, new URL("http://r/sub/a/b")).to.href, "https://h.example/base/a/b");
  assert.deepEqual(locate({ targets }, new URL("http://r/sub/%2e%2e/sub/x")).to.href, "https://h.example/base/x");
  assert.deepEqual(locate({ targets }, { pathname: "/sub/../../x", search: "" }), null);
  for (const path of ["/", "/xx/a", "/__proto__", "/constructor/x", "/toString"]) assert.deepEqual(locate({ targets }, new URL(`http://r${path}`)), null);
});

Deno.test("origin check", () => {
  assert(allowed({}, null));
  assert(allowed({ origins: [] }, "https://any.example"));
  assert(allowed(config, ORIGIN));
  assert(allowed(config, "null"));
  assert(!allowed(config, null));
  assert(!allowed(config, "https://evil.example"));
});

Deno.test("forwarded drops hop-by-hop and sets target headers", () => {
  const incoming = new Headers({ Host: "relay", Cookie: "c=1", Connection: "keep-alive, X-Drop", "X-Drop": "1", "Keep-Alive": "5", Upgrade: "websocket", Origin: ORIGIN, "X-Keep": "1" });
  const headers = forwarded(incoming, { Origin: UPSTREAM_ORIGIN });
  assert.deepEqual([...headers.keys()].sort(), ["origin", "x-keep"]);
  assert.deepEqual(headers.get("Origin"), UPSTREAM_ORIGIN);
  const upgrade = forwarded(incoming, {}, true);
  assert.deepEqual(upgrade.get("Upgrade"), "websocket");
  assert(upgrade.has("Connection"));
});

Deno.test("relay.js serves relay.json", async () => {
  assert.deepEqual((await relay.fetch(new Request("http://r/nowhere"))).status, 404);
  assert.deepEqual((await relay.fetch(new Request("http://r/us/x", { headers: { Origin: "https://evil.example" } }))).status, 403);
});

Deno.test("http path", async () => {
  const upstream = echo();
  const relayed = setup({ t: { url: `${upstream.url}/base`, headers: { Origin: UPSTREAM_ORIGIN } } });
  try {
    let response = await fetch(`${relayed.url}/t/a?q=1`, { headers: { Origin: ORIGIN, Cookie: "c=1", "X-Keep": "1" } });
    const json = await response.json();
    assert.deepEqual(json.path, "/base/a?q=1");
    assert.deepEqual(json.headers.origin, UPSTREAM_ORIGIN);
    assert.deepEqual(json.headers.host, new URL(upstream.url).host);
    assert.deepEqual(json.headers["x-keep"], "1");
    assert.deepEqual(json.headers.cookie, undefined);
    assert.deepEqual(response.headers.get("Access-Control-Allow-Origin"), ORIGIN);
    assert.deepEqual(response.headers.get("Set-Cookie"), null);
    assert.deepEqual(response.headers.get("X-Up"), "1");

    response = await fetch(`${relayed.url}/t/post`, { method: "POST", body: "x", headers: { Origin: ORIGIN } });
    assert.deepEqual((await response.json()).body, "body");

    for (const [path, location] of [["moved", "/t/there?x=1"], ["top", "/t/?y=2"], ["away", "https://example.com/"], ["login", `${upstream.url}/login`]]) {
      response = await fetch(`${relayed.url}/t/${path}`, { headers: { Origin: ORIGIN }, redirect: "manual" });
      await response.body?.cancel();
      assert.deepEqual([response.status, response.headers.get("Location")], [302, location]);
    }

    for (const encoding of ["identity", "gzip, br"]) {
      response = await fetch(`${relayed.url}/t/gzip`, { headers: { Origin: ORIGIN, "Accept-Encoding": encoding } });
      assert.deepEqual(response.headers.get("Content-Encoding"), null);
      assert.deepEqual(await response.text(), PLAIN);
    }

    response = await fetch(`${relayed.url}/t/a`, { method: "OPTIONS", headers: { Origin: ORIGIN, "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "x-a" } });
    await response.body?.cancel();
    assert.deepEqual(response.status, 204);
    assert.deepEqual(response.headers.get("Access-Control-Allow-Origin"), ORIGIN);
    assert.deepEqual(response.headers.get("Access-Control-Allow-Methods"), "PUT");
    assert.deepEqual(response.headers.get("Access-Control-Allow-Headers"), "x-a");
    assert.deepEqual(upstream.seen.filter((r) => r.method === "OPTIONS").length, 0);

    response = await fetch(`${relayed.url}/t/a`, { headers: { Origin: "https://evil.example" } });
    assert.deepEqual([response.status, await response.text()], [403, "origin not allowed\n"]);
    response = await fetch(`${relayed.url}/missing/a`, { headers: { Origin: ORIGIN } });
    assert.deepEqual([response.status, await response.text()], [404, "404 page not found\n"]);
  } finally {
    await relayed.server.shutdown();
    await upstream.server.shutdown();
  }
});

Deno.test("http path reports upstream failures", async () => {
  const dead = serve(() => new Response());
  await dead.server.shutdown();
  const upstream = echo();
  const relayed = setup({ dead: { url: dead.url }, t: { url: `${upstream.url}/base` } }, { connectTimeout: TIMEOUT });
  const error = console.error;
  const logged = [];
  console.error = (line) => logged.push(line);
  try {
    let response = await fetch(`${relayed.url}/dead/x`, { headers: { Origin: ORIGIN } });
    assert.deepEqual([response.status, await response.text()], [502, "bad gateway\n"]);
    response = await fetch(`${relayed.url}/t/slow`, { headers: { Origin: ORIGIN } });
    assert.deepEqual([response.status, await response.text()], [504, "gateway timeout\n"]);
    assert.deepEqual(logged.length, 2);
  } finally {
    console.error = error;
    await relayed.server.shutdown();
    await upstream.server.shutdown();
  }
});

Deno.test("websocket bridge", async () => {
  const upstream = echo();
  const relayed = setup({ t: { url: upstream.url.replace("http:", "ws:") + "/base", headers: { Origin: UPSTREAM_ORIGIN } } });
  const ws = new WebSocket(`${relayed.url.replace("http:", "ws:")}/t/websocket?k=v`, { protocols: ["p1", "p2"], headers: { Origin: ORIGIN } });
  ws.binaryType = "arraybuffer";
  try {
    await opened(ws);
    assert.deepEqual(ws.protocol, "p1");
    const request = upstream.seen.at(-1);
    assert.deepEqual(new URL(request.url).pathname + new URL(request.url).search, "/base/websocket?k=v");
    assert.deepEqual(request.headers.get("Origin"), UPSTREAM_ORIGIN);

    let reply = message(ws);
    ws.send("hello");
    assert.deepEqual(await reply, "hello");
    reply = message(ws);
    ws.send(new Uint8Array([1, 2, 3]));
    assert.deepEqual([...new Uint8Array(await reply)], [1, 2, 3]);

    const done = closed(ws);
    ws.send("close");
    const { code, reason } = await done;
    assert.deepEqual([code, reason], [4001, "bye"]);
  } finally {
    await relayed.server.shutdown();
    await upstream.server.shutdown();
  }
});

function flooding(frames, size, trigger) {
  let done;
  const finished = new Promise((resolve) => done = resolve);
  const upstream = serve((request) => {
    const { socket, response } = Deno.upgradeWebSocket(request);
    const flood = () => { for (let i = 0; i < frames; i++) socket.send(new Uint8Array(size)); };
    if (trigger) socket.onmessage = flood;
    else socket.onopen = flood;
    socket.onclose = done;
    return response;
  });
  return { ...upstream, finished };
}

async function overflowing(upstream, options, client) {
  const relayed = setup({ t: { url: upstream.url.replace("http:", "ws:") } }, options);
  const error = console.error;
  const logged = [];
  console.error = (line) => logged.push(line);
  try {
    await client(relayed.url.replace("http:", "ws:") + "/t/");
    await upstream.finished;
    return logged;
  } finally {
    console.error = error;
    await relayed.server.shutdown();
    await upstream.server.shutdown();
  }
}

Deno.test("websocket bridge closes when a frame overflows the upstream buffer", async () => {
  const upstream = flooding(0, 0, true);
  const logged = await overflowing(upstream, { maxBuffer: SMALL_BUFFER }, async (url) => {
    const ws = new WebSocket(url, { headers: { Origin: ORIGIN } });
    await opened(ws);
    const done = closed(ws);
    ws.send(new Uint8Array(4 * SMALL_BUFFER));
    await done;
  });
  assert.deepEqual(logged, [`relay t websocket: upstream buffer over ${SMALL_BUFFER} bytes`]);
});

function eager(frames, size) {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const finished = (async () => {
    const conn = await listener.accept();
    const buffer = new Uint8Array(4096);
    let head = "";
    while (!head.includes("\r\n\r\n")) head += new TextDecoder().decode(buffer.subarray(0, await conn.read(buffer)));
    const key = head.match(/sec-websocket-key: *(\S+)/i)[1];
    const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(key + GUID));
    const accept = btoa(String.fromCharCode(...new Uint8Array(digest)));
    const reply = `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`;
    const frame = [0x82, size, ...new Uint8Array(size)];
    await conn.write(new Uint8Array([...new TextEncoder().encode(reply), ...Array(frames).fill(frame).flat()]));
    await conn.read(buffer);
    assert.deepEqual(buffer[0], CLOSE_FRAME);
    conn.close();
  })();
  return { url: `http://127.0.0.1:${listener.addr.port}`, finished, server: { shutdown: () => listener.close() } };
}

Deno.test("websocket bridge closes when frames held before the client opens overflow", async () => {
  const upstream = eager(2, SMALL_BUFFER * 3 / 4);
  const logged = await overflowing(upstream, { maxBuffer: SMALL_BUFFER }, async (url) => {
    const ws = new WebSocket(url, { headers: { Origin: ORIGIN } });
    await new Promise((resolve, reject) => {
      ws.onclose = resolve;
      ws.onmessage = () => reject(new Error("held frames were delivered"));
    });
  });
  assert.deepEqual(logged, [`relay t websocket: client buffer over ${SMALL_BUFFER} bytes`]);
});

Deno.test("websocket bridge closes when a client that does not read falls behind", async () => {
  const upstream = flooding(Math.ceil(16 * LARGE_BUFFER / FRAME), FRAME, true);
  const logged = await overflowing(upstream, { maxBuffer: LARGE_BUFFER }, async (url) => {
    const { hostname, port, host, pathname } = new URL(url);
    const conn = await Deno.connect({ hostname, port: Number(port) });
    const handshake = [`GET ${pathname} HTTP/1.1`, `Host: ${host}`, `Origin: ${ORIGIN}`, "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", `Sec-WebSocket-Key: ${KEY}`, "", ""];
    await conn.write(new TextEncoder().encode(handshake.join("\r\n")));
    const buffer = new Uint8Array(FRAME);
    let head = "";
    while (!head.includes("\r\n\r\n")) head += new TextDecoder().decode(buffer.subarray(0, await conn.read(buffer)));
    assert(head.startsWith("HTTP/1.1 101"));
    await conn.write(new Uint8Array([0x81, 0x82, 0, 0, 0, 0, ...new TextEncoder().encode("go")]));
    await upstream.finished;
    for (let n; (n = await conn.read(buffer)) !== null;) if (buffer.subarray(0, n).includes(CLOSE_FRAME)) break;
    conn.close();
  });
  assert.deepEqual(logged, [`relay t websocket: client buffer over ${LARGE_BUFFER} bytes`]);
});

Deno.test("websocket bridge rejects bad requests", async () => {
  const dead = serve(() => new Response());
  await dead.server.shutdown();
  const silent = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const held = [];
  const accepting = (async () => { for await (const conn of silent) held.push(conn); })();
  const relayed = setup({ dead: { url: dead.url.replace("http:", "ws:") }, silent: { url: `ws://127.0.0.1:${silent.addr.port}` } }, { connectTimeout: TIMEOUT });
  const handshake = { Origin: ORIGIN, Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": KEY };
  const error = console.error;
  console.error = () => {};
  try {
    let response = await fetch(`${relayed.url}/dead/x`, { headers: { Origin: ORIGIN, Upgrade: "websocket" } });
    assert.deepEqual([response.status, await response.text()], [400, "bad request\n"]);
    response = await fetch(`${relayed.url}/dead/x`, { headers: handshake });
    assert.deepEqual([response.status, await response.text()], [502, "bad gateway\n"]);
    response = await fetch(`${relayed.url}/silent/x`, { headers: handshake });
    assert.deepEqual([response.status, await response.text()], [504, "gateway timeout\n"]);

    const ws = new WebSocket(`${relayed.url.replace("http:", "ws:")}/dead/x`, { headers: { Origin: ORIGIN } });
    const failed = await opened(ws).then(() => false, () => true);
    assert(failed);

    const evil = new WebSocket(`${relayed.url.replace("http:", "ws:")}/dead/x`, { headers: { Origin: "https://evil.example" } });
    assert(await opened(evil).then(() => false, () => true));
  } finally {
    console.error = error;
    await relayed.server.shutdown();
    silent.close();
    await accepting.catch(() => {});
    held.forEach((conn) => conn.close());
  }
});
