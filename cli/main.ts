#!/usr/bin/env node
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import { fromBase64, toBase64 } from "lib0/buffer";

import { Attachments } from "../client/attachments.ts";
import type { AttachmentRecord, AttachmentStore, BinaryFiles, Bytes, Stat } from "../client/attachments.ts";
import { Engine } from "../client/engine.ts";
import type { Files, Store } from "../client/engine.ts";
import { HttpRemote } from "../client/http.ts";
import type { NoteRecord } from "../client/note.ts";
import { joinVault, leaveVault, readInvitation } from "../client/pairing.ts";
import type { Post } from "../client/pairing.ts";
import { readText } from "../client/text.ts";
import { isAttachment } from "../src/protocol.ts";
import type { Connection } from "../src/protocol.ts";

const USAGE = `Usage:
  livewire pair <folder> <link> [--name <device name>]   Connect a folder, using a pairing link from another device
  livewire sync <folder>                                 Send and fetch changes, then exit`;
/** Holds the folder's token and sync state. Never synced, because its name starts with a dot. */
const STATE_FOLDER = ".livewire";
const CONNECTION_FILE = "connection.json";

async function orNull<T>(work: Promise<T>): Promise<T | null> {
	try {
		return await work;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

const readOrNull = (file: string) => orNull(readFile(file, "utf8"));

/** Written beside the target and renamed, so an interruption never leaves half a file. */
async function replaceFile(file: string, content: string | Bytes): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const temporary = join(dirname(file), `.${process.pid}-${Math.random().toString(36).slice(2)}.tmp`);
	await writeFile(temporary, content);
	await rename(temporary, file);
}

/** Moves a file, then removes the folders that leaves empty. */
async function moveFile(root: string, from: string, to: string): Promise<void> {
	await mkdir(dirname(join(root, to)), { recursive: true });
	await rename(join(root, from), join(root, to));
	for (let folder = dirname(from); folder !== "."; folder = dirname(folder)) {
		try {
			await rmdir(join(root, folder));
		} catch {
			return;
		}
	}
}

async function listFiles(root: string): Promise<string[]> {
	const entries = await readdir(root, { recursive: true, withFileTypes: true });
	return entries
		.filter((entry) => entry.isFile())
		.map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
}

const trash = (root: string, path: string) => moveFile(root, path, `${STATE_FOLDER}/trash/${Date.now()}/${path}`);

function folderFiles(root: string): Files {
	const read = async (path: string) => {
		const bytes = await orNull(readFile(join(root, path)));
		return bytes && readText(path, bytes);
	};
	return {
		list: () => listFiles(root),
		read,
		async write(path, text, expected) {
			if ((await read(path)) !== expected) return false;
			await replaceFile(join(root, path), text);
			return true;
		},
		rename: (from, to) => moveFile(root, from, to),
		trash: (path) => trash(root, path),
	};
}

function folderAttachments(root: string): BinaryFiles {
	const look = async (path: string): Promise<Stat | null> => {
		const found = await orNull(stat(join(root, path)));
		return found?.isFile() ? { size: found.size, modified: found.mtimeMs } : null;
	};
	return {
		async list() {
			const paths = (await listFiles(root)).filter(isAttachment);
			const stats = await Promise.all(paths.map(async (path) => [path, await look(path)] as const));
			return new Map(stats.flatMap(([path, found]) => (found ? [[path, found]] : [])));
		},
		stat: look,
		async read(path) {
			const bytes = await orNull(readFile(join(root, path)));
			return bytes && new Uint8Array(bytes);
		},
		async write(path, data, expected) {
			const found = await look(path);
			if (found?.size !== expected?.size || found?.modified !== expected?.modified) return false;
			await replaceFile(join(root, path), data);
			return true;
		},
		rename: (from, to) => moveFile(root, from, to),
		trash: (path) => trash(root, path),
	};
}

/** One JSON file per record. */
function recordFiles(folder: string) {
	const file = (id: string) => join(folder, `${id}.json`);
	return {
		async ids(): Promise<string[]> {
			await mkdir(folder, { recursive: true });
			return (await readdir(folder)).filter((name) => /^[\w-]+\.json$/.test(name)).map((name) => name.slice(0, -".json".length));
		},
		async get<T>(id: string): Promise<T | undefined> {
			const text = await readOrNull(file(id));
			return text === null ? undefined : (JSON.parse(text) as T);
		},
		set: (id: string, record: unknown) => replaceFile(file(id), JSON.stringify(record)),
		delete: (id: string) => rm(file(id), { force: true }),
	};
}

function folderAttachmentStore(root: string): AttachmentStore {
	const records = recordFiles(join(root, STATE_FOLDER, "attachments"));
	return {
		list: async () => await Promise.all((await records.ids()).map(async (id) => (await records.get<AttachmentRecord>(id))!)),
		set: (record) => records.set(record.id, record),
		delete: (id) => records.delete(id),
	};
}

function folderStore(root: string): Store {
	const records = recordFiles(join(root, STATE_FOLDER, "notes"));
	const get = async (id: string): Promise<NoteRecord | undefined> => {
		const saved = await records.get<Omit<NoteRecord, "state" | "pending"> & { state: string; pending: string | null }>(id);
		return saved && { ...saved, state: fromBase64(saved.state), pending: saved.pending === null ? null : fromBase64(saved.pending) };
	};
	return {
		async list() {
			return await Promise.all(
				(await records.ids()).map(async (id) => {
					const { path, deleted } = (await get(id))!;
					return { id, path, deleted };
				}),
			);
		},
		get,
		async set(id, record) {
			await records.set(id, { ...record, state: toBase64(record.state), pending: record.pending && toBase64(record.pending) });
		},
		delete: (id) => records.delete(id),
	};
}

const post: Post = async (url, body, token) => {
	const headers = { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) };
	const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
	return { status: response.status, text: await response.text() };
};

async function pair(root: string, link: string, name: string): Promise<void> {
	const invitation = readInvitation(link);
	if (!invitation) throw new Error("That is not a pairing link");
	const connection = await joinVault(post, invitation, name);
	const old = await readOrNull(join(root, STATE_FOLDER, CONNECTION_FILE));
	await mkdir(join(root, STATE_FOLDER), { recursive: true });
	// Keeps the token out of git, if the folder is in a repository.
	await writeFile(join(root, STATE_FOLDER, ".gitignore"), "*\n");
	for (const records of ["notes", "attachments"]) await rm(join(root, STATE_FOLDER, records), { recursive: true, force: true });
	await writeFile(join(root, STATE_FOLDER, CONNECTION_FILE), JSON.stringify(connection), { mode: 0o600 });
	if (old !== null) await leaveVault(post, JSON.parse(old) as Connection).catch(() => {});
	console.log(`Connected ${root}. Run "livewire sync" to fetch the notes.`);
}

async function sync(root: string): Promise<void> {
	const saved = await readOrNull(join(root, STATE_FOLDER, CONNECTION_FILE));
	if (saved === null) throw new Error(`${root} is not connected yet. Run "livewire pair" first`);
	let failed = 0;
	const onError = (path: string, error: unknown) => {
		console.error(`${path}: ${String(error)}`);
		failed++;
	};
	const remote = new HttpRemote(JSON.parse(saved) as Connection);
	const engine = new Engine({ files: folderFiles(root), store: folderStore(root), remote, onError });
	const attachments = new Attachments({
		files: folderAttachments(root),
		store: folderAttachmentStore(root),
		remote,
		ignores: (path) => engine.ignores(path),
		checkRules: () => engine.checkRules(),
		onError,
	});
	await engine.start();
	await engine.syncAll();
	await engine.settled();
	await attachments.start();
	await attachments.syncAll();
	await attachments.settled();
	for (const [path, reason] of [...engine.notSynced, ...attachments.notSynced]) console.error(`${path} was left out: ${reason}`);
	if (failed) throw new Error(`${failed} files were not synced`);
	console.log("Synced");
}

const { positionals, values } = parseArgs({ allowPositionals: true, options: { name: { type: "string", default: "Command line" } } });
const [command, folder, link] = positionals;
try {
	if (command === "pair" && folder && link) await pair(resolve(folder), link, values.name);
	else if (command === "sync" && folder) await sync(resolve(folder));
	else throw new Error(USAGE);
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
}
