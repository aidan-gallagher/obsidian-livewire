import { ButtonComponent, Menu, Modal, moment, Notice, Platform, PluginSettingTab, setIcon, Setting, TextComponent } from "obsidian";
import type { App } from "obsidian";
import qrcode from "qrcode-generator";

import { cleanServer, deviceId, invitationLink, readInvitation, Refusal } from "../client/pairing.ts";
import type { Invitation } from "../client/pairing.ts";
import { isNote } from "../src/protocol.ts";
import type { Connection, Device } from "../src/protocol.ts";
import type Livewire from "./main.ts";
import { syncedFiles } from "./storage.ts";

const SETUP_GUIDE = "https://obsidian-livewire-site.aidangallagher.workers.dev/set-up";
const UPDATE_GUIDE = "https://github.com/aidan-gallagher/obsidian-livewire/blob/main/CONTRIBUTING.md#update-your-server";
const REFRESH_MS = 2000;
const MAX_LISTED = 20;
const INVITATION_MS = 10 * 60_000;

/** An invitation on the screen, until a device uses it. */
interface Awaited {
	/** The devices from before the invitation. */
	known: Set<string>;
	until: number;
	modal: InvitationModal;
}

export class SettingsTab extends PluginSettingTab {
	private readonly plugin: Livewire;
	private shown: Connection | undefined;
	private devices: Device[] = [];
	private awaited: Awaited | undefined;
	private drawStatus = () => {};

	constructor(plugin: Livewire) {
		super(plugin.app, plugin);
		this.plugin = plugin;
	}

	/** Call when the status changes. Redraws only what a new status affects, so nothing being typed is lost. */
	refresh(): void {
		if (!this.containerEl.isShown()) return;
		if (this.shown === this.plugin.settings.connection) this.drawStatus();
		else this.display();
	}

	override display(): void {
		this.clear();
		this.shown = this.plugin.settings.connection;
		if (this.shown) this.showConnected(this.shown);
		else this.showQuestion();
	}

	/** Saves typing the server's address. Call when this screen is open. */
	offer(server: string): void {
		if (this.plugin.settings.connection) new Notice("This vault is already connected. To sync another one too, press Add another vault.");
		else this.showStart(server);
	}

	override hide(): void {
		this.clear();
		super.hide();
	}

	private clear(): void {
		this.containerEl.empty();
		this.awaited = undefined;
		this.devices = [];
		this.drawStatus = () => {};
	}

	/** Rows drawn as one block, like in Obsidian's own settings. Older versions draw them separately. */
	private addGroup(heading?: string): HTMLElement {
		const group = this.containerEl.createDiv("setting-group");
		if (heading) new Setting(group).setName(heading).setHeading();
		return group.createDiv("setting-items");
	}

	private showQuestion(): void {
		this.containerEl.empty();
		new Setting(this.addGroup())
			.setName("Do you already use Livewire?")
			.setDesc("On another device, or in another vault.")
			.addButton((button) => button.setButtonText("Yes, connect to it").onClick(() => this.showJoin()))
			.addButton((button) => button.setButtonText("No, this is my first").onClick(() => this.showStart()));
	}

	private showJoin(): void {
		const { containerEl, plugin } = this;
		this.showHeading("Connect to your other device");
		const [press, then] = Platform.isMobile ? ["Show QR code", "Scan the code with this device's camera"] : ["Show link", "Open the link on this computer"];
		const steps = containerEl.createEl("ol");
		for (const [before, button, after] of [
			["On your other device, open ", "Settings → Livewire", "."],
			["Press ", press, "."],
			[`${then}, then press `, "Open in Obsidian", "."],
		] as const) {
			const step = steps.createEl("li", { text: before });
			step.createEl("b", { text: button });
			step.appendText(after);
		}
		let link = "";
		new Setting(this.addGroup())
			.setName("Or paste the link here")
			.addText((text) => text.setPlaceholder("https://…/pair#…").onChange((value) => (link = value.trim())))
			.addButton((button) =>
				button
					.setButtonText("Connect")
					.setCta()
					.onClick(() => {
						const invitation = readInvitation(link);
						if (invitation) void confirmPairing(plugin, invitation);
						else new Notice("That is not a pairing link.");
					}),
			);
	}

	private showStart(server = ""): void {
		const { containerEl, plugin } = this;
		this.showHeading("Connect to your server");
		const intro = containerEl.createEl("p", { text: "Livewire syncs through a server of your own, on Cloudflare. If you don't have one yet, the " });
		intro.createEl("a", { text: "setup guide", href: SETUP_GUIDE });
		intro.appendText(" shows how to start one.");
		let key: string | undefined;
		const fields = this.addGroup();
		new Setting(fields).setName("Server address").addText((text) => text.setPlaceholder("https://…").setValue(server).onChange((value) => (server = value.trim())));
		const keyField = new Setting(fields)
			.setName("Key")
			.setDesc("You gave this server a key. Enter it here, then press Start again.")
			.addText((text) => {
				text.inputEl.type = "password";
				text.onChange((value) => (key = value.trim()));
			});
		keyField.settingEl.hide();
		const create = async () => {
			try {
				await plugin.create(server, key);
			} catch (error) {
				const status = error instanceof Refusal ? error.status : undefined;
				if (status === 409) {
					tell(plugin, "The first device is already connected to this server", "To add a new device, open Settings → Livewire on a connected device, then press Show QR code or Show link.");
				} else if (status === 401 && key === undefined) {
					key = "";
					keyField.settingEl.show();
				} else throw error;
			}
		};
		new Setting(fields).addButton((button) =>
			button
				.setButtonText("Start")
				.setCta()
				.onClick(() =>
					attempt(button.buttonEl, async () => {
						// Named, because any web page can open Obsidian with an address filled in.
						const { host } = new URL(cleanServer(server));
						ask(plugin, `Sync “${plugin.app.vault.getName()}”?`, await describeUpload(plugin, host), "Sync this vault", create);
					}),
				),
		);
	}

	private showHeading(text: string): void {
		this.containerEl.empty();
		new Setting(this.containerEl)
			.setName(text)
			.setHeading()
			.addButton((button) => button.setButtonText("Back").onClick(() => this.showQuestion()));
	}

	private showConnected(connection: Connection): void {
		const group = this.addGroup();
		const status = new Setting(group);
		this.drawStatus = () => this.showStatus(status);
		this.drawStatus();
		void this.watchNotSynced(new Setting(group));

		const add = this.addGroup("Add a device");
		new Setting(add)
			.setName("Phone or tablet")
			.setDesc("Scan a code with its camera.")
			.addButton((button) => button.setButtonText("Show QR code").onClick(() => attempt(button.buttonEl, () => this.showInvitation(connection, "code"))));
		new Setting(add)
			.setName("Computer")
			.setDesc("Open a link on it.")
			.addButton((button) => button.setButtonText("Show link").onClick(() => attempt(button.buttonEl, () => this.showInvitation(connection, "link"))));

		void this.watchDevices(this.addGroup("Your devices"), deviceId(connection.token));
		new Setting(this.addGroup())
			.setName("Another vault")
			.setDesc("Syncs through the same server, separately from this one.")
			.addButton((button) => button.setButtonText("Add another vault").onClick(() => attempt(button.buttonEl, () => this.showVaultInvitation(connection))));
		this.showAdvanced(connection);
	}

	private showStatus(row: Setting): void {
		const { plugin } = this;
		const others = this.devices.length - 1;
		const [icon, color, name, description] = {
			Synced: [
				"circle-check",
				"--text-success",
				"Your notes are up to date",
				others > 0 ? `Syncing with ${others} other ${others === 1 ? "device" : "devices"}.` : "Add another device to see your notes there too.",
			],
			Syncing: plugin.filesLeft
				? ["refresh-cw", "--text-muted", "Syncing pictures and other files…", `${plugin.filesLeft} left. Your notes already sync.`]
				: ["refresh-cw", "--text-muted", "Syncing your notes…", ""],
			Error: ["triangle-alert", "--text-error", "Some files did not sync", "They are safe on this device."],
			"Outdated server": ["triangle-alert", "--text-error", "Update your server", "It's too old for some of your files. Until you update it, they won't sync."],
			Offline: ["cloud-off", "--text-muted", navigator.onLine ? "Connecting to your server…" : "You're offline", "Changes are saved here, and sync once you're connected."],
			"Not connected": ["cloud-off", "--text-muted", "Not connected", ""],
		}[plugin.status];
		row.clear();
		const mark = createSpan();
		mark.setCssStyles({ color: `var(${color})`, display: "inline-flex", verticalAlign: "text-bottom", marginRight: "var(--size-4-2)" });
		setIcon(mark, icon);
		row.setName(createFragment((parts) => parts.append(mark, name))).setDesc(description);
		if (plugin.status === "Error") row.addButton((button) => button.setButtonText("Try again").onClick(() => void plugin.syncAll()));
		if (plugin.status === "Outdated server") row.addButton((button) => button.setButtonText("Show me how").onClick(() => window.open(UPDATE_GUIDE)));
	}

	private async watchNotSynced(row: Setting): Promise<void> {
		let drawn: string | undefined;
		for (; row.settingEl.isConnected; await sleep(REFRESH_MS)) {
			const files = [...this.plugin.notSynced];
			const drawing = JSON.stringify(files);
			if (drawing === drawn) continue;
			drawn = drawing;
			row.settingEl.toggle(files.length > 0);
			row.setName(files.length === 1 ? "One file doesn't sync" : `${files.length} files don't sync`).setDesc(
				createFragment((list) => {
					for (const [path, reason] of files.slice(0, MAX_LISTED)) list.createDiv({ text: `${path}: ${reason}` });
					if (files.length > MAX_LISTED) list.createDiv({ text: `And ${files.length - MAX_LISTED} more` });
				}),
			);
		}
	}

	/** Shows a link that adds one device, and says so once a device has used it. */
	private async showInvitation(connection: Connection, as: "code" | "link"): Promise<void> {
		const { app, live, settings } = this.plugin;
		if (!live) throw new Error("Not connected");
		const known = new Set((await live.call("devices", undefined)).map(({ id }) => id));
		const code = await live.call("invite", undefined);
		const link = invitationLink({ ...connection, code }, { from: settings.device, name: app.vault.getName() });
		const modal = new InvitationModal(app, link, as);
		const awaited = { known, until: Date.now() + INVITATION_MS, modal };
		this.awaited = awaited;
		modal.onClose = () => {
			if (this.awaited === awaited) this.awaited = undefined;
		};
		modal.open();
	}

	private async showVaultInvitation({ server }: Connection): Promise<void> {
		const { app, live } = this.plugin;
		if (!live) throw new Error("Not connected");
		new InvitationModal(app, invitationLink({ server, ...(await live.call("inviteVault", undefined)), isNew: true }), "vault").open();
	}

	/** Keeps the list of devices current until the screen closes. */
	private async watchDevices(list: HTMLElement, own: string): Promise<void> {
		let drawn = "";
		for (; list.isConnected; await sleep(REFRESH_MS)) {
			let devices: Device[] | undefined;
			try {
				devices = await this.plugin.live?.call("devices", undefined);
			} catch {
				// Offline. Shown below.
			}
			if (!list.isConnected) return;
			if (devices) {
				const countChanged = devices.length !== this.devices.length;
				this.devices = devices;
				if (countChanged) this.drawStatus();
				this.updateAwaited(devices);
			}
			const rows = devices?.map((device) => ({ ...device, detail: device.id === own ? "This device" : lastSeen(device) }));
			const drawing = JSON.stringify(rows?.map(({ id, name, detail }) => [id, name, detail]));
			if (drawing === drawn) continue;
			drawn = drawing;
			list.empty();
			if (!rows) new Setting(list).setDesc("Shown when this device is connected.");
			for (const { id, name, detail } of rows ?? []) {
				// On phones, only rows with this class keep their button beside the name.
				const row = new Setting(list).setName(name).setDesc(detail).setClass("mod-toggle");
				if (id !== own) row.addExtraButton((button) => button.setIcon("more-horizontal").setTooltip(`Options for ${name}`).onClick(() => this.showMenu(button.extraSettingsEl, id, name)));
			}
		}
	}

	private updateAwaited(devices: Device[]): void {
		const { awaited } = this;
		if (!awaited) return;
		const added = devices.find(({ id }) => !awaited.known.has(id));
		if (added && isConnected(added)) {
			awaited.modal.finish(`✓ ${added.name} connected`, "It now stays in step with your other devices by itself.");
			this.awaited = undefined;
		} else if (Date.now() > awaited.until) {
			awaited.modal.finish("This has expired", "To add a device, close this and make a new one.");
			this.awaited = undefined;
		}
	}

	private showMenu(button: HTMLElement, id: string, name: string): void {
		const menu = new Menu();
		menu.addItem((item) =>
			item
				.setTitle("Remove")
				.setIcon("trash-2")
				.setWarning(true)
				.onClick(() =>
					ask(this.plugin, `Remove “${name}”?`, "It stops syncing. The notes already on it stay there.", "Remove", async () => {
						if (!this.plugin.live) throw new Error("Not connected");
						await this.plugin.live.call("removeDevice", id);
					}),
				),
		);
		const { left, bottom } = button.getBoundingClientRect();
		menu.showAtPosition({ x: left, y: bottom }, button.doc);
	}

	private showAdvanced({ server }: Connection): void {
		const { containerEl, plugin } = this;
		const advanced = containerEl.createEl("details");
		advanced.setCssStyles({ marginTop: "var(--size-4-8)" });
		advanced.createEl("summary", { text: "Advanced" }).setCssStyles({ cursor: "pointer", marginBottom: "var(--size-4-3)" });
		const rows = advanced.createDiv("setting-group").createDiv("setting-items");
		new Setting(rows)
			.setName("This device's name")
			.setDesc("Shown on your other devices, and next to your cursor.")
			.addText((text) => {
				text.setValue(plugin.settings.device);
				// When finished, rather than at each letter.
				text.inputEl.addEventListener("change", async () => {
					await attempt(text.inputEl, () => plugin.rename(text.getValue().trim()));
					text.setValue(plugin.settings.device);
				});
			});
		new Setting(rows).setName("Server").setDesc(server);
		new Setting(rows)
			.setName("Disconnect this device")
			.setDesc("It stops syncing. Your notes stay here.")
			.addButton((button) =>
				button.setButtonText("Disconnect").onClick(() => {
					const again = this.devices.length > 1 ? "a QR code or link from another device" : "your server's key, and start with a new vault there. If it has no key, add one in Cloudflare";
					ask(plugin, "Disconnect this device?", `It stops syncing. Your notes stay here. To connect again, you need ${again}.`, "Disconnect", () => plugin.connect(undefined));
				}),
			);
	}
}

/** Until a device first syncs, the server gives both times as the same. */
function isConnected({ online, added, seen }: Device): boolean {
	return online || seen > added;
}

function lastSeen(device: Device): string {
	if (device.online) return "Online now";
	return isConnected(device) ? `Last seen ${moment.unix(Math.min(device.seen, Date.now()) / 1000).fromNow()}` : "Never connected";
}

export async function confirmPairing(plugin: Livewire, invitation: Invitation): Promise<void> {
	const { vault } = plugin.app;
	const { host } = new URL(invitation.server);
	const files = await syncedFiles(plugin.app);
	const effect = invitation.isNew
		? await describeUpload(plugin, host)
		: files.length
			? `${countFiles(files)} in this vault will be shared with ${host}, and with every device connected there.`
			: `Your notes on ${host} will be copied into this vault. Anything you write here will be shared with every device connected there.`;
	const replaces = plugin.settings.connection ? " This replaces the vault it syncs with now." : "";
	ask(plugin, `Sync “${vault.getName()}”?`, `${effect}${replaces} Only continue if you made this link yourself.`, "Sync this vault", async () => {
		await plugin.join(invitation);
		new Notice("Connected. Your notes are syncing.");
	});
}

function countFiles(paths: string[]): string {
	const notes = paths.filter(isNote).length;
	const others = paths.length - notes;
	if (!others) return `The ${notes === 1 ? "one note" : `${notes} notes`}`;
	return `The ${notes} ${notes === 1 ? "note" : "notes"} and ${others} other ${others === 1 ? "file" : "files"}`;
}

/** What starting a new vault on a server does. */
async function describeUpload(plugin: Livewire, where: string): Promise<string> {
	const files = await syncedFiles(plugin.app);
	return files.length ? `${countFiles(files)} in this vault will be uploaded to ${where}.` : `This vault has no notes yet. The ones you write will be uploaded to ${where}.`;
}

function tell(plugin: Livewire, title: string, text: string): void {
	const modal = new Modal(plugin.app);
	modal.setTitle(title);
	modal.contentEl.createEl("p", { text });
	new Setting(modal.contentEl).addButton((button) => button.setButtonText("Done").setCta().onClick(() => modal.close()));
	modal.open();
}

function ask(plugin: Livewire, title: string, text: string, action: string, work: () => Promise<void>): void {
	const modal = new Modal(plugin.app);
	modal.setTitle(title);
	modal.contentEl.createEl("p", { text });
	new Setting(modal.contentEl)
		.addButton((button) => button.setButtonText("Cancel").onClick(() => modal.close()))
		.addButton((button) =>
			button
				.setButtonText(action)
				.setCta()
				.onClick(() =>
					attempt(button.buttonEl, async () => {
						await work();
						modal.close();
					}),
				),
		);
	modal.open();
}

class InvitationModal extends Modal {
	constructor(app: App, link: string, as: "code" | "link" | "vault") {
		super(app);
		if (as === "code") this.showCode(link);
		else this.showLink(link, as === "vault");
		const notes = this.contentEl.createEl("ul");
		notes.setCssStyles({ color: "var(--text-muted)", fontSize: "var(--font-ui-small)", marginBottom: "0" });
		notes.createEl("li", { text: "Works once, within 10 minutes" });
		notes.createEl("li", { text: `Keep it private, as it gives access to your ${as === "vault" ? "server" : "notes"}` });
	}

	private showCode(link: string): void {
		this.setTitle("Scan with your phone's camera");
		const code = qrcode(0, "M");
		code.addData(link);
		code.make();
		// White behind the code, because cameras cannot read it on a dark theme.
		const image = this.contentEl.createEl("img", { attr: { src: code.createDataURL(6, 24), alt: "Pairing QR code" } });
		image.setCssStyles({ display: "block", margin: "0 auto", width: "min(100%, 320px)", imageRendering: "pixelated" });
	}

	private showLink(link: string, forVault: boolean): void {
		this.setTitle(forVault ? "Paste this in the other vault" : "Open this on the new computer");
		if (forVault) this.contentEl.createEl("p", { text: "Open that vault, go to Settings → Livewire, and press Yes, connect to it." });
		const row = this.contentEl.createDiv();
		row.setCssStyles({ display: "flex", gap: "var(--size-4-2)" });
		const field = new TextComponent(row).setValue(link).inputEl;
		field.readOnly = true;
		field.ariaLabel = "Link";
		field.setCssStyles({ flex: "1", minWidth: "0" });
		field.addEventListener("focus", () => field.select());
		const button = new ButtonComponent(row).setButtonText("Copy link").setCta();
		button.onClick(async () => {
			try {
				await navigator.clipboard.writeText(link);
			} catch {
				field.focus();
				new Notice("Obsidian could not copy the link. It is selected, so you can copy it yourself.");
				return;
			}
			button.setButtonText("Copied");
			window.setTimeout(() => button.setButtonText("Copy link"), 3000);
		});
	}

	/** Replaces the invitation, which no longer works. */
	finish(title: string, text: string): void {
		this.setTitle(title);
		this.contentEl.empty();
		this.contentEl.createEl("p", { text });
		new Setting(this.contentEl).addButton((button) =>
			button
				.setButtonText("Done")
				.setCta()
				.onClick(() => this.close()),
		);
	}
}

/** Runs the work behind a button or field, which cannot be used again until it is done. */
async function attempt(control: HTMLButtonElement | HTMLInputElement, work: () => Promise<void>): Promise<void> {
	control.disabled = true;
	try {
		await work();
	} catch (error) {
		new Notice(error instanceof Error ? error.message : String(error));
	} finally {
		control.disabled = false;
	}
}
