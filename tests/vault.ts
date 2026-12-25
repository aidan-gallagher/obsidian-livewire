import { inject } from "vitest";

import { HttpRemote } from "../client/http.ts";
import { createVault } from "../client/pairing.ts";
import type { Post } from "../client/pairing.ts";
import { Auth } from "../src/auth.ts";
import { API } from "../src/protocol.ts";
import type { Call, CallReply, Connection } from "../src/protocol.ts";
import { SERVER_KEY } from "./server.ts";

export const post: Post = async (url, body) => {
	const response = await fetch(url, { method: "POST", body: JSON.stringify(body) });
	return { status: response.status, text: await response.text() };
};

export async function newVault(): Promise<Connection> {
	return await createVault(post, inject("server"), await new Auth(SERVER_KEY).setupCode(), "First device");
}

export async function call(connection: Connection, call: Call): Promise<{ status: number; reply: CallReply }> {
	const response = await fetch(`${connection.server}${API}/${connection.vault}/call`, {
		method: "POST",
		headers: { Authorization: `Bearer ${connection.token}` },
		body: JSON.stringify(call),
	});
	return { status: response.status, reply: (await response.json()) as CallReply };
}

export async function invite(connection: Connection): Promise<string> {
	const { reply } = await call(connection, { type: "invite", request: undefined });
	return (reply as { result: string }).result;
}

export async function paths(connection: Connection): Promise<string[]> {
	const notes = await new HttpRemote(connection).list();
	return notes.filter((note) => !note.deleted).map((note) => note.path);
}
