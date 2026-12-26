import { afterEach, describe, expect, it } from "vitest";

import { OutdatedServer } from "../client/engine.ts";
import { Note } from "../client/note.ts";
import { NotSynced, readText } from "../client/text.ts";
import { isSyncable, withSuffix } from "../src/protocol.ts";
import type { Connection } from "../src/protocol.ts";
import { Device, sleep, until } from "./device.ts";
import { call, newVault, paths as serverPaths } from "./vault.ts";

const devices: Device[] = [];

function device(vault: Connection, files?: Record<string, string>): Device {
	const created = new Device(vault, files);
	devices.push(created);
	return created;
}

afterEach(() => {
	for (const created of devices.splice(0)) created.offline();
});

const list = async (vault: Connection, request: object) => {
	const { reply } = await call(vault, { type: "list", request });
	return (reply as { result: { path: string }[] }).result.map(({ path }) => path).sort();
};

describe("text files other than notes", () => {
	it("sync, move, delete and merge like notes", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "todo.txt": "one\ntwo\n", "scripts/Run.SH": "echo 1\n", "table.csv": "\uFEFFa,b\n" }), device(vault)];
		await laptop.online();
		await phone.online();
		expect([...phone.files].sort()).toEqual([...laptop.files].sort());

		phone.offline();
		await phone.save("todo.txt", "zero\none\ntwo\n");
		await laptop.save("todo.txt", "one\ntwo\nthree\n");
		await phone.online();
		await until(() => [laptop, phone].every(({ files }) => files.get("todo.txt") === "zero\none\ntwo\nthree\n"));

		await laptop.rename("todo.txt", "done.txt");
		await laptop.delete("table.csv");
		await until(() => phone.files.has("done.txt") && !phone.files.has("table.csv"));
		expect([...phone.files.keys()].sort()).toEqual(["done.txt", "scripts/Run.SH"]);
		expect(laptop.errors).toEqual([]);
	});

	it("leave out types that could break when merged", async () => {
		const vault = await newVault();
		await device(vault, { "a.json": "{}", "b.canvas": "{}", "c.png": "x", "noext": "x", ".env": "x", ".txt": "x", "d.txt": "x" }).online();
		expect(await serverPaths(vault)).toEqual(["d.txt"]);
	});

	it("keep their type when a copy is made", () => {
		expect(["a.b/c.txt", "a/b.md", ".livewireignore", "a.b/c"].map((path) => withSuffix(path, "2"))).toEqual([
			"a.b/c 2.txt",
			"a/b 2.md",
			"livewireignore 2.md",
			"a.b/c 2",
		]);
		expect(["a.TXT", "a.txt/b", "txt", "a/.txt", "../a.txt"].map(isSyncable)).toEqual([true, false, false, false, false]);
	});

	it("are not shown to plugins that do not know them, because they would delete them", async () => {
		const vault = await newVault();
		await device(vault, { "a.md": "a", "b.txt": "b" }).online();
		expect(await list(vault, { ignoreFile: true })).toEqual(["a.md"]);
		expect(await list(vault, { ignoreFile: true, textFiles: true })).toEqual(["a.md", "b.txt"]);
	});

	it("stay on the device if the server is too old, while notes sync", async () => {
		const vault = await newVault();
		const laptop = device(vault, { "a.md": "a", "b.txt": "b" });
		laptop.oldServer = true;
		await expect(laptop.online()).rejects.toThrow(OutdatedServer);
		await laptop.save("b.txt", "b, edited");
		expect(await serverPaths(vault)).toEqual(["a.md"]);
		expect(laptop.errors).toEqual([]);

		laptop.oldServer = false;
		await laptop.engine.syncAll();
		expect((await serverPaths(vault)).sort()).toEqual(["a.md", "b.txt"]);
	});
});

describe("large text files", () => {
	const lines = (count: number, seed: string) => Array.from({ length: count }, (_, index) => `${index},${seed},${(index * 7919) % 1000}\n`).join("");

	it("sync, also when another program rewrites them again and again", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "big.csv": lines(250_000, "first") }), device(vault)];
		expect(laptop.files.get("big.csv")!.length).toBeGreaterThan(3_500_000);
		await laptop.online();
		await phone.online();
		for (const seed of ["second", "third", "fourth"]) await laptop.save("big.csv", lines(200_000, seed));
		await until(() => phone.files.get("big.csv") === lines(200_000, "fourth"));
		const tablet = device(vault);
		await tablet.online();
		expect(tablet.files.get("big.csv") === lines(200_000, "fourth")).toBe(true);
		expect([...laptop.errors, ...phone.errors, ...tablet.errors]).toEqual([]);
	});

	it("are left alone once they are too large, and sync again when they are not", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "log.txt": "small\n", "huge.txt": "x".repeat(5_000_001) }), device(vault)];
		await laptop.online();
		await phone.online();
		expect([...phone.files.keys()]).toEqual(["log.txt"]);
		expect([...laptop.engine.notSynced]).toEqual([["huge.txt", "It is larger than 5 MB"]]);

		const grown = "y\n".repeat(3_000_000);
		await laptop.save("log.txt", grown);
		await phone.save("log.txt", "small\nfrom the phone\n");
		await sleep(200);
		laptop.offline();
		await laptop.online();
		// Never replaced by the older, smaller copy.
		expect(laptop.files.get("log.txt") === grown).toBe(true);
		expect([...laptop.engine.notSynced.keys()].sort()).toEqual(["huge.txt", "log.txt"]);

		await laptop.save("log.txt", "small\nfrom the laptop\n");
		await laptop.delete("huge.txt");
		await until(() => laptop.files.get("log.txt") === phone.files.get("log.txt"));
		expect(phone.files.get("log.txt")!.split("\n").sort()).toEqual(["", "from the laptop", "from the phone", "small"]);
		expect(laptop.engine.notSynced.size).toBe(0);
		expect([...laptop.errors, ...phone.errors]).toEqual([]);
	});

	it("do not take long to compare when all of it changed", () => {
		const note = new Note("a");
		const [before, after] = [lines(20_000, "before"), lines(20_000, "after")];
		note.edit(before);
		const start = performance.now();
		note.edit(after);
		expect(performance.now() - start).toBeLessThan(5000);
		expect(note.text === after).toBe(true);
	});
});

describe("reading a file", () => {
	it("refuses what is not text, because it would come out changed", () => {
		expect(() => readText("a.txt", new Uint8Array([0x63, 0x61, 0x66, 0xe9]))).toThrow(NotSynced);
		expect(readText("a.txt", new TextEncoder().encode("café 🎄"))).toBe("café 🎄");
	});

	it("keeps the mark that Excel needs, but leaves it out of notes as Obsidian does", () => {
		const bytes = new TextEncoder().encode("\uFEFFa");
		expect([readText("a.csv", bytes), readText("a.md", bytes)]).toEqual(["\uFEFFa", "a"]);
	});
});
