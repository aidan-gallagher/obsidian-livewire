import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
	worker: {
		// A separate copy to test on, so tests never touch real notes.
		name: mode === "e2e" ? "obsidian-livewire-e2e" : "obsidian-livewire",
		compatibilityDate: "2026-11-10",
		entrypoint,
		env: {
			// Left out of real deploys: a new server could not be deployed at all before it has this key.
			SERVER_KEY: mode !== "production" && bindings.secret(),
		},
		exports: {
			Vault: exports.durableObject({ storage: "sqlite" }),
		},
	},
}));
