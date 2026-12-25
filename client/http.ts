import type { NoteSummary, SyncReply, SyncRequest } from "../src/protocol.ts";
import type { Remote } from "./engine.ts";

/** Plain web requests, for one-off syncs from places where a WebSocket may not get through. */
export class HttpRemote implements Remote {
	private readonly url: string;

	constructor(server: string, vault: string) {
		this.url = `${server.replace(/\/+$/, "")}/vaults/${vault}`;
	}

	list(): Promise<NoteSummary[]> {
		return this.request("notes");
	}

	sync(request: SyncRequest): Promise<SyncReply> {
		return this.request("sync", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(request),
		});
	}

	private async request<T>(path: string, init?: RequestInit): Promise<T> {
		const response = await fetch(`${this.url}/${path}`, init);
		if (!response.ok) throw new Error(`Server replied ${response.status}: ${await response.text()}`);
		return (await response.json()) as T;
	}
}
