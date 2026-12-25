/** Prints a server's setup code, from the file that holds its key. Without such a file, makes a new key first. */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { Auth } from "../src/auth.ts";

const file = process.argv[2] ?? join(homedir(), ".config", "obsidian-livewire", "secrets.json");
let secrets = await readFile(file, "utf8").catch(() => null);
if (secrets === null) {
	secrets = JSON.stringify({ SERVER_KEY: randomBytes(32).toString("base64url") });
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	await writeFile(file, secrets, { mode: 0o600 });
	console.error(`Made a new key in ${file}. Upload it with: npm run deploy -- --secrets-file ${file}`);
}
const { SERVER_KEY } = JSON.parse(secrets) as { SERVER_KEY: string };
console.log(await new Auth(SERVER_KEY).setupCode());
