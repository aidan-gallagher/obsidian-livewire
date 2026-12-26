import { DurableObject } from "cloudflare:workers";
import { toBase64UrlEncoded } from "lib0/buffer";

import { Auth } from "./auth.ts";

interface FirstDevice {
	vault: string;
	id: string;
}

/** What the server knows about itself: the key it made, and which device came first. There is only one of these. */
export class Server extends DurableObject<Cloudflare.Env> {
	key(): string {
		const { kv } = this.ctx.storage;
		let key = kv.get<string>("key");
		if (key === undefined) {
			key = toBase64UrlEncoded(crypto.getRandomValues(new Uint8Array(32)));
			kv.put("key", key);
		}
		return key;
	}

	/** Starts a vault for the first device. Returns undefined if that device has already connected. */
	async startFirst(name: string): Promise<FirstDevice | undefined> {
		// One at a time, so two devices asking at once cannot both be first.
		return await this.ctx.blockConcurrencyWhile(async () => {
			const { exports, storage } = this.ctx;
			const first = storage.kv.get<FirstDevice>("first");
			// A device that never connected may not have received the reply. It loses its place, so whoever asks again gets in.
			if (first && !(await exports.Vault.getByName(first.vault).removeUnused(first.id))) return undefined;
			const vault = crypto.randomUUID();
			const id = await exports.Vault.getByName(vault).addDevice(name);
			storage.kv.put<FirstDevice>("first", { vault, id });
			return { vault, id };
		});
	}
}

export const theServer = (exports: Cloudflare.Exports) => exports.Server.getByName("server");

/** The key never changes once it is made, so it is only fetched once. */
let made: string | undefined;

/** Signs with the key the server's owner gave it, or else with the one it made itself. */
export async function serverAuth(env: Cloudflare.Env, exports: Cloudflare.Exports): Promise<Auth> {
	return new Auth(env.SERVER_KEY || (made ??= await theServer(exports).key()));
}
