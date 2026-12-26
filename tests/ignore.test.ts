import { afterEach, describe, expect, it } from "vitest";

import { OutdatedServer } from "../client/engine.ts";
import { IgnoreRules, joinRules } from "../client/ignore.ts";
import { IGNORE_FILE } from "../src/protocol.ts";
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

/** Every path the server has ever been told about, unless it was erased since. */
async function everSent(vault: Connection): Promise<string[]> {
	const { reply } = await call(vault, { type: "list", request: { ignoreFile: true } });
	return (reply as { result: { path: string }[] }).result.map(({ path }) => path).sort();
}

const RULES = "private/\n";

describe("the ignore file", () => {
	it("keeps notes from being sent, also by a device that only just joined", async () => {
		const vault = await newVault();
		const laptop = device(vault, { [IGNORE_FILE]: RULES, "private/a.md": "laptop", "b.md": "shared" });
		const phone = device(vault, { "private/c.md": "phone" });
		await laptop.online();
		await phone.online();
		expect(phone.files.get(IGNORE_FILE)).toBe(RULES);
		expect(phone.files.get("b.md")).toBe("shared");
		expect(await everSent(vault)).toEqual([IGNORE_FILE, "b.md"]);

		await phone.save("private/c.md", "phone, edited");
		await phone.save("private/new.md", "new");
		await phone.delete("private/c.md");
		expect(await everSent(vault)).toEqual([IGNORE_FILE, "b.md"]);
		expect([...laptop.errors, ...phone.errors]).toEqual([]);
	});

	it("keeps notes from being fetched", async () => {
		const vault = await newVault();
		const laptop = device(vault, { "private/a.md": "a", "b.md": "b" });
		await laptop.online();
		await laptop.ignore(RULES);
		await until(async () => (await serverPaths(vault)).includes(IGNORE_FILE));
		const phone = device(vault);
		await phone.online();
		expect([...phone.files.keys()].sort()).toEqual([IGNORE_FILE, "b.md"]);
	});

	it("counts from the moment it is saved, without deleting anything", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "private/a.md": "one" }), device(vault)];
		await laptop.online();
		await phone.online();
		// Nothing tells the engine about the new rule before the note is saved.
		laptop.files.set(IGNORE_FILE, RULES);
		await laptop.save("private/a.md", "one, then a secret");
		await until(() => phone.files.get(IGNORE_FILE) === RULES);
		await phone.save("private/a.md", "one, then another");
		await sleep(100);
		expect(laptop.files.get("private/a.md")).toBe("one, then a secret");
		expect(phone.files.get("private/a.md")).toBe("one, then another");
		const newcomer = device(vault);
		newcomer.files.set(IGNORE_FILE, "");
		await newcomer.online();
		expect([...newcomer.files.values()].join()).not.toContain("secret");
	});

	it("merges what both devices wrote once a rule is removed", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "private/a.md": "one\ntwo\n" }), device(vault)];
		await laptop.online();
		await phone.online();
		await laptop.ignore(RULES);
		await until(() => phone.files.get(IGNORE_FILE) === RULES);
		await phone.settled();
		await laptop.save("private/a.md", "zero\none\ntwo\n");
		await phone.save("private/a.md", "one\ntwo\nthree\n");
		await laptop.ignore("");
		await until(() => [laptop, phone].every(({ files }) => files.get("private/a.md") === "zero\none\ntwo\nthree\n"));
		expect(laptop.files.size).toBe(2);
		expect(phone.files.size).toBe(2);
	});

	it("does not send what is typed in a note that was open when it became ignored", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "private/a.md": "one" }), device(vault)];
		await laptop.online();
		await phone.online();
		const note = await laptop.open("private/a.md");
		note.content.insert(3, " two");
		await until(() => phone.files.get("private/a.md") === "one two");
		laptop.files.set(IGNORE_FILE, RULES);
		note.content.insert(7, " secret");
		await sleep(200);
		expect(laptop.files.get("private/a.md")).toBe("one two secret");
		expect(phone.files.get("private/a.md")).toBe("one two");
	});

	it("removes a note from other devices when it moves to where notes are ignored, and brings it back after", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { [IGNORE_FILE]: RULES, "a.md": "text" }), device(vault)];
		await laptop.online();
		await phone.online();
		await laptop.rename("a.md", "private/a.md");
		await until(() => !phone.files.has("a.md"));
		expect(phone.trash.get("a.md")).toBe("text");
		expect(laptop.files.get("private/a.md")).toBe("text");
		expect(await serverPaths(vault)).toEqual([IGNORE_FILE]);

		await laptop.rename("private/a.md", "a.md");
		await until(() => phone.files.get("a.md") === "text");
		expect(await everSent(vault)).not.toContain("private/a.md");
	});

	it("notices notes that moved while the app was closed", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { [IGNORE_FILE]: RULES, "a.md": "hidden later", "private/b.md": "shown later" }), device(vault)];
		await laptop.online();
		await phone.online();
		laptop.offline();
		for (const [from, to] of [["a.md", "private/a.md"], ["private/b.md", "b.md"]] as const) {
			laptop.files.set(to, laptop.files.get(from)!);
			laptop.files.delete(from);
		}
		laptop.restart();
		await laptop.online();
		await until(() => !phone.files.has("a.md") && phone.files.get("b.md") === "shown later");
		expect(await serverPaths(vault)).toEqual([IGNORE_FILE, "b.md"]);
	});

	it("leaves other devices their copy when an ignored note is deleted", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "private/a.md": "a", "private/b.md": "b" }), device(vault)];
		await laptop.online();
		await phone.online();
		await laptop.ignore(RULES);
		await until(() => phone.files.get(IGNORE_FILE) === RULES);
		await laptop.delete("private/a.md");
		laptop.offline();
		laptop.files.delete("private/b.md");
		laptop.restart();
		await laptop.online();
		await phone.engine.syncAll();
		expect([...phone.files.keys()].sort()).toEqual([IGNORE_FILE, "private/a.md", "private/b.md"]);
		expect([...laptop.files.keys()]).toEqual([IGNORE_FILE]);
	});

	it("has the rules of both devices if each already had one", async () => {
		const vault = await newVault();
		const laptop = device(vault, { [IGNORE_FILE]: "one/\nboth/", "two/a.md": "sent, since only the phone ignores it" });
		const phone = device(vault, { [IGNORE_FILE]: "both/\ntwo/\n", "one/b.md": "never sent", "two/c.md": "never sent" });
		await laptop.online();
		await phone.online();
		await until(() => laptop.files.get(IGNORE_FILE) === "one/\nboth/\ntwo/\n");
		expect(phone.files.get(IGNORE_FILE)).toBe("one/\nboth/\ntwo/\n");
		expect(await everSent(vault)).toEqual([IGNORE_FILE, "two/a.md"]);
		expect([...phone.files.keys()].sort()).toEqual([IGNORE_FILE, "one/b.md", "two/c.md"]);
	});

	it("is deleted everywhere when it is deleted, and notes sync again", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { [IGNORE_FILE]: RULES, "private/a.md": "a" }), device(vault)];
		await laptop.online();
		await phone.online();
		laptop.files.delete(IGNORE_FILE);
		await laptop.engine.checkRules();
		await until(() => !phone.files.has(IGNORE_FILE) && phone.files.get("private/a.md") === "a");
		expect(phone.trash.get(IGNORE_FILE)).toBe(RULES);
	});

	it("is not shown to plugins that do not know it, because they would delete it", async () => {
		const vault = await newVault();
		await device(vault, { [IGNORE_FILE]: RULES, "a.md": "a" }).online();
		const { reply } = await call(vault, { type: "list", request: undefined });
		expect((reply as { result: { path: string }[] }).result.map(({ path }) => path)).toEqual(["a.md"]);
	});

	it("stops the sync if the server is too old for it", async () => {
		const vault = await newVault();
		const laptop = device(vault, { [IGNORE_FILE]: RULES, "a.md": "a" });
		laptop.oldServer = true;
		await expect(laptop.online()).rejects.toThrow(OutdatedServer);
		expect(await everSent(vault)).toEqual([]);

		laptop.oldServer = false;
		await laptop.engine.syncAll();
		expect(await everSent(vault)).toEqual([IGNORE_FILE, "a.md"]);
	});
});

describe("rules", () => {
	it("work as in .gitignore", () => {
		const rules = new IgnoreRules();
		rules.update("\uFEFFsecret.md\r\n# a comment\n/top/\n*.draft.md\n!kept.draft.md\n");
		const covered = ["secret.md", "a/secret.md", "top/a.md", "a/top/b.md", "x.draft.md", "a/kept.draft.md", "# a comment"].filter((path) => rules.cover(path));
		expect(covered).toEqual(["secret.md", "a/secret.md", "top/a.md", "x.draft.md"]);
	});

	it("never cover the file they are in", () => {
		const rules = new IgnoreRules();
		rules.update("*\n");
		expect([rules.cover(IGNORE_FILE), rules.cover("a.md")]).toEqual([false, true]);
	});

	it("are joined without repeating any", () => {
		expect(joinRules("a\nb", "b\n\nc\n")).toBe("a\nb\nc\n");
		expect(joinRules("a\nb\n", "b")).toBe("a\nb\n");
		expect(joinRules("", "a")).toBe("a\n");
	});
});
