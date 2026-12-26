import { describe, expect, inject, it } from "vitest";

import { createVault, invitationLink, joinVault, leaveVault, readInvitation } from "../client/pairing.ts";
import { Auth } from "../src/auth.ts";
import { API } from "../src/protocol.ts";
import type { Connection, Device as DeviceSummary } from "../src/protocol.ts";
import { Device, until } from "./device.ts";
import { SERVER_KEY } from "./server.ts";
import { call, invite, newVault, paths, post } from "./vault.ts";

const list = { type: "list", request: undefined } as const;
const devices = async (connection: Connection) =>
	((await call(connection, { type: "devices", request: undefined })).reply as { result: DeviceSummary[] }).result;

describe("starting a vault", () => {
	it("needs the server's key", async () => {
		const server = inject("server");
		for (const wrong of ["wrong", "x".repeat(40), `${SERVER_KEY}x`]) {
			await expect(createVault(post, server, wrong, "Laptop")).rejects.toThrow("not this server's key");
		}
		expect(await createVault(post, server, SERVER_KEY, "Laptop")).toHaveProperty("token");
	});
});

describe("another vault", () => {
	it("starts through a link, and is separate from the first", async () => {
		const personal = await newVault();
		const { reply } = await call(personal, { type: "inviteVault", request: undefined });
		const { vault, code } = (reply as { result: { vault: string; code: string } }).result;
		const invitation = readInvitation(invitationLink({ server: personal.server, vault, code, isNew: true }))!;
		expect(invitation.isNew).toBe(true);
		const work = await joinVault(post, invitation, "Laptop");
		expect(work.vault).not.toBe(personal.vault);
		await expect(joinVault(post, invitation, "Thief")).rejects.toThrow("already used or has expired");

		const [one, two] = [new Device(personal, { "personal.md": "p" }), new Device(work, { "work.md": "w" })];
		await one.online();
		await two.online();
		expect(await paths(personal)).toEqual(["personal.md"]);
		expect(await paths(work)).toEqual(["work.md"]);
		expect((await call({ ...personal, token: work.token }, list)).status).toBe(401);
		expect((await call({ ...work, token: personal.token }, list)).status).toBe(401);
	});
});

describe("the list of devices", () => {
	it("shows which are online, and which have never synced", async () => {
		const laptop = await newVault();
		const phone = await joinVault(post, { ...laptop, code: await invite(laptop) }, "Phone");
		const listed = async () => (await devices(laptop)).find((device) => device.name === "Phone")!;
		let { added, seen, online } = await listed();
		expect({ online, synced: seen > added }).toEqual({ online: false, synced: false });

		const connected = new Device(phone);
		await connected.online();
		({ added, seen, online } = await listed());
		expect({ online, synced: seen > added }).toEqual({ online: true, synced: true });

		connected.offline();
		await until(async () => !(await listed()).online);
	});

	it("follows a new name", async () => {
		const laptop = await newVault();
		await call(laptop, { type: "renameDevice", request: "  Work laptop " });
		await call(laptop, { type: "renameDevice", request: 7 as unknown as string });
		expect((await devices(laptop)).map((device) => device.name)).toEqual(["Unnamed device"]);
		await call(laptop, { type: "renameDevice", request: "  Work laptop " });
		expect((await devices(laptop)).map((device) => device.name)).toEqual(["Work laptop"]);
	});

	it("drops a device that leaves", async () => {
		const laptop = await newVault();
		const phone = await joinVault(post, { ...laptop, code: await invite(laptop) }, "Phone");
		await leaveVault(post, phone);
		expect((await devices(laptop)).map((device) => device.name)).toEqual(["First device"]);
		expect((await call(phone, list)).status).toBe(401);
	});
});

describe("pairing", () => {
	it("explains a reply that did not come from the server", async () => {
		for (const text of ["<html>Log in to the Wi-Fi</html>", "", "null"]) {
			const wifi = async () => ({ status: 200, text });
			await expect(joinVault(wifi, { server: "https://example.com", vault: "a", code: "b" }, "Phone")).rejects.toThrow("The server replied 200");
		}
	});

	it("connects a device through a link, which works once", async () => {
		const laptop = await newVault();
		const link = invitationLink({ ...laptop, code: await invite(laptop) }, { from: "Laptop & co", name: "Notes #1" });
		const invitation = readInvitation(link)!;
		const phone = await joinVault(post, invitation, "Phone");
		expect((await call(phone, list)).status).toBe(200);
		expect((await devices(phone)).map((device) => device.name)).toEqual(["First device", "Phone"]);
		await expect(joinVault(post, invitation, "Thief")).rejects.toThrow("already used or has expired");
	});

	it("refuses codes that are made up, changed, expired or for another vault", async () => {
		const [one, two] = [await newVault(), await newVault()];
		const code = await invite(one);
		const [id, expires, signature] = code.split(".");
		const auth = new Auth(SERVER_KEY);
		const longer = `${id}.${Number(expires) + 1000}.${signature}`;
		for (const [vault, wrong] of [[one.vault, "a.b.c"], [one.vault, ""], [one.vault, longer], [two.vault, code], [one.vault, SERVER_KEY]]) {
			await expect(joinVault(post, { server: one.server, vault: vault!, code: wrong! }, "Thief")).rejects.toThrow("already used or has expired");
		}
		expect((await devices(one)).length).toBe(1);
	});

	it("does not send tokens over an unencrypted connection", () => {
		expect(() => readInvitation("http://example.com/pair#vault=a&code=b")).toThrow("https://");
	});
});

describe("access", () => {
	it("is refused without a valid token for that vault", async () => {
		const [one, two] = [await newVault(), await newVault()];
		expect((await call({ ...one, token: "" }, list)).status).toBe(401);
		for (const token of ["a.b", two.token, `${one.token}x`, one.token.replace(/^./, (c) => (c === "a" ? "b" : "a"))]) {
			expect((await call({ ...one, token }, list)).status).toBe(401);
			const device = new Device({ ...one, token });
			device.online().catch(() => {});
			await until(() => device.removed);
		}
	});

	it("ends at once for a device that is removed, even while connected", async () => {
		const laptop = await newVault();
		const phone = await joinVault(post, { ...laptop, code: await invite(laptop) }, "Phone");
		const connected = new Device(phone, { "a.md": "text" });
		await connected.online();

		const id = (await devices(laptop)).find((device) => device.name === "Phone")!.id;
		await call(laptop, { type: "removeDevice", request: id });
		await until(() => connected.removed);
		expect((await call(phone, list)).status).toBe(401);
		expect((await call(laptop, list)).status).toBe(200);
		expect(connected.files.get("a.md")).toBe("text");
	});

	it("is refused for input that makes no sense", async () => {
		const vault = await newVault();
		const send = async (path: string, body: string) =>
			(await fetch(`${vault.server}${API}${path}`, { method: "POST", headers: { Authorization: `Bearer ${vault.token}` }, body })).json();
		for (const body of ["", "not json", "null", "[]", "3"]) {
			expect(await send("", body)).toEqual({ error: "That is not this server's key" });
			expect(await send(`/${vault.vault}/join`, body)).toEqual({ error: expect.stringContaining("already used or has expired") });
			expect(await send(`/${vault.vault}/call`, body)).toEqual({ error: "The server does not know this request" });
		}
	});

	it("is not given by the address alone", async () => {
		const { server, vault } = await newVault();
		for (const path of ["", "/live", "/call", "/list", "/devices"]) {
			const response = await fetch(`${server}${API}/${vault}${path}`);
			expect(response.status).toBeGreaterThanOrEqual(400);
		}
	});
});
