import { Modal, Notice, PluginSettingTab, Setting } from "obsidian";
import qrcode from "qrcode-generator";

import { invitationLink, readInvitation } from "../client/pairing.ts";
import type { Invitation } from "../client/pairing.ts";
import type { Device } from "../src/protocol.ts";
import type LiveVaultSync from "./main.ts";

export class SettingsTab extends PluginSettingTab {
	private readonly plugin: LiveVaultSync;
	private shown = "";

	constructor(plugin: LiveVaultSync) {
		super(plugin.app, plugin);
		this.plugin = plugin;
	}

	/** Call when the status changes. Redraws only what a new status affects, so nothing being typed is lost. */
	refresh(): void {
		if (this.containerEl.isShown() && this.shown !== this.plugin.status) this.display();
	}

	override display(): void {
		const { containerEl, plugin } = this;
		const { connection, device } = plugin.settings;
		this.shown = plugin.status;
		containerEl.empty();

		new Setting(containerEl)
			.setName("Device name")
			.setDesc("Shown next to your cursor on other devices. Set it before connecting.")
			.addText((text) => text.setValue(device).onChange((value) => plugin.save({ ...plugin.settings, device: value.trim() || "Unnamed device" })));
		if (connection) this.showConnected(connection.server);
		else this.showNotConnected();
	}

	private showNotConnected(): void {
		const { containerEl, plugin } = this;
		let link = "";
		new Setting(containerEl)
			.setName("Connect to a vault")
			.setDesc("On a device that already syncs, choose “Add a device” and scan the QR code, or paste the link here.")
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

		let server = "";
		let setupCode = "";
		new Setting(containerEl).setName("Or start a new vault").setHeading();
		new Setting(containerEl).setName("Server").addText((text) => text.setPlaceholder("https://…").onChange((value) => (server = value.trim())));
		new Setting(containerEl)
			.setName("Setup code")
			.addText((text) => {
				text.inputEl.type = "password";
				text.onChange((value) => (setupCode = value.trim()));
			})
			.addButton((button) =>
				button.setButtonText("Start").onClick(() => attempt(button.buttonEl, () => plugin.create(server, setupCode))),
			);
	}

	private showConnected(server: string): void {
		const { containerEl, plugin } = this;
		new Setting(containerEl)
			.setName(`Status: ${plugin.status}`)
			.setDesc(`Connected through ${server}`)
			.addButton((button) => button.setButtonText("Disconnect").onClick(() => plugin.connect(undefined)));
		new Setting(containerEl)
			.setName("Add a device")
			.setDesc("Shows a QR code that connects one more device.")
			.addButton((button) =>
				button
					.setButtonText("Show QR code")
					.setCta()
					.onClick(() =>
						attempt(button.buttonEl, async () => {
							if (!plugin.live || !plugin.settings.connection) return;
							const code = await plugin.live.call("invite", undefined);
							new InvitationModal(plugin, invitationLink({ ...plugin.settings.connection, code })).open();
						}),
					),
			);
		new Setting(containerEl).setName("Devices").setHeading();
		void this.showDevices(containerEl.createDiv());
	}

	private async showDevices(list: HTMLElement): Promise<void> {
		const { live, settings } = this.plugin;
		let devices: Device[];
		try {
			devices = (await live?.call("devices", undefined)) ?? [];
		} catch {
			list.setText("Shown when this device is online.");
			return;
		}
		for (const { id, name, seen } of devices) {
			const own = settings.connection?.token.startsWith(`${id}.`);
			const row = new Setting(list).setName(own ? `${name} (this device)` : name).setDesc(`Last connected ${new Date(seen).toLocaleString()}`);
			if (own) continue;
			row.addButton((button) =>
				button
					.setButtonText("Remove")
					.setWarning()
					.onClick(() =>
						attempt(button.buttonEl, async () => {
							await live!.call("removeDevice", id);
							row.settingEl.remove();
						}),
					),
			);
		}
	}
}

export function confirmPairing(plugin: LiveVaultSync, invitation: Invitation): void {
	const { app, settings } = plugin;
	const modal = new Modal(app);
	const count = app.vault.getMarkdownFiles().length;
	modal.setTitle(`Sync “${app.vault.getName()}”?`);
	modal.contentEl.createEl("p", {
		text: `The ${count} notes in this vault will be shared with ${new URL(invitation.server).host}, and with every device connected there. Only continue if you made this link yourself.`,
	});
	if (settings.connection) modal.contentEl.createEl("p", { text: "This replaces the vault it syncs with now." });
	new Setting(modal.contentEl)
		.addButton((button) => button.setButtonText("Cancel").onClick(() => modal.close()))
		.addButton((button) =>
			button
				.setButtonText("Sync this vault")
				.setCta()
				.onClick(() =>
					attempt(button.buttonEl, async () => {
						await plugin.join(invitation);
						modal.close();
						new Notice("Connected. Your notes are syncing.");
					}),
				),
		);
	modal.open();
}

class InvitationModal extends Modal {
	constructor(plugin: LiveVaultSync, link: string) {
		super(plugin.app);
		this.setTitle("Add a device");
		const { contentEl } = this;
		contentEl.createEl("p", { text: "Scan this with your phone's camera. It works once, for ten minutes. Anyone who scans it gets your notes, so don't share it." });
		const code = qrcode(0, "M");
		code.addData(link);
		code.make();
		// White behind the code, because cameras cannot read it on a dark theme.
		const image = contentEl.createEl("img", { attr: { src: code.createDataURL(6, 24), alt: "Pairing QR code" } });
		image.setCssStyles({ display: "block", margin: "0 auto", width: "min(100%, 320px)", imageRendering: "pixelated" });
		new Setting(contentEl).setDesc("No camera? Paste the link into the plugin's settings on the other device.").addButton((button) =>
			button.setButtonText("Copy link").onClick(async () => {
				await navigator.clipboard.writeText(link);
				button.setButtonText("Copied");
			}),
		);
	}
}

/** Runs the work behind a button, which cannot be pressed again until it is done. */
async function attempt(button: HTMLButtonElement, work: () => Promise<void>): Promise<void> {
	button.disabled = true;
	try {
		await work();
	} catch (error) {
		new Notice(error instanceof Error ? error.message : String(error));
	} finally {
		button.disabled = false;
	}
}
