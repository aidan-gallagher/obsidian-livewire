import { defineConfig } from "cf/config";

/** The website. It has no server code, and is separate from the sync server in the folder above. */
export default defineConfig({
	worker: {
		name: "obsidian-livewire-site",
		compatibilityDate: "2026-11-10",
		assets: { notFoundHandling: "404-page" },
	},
});
