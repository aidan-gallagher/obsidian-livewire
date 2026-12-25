import { API } from "../src/protocol.ts";
import type { Call, CallReply, Connection, NoteSummary, SyncReply, SyncRequest } from "../src/protocol.ts";
import type { Remote } from "./engine.ts";

/** Plain web requests, for one-off syncs from places where a WebSocket may not get through. */
export class HttpRemote implements Remote {
	private readonly connection: Connection;

	constructor(connection: Connection) {
		this.connection = connection;
	}

	async list(): Promise<NoteSummary[]> {
		return (await this.call({ type: "list", request: undefined })) as NoteSummary[];
	}

	async sync(request: SyncRequest): Promise<SyncReply> {
		return (await this.call({ type: "sync", request })) as SyncReply;
	}

	private async call(call: Call): Promise<unknown> {
		const { server, vault, token } = this.connection;
		const response = await fetch(`${server}${API}/${vault}/call`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify(call),
		});
		const reply = (await response.json().catch(() => ({ error: `The server replied ${response.status}` }))) as CallReply;
		if ("error" in reply) throw new Error(reply.error);
		return reply.result;
	}
}
