import { defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "obsidian-sync",
		compatibilityDate: "2026-11-10",
		entrypoint,
		exports: {
			Vault: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
