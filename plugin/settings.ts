import { Menu, Modal, moment, Notice, Platform, PluginSettingTab, setIcon, Setting } from "obsidian";
import qrcode from "qrcode-generator";

import { deviceId, invitationLink, readInvitation } from "../client/pairing.ts";
import type { Invitation } from "../client/pairing.ts";
import type { Connection, Device } from "../src/protocol.ts";
import type Livewire from "./main.ts";

const SETUP_GUIDE = "https://obsidian-livewire-site.aidangallagher.workers.dev/set-up";
const REFRESH_MS = 2000;
const INVITATION_MS = 10 * 60_000;

/** Follows a new device from the moment it is invited. */
interface Awaited {
	/** The devices from before the invitation. */
	known: Set<string>;
	until: number;
	show(text: string, connected: boolean): void;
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
			.setName("Do you already use Livewire on another device?")
			.addButton((button) => button.setButtonText("Yes, connect to it").onClick(() => this.showJoin()))
			.addButton((button) => button.setButtonText("No, this is my first").onClick(() => this.showStart()));
	}

	private showJoin(): void {
		const { containerEl, plugin } = this;
		this.showHeading("Connect to your other device");
		const [press, then] = Platform.isMobile ? ["Show QR code", "Scan the code with this device's camera"] : ["Copy link", "Open the link on this computer"];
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
						if (invitation) confirmPairing(plugin, invitation);
						else new Notice("That is not a pairing link.");
					}),
			);
	}

	private showStart(): void {
		const { containerEl, plugin } = this;
		this.showHeading("Connect to your server");
		const intro = containerEl.createEl("p", { text: "Livewire syncs through a server of your own, on Cloudflare. If you don't have one yet, the " });
		intro.createEl("a", { text: "setup guide", href: SETUP_GUIDE });
		intro.appendText(" shows how to start one.");
		let server = "";
		let key = "";
		const fields = this.addGroup();
		new Setting(fields).setName("Server address").addText((text) => text.setPlaceholder("https://…").onChange((value) => (server = value.trim())));
		new Setting(fields)
			.setName("Key")
			.setDesc("The one you saved when you set up the server.")
			.addText((text) => {
				text.inputEl.type = "password";
				text.onChange((value) => (key = value.trim()));
			});
		new Setting(fields).addButton((button) =>
			button
				.setButtonText("Start")
				.setCta()
				.onClick(() => attempt(button.buttonEl, () => plugin.create(server, key))),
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
		const status = new Setting(this.addGroup());
		this.drawStatus = () => this.showStatus(status);
		this.drawStatus();

		const add = this.addGroup("Add a device");
		new Setting(add)
			.setName("Phone or tablet")
			.setDesc("Scan a code with its camera.")
			.addButton((button) =>
				button.setButtonText("Show QR code").onClick(() => attempt(button.buttonEl, () => this.showCode(connection))),
			);
		this.addLinkButton(new Setting(add).setName("Computer"), connection);

		void this.watchDevices(this.addGroup("Your devices"), deviceId(connection.token));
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
			Syncing: ["refresh-cw", "--text-muted", "Syncing your notes…", ""],
			Error: ["triangle-alert", "--text-error", "Some notes did not sync", "They are safe on this device."],
			Offline: ["cloud-off", "--text-muted", navigator.onLine ? "Connecting to your server…" : "You're offline", "Changes are saved here, and sync once you're connected."],
			"Not connected": ["cloud-off", "--text-muted", "Not connected", ""],
		}[plugin.status];
		row.clear();
		const mark = createSpan();
		mark.setCssStyles({ color: `var(${color})`, display: "inline-flex", verticalAlign: "text-bottom", marginRight: "var(--size-4-2)" });
		setIcon(mark, icon);
		row.setName(createFragment((parts) => parts.append(mark, name))).setDesc(description);
		if (plugin.status === "Error") row.addButton((button) => button.setButtonText("Try again").onClick(() => void plugin.syncAll()));
	}

	/** Makes a link that adds one device, and tells `show` when a device has used it. */
	private async invite(connection: Connection, show: Awaited["show"]): Promise<string> {
		const { live } = this.plugin;
		if (!live) throw new Error("Not connected");
		const known = new Set((await live.call("devices", undefined)).map(({ id }) => id));
		const link = invitationLink({ ...connection, code: await live.call("invite", undefined) });
		this.awaited = { known, until: Date.now() + INVITATION_MS, show };
		return link;
	}

	private async showCode(connection: Connection): Promise<void> {
		const modal = new InvitationModal(this.app);
		const link = await this.invite(connection, (text, connected) => modal.show(text, connected));
		const { awaited } = this;
		modal.onClose = () => {
			if (this.awaited === awaited) this.awaited = undefined;
		};
		modal.showCode(link);
		modal.open();
	}

	private addLinkButton(row: Setting, connection: Connection): void {
		row.setDesc("Open a link on it.");
		let ready: string | undefined;
		row.addButton((button) =>
			button.setButtonText("Copy link").onClick(() =>
				attempt(button.buttonEl, async () => {
					const link = ready ?? (await this.invite(connection, (text) => row.setDesc(text)));
					ready = undefined;
					try {
						await navigator.clipboard.writeText(link);
					} catch {
						// iPhones only allow copying straight after a tap, and making the link took too long.
						ready = link;
						button.setButtonText("Tap again to copy");
						return;
					}
					button.setButtonText("Copied");
					window.setTimeout(() => button.setButtonText("Copy link"), 3000);
					row.setDesc("Open it on the other computer within ten minutes, and keep it private. Waiting for it to connect…");
				}),
			),
		);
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
			awaited.show(`✓ ${added.name} connected`, true);
			this.awaited = undefined;
		} else if (added) {
			awaited.show(`${added.name} joined. Waiting for it to sync…`, false);
		} else if (Date.now() > awaited.until) {
			awaited.show("This has expired. Make a new one to add a device.", false);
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
					const again = this.devices.length > 1 ? "a QR code or link from another device" : "your server's key, and start with a new vault there";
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

export function confirmPairing(plugin: Livewire, invitation: Invitation): void {
	const { vault } = plugin.app;
	const { host } = new URL(invitation.server);
	const count = vault.getMarkdownFiles().length;
	const effect = count
		? `The ${count === 1 ? "one note" : `${count} notes`} in this vault will be shared with ${host}, and with every device connected there.`
		: `Your notes on ${host} will be copied into this vault. Anything you write here will be shared with every device connected there.`;
	const replaces = plugin.settings.connection ? " This replaces the vault it syncs with now." : "";
	ask(plugin, `Sync “${vault.getName()}”?`, `${effect}${replaces} Only continue if you made this link yourself.`, "Sync this vault", async () => {
		await plugin.join(invitation);
		new Notice("Connected. Your notes are syncing.");
	});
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
	private readonly progress = createEl("p", { text: "Waiting for your device…", attr: { role: "status" } });

	showCode(link: string): void {
		this.setTitle("Scan this with your phone's camera");
		const code = qrcode(0, "M");
		code.addData(link);
		code.make();
		// White behind the code, because cameras cannot read it on a dark theme.
		const image = this.contentEl.createEl("img", { attr: { src: code.createDataURL(6, 24), alt: "Pairing QR code" } });
		image.setCssStyles({ display: "block", margin: "0 auto", width: "min(100%, 320px)", imageRendering: "pixelated" });
		this.contentEl.append(this.progress);
		this.progress.setCssStyles({ textAlign: "center", fontWeight: "var(--font-semibold)" });
		const warning = this.contentEl.createEl("p", { text: "Works once, for ten minutes. Anyone who scans it gets your notes, so don't share it." });
		warning.setCssStyles({ textAlign: "center", color: "var(--text-muted)", fontSize: "var(--font-ui-small)" });
	}

	show(text: string, connected: boolean): void {
		this.progress.setText(text);
		if (!connected) return;
		this.setTitle(text);
		this.contentEl.empty();
		this.contentEl.createEl("p", { text: "It now stays in step with your other devices by itself." });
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
