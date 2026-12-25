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
const START = "Things to bring\n\n- Tent\n- Sleeping bags\n- ";
const SCRIPT = [
	{ who: 0, after: START, text: "Torch and spare batteries\n- Tea" },
	{ who: 1, after: "- Tent", text: " (the big one)" },
];
const NAMES = ["Laptop", "Phone"];
const HINTS = {
	start: "Click or tap either note and type. Then try flight mode.",
	offline: "The phone is offline. Type on both, then turn flight mode off.",
	waiting: "Both have changed. Turn flight mode off to see them merge.",
	merged: "Merged. Both notes have both edits.",
};

const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
			parts.push(text.slice(from, at), caret);
			from = at;
		}
		// An empty last line takes up no space without something on it.
		parts.push(text.slice(from), "\u200b");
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
	private readonly entries: Entry[] = [];
	private online = true;
	private playing = true;

	constructor(root: HTMLElement) {
		this.root = root;
		this.hint = root.querySelector<HTMLElement>(".hint")!;
		this.log = root.querySelector<HTMLElement>(".log ol");
		this.devices = [...root.querySelectorAll(".device")].map((element, who) => new Device(element, who));

		const [laptop, phone] = this.devices as [Device, Device];
		laptop.note.insert(0, START);
		Y.applyUpdate(phone.doc, Y.encodeStateAsUpdate(laptop.doc));
		for (const device of this.devices) for (const { who, after } of SCRIPT) device.place(who, START.indexOf(after) + after.length);

		this.devices.forEach((device, who) => {
			device.doc.on("update", (update: Uint8Array, origin: unknown) => {
				if (origin !== "network") this.send(who, update);
			});
			device.input.addEventListener("focus", () => (this.playing = false));
			device.input.addEventListener("input", () => this.typed(who));
			device.input.addEventListener("scroll", () => (device.ink.scrollTop = device.input.scrollTop));
			device.draw();
		});
		document.addEventListener("selectionchange", () => this.moved());

		const flight = root.querySelector<HTMLButtonElement>(".flight")!;
		flight.addEventListener("click", () => {
			this.playing = false;
			this.connect(!this.online);
			flight.setAttribute("aria-pressed", String(!this.online));
		});
		this.say("start");
	}

	say(hint: keyof typeof HINTS): void {
		this.hint.textContent = HINTS[hint];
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
			this.say(this.devices.every(({ unsent }) => unsent.length > 0) ? "waiting" : "offline");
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
		if (!online) {
			this.devices.forEach((device, who) => {
				device.carets[1 - who] = undefined;
				device.draw();
			});
			return this.say("offline");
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
				[0, 1].forEach((who) => this.pass(who));
				this.say(both ? "merged" : "start");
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
		if (calm) return;
		await sleep(1100);
		await Promise.all(
			SCRIPT.map(async ({ who, text }) => {
				const device = this.devices[who]!;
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
	if (root.dataset.play === undefined) continue;
	const observer = new IntersectionObserver(([entry]) => {
		if (!entry!.isIntersecting) return;
		observer.disconnect();
		void demo.play();
	}, { threshold: 0.4 });
	observer.observe(root);
}
