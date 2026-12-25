import { fromBase64UrlEncoded, toBase64UrlEncoded } from "lib0/buffer";

const INVITE_MS = 10 * 60 * 1000;

/**
 * Makes and checks credentials. All of them are signed with the server's key, so a made-up one is
 * refused straight away, without reaching or creating a Durable Object.
 */
export class Auth {
	private readonly key: Promise<CryptoKey>;

	constructor(secret: string) {
		if (secret.length < 32) throw new Error("SERVER_KEY has to be at least 32 characters");
		const algorithm = { name: "HMAC", hash: "SHA-256" };
		this.key = crypto.subtle.importKey("raw", new TextEncoder().encode(secret), algorithm, false, ["sign", "verify"]);
	}

	/** Lets its holder create vaults, but not open existing ones. */
	setupCode(): Promise<string> {
		return this.sign("setup");
	}

	isSetupCode(code: unknown): Promise<boolean> {
		return this.verify("setup", code);
	}

	async deviceToken(vault: string, device: string): Promise<string> {
		return `${device}.${await this.sign(`device/${vault}/${device}`)}`;
	}

	/** Returns the device the token was made for. Whether it has been removed since is for the vault to say. */
	async deviceOf(vault: string, token: string): Promise<string | undefined> {
		const [device, signature] = token.split(".");
		return (await this.verify(`device/${vault}/${device}`, signature)) ? device : undefined;
	}

	async invite(vault: string): Promise<string> {
		const invite = `${crypto.randomUUID()}.${Date.now() + INVITE_MS}`;
		return `${invite}.${await this.sign(`invite/${vault}/${invite}`)}`;
	}

	/** Returns the invitation's ID and expiry. Whether it was used before is for the vault to say. */
	async openInvite(vault: string, code: unknown): Promise<{ id: string; expires: number } | undefined> {
		const [id, expires, signature] = String(code).split(".");
		if (!(await this.verify(`invite/${vault}/${id}.${expires}`, signature))) return undefined;
		return Number(expires) > Date.now() ? { id: id!, expires: Number(expires) } : undefined;
	}

	private async sign(text: string): Promise<string> {
		const signature = await crypto.subtle.sign("HMAC", await this.key, new TextEncoder().encode(text));
		return toBase64UrlEncoded(new Uint8Array(signature));
	}

	private async verify(text: string, signature: unknown): Promise<boolean> {
		if (typeof signature !== "string" || !/^[\w-]{43}$/.test(signature)) return false;
		const bytes = new Uint8Array(fromBase64UrlEncoded(signature));
		return await crypto.subtle.verify("HMAC", await this.key, bytes, new TextEncoder().encode(text));
	}
}
