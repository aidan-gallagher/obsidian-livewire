import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
	worker: {
		// A separate copy to test on, so tests never touch real notes.
		name: mode === "e2e" ? "obsidian-livewire-e2e" : "obsidian-livewire",
		compatibilityDate: "2026-11-10",
		entrypoint,
		env: {
			// Left out of real deploys: a server without this key could not be deployed.
			SERVER_KEY: mode !== "production" && bindings.secret(),
			// The first deploy makes the bucket, because it has no name here.
			FILES: bindings.r2(),
		},
		exports: {
			Server: exports.durableObject({ storage: "sqlite" }),
			Vault: exports.durableObject({ storage: "sqlite" }),
		},
	},
}));
