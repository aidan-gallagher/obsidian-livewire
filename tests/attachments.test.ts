import { afterEach, describe, expect, it } from "vitest";

import { hashOf } from "../client/attachments.ts";
import type { Bytes } from "../client/attachments.ts";
import { OutdatedServer } from "../client/engine.ts";
import { HttpRemote } from "../client/http.ts";
import { API, MAX_ATTACHMENT_BYTES } from "../src/protocol.ts";
import type { Connection } from "../src/protocol.ts";
import { Device, sleep, until } from "./device.ts";
import { call, newVault } from "./vault.ts";

const devices: Device[] = [];

function device(vault: Connection, files?: Record<string, string>): Device {
	const created = new Device(vault, files);
	devices.push(created);
	return created;
}

/** Two devices that already have the same files. */
async function pair(files: Record<string, string>): Promise<{ vault: Connection; laptop: Device; phone: Device }> {
	const vault = await newVault();
	const [laptop, phone] = [device(vault, files), device(vault)];
	await laptop.online();
	await phone.online();
	expect(view(phone)).toEqual(files);
	return { vault, laptop, phone };
}

const view = ({ files }: Device) => Object.fromEntries([...files].sort());
/** Conflict copies have the time in their name. */
const contents = (device: Device) => [...device.files.values()].sort();
const same = (...all: Device[]) => until(() => all.every((device) => JSON.stringify(view(device)) === JSON.stringify(view(all[0]!))));
const bytes = (text: string): Bytes => new TextEncoder().encode(text);
const onServer = async (vault: Connection) =>
	(await new HttpRemote(vault).attachments())
		.filter(({ hash }) => hash !== null)
		.map(({ path }) => path)
		.sort();

afterEach(async () => {
	for (const created of devices.splice(0)) {
		created.offline();
		created.attachments.stop();
		await created.settled();
	}
});

describe("files that cannot be merged", () => {
	it("sync as they are, whatever their type", async () => {
		const files = { "a.png": "picture", "b/c.canvas": "{}", "data.json": "[]", "LICENSE": "text", "empty.pdf": "", "note.md": "![[a.png]]" };
		const { vault, laptop, phone } = await pair(files);
		expect(await onServer(vault)).toEqual(["LICENSE", "a.png", "b/c.canvas", "data.json", "empty.pdf"]);

		await laptop.save("a.png", "better picture");
		await laptop.save("new.jpg", "new");
		await until(() => phone.files.get("a.png") === "better picture" && phone.files.get("new.jpg") === "new");
		await phone.delete("data.json");
		await until(() => !laptop.files.has("data.json"));
		expect(laptop.trash.get("data.json")).toBe("[]");
		expect(view(laptop)).toEqual(view(phone));
		expect([...laptop.errors, ...phone.errors]).toEqual([]);
	});

	it("leave hidden files alone", async () => {
		const vault = await newVault();
		await device(vault, { ".obsidian/app.json": "{}", ".env": "secret", "a/.b/c.png": "x", "ok.png": "x" }).online();
		expect(await onServer(vault)).toEqual(["ok.png"]);
	});

	it("are read, sent and fetched only when they change", async () => {
		const { laptop, phone } = await pair({ "a.png": "a", "b.png": "b", "same.png": "a" });
		expect(laptop.uploads.length).toBeLessThanOrEqual(3);
		const [sent, fetched] = [laptop.uploads.length, phone.downloads.length];
		for (const each of [laptop, phone]) {
			each.offline();
			each.restart();
			await each.online();
		}
		await laptop.rename("a.png", "pictures/a.png");
		await laptop.save("copy.png", "b");
		await until(() => phone.files.has("pictures/a.png") && phone.files.has("copy.png"));
		expect([laptop.uploads.length, phone.downloads.length]).toEqual([sent, fetched + 1]);
		expect(phone.trashed).toEqual([]);
	});

	it("keep both versions if two devices changed one", async () => {
		const { laptop, phone } = await pair({ "a.png": "old" });
		laptop.offline();
		phone.offline();
		await laptop.save("a.png", "laptop's");
		await phone.save("a.png", "phone's");
		await laptop.online();
		await phone.online();
		await same(laptop, phone);
		expect(laptop.files.get("a.png")).toBe("laptop's");
		expect(contents(laptop)).toEqual(["laptop's", "phone's"]);
		expect([...laptop.files.keys()].every((path) => path.endsWith(".png"))).toBe(true);
	});

	it("make no copy if both have the same content", async () => {
		const vault = await newVault();
		const [laptop, phone] = [device(vault, { "a.png": "same", "b.png": "1" }), device(vault, { "a.png": "same", "b.png": "2" })];
		await Promise.all([laptop.online(), phone.online()]);
		await same(laptop, phone);
		expect(contents(laptop)).toEqual(["1", "2", "same"]);
	});

	it("come back if one device deletes a file that another changed", async () => {
		const { laptop, phone } = await pair({ "a.png": "old", "b.png": "old" });
		laptop.offline();
		phone.offline();
		await laptop.delete("a.png");
		await phone.save("a.png", "new");
		await phone.delete("b.png");
		await laptop.save("b.png", "new");
		await laptop.online();
		await phone.online();
		await same(laptop, phone);
		expect(view(laptop)).toEqual({ "a.png": "new", "b.png": "new" });
	});

	it("find out what happened while the app was closed", async () => {
		const { laptop, phone } = await pair({ "moved.png": "moved", "gone.png": "gone", "changed.png": "old", "note.md": "note" });
		laptop.offline();
		laptop.restart();
		laptop.files.move("moved.png", "new folder/moved.png");
		laptop.files.delete("gone.png");
		laptop.files.set("changed.png", "new");
		laptop.files.set("added.png", "added");
		const downloads = phone.downloads.length;
		await laptop.online();
		await until(() => phone.files.has("added.png"));
		await same(laptop, phone);
		expect(view(phone)).toEqual({ "added.png": "added", "changed.png": "new", "new folder/moved.png": "moved", "note.md": "note" });
		expect(phone.trashed).toEqual(["gone"]);
		expect(phone.downloads.length).toBe(downloads + 2);
	});

	it("come back if most vanish at once", async () => {
		const files = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`${index}.png`, `picture ${index}`]));
		const { laptop, phone } = await pair(files);
		laptop.offline();
		laptop.restart();
		laptop.files.clear();
		await laptop.online();
		expect(view(laptop)).toEqual(files);
		expect(view(phone)).toEqual(files);
	});

	it("swap places", async () => {
		const { laptop, phone } = await pair({ "a.png": "A", "b.png": "B" });
		await laptop.rename("a.png", "c.png");
		await laptop.rename("b.png", "a.png");
		await laptop.rename("c.png", "b.png");
		await same(laptop, phone);
		expect(view(phone)).toEqual({ "a.png": "B", "b.png": "A" });
	});

	it("get another name if two devices move files to the same place", async () => {
		const { laptop, phone } = await pair({ "a.png": "A", "b.png": "B" });
		laptop.offline();
		phone.offline();
		await laptop.rename("a.png", "c.png");
		await phone.rename("b.png", "c.png");
		await laptop.online();
		await phone.online();
		await same(laptop, phone);
		expect(contents(laptop)).toEqual(["A", "B"]);
		expect(laptop.files.get("c.png")).toBe("A");
	});

	it("change kind when their name does", async () => {
		const { laptop, phone } = await pair({ "a.txt": "text", "b.json": "{}" });
		await laptop.rename("a.txt", "a.dat");
		await laptop.rename("b.json", "b.md");
		await same(laptop, phone);
		expect(view(phone)).toEqual({ "a.dat": "text", "b.md": "{}" });
	});
});

describe("files that stay on their device", () => {
	it("are the ones the ignore file covers, also when a rule is added in the middle", async () => {
		const vault = await newVault();
		const laptop = device(vault, { ".livewireignore": "private/\n", "private/a.pdf": "secret", "b.pdf": "b" });
		await laptop.online();
		expect(await onServer(vault)).toEqual(["b.pdf"]);

		laptop.files.set(".livewireignore", "private/\n*.pem\n");
		await laptop.save("key.pem", "secret");
		await laptop.save("c.pdf", "c");
		expect(await onServer(vault)).toEqual(["b.pdf", "c.pdf"]);

		const phone = device(vault);
		await phone.online();
		await laptop.rename("b.pdf", "private/b.pdf");
		await until(() => !phone.files.has("b.pdf"));
		await laptop.rename("private/b.pdf", "b.pdf");
		await until(() => phone.files.get("b.pdf") === "b");
		expect(laptop.uploads).not.toContain(await hashOf(bytes("secret")));
	});

	it("are not sent if they become ignored while waiting", async () => {
		const vault = await newVault();
		const files = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`${index}.pdf`, `${index}`]));
		const laptop = device(vault, files);
		laptop.beforeTransfer = async () => {
			laptop.files.set(".livewireignore", "*.pdf\n");
			await sleep(20);
		};
		await laptop.online();
		await laptop.settled();
		expect(laptop.uploads.length).toBeLessThanOrEqual(3);
		expect(Object.keys(view(laptop)).length).toBe(7);
	});

	it("include one that grew too large, which no older copy replaces", async () => {
		const { laptop, phone } = await pair({ "film.mp4": "short" });
		const long = "x".repeat(MAX_ATTACHMENT_BYTES + 1);
		await laptop.save("film.mp4", long);
		await phone.save("film.mp4", "from the phone");
		await sleep(200);
		laptop.offline();
		laptop.restart();
		await laptop.online();
		expect(laptop.files.get("film.mp4") === long).toBe(true);
		expect([...laptop.files.keys()]).toEqual(["film.mp4"]);
		expect([...laptop.attachments.notSynced]).toEqual([["film.mp4", "It is larger than 50 MB"]]);

		await laptop.save("film.mp4", "cut");
		await same(laptop, phone);
		expect(contents(phone)).toEqual(["cut", "from the phone"]);
		expect(laptop.attachments.notSynced.size).toBe(0);
	});

	it("are all of them if the server is too old, while notes sync", async () => {
		const vault = await newVault();
		const laptop = device(vault, { "a.md": "a", "b.png": "b" });
		laptop.oldServer = true;
		await expect(laptop.online()).rejects.toThrow(OutdatedServer);
		await laptop.save("b.png", "changed");
		expect(await onServer(vault)).toEqual([]);

		laptop.oldServer = false;
		await laptop.sync();
		expect(await onServer(vault)).toEqual(["b.png"]);
		expect(laptop.errors).toEqual([]);
	});
});

describe("transfers", () => {
	it("run a few at a time, and files that someone looks at go first", async () => {
		const files = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`${index}.png`, `picture ${index}`]));
		const vault = await newVault();
		await device(vault, files).online();
		const phone = device(vault);
		Object.assign((phone.attachments as unknown as { options: object }).options, { wanted: () => new Set(["17.png"]) });
		let [now, most] = [0, 0];
		phone.beforeTransfer = async () => {
			most = Math.max(most, ++now);
			await sleep(5);
			now--;
		};
		await phone.online();
		expect(view(phone)).toEqual(files);
		expect(most).toBe(3);
		expect(phone.downloads.indexOf(await hashOf(bytes("picture 17")))).toBeLessThanOrEqual(3);
	});

	it("carry on after the connection was lost, without making anything twice", async () => {
		const files = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`${index}.png`, `picture ${index}`]));
		const vault = await newVault();
		const laptop = device(vault, files);
		let sent = 0;
		laptop.beforeTransfer = async () => {
			if (++sent === 4) laptop.offline();
		};
		await laptop.online().catch(() => {});
		laptop.restart();
		await laptop.online();
		expect(await onServer(vault)).toEqual(Object.keys(files).sort());
		const phone = device(vault);
		await phone.online();
		expect(view(phone)).toEqual(files);
	});

	it("do not overwrite a file that was changed or moved while the new one was on its way", async () => {
		const { laptop, phone } = await pair({ "a.png": "old", "b.png": "old b" });
		phone.beforeTransfer = async () => {
			phone.beforeTransfer = async () => {};
			phone.files.set("a.png", "phone's");
			phone.files.move("b.png", "c.png");
			void phone.attachments.fileRenamed("b.png", "c.png");
		};
		await Promise.all([laptop.save("a.png", "laptop's"), laptop.save("b.png", "new b")]);
		await until(() => contents(phone).length === 3);
		await same(laptop, phone);
		expect(contents(phone)).toEqual(["laptop's", "new b", "phone's"]);
		expect(phone.files.get("c.png")).toBe("new b");
	});
});

describe("the server", () => {
	const url = (vault: Connection, hash: string) => `${vault.server}${API}/${vault.vault}/files/${hash}`;
	const auth = (vault: Connection) => ({ Authorization: `Bearer ${vault.token}` });

	it("gives files only to devices of their vault", async () => {
		const [vault, other] = [await newVault(), await newVault()];
		await device(vault, { "a.png": "a" }).online();
		const hash = await hashOf(bytes("a"));
		expect((await fetch(url(vault, hash), { headers: auth(vault) })).status).toBe(200);
		expect((await fetch(url(vault, hash))).status).toBe(401);
		expect((await fetch(url(vault, hash), { headers: auth(other) })).status).toBe(401);
		expect((await fetch(url(other, hash), { headers: auth(other) })).status).toBe(404);
		expect((await fetch(url(other, hash), { method: "PUT", headers: auth(vault), body: "a" })).status).toBe(401);

		const { reply } = await call(vault, { type: "devices", request: undefined });
		await call(vault, { type: "removeDevice", request: (reply as { result: { id: string }[] }).result[0]!.id });
		expect((await fetch(url(vault, hash), { headers: auth(vault) })).status).toBe(401);
	});

	it("refuses content that is too large or not what it says, and changes that make no sense", async () => {
		const vault = await newVault();
		const hash = await hashOf(bytes("a"));
		const put = async (path: string, body: string | Bytes) => (await fetch(url(vault, path), { method: "PUT", headers: auth(vault), body })).status;
		expect(await put(hash, "b")).toBe(400);
		expect(await put("../secret", "a")).toBe(404);
		expect(await put(hash, new Uint8Array(MAX_ATTACHMENT_BYTES + 1))).toBe(413);

		const remote = new HttpRemote(vault);
		const change = { id: "1", version: 0, path: "a.png", hash };
		expect(await remote.setAttachment(change)).toMatchObject({ saved: false, needsContent: true });
		expect(await put(hash, "a")).toBe(200);
		for (const path of ["../a.png", "a.md", ".hidden/a.png", ".livewireignore"]) await expect(remote.setAttachment({ ...change, path })).rejects.toThrow("Cannot sync path");
		expect(await remote.setAttachment(change)).toMatchObject({ saved: true, attachment: { version: 1 } });
		expect(await remote.setAttachment(change)).toMatchObject({ saved: false, attachment: { version: 1 } });
		expect(await remote.setAttachment({ ...change, id: "2" })).toMatchObject({ saved: false, taken: { id: "1" } });
	});

	it("keeps the content of a replaced file for a while", async () => {
		const vault = await newVault();
		const laptop = device(vault, { "a.png": "first" });
		await laptop.online();
		await laptop.save("a.png", "second");
		const remote = new HttpRemote(vault);
		await remote.attachments();
		expect(new TextDecoder().decode(await remote.download(await hashOf(bytes("first"))))).toBe("first");
	});

	it("lets Obsidian's web view ask for files", async () => {
		const vault = await newVault();
		const response = await fetch(url(vault, "0".repeat(64)), { method: "OPTIONS", headers: { Origin: "app://obsidian.md" } });
		expect(response.status).toBe(204);
		expect(response.headers.get("Access-Control-Allow-Headers")).toBe("Authorization");
		expect((await fetch(url(vault, "0".repeat(64)))).headers.get("Access-Control-Allow-Origin")).toBe("*");
	});
});
