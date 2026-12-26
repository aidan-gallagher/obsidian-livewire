import ignore from "ignore";

import { IGNORE_FILE } from "../src/protocol.ts";

/** What a vault's ignore file says. */
export class IgnoreRules {
	private text = "";
	private rules = ignore();

	/** Takes the file's text. Returns whether it changed. */
	update(text: string): boolean {
		if (text === this.text) return false;
		this.text = text;
		// Some Windows programs start a file with an invisible mark, which would become part of the first rule.
		this.rules = ignore().add(text.replace(/^\uFEFF/, ""));
		return true;
	}

	/** Never the ignore file itself, or devices would no longer share its rules. */
	cover(path: string): boolean {
		return path !== IGNORE_FILE && this.rules.ignores(path);
	}
}

/** Adds the lines that only `ours` has to `theirs`. */
export function joinRules(theirs: string, ours: string): string {
	const known = new Set(theirs.split(/\r?\n/));
	const added = ours.split(/\r?\n/).filter((line) => line.trim() && !known.has(line));
	if (added.length === 0) return theirs;
	const start = theirs && !theirs.endsWith("\n") ? `${theirs}\n` : theirs;
	return `${start}${added.join("\n")}\n`;
}
