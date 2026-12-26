import { API } from "../src/protocol.ts";
import type { Attachment, AttachmentChange, AttachmentReply, Call, CallReply, Connection, Feature, NoteSummary, SyncReply, SyncRequest } from "../src/protocol.ts";
import type { AttachmentRemote, Bytes } from "./attachments.ts";
import { download, upload } from "./contents.ts";
import type { Remote } from "./engine.ts";

/** Plain web requests, for one-off syncs from places where a WebSocket may not get through. */
export class HttpRemote implements Remote, AttachmentRemote {
	private readonly connection: Connection;

	constructor(connection: Connection) {
		this.connection = connection;
	}

	async list(): Promise<NoteSummary[]> {
		return (await this.call({ type: "list", request: { ignoreFile: true, textFiles: true, attachments: true } })) as NoteSummary[];
	}

	async features(): Promise<Feature[]> {
		return (await this.call({ type: "features", request: undefined })) as Feature[];
	}

	async sync(request: SyncRequest): Promise<SyncReply> {
		return (await this.call({ type: "sync", request })) as SyncReply;
	}

	async attachments(): Promise<Attachment[]> {
		return (await this.call({ type: "attachments", request: undefined })) as Attachment[];
	}

	async setAttachment(change: AttachmentChange): Promise<AttachmentReply> {
		return (await this.call({ type: "setAttachment", request: change })) as AttachmentReply;
	}

	upload(hash: string, data: Bytes): Promise<void> {
		return upload(this.connection, hash, data);
	}

	download(hash: string): Promise<Bytes> {
		return download(this.connection, hash);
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
