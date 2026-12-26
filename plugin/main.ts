import { Notice, Platform, Plugin, requestUrl, TFile } from "obsidian";
import type { TAbstractFile } from "obsidian";

import { Attachments } from "../client/attachments.ts";
import { Engine, OutdatedServer } from "../client/engine.ts";
import { LiveRemote } from "../client/live.ts";
import { checkInvitation, createVault, joinVault, leaveVault } from "../client/pairing.ts";
import type { Invitation, Post } from "../client/pairing.ts";
import type { Connection } from "../src/protocol.ts";
import { Editors, editorSlot, isBound, unbind } from "./editors.ts";
import { confirmPairing, SettingsTab } from "./settings.ts";
import { AttachmentDatabase, DatabaseStore, loadSettings, missingLinks, saveSettings, vaultFiles } from "./storage.ts";
import { trackViews } from "./views.ts";

interface Settings {
	/** What other devices call this one. */
	device: string;
	connection?: Connection;
}

export type Status = "Not connected" | "Offline" | "Syncing" | "Synced" | "Error" | "Outdated server";

interface Session {
	engine: Engine;
	attachments: Attachments;
	editors: Editors;
	live: LiveRemote;
	stores: { close(): Promise<void> }[];
}

/** Where version 0.1 kept its settings. */
const OLD_SETTINGS_KEY = "livewire";

/** Obsidian's own requests are not limited to servers that allow web pages to call them. */
const post: Post = async (url, body, token) => {
	const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
	const response = await requestUrl({ url, method: "POST", contentType: "application/json", headers, body: JSON.stringify(body), throw: false });
	return { status: response.status, text: response.text };
};

export default class Livewire extends Plugin {
	settings: Settings = { device: defaultName() };
	status: Status = "Not connected";
	private readonly settingsTab = new SettingsTab(this);
	private statusBar: HTMLElement | undefined;
	private session: Session | undefined;

	override async onload(): Promise<void> {
		await this.loadSettings();
		this.statusBar = this.addStatusBarItem();
		this.statusBar.addClass("mod-clickable");
		this.registerDomEvent(this.statusBar, "click", () => this.openSettings());
		this.setStatus(this.status);
		this.addSettingTab(this.settingsTab);
		this.registerObsidianProtocolHandler("livewire", ({ server, id, code, new: isNew }) => {
			// From the server's own page, which knows its address.
			if (server && !id && !code) {
				this.openSettings();
				return this.settingsTab.offer(server);
			}
			const invitation = checkInvitation({ server, vault: id, code, isNew: isNew !== undefined });
			if (!invitation) new Notice("This pairing link is not complete. Scan the QR code again, or copy the whole link.");
			// Any web page can open such a link, and joining a stranger's vault would send them every note.
			else void confirmPairing(this, invitation);
		});
		this.registerDomEvent(document, "visibilitychange", () => {
			if (document.visibilityState === "visible") this.live?.wake();
		});
		const wake = () => this.live?.wake();
		this.registerDomEvent(window, "online", wake);
		// Only Android tells when it moves between Wi-Fi and mobile data without losing its network.
		const { connection } = navigator as { connection?: EventTarget };
		connection?.addEventListener("change", wake);
		this.register(() => connection?.removeEventListener("change", wake));
		// The ignore file can only be edited in another program.
		this.registerDomEvent(window, "focus", () => void this.session?.engine.checkRules());
		this.registerEditorExtension(editorSlot);
		this.register(
			trackViews(this.app.workspace, {
				onUnload: unbind,
				onSave: (view, text) => {
					if (view.file && isBound(view)) this.session?.engine.editorSaving(view.file.path, text);
				},
			}),
		);

		const { vault, workspace } = this.app;
		workspace.onLayoutReady(() => {
			const changed = (file: TAbstractFile) => {
				if (!(file instanceof TFile)) return;
				void this.session?.engine.fileChanged(file.path);
				void this.session?.attachments.fileChanged(file.path);
			};
			this.registerEvent(vault.on("create", changed));
			this.registerEvent(
				vault.on("modify", (file) => {
					this.session?.editors.shareSave(file.path);
					changed(file);
				}),
			);
			this.registerEvent(
				vault.on("rename", (file, from) => {
					if (!(file instanceof TFile)) return;
					void this.session?.engine.fileRenamed(from, file.path);
					void this.session?.attachments.fileRenamed(from, file.path);
					// It may have moved to where notes are ignored, or back.
					this.session?.editors.refresh();
				}),
			);
			this.registerEvent(
				vault.on("delete", (file) => {
					if (!(file instanceof TFile)) return;
					void this.session?.engine.fileDeleted(file.path);
					void this.session?.attachments.fileDeleted(file.path);
				}),
			);
			const refresh = () => this.session?.editors.refresh();
			this.registerEvent(workspace.on("layout-change", refresh));
			this.registerEvent(workspace.on("file-open", refresh));
			void this.start();
		});
	}

	override onunload(): void {
		this.stop();
	}

	get live(): LiveRemote | undefined {
		return this.session?.live;
	}

	/** Files that stay on this device, and why. */
	get notSynced(): ReadonlyMap<string, string> {
		return new Map([...(this.session?.engine.notSynced ?? []), ...(this.session?.attachments.notSynced ?? [])]);
	}

	/** How many attachments still have to be brought up to date. */
	get filesLeft(): number {
		return this.session?.attachments.left ?? 0;
	}

	async join(invitation: Invitation): Promise<void> {
		await this.connect(await joinVault(post, invitation, this.settings.device));
	}

	async create(server: string, key?: string): Promise<void> {
		await this.connect(await createVault(post, server, key, this.settings.device));
	}

	async rename(device: string): Promise<void> {
		if (!device || device === this.settings.device) return;
		if (!this.live) throw new Error("Not connected");
		await this.live.call("renameDevice", device);
		await this.save({ ...this.settings, device });
		// Cursors carry the name from when their note was opened.
		this.stop();
		void this.start();
	}

	/** Without a connection, syncing stops. Notes stay where they are. */
	async connect(connection?: Connection): Promise<void> {
		const old = this.settings.connection;
		await this.save({ ...this.settings, connection });
		this.stop();
		// Only tidies the list of devices, so it does not matter if this fails.
		if (old) void leaveVault(post, old).catch(() => {});
		void this.start();
	}

	async save(settings: Settings): Promise<void> {
		this.settings = settings;
		await saveSettings(this.app, settings);
	}

	private async loadSettings(): Promise<void> {
		const saved = await loadSettings<Settings>(this.app);
		const old = this.app.loadLocalStorage(OLD_SETTINGS_KEY) as Settings | null;
		Object.assign(this.settings, saved ?? old);
		if (!old) return;
		await this.save(this.settings);
		this.app.saveLocalStorage(OLD_SETTINGS_KEY, null);
	}

	private openSettings(): void {
		const { setting } = this.app as unknown as { setting: { open(): void; openTabById(id: string): void } };
		setting.open();
		setting.openTabById(this.manifest.id);
	}

	private async start(): Promise<void> {
		const { connection, device } = this.settings;
		if (!connection) return this.setStatus("Not connected");

		const onError = (path: string, error: unknown) => {
			// Edits made offline are stored, and sent after reconnecting.
			if (this.status === "Offline") return;
			console.error(`Livewire: ${path}`, error);
			this.setStatus("Error");
		};
		const live = new LiveRemote(connection, {
			onConnected: () => void this.syncAll(),
			onDisconnected: () => {
				this.setStatus("Offline");
				editors.hideCursors();
			},
			onRemoved: async () => {
				await this.connect(undefined);
				new Notice("This device was removed from the vault, so it no longer syncs. Your notes are still here.", 0);
			},
			onUpdate: (note, version, update) => void engine.receive(note, version, update),
			onIgnoreFile: () => void this.syncAll(),
			onAttachment: (attachment) => void attachments.receive(attachment),
			onCursor: (note, update) => editors.receiveCursor(note, update),
		});
		const files = vaultFiles(this.app);
		const store = new DatabaseStore(this.app, connection);
		const engine = new Engine({
			files: files.text,
			store,
			remote: live,
			onIgnoreFile: () => {
				editors.refresh();
				if (this.status !== "Offline") void this.syncAll();
			},
			onError,
		});
		const attachmentStore = new AttachmentDatabase(this.app, connection);
		const attachments = new Attachments({
			files: files.attachments,
			store: attachmentStore,
			remote: live,
			ignores: (path) => engine.ignores(path),
			checkRules: () => engine.checkRules(),
			wanted: () => missingLinks(this.app),
			onProgress: () => this.setStatus(this.status),
			onError,
		});
		const editors = new Editors({
			workspace: this.app.workspace,
			engine,
			device,
			sendCursor: (note, update) => live.sendCursor(note, update),
			onError,
		});

		const session = { engine, attachments, editors, live, stores: [store, attachmentStore] };
		this.session = session;
		this.setStatus("Offline");
		await Promise.all([engine.start(), attachments.start()]);
		if (this.session !== session) return;
		live.connect();
		editors.refresh();
	}

	private stop(): void {
		const session = this.session;
		if (!session) return;
		this.session = undefined;
		session.editors.stop();
		session.live.close();
		session.attachments.stop();
		void Promise.all([session.engine.settled(), session.attachments.settled()]).then(() => session.stores.map((store) => store.close()));
	}

	async syncAll(): Promise<void> {
		const session = this.session;
		if (!session) return;
		this.setStatus("Syncing");
		try {
			await session.engine.syncAll();
			// These can take a while, and notes sync live in the meantime.
			if (this.session === session) session.editors.refresh();
			await session.attachments.syncAll();
		} catch (error) {
			// Losing the connection halfway is not an error: everything is synced again after reconnecting.
			if (this.session === session && this.status !== "Offline") {
				console.error("Livewire", error);
				this.setStatus(error instanceof OutdatedServer ? "Outdated server" : "Error");
			}
			return;
		}
		if (this.session !== session) return;
		if (this.status === "Syncing") this.setStatus("Synced");
	}

	private setStatus(status: Status): void {
		this.status = status;
		const { filesLeft } = this;
		this.statusBar?.setText(`Sync: ${status}${status === "Syncing" && filesLeft ? `, ${filesLeft} files left` : ""}`);
		this.settingsTab.refresh();
	}
}

function defaultName(): string {
	if (Platform.isIosApp) return Platform.isTablet ? "iPad" : "iPhone";
	if (Platform.isAndroidApp) return Platform.isTablet ? "Android tablet" : "Android phone";
	return Platform.isMacOS ? "Mac" : Platform.isWin ? "Windows computer" : "Linux computer";
}
