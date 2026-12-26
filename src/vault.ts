import { DurableObject } from "cloudflare:workers";
import { fromBase64, toBase64 } from "lib0/buffer";
import * as Y from "yjs";

import { IGNORE_FILE, isNote, isSyncable, REMOVED, SOCKET_PROTOCOL, UNKNOWN_CALL, withSuffix } from "./protocol.ts";
import type { Call, CallReply, Calls, ClientMessage, Device, Feature, NoteSummary, ServerMessage, SyncReply, SyncRequest } from "./protocol.ts";
import { serverAuth } from "./server.ts";

const COMPACT_EVERY = 100;
/** Edits this long come from programs that rewrite a whole file. A hundred of them would not fit in memory. */
const COMPACT_AT_ONCE = 100_000;
/** Cloudflare limits a row to 2 MB. */
const MAX_ROW = 1_000_000;
/** Until then, a device that edited a deleted note offline can still bring it back with everyone's edits. */
const ERASE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const SEEN_EVERY_MS = 60_000;
/** Devices ping every 20 seconds. One that lost its network without saying so goes quiet, but its socket can stay open for minutes. */
const ONLINE_MS = 45_000;

const FEATURES: Feature[] = ["ignoreFile", "textFiles"];

/** What a device said it can handle, when it asked for the list of notes. Nothing until then. */
type Known = Calls["list"]["request"] | null;

/** `deleted` is when that happened, 0 for a note that exists, or 1 from before the time was kept. An erased note has no path. */
type NoteRow = { id: string; path: string; version: number; deleted: number };

/** One vault: its notes and the devices that may open it. Callers have to check a device's token first. */
export class Vault extends DurableObject<Cloudflare.Env> {
	constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
		super(ctx, env);
		ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS notes (
				id TEXT PRIMARY KEY, path TEXT NOT NULL, version INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, state BLOB
			);
			CREATE UNIQUE INDEX IF NOT EXISTS paths ON notes (path) WHERE deleted = 0;
			CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, added INTEGER NOT NULL, seen INTEGER NOT NULL);
			CREATE TABLE IF NOT EXISTS used_invites (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
			CREATE TABLE IF NOT EXISTS updates (id TEXT, version INTEGER, data BLOB NOT NULL, PRIMARY KEY (id, version)) WITHOUT ROWID;
			CREATE TABLE IF NOT EXISTS long_updates (
				id TEXT, version INTEGER, part INTEGER, data BLOB NOT NULL, PRIMARY KEY (id, version, part)
			) WITHOUT ROWID;
		`);
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
	}

	addDevice(name: string): string {
		const id = crypto.randomUUID();
		const now = Date.now();
		this.ctx.storage.sql.exec("INSERT INTO devices VALUES (?, ?, ?, ?)", id, name, now, now);
		return id;
	}

	/** Removes a device that has never connected. Returns false if it has. */
	removeUnused(id: string): boolean {
		return this.ctx.storage.sql.exec("DELETE FROM devices WHERE id = ? AND seen = added", id).rowsWritten > 0;
	}

	/** Adds a device by invitation. Returns undefined if the invitation was used before. */
	join(invite: { id: string; expires: number }, name: string): string | undefined {
		const { sql } = this.ctx.storage;
		sql.exec("DELETE FROM used_invites WHERE expires < ?", Date.now());
		const { rowsWritten } = sql.exec("INSERT OR IGNORE INTO used_invites VALUES (?, ?)", invite.id, invite.expires);
		return rowsWritten > 0 ? this.addDevice(name) : undefined;
	}

	/** Returns undefined if the device was removed. */
	async call(device: string, call: Call): Promise<CallReply | undefined> {
		return this.see(device) ? await this.answer(call, device) : undefined;
	}

	/** Opens a live connection for the device in the `Device` header. */
	override fetch(request: Request): Response {
		const device = request.headers.get("Device") ?? "";
		if (!this.see(device, 0)) return new Response("This device was removed", { status: 401 });
		const pair = new WebSocketPair();
		this.ctx.acceptWebSocket(pair[1], [device]);
		return new Response(null, { status: 101, webSocket: pair[0], headers: { "Sec-WebSocket-Protocol": SOCKET_PROTOCOL } });
	}

	override async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
		const message = JSON.parse(String(data)) as ClientMessage;
		if (message.type === "cursor") {
			this.broadcast({ type: "cursor", note: message.note, update: message.update }, socket);
			return;
		}
		const reply: ServerMessage = { type: "reply", id: message.id, reply: await this.answer(message.call, this.ctx.getTags(socket)[0]!, socket) };
		if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(reply));
	}

	override webSocketClose(socket: WebSocket): void {
		this.see(this.ctx.getTags(socket)[0]!, 0);
	}

	private async answer(call: Call, device: string, sender?: WebSocket): Promise<CallReply> {
		try {
			switch (call.type) {
				case "list":
					sender?.serializeAttachment(call.request ?? {});
					return { result: this.list().filter(({ path }) => handles(call.request, path)) };
				case "features":
					return { result: FEATURES };
				case "sync":
					return { result: this.sync(call.request, sender) };
				case "invite":
					return { result: await this.invite(this.ctx.id.name!) };
				case "inviteVault": {
					// The vault starts to exist when a device joins it.
					const vault = crypto.randomUUID();
					return { result: { vault, code: await this.invite(vault) } };
				}
				case "devices":
					return { result: this.devices() };
				case "removeDevice":
					this.removeDevice(call.request);
					return { result: null };
				case "renameDevice":
					this.ctx.storage.sql.exec("UPDATE devices SET name = ? WHERE id = ?", deviceName(call.request), device);
					return { result: null };
				default:
					return { error: UNKNOWN_CALL };
			}
		} catch (error) {
			return { error: String(error) };
		}
	}

	private async invite(vault: string): Promise<string> {
		return await (await serverAuth(this.env, this.ctx.exports)).invite(vault);
	}

	/** Notes that a device is in use. Returns false if it was removed. */
	private see(device: string, everyMs = SEEN_EVERY_MS): boolean {
		const { sql } = this.ctx.storage;
		const [found] = sql.exec<{ added: number; seen: number }>("SELECT added, seen FROM devices WHERE id = ?", device);
		if (!found) return false;
		const now = Math.max(Date.now(), found.added + 1);
		if (found.seen === found.added || now - found.seen >= everyMs) sql.exec("UPDATE devices SET seen = ? WHERE id = ?", now, device);
		return true;
	}

	private devices(): Device[] {
		type Row = { id: string; name: string; added: number; seen: number };
		return [...this.ctx.storage.sql.exec<Row>("SELECT id, name, added, seen FROM devices ORDER BY added")].map((row) => {
			const sockets = this.ctx.getWebSockets(row.id).filter((socket) => socket.readyState === WebSocket.OPEN);
			const pings = sockets.map((socket) => this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0);
			const seen = Math.max(row.seen, ...pings);
			return { ...row, seen, online: sockets.length > 0 && Date.now() - seen < ONLINE_MS };
		});
	}

	private removeDevice(id: string): void {
		this.ctx.storage.sql.exec("DELETE FROM devices WHERE id = ?", id);
		for (const socket of this.ctx.getWebSockets(id)) socket.close(REMOVED, "This device was removed");
	}

	/** Includes deleted notes, so devices that were offline find out. Erases old ones here, because this reads every note anyway. */
	private list(): NoteSummary[] {
		const rows = [...this.ctx.storage.sql.exec<NoteRow>("SELECT id, path, version, deleted FROM notes")];
		return rows.map(({ id, path, version, deleted }) => {
			const old = deleted !== 0 && Date.now() - deleted >= ERASE_AFTER_MS;
			if (old && path !== "") this.erase(id);
			return { id, path: old ? "" : path, version, deleted: deleted !== 0 };
		});
	}

	private sync(request: SyncRequest, sender?: WebSocket): SyncReply {
		const { id, update } = request;
		if (!/^[\w-]{1,64}$/.test(id)) throw new Error("Invalid note ID");
		if (request.path !== undefined && !isSyncable(request.path)) throw new Error(`Cannot sync path: ${request.path}`);

		const [current] = this.ctx.storage.sql.exec<NoteRow>("SELECT id, path, version, deleted FROM notes WHERE id = ?", id);
		if (!current) {
			if (request.path === undefined) return { version: 0, path: "", deleted: false, update: null };
			const taken = this.noteAt(request.path);
			if (taken) return { version: 0, path: request.path, deleted: false, update: null, taken };
		}

		const before = current ? { ...current, deleted: current.deleted !== 0 } : { path: "", version: 0, deleted: false };
		// An edit brings a deleted note back, unless its author deleted it too.
		const deleted = before.deleted ? !update || request.deleted === true : request.deleted === true && request.version === before.version;
		// Only a device's whole copy can bring back a note that was erased. Version 0 makes the device send that.
		const erased = before.deleted && before.path === "";
		if (erased && !deleted && !(request.path && isWhole(request))) return { version: 0, path: "", deleted: false, update: null };

		let path = deleted ? before.path : (request.path ?? before.path);
		if (!deleted && this.noteAt(path, id)) path = this.freePath(path);

		let { version } = before;
		const onlyText = path === before.path && deleted === before.deleted;
		if ((update && !before.deleted) || !onlyText) {
			version++;
			this.ctx.storage.transactionSync(() => {
				const { sql } = this.ctx.storage;
				if (onlyText) {
					// Writes one row fewer than below, at every letter typed.
					sql.exec("UPDATE notes SET version = ? WHERE id = ?", version, id);
				} else {
					sql.exec(
						`INSERT INTO notes (id, path, version, deleted) VALUES (?, ?, ?, ?)
						ON CONFLICT (id) DO UPDATE SET path = excluded.path, version = excluded.version, deleted = excluded.deleted`,
						id,
						path,
						version,
						deleted ? Date.now() : 0,
					);
				}
				const data = update ? fromBase64(update) : new Uint8Array();
				if (data.length > 0) this.store(id, version, data);
				if (version % COMPACT_EVERY === 0 || data.length > COMPACT_AT_ONCE) this.compact(id, version);
			});
			const isIgnoreFile = path === IGNORE_FILE || before.path === IGNORE_FILE;
			this.broadcast(
				isIgnoreFile ? { type: "ignoreFile" } : { type: "update", note: id, version, update: onlyText ? update : null },
				sender,
				(known) => handles(known, path) || (before.path !== "" && handles(known, before.path)),
			);
		}

		// A device that was up to date is only missing its own edit, so the note does not need loading.
		if (deleted || request.version === before.version) return { version, path, deleted, update: null };
		const state = this.load(id);
		return {
			version,
			path,
			deleted,
			update: toBase64(request.vector ? Y.diffUpdate(state, fromBase64(request.vector)) : state),
			vector: toBase64(Y.encodeStateVectorFromUpdate(state)),
		};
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

	private store(id: string, version: number, data: Uint8Array): void {
		const { sql } = this.ctx.storage;
		if (data.length <= MAX_ROW) sql.exec("INSERT INTO updates VALUES (?, ?, ?)", id, version, data);
		else for (let at = 0; at < data.length; at += MAX_ROW) sql.exec("INSERT INTO long_updates VALUES (?, ?, ?, ?)", id, version, at, data.slice(at, at + MAX_ROW));
	}

	private load(id: string): Uint8Array {
		type Row = { version: number; data: ArrayBuffer | null };
		const { sql } = this.ctx.storage;
		const rows = [
			...sql.exec<Row>("SELECT 0 AS version, state AS data FROM notes WHERE id = ?", id),
			...sql.exec<Row>("SELECT version, data FROM updates WHERE id = ? ORDER BY version", id),
		];
		const updates = rows.flatMap(({ data }) => (data ? [new Uint8Array(data)] : []));
		const long = Map.groupBy(sql.exec<Row>("SELECT version, data FROM long_updates WHERE id = ? ORDER BY version, part", id), ({ version }) => version);
		for (const parts of long.values()) updates.push(join(parts.map(({ data }) => new Uint8Array(data!))));
		return updates.length > 0 ? Y.mergeUpdates(updates) : Y.encodeStateAsUpdate(new Y.Doc());
	}

	/** Folds the stored edits into one state. Going through a Y.Doc also drops the content of deleted text. */
	private compact(id: string, version: number): void {
		const doc = new Y.Doc();
		Y.applyUpdate(doc, this.load(id));
		const state = Y.encodeStateAsUpdate(doc);
		doc.destroy();
		this.clear(id);
		if (state.length <= MAX_ROW) this.ctx.storage.sql.exec("UPDATE notes SET state = ? WHERE id = ?", state, id);
		else this.store(id, version, state);
	}

	/** Leaves only the ID and version. */
	private erase(id: string): void {
		this.ctx.storage.sql.exec("UPDATE notes SET path = '' WHERE id = ?", id);
		this.clear(id);
	}

	/** Drops the text. */
	private clear(id: string): void {
		const { sql } = this.ctx.storage;
		sql.exec("UPDATE notes SET state = NULL WHERE id = ?", id);
		sql.exec("DELETE FROM updates WHERE id = ?", id);
		sql.exec("DELETE FROM long_updates WHERE id = ?", id);
	}

	private broadcast(message: ServerMessage, sender?: WebSocket, wants: (known: Known) => boolean = () => true): void {
		const data = JSON.stringify(message);
		for (const socket of this.ctx.getWebSockets()) {
			if (socket === sender || socket.readyState !== WebSocket.OPEN) continue;
			if (wants(socket.deserializeAttachment() as Known)) socket.send(data);
		}
	}
}

function join(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const whole = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
	let at = 0;
	for (const part of parts) {
		whole.set(part, at);
		at += part.length;
	}
	return whole;
}

/** Whether a device can sync the file at this path. An erased file has no path, and concerns every device. */
function handles(known: Known, path: string): boolean {
	if (path === IGNORE_FILE) return known?.ignoreFile === true;
	return path === "" || isNote(path) || known?.textFiles === true;
}

/** Whether a device sent all the text it has, rather than only its latest edits. */
function isWhole({ version, vector, update }: SyncRequest): boolean {
	// The server never confirmed any of it, so the device is still sending everything.
	if (version === 0) return true;
	const sent = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(fromBase64(update!)));
	return [...Y.decodeStateVector(fromBase64(vector))].every(([client, clock]) => (sent.get(client) ?? 0) >= clock);
}

export function deviceName(name: unknown): string {
	return (typeof name === "string" && name.trim().slice(0, 60)) || "Unnamed device";
}
