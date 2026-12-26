// Yjs updates and state vectors travel as base64 strings.

export interface NoteSummary {
	id: string;
	path: string;
	version: number;
	deleted: boolean;
}

export interface SyncRequest {
	id: string;
	/** The last version of the note this device has. 0 means it has never synced the note. */
	version: number;
	/** What this device already has, so the server only returns what is missing. */
	vector: string;
	update: string | null;
	/** Present when this device created or moved the note. */
	path?: string;
	/** Refused if the note changed since `version`, so a deletion never discards edits its author had not seen. */
	deleted?: boolean;
}

export interface SyncReply {
	/** 0 if the server does not have the note. */
	version: number;
	path: string;
	deleted: boolean;
	update: string | null;
	/** What the server has, when it had to load the note anyway. Lets a device notice edits that never arrived. */
	vector?: string;
	/** Nothing was saved, because another note already has the new note's path. This is its ID. */
	taken?: string;
}

/** What a device needs to reach its vault. The token is secret. */
export interface Connection {
	server: string;
	vault: string;
	token: string;
}

export interface Device {
	id: string;
	name: string;
	/** Milliseconds since 1970. */
	added: number;
	/** The same as `added` until the device first syncs. */
	seen: number;
	online: boolean;
}

/** Each kind of request a device can make, with what it sends and what it gets back. */
export interface Calls {
	list: { request: undefined; result: NoteSummary[] };
	sync: { request: SyncRequest; result: SyncReply };
	/** Makes a code that lets one more device join, once, within ten minutes. */
	invite: { request: undefined; result: string };
	/** The same, for the first device of a new, empty vault on this server. */
	inviteVault: { request: undefined; result: { vault: string; code: string } };
	devices: { request: undefined; result: Device[] };
	removeDevice: { request: string; result: null };
	/** Renames the device that asks. */
	renameDevice: { request: string; result: null };
}

export type Call = { [Type in keyof Calls]: { type: Type; request: Calls[Type]["request"] } }[keyof Calls];
export type CallReply = { result: unknown } | { error: string };

/** Changes when old plugins can no longer talk to the server. */
export const API = "/v1/vaults";
/** Offered along with the token when opening a WebSocket, because browsers cannot send an Authorization header with one. */
export const SOCKET_PROTOCOL = "livewire";
/** The code a WebSocket is closed with when its device is removed. */
export const REMOVED = 4001;

export type ClientMessage = { type: "call"; id: number; call: Call } | { type: "cursor"; note: string; update: string };

export type ServerMessage =
	| { type: "reply"; id: number; reply: CallReply }
	/** Without an `update`, more than the text changed and the note has to be synced. */
	| { type: "update"; note: string; version: number; update: string | null }
	| { type: "cursor"; note: string; update: string };

/** Paths come from other devices, so they must never reach outside the vault or into hidden folders. */
export function isSyncable(path: string): boolean {
	return (
		path.endsWith(".md") &&
		path.length <= 1000 &&
		!path.includes("\\") &&
		path.split("/").every((part) => part !== "" && !part.startsWith("."))
	);
}

/** Adds a suffix to a note's name: `a/b.md` becomes `a/b suffix.md`. */
export function withSuffix(path: string, suffix: string): string {
	return `${path.slice(0, -".md".length)} ${suffix}.md`;
}
