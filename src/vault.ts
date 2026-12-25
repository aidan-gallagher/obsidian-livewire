import { DurableObject } from "cloudflare:workers";
import { fromBase64, toBase64 } from "lib0/buffer";
import * as Y from "yjs";

import { isSyncable, withSuffix } from "./protocol.ts";
import type { ClientMessage, NoteSummary, ServerMessage, SyncReply, SyncRequest } from "./protocol.ts";

const COMPACT_EVERY = 100;

type NoteRow = { id: string; path: string; version: number; deleted: number };

export class Vault extends DurableObject {
	constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
		super(ctx, env);
		ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS notes (
				id TEXT PRIMARY KEY, path TEXT NOT NULL, version INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, state BLOB
			);
			CREATE UNIQUE INDEX IF NOT EXISTS paths ON notes (path) WHERE deleted = 0;
			CREATE TABLE IF NOT EXISTS updates (id TEXT, version INTEGER, data BLOB NOT NULL, PRIMARY KEY (id, version)) WITHOUT ROWID;
		`);
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
	}

	/** Includes deleted notes, so devices that were offline find out. */
	list(): NoteSummary[] {
		const rows = this.ctx.storage.sql.exec<NoteRow>("SELECT id, path, version, deleted FROM notes");
		return [...rows].map((row) => ({ ...row, deleted: row.deleted === 1 }));
	}

	sync(request: SyncRequest, sender?: WebSocket): SyncReply {
		const { id, update } = request;
		if (!/^[\w-]{1,64}$/.test(id)) throw new Error("Invalid note ID");
		if (request.path !== undefined && !isSyncable(request.path)) throw new Error(`Cannot sync path: ${request.path}`);

		const [current] = this.ctx.storage.sql.exec<NoteRow>("SELECT id, path, version, deleted FROM notes WHERE id = ?", id);
		if (!current) {
			if (request.path === undefined) return { version: 0, path: "", deleted: false, update: null };
			const taken = this.noteAt(request.path);
			if (taken) return { version: 0, path: request.path, deleted: false, update: null, taken };
		}

		const before = current ? { ...current, deleted: current.deleted === 1 } : { path: "", version: 0, deleted: false };
		// An edit brings a deleted note back.
		const deleted = request.deleted && request.version === before.version ? true : before.deleted && !update;
		let path = request.path ?? before.path;
		if (!deleted && this.noteAt(path, id)) path = this.freePath(path);

		let { version } = before;
		const onlyText = path === before.path && deleted === before.deleted;
		if (update || !onlyText) {
			version++;
			this.ctx.storage.transactionSync(() => {
				const { sql } = this.ctx.storage;
				sql.exec(
					`INSERT INTO notes (id, path, version, deleted) VALUES (?, ?, ?, ?)
					ON CONFLICT (id) DO UPDATE SET path = excluded.path, version = excluded.version, deleted = excluded.deleted`,
					id,
					path,
					version,
					deleted ? 1 : 0,
				);
				if (update) sql.exec("INSERT INTO updates VALUES (?, ?, ?)", id, version, fromBase64(update));
				if (version % COMPACT_EVERY === 0) this.compact(id);
			});
			this.broadcast({ type: "update", note: id, version, update: onlyText ? update : null }, sender);
		}

		// A device that was up to date is only missing its own edit, so the note does not need loading.
		if (request.version === before.version) return { version, path, deleted, update: null };
		const state = this.load(id);
		return {
			version,
			path,
			deleted,
			update: toBase64(request.vector ? Y.diffUpdate(state, fromBase64(request.vector)) : state),
			vector: toBase64(Y.encodeStateVectorFromUpdate(state)),
		};
	}

	override fetch(): Response {
		const pair = new WebSocketPair();
		this.ctx.acceptWebSocket(pair[1]);
		return new Response(null, { status: 101, webSocket: pair[0] });
	}

	override webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): void {
		const message = JSON.parse(String(data)) as ClientMessage;
		if (message.type === "cursor") {
			this.broadcast(message, socket);
			return;
		}

		let reply: ServerMessage;
		try {
			const result = message.type === "list" ? this.list() : this.sync(message.request, socket);
			reply = { type: "reply", id: message.id, result };
		} catch (error) {
			reply = { type: "reply", id: message.id, error: String(error) };
		}
		socket.send(JSON.stringify(reply));
	}

	private noteAt(path: string, except = ""): string | undefined {
		const query = "SELECT id FROM notes WHERE path = ? AND deleted = 0 AND id != ?";
		return [...this.ctx.storage.sql.exec<{ id: string }>(query, path, except)][0]?.id;
	}

	private freePath(path: string): string {
		for (let number = 2; ; number++) {
			const candidate = withSuffix(path, String(number));
			if (!this.noteAt(candidate)) return candidate;
		}
	}

	private load(id: string): Uint8Array {
		const { sql } = this.ctx.storage;
		const states = sql.exec<{ data: ArrayBuffer | null }>("SELECT state AS data FROM notes WHERE id = ?", id);
		const updates = sql.exec<{ data: ArrayBuffer }>("SELECT data FROM updates WHERE id = ? ORDER BY version", id);
		const parts = [...states, ...updates].flatMap((row) => (row.data ? [new Uint8Array(row.data)] : []));
		return parts.length > 0 ? Y.mergeUpdates(parts) : Y.encodeStateAsUpdate(new Y.Doc());
	}

	/** Folds the stored edits into one state. Going through a Y.Doc also drops the content of deleted text. */
	private compact(id: string): void {
		const doc = new Y.Doc();
		Y.applyUpdate(doc, this.load(id));
		this.ctx.storage.sql.exec("UPDATE notes SET state = ? WHERE id = ?", Y.encodeStateAsUpdate(doc), id);
		this.ctx.storage.sql.exec("DELETE FROM updates WHERE id = ?", id);
		doc.destroy();
	}

	private broadcast(message: ServerMessage, sender?: WebSocket): void {
		const data = JSON.stringify(message);
		for (const socket of this.ctx.getWebSockets()) {
			if (socket !== sender && socket.readyState === WebSocket.OPEN) socket.send(data);
		}
	}
}
