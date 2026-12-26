import { withSuffix } from "../src/protocol.ts";

let copies = 0;

/** A new path for a file that has to make room, or for a second version of it. */
export function conflictPath(path: string): string {
	const stamp = new Date().toISOString().slice(0, 19).replace("T", " ").replaceAll(":", "");
	return withSuffix(path, `(conflict ${stamp}${copies++ ? ` ${copies}` : ""})`);
}
