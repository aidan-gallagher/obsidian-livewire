import { fromBase64, toBase64 } from "lib0/buffer";
import { uuidv4 } from "lib0/random";
import * as Y from "yjs";

import { IGNORE_FILE, isNote, isSyncable, UNKNOWN_CALL, withSuffix } from "../src/protocol.ts";
import type { Feature, NoteSummary, SyncReply, SyncRequest } from "../src/protocol.ts";
import { IgnoreRules, joinRules } from "./ignore.ts";
import { Note, REMOTE } from "./note.ts";
import type { NoteRecord } from "./note.ts";
import { NotSynced } from "./text.ts";

export interface Files {
	list(): Promise<string[]>;
	/** Null if there is no such file. Throws `NotSynced` if it cannot be synced as text. */
	read(path: string): Promise<string | null>;
	/** Writes only if the file still holds `expected` (null: does not exist). Returns whether it did. */
	write(path: string, text: string, expected: string | null): Promise<boolean>;
	rename(from: string, to: string): Promise<void>;
	/** Removes the file, keeping it somewhere the user can get it back from. */
	trash(path: string): Promise<void>;
}

/** Keeps records by note ID. */
export interface Store {
	list(): Promise<{ id: string; path: string; deleted: boolean }[]>;
	get(id: string): Promise<NoteRecord | undefined>;
	set(id: string, record: NoteRecord): Promise<void>;
	delete(id: string): Promise<void>;
}

export interface Remote {
	list(): Promise<NoteSummary[]>;
	features(): Promise<Feature[]>;
	sync(request: SyncRequest): Promise<SyncReply>;
}

export interface EngineOptions {
	files: Files;
	store: Store;
	remote: Remote;
	/** The ignore file on this device turned out to have changed. Call `syncAll` to send it, and to sync the notes it no longer covers. */
	onIgnoreFile?: () => void;
	onError?: (path: string, error: unknown) => void;
}

/** What an editor holds at the moment it is attached. */
export interface EditorContent {
	text: string;
	/** The text it last loaded from its file, or last began to save there. */
	saved: string | null;
	/** Whether that save is still running. */
	saving: boolean;
}

const SEND_DELAY_MS = 50;
const PARALLEL_NOTES = 8;
/** If at least this many notes, and most of them, vanish at once, that is a problem with the folder rather than a wish to delete them. */
const SUSPICIOUS_LOSS = 10;

/** Which note is at which path on this device. Changes at once, while the work that follows is queued. */
class Places {
	private readonly ids = new Map<string, string>();
	private readonly paths = new Map<string, string>();

	idAt(path: string): string | undefined {
		return this.ids.get(path);
	}

	pathOf(id: string): string | undefined {
		return this.paths.get(id);
	}

	set(id: string, path: string): void {
		this.remove(id);
		this.ids.set(path, id);
		this.paths.set(id, path);
	}

	remove(id: string): void {
		const path = this.paths.get(id);
		if (path !== undefined && this.ids.get(path) === id) this.ids.delete(path);
		this.paths.delete(id);
	}

	entries(): [id: string, path: string][] {
		return [...this.paths];
	}
}

export class Engine {
	private readonly options: EngineOptions;
	private readonly rules = new IgnoreRules();
	private readonly places = new Places();
	/** IDs given to files here that have no record yet. */
	private readonly fresh = new Set<string>();
	/** Notes deleted here that the server does not know about yet. */
	private readonly deletions = new Set<string>();
	/** Notes attached to an editor, or only just detached. Every other note is loaded only while something happens to it. */
	private readonly open = new Map<string, Note>();
	private readonly queues = new Map<string, Promise<unknown>>();
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
	/** Files that stay on this device, and why. */
	readonly notSynced = new Map<string, string>();
	private features: Feature[] = ["ignoreFile", "textFiles"];

	constructor(options: EngineOptions) {
		this.options = options;
	}

	/** Call once, before anything else. */
	async start(): Promise<void> {
		await this.readRules();
		for (const { id, path, deleted } of await this.options.store.list()) {
			if (deleted) this.deletions.add(id);
			else this.places.set(id, path);
		}
	}

	/** Resolves once all work that has already started is finished. */
	async settled(): Promise<void> {
		await Promise.all(this.queues.values());
	}

	/** Whether the ignore file covers this path. */
	ignores(path: string): boolean {
		return this.rules.cover(path);
	}

	async syncAll(): Promise<void> {
		await this.readRules();
		this.features = await this.askFeatures();
		let [remote, files] = await Promise.all([this.options.remote.list(), this.options.files.list()]);
		this.notSynced.clear();
		await this.findMissing(files);
		await this.syncRules(remote, files.includes(IGNORE_FILE));
		// Notes that arrived in the meantime were still held to the old rules, and may be missing from the old list.
		if (await this.readRules()) remote = await this.options.remote.list();
		const local = new Set(files.filter((path) => path !== IGNORE_FILE && this.syncs(path)));

		const versions = new Map<string, number>();
		for (const { id, path, version, deleted } of remote) {
			if (path === IGNORE_FILE) continue;
			const here = this.places.pathOf(id);
			if (here !== undefined && this.ignores(here)) {
				if (deleted || this.ignores(path) || this.open.has(id)) continue;
				// Another device moved the note to where it does sync, so it is fetched like a new one. What is here stays.
				await this.attempt(id, () => this.forget(id));
			}
			const known = this.places.pathOf(id) !== undefined || this.deletions.has(id);
			if (!known && (deleted || this.ignores(path))) continue;
			// Another path here means the connection was lost before the note was put in its place, so it is synced whatever its version.
			versions.set(id, !known || this.places.pathOf(id) === path ? version : -1);
			// The same file on both sides, from before this device synced: treat it as that note.
			if (!known && local.has(path) && this.places.idAt(path) === undefined) this.places.set(id, path);
		}
		for (const path of local) if (this.places.idAt(path) === undefined) this.name(path);
		for (const [id, path] of this.places.entries()) {
			if (path !== IGNORE_FILE && !this.ignores(path) && !versions.has(id)) versions.set(id, 0);
		}
		for (const id of this.deletions) if (!versions.has(id)) versions.set(id, 0);

		const waiting = [...versions];
		const worker = async () => {
			for (let next = waiting.pop(); next; next = waiting.pop()) {
				const [id, version] = next;
				await this.attempt(id, () => this.exchange(id, version));
			}
		};
		await Promise.all(Array.from({ length: PARALLEL_NOTES }, worker));
		if (files.some((path) => isSyncable(path) && !this.ignores(path) && !this.syncs(path))) {
			throw new OutdatedServer("Your server is too old for text files other than notes. Update the server to sync them");
		}
	}

	/** Call when a file was created or changed, by an editor or by anything else. */
	async fileChanged(path: string): Promise<void> {
		if (!this.syncs(path)) return;
		const id = this.places.idAt(path) ?? this.name(path);
		await this.attempt(id, async () => {
			const note = this.open.get(id);
			// An attached editor also loads changes made by other programs, and they reach the note through it.
			if (note?.editors) await this.remember(note);
			else await this.exchange(id);
		});
	}

	async fileRenamed(from: string, to: string): Promise<void> {
		const id = this.places.idAt(from);
		this.notSynced.delete(from);
		if (id === undefined) return await this.fileChanged(to);
		if (!this.syncs(to) || this.ignores(from)) {
			// Moving a note to where it does not sync removes it from other devices. Moving it back makes it a new note.
			await Promise.all([this.fileDeleted(from), this.fileChanged(to)]);
			return;
		}
		this.places.set(id, to);
		await this.attempt(id, async () => {
			await this.checkRules();
			if (this.ignores(to)) {
				this.places.remove(id);
				return await this.delete(id, from);
			}
			const note = await this.load(id);
			if (note) await this.markMoved(note);
			await this.exchange(id);
		});
	}

	async fileDeleted(path: string): Promise<void> {
		const id = this.places.idAt(path);
		this.notSynced.delete(path);
		if (id === undefined) return;
		this.places.remove(id);
		await this.attempt(id, () => this.delete(id, path));
	}

	/** Call when an attached editor starts saving, so its text is not mistaken for another program's when the file changes. */
	editorSaving(path: string, text: string): void {
		const note = this.open.get(this.places.idAt(path) ?? "");
		if (note) note.disk = text;
	}

	/** Call when the server announces a change made by another device. */
	async receive(id: string, version: number, encoded: string | null): Promise<void> {
		const here = this.places.pathOf(id);
		if (here !== undefined && this.ignores(here)) return;
		const update = encoded === null ? null : fromBase64(encoded);
		// Applied before queueing, so an open editor never waits for a request that is still running.
		const open = this.open.get(id);
		if (open && update) Y.applyUpdate(open.doc, update, REMOTE);

		await this.attempt(id, async () => {
			const note = await this.load(id);
			if (note && version <= note.version) return;
			if (!note || !update || note.deleted || version !== note.version + 1) return await this.exchange(id, version);

			await this.readDisk(note);
			Y.applyUpdate(note.doc, update, REMOTE);
			note.version = version;
			await this.save(note);
		});
	}

	/**
	 * Attaches an editor to a note. `bind` runs once the note holds exactly the editor's text, and must connect the two before returning.
	 * Resolves to false when that is not possible yet, and the caller should try again later.
	 */
	async attach(path: string, read: () => EditorContent | undefined, bind: (note: Note) => void): Promise<boolean> {
		const id = this.places.idAt(path);
		if (id === undefined || this.ignores(path)) return false;
		return await this.run(id, async () => {
			if (!(await this.load(id))) await this.exchange(id);
			const note = await this.load(id);
			if (!note || this.places.pathOf(id) !== path) return false;

			await this.readDisk(note);
			if (!note.editors && note.text !== note.disk) {
				await this.save(note);
				return false;
			}

			const editor = read();
			// Editors normalise line endings, so a note with Windows ones can never match.
			if (!editor || note.text.includes("\r")) return false;
			// The file changed, and either the editor or this engine has not seen it yet.
			if (!note.editors && !editor.saving && editor.saved !== note.disk) return false;
			if (editor.text !== note.text) {
				if (note.editors) return false;
				note.edit(editor.text);
			}
			// Without this, the saved text would later look like another program's edit, and be added a second time.
			if (editor.saving) note.disk = editor.saved;

			bind(note);
			note.editors++;
			this.open.set(id, note);
			if (note.pending) this.sendSoon(id);
			return true;
		});
	}

	async detach(note: Note): Promise<void> {
		// Counted before queueing: from now on the editor may show, and save, text that never reaches this note.
		note.editors--;
		await this.attempt(note.id, async () => {
			if (note.editors || this.open.get(note.id) !== note) return;
			this.open.delete(note.id);
			if (!note.deleted && this.places.pathOf(note.id) !== undefined) {
				await this.readDisk(note);
				await this.save(note);
			}
			note.doc.destroy();
		});
	}

	private syncs(path: string): boolean {
		return isSyncable(path) && !this.ignores(path) && (path === IGNORE_FILE || isNote(path) || this.features.includes("textFiles"));
	}

	/** Returns whether the ignore file changed. */
	private async readRules(): Promise<boolean> {
		return this.rules.update((await this.options.files.read(IGNORE_FILE)) ?? "");
	}

	/** Runs before anything is sent, because nothing says when a hidden file changes in Obsidian. Call it too when the file may have changed. */
	async checkRules(): Promise<void> {
		if (await this.readRules()) this.options.onIgnoreFile?.();
	}

	/**
	 * Syncs the ignore file. Has to finish before any other note is synced, so this device never sends one that another device ignores.
	 * That is also why it throws, unlike the syncing of other notes.
	 */
	private async syncRules(remote: NoteSummary[], exists: boolean): Promise<void> {
		const exchange = (id: string) => this.run(id, () => this.exchange(id, -1));
		const onServer = (id: string) => remote.some((note) => note.id === id);
		const theirs = remote.find(({ path, deleted }) => path === IGNORE_FILE && !deleted)?.id;
		const ours = this.places.idAt(IGNORE_FILE);
		// In this order, so a file that was deleted elsewhere is gone before the one that replaced it arrives.
		if (ours !== undefined && onServer(ours)) await exchange(ours);
		if (theirs !== undefined && theirs !== ours) await exchange(theirs);

		const made = this.places.idAt(IGNORE_FILE) ?? (exists ? this.name(IGNORE_FILE) : undefined);
		if (made === undefined || onServer(made)) return;
		if (!this.features.includes("ignoreFile")) throw new OutdatedServer(`Your server is too old for ${IGNORE_FILE}. Update the server, or remove the file`);
		await exchange(made);
	}

	private async askFeatures(): Promise<Feature[]> {
		try {
			return await this.options.remote.features();
		} catch (error) {
			if (error instanceof Error && error.message === UNKNOWN_CALL) return [];
			throw error;
		}
	}

	/** Finds notes whose file was moved or deleted while nothing was watching. */
	private async findMissing(listed: string[]): Promise<void> {
		const { files, store } = this.options;
		const notes = this.places.entries();
		const present = new Set(listed);
		const missing = notes.filter(([, path]) => !present.has(path));
		if (missing.length === 0) return;

		const suspicious = missing.length >= SUSPICIOUS_LOSS && missing.length > notes.length / 2;
		const unknown = new Map<string, string>();
		for (const path of listed) {
			if (!this.syncs(path) || this.places.idAt(path) !== undefined) continue;
			try {
				unknown.set(path, (await files.read(path)) ?? "");
			} catch (error) {
				if (!(error instanceof NotSynced)) throw error;
			}
		}

		for (const [id, path] of missing) {
			await this.attempt(id, async () => {
				const note = await this.load(id);
				const gone = note && note.disk !== null && this.places.pathOf(id) === path && (await files.read(path)) === null;
				if (!gone) return;
				if (this.ignores(path)) return await this.forget(id);

				const [moved] = [...unknown].find(([to, text]) => text && text === note.disk && this.places.idAt(to) === undefined) ?? [];
				if (moved !== undefined) {
					this.places.set(id, moved);
					await this.markMoved(note);
				} else if (suspicious) {
					note.disk = null;
					await store.set(id, note.record(path));
				} else {
					this.places.remove(id);
					await this.markDeleted(note, path);
				}
			});
		}
	}

	/** Gives a file that is not a note yet an ID of its own. */
	private name(path: string): string {
		const id = uuidv4();
		this.fresh.add(id);
		this.places.set(id, path);
		return id;
	}

	private async exchange(id: string, latest?: number): Promise<void> {
		const note = (await this.load(id)) ?? (await this.firstLoad(id));
		if (!note) return;

		if (!note.deleted) await this.readDisk(note);
		const outdated = latest !== undefined && latest !== note.version;
		if (note.version === 0 || note.pending || note.moved || note.deleted || outdated) {
			if (!(await this.send(note))) return;
		}
		await this.save(note);
	}

	private async firstLoad(id: string): Promise<Note | undefined> {
		const note = this.note(id);
		if (!this.fresh.has(id)) return note;

		const path = this.places.pathOf(id);
		const text = path === undefined ? null : await this.options.files.read(path);
		if (text === null) {
			this.fresh.delete(id);
			this.places.remove(id);
			return undefined;
		}
		note.edit(text);
		note.disk = text;
		// Stored first: if the reply is lost, the same note is sent again instead of being made twice.
		await this.markMoved(note);
		this.fresh.delete(id);
		return note;
	}

	/** Swaps changes with the server. Returns false if the note is no longer on this device, or no longer at its path. */
	private async send(note: Note): Promise<boolean> {
		const { remote, store } = this.options;
		const { id } = note;
		await this.checkRules();
		const here = this.places.pathOf(id);
		if (here !== undefined && this.ignores(here)) return false;
		// Saved first: if the reply is lost, the same edit is sent again instead of being made twice.
		if (note.pending) await this.remember(note);
		// Read and cleared together, with nothing awaited between, so typing is never cleared without being sent.
		const { pending, moved } = note;
		note.pending = null;
		note.moved = false;
		const path = this.places.pathOf(id);
		const request = (update: Uint8Array | null, withPath: boolean) =>
			remote.sync({
				id,
				version: note.version,
				vector: toBase64(Y.encodeStateVector(note.doc)),
				update: update && toBase64(update),
				...(withPath && path !== undefined && { path }),
				...(note.deleted && { deleted: true }),
			});

		let reply: SyncReply;
		try {
			reply = await request(pending, moved);
			// The server has less than this device last saw, so it lost data. Give it everything.
			if (reply.version < note.version && !note.deleted) reply = await request(Y.encodeStateAsUpdate(note.doc), true);
			if (reply.taken !== undefined) throw new Taken(reply.taken);
		} catch (error) {
			if (pending) note.addPending(pending);
			note.moved ||= moved;
			if (!(error instanceof Taken)) throw error;
			await this.giveWay(note, error.id, path);
			return false;
		}

		if (reply.update) Y.applyUpdate(note.doc, fromBase64(reply.update), REMOTE);
		note.version = reply.version;
		// The server is missing edits this device has, which should never happen. Send them with the next request.
		if (reply.vector) note.addMissing(fromBase64(reply.vector));
		if (reply.deleted || reply.version === 0) {
			const current = this.places.pathOf(id);
			this.places.remove(id);
			this.deletions.delete(id);
			note.deleted = true;
			await store.delete(id);
			if (current !== undefined && note.disk !== null) await this.options.files.trash(current);
			return false;
		}
		if (note.deleted) {
			// Someone edited the note before the server heard it was deleted here, so it comes back.
			note.deleted = false;
			note.disk = null;
			this.deletions.delete(id);
		}
		if (path === undefined && this.ignores(reply.path)) {
			// Either new to this device, or deleted here and brought back by another.
			await store.delete(id);
			return false;
		}
		// A path that changed during the request was changed here, and is about to be sent.
		if (this.places.pathOf(id) === path && reply.path !== path) await this.place(note, reply.path);
		return true;
	}

	/** Puts a note where the server says it belongs. */
	private async place(note: Note, path: string): Promise<void> {
		const { files } = this.options;
		const from = this.places.pathOf(note.id);
		const occupant = this.places.idAt(path) ?? ((await files.read(path)) === null ? undefined : this.name(path));
		if (occupant !== undefined) await this.moveAside(occupant);
		this.places.set(note.id, path);
		if (from === undefined) return;
		if (note.disk !== null) await files.rename(from, path);
		// Nothing was written for this note yet, so the file at its old path is something else.
		else void this.fileChanged(from);
	}

	/** Frees a path another note needs. If the server has a place for the note, syncing it again moves it there. */
	private async moveAside(id: string): Promise<void> {
		const from = this.places.pathOf(id)!;
		// A vault has one ignore file. Its rules are added to the other note's when that is saved.
		if (from === IGNORE_FILE) return await this.forget(id);
		const to = conflictPath(from);
		this.places.set(id, to);
		await this.options.files.rename(from, to);
		void this.attempt(id, async () => {
			// Stored even if the server cannot be reached, or the file now at the old path would be taken for this note.
			const note = await this.load(id);
			if (note) await this.remember(note);
			await this.exchange(id, -1);
		});
	}

	/** Handles a new note whose path already belongs to `other` on the server. */
	private async giveWay(note: Note, other: string, path: string | undefined): Promise<void> {
		if (this.places.pathOf(note.id) !== path) {
			// It moved during the request, so its new path may be free.
			void this.attempt(note.id, () => this.exchange(note.id));
		} else if (note.editors || this.places.pathOf(other) !== undefined) {
			await this.remember(note);
			await this.moveAside(note.id);
			void this.attempt(other, () => this.exchange(other, -1));
		} else if (path !== undefined) {
			// Two devices made the same file. Saving the server's note keeps a copy of this one if they differ.
			this.places.remove(note.id);
			await this.options.store.delete(note.id);
			this.places.set(other, path);
			await this.attempt(other, () => this.exchange(other));
		}
	}

	private async delete(id: string, path: string): Promise<void> {
		const note = await this.load(id);
		this.fresh.delete(id);
		if (!note) return;
		await this.checkRules();
		// Only the file here is gone. Other devices keep theirs, because nothing about an ignored note is synced.
		if (this.ignores(path)) return await this.options.store.delete(id);
		await this.markDeleted(note, path);
		await this.exchange(id);
	}

	/** As if this device never had the note. Its file stays. */
	private async forget(id: string): Promise<void> {
		this.places.remove(id);
		this.fresh.delete(id);
		await this.options.store.delete(id);
	}

	private async markDeleted(note: Note, path: string): Promise<void> {
		note.deleted = true;
		this.deletions.add(note.id);
		await this.options.store.set(note.id, note.record(path));
	}

	private async markMoved(note: Note): Promise<void> {
		note.moved = true;
		await this.remember(note);
	}

	/** Picks up edits made to the file by anything other than an attached editor. */
	private async readDisk(note: Note): Promise<void> {
		const path = this.places.pathOf(note.id);
		if (note.editors || path === undefined || note.disk === null) return;
		const text = await this.options.files.read(path);
		// A missing file was moved or deleted, which is reported separately.
		if (text === null) return;
		if (text !== note.disk && text !== note.text) note.edit(text, note.disk);
		note.disk = text;
	}

	/** Stores the note, then brings its file up to date. In that order, an interruption never looks like a local edit. */
	private async save(note: Note): Promise<void> {
		const { files } = this.options;
		await this.remember(note);

		while (!note.editors && note.text !== note.disk) {
			const path = this.places.pathOf(note.id);
			if (path === undefined) return;
			const text = note.text;
			if (await files.write(path, text, note.disk)) {
				note.disk = text;
			} else if (note.disk === null) {
				// A file that is not this note is in the way.
				const found = await files.read(path);
				if (found !== null && found !== text) {
					if (path === IGNORE_FILE) this.addRules(note, found);
					else await this.keepCopy(path, found);
				}
				note.disk = found;
			} else {
				if ((await files.read(path)) === null) return;
				await this.readDisk(note);
			}
			await this.remember(note);
		}
	}

	/** Keeps the rules of both devices, because losing one could send a private note. */
	private addRules(note: Note, ours: string): void {
		note.edit(joinRules(note.text, ours));
		void this.attempt(note.id, () => this.exchange(note.id));
	}

	private async keepCopy(path: string, text: string): Promise<void> {
		const copy = conflictPath(path);
		if (!(await this.options.files.write(copy, text, null))) throw new Error(`Cannot keep a copy of ${path}`);
		await this.fileChanged(copy);
	}

	private async load(id: string): Promise<Note | undefined> {
		const open = this.open.get(id);
		if (open) return open;
		const record = await this.options.store.get(id);
		return record && this.note(id, record);
	}

	private async remember(note: Note): Promise<void> {
		const path = this.places.pathOf(note.id);
		if (path !== undefined) await this.options.store.set(note.id, note.record(path));
	}

	private note(id: string, record?: NoteRecord): Note {
		return new Note(id, () => this.sendSoon(id), record);
	}

	/** Groups an editor's keystrokes. Other edits are made, and sent, by an exchange. */
	private sendSoon(id: string): void {
		if (this.timers.has(id) || !this.open.has(id)) return;
		const timer = setTimeout(() => {
			this.timers.delete(id);
			void this.attempt(id, () => this.exchange(id));
		}, SEND_DELAY_MS);
		this.timers.set(id, timer);
	}

	private async attempt(id: string, work: () => Promise<void>): Promise<void> {
		try {
			await this.run(id, work);
			this.notSynced.delete(this.places.pathOf(id) ?? "");
		} catch (error) {
			const path = this.places.pathOf(id) ?? id;
			if (error instanceof NotSynced) this.notSynced.set(path, error.message);
			else this.options.onError?.(path, error);
		}
	}

	/** Work on one note runs in order; different notes do not wait for each other. */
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

/** The server lacks something that is needed to sync this vault. */
export class OutdatedServer extends Error {}

class Taken extends Error {
	readonly id: string;

	constructor(id: string) {
		super("The path is taken");
		this.id = id;
	}
}

let copies = 0;

function conflictPath(path: string): string {
	const stamp = new Date().toISOString().slice(0, 19).replace("T", " ").replaceAll(":", "");
	return withSuffix(path, `(conflict ${stamp}${copies++ ? ` ${copies}` : ""})`);
}
