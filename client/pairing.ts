import { API } from "../src/protocol.ts";
import type { Call, Connection } from "../src/protocol.ts";

/** Sends JSON and returns what comes back. Obsidian and Node do this differently. */
export type Post = (url: string, body: unknown, token?: string) => Promise<{ status: number; text: string }>;

export interface Invitation {
	server: string;
	vault: string;
	code: string;
	/** Whether this is for a new, empty vault. Like `about` below, only for show. */
	isNew?: boolean;
}

/** The server's answer when it does not let a device in. */
export class Refusal extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

/** `about` tells whoever opens the link what it is for. Anyone could change it, so it is only for show. */
export function invitationLink({ server, vault, code, isNew }: Invitation, about?: { from: string; name: string }): string {
	// Long names would make the QR code too fine to scan.
	const shown = about && { from: about.from.slice(0, 40), name: about.name.slice(0, 40) };
	return `${server}/pair#${new URLSearchParams({ ...shown, ...(isNew && { new: "1" }), vault, code })}`;
}

export function readInvitation(link: string): Invitation | undefined {
	if (!URL.canParse(link)) return undefined;
	const url = new URL(link);
	const given = new URLSearchParams(url.hash.slice(1));
	return checkInvitation({ server: url.origin, vault: given.get("vault") ?? "", code: given.get("code") ?? "", isNew: given.has("new") });
}

export function checkInvitation({ server, vault, code, isNew = false }: Partial<Invitation>): Invitation | undefined {
	if (!server || !vault || !code || !URL.canParse(server)) return undefined;
	return { server: cleanServer(server), vault, code, isNew };
}

export async function joinVault(post: Post, { server, vault, code }: Invitation, device: string): Promise<Connection> {
	return await connect(post, server, `${API}/${encodeURIComponent(vault)}/join`, { code, device });
}

/** Makes a new, empty vault on the server, with this as its first device. Only a server that was given a key asks for it. */
export async function createVault(post: Post, server: string, key: string | undefined, device: string): Promise<Connection> {
	return await connect(post, cleanServer(server), API, { code: key, device });
}

/** Takes this device off the vault's list. Without it, a device that pairs again would be listed twice. */
export async function leaveVault(post: Post, { server, vault, token }: Connection): Promise<void> {
	const call: Call = { type: "removeDevice", request: deviceId(token) };
	await post(`${server}${API}/${encodeURIComponent(vault)}/call`, call, token);
}

export function deviceId(token: string): string {
	return token.split(".")[0]!;
}

async function connect(post: Post, server: string, path: string, body: unknown): Promise<Connection> {
	const { status, text } = await post(server + path, body);
	const { vault, token, error } = readReply(text);
	if (!vault || !token) throw new Refusal(status, error ?? `The server replied ${status}`);
	return { server, vault, token };
}

/** Something between here and the server, such as a Wi-Fi login page, can answer with something else. */
function readReply(text: string): { vault?: string; token?: string; error?: string } {
	try {
		return (JSON.parse(text) as object | null) ?? {};
	} catch {
		return {};
	}
}

/** Tokens and notes must not cross the internet unencrypted. */
export function cleanServer(server: string): string {
	const url = new URL(server);
	const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
	if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new Error("The server's address has to start with https://");
	return url.origin;
}
