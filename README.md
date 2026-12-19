# relay

Forwards WebSocket connections to the targets in relay.json and sets the headers you give it on the way. Plain HTTP
requests are forwarded too, so a page on an allowed origin can fetch from a target with CORS.

## Run it locally

With [Deno](https://deno.com):

```sh
deno serve --allow-net --host 127.0.0.1 --port 8080 relay.js
```

A connection to `/name/rest` goes to the target called name, as `target/rest`. With the relay.json in this
repository, `ws://127.0.0.1:8080/us/websocket` reaches `wss://game-us.habbo.com:30001/websocket`.

## Run it on Cloudflare

The same file runs as a [Cloudflare Worker](https://developers.cloudflare.com/workers/), so it needs no computer of
your own. With [Node](https://nodejs.org):

```sh
npx wrangler deploy relay.js --name relay --compatibility-date 2026-12-01
```

It asks you to log in to Cloudflare the first time and prints an address like `https://relay.you.workers.dev`.

## relay.json

| Field | What it does |
|---|---|
| origins | only pages from these origins can connect; leave it out to let any page connect; `null` admits pages opened from disk, but also sandboxed iframes and `data:` pages from any site |
| targets | a name for each target, with its url (`wss://`, `ws://`, `https://` or `http://`) and the headers to set |

Add a target for any other server the same way.

## HTTP

Both runtimes handle plain HTTP the same way. The relay drops `Host`, `Cookie` and hop-by-hop headers, sets the
target headers, and does not follow redirects: a redirect inside the target comes back as a relay path such as
`/name/rest`, any other redirect as the full target address. Responses get CORS headers for the page's origin, lose
upstream CORS headers and `Set-Cookie`, and preflight requests are answered by the relay. An upstream that fails gives
502, one that takes over 10 seconds to answer gives 504. On Deno, gzip and brotli responses arrive decompressed.

## WebSocket

The upgrade request loses `Host`, `Cookie` and hop-by-hop headers other than `Connection` and `Upgrade`, and gets the
target headers. An upstream that fails gives 502, one that takes over 10 seconds to accept gives 504.

On Deno the relay bridges the two sockets itself, takes the subprotocol from upstream and passes on close codes 1000
and 3000 to 4999. A side that falls 8 MB behind is closed. On Cloudflare the upgrade goes straight to the target.

## Tests

```sh
deno test --allow-net
```

## HTTPS

A secure page can only open `wss://`, so a local relay needs something in front that serves HTTPS. The quickest is a
[Cloudflare tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/):

```sh
cloudflared tunnel --url http://127.0.0.1:8080
```

It prints an address like `https://words.trycloudflare.com`. That address changes every time; a named tunnel keeps
one for good. A relay on Cloudflare serves HTTPS already.

## openclient

In openclient, set the hotel host under Settings to the relay address followed by `/{hotel}`, such as
`words.trycloudflare.com/{hotel}` or `relay.you.workers.dev/{hotel}`.
