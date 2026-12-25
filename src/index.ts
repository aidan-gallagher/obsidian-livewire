import { Auth, MIN_KEY_LENGTH } from "./auth.ts";
import { homePage, pairPage } from "./pages.ts";
import { API, REMOVED, SOCKET_PROTOCOL } from "./protocol.ts";
import type { Call } from "./protocol.ts";

export { Vault } from "./vault.ts";

const refuse = (error: string) => Response.json({ error }, { status: 401 });

export default {
	async fetch(request, env, ctx) {
		const { pathname } = new URL(request.url);
		const key = env.SERVER_KEY ?? "";
		const hasKey = key.length >= MIN_KEY_LENGTH;
		if (pathname === "/") return homePage(hasKey);
		if (pathname === "/pair") return pairPage();
		if (!hasKey) return Response.json({ error: "This server has no key yet. Open its address in a browser to finish setting it up" }, { status: 503 });

		const auth = new Auth(key);
		if (pathname === API && request.method === "POST") {
			const { code, device } = await readJson(request);
			if (!(await auth.isSetupCode(code))) return refuse("The setup code is wrong");
			const vault = crypto.randomUUID();
			const id = await ctx.exports.Vault.getByName(vault).addDevice(deviceName(device));
			return Response.json({ vault, token: await auth.deviceToken(vault, id) });
		}

		const [vault, action, ...rest] = pathname.slice(API.length + 1).split("/");
		if (!pathname.startsWith(`${API}/`) || !vault || !action || rest.length > 0) return new Response("Not found", { status: 404 });

		if (action === "join" && request.method === "POST") {
			const { code, device } = await readJson(request);
			const invite = await auth.openInvite(vault, code);
			const id = invite && (await ctx.exports.Vault.getByName(vault).join(invite, deviceName(device)));
			if (!id) return refuse("This pairing link was already used or has expired. Make a new one on a device that is connected");
			return Response.json({ vault, token: await auth.deviceToken(vault, id) });
		}

		if (action === "call" && request.method === "POST") {
			const device = await auth.deviceOf(vault, request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "");
			const reply = device && (await ctx.exports.Vault.getByName(vault).call(device, (await readJson(request)) as unknown as Call));
			return reply ? Response.json(reply) : refuse("This device is not connected to the vault");
		}

		if (action === "live") {
			const [protocol, token] = (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(/, */);
			if (request.headers.get("Upgrade") !== "websocket" || protocol !== SOCKET_PROTOCOL) {
				return new Response("Expected a WebSocket", { status: 426 });
			}
			const device = await auth.deviceOf(vault, token ?? "");
			if (!device) return refuseSocket();
			const headers = new Headers(request.headers);
			headers.set("Device", device);
			const response = await ctx.exports.Vault.getByName(vault).fetch(new Request(request, { headers }));
			return response.status === 401 ? refuseSocket() : response;
		}

		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler<Cloudflare.Env>;

/** Anything that is not a JSON object counts as an empty one, which is then refused for what it lacks. */
async function readJson(request: Request): Promise<Record<string, unknown>> {
	const body: unknown = await request.json().catch(() => null);
	return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
}

/** Browsers hide why a WebSocket could not be opened, so it is opened and closed again with a reason. */
function refuseSocket(): Response {
	const pair = new WebSocketPair();
	pair[1].accept();
	pair[1].close(REMOVED, "This device is not connected to the vault");
	return new Response(null, { status: 101, webSocket: pair[0], headers: { "Sec-WebSocket-Protocol": SOCKET_PROTOCOL } });
}

function deviceName(name: unknown): string {
	return (typeof name === "string" && name.trim().slice(0, 60)) || "Unnamed device";
}
