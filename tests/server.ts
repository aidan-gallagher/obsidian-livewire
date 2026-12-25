import { createServer } from "vite";
import type { TestProject } from "vitest/node";

declare module "vitest" {
	interface ProvidedContext {
		server: string;
	}
}

/** Runs the real Worker locally, so tests go through the same HTTP and WebSocket paths as real devices. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
	const server = await createServer({ configFile: "vite.config.ts", server: { host: "127.0.0.1", port: 8798 }, logLevel: "warn" });
	await server.listen();
	project.provide("server", server.resolvedUrls!.local[0]!);
	return () => server.close();
}
