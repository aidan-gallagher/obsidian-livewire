import { Notice, Platform, Plugin, requestUrl } from "obsidian";
import type { TAbstractFile } from "obsidian";

import { Engine } from "../client/engine.ts";
import { LiveRemote } from "../client/live.ts";
import { checkInvitation, createVault, joinVault } from "../client/pairing.ts";
import type { Invitation, Post } from "../client/pairing.ts";
import type { Connection } from "../src/protocol.ts";
import { Editors, editorSlot, isBound, unbind } from "./editors.ts";
import { confirmPairing, SettingsTab } from "./settings.ts";
import { DatabaseStore, vaultFiles } from "./storage.ts";
import { trackViews } from "./views.ts";

interface Settings {
	/** What other devices call this one. */
	device: string;
	connection?: Connection;
}

interface Session {
	engine: Engine;
	editors: Editors;
	live: LiveRemote;
	store: DatabaseStore;
}

const SETTINGS_KEY = "live-vault-sync";

/** Obsidian's own requests are not limited to servers that allow web pages to call them. */
const post: Post = async (url, body) => {
	const response = await requestUrl({ url, method: "POST", contentType: "application/json", body: JSON.stringify(body), throw: false });
	const isJson = response.headers["content-type"]?.includes("application/json");
	return { status: response.status, json: isJson ? response.json : {} };
};

export default class LiveVaultSync extends Plugin {
	settings: Settings = { device: Platform.isTablet ? "Tablet" : Platform.isMobile ? "Phone" : "Laptop" };
	status = "Not connected";
	private readonly settingsTab = new SettingsTab(this);
	private statusBar: HTMLElement | undefined;
	private session: Session | undefined;

	override onload(): void {
		// Kept out of the vault, so the device's token is never synced or committed with the notes.
		Object.assign(this.settings, this.app.loadLocalStorage(SETTINGS_KEY));
		this.statusBar = this.addStatusBarItem();
		this.setStatus(this.status);
		this.addSettingTab(this.settingsTab);
		this.registerObsidianProtocolHandler("live-vault-sync", ({ server, id, code }) => {
			const invitation = checkInvitation({ server, vault: id, code });
			if (!invitation) new Notice("This pairing link is not complete. Scan the QR code again.");
			// Any web page can open such a link, and joining a stranger's vault would send them every note.
			else confirmPairing(this, invitation);
		});
		this.registerDomEvent(document, "visibilitychange", () => {
			if (document.visibilityState === "visible") this.live?.wake();
		});
		this.registerDomEvent(window, "online", () => this.live?.wake());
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
			const changed = (file: TAbstractFile) => void this.session?.engine.fileChanged(file.path);
			this.registerEvent(vault.on("create", changed));
			this.registerEvent(
				vault.on("modify", (file) => {
					this.session?.editors.shareSave(file.path);
					changed(file);
				}),
			);
			this.registerEvent(vault.on("rename", (file, from) => void this.session?.engine.fileRenamed(from, file.path)));
			this.registerEvent(vault.on("delete", (file) => void this.session?.engine.fileDeleted(file.path)));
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

	async join(invitation: Invitation): Promise<void> {
		this.connect(await joinVault(post, invitation, this.settings.device));
	}

	async create(server: string, setupCode: string): Promise<void> {
		this.connect(await createVault(post, server, setupCode, this.settings.device));
	}

	/** Without a connection, syncing stops. Notes stay where they are. */
	connect(connection?: Connection): void {
		this.save({ ...this.settings, connection });
		this.stop();
		void this.start();
	}

	save(settings: Settings): void {
		this.settings = settings;
		this.app.saveLocalStorage(SETTINGS_KEY, settings);
	}

	private async start(): Promise<void> {
		const { connection, device } = this.settings;
		if (!connection) return this.setStatus("Not connected");

		const onError = (path: string, error: unknown) => {
			// Edits made offline are stored, and sent after reconnecting.
			if (this.status === "Offline") return;
			console.error(`Live Vault Sync: ${path}`, error);
			this.setStatus("Error");
		};
		const live = new LiveRemote(connection, {
			onConnected: () => void this.syncAll(),
			onDisconnected: () => {
				this.setStatus("Offline");
				editors.hideCursors();
			},
			onRemoved: () => {
				this.connect(undefined);
				new Notice("This device was removed from the vault, so it no longer syncs. Your notes are still here.", 0);
			},
			onUpdate: (note, version, update) => void engine.receive(note, version, update),
			onCursor: (note, update) => editors.receiveCursor(note, update),
		});
		const { appId } = this.app as unknown as { appId: string };
		const store = new DatabaseStore(`live-vault-sync/${appId}/${connection.server}/${connection.vault}`);
		const engine = new Engine({ files: vaultFiles(this.app), store, remote: live, onError });
		const editors = new Editors({
			workspace: this.app.workspace,
			engine,
			device,
			sendCursor: (note, update) => live.sendCursor(note, update),
			onError,
		});

		const session = { engine, editors, live, store };
		this.session = session;
		this.setStatus("Offline");
		await engine.start();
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
		void session.engine.settled().then(() => session.store.close());
	}

	private async syncAll(): Promise<void> {
		const session = this.session;
		if (!session) return;
		this.setStatus("Syncing");
		try {
			await session.engine.syncAll();
		} catch (error) {
			// Losing the connection halfway is not an error: everything is synced again after reconnecting.
			if (this.session === session && this.status !== "Offline") {
				console.error("Live Vault Sync", error);
				this.setStatus("Error");
			}
			return;
		}
		if (this.session !== session) return;
		if (this.status === "Syncing") this.setStatus("Synced");
		session.editors.refresh();
	}

	private setStatus(status: string): void {
		this.status = status;
		this.statusBar?.setText(`Sync: ${status}`);
		this.settingsTab.refresh();
	}
}
