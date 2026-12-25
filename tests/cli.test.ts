import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, expect, it } from "vitest";

import { invitationLink } from "../client/pairing.ts";
import { call, invite, newVault } from "./vault.ts";

const run = promisify(execFile);
let folder: string;

beforeAll(async () => {
	folder = await mkdtemp(join(tmpdir(), "notes-sync-"));
	buildSync({
		entryPoints: ["cli/main.ts"],
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node22",
		outfile: join(folder, "notes-sync.mjs"),
	});
});

afterAll(() => rm(folder, { recursive: true }));

const notesSync = (...args: string[]) => run("node", [join(folder, "notes-sync.mjs"), ...args]);

it("pairs folders, then syncs them both ways", async () => {
	const vault = await newVault();
	const sync = (name: string) => notesSync("sync", join(folder, name));
	for (const name of ["a", "b"]) {
		const link = invitationLink({ ...vault, code: await invite(vault) });
		await notesSync("pair", join(folder, name), link, "--name", `Folder ${name}`);
	}
	const { reply } = await call(vault, { type: "devices", request: undefined });
	expect((reply as { result: { name: string }[] }).result.map((device) => device.name)).toEqual(["First device", "Folder a", "Folder b"]);

	await writeFile(join(folder, "a", "note.md"), "first\n\nsecond\n");
	await sync("a");
	await sync("b");
	expect(await readFile(join(folder, "b", "note.md"), "utf8")).toBe("first\n\nsecond\n");

	await writeFile(join(folder, "a", "note.md"), "first from a\n\nsecond\n");
	await writeFile(join(folder, "b", "note.md"), "first\n\nsecond from b\n");
	await sync("a");
	await sync("b");
	await sync("a");
	for (const name of ["a", "b"]) {
		expect(await readFile(join(folder, name, "note.md"), "utf8")).toBe("first from a\n\nsecond from b\n");
	}
});

it("explains what is wrong", async () => {
	await expect(notesSync("sync", join(folder, "nothing"))).rejects.toThrow(/is not connected yet/);
	await expect(notesSync("pair", join(folder, "nothing"), "https://example.com")).rejects.toThrow(/not a pairing link/);
	await expect(notesSync()).rejects.toThrow(/Usage/);
});
