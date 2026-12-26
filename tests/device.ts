import { Attachments } from "../client/attachments.ts";
import type { AttachmentRecord, BinaryFiles } from "../client/attachments.ts";
import { Engine } from "../client/engine.ts";
import type { Files, Remote, Store } from "../client/engine.ts";
import { LiveRemote } from "../client/live.ts";
import type { Note, NoteRecord } from "../client/note.ts";
import { readText } from "../client/text.ts";
import { IGNORE_FILE, isAttachment, UNKNOWN_CALL } from "../src/protocol.ts";
import type { Connection, SyncRequest } from "../src/protocol.ts";

/** Files in memory, which know when they last changed. */
class Disk extends Map<string, string> {
	private clock = 0;
	private readonly times = new Map<string, number>();

	override set(path: string, text: string, modified = ++this.clock): this {
		this.times.set(path, modified);
		return super.set(path, text);
	}

	stat(path: string): { size: number; modified: number } | null {
		const text = this.get(path);
		return text === undefined ? null : { size: new TextEncoder().encode(text).length, modified: this.times.get(path)! };
	}

	/** A file keeps its time when it moves. */
	move(from: string, to: string): void {
		this.set(to, this.get(from)!, this.times.get(from));
		this.delete(from);
	}
}

/** A stand-in for Obsidian on one device: files in memory, change events after every write, and a live connection. */
export class Device {
	readonly files = new Disk();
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
	private readonly attachmentRecords = new Map<string, AttachmentRecord>();
	/** Every hash this device sent or fetched. */
	readonly uploads: string[] = [];
	readonly downloads: string[] = [];
	/** Runs before a content is sent or fetched. */
	beforeTransfer: () => Promise<void> = async () => {};
	private readonly connection: Connection;
	engine!: Engine;
	attachments!: Attachments;
	private live!: LiveRemote;
	private started!: Promise<void>;
	private isConnected = false;
	private connected = Promise.withResolvers<void>();

	constructor(connection: Connection, files: Record<string, string> = {}) {
		this.connection = connection;
		for (const [path, text] of Object.entries(files)) this.files.set(path, text);
		this.restart();
	}

	/** Starts again with only what was stored, like closing and reopening the app. */
	restart(): void {
		this.live?.close();
		this.attachments?.stop();
		this.live = new LiveRemote(this.connection, {
			onConnected: () => {
				this.isConnected = true;
				this.connected.resolve();
			},
			onDisconnected: () => {
				this.isConnected = false;
				this.connected = Promise.withResolvers<void>();
			},
			onUpdate: (note, version, update) => void this.engine.receive(note, version, update),
			onIgnoreFile: () => void this.syncAll(),
			onAttachment: (attachment) => void this.attachments.receive(attachment),
			onCursor: () => {},
			onRemoved: () => (this.removed = true),
		});
		this.engine = this.createEngine(this.live);
		this.attachments = this.createAttachments(this.live);
		this.started = Promise.all([this.engine.start(), this.attachments.start()]).then(() => {});
	}

	async online(): Promise<void> {
		await this.started;
		this.live.connect();
		await this.connected.promise;
		await this.sync();
	}

	async sync(): Promise<void> {
		await this.engine.syncAll();
		await this.attachments.syncAll().catch((error: unknown) => {
			// Everything is synced again after reconnecting.
			if (this.isConnected) throw error;
		});
	}

	/** Changes the ignore file in another program, then returns to this app. */
	async ignore(rules: string): Promise<void> {
		this.files.set(IGNORE_FILE, rules);
		await this.engine.checkRules();
	}

	private async syncAll(): Promise<void> {
		await this.sync().catch((error: unknown) => this.errors.push(String(error)));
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
		await this.changed(path);
	}

	private async changed(path: string): Promise<void> {
		await Promise.all([this.engine.fileChanged(path), this.attachments.fileChanged(path)]);
	}

	async rename(from: string, to: string): Promise<void> {
		this.files.move(from, to);
		for (const editor of this.editors) if (editor.path === from) editor.path = to;
		await Promise.all([this.engine.fileRenamed(from, to), this.attachments.fileRenamed(from, to)]);
	}

	async delete(path: string): Promise<void> {
		this.files.delete(path);
		await Promise.all([this.engine.fileDeleted(path), this.attachments.fileDeleted(path)]);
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

	async settled(): Promise<void> {
		await Promise.all([this.engine.settled(), this.attachments.settled()]);
	}

	private createAttachments(remote: LiveRemote): Attachments {
		const { list: _, read: __, write: ___, ...changes } = this.createFiles();
		const files: BinaryFiles = {
			...changes,
			list: async () => new Map([...this.files.keys()].filter(isAttachment).map((path) => [path, this.files.stat(path)!])),
			stat: async (path) => this.files.stat(path),
			read: async (path) => {
				const text = this.files.get(path);
				return text === undefined ? null : new TextEncoder().encode(text);
			},
			write: async (path, data, expected) => {
				const found = this.files.stat(path);
				if (found?.size !== expected?.size || found?.modified !== expected?.modified) return false;
				this.files.set(path, new TextDecoder().decode(data));
				if (this.watchesFiles) void this.attachments.fileChanged(path);
				return true;
			},
		};
		return new Attachments({
			files,
			store: {
				list: async () => [...this.attachmentRecords.values()].map((record) => structuredClone(record)),
				set: async (record) => {
					const copy = structuredClone(record);
					if (this.storeDelayMs) await sleep(this.storeDelayMs);
					this.attachmentRecords.set(copy.id, copy);
				},
				delete: async (id) => void this.attachmentRecords.delete(id),
			},
			remote: {
				attachments: () => (this.oldServer ? Promise.reject(new Error(UNKNOWN_CALL)) : remote.attachments()),
				setAttachment: (change) => remote.setAttachment(change),
				upload: async (hash, data) => {
					this.uploads.push(hash);
					await this.beforeTransfer();
					await remote.upload(hash, data);
				},
				download: async (hash) => {
					this.downloads.push(hash);
					await this.beforeTransfer();
					return await remote.download(hash);
				},
			},
			ignores: (path) => this.engine.ignores(path),
			checkRules: () => this.engine.checkRules(),
			onError: (path, error) => this.errors.push(`${path}: ${String(error)}`),
		});
	}

	private createFiles(): Files {
		return {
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
				this.files.move(from, to);
			},
			trash: async (path) => {
				this.trash.set(path, this.files.get(path)!);
				this.trashed.push(this.files.get(path)!);
				if (this.watches(path)) void this.delete(path);
				else this.files.delete(path);
			},
		};
	}

	private createEngine(remote: Remote): Engine {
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
			files: this.createFiles(),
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
