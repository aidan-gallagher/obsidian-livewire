#!/usr/bin/env node
import { mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import { fromBase64, toBase64 } from "lib0/buffer";

import { Engine } from "../client/engine.ts";
import type { Files, Store } from "../client/engine.ts";
import { HttpRemote } from "../client/http.ts";
import type { NoteRecord } from "../client/note.ts";
import { joinVault, leaveVault, readInvitation } from "../client/pairing.ts";
import type { Post } from "../client/pairing.ts";
import { readText } from "../client/text.ts";
import type { Connection } from "../src/protocol.ts";

const USAGE = `Usage:
  livewire pair <folder> <link> [--name <device name>]   Connect a folder, using a pairing link from another device
  livewire sync <folder>                                 Send and fetch changes, then exit`;
/** Holds the folder's token and sync state. Never synced, because its name starts with a dot. */
const STATE_FOLDER = ".livewire";
const CONNECTION_FILE = "connection.json";

async function readOrNull(file: string, decode = (bytes: Buffer) => bytes.toString()): Promise<string | null> {
	try {
		return decode(await readFile(file));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/** Written beside the target and renamed, so an interruption never leaves half a file. */
async function replaceFile(file: string, text: string): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const temporary = join(dirname(file), `.${process.pid}-${Math.random().toString(36).slice(2)}.tmp`);
	await writeFile(temporary, text);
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

function folderFiles(root: string): Files {
	const read = (path: string) => readOrNull(join(root, path), (bytes) => readText(path, bytes));
	return {
		async list() {
			const entries = await readdir(root, { recursive: true, withFileTypes: true });
			return entries
				.filter((entry) => entry.isFile())
				.map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
		},
		read,
		async write(path, text, expected) {
			if ((await read(path)) !== expected) return false;
			await replaceFile(join(root, path), text);
			return true;
		},
		rename: (from, to) => moveFile(root, from, to),
		trash: (path) => moveFile(root, path, `${STATE_FOLDER}/trash/${Date.now()}/${path}`),
	};
}

function folderStore(root: string): Store {
	const folder = join(root, STATE_FOLDER, "notes");
	const file = (id: string) => join(folder, `${id}.json`);
	const get = async (id: string): Promise<NoteRecord | undefined> => {
		const text = await readOrNull(file(id));
		if (text === null) return undefined;
		const saved = JSON.parse(text) as Omit<NoteRecord, "state" | "pending"> & { state: string; pending: string | null };
		return { ...saved, state: fromBase64(saved.state), pending: saved.pending === null ? null : fromBase64(saved.pending) };
	};
	return {
		async list() {
			await mkdir(folder, { recursive: true });
			const ids = (await readdir(folder)).filter((name) => /^[\w-]+\.json$/.test(name)).map((name) => name.slice(0, -".json".length));
			return await Promise.all(
				ids.map(async (id) => {
					const { path, deleted } = (await get(id))!;
					return { id, path, deleted };
				}),
			);
		},
		get,
		async set(id, record) {
			const saved = { ...record, state: toBase64(record.state), pending: record.pending && toBase64(record.pending) };
			await replaceFile(file(id), JSON.stringify(saved));
		},
		delete: (id) => rm(file(id), { force: true }),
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
	await rm(join(root, STATE_FOLDER, "notes"), { recursive: true, force: true });
	await writeFile(join(root, STATE_FOLDER, CONNECTION_FILE), JSON.stringify(connection), { mode: 0o600 });
	if (old !== null) await leaveVault(post, JSON.parse(old) as Connection).catch(() => {});
	console.log(`Connected ${root}. Run "livewire sync" to fetch the notes.`);
}

async function sync(root: string): Promise<void> {
	const saved = await readOrNull(join(root, STATE_FOLDER, CONNECTION_FILE));
	if (saved === null) throw new Error(`${root} is not connected yet. Run "livewire pair" first`);
	let failed = 0;
	const engine = new Engine({
		files: folderFiles(root),
		store: folderStore(root),
		remote: new HttpRemote(JSON.parse(saved) as Connection),
		onError(path, error) {
			console.error(`${path}: ${String(error)}`);
			failed++;
		},
	});
	await engine.start();
	await engine.syncAll();
	await engine.settled();
	for (const [path, reason] of engine.notSynced) console.error(`${path} was left out: ${reason}`);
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
