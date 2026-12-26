import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, expect, it } from "vitest";

import { invitationLink } from "../client/pairing.ts";
import { call, invite, newVault, paths as serverPaths } from "./vault.ts";

const run = promisify(execFile);
let folder: string;

beforeAll(async () => {
	folder = await mkdtemp(join(tmpdir(), "livewire-"));
	buildSync({
		entryPoints: ["cli/main.ts"],
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node22",
		outfile: join(folder, "livewire.mjs"),
	});
});

afterAll(() => rm(folder, { recursive: true }));

const livewire = (...args: string[]) => run("node", [join(folder, "livewire.mjs"), ...args]);

it("pairs folders, then syncs them both ways", async () => {
	const vault = await newVault();
	const sync = (name: string) => livewire("sync", join(folder, name));
	for (const name of ["a", "b"]) {
		const link = invitationLink({ ...vault, code: await invite(vault) });
		await livewire("pair", join(folder, name), link, "--name", `Folder ${name}`);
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

it("leaves out what the ignore file covers, also in a folder that only just joined", async () => {
	const vault = await newVault();
	const [first, second] = [join(folder, "ignoring"), join(folder, "joining")];
	for (const path of [first, second]) await livewire("pair", path, invitationLink({ ...vault, code: await invite(vault) }));
	await writeFile(join(first, ".livewireignore"), "secret*\n");
	await writeFile(join(first, "secret.md"), "first");
	await writeFile(join(first, "note.md"), "shared");
	await writeFile(join(second, "secret plan.md"), "second");
	await livewire("sync", first);
	await livewire("sync", second);
	expect((await serverPaths(vault)).sort()).toEqual([".livewireignore", "note.md"]);
	expect((await readdir(second)).sort()).toEqual([".livewire", ".livewireignore", "note.md", "secret plan.md"]);
});

it("syncs text files, and says which it left out", async () => {
	const vault = await newVault();
	const [first, second] = [join(folder, "texts"), join(folder, "texts copy")];
	for (const path of [first, second]) await livewire("pair", path, invitationLink({ ...vault, code: await invite(vault) }));
	const files = { "run.sh": "echo hi\n", "table.csv": "\uFEFFé,b\n", "marked.md": "\uFEFFnote\n" };
	for (const [name, text] of Object.entries(files)) await writeFile(join(first, name), text);
	await writeFile(join(first, "old.txt"), Buffer.from("caf\xe9", "latin1"));
	const { stderr } = await livewire("sync", first);
	expect(stderr).toBe("old.txt was left out: It is not saved as UTF-8 text\n");
	await livewire("sync", second);
	expect(await readFile(join(second, "run.sh"), "utf8")).toBe(files["run.sh"]);
	expect(await readFile(join(second, "table.csv"), "utf8")).toBe(files["table.csv"]);
	await writeFile(join(second, "marked.md"), "note\nmore\n");
	await livewire("sync", second);
	await livewire("sync", first);
	expect(await readFile(join(first, "marked.md"), "utf8")).toBe("note\nmore\n");
	expect(await readFile(join(first, "old.txt"), "latin1")).toBe("caf\xe9");
});

it("syncs pictures and other files", async () => {
	const vault = await newVault();
	const [first, second] = [join(folder, "files"), join(folder, "files copy")];
	for (const path of [first, second]) await livewire("pair", path, invitationLink({ ...vault, code: await invite(vault) }));
	const picture = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 128]);
	await mkdir(join(first, "deep/er"), { recursive: true });
	for (const name of ["a.png", "deep/er/b.png", "gone.pdf", "both.png"]) await writeFile(join(first, name), Buffer.concat([picture, Buffer.from(name)]));
	await livewire("sync", first);
	await livewire("sync", second);
	expect(await readFile(join(second, "deep/er/b.png"))).toEqual(Buffer.concat([picture, Buffer.from("deep/er/b.png")]));

	await rename(join(second, "deep/er/b.png"), join(second, "b.png"));
	for (const path of ["deep", "gone.pdf"]) await rm(join(second, path), { recursive: true });
	await writeFile(join(second, "both.png"), "second");
	await writeFile(join(first, "both.png"), "first");
	// Found by its time alone.
	await writeFile(join(second, "a.png"), Buffer.concat([picture, Buffer.from("b.png")]));
	await utimes(join(second, "a.png"), new Date(), new Date(Date.now() - 60_000));
	for (const path of [second, first, second]) expect((await livewire("sync", path)).stderr).toBe("");
	const names = async (path: string) => (await readdir(path)).filter((name) => !name.startsWith(".")).sort();
	const found = await names(first);
	expect(found).toEqual(await names(second));
	expect(found.filter((name) => !name.includes("conflict"))).toEqual(["a.png", "b.png", "both.png"]);
	expect(await readFile(join(first, "both.png"), "utf8")).toBe("second");
	expect(await readFile(join(second, found.find((name) => name.includes("conflict"))!), "utf8")).toBe("first");
	expect(await readFile(join(first, "a.png"))).toEqual(Buffer.concat([picture, Buffer.from("b.png")]));
});

it("is listed once when a folder is paired again", async () => {
	const vault = await newVault();
	for (const name of ["Old name", "New name"]) {
		await livewire("pair", join(folder, "again"), invitationLink({ ...vault, code: await invite(vault) }), "--name", name);
	}
	const { reply } = await call(vault, { type: "devices", request: undefined });
	expect((reply as { result: { name: string }[] }).result.map((device) => device.name)).toEqual(["First device", "New name"]);
});

it("explains what is wrong", async () => {
	await expect(livewire("sync", join(folder, "nothing"))).rejects.toThrow(/is not connected yet/);
	await expect(livewire("pair", join(folder, "nothing"), "https://example.com")).rejects.toThrow(/not a pairing link/);
	await expect(livewire()).rejects.toThrow(/Usage/);
});
