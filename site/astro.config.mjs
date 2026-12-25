import mdx from "@astrojs/mdx";
import { defineConfig } from "astro/config";

export default defineConfig({
	site: "https://obsidian-livewire-site.aidangallagher.workers.dev",
	trailingSlash: "never",
	build: { format: "file" },
	integrations: [mdx()],
});
