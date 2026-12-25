import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, expect, inject, it } from "vitest";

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

it("syncs folders both ways", async () => {
	const vault = `test-${crypto.randomUUID()}`;
	const sync = (name: string) =>
		run("node", [join(folder, "notes-sync.mjs"), join(folder, name), "--server", inject("server"), "--vault", vault]);

	await sync("a");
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
