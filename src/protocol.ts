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

export type ClientMessage =
	| { type: "list"; id: number }
	| { type: "sync"; id: number; request: SyncRequest }
	| { type: "cursor"; note: string; update: string };

export type ServerMessage =
	| { type: "reply"; id: number; result?: unknown; error?: string }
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
