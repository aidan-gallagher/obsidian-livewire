import { afterAll, beforeAll, expect, it } from "vitest";

import { HttpRemote } from "../client/http.ts";
import { createVault, joinVault } from "../client/pairing.ts";
import type { Connection } from "../src/protocol.ts";
import { Device, until } from "./device.ts";
import { SERVER_KEY, startServer } from "./server.ts";
import { invite, post } from "./vault.ts";

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
	server = await startServer(SERVER_KEY, {
		name: "erase-at-once",
		enforce: "pre",
		transform(code, file) {
			if (!file.endsWith("/src/vault.ts")) return undefined;
			const changed = code.replace(/const ERASE_AFTER_MS = .*;/, "const ERASE_AFTER_MS = 0;");
			if (changed === code) throw new Error("There is no ERASE_AFTER_MS to change");
			return changed;
		},
	});
});
afterAll(() => server.close());

const start = (): Promise<Connection> => createVault(post, server.origin, SERVER_KEY, "Laptop");

it("leaves nothing of an old deleted note but its ID and version", async () => {
	const vault = await start();
	const laptop = new Device(vault, { "secret.md": "text" });
	await laptop.online();
	await laptop.save("secret.md", "text edited");
	const remote = new HttpRemote(vault);
	const [note] = await remote.list();
	const ask = () => remote.sync({ id: note!.id, version: 0, vector: "", update: null });
	expect((await ask()).update).not.toBeNull();

	await laptop.delete("secret.md");
	expect(await remote.list()).toEqual([{ id: note!.id, version: 3, path: "", deleted: true }]);
	expect(await ask()).toEqual({ version: 3, path: "", deleted: true, update: null });
	// Any edit makes the server show what it still has.
	const rest = await remote.sync({ id: note!.id, version: 0, vector: "", path: "a.md", update: "AAA=" });
	expect(rest).toMatchObject({ version: 4, deleted: false, update: "AAA=" });
	laptop.offline();
});

it("brings an erased note back from the copy on a device that edited it offline", async () => {
	const vault = await start();
	const [laptop, phone] = [
		new Device(vault, { "a.md": "one two three" }),
		new Device(await joinVault(post, { ...vault, code: await invite(vault) }, "Phone")),
	];
	await laptop.online();
	await phone.online();
	phone.offline();
	await phone.save("a.md", "one two and a half three");
	await laptop.delete("a.md");
	await new HttpRemote(vault).list();
	await phone.online();
	await until(() => laptop.files.get("a.md") === "one two and a half three");
	expect(phone.files.get("a.md")).toBe("one two and a half three");
	expect(phone.trash.size).toBe(0);
	for (const device of [laptop, phone]) device.offline();
});
