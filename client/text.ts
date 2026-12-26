import { isNote, MAX_TEXT_BYTES } from "../src/protocol.ts";

/** Why a file stays on this device. Nothing went wrong, so it is not an error like others. */
export class NotSynced extends Error {}

/** Refuses a file that would not come out the same, or that is too large to merge. */
export function readText(path: string, bytes: Uint8Array): string {
	checkSize(bytes.length);
	try {
		// Some programs start a file with an invisible mark. Obsidian leaves it out of notes, but Excel needs it.
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: !isNote(path) }).decode(bytes);
	} catch {
		throw new NotSynced("It is not saved as UTF-8 text");
	}
}

export function checkSize(bytes: number): void {
	if (bytes > MAX_TEXT_BYTES) throw new NotSynced(`It is larger than ${MAX_TEXT_BYTES / 1_000_000} MB`);
}
