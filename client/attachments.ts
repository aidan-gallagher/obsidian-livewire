import { uuidv4 } from "lib0/random";

import { isAttachment, MAX_ATTACHMENT_BYTES, UNKNOWN_CALL } from "../src/protocol.ts";
import type { Attachment, AttachmentChange, AttachmentReply } from "../src/protocol.ts";
import { conflictPath } from "./conflict.ts";
import { OutdatedServer } from "./engine.ts";
import { NotSynced } from "./text.ts";

/** What a file looks like from the outside. If neither changed, its content did not either. */
export interface Stat {
	size: number;
	/** Milliseconds since 1970. */
	modified: number;
}

export type Bytes = Uint8Array<ArrayBuffer>;

export interface BinaryFiles {
	/** The files that `isAttachment` accepts. */
	list(): Promise<Map<string, Stat>>;
	/** Null if there is no such file. */
	stat(path: string): Promise<Stat | null>;
	/** Null if there is no such file. */
	read(path: string): Promise<Bytes | null>;
	/** Writes only if the file still looks like `expected` (null: does not exist). Returns whether it did. */
	write(path: string, data: Bytes, expected: Stat | null): Promise<boolean>;
	rename(from: string, to: string): Promise<void>;
	/** Removes the file, keeping it somewhere the user can get it back from. */
	trash(path: string): Promise<void>;
}

/** What a device stores about an attachment between runs. */
export interface AttachmentRecord {
	id: string;
	/** Where it is on this device. */
	path: string;
	/** The version on the server that this device last had, or 0 if none. */
	version: number;
	/** The content of that version. Null if this device never had it. */
	hash: string | null;
	/** What was last read here, so an unchanged file is not read again. */
	seen: (Stat & { hash: string }) | null;
	/** Moved here, and the server has not confirmed it. */
	moved: boolean;
	/** Deleted here, and the server has not confirmed it. */
	deleted: boolean;
}

export interface AttachmentStore {
	list(): Promise<AttachmentRecord[]>;
	set(record: AttachmentRecord): Promise<void>;
	delete(id: string): Promise<void>;
}

export interface AttachmentRemote {
	attachments(): Promise<Attachment[]>;
	setAttachment(change: AttachmentChange): Promise<AttachmentReply>;
	upload(hash: string, data: Bytes): Promise<void>;
	download(hash: string): Promise<Bytes>;
}

export interface AttachmentsOptions {
	files: BinaryFiles;
	store: AttachmentStore;
	remote: AttachmentRemote;
	/** Whether the ignore file covers this path. */
	ignores(path: string): boolean;
	/** Reads the ignore file again. Runs before anything is sent. */
	checkRules(): Promise<void>;
	/** The names of files that someone is waiting to see, which go before others. */
	wanted?: () => Set<string>;
	/** Call it when `left` changed. */
	onProgress?: () => void;
	onError?: (path: string, error: unknown) => void;
}

/** Few at a time, because each is held in memory. */
const PARALLEL_TRANSFERS = 3;
/** As for notes: if at least this many files, and most of them, vanish at once, nobody meant to delete them. */
const SUSPICIOUS_LOSS = 10;
/** Another program may still be writing a file that changed less than this long ago. */
const SETTLE_MS = 500;
const MAX_STEPS = 20;

/**
 * Syncs files whose edits cannot be merged, as a whole. If a file changed on two devices, both versions are kept.
 * Contents are uploaded under their hash, so moving a file, or having it twice, uploads nothing.
 */
export class Attachments {
	private readonly options: AttachmentsOptions;
	/** At most one that is not deleted has any path. */
	private readonly records = new Map<string, AttachmentRecord>();
	/** What the server has, by ID. */
	private readonly remote = new Map<string, Attachment>();
	/** Whether `remote` was filled. Until then, a file that is missing from it may well be on the server. */
	private isListed = false;
	private isStopped = false;
	private readonly queues = new Map<string, Promise<unknown>>();
	/** Syncs that are queued, but have not begun. */
	private readonly planned = new Map<string, Promise<void>>();
	private transfers = 0;
	private readonly waiting: { path: string; start(): void }[] = [];
	/** Files that stay on this device, and why. */
	readonly notSynced = new Map<string, string>();
	/** How many files `syncAll` still has to bring up to date. */
	left = 0;

	constructor(options: AttachmentsOptions) {
		this.options = options;
	}

	/** Call once, before anything else. */
	async start(): Promise<void> {
		for (const record of await this.options.store.list()) this.records.set(record.id, record);
	}

	/** Finishes only what has already begun. Everything else is done after the next start. */
	stop(): void {
		this.isStopped = true;
	}

	/** Resolves once all work that has already started is finished. */
	async settled(): Promise<void> {
		while (this.queues.size > 0) {
			await Promise.all(this.queues.values());
			// Work that follows from it starts a moment later.
			await new Promise((resolve) => setTimeout(resolve));
		}
	}

	/** Call after the ignore file was synced, so this device never sends a file that another device ignores. */
	async syncAll(): Promise<void> {
		const { files, ignores, onProgress, remote } = this.options;
		const listed = await files.list();
		try {
			await remote.attachments().then((attachments) => {
				// At once, because a change that is announced after this has to come on top.
				this.remote.clear();
				for (const attachment of attachments) this.remote.set(attachment.id, attachment);
			});
		} catch (error) {
			if (!(error instanceof Error) || error.message !== UNKNOWN_CALL) throw error;
			if (![...listed.keys()].some((path) => !ignores(path))) return;
			throw new OutdatedServer("Your server is too old for pictures and other files. Update the server to sync them");
		}
		this.isListed = true;
		this.notSynced.clear();
		await this.findChanges(listed);

		const ids = [...new Set([...this.remote.keys(), ...this.records.keys()])].filter((id) => !this.isCurrent(id, listed));
		this.left += ids.length;
		await Promise.all(
			ids.map(async (id) => {
				await this.sync(id);
				this.left--;
				onProgress?.();
			}),
		);
	}

	/** Call when a file was created or changed. */
	async fileChanged(path: string): Promise<void> {
		if (isAttachment(path) && !this.options.ignores(path)) await this.sync((this.recordAt(path) ?? this.add(path)).id);
	}

	async fileRenamed(from: string, to: string): Promise<void> {
		const { ignores } = this.options;
		const record = this.recordAt(from);
		this.notSynced.delete(from);
		if (!record) return await this.fileChanged(to);
		if (!isAttachment(to) || ignores(to) || ignores(from)) {
			// Moving a file to where it does not sync removes it from other devices. Moving it back makes it a new file.
			await Promise.all([this.fileDeleted(from), this.fileChanged(to)]);
			return;
		}
		// The server has a file for this path that did not arrive yet. It arrives once the server gave this one another path.
		const expected = this.recordAt(to);
		record.path = to;
		record.moved = true;
		if (expected) await this.forget(expected);
		await this.sync(record.id);
		if (expected) await this.sync(expected.id);
	}

	async fileDeleted(path: string): Promise<void> {
		const record = this.recordAt(path);
		this.notSynced.delete(path);
		if (!record) return;
		record.deleted = true;
		await this.sync(record.id);
	}

	/** Call when the server announces a change made by another device. */
	async receive(attachment: Attachment): Promise<void> {
		this.learn(attachment);
		await this.sync(attachment.id);
	}

	private learn(attachment: Attachment): void {
		if (attachment.version > (this.remote.get(attachment.id)?.version ?? 0)) this.remote.set(attachment.id, attachment);
	}

	private recordAt(path: string, deleted = false): AttachmentRecord | undefined {
		for (const record of this.records.values()) if (record.path === path && record.deleted === deleted) return record;
		return undefined;
	}

	/** Starts a record for a file here. If the server has one at the same path that is new to this device, it is taken for that one. */
	private add(path: string, seen: AttachmentRecord["seen"] = null, theirs = this.newFiles().get(path)): AttachmentRecord {
		const record = { id: theirs ?? uuidv4(), path, version: 0, hash: null, seen, moved: false, deleted: false };
		this.records.set(record.id, record);
		return record;
	}

	/** The IDs of files that only the server has, by path. */
	private newFiles(): Map<string, string> {
		const files = [...this.remote.values()].filter(({ id, hash }) => hash !== null && !this.records.has(id));
		return new Map(files.map(({ id, path }) => [path, id]));
	}

	private isCurrent(id: string, listed: Map<string, Stat>): boolean {
		const record = this.records.get(id);
		const server = this.remote.get(id);
		if (!record) return server?.hash === null;
		const { deleted, hash, moved, path, seen, version } = record;
		const stat = listed.get(path);
		const isChanged = !stat || !seen || !sameStat(stat, seen) || seen.hash !== hash;
		return !isChanged && !moved && !deleted && server?.version === version && server.path === path;
	}

	/** Finds files that were added, moved or deleted while nothing was watching. */
	private async findChanges(listed: Map<string, Stat>): Promise<void> {
		const { files, ignores } = this.options;
		const paths = () => new Set([...this.records.values()].filter(({ deleted }) => !deleted).map(({ path }) => path));
		const known = paths();
		const added = new Map([...listed].filter(([path]) => !known.has(path) && !ignores(path)));
		const synced = [...this.records.values()].filter(({ deleted, hash }) => !deleted && hash !== null);
		const missing = synced.filter(({ path }) => !listed.has(path));
		const suspicious = missing.length >= SUSPICIOUS_LOSS && missing.length > synced.length / 2;

		for (const record of missing) {
			await this.run(record.id, async () => {
				const isGone = this.records.get(record.id) === record && !record.deleted && !(await files.stat(record.path));
				if (!isGone) return;
				if (ignores(record.path)) return await this.forget(record);
				const to = await this.findMoved(record, added);
				if (to !== undefined) {
					added.delete(to);
					record.path = to;
					record.moved = true;
				} else if (suspicious) {
					Object.assign(record, { version: 0, hash: null, seen: null });
				} else {
					record.deleted = true;
				}
				await this.save(record);
			});
		}
		const [knownNow, theirs] = [paths(), this.newFiles()];
		for (const path of added.keys()) if (!knownNow.has(path)) this.add(path, null, theirs.get(path));
	}

	/** Only reads files with the same size and time, because a move changes neither. */
	private async findMoved({ seen }: AttachmentRecord, added: Map<string, Stat>): Promise<string | undefined> {
		for (const [path, stat] of added) {
			if (!seen || !sameStat(stat, seen) || this.recordAt(path)) continue;
			const data = await this.options.files.read(path);
			if (data && (await hashOf(data)) === seen.hash) return path;
		}
		return undefined;
	}

	/** Brings one file up to date, here and on the server. */
	private sync(id: string): Promise<void> {
		// One that has not begun yet will see the latest change too.
		const planned = this.planned.get(id);
		if (planned) return planned;
		const path = () => this.records.get(id)?.path ?? this.remote.get(id)?.path ?? id;
		const work = this.run(id, async () => {
			this.planned.delete(id);
			for (let steps = 0; await this.step(id); steps++) if (steps === MAX_STEPS) throw new NotSynced("It keeps changing");
		}).then(
			() => void this.notSynced.delete(path()),
			(error: unknown) => {
				if (this.isStopped) return;
				if (error instanceof NotSynced) this.notSynced.set(path(), error.message);
				else this.options.onError?.(path(), error);
			},
		);
		this.planned.set(id, work);
		return work;
	}

	/** Makes the next change that a file needs. Returns whether to look again. */
	private async step(id: string): Promise<boolean> {
		const { files, ignores } = this.options;
		const server = this.remote.get(id);
		const record = this.records.get(id);
		if (this.isStopped) return false;
		if (!this.isListed) {
			if (record) await this.save(record);
			return false;
		}
		const isShared = server !== undefined && server.hash !== null && !ignores(server.path);
		if (!record) {
			if (isShared) await this.welcome(server);
			return isShared;
		}
		if (ignores(record.path)) {
			// Another device moved it to where it does sync, so it is fetched like a new one. What is here stays.
			if (isShared || record.deleted) await this.forget(record);
			return isShared;
		}

		const hash = await this.look(record);
		// Whatever moved or deleted it is about to say so.
		if (hash === undefined) return false;
		if (hash === null && (server?.hash ?? null) === null) {
			await this.forget(record);
			return false;
		}
		const isChanged = hash !== null && hash !== record.hash;

		if (server && server.version !== record.version) {
			if (server.hash === null && !isChanged) {
				await this.forget(record);
				await files.trash(record.path);
				return false;
			}
			if (server.hash === null || server.hash === record.hash || server.hash === hash) {
				// A change here beats a deletion there. Otherwise only its path changed there, or both made the same change.
				Object.assign(record, { version: server.version, hash: server.hash });
				await this.save(record);
			} else if (record.deleted) {
				// A change there beats a deletion here, so it comes back like a new one.
				await this.forget(record);
			} else if (isChanged) {
				await this.keepCopy(record, hash);
			} else {
				await this.fetch(record, server, hash);
			}
			return true;
		}
		if (!server || hash !== record.hash || record.moved) {
			await this.send(record, hash, server?.version ?? 0);
			return true;
		}
		if (server.path !== record.path) {
			await this.place(record, server.path);
			return true;
		}
		await this.save(record);
		return false;
	}

	/** Starts a record for a file that is new to this device, and makes room for it. */
	private async welcome({ id, path }: Attachment): Promise<void> {
		const occupant = this.recordAt(path);
		// Added on both devices at once. It may well be the same file.
		const isNew = occupant?.version === 0 && !this.remote.has(occupant.id);
		if (isNew) await this.forget(occupant);
		else if (occupant) await this.moveAside(occupant);
		this.records.set(id, { id, path, version: 0, hash: null, seen: isNew ? occupant.seen : null, moved: false, deleted: false });
	}

	/** Returns the hash of what is here: null if it was deleted or never fetched, undefined if it is not where it should be. */
	private async look(record: AttachmentRecord): Promise<string | null | undefined> {
		const { files } = this.options;
		const { path, seen } = record;
		if (record.deleted) return null;
		let stat = await files.stat(path);
		if (stat && seen && sameStat(stat, seen)) return seen.hash;
		const age = stat ? Date.now() - stat.modified : 0;
		if (stat && age >= 0 && age < SETTLE_MS) {
			await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
			stat = await files.stat(path);
		}
		if (!stat) return record.hash === null ? null : undefined;
		if (stat.size > MAX_ATTACHMENT_BYTES) throw new NotSynced(`It is larger than ${MAX_ATTACHMENT_BYTES / 1_000_000} MB`);
		const hash = await this.transfer(path, async () => {
			const data = await files.read(path);
			return data ? await hashOf(data) : undefined;
		});
		if (hash !== undefined) record.seen = { ...stat, hash };
		return hash;
	}

	/** Tells the server about a change made here. */
	private async send(record: AttachmentRecord, hash: string | null, version: number): Promise<void> {
		const { checkRules, files, ignores, remote } = this.options;
		const { id, path } = record;
		await checkRules();
		if (ignores(path) || record.path !== path || record.deleted !== (hash === null)) return;
		// The server gives this path to the file only once it knows that the one before it is gone.
		// Waiting cannot go in circles, because a file only ever waits for one that was deleted earlier.
		const before = hash === null ? undefined : this.recordAt(path, true);
		if (before) await this.sync(before.id);
		// Stored first: if the reply is lost, the same file is sent again instead of being made twice.
		await this.save(record);

		const change = { id, version, path, hash };
		let reply = await remote.setAttachment(change);
		if (reply.needsContent && hash !== null) {
			const isSent = await this.transfer(path, async () => {
				await checkRules();
				if (ignores(path)) return false;
				const data = await files.read(path);
				if (!data || (await hashOf(data)) !== hash) return false;
				await remote.upload(hash, data);
				return true;
			});
			if (!isSent) {
				record.seen = null;
				return;
			}
			reply = await remote.setAttachment(change);
		}
		if (reply.attachment) this.learn(reply.attachment);
		if (this.records.get(id) !== record) return;
		if (reply.taken) return await this.giveWay(record, reply.taken);
		if (!reply.saved) return;
		Object.assign(record, { version: reply.attachment!.version, hash });
		if (record.path === path) record.moved = false;
		await this.save(record);
	}

	/** Handles a new file whose path already belongs to `other` on the server. */
	private async giveWay(record: AttachmentRecord, other: Attachment): Promise<void> {
		this.learn(other);
		if (this.records.has(other.id)) {
			// The other one is on this device too. It either left this path, or moves this file aside when it gets here.
			void this.sync(other.id).then(() => {
				const now = this.remote.get(other.id);
				if (now?.path !== other.path || now.hash === null) return this.sync(record.id);
			});
			throw new NotSynced("Another file still has its name on the server");
		}
		// Two devices made the same file. If they differ, a copy of this one is kept.
		await this.forget(record);
		void this.sync(this.add(record.path, record.seen, other.id).id);
	}

	/** Replaces what is here, which has the hash `here`, by what the server has. */
	private async fetch(record: AttachmentRecord, server: Attachment, here: string | null): Promise<void> {
		const { files, remote } = this.options;
		const { path } = record;
		const { id, hash, version } = server;
		await this.transfer(path, async () => {
			if (this.remote.get(id) !== server) return;
			const data = await remote.download(hash!);
			if ((await hashOf(data)) !== hash) throw new Error("The file arrived damaged");
			// If it was moved, changed or deleted here in the meantime, it has to be looked at again.
			if (this.records.get(id) !== record || record.path !== path || record.deleted) return;
			if (!(await files.write(path, data, here === null ? null : record.seen))) return;
			const stat = await files.stat(path);
			Object.assign(record, { version, hash, seen: stat?.size === data.length ? { ...stat, hash } : null });
			await this.save(record);
		});
	}

	/** Puts a file where the server says it belongs. */
	private async place(record: AttachmentRecord, path: string): Promise<void> {
		const { files } = this.options;
		const from = record.path;
		const occupant = this.recordAt(path) ?? ((await files.stat(path)) ? this.add(path) : undefined);
		if (occupant) await this.moveAside(occupant);
		if (record.path !== from || record.deleted) return;
		record.path = path;
		await files.rename(from, path);
		await this.save(record);
	}

	/** Frees a path that another file needs. If the server has a place for this one, syncing it moves it there. */
	private async moveAside(record: AttachmentRecord): Promise<void> {
		const { files } = this.options;
		const from = record.path;
		record.path = conflictPath(from);
		if (await files.stat(from)) await files.rename(from, record.path);
		await this.save(record);
		void this.sync(record.id);
	}

	/** Keeps this device's version as a file of its own, so the server's can take its place. */
	private async keepCopy(record: AttachmentRecord, hash: string): Promise<void> {
		const { files } = this.options;
		const { path } = record;
		const copy = conflictPath(path);
		await this.transfer(path, async () => {
			const data = await files.read(path);
			if (!data || (await hashOf(data)) !== hash) {
				record.seen = null;
				return;
			}
			if (!(await files.write(copy, data, null))) throw new Error(`Cannot keep a copy of ${path}`);
			record.hash = hash;
			await this.save(record);
			void this.fileChanged(copy);
		});
	}

	private async save(record: AttachmentRecord): Promise<void> {
		if (this.records.get(record.id) === record) await this.options.store.set({ ...record });
	}

	/** As if this device never had the file. The file itself stays. */
	private async forget(record: AttachmentRecord): Promise<void> {
		if (this.records.get(record.id) !== record) return;
		this.records.delete(record.id);
		await this.options.store.delete(record.id);
	}

	/** Runs work that holds a whole file in memory, in turn. */
	private async transfer<T>(path: string, work: () => Promise<T>): Promise<T> {
		if (this.transfers === PARALLEL_TRANSFERS) await new Promise<void>((start) => this.waiting.push({ path, start }));
		else this.transfers++;
		try {
			if (this.isStopped) throw new Error("Stopped");
			return await work();
		} finally {
			const next = this.nextTransfer();
			if (next) next.start();
			else this.transfers--;
		}
	}

	private nextTransfer(): { start(): void } | undefined {
		const wanted = this.options.wanted?.();
		const at = wanted?.size ? this.waiting.findIndex(({ path }) => wanted.has(path.slice(path.lastIndexOf("/") + 1))) : -1;
		return this.waiting.splice(Math.max(at, 0), 1)[0];
	}

	/** Work on one file runs in order; different files do not wait for each other. */
	private run<T>(id: string, work: () => Promise<T>): Promise<T> {
		const result = (this.queues.get(id) ?? Promise.resolve()).then(work);
		const settled = result.then(
			() => {},
			() => {},
		);
		this.queues.set(id, settled);
		void settled.then(() => {
			if (this.queues.get(id) === settled) this.queues.delete(id);
		});
		return result;
	}
}

const sameStat = (a: Stat, b: Stat) => a.size === b.size && a.modified === b.modified;

export async function hashOf(data: Bytes): Promise<string> {
	return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
