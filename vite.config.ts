import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [cloudflare()],
	// Otherwise Vite answers for the Worker when Obsidian asks whether it may send a request.
	server: { cors: false },
});
