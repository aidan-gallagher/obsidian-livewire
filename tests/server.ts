import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { cloudflare } from "@cloudflare/vite-plugin";
import { createServer } from "vite";
import type { Plugin } from "vite";
import type { TestProject } from "vitest/node";

export const SERVER_KEY = "only-for-tests-0123456789-0123456789";

declare module "vitest" {
	interface ProvidedContext {
		server: string;
	}
}

/** Runs the real Worker locally, so tests go through the same HTTP and WebSocket paths as real devices. It starts out empty. */
export async function startServer(key: string, ...plugins: Plugin[]): Promise<{ origin: string; close: () => Promise<void> }> {
	Object.assign(process.env, { SERVER_KEY: key, CLOUDFLARE_INCLUDE_PROCESS_ENV: "true" });
	// Test files run at the same time, and servers that share a cache delete files from it that another is about to load.
	const cacheDir = `node_modules/.vite/server-${randomUUID()}`;
	const server = await createServer({
		configFile: false,
		cacheDir,
		plugins: [...plugins, cloudflare({ persistState: false, inspectorPort: false })],
		// Otherwise Vite answers for the Worker when a browser asks whether it may send a request.
		server: { host: "127.0.0.1", port: 8798, cors: false },
		logLevel: "warn",
	});
	await server.listen();
	const close = async () => {
		await server.close();
		await rm(cacheDir, { recursive: true, force: true });
	};
	return { origin: new URL(server.resolvedUrls!.local[0]!).origin, close };
}

/** Most tests share a server that was given a key, because that one lets every test start a vault of its own. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
	const { origin, close } = await startServer(SERVER_KEY);
	project.provide("server", origin);
	return close;
}
