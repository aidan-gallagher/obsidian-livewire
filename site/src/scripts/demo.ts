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
interface Edit {
	who: number;
	after: string;
	text: string;
}
const TOGETHER: Edit[] = [
	{ who: 0, after: START, text: "Torch\n- Tea and milk" },
	{ who: 1, after: "- Tent", text: " (the big one)" },
];
const APART: Edit[] = [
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
	doc = new Y.Doc();
	note = this.doc.getText("note");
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

	clear(): void {
		this.doc = new Y.Doc();
		this.note = this.doc.getText("note");
		this.unsent = [];
	}

	placeAfter(who: number, text: string): void {
		this.place(who, this.text.indexOf(text) + text.length);
	}

	/** Types at a device's own cursor. */
	insert(who: number, text: string): void {
		const index = this.at(who)!;
		this.doc.transact(() => {
			this.note.insert(index, text);
			this.place(who, index + text.length);
		});
		this.draw();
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
	/** Which part of the story is being shown. Undefined once someone types. */
	private step?: number;
	/** Goes up whenever the story starts or stops, so an older one knows to stop. */
	private run = 0;
	/** Goes up at each reset, so changes still on their way from before it are dropped. */
	private resets = 0;

	constructor(root: HTMLElement) {
		this.root = root;
		this.hint = root.querySelector<HTMLElement>(".hint")!;
		this.log = root.querySelector<HTMLElement>(".log ol");
		this.devices = [...root.querySelectorAll(".device")].map((element, who) => new Device(element, who));

		this.devices.forEach((device, who) => {
			device.input.addEventListener("focus", () => this.takeOver());
			device.input.addEventListener("input", () => this.typed(who));
			device.input.addEventListener("scroll", () => (device.ink.scrollTop = device.input.scrollTop));
		});
		document.addEventListener("selectionchange", () => this.moved());

		this.flight = root.querySelector<HTMLButtonElement>(".flight")!;
		this.flight.addEventListener("click", () => {
			this.takeOver();
			this.connect(!this.online);
		});
		for (const button of root.querySelectorAll<HTMLButtonElement>("[data-step]")) {
			const step = Number(button.dataset.step);
			button.addEventListener("click", () => void this.play(step, step));
		}
		root.querySelector(".replay")?.addEventListener("click", () => void this.play());

		this.reset(0);
		this.say(calm || root.dataset.play === undefined ? "start" : "together");
	}

	get untouched(): boolean {
		return this.run === 0;
	}

	/** Puts everything back to how it is when a step starts. */
	private reset(step: number): void {
		this.resets++;
		this.plug(true);
		const [laptop, phone] = this.devices as [Device, Device];
		for (const device of this.devices) device.clear();
		laptop.note.insert(0, START);
		for (const { who, after, text } of TOGETHER) {
			laptop.placeAfter(who, after);
			if (step > 0) laptop.insert(who, text);
		}
		Y.applyUpdate(phone.doc, Y.encodeStateAsUpdate(laptop.doc));
		phone.carets.splice(0, 2, ...laptop.carets);
		this.devices.forEach((device, who) => {
			device.doc.on("update", (update: Uint8Array, origin: unknown) => {
				if (origin !== "network") this.send(who, update);
			});
			device.draw();
		});
		if (step < 2) return;
		this.connect(false);
		for (const { who, after, text } of APART) {
			this.devices[who]!.placeAfter(who, after);
			this.devices[who]!.insert(who, text);
		}
	}

	private show(step?: number): void {
		this.step = step;
		for (const button of this.root.querySelectorAll<HTMLElement>("[data-step]")) {
			if (Number(button.dataset.step) === step) button.setAttribute("aria-current", "step");
			else button.removeAttribute("aria-current");
		}
	}

	private say(hint: keyof typeof HINTS): void {
		this.hint.textContent = HINTS[hint];
	}

	/** Ends the story, wherever it had got to. */
	private takeOver(): void {
		this.run++;
		if (this.step === undefined) return;
		this.show(undefined);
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

	private later(work: () => void, ms = DELAY_MS): void {
		const { resets } = this;
		setTimeout(() => this.resets === resets && work(), calm ? 0 : ms);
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
			if (this.step === undefined) this.say(this.devices.every(({ unsent }) => unsent.length > 0) ? "waiting" : "offline");
			return;
		}
		this.pulse(who);
		this.later(() => {
			this.record(who, update);
			Y.applyUpdate(this.devices[1 - who]!.doc, update, "network");
			this.pass(who);
		});
	}

	private plug(online: boolean): void {
		this.online = online;
		this.root.classList.toggle("offline", !online);
		this.flight.setAttribute("aria-pressed", String(!online));
	}

	private connect(online: boolean): void {
		this.plug(online);
		if (!online) {
			this.devices.forEach((device, who) => {
				device.carets[1 - who] = undefined;
				device.draw();
			});
			return this.say(this.step === undefined ? "offline" : "lost");
		}
		const both = this.devices.every(({ unsent }) => unsent.length > 0);
		// Lets the plug go back in first.
		this.later(() => {
			if (!this.online) return;
			this.devices.forEach((device, who) => {
				const update = device.unsent.length > 0 && Y.mergeUpdates(device.unsent);
				device.unsent = [];
				if (update) Y.applyUpdate(this.devices[1 - who]!.doc, update, "network");
				if (update && who === 1) this.record(who, update, "sent when back online");
			});
			this.pulse(1);
			this.later(() => this.pulse(0), DELAY_MS * 2);
			[0, 1].forEach((who) => this.pass(who));
			this.say(this.step !== undefined ? "found" : both ? "merged" : "start");
		}, 450);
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

	/** Plays some of the story's steps: typing together, then apart, then merging. */
	async play(first = 0, last = 2): Promise<void> {
		const run = ++this.run;
		const pause = async (ms: number) => (await sleep(calm ? 0 : ms), this.run === run);
		this.reset(first);
		for (let step = first; step <= last; step++) {
			this.show(step);
			if (step === 0) {
				this.say("together");
				if (!(await pause(900)) || !(await this.type(TOGETHER, run))) return;
			} else if (step === 1) {
				this.connect(false);
				if (!(await pause(1100)) || !(await this.type(APART, run))) return;
			} else {
				this.say("lost");
				if (first === last && !(await pause(900))) return;
				this.connect(true);
			}
			if (step < last && !(await pause(1600))) return;
		}
		// After a single step, its caption stays until the next one is chosen.
		if (first === last && last < 2 && this.root.dataset.play === "story") return;
		if (!calm && (await pause(4000))) this.takeOver();
	}

	/** Types on both devices at once. False if something else took over. */
	private async type(script: Edit[], run: number): Promise<boolean> {
		await Promise.all(
			script.map(async ({ who, after, text }) => {
				const device = this.devices[who]!;
				device.placeAfter(who, after);
				if (calm) return device.insert(who, text);
				for (const letter of text) {
					await sleep(50 + Math.random() * 75);
					if (this.run !== run) return;
					device.insert(who, letter);
				}
			}),
		);
		return this.run === run;
	}
}

for (const root of document.querySelectorAll<HTMLElement>("[data-demo]")) {
	const demo = new Demo(root);
	if (root.dataset.play === undefined || calm) continue;
	const observer = new IntersectionObserver(([entry]) => {
		if (!entry!.isIntersecting) return;
		observer.disconnect();
		if (demo.untouched) void demo.play(0, root.dataset.play === "story" ? 2 : 0);
	}, { threshold: 0.4 });
	observer.observe(root);
}
