import { afterAll, beforeAll, expect, it } from "vitest";

import { HttpRemote } from "../client/http.ts";
import { createVault } from "../client/pairing.ts";
import { Device, until } from "./device.ts";
import { SERVER_KEY, startServer } from "./server.ts";
import { post } from "./vault.ts";

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
	const changes: Record<string, [from: RegExp, to: string][]> = {
		"/src/vault.ts": [
			[/const COPY_AFTER_MS = .*;/, "const COPY_AFTER_MS = 50;"],
			[/const MAX_COPIES = .*;/, "const MAX_COPIES = 3;"],
			[/const ERASE_AFTER_MS = .*;/, "const ERASE_AFTER_MS = 0;"],
		],
		// Nothing but the dashboard shows the bucket, so this adds a page that does.
		"/src/index.ts": [
			[
				/if \(pathname === "\/"\)/,
				`if (pathname === "/bucket") {
					const { objects } = await env.FILES.list();
					const read = async (key) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(await (await env.FILES.get(key))?.arrayBuffer());
					return Response.json(Object.fromEntries(await Promise.all(objects.map(async ({ key }) => [key, await read(key)]))));
				}
				if (pathname === "/")`,
			],
		],
	};
	server = await startServer(SERVER_KEY, {
		name: "copy-at-once",
		enforce: "pre",
		transform(code, file) {
			const [, replacements] = Object.entries(changes).find(([path]) => file.endsWith(path)) ?? [];
			return replacements?.reduce((text, [from, to]) => {
				if (!from.test(text)) throw new Error(`There is no ${from} to change`);
				return text.replace(from, () => to);
			}, code);
		},
	});
});
afterAll(() => server.close());

it("keeps a readable copy of every note in the bucket", async () => {
	const vault = await createVault(post, server.origin, SERVER_KEY, "Laptop");
	const copies = async () => {
		const bucket = (await (await fetch(`${server.origin}/bucket`)).json()) as Record<string, string>;
		const folder = `${vault.vault}/notes/`;
		return Object.fromEntries(
			Object.entries(bucket)
				.filter(([key]) => key.startsWith(folder))
				.map(([key, text]) => [key.slice(folder.length), text]),
		);
	};
	const copied = async (expected: Record<string, string>) => {
		let found = {};
		await until(async () => JSON.stringify((found = await copies())) === JSON.stringify(expected)).catch(() => {});
		expect(found).toEqual(expected);
	};

	// More than one run of the alarm can copy.
	const laptop = new Device(vault, { "1.md": "one", "2.md": "two", "3 é.md": "three 🎄", "a/4.md": "four", "a/5.csv": "\uFEFF5", "a.png": "picture" });
	await laptop.online();
	await copied({ "1.md": "one", "2.md": "two", "3 é.md": "three 🎄", "a/4.md": "four", "a/5.csv": "\uFEFF5" });

	await laptop.save("1.md", "one, edited");
	await laptop.rename("a/4.md", "4.md");
	await copied({ "1.md": "one, edited", "2.md": "two", "3 é.md": "three 🎄", "4.md": "four", "a/5.csv": "\uFEFF5" });

	// Each takes the other's place.
	await laptop.rename("1.md", "x.md");
	await laptop.rename("2.md", "1.md");
	await laptop.rename("x.md", "2.md");
	await copied({ "1.md": "two", "2.md": "one, edited", "3 é.md": "three 🎄", "4.md": "four", "a/5.csv": "\uFEFF5" });

	// A deleted note is erased when a device asks for the list.
	await laptop.delete("1.md");
	await laptop.rename("2.md", "1.md");
	await laptop.delete("4.md");
	await new HttpRemote(vault).list();
	await copied({ "1.md": "one, edited", "3 é.md": "three 🎄", "a/5.csv": "\uFEFF5" });
	expect(laptop.errors).toEqual([]);
	laptop.offline();
});
