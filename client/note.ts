import diff from "fast-diff";
import * as Y from "yjs";

import { TEXT } from "../src/protocol.ts";

/** What a device stores about a note between runs. */
export interface NoteRecord {
	path: string;
	version: number;
	state: Uint8Array;
	/** The text last known to be in both the file and the note. Null until the file is first written. */
	disk: string | null;
	/** Edits the server has not confirmed. */
	pending: Uint8Array | null;
	/** This device moved or created the note, and the server has not confirmed it. */
	moved: boolean;
	/** This device deleted the note, and the server has not confirmed it. */
	deleted: boolean;
}

/** Marks edits that came from the server, so they are not sent back. */
export const REMOTE = "remote";

/** These characters only mean something in pairs, so they cannot stand for a line. */
const SURROGATES = 0xd800;
const SURROGATE_COUNT = 0x800;
const MAX_LINES = 0x10000 - SURROGATE_COUNT;
/** Comparing two texts takes as long as the product of their lengths, at worst. This much takes about a second. */
const MAX_WORK = 100_000_000;

export class Note {
	readonly id: string;
	readonly doc = new Y.Doc();
	version = 0;
	disk: string | null = null;
	pending: Uint8Array | null = null;
	moved = false;
	deleted = false;
	/** How many editors show this note. */
	editors = 0;

	constructor(id: string, onEdit: () => void = () => {}, record?: NoteRecord) {
		this.id = id;
		if (record) {
			Y.applyUpdate(this.doc, record.state, REMOTE);
			const { version, disk, pending, moved, deleted } = record;
			Object.assign(this, { version, disk, pending, moved, deleted });
		}
		this.doc.on("update", (update: Uint8Array, origin: unknown) => {
			if (origin === REMOTE) return;
			this.addPending(update);
			onEdit();
		});
	}

	get content(): Y.Text {
		return this.doc.getText(TEXT);
	}

	get text(): string {
		return this.content.toString();
	}

	addPending(update: Uint8Array): void {
		this.pending = this.pending ? Y.mergeUpdates([this.pending, update]) : update;
	}

	/** Queues the edits that a server with this state vector does not have. */
	addMissing(vector: Uint8Array): void {
		const theirs = Y.decodeStateVector(vector);
		const ours = Y.decodeStateVector(Y.encodeStateVector(this.doc));
		if ([...ours].some(([client, clock]) => clock > (theirs.get(client) ?? 0))) {
			this.addPending(Y.encodeStateAsUpdate(this.doc, vector));
		}
	}

	/**
	 * Applies the change that turned `before` into `after`. The note may have moved on from `before`,
	 * so the change is made around whatever other devices edited since.
	 */
	edit(after: string, before = this.text): void {
		const positions = trace(before, this.text);
		const changes: { at: number; insert: string; remove: number }[] = [];
		let index = 0;
		for (const [kind, part] of compare(before, after)) {
			if (kind === diff.INSERT) changes.push({ at: index, insert: part, remove: 0 });
			if (kind === diff.DELETE) changes.push({ at: index, insert: "", remove: part.length });
			if (kind !== diff.INSERT) index += part.length;
		}

		this.doc.transact(() => {
			// Backwards, so a change does not move the places of those still to be made.
			for (const { at, insert, remove } of changes.reverse()) {
				for (let end = at + remove; end > at; ) {
					let start = end - 1;
					if (positions.kept[start]) {
						while (start > at && positions.kept[start - 1] && positions.at[start - 1] === positions.at[start]! - 1) start--;
						this.content.delete(positions.at[start]!, end - start);
					}
					end = start;
				}
				if (insert) this.content.insert(positions.at[at]!, insert);
			}
		});
	}

	record(path: string): NoteRecord {
		const { version, disk, pending, moved, deleted } = this;
		return { path, version, state: Y.encodeStateAsUpdate(this.doc), disk, pending, moved, deleted };
	}
}

/**
 * Compares by line, then by phrase within the lines that changed. By phrase alone, a short line between two edits counts as
 * replaced, and appears twice when two devices both edit around it.
 */
function compare(before: string, after: string): [number, string][] {
	const parts: [number, string][] = [];
	let removed = "";
	let added = "";
	let left = MAX_WORK;
	const flush = () => {
		left -= work(removed, added);
		// Without a limit, Obsidian freezes for minutes when another program rewrites a large file.
		if (left >= 0) parts.push(...phrases(removed, added));
		else parts.push(...replacement(removed, added));
		removed = added = "";
	};
	for (const [kind, part] of lines(before, after)) {
		if (kind === diff.DELETE) removed += part;
		else if (kind === diff.INSERT) added += part;
		else {
			flush();
			parts.push([kind, part]);
		}
	}
	flush();
	return parts;
}

/** Counts only what lies between the first and the last difference. */
function work(before: string, after: string): number {
	const shortest = Math.min(before.length, after.length);
	let start = 0;
	while (start < shortest && before[start] === after[start]) start++;
	let end = 0;
	while (end < shortest - start && before.at(-end - 1) === after.at(-end - 1)) end++;
	return (before.length - start - end) * (after.length - start - end);
}

const replacement = (before: string, after: string): [number, string][] => [
	[diff.DELETE, before],
	[diff.INSERT, after],
];

/** Letter by letter, two versions share letters by chance, and merges garble words. */
function phrases(before: string, after: string): [number, string][] {
	return diff(before, after, undefined, true);
}

/** Has the library compare lines, by writing each as one character. */
function lines(before: string, after: string): [number, string][] {
	const all = [before, after].map((text) => text.match(/[^\n]*\n|[^\n]+/g) ?? []);
	const different = [...new Set(all.flat())];
	if (different.length > MAX_LINES) return replacement(before, after);

	const characters = new Map(different.map((line, index) => [line, String.fromCharCode(index < SURROGATES ? index : index + SURROGATE_COUNT)]));
	const originals = new Map([...characters].map(([line, character]) => [character, line]));
	const [from, to] = all.map((text) => text.map((line) => characters.get(line)).join(""));
	if (work(from!, to!) > MAX_WORK) return replacement(before, after);
	return diff(from!, to!).map(([kind, part]) => [kind, [...part].map((character) => originals.get(character)).join("")]);
}

/** Finds where each character of `before` is in `after`, and whether it is still there. */
function trace(before: string, after: string): { at: number[]; kept: boolean[] } {
	const at: number[] = [];
	const kept: boolean[] = [];
	let index = 0;
	for (const [kind, part] of compare(before, after)) {
		for (let i = 0; kind !== diff.INSERT && i < part.length; i++) {
			at.push(kind === diff.EQUAL ? index + i : index);
			kept.push(kind === diff.EQUAL);
		}
		if (kind !== diff.DELETE) index += part.length;
	}
	at.push(index);
	return { at, kept };
}
