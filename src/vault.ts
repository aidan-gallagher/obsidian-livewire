import { DurableObject } from "cloudflare:workers";
import { fromBase64, toBase64 } from "lib0/buffer";
import * as Y from "yjs";

import { IGNORE_FILE, isAttachment, isNote, isSyncable, REMOVED, SOCKET_PROTOCOL, TEXT, UNKNOWN_CALL, withSuffix } from "./protocol.ts";
import type {
	Attachment,
	AttachmentChange,
	AttachmentReply,
	Call,
	CallReply,
	Calls,
	ClientMessage,
	Device,
	Feature,
	NoteSummary,
	ServerMessage,
	SyncReply,
	SyncRequest,
} from "./protocol.ts";
import { serverAuth } from "./server.ts";

const COMPACT_EVERY = 100;
/** Edits this long come from programs that rewrite a whole file. A hundred of them would not fit in memory. */
const COMPACT_AT_ONCE = 100_000;
/** Cloudflare limits a row to 2 MB. */
const MAX_ROW = 1_000_000;
/** Until then, a device that edited a deleted note offline can still bring it back with everyone's edits. */
const ERASE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
/** The bucket deletes at most this many files at once. */
const MAX_REMOVED = 1000;
/** Groups edits, because every copy is written whole. */
const COPY_AFTER_MS = 5 * 60_000;
/** Cloudflare limits how much one run may do. */
const MAX_COPIES = 200;
const SEEN_EVERY_MS = 60_000;
/** Devices ping every 20 seconds. One that lost its network without saying so goes quiet, but its socket can stay open for minutes. */
const ONLINE_MS = 45_000;

const FEATURES: Feature[] = ["ignoreFile", "textFiles", "attachments"];

/** What a device said it can handle, when it asked for the list of notes. Nothing until then. */
type Known = Calls["list"]["request"] | null;

/** `deleted` is when that happened, 0 for a note that exists, or 1 from before the time was kept. An erased note has no path. */
type NoteRow = { id: string; path: string; version: number; deleted: number };
/** `copied` is where its copy is, or null if it has none. */
type CopyRow = { id: string; path: string; version: number; copied: string | null };
type AttachmentRow = { id: string; path: string; version: number; hash: string | null };

/** One vault: its notes and the devices that may open it. Callers have to check a device's token first. */
export class Vault extends DurableObject<Cloudflare.Env> {
	/** Resolves once the bucket has removed what it was last asked to. */
	private removal: Promise<unknown> = Promise.resolve();
	/** Whether an alarm is set. */
	private isCopyPlanned = false;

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
			CREATE TABLE IF NOT EXISTS attachments (
				id TEXT PRIMARY KEY, path TEXT NOT NULL, version INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, hash TEXT
			);
			CREATE UNIQUE INDEX IF NOT EXISTS attachment_paths ON attachments (path) WHERE deleted = 0;
			CREATE TABLE IF NOT EXISTS contents (hash TEXT PRIMARY KEY, used INTEGER NOT NULL);
			CREATE TABLE IF NOT EXISTS copies (id TEXT PRIMARY KEY, path TEXT NOT NULL, version INTEGER NOT NULL);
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

	/** Returns false if the device was removed. Call before the device stores content or asks for it. */
	async hasDevice(device: string): Promise<boolean> {
		// Content that is uploaded again must not be caught by a removal that is still running.
		await this.removal;
		return this.see(device);
	}

	/** Notes that the bucket has this content. */
	addContent(hash: string): void {
		this.ctx.storage.sql.exec("INSERT INTO contents VALUES (?, ?) ON CONFLICT (hash) DO UPDATE SET used = excluded.used", hash, Date.now());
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
				case "attachments":
					return { result: this.attachments() };
				case "setAttachment":
					return { result: this.setAttachment(call.request, sender) };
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
		this.planCopy();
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
		if (!deleted && this.noteAt(path, id)) path = freePath(path, (candidate) => this.noteAt(candidate) !== undefined);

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
			this.planCopy();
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

	/** Includes deleted ones, and erases the names of old ones, as `list` does. */
	private attachments(): Attachment[] {
		const { sql } = this.ctx.storage;
		sql.exec("UPDATE attachments SET path = '' WHERE deleted BETWEEN 1 AND ? AND path != ''", Date.now() - ERASE_AFTER_MS);
		this.removeOldContents();
		return [...sql.exec<AttachmentRow>("SELECT id, path, version, hash FROM attachments")];
	}

	/** Removes contents that no file has had for a while. Until then, a device that was offline can still use them. */
	private removeOldContents(): void {
		// Forgotten first. If this is interrupted, some content stays in the bucket for good, but none is missing that should be there.
		const removed = this.ctx.storage.sql.exec<{ hash: string }>(
			`DELETE FROM contents WHERE hash IN (
				SELECT hash FROM contents WHERE used <= ? AND hash NOT IN (SELECT hash FROM attachments WHERE hash IS NOT NULL) LIMIT ?
			) RETURNING hash`,
			Date.now() - ERASE_AFTER_MS,
			MAX_REMOVED,
		);
		const keys = [...removed].map(({ hash }) => contentKey(this.ctx.id.name!, hash));
		if (keys.length === 0) return;
		this.removal = Promise.all([this.removal, this.env.FILES.delete(keys)]).catch((error: unknown) => console.error(error));
	}

	private setAttachment(change: AttachmentChange, sender?: WebSocket): AttachmentReply {
		const { sql } = this.ctx.storage;
		const { id, hash } = change;
		if (!/^[\w-]{1,64}$/.test(id)) throw new Error("Invalid file ID");
		if (!isAttachment(change.path)) throw new Error(`Cannot sync path: ${change.path}`);
		if (hash !== null && !isHash(hash)) throw new Error("Invalid hash");

		const at = (path: string) => [...sql.exec<AttachmentRow>("SELECT id, path, version, hash FROM attachments WHERE path = ? AND deleted = 0", path)][0];
		const [current] = sql.exec<AttachmentRow>("SELECT id, path, version, hash FROM attachments WHERE id = ?", id);
		if (change.version !== (current?.version ?? 0)) return { saved: false, attachment: current ?? null };
		if (hash === null && !current) return { saved: true, attachment: null };
		const other = hash === null ? undefined : at(change.path);
		if (other && !current) return { saved: false, attachment: null, taken: other };

		const now = Date.now();
		if (hash !== null) {
			const { rowsWritten } = sql.exec("UPDATE contents SET used = ? WHERE hash = ?", now, hash);
			if (rowsWritten === 0) return { saved: false, attachment: current ?? null, needsContent: true };
		}
		const isFree = !other || other.id === id;
		const path = hash === null ? current!.path : isFree ? change.path : freePath(change.path, (candidate) => at(candidate) !== undefined);
		if (current && path === current.path && hash === current.hash) return { saved: true, attachment: current };

		const attachment = { id, path, version: change.version + 1, hash };
		sql.exec(
			`INSERT INTO attachments (id, path, version, deleted, hash) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET path = excluded.path, version = excluded.version, deleted = excluded.deleted, hash = excluded.hash`,
			id,
			path,
			attachment.version,
			hash === null ? now : 0,
			hash,
		);
		if (current?.hash && current.hash !== hash) sql.exec("UPDATE contents SET used = ? WHERE hash = ?", now, current.hash);
		this.broadcast({ type: "attachment", attachment }, sender, (known) => known?.attachments === true);
		return { saved: true, attachment };
	}

	/** Notes whose copy in the bucket is missing or old, and erased ones that still have a copy. */
	private copiesDue(): CopyRow[] {
		return [
			...this.ctx.storage.sql.exec<CopyRow>(
				`SELECT notes.id, notes.path, notes.version, copies.path AS copied FROM notes LEFT JOIN copies ON copies.id = notes.id
				WHERE (notes.deleted = 0 AND copies.version IS NOT notes.version) OR (notes.path = '' AND copies.id IS NOT NULL) LIMIT ?`,
				MAX_COPIES,
			),
		];
	}

	private planCopy(): void {
		if (this.isCopyPlanned) return;
		this.isCopyPlanned = true;
		this.ctx.waitUntil(
			this.ctx.storage.getAlarm().then(async (time) => {
				if (time === null) await this.ctx.storage.setAlarm(Date.now() + COPY_AFTER_MS);
			}),
		);
	}

	/** Copies changed notes to the bucket as ordinary files, so their owner can get them without Livewire. Nothing reads them back. */
	override async alarm(): Promise<void> {
		const { sql } = this.ctx.storage;
		const { FILES } = this.env;
		const keyOf = (path: string) => `${this.ctx.id.name!}/notes/${path}`;
		this.isCopyPlanned = false;
		const due = this.copiesDue();
		let failed = false;
		for (const { id, path, version, copied } of due) {
			try {
				if (path !== "") await FILES.put(keyOf(path), this.textOf(id), { httpMetadata: { contentType: "text/plain; charset=utf-8" } });
				// Another note may have taken its old place.
				const isTaken = [...sql.exec("SELECT 1 FROM copies WHERE path = ? AND id != ?", copied, id)].length > 0;
				if (copied !== null && copied !== path && !isTaken) await FILES.delete(keyOf(copied));
			} catch (error) {
				failed = true;
				console.error(error);
				continue;
			}
			// A deleted note keeps its copy until it is erased, or until another note takes its place.
			sql.exec("DELETE FROM copies WHERE id = ? OR path = ?", id, path);
			if (path !== "") sql.exec("INSERT INTO copies VALUES (?, ?, ?)", id, path, version);
		}
		if (due.length === MAX_COPIES) await this.ctx.storage.setAlarm(Date.now() + (failed ? COPY_AFTER_MS : 0));
	}

	private textOf(id: string): string {
		const doc = new Y.Doc();
		Y.applyUpdate(doc, this.load(id));
		const text = doc.getText(TEXT).toString();
		doc.destroy();
		return text;
	}

	private noteAt(path: string, except = ""): string | undefined {
		const query = "SELECT id FROM notes WHERE path = ? AND deleted = 0 AND id != ?";
		return [...this.ctx.storage.sql.exec<{ id: string }>(query, path, except)][0]?.id;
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

/** Where the bucket keeps a file's content. */
export const contentKey = (vault: string, hash: string): string => `${vault}/files/${hash}`;

export const isHash = (hash: string): boolean => /^[0-9a-f]{64}$/.test(hash);

function freePath(path: string, isTaken: (path: string) => boolean): string {
	for (let number = 2; ; number++) {
		const candidate = withSuffix(path, String(number));
		if (!isTaken(candidate)) return candidate;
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
