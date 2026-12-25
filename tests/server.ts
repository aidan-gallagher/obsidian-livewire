import { createServer } from "vite";
import type { TestProject } from "vitest/node";

export const SERVER_KEY = "only-for-tests-0123456789-0123456789";

declare module "vitest" {
	interface ProvidedContext {
		server: string;
	}
}

/** Runs the real Worker locally, so tests go through the same HTTP and WebSocket paths as real devices. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
	Object.assign(process.env, { SERVER_KEY, CLOUDFLARE_INCLUDE_PROCESS_ENV: "true" });
	const server = await createServer({ configFile: "vite.config.ts", server: { host: "127.0.0.1", port: 8798 }, logLevel: "warn" });
	await server.listen();
	project.provide("server", new URL(server.resolvedUrls!.local[0]!).origin);
	return () => server.close();
}
