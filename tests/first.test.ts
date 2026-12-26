import { afterEach, beforeEach, expect, it } from "vitest";

import { createVault, joinVault, leaveVault } from "../client/pairing.ts";
import { API } from "../src/protocol.ts";
import type { Connection } from "../src/protocol.ts";
import { Device, until } from "./device.ts";
import { startServer } from "./server.ts";
import { call, invite, paths, post } from "./vault.ts";

const TAKEN = "The first device is already connected to this server";
const list = { type: "list", request: undefined } as const;

let server: Awaited<ReturnType<typeof startServer>>;
beforeEach(async () => {
	server = await startServer("");
});
afterEach(() => server.close());

const start = (device: string): Promise<Connection> => createVault(post, server.origin, undefined, device);

it("lets the first device in by the address alone, and the others by a link", async () => {
	const laptop = await start("Laptop");
	await new Device(laptop, { "a.md": "text" }).online();
	expect(await paths(laptop)).toEqual(["a.md"]);

	await expect(start("Thief")).rejects.toMatchObject({ status: 409, message: expect.stringContaining(TAKEN) });
	const phone = new Device(await joinVault(post, { ...laptop, code: await invite(laptop) }, "Phone"));
	await phone.online();
	expect(phone.files.get("a.md")).toBe("text");
});

it("lets the first device try again if it never connected, and then only its last try counts", async () => {
	const lost = await start("Laptop");
	const laptop = await start("Laptop");
	expect((await call(lost, list)).status).toBe(401);
	expect((await call(laptop, list)).status).toBe(200);
	await expect(start("Thief")).rejects.toThrow(TAKEN);
});

it("lets only one device in when many ask at once", async () => {
	const asked = await Promise.all(Array.from({ length: 10 }, (_, i) => start(`Device ${i}`)));
	const statuses = await Promise.all(asked.map(async (connection) => (await call(connection, list)).status));
	expect(statuses.filter((status) => status === 200)).toHaveLength(1);
});

it("stays closed after the first device leaves", async () => {
	const laptop = await start("Laptop");
	await call(laptop, list);
	await leaveVault(post, laptop);
	await expect(start("Thief")).rejects.toThrow(TAKEN);
});

it("refuses credentials that were not made with its key", async () => {
	const laptop = await start("Laptop");
	const device = new Device({ ...laptop, token: laptop.token.replace(/.$/, (c) => (c === "A" ? "E" : "A")) });
	device.online().catch(() => {});
	await until(() => device.removed);
	expect((await fetch(`${server.origin}${API}/${laptop.vault}/call`, { method: "POST" })).status).toBe(401);
});

it("explains a key that is too short", async () => {
	await server.close();
	server = await startServer("short");
	await expect(start("Laptop")).rejects.toThrow("at least 32 characters");
});
