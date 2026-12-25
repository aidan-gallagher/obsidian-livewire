#!/usr/bin/env node
import { mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import { fromBase64, toBase64 } from "lib0/buffer";

import { Engine } from "../client/engine.ts";
import type { Files, Store } from "../client/engine.ts";
import { HttpRemote } from "../client/http.ts";
import type { NoteRecord } from "../client/note.ts";

const USAGE = "Usage: notes-sync <folder> --server <url> --vault <name>";
const STATE_FOLDER = ".notes-sync";

async function readOrNull(file: string): Promise<string | null> {
	try {
		return await readFile(file, "utf8");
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
	return {
		async list() {
			const entries = await readdir(root, { recursive: true, withFileTypes: true });
			return entries
				.filter((entry) => entry.isFile())
				.map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
		},
		read: (path) => readOrNull(join(root, path)),
		async write(path, text, expected) {
			const file = join(root, path);
			if ((await readOrNull(file)) !== expected) return false;
			await replaceFile(file, text);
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

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: { server: { type: "string" }, vault: { type: "string" } },
});
const [folder] = positionals;
if (!folder || !values.server || !values.vault) {
	console.error(USAGE);
	process.exit(2);
}

const root = resolve(folder);
await mkdir(root, { recursive: true });
const engine = new Engine({
	files: folderFiles(root),
	store: folderStore(root),
	remote: new HttpRemote(values.server, values.vault),
	onError(path, error) {
		console.error(`${path}: ${String(error)}`);
		process.exitCode = 1;
	},
});
await engine.start();
await engine.syncAll();
await engine.settled();
console.log(process.exitCode ? "Finished with errors" : "Synced");
