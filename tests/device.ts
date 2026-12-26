import { Engine } from "../client/engine.ts";
import type { Files, Remote, Store } from "../client/engine.ts";
import { LiveRemote } from "../client/live.ts";
import type { Note, NoteRecord } from "../client/note.ts";
import { readText } from "../client/text.ts";
import { IGNORE_FILE, UNKNOWN_CALL } from "../src/protocol.ts";
import type { Connection, SyncRequest } from "../src/protocol.ts";

/** A stand-in for Obsidian on one device: files in memory, change events after every write, and a live connection. */
export class Device {
	readonly files = new Map<string, string>();
	/** The last text trashed from each path. */
	readonly trash = new Map<string, string>();
	/** Every text ever trashed. */
	readonly trashed: string[] = [];
	/** Runs before the engine gets the server's reply, so a test can choose what happens in between. */
	beforeReply: (request: SyncRequest) => Promise<void> = async () => {};
	readonly errors: string[] = [];
	storeDelayMs = 0;
	/** False for the command, which nothing tells about changed files. */
	watchesFiles = true;
	/** Whether the server is from before it could say what it supports. */
	oldServer = false;
	removed = false;
	/** The files shown in editors. Like in Obsidian, an editor follows its file when that moves. */
	private readonly editors: { path: string }[] = [];
	private readonly records = new Map<string, NoteRecord>();
	private readonly connection: Connection;
	engine!: Engine;
	private live!: LiveRemote;
	private started!: Promise<void>;
	private connected = Promise.withResolvers<void>();

	constructor(connection: Connection, files: Record<string, string> = {}) {
		this.connection = connection;
		for (const [path, text] of Object.entries(files)) this.files.set(path, text);
		this.restart();
	}

	/** Starts again with only what was stored, like closing and reopening the app. */
	restart(): void {
		this.live?.close();
		this.live = new LiveRemote(this.connection, {
			onConnected: () => this.connected.resolve(),
			onDisconnected: () => (this.connected = Promise.withResolvers<void>()),
			onUpdate: (note, version, update) => void this.engine.receive(note, version, update),
			onIgnoreFile: () => void this.syncAll(),
			onCursor: () => {},
			onRemoved: () => (this.removed = true),
		});
		this.engine = this.createEngine(this.live);
		this.started = this.engine.start();
	}

	async online(): Promise<void> {
		await this.started;
		this.live.connect();
		await this.connected.promise;
		await this.engine.syncAll();
	}

	/** Changes the ignore file in another program, then returns to this app. */
	async ignore(rules: string): Promise<void> {
		this.files.set(IGNORE_FILE, rules);
		await this.engine.checkRules();
	}

	private async syncAll(): Promise<void> {
		await this.engine.syncAll().catch((error: unknown) => this.errors.push(String(error)));
	}

	/** Obsidian says nothing about changes to hidden files. */
	private watches(path: string): boolean {
		return this.watchesFiles && path !== IGNORE_FILE;
	}

	offline(): void {
		this.live.close();
	}

	/** An edit saved to the file, by a closed editor or another program. */
	async save(path: string, text: string): Promise<void> {
		this.files.set(path, text);
		await this.engine.fileChanged(path);
	}

	async rename(from: string, to: string): Promise<void> {
		this.files.set(to, this.files.get(from)!);
		this.files.delete(from);
		for (const editor of this.editors) if (editor.path === from) editor.path = to;
		await this.engine.fileRenamed(from, to);
	}

	async delete(path: string): Promise<void> {
		this.files.delete(path);
		await this.engine.fileDeleted(path);
	}

	async open(path: string): Promise<Note> {
		let opened: Note | undefined;
		await until(async () => {
			const text = this.files.get(path)!;
			await this.engine.attach(path, () => ({ text, saved: text, saving: false }), (note) => (opened = note));
			return opened !== undefined;
		});
		// Obsidian saves what is in the editor a moment after it changes.
		const editor = { path };
		this.editors.push(editor);
		opened!.doc.on("update", () => {
			this.engine.editorSaving(editor.path, opened!.text);
			void this.save(editor.path, opened!.text);
		});
		return opened!;
	}

	/** Breaks this device's stored data, as a bug that loses unsent edits would. */
	forgetPending(): void {
		for (const record of this.records.values()) record.pending = null;
	}

	settled(): Promise<void> {
		return this.engine.settled();
	}

	private createEngine(remote: Remote): Engine {
		const files: Files = {
			list: async () => [...this.files.keys()],
			read: async (path) => {
				const text = this.files.get(path);
				return text === undefined ? null : readText(path, new TextEncoder().encode(text));
			},
			write: async (path, text, expected) => {
				if ((this.files.get(path) ?? null) !== expected) return false;
				this.files.set(path, text);
				if (this.watches(path)) void this.engine.fileChanged(path);
				return true;
			},
			rename: async (from, to) => {
				if (this.files.has(to)) throw new Error(`${to} already exists`);
				if (!this.files.has(from)) return;
				if (this.watchesFiles) return void this.rename(from, to);
				this.files.set(to, this.files.get(from)!);
				this.files.delete(from);
			},
			trash: async (path) => {
				this.trash.set(path, this.files.get(path)!);
				this.trashed.push(this.files.get(path)!);
				if (this.watches(path)) void this.delete(path);
				else this.files.delete(path);
			},
		};
		const store: Store = {
			list: async () => [...this.records].map(([id, { path, deleted }]) => ({ id, path, deleted })),
			get: async (id) => structuredClone(this.records.get(id)),
			set: async (id, record) => {
				const copy = structuredClone(record);
				if (this.storeDelayMs) await sleep(this.storeDelayMs);
				this.records.set(id, copy);
			},
			delete: async (id) => void this.records.delete(id),
		};
		const delayed: Remote = {
			list: () => remote.list(),
			features: () => (this.oldServer ? Promise.reject(new Error(UNKNOWN_CALL)) : remote.features()),
			sync: async (request) => {
				const reply = await remote.sync(request);
				await this.beforeReply(request);
				return reply;
			},
		};
		return new Engine({
			files,
			store,
			remote: delayed,
			onIgnoreFile: () => void this.syncAll(),
			onError: (path, error) => this.errors.push(`${path}: ${String(error)}`),
		});
	}
}

export async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > end) throw new Error("Timed out waiting");
		await sleep(5);
	}
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
