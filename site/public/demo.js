/** One note shown on two devices. It only looks like syncing: both are drawn from the text below. */
const DELAY_MS = 100;
const NAMES = ["Laptop", "Phone"];
const START = "Things to bring\n\n- Tent\n- Sleeping bags\n- ";
const SCRIPT = [
	{ who: 0, after: START, text: "Torch and spare batteries\n- Tea" },
	{ who: 1, after: "- Tent", text: " (the big one, in the loft)" },
];

const panes = [...document.querySelectorAll(".device")].map((device) => ({
	ink: device.querySelector(".ink"),
	input: device.querySelector("textarea"),
}));
const pulse = document.querySelector(".pulse");
const motion = pulse.querySelector("animateMotion");
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;

let text = START;
/** Where each device's cursor is. */
const carets = [START.length, START.indexOf("- Tent") + 6];
let playing = true;

function draw(who) {
	const { ink, input } = panes[who];
	const cursors = [0, 1].map((other) => ({ other, at: carets[other] })).sort((a, b) => a.at - b.at);
	const parts = [];
	let from = 0;
	for (const { other, at } of cursors) {
		const caret = document.createElement("span");
		caret.className = `caret ${other === who ? "own" : "other"}`;
		if (other !== who) caret.dataset.name = NAMES[other];
		parts.push(text.slice(from, at), caret);
		from = at;
	}
	// The last line needs something on it to take up any space.
	parts.push(text.slice(from), "\u200b");
	ink.replaceChildren(...parts);
	if (input.value !== text) input.value = text;
	ink.scrollTop = input.scrollTop;
}

function edit(who, start, end, inserted) {
	text = text.slice(0, start) + inserted + text.slice(end);
	const other = 1 - who;
	if (carets[other] > start) carets[other] = Math.max(start, carets[other] - (end - start)) + inserted.length;
	carets[who] = start + inserted.length;
	draw(who);
	send(who);
}

function send(who) {
	setTimeout(() => draw(1 - who), still ? 0 : DELAY_MS);
	if (still) return;
	motion.setAttribute("keyPoints", who === 0 ? "0;1" : "1;0");
	pulse.classList.add("on");
	motion.beginElement();
}
motion.addEventListener("endEvent", () => pulse.classList.remove("on"));

panes.forEach(({ input, ink }, who) => {
	input.addEventListener("focus", () => (playing = false));
	input.addEventListener("input", () => {
		const next = input.value;
		let start = 0;
		while (start < Math.min(text.length, next.length) && text[start] === next[start]) start++;
		let same = 0;
		while (same < Math.min(text.length, next.length) - start && text.at(-1 - same) === next.at(-1 - same)) same++;
		edit(who, start, text.length - same, next.slice(start, next.length - same));
	});
	input.addEventListener("scroll", () => (ink.scrollTop = input.scrollTop));
	document.addEventListener("selectionchange", () => {
		if (document.activeElement !== input || carets[who] === input.selectionStart) return;
		carets[who] = input.selectionStart;
		draw(who);
		setTimeout(() => draw(1 - who), DELAY_MS);
	});
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function play({ who, after, text: typed }) {
	carets[who] = text.indexOf(after) + after.length;
	for (const letter of typed) {
		if (!still) await sleep(55 + Math.random() * 70);
		if (!playing) return;
		edit(who, carets[who], carets[who], letter);
	}
}

draw(0);
draw(1);
if (still) SCRIPT.forEach(play);
else sleep(900).then(() => SCRIPT.forEach(play));

for (const button of document.querySelectorAll(".copy button")) {
	button.addEventListener("click", async () => {
		await navigator.clipboard.writeText(button.previousElementSibling.textContent);
		button.textContent = "Copied";
	});
}
