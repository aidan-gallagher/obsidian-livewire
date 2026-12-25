import { Platform, Plugin, PluginSettingTab, Setting } from "obsidian";
import type { TAbstractFile } from "obsidian";

import { Engine } from "../client/engine.ts";
import { LiveRemote } from "../client/live.ts";
import { Editors, editorSlot, isBound, unbind } from "./editors.ts";
import { DatabaseStore, vaultFiles } from "./storage.ts";
import { trackViews } from "./views.ts";

interface Settings {
	server: string;
	vault: string;
	device: string;
}

interface Session {
	engine: Engine;
	editors: Editors;
	live: LiveRemote;
	store: DatabaseStore;
}

const SETTINGS_KEY = "live-vault-sync";

export default class LiveVaultSync extends Plugin {
	settings: Settings = { server: "", vault: "", device: Platform.isMobile ? "Phone" : "Laptop" };
	status = "Not set up";
	private statusBar: HTMLElement | undefined;
	private session: Session | undefined;

	override onload(): void {
		// Kept out of the vault, so connection details are never synced or committed with the notes.
		Object.assign(this.settings, this.app.loadLocalStorage(SETTINGS_KEY));
		this.statusBar = this.addStatusBarItem();
		this.setStatus(this.status);
		this.addSettingTab(new SettingsTab(this));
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

	connect(settings: Settings): void {
		this.settings = settings;
		this.app.saveLocalStorage(SETTINGS_KEY, settings);
		this.stop();
		void this.start();
	}

	private async start(): Promise<void> {
		const { server, vault, device } = this.settings;
		if (!server || !vault) return this.setStatus("Not set up");

		const onError = (path: string, error: unknown) => {
			// Edits made offline are stored, and sent after reconnecting.
			if (this.status === "Offline") return;
			console.error(`Live Vault Sync: ${path}`, error);
			this.setStatus("Error");
		};
		const live = new LiveRemote(server, vault, {
			onConnected: () => void this.syncAll(),
			onDisconnected: () => {
				this.setStatus("Offline");
				editors.hideCursors();
			},
			onUpdate: (note, version, update) => void engine.receive(note, version, update),
			onCursor: (note, update) => editors.receiveCursor(note, update),
		});
		const { appId } = this.app as unknown as { appId: string };
		const store = new DatabaseStore(`live-vault-sync/${appId}/${server}/${vault}`);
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
		await session.engine.syncAll();
		if (this.session !== session) return;
		if (this.status === "Syncing") this.setStatus("Synced");
		session.editors.refresh();
	}

	private setStatus(status: string): void {
		this.status = status;
		this.statusBar?.setText(`Sync: ${status}`);
	}
}

class SettingsTab extends PluginSettingTab {
	private readonly plugin: LiveVaultSync;

	constructor(plugin: LiveVaultSync) {
		super(plugin.app, plugin);
		this.plugin = plugin;
	}

	override display(): void {
		const { containerEl, plugin } = this;
		const draft = { ...plugin.settings };
		const field = (key: keyof Settings, name: string, description: string) =>
			new Setting(containerEl)
				.setName(name)
				.setDesc(description)
				.addText((text) => text.setValue(draft[key]).onChange((value) => (draft[key] = value.trim())));

		containerEl.empty();
		field("server", "Server", "The address of your Worker.");
		field("vault", "Vault name", "Devices that use the same name share the same notes.");
		field("device", "Device name", "Shown next to your cursor on other devices.");
		new Setting(containerEl).setDesc(`Status: ${plugin.status}`).addButton((button) =>
			button
				.setButtonText("Connect")
				.setCta()
				.onClick(() => {
					plugin.connect(draft);
					this.display();
				}),
		);
	}
}
