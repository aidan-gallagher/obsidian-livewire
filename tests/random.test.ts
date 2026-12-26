import { describe, expect, it } from "vitest";

import { HttpRemote } from "../client/http.ts";
import { IGNORE_FILE } from "../src/protocol.ts";
import { Device, sleep } from "./device.ts";
import { newVault, paths as serverPaths } from "./vault.ts";

// Not part of `npm test`, because its timing differs from run to run. Run it with `npm run test:random`, or repeat one run with
// RANDOM_RUNS=1 RANDOM_FROM=<seed>.
const RUNS = Number(process.env.RANDOM_RUNS ?? 0);
const FROM = Number(process.env.RANDOM_FROM ?? 1);
const STEPS = 40;
/** From this number on, a step restarts the device or does nothing. */
const RESTART = 0.9;
/** Files in `ignored/` stay on their device, so one that moves there is deleted from the others. */
const TEXT = ["a.md", "b.md", "c.txt", "d/a.md", "d/b.md", "ignored/a.md", "ignored/b.md"];
/** Edits to these replace the whole file. */
const WHOLE = ["a.png", "b.png", "c.json", "d/a.png", "d/b.png", "ignored/a.png", "ignored/b.png"];

/** Gives the same numbers for the same seed (mulberry32). */
function numbers(seed: number): () => number {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
	};
}

/** Every line is one letter, repeated. Lines that have letters in common would merge into each other, and look lost. */
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const written = (text: string) => text.split("\n").filter((line) => line !== "");
const view = (device: Device) => Object.fromEntries([...device.files].filter(([path]) => !path.startsWith("ignored/")).sort());

describe.runIf(RUNS > 0)("three devices doing anything at any time", () => {
	const seeds = Array.from({ length: RUNS }, (_, index) => FROM + index);

	it.concurrent.each(seeds)("end up the same and lose no text (seed %i)", { timeout: 120_000 }, (seed) => run(seed, TEXT));
	it.concurrent.each(seeds)("end up the same and lose no attachments (seed %i)", { timeout: 120_000 }, (seed) => run(seed, WHOLE));

	async function run(seed: number, PATHS: string[]): Promise<void> {
		const random = numbers(seed);
		const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)]!;
		const vault = await newVault();
		const devices = [new Device(vault, { [PATHS[0]!]: `${"0".repeat(20)}\n`, [IGNORE_FILE]: "ignored/\n" }), new Device(vault), new Device(vault)];
		for (const device of devices) await device.online();
		const online = new Set(devices);
		/** The lines that nobody removed, by editing or by deleting a note. */
		const kept = new Set<string>();
		const steps: string[] = [];
		let added = 0;

		const step = async (device: Device, action: number): Promise<void> => {
			const log = (text: string) => steps.push(`${devices.indexOf(device)} ${text}`);
			const paths = [...device.files.keys()].filter((path) => path !== IGNORE_FILE);
			if (action < 0.5) {
				const path = pick(paths.length > 0 && random() < 0.7 ? paths : PATHS);
				const lines = (device.files.get(path) ?? "").split("\n");
				const at = Math.floor(random() * lines.length);
				if (PATHS === WHOLE) {
					const letter = LETTERS[added++]!;
					log(`replaces ${path} by ${letter}`);
					for (const line of written(lines.join("\n"))) kept.delete(line);
					kept.add(letter.repeat(20));
					lines.splice(0, lines.length, letter.repeat(20));
				} else if (lines[at] && random() < 0.25) {
					log(`removes ${lines[at][0]} from ${path}`);
					kept.delete(lines[at]);
					lines.splice(at, 1);
				} else {
					const letter = LETTERS[added++]!;
					log(`adds ${letter} to ${path}`);
					kept.add(letter.repeat(20));
					lines.splice(at, 0, letter.repeat(20));
				}
				await device.save(path, lines.join("\n"));
			} else if (action < 0.65 && paths.length > 0) {
				const [from, to] = [pick(paths), pick(PATHS)];
				if (device.files.has(to)) return;
				log(`renames ${from} to ${to}`);
				await device.rename(from, to);
			} else if (action < 0.75 && paths.length > 0) {
				const path = pick(paths);
				for (const line of written(device.files.get(path)!)) kept.delete(line);
				log(`deletes ${path}`);
				await device.delete(path);
			} else if (action < RESTART) {
				log(online.has(device) ? "goes offline" : "comes online");
				if (online.delete(device)) return device.offline();
				online.add(device);
				await device.online();
			} else if (action < 0.95) {
				log("restarts, offline");
				online.delete(device);
				device.offline();
				await device.settled();
				device.restart();
			}
		};

		for (let count = 0; count < STEPS; count++) {
			// Losing the connection halfway is part of the test.
			const action = random();
			const work = step(pick(devices), action).catch(() => {});
			// Nothing can happen on a device before it has restarted.
			if (action >= RESTART || random() < 0.5) await work;
			else if (random() < 0.5) await sleep(random() * 15);
		}
		for (const device of devices) device.offline();
		for (const device of devices) await device.settled();
		for (let round = 0; round < 4; round++) {
			for (const device of devices) {
				device.offline();
				await device.online();
				await sleep(60);
				await device.settled();
			}
		}

		const [first, ...others] = devices.map(view);
		const everything = devices.flatMap((device) => [...device.files.values(), ...device.trashed]).join("\n");
		const lost = [...kept].filter((line) => !everything.includes(line));
		const repeated = Object.entries(first!).filter(([, text]) => new Set(written(text)).size < written(text).length);
		for (const device of devices) device.offline();
		for (const other of others) expect(other, steps.join("\n")).toEqual(first);
		const attachments = (await new HttpRemote(vault).attachments()).filter(({ hash }) => hash !== null).map(({ path }) => path);
		expect([...(await serverPaths(vault)), ...attachments].sort(), steps.join("\n")).toEqual(Object.keys(first!).sort());
		expect({ lost, repeated }, steps.join("\n")).toEqual({ lost: [], repeated: [] });
	}
});
