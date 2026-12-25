import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { openSync } from "node:fs";
import { access, cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type { Browser, Locator, Page } from "playwright-core";

import type { Connection } from "../src/protocol.ts";

const PLUGIN = "livewire";

/** One real Obsidian app, with its own vault folder and its own app data. */
export class ObsidianApp {
	readonly name: string;
	readonly vault: string;
	page!: Page;
	private readonly data: string;
	private readonly port: number;
	private readonly mobile: boolean;
	private process: ChildProcess | undefined;
	private browser: Browser | undefined;

	/** With `mobile`, Obsidian runs as it does on a phone, except that it still uses the desktop's way to reach files. */
	constructor(root: string, name: string, port: number, mobile = false) {
		this.name = name;
		this.vault = join(root, name, "vault");
		this.data = join(root, name, "data");
		this.port = port;
		this.mobile = mobile;
	}

	async create(files: Record<string, string>): Promise<void> {
		const plugin = join(this.vault, ".obsidian", "plugins", PLUGIN);
		await mkdir(plugin, { recursive: true });
		await mkdir(this.data, { recursive: true });
		await cp("dist/plugin", plugin, { recursive: true });
		await writeFile(join(this.vault, ".obsidian", "app.json"), JSON.stringify({ alwaysUpdateLinks: true, trashOption: "local" }));
		for (const [path, text] of Object.entries(files)) await this.write(path, text);
		const vaults = { [this.name.padEnd(16, "0")]: { path: this.vault, ts: Date.now(), open: true } };
		await writeFile(join(this.data, "obsidian.json"), JSON.stringify({ vaults, updateDisabled: true }));
	}

	async start(): Promise<void> {
		const flags = [`--user-data-dir=${this.data}`, `--remote-debugging-port=${this.port}`, "--no-sandbox", "--disable-gpu"];
		this.process = spawn("/opt/Obsidian/obsidian", flags, { stdio: ["ignore", openSync(`${this.data}.log`, "a"), "inherit"], detached: true });
		this.browser = await retry(() => chromium.connectOverCDP(`http://127.0.0.1:${this.port}`));
		this.page = await retry(async () => {
			const page = this.browser!.contexts()[0]?.pages().find((candidate) => candidate.url().includes("index.html"));
			if (!page) throw new Error("No window yet");
			return page;
		});
		this.page.on("console", (message) => {
			if (message.type() === "error" || message.type() === "warning") console.log(`  [${this.name}] ${message.text().slice(0, 300)}`);
		});
		await this.page.waitForFunction("window.app?.workspace?.layoutReady");
		if (!this.mobile) return;
		await this.page.setViewportSize({ width: 390, height: 844 });
		if (await this.page.evaluate("app.isMobile")) return;
		// Reloads the window.
		await this.page.evaluate("app.emulateMobile(true)").catch(() => {});
		await this.page.waitForFunction("window.app?.isMobile && app.workspace?.layoutReady");
	}

	settings(): Promise<{ connection?: Connection }> {
		return this.page.evaluate((id) => (window as any).app.plugins.plugins[id].settings, PLUGIN);
	}

	invite(): Promise<string> {
		return this.page.evaluate((id) => (window as any).app.plugins.plugins[id].live.call("invite"), PLUGIN);
	}

	/** Loses the network, or finds it again. An open WebSocket is not affected by the browser's own switch, so that is closed. */
	async setOnline(on: boolean): Promise<void> {
		await this.page.context().setOffline(!on);
		if (!on) await this.page.evaluate((id) => (window as any).app.plugins.plugins[id].live.socket?.close(), PLUGIN);
	}

	/** For failures: what the editor, the plugin and the disk each hold for the current note. */
	async describe(): Promise<string> {
		const state = await this.page.evaluate(async (id) => {
			const { app } = window as any;
			const short = (text?: string | null) => text?.slice(0, 40).concat(" … ", text.slice(-60));
			const path = app.workspace.getActiveFile()?.path;
			const { session, status, settings } = app.plugins.plugins[id];
			if (!session) return { status, settings, notices: [...document.querySelectorAll(".notice")].map((notice) => notice.textContent) };
			const { engine } = session;
			const noteId = engine.places.idAt(path);
			const note = engine.open.get(noteId);
			const record = await engine.options.store.get(noteId);
			return {
				path,
				status,
				editor: short(app.workspace.activeEditor?.editor?.getValue()),
				open: note && { text: short(note.text), version: note.version, disk: short(note.disk), pending: note.pending?.length, editors: note.editors },
				record: record && { version: record.version, disk: short(record.disk), pending: record.pending?.length, moved: record.moved },
				busy: engine.queues.size,
				file: short(await app.vault.adapter.read(path)),
			};
		}, PLUGIN);
		return JSON.stringify(state);
	}

	/** How many panes the current note is being edited live in. */
	livePanes(): Promise<number> {
		return this.page.evaluate((id) => {
			const { app } = window as any;
			const path = app.workspace.getActiveFile()?.path;
			const engine = app.plugins.plugins[id].session?.engine;
			return engine?.open.get(engine.places.idAt(path))?.editors ?? 0;
		}, PLUGIN);
	}

	/** Turns the plugin on and names this device. */
	async enable(): Promise<void> {
		await this.page.evaluate(
			async ([id, device]) => {
				const { plugins } = (window as any).app;
				await plugins.setEnable(true);
				await plugins.enablePluginAndSave(id);
				const plugin = plugins.plugins[id];
				await plugin.save({ ...plugin.settings, device });
			},
			[PLUGIN, this.name] as const,
		);
		const trust = this.page.getByText("Trust author and enable plugins");
		if (await trust.isVisible()) await trust.click();
	}

	async openSettings(): Promise<void> {
		await this.page.evaluate((id) => {
			const { setting } = (window as any).app;
			setting.open();
			setting.openTabById(id);
		}, PLUGIN);
	}

	async closeSettings(): Promise<void> {
		await this.page.evaluate(() => (window as any).app.setting.close());
	}

	/** Waits for something in any of the app's windows. Obsidian opens its settings in one of their own. */
	find(what: (page: Page) => Locator, timeoutMs?: number): Promise<Locator> {
		return retry(async () => {
			for (const page of this.browser!.contexts().flatMap((context) => context.pages())) {
				if (await what(page).first().isVisible()) return what(page).first();
			}
			throw new Error(`${this.name} does not show ${what(this.page)}`);
		}, timeoutMs);
	}

	async press(button: string): Promise<void> {
		await (await this.find((page) => page.getByRole("button", { name: button, exact: true }))).click();
	}

	see(text: string): Promise<Locator> {
		return this.find((page) => page.getByText(text));
	}

	/** The row of the settings screen with this name. */
	setting(name: string, timeoutMs?: number): Promise<Locator> {
		return this.find((page) => page.locator(".setting-item", { has: page.locator(".setting-item-name", { hasText: new RegExp(`^${name}$`) }) }), timeoutMs);
	}

	async fill(setting: string, text: string): Promise<void> {
		await (await this.setting(setting)).locator("input").fill(text);
	}

	/** What Obsidian does on a phone when a page opens an obsidian:// link. */
	async openLink(link: string): Promise<void> {
		await this.page.evaluate((link) => (window as any).app.workspace.protocolHandler.execCapacitorUrl(link), link);
	}

	status(): Promise<string> {
		return this.page.evaluate((id) => (window as any).app.plugins.plugins[id]?.status, PLUGIN);
	}

	/** With SIGKILL, Obsidian gets no chance to save anything first, like in a crash. */
	async quit(signal: "SIGTERM" | "SIGKILL" = "SIGTERM"): Promise<void> {
		await this.browser?.close().catch(() => {});
		const exited = new Promise((resolve) => this.process!.once("exit", resolve));
		process.kill(-this.process!.pid!, signal);
		await exited;
	}

	async open(path: string, mode: "source" | "preview" = "source"): Promise<void> {
		await this.page.evaluate(
			async ([path, mode]) => {
				const { app } = window as any;
				const leaf = app.workspace.getMostRecentLeaf();
				await leaf.setViewState({ type: "markdown", state: { file: path, mode }, active: true });
			},
			[path, mode] as const,
		);
	}

	/** Puts the cursor after `text`, or at the end of the note. */
	async cursorAfter(text?: string): Promise<void> {
		await this.page.evaluate((text) => {
			const { editor } = (window as any).app.workspace.activeEditor;
			const value: string = editor.getValue();
			editor.setCursor(editor.offsetToPos(text === undefined ? value.length : value.indexOf(text) + text.length));
			editor.focus();
		}, text);
	}

	type(text: string, delay = 30): Promise<void> {
		return this.page.keyboard.type(text, { delay });
	}

	editorText(): Promise<string> {
		return this.page.evaluate(() => (window as any).app.workspace.activeEditor?.editor?.getValue() ?? "");
	}

	async isLive(): Promise<boolean> {
		return (await this.livePanes()) > 0;
	}

	read(path: string): Promise<string> {
		return readFile(join(this.vault, path), "utf8");
	}

	exists(path: string): Promise<boolean> {
		return access(join(this.vault, path)).then(
			() => true,
			() => false,
		);
	}

	async write(path: string, text: string): Promise<void> {
		await mkdir(join(this.vault, path, ".."), { recursive: true });
		await writeFile(join(this.vault, path), text);
	}

	async files(): Promise<Record<string, string>> {
		const entries = await readdir(this.vault, { recursive: true });
		const notes = entries.filter((path) => path.endsWith(".md") && !path.startsWith(".")).sort();
		return Object.fromEntries(await Promise.all(notes.map(async (path) => [path, await this.read(path)] as const)));
	}
}

export async function retry<T>(work: () => Promise<T>, timeoutMs = 30_000): Promise<T> {
	const end = Date.now() + timeoutMs;
	for (;;) {
		try {
			return await work();
		} catch (error) {
			if (Date.now() > end) throw error;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}
}
