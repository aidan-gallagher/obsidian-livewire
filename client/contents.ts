import { API } from "../src/protocol.ts";
import type { Connection } from "../src/protocol.ts";
import type { Bytes } from "./attachments.ts";

/** Long enough for a large file on a slow network. Only matters for one that stopped working without saying so. */
const TIMEOUT_MS = 10 * 60_000;

/** Stores the content of an attachment on the server. Not over the WebSocket, where it would hold up everything behind it. */
export async function upload(connection: Connection, hash: string, data: Bytes): Promise<void> {
	await request(connection, hash, { method: "PUT", body: data });
}

export async function download(connection: Connection, hash: string): Promise<Bytes> {
	return new Uint8Array(await (await request(connection, hash)).arrayBuffer());
}

async function request({ server, vault, token }: Connection, hash: string, init: RequestInit = {}): Promise<Response> {
	const response = await fetch(`${server}${API}/${vault}/files/${hash}`, {
		...init,
		headers: { Authorization: `Bearer ${token}` },
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (response.ok) return response;
	const { error } = (await response.json().catch(() => ({}))) as { error?: string };
	throw new Error(error ?? `The server replied ${response.status}`);
}
