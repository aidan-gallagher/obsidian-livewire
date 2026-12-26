import type { App, DataAdapter } from "obsidian";

import type { Files, Store } from "../client/engine.ts";
import { IgnoreRules } from "../client/ignore.ts";
import type { NoteRecord } from "../client/note.ts";
import { checkSize, readText } from "../client/text.ts";
import { IGNORE_FILE, isNote, isSyncable } from "../src/protocol.ts";
import type { Connection } from "../src/protocol.ts";

const NOTES = "notes";
/** Lists notes without loading their contents. */
const SUMMARY = "summary";
const SETTINGS = "settings";

export function vaultFiles(app: App): Files {
	return withIgnoreFile(textFiles(app), app.vault.adapter);
}

/** The files in this vault that the ignore file lets through. */
export async function syncedFiles(app: App): Promise<string[]> {
	const files = vaultFiles(app);
	const rules = new IgnoreRules();
	rules.update((await files.read(IGNORE_FILE)) ?? "");
	return (await files.list()).filter((path) => path !== IGNORE_FILE && !rules.cover(path));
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

function textFiles({ vault, fileManager }: App): Files {
	let last: Promise<unknown> = Promise.resolve();
	/** Changes to folders run one at a time, so a folder is never removed while another note is being put in it. */
	const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
		const result = last.then(work);
		last = result.catch(() => {});
		return result;
	};

	const createParent = async (path: string) => {
		const folder = path.slice(0, Math.max(path.lastIndexOf("/"), 0));
		if (folder && !(await vault.adapter.exists(folder))) await vault.createFolder(folder);
	};

	/** Folders are not synced, so ones that another device emptied would otherwise stay behind. */
	const removeEmptyFolders = async (path: string) => {
		for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
			const folder = path.slice(0, end);
			// Asks the disk, because Obsidian's own list of folders lags behind and leaves out hidden files.
			const { files, folders } = await vault.adapter.list(folder);
			if (files.length + folders.length > 0) return;
			// Despite its name, the second argument has to be true for Obsidian to remove even an empty folder.
			await vault.adapter.rmdir(folder, true);
		}
	};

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
				await inTurn(async () => {
					await createParent(path);
					await vault.create(path, text);
				});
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
		rename: (from, to) =>
			inTurn(async () => {
				const file = vault.getFileByPath(from);
				if (!file) return;
				await createParent(to);
				// Not `fileManager.renameFile`: links to the note were already updated by the device that moved it.
				await vault.rename(file, to);
				await removeEmptyFolders(from);
			}),
		trash: (path) =>
			inTurn(async () => {
				const file = vault.getFileByPath(path);
				if (!file) return;
				await fileManager.trashFile(file);
				await removeEmptyFolders(path);
			}),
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

function finished<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}
