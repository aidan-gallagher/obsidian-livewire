import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rename as fsRename, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import { chromium } from "playwright-core";
import type { Browser } from "playwright-core";

import { invitationLink } from "../client/pairing.ts";
import { ObsidianApp, retry } from "./app.ts";

/** Set both to test a deployed server. Without an address, a server is started here. Without a key, it makes its own. */
const { E2E_SERVER, E2E_KEY } = process.env;
const SERVER = E2E_SERVER || "http://127.0.0.1:8790";
const root = await mkdtemp(join(tmpdir(), "e2e-"));
const shots = "e2e/screenshots";
const run = promisify(execFile);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let server: ChildProcess | undefined;
async function startServer(): Promise<void> {
	if (!E2E_SERVER) {
		const env = { ...process.env, SERVER_KEY: E2E_KEY ?? "", CLOUDFLARE_INCLUDE_PROCESS_ENV: "true" };
		server = spawn("node_modules/.bin/vite", ["--port", "8790", "--host", "127.0.0.1"], { stdio: "ignore", detached: true, env });
	}
	await retry(async () => assert.ok((await fetch(`${SERVER}/pair`)).ok));
}
const stopServer = () => server && process.kill(-server.pid!, "SIGKILL");
/** Cuts every app off, or lets them connect again. */
async function online(on: boolean): Promise<void> {
	if (!E2E_SERVER) return on ? await startServer() : void stopServer();
	for (const app of apps) await app.setOnline(on);
}
const only = process.argv[2];

let failures = 0;
/** Fails rather than hangs, for instance when a pop-up is waiting for an answer. */
const CHECK_TIMEOUT_MS = 60_000;

async function check(name: string, work: () => Promise<string | void>): Promise<void> {
	if (only && !name.includes("pairing") && !name.includes(only)) return;
	try {
		const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Took too long")), CHECK_TIMEOUT_MS).unref());
		const detail = await Promise.race([work(), timeout]);
		console.log(`PASS  ${name}${detail ? ` (${detail})` : ""}`);
	} catch (error) {
		failures++;
		console.log(`FAIL  ${name}\n${String((error as Error).message).slice(0, 1200)}`);
		for (const app of apps) console.log(`      state of ${app.name}: ${await app.describe().catch(String)}`);
		await Promise.all(apps.map((app) => app.page.screenshot({ path: `${shots}/fail-${failures}-${app.name}.png` }).catch(() => {})));
	}
}

const laptop = new ObsidianApp(root, "Laptop", 9301);
const phone = new ObsidianApp(root, "Phone", 9302, true);
const tablet = new ObsidianApp(root, "Tablet", 9303);
const apps = [laptop, phone, tablet];

let browser: Browser | undefined;

const allSaved = (path: string, text: string) =>
	retry(async () => {
		for (const app of apps) assert.equal(await app.read(path), text, `${path} on ${app.name}`);
	}, 15_000);
const openLive = async (path: string, ...on: ObsidianApp[]) => {
	for (const app of on) await app.open(path);
	for (const app of on) await retry(async () => assert.ok(await app.isLive(), `${path} is not live on ${app.name}`), 15_000);
};

await mkdir(shots, { recursive: true });
await startServer();
const notes = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`Folder ${i % 10}/Note ${i}.md`, `# Note ${i}\n\n${"Lorem ipsum dolor sit amet. ".repeat(20)}\n`]));
for (const name of ["live", "both", "undo", "reading", "panes", "offline", "closed", "outside", "switch", "mixed", "properties", "moved", "deleted", "contested", "Old folder/one", "Old folder/two", "Old folder/deep/three"]) notes[`${name}.md`] = "first line\n\nmiddle line\n\nlast line\n";
await laptop.create(notes);
await phone.create({});
await tablet.create({});
await Promise.all(apps.map((app) => app.start()));

await check("starting a vault, then pairing by QR code, works through the screens", async () => {
	for (const app of apps) await app.enable();
	browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
	await page.goto(SERVER);
	await page.screenshot({ path: `${shots}/server-page.png` });
	const serverLink = (await page.getByRole("link", { name: "Open in Obsidian" }).getAttribute("href"))!;
	await laptop.openLink(serverLink);
	assert.equal(await (await laptop.setting("Server address")).locator("input").inputValue(), SERVER);
	const start = async () => {
		await laptop.press("Start");
		const question = await laptop.see(`The ${Object.keys(notes).length} notes in this vault will be uploaded to ${new URL(SERVER).host}.`);
		await question.page().screenshot({ path: `${shots}/start-laptop.png` });
		await laptop.press("Sync this vault");
	};
	await start();
	if (E2E_KEY) {
		await laptop.fill("Key", "wrong");
		await start();
		await laptop.see("That is not this server's key");
		await laptop.press("Cancel");
		await laptop.fill("Key", E2E_KEY);
		await start();
	}
	await laptop.setting("Your notes are up to date");
	await laptop.see("Add another device to see your notes there too");
	await laptop.openLink(serverLink);
	await laptop.see("This vault is already connected");

	// Read off the screen, like a phone's camera does.
	await laptop.press("Show QR code");
	const qrCode = await laptop.find((page) => page.getByAltText("Pairing QR code"));
	await qrCode.page().screenshot({ path: `${shots}/qr-laptop.png` });
	const link = (await run("zbarimg", ["--quiet", "--raw", `${shots}/qr-laptop.png`])).stdout.trim();

	// The page the phone's browser shows, and the button on it.
	await page.goto(link);
	await page.screenshot({ path: `${shots}/pair-page.png` });
	assert.equal(await page.locator("h1").textContent(), "Sync “vault” on this device");
	assert.match((await page.locator("p").first().textContent())!, /^Your notes from Laptop will show up here/);
	const obsidianLink = (await page.getByRole("link", { name: "Open in Obsidian" }).getAttribute("href"))!;

	await phone.openLink(obsidianLink);
	const question = await phone.see("will be copied into this vault");
	await question.page().screenshot({ path: `${shots}/confirm-phone.png` });
	const began = Date.now();
	await phone.press("Sync this vault");
	await retry(async () => assert.equal(await phone.status(), "Synced"), 60_000);
	const took = Date.now() - began;
	assert.deepEqual(await phone.files(), notes);
	const connected = await laptop.see("✓ Phone connected");
	await connected.page().screenshot({ path: `${shots}/connected-laptop.png` });
	await laptop.press("Done");
	await laptop.see("Syncing with 1 other device.");

	await tablet.openLink(obsidianLink);
	await tablet.press("Sync this vault");
	await tablet.see("already used or has expired");
	await tablet.press("Cancel");
	assert.equal(await tablet.status(), "Not connected");
	return `the phone got ${Object.keys(notes).length} notes in ${took} ms`;
});

if (!E2E_KEY) {
	await check("the address alone does not let in a second device", async () => {
		await tablet.openSettings();
		await tablet.press("No, this is my first");
		await tablet.fill("Server address", SERVER);
		await tablet.press("Start");
		await tablet.see("This vault has no notes yet.");
		await tablet.press("Sync this vault");
		const answer = await tablet.see("The first device is already connected to this server");
		await answer.page().screenshot({ path: `${shots}/taken-tablet.png` });
		await tablet.press("Done");
		assert.equal(await tablet.status(), "Not connected");
		await tablet.press("Back");
	});
}

await check("pairing with a copied link works too", async () => {
	await laptop.press("Show link");
	const shown = await laptop.find((page) => page.getByLabel("Link", { exact: true }));
	await laptop.press("Copy link");
	const copied = await laptop.see("Copied");
	await copied.page().screenshot({ path: `${shots}/link-laptop.png` });
	const link = await copied.page().evaluate(() => navigator.clipboard.readText());
	assert.equal(link, await shown.inputValue());
	await tablet.openSettings();
	await tablet.press("Yes, connect to it");
	await tablet.fill("Or paste the link here", link);
	await tablet.press("Connect");
	await tablet.press("Sync this vault");
	const status = await tablet.setting("Your notes are up to date", 60_000);
	await laptop.see("✓ Tablet connected");
	await laptop.press("Done");
	assert.deepEqual(await tablet.files(), notes);
	await tablet.setting("Laptop");
	await tablet.setting("Phone");
	await status.page().screenshot({ path: `${shots}/devices-tablet.png` });
	for (const app of apps) await app.closeSettings();
});

if (failures) {
	console.log("Stopped, because the other tests need these devices to be connected");
	process.exit(1);
}

await check("typing appears live in another window", async () => {
	await openLive("live.md", laptop, phone);
	await phone.page.evaluate(() => {
		const { app } = window as any;
		(window as any).arrivals = [];
		app.workspace.on("editor-change", () => (window as any).arrivals.push([Date.now(), app.workspace.activeEditor.editor.getValue().length]));
	});
	await laptop.cursorAfter("middle line");
	const before = (await laptop.editorText()).length;
	const sent: number[] = [];
	for (let i = 0; i < 60; i++) {
		sent.push(Date.now());
		await laptop.type("abcdefghij"[i % 10]!, 0);
		await sleep(60);
	}
	await retry(async () => assert.equal(await phone.editorText(), await laptop.editorText()));
	const arrivals = (await phone.page.evaluate("window.arrivals")) as [number, number][];
	const delays = sent.map((at, i) => arrivals.find(([, length]) => length >= before + i + 1)![0] - at).sort((a, b) => a - b);
	await phone.page.screenshot({ path: `${shots}/live-phone.png` });
	const label = await phone.page.locator(".cm-ySelectionInfo").first().textContent();
	assert.equal(label, "Laptop");
	await allSaved("live.md", `first line\n\nmiddle line${"abcdefghij".repeat(6)}\n\nlast line\n`);
	return `median ${delays[30]} ms, worst ${delays[59]} ms, cursor labelled ${label}`;
});

await check("three people typing at once end up the same", async () => {
	await openLive("both.md", ...apps);
	await laptop.cursorAfter("first line");
	await phone.cursorAfter("middle line");
	await tablet.cursorAfter("last line");
	await Promise.all([laptop.type(" laptop typing".repeat(8)), phone.type(" phone typing".repeat(8)), tablet.type(" tablet typing".repeat(8))]);
	await phone.page.screenshot({ path: `${shots}/both-phone.png` });
	await allSaved(
		"both.md",
		`first line${" laptop typing".repeat(8)}\n\nmiddle line${" phone typing".repeat(8)}\n\nlast line${" tablet typing".repeat(8)}\n`,
	);
});

await check("undo only removes your own typing", async () => {
	await openLive("undo.md", laptop, phone);
	await laptop.cursorAfter("first line");
	await laptop.type(" mine");
	await phone.cursorAfter("last line");
	await phone.type(" theirs");
	await retry(async () => assert.match(await laptop.editorText(), /theirs/));
	await laptop.page.keyboard.press("Control+z");
	await allSaved("undo.md", "first line\n\nmiddle line\n\nlast line theirs\n");
	await laptop.page.keyboard.press("Control+Shift+z");
	await allSaved("undo.md", "first line mine\n\nmiddle line\n\nlast line theirs\n");
});

await check("reading mode updates, and switching back loses nothing", async () => {
	await openLive("reading.md", laptop, phone);
	await phone.open("reading.md", "preview");
	await laptop.cursorAfter("middle line");
	await laptop.type(" while reading");
	await retry(async () => assert.match(await phone.page.locator(".markdown-preview-view").first().innerText(), /while reading/));
	await laptop.type(" more");
	await phone.open("reading.md", "source");
	await laptop.type(" again");
	await allSaved("reading.md", "first line\n\nmiddle line while reading more again\n\nlast line\n");
	await retry(async () => assert.equal(await phone.editorText(), await laptop.editorText()));
});

await check("the same note in two panes does not duplicate typing", async () => {
	await openLive("panes.md", laptop, phone);
	const pane = (index: number) =>
		laptop.page.evaluate(async (index) => {
			const { app } = window as any;
			if (index === 1) await app.workspace.getLeaf("split").openFile(app.vault.getFileByPath("panes.md"));
			else app.workspace.setActiveLeaf(app.workspace.getLeavesOfType("markdown")[index], { focus: true });
		}, index);
	await phone.cursorAfter("last line");
	const phoneTyping = phone.type(" phone".repeat(60), 40);
	// Typing for longer than Obsidian's two-second save delay, with the panes' save timers out of step.
	await laptop.cursorAfter("middle line");
	await laptop.type(" one".repeat(8), 6);
	await pane(1);
	await retry(async () => assert.equal(await laptop.livePanes(), 2));
	await laptop.cursorAfter("first line");
	// Fast enough that the panes' separate saves overlap with typing.
	await laptop.type(" two".repeat(300), 6);
	await pane(0);
	await laptop.cursorAfter("middle line");
	await laptop.type(" three".repeat(20), 40);
	await phoneTyping;
	await allSaved("panes.md", `first line${" two".repeat(300)}\n\nmiddle line${" three".repeat(20)}${" one".repeat(8)}\n\nlast line${" phone".repeat(60)}\n`);
	await laptop.page.screenshot({ path: `${shots}/panes-laptop.png` });
	await laptop.page.evaluate(() => (window as any).app.workspace.getMostRecentLeaf().detach());
	await retry(async () => assert.ok(await laptop.isLive()));
});

await check("offline edits on two devices merge after reconnecting", async () => {
	await openLive("offline.md", laptop, phone);
	await online(false);
	for (const app of apps) await retry(async () => assert.equal(await app.status(), "Offline"));
	await laptop.cursorAfter("first line");
	await laptop.type(" offline laptop");
	await phone.cursorAfter("last line");
	await phone.type(" offline phone");
	await phone.page.evaluate(async () => void (await (window as any).app.vault.create("Made offline.md", "hello")));
	await sleep(2500);
	assert.equal(await laptop.read("offline.md"), "first line offline laptop\n\nmiddle line\n\nlast line\n");
	assert.equal(await phone.read("offline.md"), "first line\n\nmiddle line\n\nlast line offline phone\n");
	assert.equal(Object.keys(await phone.files()).length, Object.keys(notes).length + 1);
	await online(true);
	await allSaved("offline.md", "first line offline laptop\n\nmiddle line\n\nlast line offline phone\n");
	await allSaved("Made offline.md", "hello");
	return "all files stayed readable on disk";
});

await check("edits made while an app is closed are picked up", async () => {
	await openLive("closed.md", laptop);
	await phone.quit();
	await laptop.cursorAfter("first line");
	await laptop.type(" laptop");
	await phone.write("closed.md", "first line\n\nmiddle line\n\nlast line edited by a script\n");
	await phone.start();
	await allSaved("closed.md", "first line laptop\n\nmiddle line\n\nlast line edited by a script\n");
});

await check("another program can edit a note that is open", async () => {
	await openLive("outside.md", laptop, phone);
	await laptop.cursorAfter("first line");
	await laptop.type(" typed");
	await sleep(2500);
	await laptop.write("outside.md", (await laptop.read("outside.md")).replace("last line", "last line from a script"));
	await allSaved("outside.md", "first line typed\n\nmiddle line\n\nlast line from a script\n");
});

await check("switching notes straight after typing keeps everything", async () => {
	await openLive("switch.md", laptop, phone);
	await laptop.cursorAfter("first line");
	const other = await laptop.read("live.md");
	let typed = "";
	for (let i = 0; i < 60; i++) {
		typed += ` ${i}`;
		await laptop.type(` ${i}`, 0);
		await laptop.open("live.md");
		await laptop.open("switch.md");
		await laptop.cursorAfter(typed);
	}
	await allSaved("switch.md", `first line${typed}\n\nmiddle line\n\nlast line\n`);
	await allSaved("live.md", other);
});

await check("switching to a note that another pane shows does not mix them up", async () => {
	await openLive("mixed.md", laptop, phone);
	const other = await laptop.read("live.md");
	await laptop.page.evaluate(async () => {
		const { app } = window as any;
		const first = app.workspace.getMostRecentLeaf();
		await app.workspace.getLeaf("split").openFile(app.vault.getFileByPath("live.md"));
		app.workspace.setActiveLeaf(first, { focus: true });
	});
	let typed = "";
	for (let i = 0; i < 40; i++) {
		await laptop.cursorAfter(`first line${typed}`);
		typed += ` ${i}`;
		await laptop.page.evaluate(async (text) => {
			const { app } = window as any;
			const { editor } = app.workspace.activeEditor;
			editor.replaceSelection(text);
			await app.workspace.getMostRecentLeaf().openFile(app.vault.getFileByPath("live.md"));
			await new Promise((resolve) => setTimeout(resolve, 30));
			await app.workspace.getMostRecentLeaf().openFile(app.vault.getFileByPath("mixed.md"));
		}, ` ${i}`);
	}
	await allSaved("mixed.md", `first line${typed}\n\nmiddle line\n\nlast line\n`);
	await allSaved("live.md", other);
	await laptop.page.evaluate(() => (window as any).app.workspace.getLeavesOfType("markdown")[1].detach());
});

await check("changing properties syncs", async () => {
	await openLive("properties.md", laptop, phone);
	await laptop.page.evaluate(async () => {
		const { app } = window as any;
		await app.fileManager.processFrontMatter(app.vault.getFileByPath("properties.md"), (data: any) => (data.tags = ["synced"]));
	});
	await allSaved("properties.md", "---\ntags:\n  - synced\n---\nfirst line\n\nmiddle line\n\nlast line\n");
});

/** Makes a PNG file of one colour. */
function picture(width: number, height: number, color: [number, number, number]): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const [length, check] = [Buffer.alloc(4), Buffer.alloc(4)];
		length.writeUInt32BE(data.length);
		check.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])));
		return Buffer.concat([length, Buffer.from(type), data, check]);
	};
	const header = Buffer.from([0, 0, 0, width, 0, 0, 0, height, 8, 2, 0, 0, 0]);
	const row = Buffer.from([0, ...Array.from({ length: width }, () => color).flat()]);
	const pixels = deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
	return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", header), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]);
}

/** What a user does in the file list. */
const rename = (on: ObsidianApp, from: string, to: string) =>
	on.page.evaluate(
		async ([from, to]) => {
			const { app } = window as any;
			await app.fileManager.renameFile(app.vault.getAbstractFileByPath(from), to);
		},
		[from, to] as const,
	);
const remove = (on: ObsidianApp, path: string) =>
	on.page.evaluate(async (path) => {
		const { app } = window as any;
		await app.fileManager.trashFile(app.vault.getAbstractFileByPath(path));
	}, path);
const onlyHas = (present: string[], absent: string[]) =>
	retry(async () => {
		for (const app of apps) {
			const paths = Object.keys(await app.files());
			for (const path of present) assert.ok(paths.includes(path), `${path} is missing on ${app.name}`);
			for (const path of absent) assert.ok(!paths.includes(path), `${path} is still on ${app.name}`);
		}
	}, 15_000);

await check("a new note that gets a title does not leave Untitled behind", async () => {
	await phone.page.evaluate(() => void (window as any).app.commands.executeCommandById("file-explorer:new-file"));
	await onlyHas(["Untitled.md"], []);
	await rename(phone, "Untitled.md", "Shopping.md");
	await onlyHas(["Shopping.md"], ["Untitled.md"]);
	await retry(async () => assert.ok(await phone.isLive()));
	await phone.cursorAfter();
	await phone.type("milk");
	await allSaved("Shopping.md", "milk");
});

await check("typing carries on while another device moves the note", async () => {
	await openLive("moved.md", laptop, phone);
	await laptop.write("links.md", "see [[moved]]\n");
	await onlyHas(["links.md"], []);
	await phone.cursorAfter("last line");
	const typing = phone.type(" typed on".repeat(12));
	await sleep(500);
	await laptop.page.evaluate(async () => void (await (window as any).app.vault.createFolder("Archive/2026")));
	await rename(laptop, "moved.md", "Archive/2026/moved note.md");
	await typing;
	await onlyHas(["Archive/2026/moved note.md"], ["moved.md"]);
	await allSaved("Archive/2026/moved note.md", `first line\n\nmiddle line\n\nlast line${" typed on".repeat(12)}\n`);
	return `the link elsewhere is now "${(await phone.read("links.md")).trim()}"`;
});

await check("renaming a folder moves everything in it", async () => {
	await rename(laptop, "Old folder", "New folder");
	await onlyHas(["New folder/one.md", "New folder/two.md", "New folder/deep/three.md"], ["Old folder/one.md", "Old folder/two.md", "Old folder/deep/three.md"]);
	for (const app of apps) await retry(async () => assert.ok(!(await app.exists("Old folder")), `Old folder is still on ${app.name}`));
});

await check("deleting a note removes it everywhere, and keeps it in the trash", async () => {
	await openLive("deleted.md", phone);
	await remove(laptop, "deleted.md");
	await onlyHas([], ["deleted.md"]);
	assert.ok(await phone.exists(".trash/deleted.md"));
	await remove(laptop, "New folder");
	await onlyHas([], ["New folder/one.md", "New folder/two.md", "New folder/deep/three.md"]);
});

await check("an offline edit beats a deletion", async () => {
	await online(false);
	for (const app of apps) await retry(async () => assert.equal(await app.status(), "Offline"));
	await remove(laptop, "contested.md");
	await phone.write("contested.md", "first line\n\nedited offline\n");
	await sleep(1500);
	await online(true);
	await allSaved("contested.md", "first line\n\nedited offline\n");
});

await check("the command-line tool syncs both ways with Obsidian", async () => {
	const folder = join(root, "muse");
	const { connection } = await laptop.settings();
	const link = invitationLink({ ...connection!, code: await laptop.invite() });
	await run("node", ["dist/livewire.mjs", "pair", folder, link, "--name", "Muse"]);
	const sync = () => run("node", ["dist/livewire.mjs", "sync", folder]);
	await sync();
	await openLive("live.md", laptop, phone);
	const before = await readFile(join(folder, "live.md"), "utf8");
	assert.equal(before, await laptop.read("live.md"));
	await writeFile(join(folder, "live.md"), before.replace("last line", "last line from Muse"));
	await writeFile(join(folder, "Muse note.md"), "written by Muse\n");
	await rm(join(folder, "undo.md"));
	await fsRename(join(folder, "both.md"), join(folder, "both, moved by Muse.md"));
	const began = Date.now();
	await sync();
	const took = Date.now() - began;
	await allSaved("live.md", before.replace("last line", "last line from Muse"));
	await allSaved("Muse note.md", "written by Muse\n");
	await onlyHas(["both, moved by Muse.md"], ["both.md", "undo.md"]);
	return `sync took ${took} ms`;
});

await check("every device holds identical files, with no conflict copies", async () => {
	const all = await Promise.all(apps.map((app) => app.files()));
	assert.deepEqual(all[1], all[0]);
	assert.deepEqual(all[2], all[0]);
	assert.deepEqual(Object.keys(all[0]!).filter((path) => path.includes("conflict")), []);
	for (const app of apps) assert.equal(await app.status(), "Synced");
	return `${Object.keys(all[0]!).length} files`;
});

await check("a new device name shows on the other devices", async () => {
	await laptop.openSettings();
	await tablet.openSettings();
	await (await tablet.see("Advanced")).click();
	const field = (await tablet.setting("This device's name")).locator("input");
	await field.fill("Kitchen tablet");
	await field.press("Tab");
	await laptop.setting("Kitchen tablet");
	await field.fill("Tablet");
	await field.press("Tab");
	await laptop.setting("Tablet");
});

await check("a device can leave and come back, and a crash straight after does not undo that", async () => {
	await tablet.press("Disconnect");
	const question = await tablet.see("Disconnect this device?");
	await question.page().locator(".modal").getByRole("button", { name: "Disconnect" }).last().click();
	await tablet.see("Do you already use Livewire?");
	await retry(async () => assert.equal(await (await laptop.setting("Phone")).page().getByText("Tablet", { exact: true }).count(), 0));
	const { connection } = await laptop.settings();
	const link = new URL(invitationLink({ ...connection!, code: await laptop.invite() }));
	const given = new URLSearchParams(link.hash.slice(1));
	await tablet.openLink(`obsidian://livewire?${new URLSearchParams({ server: link.origin, id: given.get("vault")!, code: given.get("code")! })}`);
	await tablet.press("Sync this vault");
	await tablet.see("Connected. Your notes are syncing.");
	await tablet.quit("SIGKILL");
	await tablet.start();
	await retry(async () => assert.equal(await tablet.status(), "Synced"));
	await laptop.setting("Tablet");
	assert.deepEqual(await tablet.files(), await laptop.files());
});

await check("an ignore file made in another program stops a note at once, also where it is open", async () => {
	const all = (exists: boolean, path: string, on = apps) =>
		retry(async () => {
			for (const app of on) assert.equal(await app.exists(path), exists, `${path} on ${app.name}`);
		}, 15_000);
	const ignore = async (rules: string) => {
		await laptop.write(".livewireignore", rules);
		await laptop.page.evaluate(() => window.dispatchEvent(new Event("focus")));
	};
	await laptop.write("Private/plan.md", "first line\n\nlast line\n");
	await allSaved("Private/plan.md", "first line\n\nlast line\n");
	await openLive("Private/plan.md", laptop, phone);
	await ignore("Private/\n");
	await all(true, ".livewireignore");
	await retry(async () => {
		for (const app of [laptop, phone]) assert.equal(await app.isLive(), false, `still live on ${app.name}`);
	}, 15_000);
	await laptop.cursorAfter("first line");
	await laptop.type(" from the laptop");
	await phone.cursorAfter("last line");
	await phone.type(" from the phone");
	await sleep(3000);
	assert.equal(await laptop.read("Private/plan.md"), "first line from the laptop\n\nlast line\n");
	assert.equal(await phone.read("Private/plan.md"), "first line\n\nlast line from the phone\n");
	assert.equal(await tablet.read("Private/plan.md"), "first line\n\nlast line\n");

	await laptop.write("diary.md", "shared by mistake\n");
	await all(true, "diary.md");
	await laptop.page.evaluate(async () => {
		const { app } = window as any;
		await app.fileManager.renameFile(app.vault.getFileByPath("diary.md"), "Private/diary.md");
	});
	await all(false, "diary.md");
	assert.equal(await laptop.read("Private/diary.md"), "shared by mistake\n");
	assert.equal(await phone.exists("Private/diary.md"), false);

	await ignore("Private/diary.md\n");
	await allSaved("Private/plan.md", "first line from the laptop\n\nlast line from the phone\n");
	await openLive("Private/plan.md", laptop, phone);
	await rm(join(laptop.vault, "Private/diary.md"));
	await rm(join(laptop.vault, ".livewireignore"));
	await laptop.page.evaluate(() => window.dispatchEvent(new Event("focus")));
	await all(false, ".livewireignore");
	for (const app of apps) await retry(async () => assert.equal(await app.status(), "Synced", app.name), 15_000);
});

await check("text files other than notes sync too, exactly as they are", async () => {
	const table = "\uFEFFname,town\nZoë,Åre\n";
	await laptop.write("Data/table.csv", table);
	await laptop.write("Data/run.sh", "echo one\n");
	await laptop.write("Data/marked.md", "\uFEFFone\n");
	await laptop.write("Data/old.txt", "");
	await writeFile(join(laptop.vault, "Data/old.txt"), Buffer.from("caf\xe9", "latin1"));
	await allSaved("Data/table.csv", table);
	await allSaved("Data/run.sh", "echo one\n");
	await phone.write("Data/table.csv", `${table}Ann,Leeds\n`);
	await allSaved("Data/table.csv", `${table}Ann,Leeds\n`);
	// Obsidian leaves the mark out when it reads a note, but not when it changes one.
	await retry(async () => assert.equal(await phone.read("Data/marked.md"), "one\n"));
	await phone.write("Data/marked.md", "one\ntwo\n");
	await retry(async () => assert.equal(await laptop.read("Data/marked.md"), "\uFEFFone\ntwo\n"));
	await laptop.page.evaluate(async () => {
		const { app } = window as any;
		await app.fileManager.renameFile(app.vault.getFileByPath("Data/run.sh"), "Data/go.sh");
	});
	await allSaved("Data/go.sh", "echo one\n");
	await retry(async () => assert.equal(await phone.exists("Data/run.sh"), false));
	assert.equal((await readFile(join(laptop.vault, "Data/old.txt"))).toString("latin1"), "caf\xe9");
	await laptop.openSettings();
	const row = await laptop.setting("One file doesn't sync");
	assert.equal(await row.locator(".setting-item-description").textContent(), "Data/old.txt: It is not saved as UTF-8 text");
	await row.page().screenshot({ path: `${shots}/not-synced-laptop.png` });
	await rm(join(laptop.vault, "Data/old.txt"));
	await laptop.closeSettings();
	for (const app of apps) await retry(async () => assert.equal(await app.status(), "Synced", app.name), 15_000);
});

await check("pictures and other files sync, and show up in an open note", async () => {
	const folder = join(root, "files-cli");
	const place = async (on: ObsidianApp, path: string, data: Buffer | string) => {
		await mkdir(join(on.vault, path, ".."), { recursive: true });
		await writeFile(join(on.vault, path), data);
	};
	const allHave = (path: string, data: Buffer | string) =>
		retry(async () => {
			for (const app of apps) assert.ok(Buffer.from(data).equals(await readFile(join(app.vault, path))), `${path} on ${app.name}`);
		}, 30_000);

	const note = "A picture:\n\n![[shot.png]]\n\nlast line\n";
	await laptop.write("pictures.md", note);
	await allSaved("pictures.md", note);
	await openLive("pictures.md", laptop, phone);
	const shot = picture(40, 30, [200, 30, 30]);
	const began = Date.now();
	await place(laptop, "Files/shot.png", shot);
	await allHave("Files/shot.png", shot);
	const took = Date.now() - began;
	const width = (on: ObsidianApp) => on.page.evaluate(() => document.querySelector<HTMLImageElement>(".workspace-leaf.mod-active .image-embed img")?.naturalWidth);
	for (const app of [laptop, phone]) await retry(async () => assert.equal(await width(app), 40, `The picture does not show on ${app.name}`), 10_000);

	// Replaced by one of another size. Obsidian shows that once the note is opened again.
	const wide = picture(90, 30, [30, 30, 200]);
	await place(phone, "Files/shot.png", wide);
	await allHave("Files/shot.png", wide);
	for (const path of ["live.md", "pictures.md"]) await openLive(path, laptop, phone);
	for (const app of [laptop, phone]) await retry(async () => assert.equal(await width(app), 90, `The old picture still shows on ${app.name}`), 10_000);

	const large = randomBytes(20_000_000);
	await place(laptop, "Files/deep/large.bin", large);
	await place(laptop, "Files/board.canvas", '{"nodes":[],"edges":[]}');
	await allHave("Files/deep/large.bin", large);
	await allHave("Files/board.canvas", '{"nodes":[],"edges":[]}');
	await rename(laptop, "Files", "Moved files");
	await allHave("Moved files/deep/large.bin", large);
	for (const app of apps) await retry(async () => assert.ok(!(await app.exists("Files")), `Files is still on ${app.name}`));
	assert.ok(!(await phone.exists(".trash/Files")) && !(await phone.exists(".trash/large.bin")), "A moved file ended up in the trash");

	await online(false);
	for (const app of apps) await retry(async () => assert.equal(await app.status(), "Offline"));
	const [red, green] = [picture(10, 10, [255, 0, 0]), picture(20, 20, [0, 255, 0])];
	await place(laptop, "Moved files/shot.png", red);
	await place(phone, "Moved files/shot.png", green);
	await sleep(1500);
	await online(true);
	await retry(async () => {
		for (const app of apps) {
			const names = (await readdir(join(app.vault, "Moved files"))).filter((name) => name.startsWith("shot")).sort();
			assert.equal(names.length, 2, `${names.join(", ")} on ${app.name}`);
			const sizes = await Promise.all(names.map(async (name) => (await readFile(join(app.vault, "Moved files", name))).length));
			assert.deepEqual(sizes.sort(), [red.length, green.length].sort());
			const shown = await readFile(join(app.vault, "Moved files/shot.png"));
			assert.ok(shown.equals(await readFile(join(laptop.vault, "Moved files/shot.png"))));
		}
	}, 30_000);

	const { connection } = await laptop.settings();
	await run("node", ["dist/livewire.mjs", "pair", folder, invitationLink({ ...connection!, code: await laptop.invite() }), "--name", "Files"]);
	await run("node", ["dist/livewire.mjs", "sync", folder]);
	assert.ok(large.equals(await readFile(join(folder, "Moved files/deep/large.bin"))));
	await writeFile(join(folder, "from the command.pdf"), "%PDF");
	await rm(join(folder, "Moved files/deep/large.bin"));
	await run("node", ["dist/livewire.mjs", "sync", folder]);
	await allHave("from the command.pdf", "%PDF");
	for (const app of apps) await retry(async () => assert.ok(!(await app.exists("Moved files/deep"))));

	await place(laptop, "film.mp4", Buffer.alloc(50_000_001));
	await laptop.openSettings();
	const row = await laptop.setting("One file doesn't sync");
	assert.equal(await row.locator(".setting-item-description").textContent(), "film.mp4: It is larger than 50 MB");
	await rm(join(laptop.vault, "film.mp4"));
	await laptop.closeSettings();
	for (const app of apps) await retry(async () => assert.equal(await app.status(), "Synced", app.name), 15_000);
	return `a picture took ${took} ms`;
});

await check("another vault syncs through the same server, and stays separate", async () => {
	const work = new ObsidianApp(root, "Work", 9304);
	const workNotes = { "Plan.md": "for work\n" };
	const before = await laptop.files();
	await work.create(workNotes);
	await work.start();
	try {
		await work.enable();
		await laptop.openSettings();
		await laptop.press("Add another vault");
		await laptop.press("Copy link");
		const copied = await laptop.see("Copied");
		await copied.page().screenshot({ path: `${shots}/vault-laptop.png` });
		const link = await copied.page().evaluate(() => navigator.clipboard.readText());
		const page = await browser!.newPage({ viewport: { width: 390, height: 844 } });
		await page.goto(link);
		await page.screenshot({ path: `${shots}/vault-page.png` });
		assert.equal(await page.locator("h1").textContent(), "Sync another vault");
		assert.match((await page.getByRole("link", { name: "Open in Obsidian" }).getAttribute("href"))!, /&new=1$/);

		await work.openSettings();
		await work.press("Yes, connect to it");
		await work.fill("Or paste the link here", link);
		await work.press("Connect");
		const question = await work.see("The one note in this vault will be uploaded to");
		await question.page().screenshot({ path: `${shots}/confirm-work.png` });
		await work.press("Sync this vault");
		await work.setting("Your notes are up to date");
		await work.write("Later.md", "also for work\n");
		await sleep(2000);
		assert.deepEqual(await work.files(), { ...workNotes, "Later.md": "also for work\n" });
		assert.deepEqual(await laptop.files(), before);
	} finally {
		await work.quit().catch(() => {});
		await laptop.closeSettings();
	}
});

await check("removing a device cuts it off, and leaves its notes", async () => {
	const before = await phone.files();
	await laptop.openSettings();
	await (await laptop.setting("Phone")).getByLabel("Options for Phone").click();
	await (await laptop.find((page) => page.locator(".menu-item", { hasText: "Remove" }))).click();
	const question = await laptop.see("Remove “Phone”?");
	await question.page().screenshot({ path: `${shots}/remove-laptop.png` });
	await laptop.press("Remove");
	await phone.see("This device was removed from the vault");
	assert.equal(await phone.status(), "Not connected");
	await laptop.closeSettings();
	await laptop.write("after.md", "secret");
	await retry(async () => assert.equal(await tablet.read("after.md"), "secret"));
	assert.deepEqual(await phone.files(), before);
});

await Promise.all(apps.map((app) => app.quit().catch(() => {})));
await browser?.close();
stopServer();
console.log(failures ? `${failures} failed` : "All passed");
process.exit(failures ? 1 : 0);
