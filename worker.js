import config from "./relay.json";

const schemes = { "ws:": "http:", "wss:": "https:" };

export default {
  fetch(request) {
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
    return fetch(to, { method: request.method, headers, body: request.body });
  },
};
