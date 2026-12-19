# relay

Forwards WebSocket and HTTP connections 1:1 to the targets in relay.json, and sets the headers you give it on the
way. It does not read, log or change what goes through. One Go file, no dependencies. Run it for yourself, next to
the client you use.

## Run it

Download relay for your system from the [latest release](https://github.com/habbolab/relay/releases/latest), unpack it
and start it from that folder; relay.json comes with it. Or build it with [Go](https://go.dev):

```sh
go build
./relay
```

A connection to `/name/rest` goes to the target called name, as `target/rest`. With the relay.json in this
repository, `ws://127.0.0.1:8080/us/websocket` reaches `wss://game-us.habbo.com:30001/websocket`.

## relay.json

| Field | What it does |
|---|---|
| listen | the address to listen on |
| origins | only pages from these origins can connect; `null` is a page opened from disk; leave it out to let any page connect |
| targets | a name for each target, with its url (`wss://`, `ws://`, `https://` or `http://`) and the headers to set |

Add a target for any other server the same way. Start relay with `-config` to read another file.

## HTTPS

A secure page can only open `wss://`, so put the relay behind something that serves HTTPS. The quickest is a
[Cloudflare tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/):

```sh
cloudflared tunnel --url http://127.0.0.1:8080
```

It prints an address like `https://words.trycloudflare.com`. In openclient, set the hotel host under Settings to
`words.trycloudflare.com/{hotel}`. That address changes every time; a named tunnel keeps one for good. Caddy, nginx
or any other server that passes WebSocket upgrades on works as well.

## On Cloudflare

worker.js is the same relay as a [Cloudflare Worker](https://developers.cloudflare.com/workers/), reading the same
relay.json, so it runs without a computer of your own. With [Node](https://nodejs.org) installed:

```sh
npx wrangler deploy worker.js --name relay --compatibility-date 2026-12-01
```

It asks you to log in to Cloudflare the first time and prints an address like `https://relay.you.workers.dev`. In
openclient, set the hotel host to `relay.you.workers.dev/{hotel}`. The listen field does not apply there.
