import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";

import { Note, REMOTE } from "../client/note.ts";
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

const same = (a: Device, b: Device) => () => JSON.stringify([...a.files].sort()) === JSON.stringify([...b.files].sort());

describe("whole notes", () => {
	it("copies a vault to a new device", async () => {
		const vault = await newVault();
		const files = Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`folder ${i % 20}/note ${i}.md`, `# Note ${i}\n\nÅ 🎄\n`]));
		const laptop = device(vault, files);
		const phone = device(vault);
		await laptop.online();
		await phone.online();
		expect(Object.fromEntries(phone.files)).toEqual(files);
		expect([...laptop.errors, ...phone.errors]).toEqual([]);
	});

	it("sends a saved file to a connected device", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "a.md": "one" }), device(vault)];
		await laptop.online();
		await phone.online();
		await laptop.save("a.md", "one two");
		await laptop.save("new.md", "new");
		await until(() => phone.files.get("a.md") === "one two" && phone.files.get("new.md") === "new");
	});

	it("keeps a copy when two devices already have different notes with the same name", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "a.md": "laptop" }), device(vault, { "a.md": "phone" })];
		await laptop.online();
		await phone.online();
		await until(same(laptop, phone));
		expect(phone.files.get("a.md")).toBe("laptop");
		expect([...phone.files.values()].sort()).toEqual(["laptop", "phone"]);
	});

	it("adopts identical notes without making copies", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "a.md": "same" }), device(vault, { "a.md": "same" })];
		await laptop.online();
		await phone.online();
		await phone.save("a.md", "same, edited");
		await until(() => laptop.files.get("a.md") === "same, edited");
		expect(phone.files.size).toBe(1);
	});

	it("never touches hidden folders or paths outside the vault", async () => {
		const vault = await newVault();
		const laptop = device(vault, { ".obsidian/plugins/x.md": "no", ".git/a.md": "no", "a.md": "yes" });
		await laptop.online();
		expect(await serverPaths(vault)).toEqual(["a.md"]);
		const escape = await call(vault, { type: "sync", request: { id: "a", path: "../a.md", version: 0, vector: "", update: "AAA=" } });
		expect(escape.reply).toEqual({ error: "Error: Cannot sync path: ../a.md" });
	});
});

describe("merging a file change into a note that moved on", () => {
	const merge = (before: string, note: string, after: string) => {
		const merged = new Note("a");
		merged.edit(note);
		merged.edit(after, before);
		return merged.text;
	};

	it("keeps both changes", () => {
		expect(merge("one\ntwo\n", "zero\none\ntwo\n", "one\ntwo\nthree\n")).toBe("zero\none\ntwo\nthree\n");
		expect(merge("one\ntwo\n", "one\ntwo\nthree\n", "two\n")).toBe("two\nthree\n");
		expect(merge("a b c", "a c", "a b c d")).toBe("a c d");
		expect(merge("", "remote", "local")).toMatch(/^(remotelocal|localremote)$/);
	});

	it("does not repeat a short line that both changes left alone", () => {
		const merged = merge("milk\na line that goes away\n", "from the phone\nmilk\nalso from the phone\na line that goes away\n", "from the laptop\nmilk\n");
		expect(merged.split("\n").sort()).toEqual(["", "also from the phone", "from the laptop", "from the phone", "milk"]);
	});

	it("does not repeat a short line that two devices edited around while offline", () => {
		const [laptop, phone] = [new Note("a"), new Note("a")];
		laptop.edit("the first line\nmilk\nthe last line\n");
		Y.applyUpdate(phone.doc, Y.encodeStateAsUpdate(laptop.doc), REMOTE);
		laptop.edit("laptop above\nmilk\nlaptop below\n");
		phone.edit("phone above\nmilk\nphone below\n");
		Y.applyUpdate(phone.doc, Y.encodeStateAsUpdate(laptop.doc), REMOTE);
		expect(phone.text.match(/milk/g)).toHaveLength(1);
	});

	it("handles notes with more different lines than there are characters", () => {
		for (const count of [60_000, 70_000]) {
			const lines = Array.from({ length: count }, (_, index) => `line ${index}\n`);
			const before = lines.join("");
			expect(merge(before, `phone\n${before}`, `${before}laptop\n`) === `phone\n${before}laptop\n`).toBe(true);
			const changed = lines.with(count - 5, "changed\n").toSpliced(10, 1).join("");
			expect(merge(before, before, changed) === changed).toBe(true);
		}
	});

	it("matches the new text exactly when nothing else changed", () => {
		for (const [before, after] of [["", "a"], ["a", ""], ["one two three", "three two one 🎄"], ["🎄🎅", "🎅"]] as const) {
			expect(merge(before, before, after)).toBe(after);
		}
	});
});

describe("offline", () => {
	it("merges edits both devices made to the same note while offline", async () => {
		const vault = await newVault();
		const laptop = device(vault, { "a.md": "top\n\nmiddle\n\nbottom\n" });
		const phone = device(vault);
		await laptop.online();
		await phone.online();
		laptop.offline();
		phone.offline();
		await laptop.save("a.md", "top from laptop\n\nmiddle\n\nbottom\n");
		await phone.save("a.md", "top\n\nmiddle\n\nbottom from phone\n");
		await phone.save("made offline.md", "hello");
		await laptop.online();
		await phone.online();
		await until(same(laptop, phone));
		expect(laptop.files.get("a.md")).toBe("top from laptop\n\nmiddle\n\nbottom from phone\n");
		expect(laptop.files.get("made offline.md")).toBe("hello");
	});

	it("keeps offline edits when the app is closed before reconnecting", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "a.md": "one" }), device(vault)];
		await laptop.online();
		await phone.online();
		laptop.offline();
		const note = await laptop.open("a.md");
		note.content.insert(3, " two");
		await sleep(100);
		await laptop.settled();
		laptop.restart();
		await laptop.online();
		await until(() => phone.files.get("a.md") === "one two");
		expect(laptop.files.get("a.md")).toBe("one two");
	});

	it("picks up a file changed while the app was closed", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "a.md": "one" }), device(vault)];
		await laptop.online();
		await phone.online();
		laptop.offline();
		laptop.files.set("a.md", "changed by git");
		await phone.save("a.md", "one, phone");
		laptop.restart();
		await laptop.online();
		await until(same(laptop, phone));
		// Either edit may come first, but neither may be lost or broken up.
		expect(laptop.files.get("a.md")).toContain("changed by git");
		expect(laptop.files.get("a.md")).toContain(", phone");
	});
});

describe("moving and deleting", () => {
	const pair = async (files: Record<string, string>) => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, files), device(vault)];
		await laptop.online();
		await phone.online();
		return { vault, laptop, phone };
	};
	const paths = (of: Device) => [...of.files.keys()].sort();

	it("moves a note on the other device", async () => {
		const { laptop, phone } = await pair({ "Untitled.md": "" });
		await laptop.rename("Untitled.md", "Ideas/Boat.md");
		await until(() => paths(phone).join() === "Ideas/Boat.md");
		await laptop.save("Untitled.md", "another");
		await until(() => phone.files.get("Untitled.md") === "another");
		await phone.save("Ideas/Boat.md", "from phone");
		await until(() => laptop.files.get("Ideas/Boat.md") === "from phone");
	});

	it("deletes a note on the other device, keeping it in the trash", async () => {
		const { laptop, phone } = await pair({ "a.md": "text", "b.md": "stays" });
		await laptop.delete("a.md");
		await until(() => paths(phone).join() === "b.md");
		expect(phone.trash.get("a.md")).toBe("text");
		await laptop.save("a.md", "new note with the old name");
		await until(() => phone.files.get("a.md") === "new note with the old name");
	});

	it("keeps typing that happens while another device moves the note", async () => {
		const { laptop, phone } = await pair({ "a.md": "start" });
		const [left, right] = [await laptop.open("a.md"), await phone.open("a.md")];
		phone.offline();
		right.content.insert(5, " phone");
		await laptop.rename("a.md", "b.md");
		left.content.insert(0, "laptop ");
		await phone.online();
		await until(() => left.text === "laptop start phone" && right.text === left.text);
		expect(paths(phone)).toEqual(["b.md"]);
	});

	it("brings a deleted note back if another device edited it offline", async () => {
		const { laptop, phone } = await pair({ "a.md": "text" });
		phone.offline();
		await phone.save("a.md", "text edited");
		await laptop.delete("a.md");
		await phone.online();
		await until(() => laptop.files.get("a.md") === "text edited");
		expect(phone.files.get("a.md")).toBe("text edited");
	});

	it("brings a note back whole if it is deleted while someone types in it", async () => {
		const { laptop, phone } = await pair({ "a.md": "one two three" });
		const note = await phone.open("a.md");
		note.content.insert(3, " and a half");
		await laptop.delete("a.md");
		await until(() => laptop.files.get("a.md") === "one and a half two three");
		note.content.insert(0, "zero ");
		await until(() => laptop.files.get("a.md") === "zero one and a half two three");
		expect(Object.fromEntries(phone.files)).toEqual(Object.fromEntries(laptop.files));
	});

	it("agrees on the text of a note that comes back without a change its device had not seen", async () => {
		const { laptop, phone } = await pair({ "a.md": "keep secret end" });
		phone.offline();
		await phone.save("a.md", "keep secret end, phone");
		await laptop.save("a.md", "keep end");
		// The server deletes the note, but the laptop never hears that it did.
		laptop.beforeReply = async () => {
			laptop.offline();
			throw new Error("Cut off");
		};
		await laptop.delete("a.md");
		laptop.beforeReply = async () => {};
		await phone.online();
		await laptop.online();
		await until(same(laptop, phone));
		expect(laptop.files.get("a.md")).toBe("keep end, phone");
	});

	it("brings a note back with the edits that everyone else had seen", async () => {
		const { vault, laptop, phone } = await pair({ "a.md": "one" });
		const tablet = device(vault);
		await tablet.online();
		tablet.offline();
		await tablet.save("a.md", "one, tablet");
		await laptop.save("a.md", "zero one");
		await until(() => phone.files.get("a.md") === "zero one");
		await laptop.delete("a.md");
		await tablet.online();
		for (const each of [laptop, phone, tablet]) await until(() => each.files.get("a.md") === "zero one, tablet");
	});

	it("leaves a note deleted if both devices deleted it, even after an edit that was never sent", async () => {
		const { vault, laptop, phone } = await pair({ "a.md": "text" });
		phone.offline();
		await phone.save("a.md", "text edited");
		await phone.delete("a.md");
		await laptop.delete("a.md");
		await phone.online();
		await phone.settled();
		expect(await serverPaths(vault)).toEqual([]);
		expect([...paths(laptop), ...paths(phone)]).toEqual([]);
	});

	it("does not delete a note that changed since the deleting device last saw it", async () => {
		const { laptop, phone } = await pair({ "a.md": "text" });
		laptop.offline();
		await laptop.delete("a.md");
		await phone.save("a.md", "text edited");
		await laptop.online();
		await until(same(laptop, phone));
		expect(laptop.files.get("a.md")).toBe("text edited");
	});

	it("keeps both notes when two devices give them the same name", async () => {
		const { laptop, phone } = await pair({ "a.md": "A", "b.md": "B" });
		laptop.offline();
		phone.offline();
		await laptop.rename("a.md", "same.md");
		await phone.rename("b.md", "same.md");
		await laptop.online();
		await phone.online();
		await until(same(laptop, phone));
		expect([...phone.files.values()].sort()).toEqual(["A", "B"]);
	});

	it("agrees on names after losing the connection while making room for another note", async () => {
		const { laptop, phone } = await pair({ "a.md": "A", "b.md": "B" });
		phone.offline();
		await laptop.rename("a.md", "same.md");
		await phone.rename("b.md", "same.md");
		phone.beforeReply = async ({ path }) => {
			if (path !== "same.md") return;
			await until(() => phone.files.get("same.md") === "A");
			phone.offline();
		};
		await phone.online();
		await phone.settled();
		expect(paths(phone)).toEqual([expect.stringContaining("conflict"), "same.md"]);

		await phone.online();
		await until(same(laptop, phone));
		expect(Object.fromEntries(phone.files)).toEqual({ "same.md": "A", "same 2.md": "B" });
	});

	it("does not mix up two notes when the command is cut off while making room for one", async () => {
		const { laptop, phone: command } = await pair({ "a.md": "A", "b.md": "B" });
		command.watchesFiles = false;
		command.offline();
		await laptop.rename("a.md", "same.md");
		await command.rename("b.md", "same.md");
		command.beforeReply = async ({ path }) => {
			if (path !== "same.md") return;
			await until(() => command.files.get("same.md") === "A");
			command.offline();
			throw new Error("Cut off");
		};
		await command.online();
		await command.settled();

		command.beforeReply = async () => {};
		command.restart();
		await command.online();
		await command.settled();
		await until(same(laptop, command));
		expect([...command.files.values()].sort()).toEqual(["A", "B"]);
	});

	it("handles two notes swapping names", async () => {
		const { laptop, phone } = await pair({ "a.md": "A", "b.md": "B" });
		phone.offline();
		await laptop.rename("a.md", "c.md");
		await laptop.rename("b.md", "a.md");
		await laptop.rename("c.md", "b.md");
		await phone.online();
		await until(same(laptop, phone));
		expect(Object.fromEntries(phone.files)).toEqual({ "a.md": "B", "b.md": "A" });
	});

	it("notices notes moved and deleted while the app was closed", async () => {
		const { laptop, phone } = await pair({ "a.md": "A", "b.md": "B", "c.md": "C" });
		laptop.offline();
		laptop.files.delete("a.md");
		laptop.files.delete("b.md");
		laptop.files.set("moved/b.md", "B");
		laptop.restart();
		await laptop.online();
		await until(() => paths(phone).join() === "c.md,moved/b.md");
		expect(phone.trash.has("a.md")).toBe(true);
		expect(phone.trash.has("b.md")).toBe(false);
	});

	it("restores notes instead of deleting them everywhere when most of a vault vanishes", async () => {
		const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`${i}.md`, `note ${i}`]));
		const { laptop, phone } = await pair(files);
		laptop.offline();
		laptop.files.clear();
		laptop.restart();
		await laptop.online();
		await until(same(laptop, phone));
		expect(Object.fromEntries(phone.files)).toEqual(files);
	});

	it("keeps deletions and moves made offline when the app is closed before reconnecting", async () => {
		const { laptop, phone } = await pair({ "a.md": "A", "b.md": "B" });
		laptop.offline();
		await laptop.delete("a.md");
		await laptop.rename("b.md", "c.md");
		await laptop.save("draft.md", "made and removed offline");
		await laptop.delete("draft.md");
		laptop.restart();
		await laptop.online();
		await until(() => paths(phone).join() === "c.md");
		expect(paths(laptop)).toEqual(["c.md"]);
	});
});

describe("live", () => {
	it("shows typing on the other device", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "a.md": "" }), device(vault)];
		await laptop.online();
		await phone.online();
		const [left, right] = [await laptop.open("a.md"), await phone.open("a.md")];
		const sent: number[] = [];
		const delays: number[] = [];
		right.content.observe(() => {
			while (delays.length < right.text.length) delays.push(performance.now() - sent[delays.length]!);
		});
		for (let i = 0; i < 100; i++) {
			sent.push(performance.now());
			left.content.insert(i, "x");
			await sleep(40);
		}
		await until(() => right.text === left.text);
		delays.sort((a, b) => a - b);
		console.log(`Typing delay: median ${Math.round(delays[50]!)} ms, worst ${Math.round(delays[99]!)} ms`);
		expect(delays[50]).toBeLessThan(150);
		await until(() => phone.files.get("a.md") === left.text);
	});

	it("ends up the same after both type at once with dropped connections", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "a.md": "start ".repeat(50) }), device(vault)];
		await laptop.online();
		await phone.online();
		const type = async (on: Device, tag: string) => {
			const note = await on.open("a.md");
			for (let i = 0; i < 300; i++) {
				const at = Math.floor(Math.random() * note.text.length);
				if (i % 7 === 0) note.content.delete(at, Math.min(3, note.text.length - at));
				else note.content.insert(at, `${tag}${i} `);
				if (i % 90 === 40) on.offline();
				if (i % 90 === 60) void on.online();
				await sleep(10);
			}
			await on.online();
			return note;
		};
		const [left, right] = await Promise.all([type(laptop, "L"), type(phone, "P")]);
		await until(() => left.text === right.text && laptop.files.get("a.md") === left.text && same(laptop, phone)());
		expect(laptop.files.size).toBe(1);
	});

	it("sends everything typed while earlier typing is being stored and sent", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "a.md": "" }), device(vault)];
		laptop.storeDelayMs = 5;
		await laptop.online();
		await phone.online();
		const note = await laptop.open("a.md");
		for (let i = 0; i < 400; i++) {
			note.content.insert(note.text.length, `${i} `);
			await sleep(2);
		}
		await until(() => phone.files.get("a.md") === note.text);
	});

	it("does not repeat text that was being saved when its editor was attached", async () => {
		const laptop = device(await newVault(), { "a.md": "one" });
		await laptop.online();
		// Typed and being saved before the editor was attached, and not in the file yet.
		let note: Note | undefined;
		const editor = { text: "one two", saved: "one two", saving: true };
		await laptop.engine.attach("a.md", () => editor, (attached) => (note = attached));
		laptop.files.set("a.md", "one two");
		// The pane switches away and back, and saves more, all before the first request is done.
		const detached = laptop.engine.detach(note!);
		laptop.files.set("a.md", "one two three");
		await detached;
		await laptop.engine.fileChanged("a.md");
		await laptop.settled();
		expect(laptop.files.get("a.md")).toBe("one two three");
	});

	it("repairs a server that is missing an edit", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "a.md": "one" }), device(vault)];
		await laptop.online();
		await phone.online();
		laptop.offline();
		await laptop.save("a.md", "one two");
		laptop.forgetPending();
		await phone.save("b.md", "unrelated");
		await phone.save("a.md", "zero one");
		await laptop.online();
		await until(() => phone.files.get("a.md") === "zero one two");
	});

	it("reaches a device where the note is not open", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "a.md": "one" }), device(vault)];
		await laptop.online();
		await phone.online();
		const note = await laptop.open("a.md");
		note.content.insert(3, " two");
		await until(() => phone.files.get("a.md") === "one two");
	});
});
