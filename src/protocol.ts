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

/** A file whose edits cannot be merged, such as a picture. Its content is uploaded on its own, and found by its hash. */
export interface Attachment {
	id: string;
	path: string;
	version: number;
	/** The SHA-256 of its content, or null if the file was deleted. */
	hash: string | null;
}

/** `version` is the one this device last saw. If the server has another by now, nothing is saved. */
export type AttachmentChange = Attachment;

export interface AttachmentReply {
	saved: boolean;
	/** What the server has now, if anything. */
	attachment: Attachment | null;
	/** Nothing was saved, because the content has to be uploaded first. */
	needsContent?: boolean;
	/** Nothing was saved, because this other file already has the new one's path. */
	taken?: Attachment;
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

/** What a server can do besides syncing notes. A server is not updated along with the plugin, so devices have to ask. */
export type Feature = "ignoreFile" | "textFiles" | "attachments";

/** Each kind of request a device can make, with what it sends and what it gets back. */
export interface Calls {
	/** Says what the device can handle, and gets nothing else. An old plugin would miss such files among its notes, and delete them everywhere. */
	list: { request: Partial<Record<Feature, true>> | undefined; result: NoteSummary[] };
	features: { request: undefined; result: Feature[] };
	sync: { request: SyncRequest; result: SyncReply };
	attachments: { request: undefined; result: Attachment[] };
	setAttachment: { request: AttachmentChange; result: AttachmentReply };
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
/** The error for a kind of request that is newer than the server. */
export const UNKNOWN_CALL = "The server does not know this request";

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
	/** The ignore file changed, so other notes may have to be synced now. */
	| { type: "ignoreFile" }
	| { type: "attachment"; attachment: Attachment }
	| { type: "cursor"; note: string; update: string };

/** Says which notes do not sync, with the same rules as `.gitignore`. It syncs like a note, and is the only hidden file that does. */
export const IGNORE_FILE = ".livewireignore";

/**
 * Files that merge like notes do. Not JSON, canvases or the like, because merging two edits can leave a file that no longer opens.
 * A type can be added, but not removed: devices would take its files for deleted.
 */
const TEXT_TYPES = new Set(
	`md txt text log csv tsv tex bib rst org adoc diff patch srt vtt
	html htm xml css scss sass less js mjs cjs jsx ts mts cts tsx vue svelte astro
	py rb php pl lua r go rs java kt swift c h cc cpp hpp cs sql sh bash zsh fish ps1 bat
	yml yaml toml ini cfg conf`.split(/\s+/),
);
export const MAX_TEXT_BYTES = 5_000_000;
/** A device holds a whole file in memory while it syncs, and phones do not have much. */
export const MAX_ATTACHMENT_BYTES = 50_000_000;

/** The name of the text inside a note's Yjs document. */
export const TEXT = "content";

/** The other text files came later, so not every plugin and server can sync them. */
export const isNote = (path: string): boolean => path.endsWith(".md");

/** Whether a file syncs as text, and so merges. */
export const isSyncable = (path: string): boolean => path === IGNORE_FILE || (isText(path) && isSafe(path));

/** Whether a file syncs as a whole. */
export const isAttachment = (path: string): boolean => path !== IGNORE_FILE && !isText(path) && isSafe(path);

const isText = (path: string): boolean => TEXT_TYPES.has(splitName(path)[1].slice(1).toLowerCase());

/** Paths come from other devices, so they must never reach outside the vault or into hidden folders. */
function isSafe(path: string): boolean {
	return path.length <= 1000 && !path.includes("\\") && path.split("/").every((part) => part !== "" && !part.startsWith("."));
}

/** Adds a suffix to a file's name: `a/b.md` becomes `a/b suffix.md`. A second ignore file becomes a note, where it can be seen. */
export function withSuffix(path: string, suffix: string): string {
	const [name, type] = path === IGNORE_FILE ? [IGNORE_FILE.slice(1), ".md"] : splitName(path);
	return `${name} ${suffix}${type}`;
}

/** Splits `a/b.md` into `a/b` and `.md`. The type is empty if the name has none. */
function splitName(path: string): [name: string, type: string] {
	const dot = path.lastIndexOf(".");
	return dot > path.lastIndexOf("/") + 1 ? [path.slice(0, dot), path.slice(dot)] : [path, ""];
}
