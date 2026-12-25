/**
 * Two devices that share a note, merged by Yjs as in Livewire itself. The network between them is
 * pretend: a delay, and a switch.
 */
import diff from "fast-diff";
import * as Y from "yjs";

const DELAY_MS = 110;
const PAUSE_MS = 1200;
const MAX_ENTRIES = 5;
/** Closer to the edge than this, a cursor's label goes on its other side. */
const LABEL_WIDTH = 64;
const START = "- Tent\n- Sleeping bags\n- ";
const TOGETHER = [
	{ who: 0, after: START, text: "Torch\n- Tea and milk" },
	{ who: 1, after: "- Tent", text: " (the big one)" },
];
const APART = [
	{ who: 0, after: "milk", text: "\n- Mugs" },
	{ who: 1, after: "Sleeping bags", text: " and pillows" },
];
const NAMES = ["Laptop", "Phone"];
const HINTS = {
	start: "Your turn: type in either note, then try flight mode.",
	together: "Two devices, one note. Each sees the other type.",
	lost: "The phone loses its connection. Both carry on.",
	found: "It's back, and both notes have both edits.",
	offline: "The phone is offline. Type on both, then turn flight mode off.",
	waiting: "Both have changed. Turn flight mode off to see them merge.",
	merged: "Merged. Both notes have both edits.",
};

const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Part of a note, with a bullet drawn over each hyphen that starts a line. The hyphen stays, so nothing moves. */
function bullets(text: string, from: number, to: number): (string | Node)[] {
	const parts: (string | Node)[] = [];
	for (const { index } of text.matchAll(/^-(?= )/gm)) {
		if (index < from || index >= to) continue;
		const bullet = document.createElement("i");
		bullet.textContent = "-";
		parts.push(text.slice(from, index), bullet);
		from = index + 1;
	}
	return [...parts, text.slice(from, to)];
}

class Device {
	readonly doc = new Y.Doc();
	readonly note = this.doc.getText("note");
	/** Where each device's cursor is, as far as this one knows. Undefined hides it. */
	readonly carets: (Y.RelativePosition | undefined)[] = [];
	readonly ink: HTMLElement;
	readonly input: HTMLTextAreaElement;
	/** Edits that could not be sent yet. */
	unsent: Uint8Array[] = [];
	private readonly who: number;

	constructor(element: Element, who: number) {
		this.who = who;
		this.ink = element.querySelector<HTMLElement>(".ink")!;
		this.input = element.querySelector("textarea")!;
	}

	get text(): string {
		return this.note.toString();
	}

	place(who: number, index: number): void {
		// Stays with the letter before it, wherever other edits push that letter.
		this.carets[who] = Y.createRelativePositionFromTypeIndex(this.note, index, -1);
	}

	at(who: number): number | undefined {
		const caret = this.carets[who];
		return caret && Y.createAbsolutePositionFromRelativePosition(caret, this.doc)?.index;
	}

	/** Shows the note behind the text box, because a text box cannot show another device's cursor. */
	draw(): void {
		const { ink, input, text, who } = this;
		const carets = [0, 1].flatMap((other) => ({ other, at: this.at(other) ?? -1 })).filter(({ at }) => at >= 0);
		carets.sort((a, b) => a.at - b.at);
		const parts: (string | Node)[] = [];
		let from = 0;
		for (const { other, at } of carets) {
			const caret = document.createElement("span");
			caret.className = `caret ${other === who ? "own" : "other"}`;
			if (other !== who) caret.dataset.name = NAMES[other];
			parts.push(...bullets(text, from, at), caret);
			from = at;
		}
		// An empty last line takes up no space without something on it.
		parts.push(...bullets(text, from, text.length), "\u200b");
		ink.replaceChildren(...parts);
		const other = ink.querySelector<HTMLElement>(".caret.other");
		other?.classList.toggle("flip", other.offsetLeft > ink.clientWidth - LABEL_WIDTH);

		if (input.value !== text) {
			input.value = text;
			const own = this.at(who);
			if (own !== undefined && document.activeElement === input) input.setSelectionRange(own, own);
		}
		ink.scrollTop = input.scrollTop;
	}
}

/** Something the server received from one device. */
interface Entry {
	who: number;
	kind: string;
	note: string;
	at: number;
	added: string;
	removed: number;
	bytes: number;
	element: HTMLElement;
}

class Demo {
	private readonly root: HTMLElement;
	private readonly devices: Device[];
	private readonly hint: HTMLElement;
	private readonly log: HTMLElement | null;
	private readonly flight: HTMLButtonElement;
	private readonly entries: Entry[] = [];
	private online = true;
	private playing: boolean;

	constructor(root: HTMLElement) {
		this.root = root;
		this.hint = root.querySelector<HTMLElement>(".hint")!;
		this.log = root.querySelector<HTMLElement>(".log ol");
		this.devices = [...root.querySelectorAll(".device")].map((element, who) => new Device(element, who));

		const [laptop, phone] = this.devices as [Device, Device];
		laptop.note.insert(0, START);
		Y.applyUpdate(phone.doc, Y.encodeStateAsUpdate(laptop.doc));
		for (const device of this.devices) for (const { who, after } of TOGETHER) device.place(who, START.indexOf(after) + after.length);

		this.devices.forEach((device, who) => {
			device.doc.on("update", (update: Uint8Array, origin: unknown) => {
				if (origin !== "network") this.send(who, update);
			});
			device.input.addEventListener("focus", () => this.takeOver());
			device.input.addEventListener("input", () => this.typed(who));
			device.input.addEventListener("scroll", () => (device.ink.scrollTop = device.input.scrollTop));
			device.draw();
		});
		document.addEventListener("selectionchange", () => this.moved());

		this.flight = root.querySelector<HTMLButtonElement>(".flight")!;
		this.flight.addEventListener("click", () => {
			this.takeOver();
			this.connect(!this.online);
		});
		this.playing = !calm && root.dataset.play !== undefined;
		this.say(this.playing ? "together" : "start");
	}

	private say(hint: keyof typeof HINTS): void {
		this.hint.textContent = HINTS[hint];
	}

	/** Stops the demo playing by itself, wherever it had got to. */
	private takeOver(): void {
		if (!this.playing) return;
		this.playing = false;
		this.say(this.online ? "start" : "offline");
	}

	/** Works out what was typed by comparing the text box with the note. */
	private typed(who: number): void {
		const device = this.devices[who]!;
		const { input, note, doc } = device;
		doc.transact(() => {
			let index = 0;
			for (const [kind, part] of diff(device.text, input.value, input.selectionStart)) {
				if (kind === diff.DELETE) note.delete(index, part.length);
				if (kind === diff.INSERT) note.insert(index, part);
				if (kind !== diff.DELETE) index += part.length;
			}
			device.place(who, input.selectionStart);
		});
		device.draw();
	}

	private moved(): void {
		this.devices.forEach((device, who) => {
			if (document.activeElement !== device.input || device.at(who) === device.input.selectionStart) return;
			device.place(who, device.input.selectionStart);
			device.draw();
			if (this.online) this.later(() => this.pass(who));
		});
	}

	private later(work: () => void): void {
		setTimeout(work, calm ? 0 : DELAY_MS);
	}

	/** Gives the other device this one's cursor, and shows both. */
	private pass(who: number): void {
		const other = this.devices[1 - who]!;
		if (this.online) other.carets[who] = this.devices[who]!.carets[who];
		other.draw();
	}

	private send(who: number, update: Uint8Array): void {
		if (!this.online) {
			this.devices[who]!.unsent.push(update);
			// The laptop still reaches the server. Only the phone has to wait.
			if (who === 0) this.record(who, update, "kept for Phone");
			if (!this.playing) this.say(this.devices.every(({ unsent }) => unsent.length > 0) ? "waiting" : "offline");
			return;
		}
		this.pulse(who);
		this.later(() => {
			this.record(who, update);
			Y.applyUpdate(this.devices[1 - who]!.doc, update, "network");
			this.pass(who);
		});
	}

	private connect(online: boolean): void {
		this.online = online;
		this.root.classList.toggle("offline", !online);
		this.flight.setAttribute("aria-pressed", String(!online));
		if (!online) {
			this.devices.forEach((device, who) => {
				device.carets[1 - who] = undefined;
				device.draw();
			});
			return this.say(this.playing ? "lost" : "offline");
		}
		const both = this.devices.every(({ unsent }) => unsent.length > 0);
		// Lets the plug go back in first.
		setTimeout(
			() => {
				if (!this.online) return;
				this.devices.forEach((device, who) => {
					const update = device.unsent.length > 0 && Y.mergeUpdates(device.unsent);
					device.unsent = [];
					if (update) Y.applyUpdate(this.devices[1 - who]!.doc, update, "network");
					if (update && who === 1) this.record(who, update, "sent when back online");
				});
				this.pulse(1);
				setTimeout(() => this.pulse(0), DELAY_MS * 2);
				[0, 1].forEach((who) => this.pass(who));
				this.say(this.playing ? "found" : both ? "merged" : "start");
			},
			calm ? 0 : 450,
		);
	}

	/** Shows what the server receives. Typing without a pause is shown as one entry. */
	private record(who: number, update: Uint8Array, note = ""): void {
		if (!this.log) return;
		const { structs, ds } = Y.decodeUpdate(update);
		const added = structs.map((struct) => ("content" in struct && struct.content instanceof Y.ContentString ? struct.content.str : "")).join("");
		const removed = [...ds.clients.values()].flat().reduce((sum, { len }) => sum + len, 0);

		const now = Date.now();
		const kind = added ? "added" : "removed";
		let entry = this.entries.findLast((entry) => entry.who === who);
		if (!entry || entry.kind !== kind || entry.note !== note || now - entry.at > PAUSE_MS) {
			entry = { who, kind, note, at: now, added: "", removed: 0, bytes: 0, element: document.createElement("li") };
			entry.element.className = NAMES[who]!.toLowerCase();
			this.entries.push(entry);
			this.log.append(entry.element);
			if (this.entries.length > MAX_ENTRIES) this.entries.shift()!.element.remove();
		}
		entry.at = now;
		entry.added += added;
		entry.removed += removed;
		entry.bytes += update.length;

		const text = entry.added.replaceAll("\n", "↵");
		const what = document.createElement("b");
		what.textContent = kind === "added" ? `+ ${text.length > 24 ? `…${text.slice(-23)}` : text}` : `− ${entry.removed} ${entry.removed === 1 ? "letter" : "letters"}`;
		const about = document.createElement("small");
		about.textContent = `${NAMES[who]}, ${entry.bytes} bytes${note && `, ${note}`}`;
		entry.element.replaceChildren(what, about);
	}

	private pulse(who: number): void {
		const dot = this.root.querySelector<SVGCircleElement>(".pulse");
		const track = this.root.querySelector<SVGPathElement>(".track");
		if (calm || !dot || !track) return;
		const length = track.getTotalLength();
		const frames = Array.from({ length: 13 }, (_, step) => {
			const { x, y } = track.getPointAtLength((length * (who === 0 ? step : 12 - step)) / 12);
			return { transform: `translate(${x}px, ${y}px)`, opacity: step === 0 || step === 12 ? 0 : 1 };
		});
		dot.animate(frames, { duration: DELAY_MS * 2.4 });
	}

	async play(): Promise<void> {
		const pause = async (ms: number) => (await sleep(ms), this.playing);
		if (!(await pause(1100))) return;
		await this.type(TOGETHER);
		if (this.root.dataset.play === "story") {
			if (!(await pause(1500))) return;
			this.connect(false);
			if (!(await pause(1100))) return;
			await this.type(APART);
			if (!(await pause(1700))) return;
			this.connect(true);
		}
		if (await pause(3500)) this.takeOver();
	}

	/** Types on both devices at once, for as long as the demo is playing. */
	private async type(script: typeof TOGETHER): Promise<void> {
		await Promise.all(
			script.map(async ({ who, after, text }) => {
				const device = this.devices[who]!;
				device.place(who, device.text.indexOf(after) + after.length);
				for (const letter of text) {
					await sleep(50 + Math.random() * 75);
					if (!this.playing) return;
					const index = device.at(who)!;
					device.doc.transact(() => {
						device.note.insert(index, letter);
						device.place(who, index + 1);
					});
					device.draw();
				}
			}),
		);
	}
}

for (const root of document.querySelectorAll<HTMLElement>("[data-demo]")) {
	const demo = new Demo(root);
	if (root.dataset.play === undefined || calm) continue;
	const observer = new IntersectionObserver(([entry]) => {
		if (!entry!.isIntersecting) return;
		observer.disconnect();
		void demo.play();
	}, { threshold: 0.4 });
	observer.observe(root);
}
