import type { SyncRequest } from "./protocol.ts";

export { Vault } from "./vault.ts";

export default {
	async fetch(request, _env, ctx) {
		const match = /^\/vaults\/([\w-]{1,64})\/(live|notes|sync)$/.exec(new URL(request.url).pathname);
		if (!match) return new Response("Not found", { status: 404 });

		const vault = ctx.exports.Vault.getByName(match[1]!);
		switch (match[2]) {
			case "live":
				if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
				return vault.fetch(request);
			case "notes":
				return Response.json(await vault.list());
			default:
				if (request.method !== "POST") return new Response("Expected POST", { status: 405 });
				return Response.json(await vault.sync(await request.json<SyncRequest>()));
		}
	},
} satisfies ExportedHandler;
