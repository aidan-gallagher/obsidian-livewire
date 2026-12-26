import { MarkdownView } from "obsidian";
import type { App, DataAdapter } from "obsidian";

import type { AttachmentRecord, AttachmentStore, BinaryFiles, Stat } from "../client/attachments.ts";
import type { Files, Store } from "../client/engine.ts";
import { IgnoreRules } from "../client/ignore.ts";
import type { NoteRecord } from "../client/note.ts";
import { checkSize, readText } from "../client/text.ts";
import { IGNORE_FILE, isAttachment, isNote, isSyncable } from "../src/protocol.ts";
import type { Connection } from "../src/protocol.ts";

const NOTES = "notes";
/** Lists notes without loading their contents. */
const SUMMARY = "summary";
const ATTACHMENTS = "attachments";
const SETTINGS = "settings";

/** This vault's files, by how they sync. */
export function vaultFiles(app: App): { text: Files; attachments: BinaryFiles } {
	const folders = new Folders(app);
	return { text: withIgnoreFile(textFiles(app, folders), app.vault.adapter), attachments: binaryFiles(app, folders) };
}

/** The files in this vault that the ignore file lets through. */
export async function syncedFiles(app: App): Promise<string[]> {
	const { text } = vaultFiles(app);
	const rules = new IgnoreRules();
	rules.update((await text.read(IGNORE_FILE)) ?? "");
	const paths = app.vault.getFiles().map(({ path }) => path);
	return paths.filter((path) => (isSyncable(path) || isAttachment(path)) && !rules.cover(path));
}

/** The names of files that open notes show or link to, but that are not here. */
export function missingLinks({ metadataCache, workspace }: App): Set<string> {
	const notes = workspace.getLeavesOfType("markdown").flatMap(({ view }) => (view instanceof MarkdownView && view.file ? [view.file.path] : []));
	const links = notes.flatMap((path) => Object.keys(metadataCache.unresolvedLinks[path] ?? {}));
	return new Set(links.map((link) => link.slice(link.lastIndexOf("/") + 1)));
}

/** Obsidian leaves hidden files out of everything but its access to the disk. */
function withIgnoreFile(others: Files, disk: DataAdapter): Files {
	const exists = () => disk.exists(IGNORE_FILE);
	const read = async () => ((await exists()) ? await disk.read(IGNORE_FILE) : null);
	return {
		list: async () => [...(await others.list()), ...((await exists()) ? [IGNORE_FILE] : [])],
		read: (path) => (path === IGNORE_FILE ? read() : others.read(path)),
		async write(path, text, expected) {
			if (path !== IGNORE_FILE) return await others.write(path, text, expected);
			if ((await read()) !== expected) return false;
			await disk.write(path, text);
			return true;
		},
		rename: (from, to) => (from === IGNORE_FILE || to === IGNORE_FILE ? disk.rename(from, to) : others.rename(from, to)),
		async trash(path) {
			if (path !== IGNORE_FILE) await others.trash(path);
			else if (!(await disk.trashSystem(path))) await disk.trashLocal(path);
		},
	};
}

/** Changes that can add or remove a folder. They run one at a time, so a folder is never removed while another file is being put in it. */
class Folders {
	private readonly app: App;
	private last: Promise<unknown> = Promise.resolve();

	constructor(app: App) {
		this.app = app;
	}

	/** Runs `make`, which makes a file at this path, once its folder exists. */
	create(path: string, make: () => Promise<unknown>): Promise<void> {
		return this.inTurn(async () => {
			await this.createParent(path);
			await make();
		});
	}

	rename(from: string, to: string): Promise<void> {
		const { vault } = this.app;
		return this.inTurn(async () => {
			const file = vault.getFileByPath(from);
			if (!file) return;
			await this.createParent(to);
			// Not `fileManager.renameFile`: links to the file were already updated by the device that moved it.
			await vault.rename(file, to);
			await this.removeEmpty(from);
		});
	}

	trash(path: string): Promise<void> {
		const { fileManager, vault } = this.app;
		return this.inTurn(async () => {
			const file = vault.getFileByPath(path);
			if (!file) return;
			await fileManager.trashFile(file);
			await this.removeEmpty(path);
		});
	}

	private inTurn(work: () => Promise<void>): Promise<void> {
		const result = this.last.then(work);
		this.last = result.catch(() => {});
		return result;
	}

	private async createParent(path: string): Promise<void> {
		const { vault } = this.app;
		const folder = path.slice(0, Math.max(path.lastIndexOf("/"), 0));
		if (folder && !(await vault.adapter.exists(folder))) await vault.createFolder(folder);
	}

	/** Folders are not synced, so ones that another device emptied would otherwise stay behind. */
	private async removeEmpty(path: string): Promise<void> {
		const { adapter } = this.app.vault;
		for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
			const folder = path.slice(0, end);
			// Asks the disk, because Obsidian's own list of folders lags behind and leaves out hidden files.
			const { files, folders } = await adapter.list(folder);
			if (files.length + folders.length > 0) return;
			// Despite its name, the second argument has to be true for Obsidian to remove even an empty folder.
			await adapter.rmdir(folder, true);
		}
	}
}

function textFiles({ vault }: App, folders: Folders): Files {
	return {
		list: async () =>
			vault
				.getFiles()
				.map((file) => file.path)
				.filter(isSyncable),
		async read(path) {
			const file = vault.getFileByPath(path);
			if (!file) return null;
			try {
				checkSize(file.stat.size);
				return isNote(path) ? await vault.read(file) : readText(path, new Uint8Array(await vault.readBinary(file)));
			} catch (error) {
				// Obsidian learns a moment late that another program deleted a file.
				if (await vault.adapter.exists(path)) throw error;
				return null;
			}
		},
		async write(path, text, expected) {
			const file = vault.getFileByPath(path);
			if (!file) {
				if (expected !== null) return false;
				await folders.create(path, () => vault.create(path, text));
				return true;
			}
			let written = false;
			await vault.process(file, (current) => {
				// Obsidian leaves this mark out when it reads a note, but not here.
				const mark = isNote(path) && current.startsWith("\uFEFF") ? "\uFEFF" : "";
				written = current.slice(mark.length) === expected;
				return written ? mark + text : current;
			});
			return written;
		},
		rename: (from, to) => folders.rename(from, to),
		trash: (path) => folders.trash(path),
	};
}

function binaryFiles({ vault }: App, folders: Folders): BinaryFiles {
	/** Asks the disk, because Obsidian learns a moment late that another program changed a file. */
	const stat = async (path: string): Promise<Stat | null> => {
		const found = await vault.adapter.stat(path);
		return found?.type === "file" ? { size: found.size, modified: found.mtime } : null;
	};
	return {
		async list() {
			const files = vault.getFiles().filter(({ path }) => isAttachment(path));
			return new Map(files.map((file) => [file.path, { size: file.stat.size, modified: file.stat.mtime }]));
		},
		stat,
		async read(path) {
			try {
				return new Uint8Array(await vault.adapter.readBinary(path));
			} catch (error) {
				if (await stat(path)) throw error;
				return null;
			}
		},
		async write(path, data, expected) {
			const found = await stat(path);
			if (found?.size !== expected?.size || found?.modified !== expected?.modified) return false;
			const file = vault.getFileByPath(path);
			if (file) await vault.modifyBinary(file, data.buffer);
			else if (found) return false;
			else await folders.create(path, () => vault.createBinary(path, data.buffer));
			return true;
		},
		rename: (from, to) => folders.rename(from, to),
		trash: (path) => folders.trash(path),
	};
}

/**
 * Settings are kept in this device's app data rather than the vault, so its token is never synced or committed with the notes.
 * They are not in Obsidian's `saveLocalStorage`, because that reaches the disk seconds later, and a crash before then would undo a pairing.
 */
export async function loadSettings<Settings>(app: App): Promise<Settings | undefined> {
	const database = await openSettings(app);
	const settings = await finished<Settings | undefined>(database.transaction(SETTINGS).objectStore(SETTINGS).get(SETTINGS));
	database.close();
	return settings;
}

/** Resolves once the settings are safely on the disk. */
export async function saveSettings(app: App, settings: unknown): Promise<void> {
	const database = await openSettings(app);
	const transaction = database.transaction(SETTINGS, "readwrite", { durability: "strict" });
	transaction.objectStore(SETTINGS).put(settings, SETTINGS);
	await new Promise<void>((resolve, reject) => {
		transaction.oncomplete = () => resolve();
		transaction.onabort = () => reject(transaction.error);
	});
	database.close();
}

function openSettings(app: App): Promise<IDBDatabase> {
	const request = indexedDB.open(databaseName(app), 1);
	request.onupgradeneeded = () => request.result.createObjectStore(SETTINGS);
	return finished(request);
}

/** Vaults on one device share its app data. */
function databaseName(app: App): string {
	return `livewire/${(app as unknown as { appId: string }).appId}`;
}

/** Lives in this device's app data rather than the vault, so it is never synced or committed with the notes. */
export class DatabaseStore implements Store {
	private readonly database: Promise<IDBDatabase>;

	constructor(app: App, { server, vault }: Connection) {
		const request = indexedDB.open(`${databaseName(app)}/${server}/${vault}`, 1);
		// IndexedDB cannot index booleans, hence `deletedKey`.
		request.onupgradeneeded = () => request.result.createObjectStore(NOTES).createIndex(SUMMARY, ["path", "deletedKey"]);
		this.database = finished(request);
	}

	async list(): Promise<{ id: string; path: string; deleted: boolean }[]> {
		const request = (await this.notes("readonly")).index(SUMMARY).openKeyCursor();
		const found: { id: string; path: string; deleted: boolean }[] = [];
		return await new Promise((resolve, reject) => {
			request.onsuccess = () => {
				const cursor = request.result;
				if (!cursor) return resolve(found);
				const [path, deleted] = cursor.key as [string, number];
				found.push({ id: String(cursor.primaryKey), path, deleted: deleted === 1 });
				cursor.continue();
			};
			request.onerror = () => reject(request.error);
		});
	}

	async get(id: string): Promise<NoteRecord | undefined> {
		return await finished<NoteRecord | undefined>((await this.notes("readonly")).get(id));
	}

	async set(id: string, record: NoteRecord): Promise<void> {
		await finished((await this.notes("readwrite")).put({ ...record, deletedKey: record.deleted ? 1 : 0 }, id));
	}

	async delete(id: string): Promise<void> {
		await finished((await this.notes("readwrite")).delete(id));
	}

	private async notes(mode: IDBTransactionMode): Promise<IDBObjectStore> {
		return (await this.database).transaction(NOTES, mode).objectStore(NOTES);
	}

	async close(): Promise<void> {
		(await this.database).close();
	}
}

/** The same for attachments. */
export class AttachmentDatabase implements AttachmentStore {
	private readonly database: Promise<IDBDatabase>;

	constructor(app: App, { server, vault }: Connection) {
		const request = indexedDB.open(`${databaseName(app)}/${server}/${vault}/${ATTACHMENTS}`, 1);
		request.onupgradeneeded = () => request.result.createObjectStore(ATTACHMENTS, { keyPath: "id" });
		this.database = finished(request);
	}

	async list(): Promise<AttachmentRecord[]> {
		return await finished<AttachmentRecord[]>((await this.records("readonly")).getAll());
	}

	async set(record: AttachmentRecord): Promise<void> {
		await finished((await this.records("readwrite")).put(record));
	}

	async delete(id: string): Promise<void> {
		await finished((await this.records("readwrite")).delete(id));
	}

	private async records(mode: IDBTransactionMode): Promise<IDBObjectStore> {
		return (await this.database).transaction(ATTACHMENTS, mode).objectStore(ATTACHMENTS);
	}

	async close(): Promise<void> {
		(await this.database).close();
	}
}

function finished<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}
