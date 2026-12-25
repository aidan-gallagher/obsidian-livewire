import { MIN_KEY_LENGTH } from "./auth.ts";

const page = (title: string, body: string, heading = title) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<style>
	:root { color-scheme: light dark; }
	body { font: 17px/1.5 system-ui, sans-serif; max-width: 34rem; margin: 3rem auto; padding: 0 1.25rem; }
	li { margin: .5rem 0; }
	a.button { display: block; margin: 1.5rem 0; padding: .9rem; border-radius: .6rem; background: #6d4ad8; color: #fff; text-align: center; text-decoration: none; font-weight: 600; }
	code { padding: .1rem .35rem; border-radius: .3rem; background: #8883; overflow-wrap: anywhere; }
	button { font: inherit; font-size: .85em; padding: .1rem .6rem; }
	small, .small { font-size: .85em; opacity: .75; }
</style>
<h1>${heading}</h1>
${body}
</html>`;

const COPY = `
	for (const button of document.querySelectorAll("button")) {
		button.onclick = async () => {
			await navigator.clipboard.writeText(button.previousElementSibling.textContent);
			button.textContent = "Copied";
		};
	}`;

/** The key is made in the browser, so it goes nowhere until its owner saves it. */
const NEW_SERVER = page(
	"Give your server a key",
	`<p>Your Livewire server is running, but nobody can use it until it has a key. This is a new one:</p>
<p><code id="key"></code> <button>Copy</button></p>
<ol>
	<li>Save the key in your password manager. You need it again to connect your first device.</li>
	<li>In the <a href="https://dash.cloudflare.com/?to=/:account/workers-and-pages" target="_blank" rel="noopener">Cloudflare dashboard</a>, open this Worker, then <b>Settings → Variables and Secrets → Add</b>.</li>
	<li>Choose the type <b>Secret</b>, enter <code>SERVER_KEY</code> <button>Copy</button> as the name, and paste the key as the value.</li>
	<li>Press <b>Deploy</b>, then reload this page.</li>
</ol>
<small>A key you make up yourself needs at least ${MIN_KEY_LENGTH} characters. Anyone who has the key can open every vault on this server.</small>
<script>
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	document.getElementById("key").textContent = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");${COPY}
</script>`,
);

const READY = page(
	"Your Livewire server is ready",
	`<p>To connect your first device, open <b>Settings → Livewire</b> in Obsidian, press <b>No, this is my first</b> and fill in:</p>
<ul>
	<li><b>Server address:</b> <code id="server"></code> <button>Copy</button></li>
	<li><b>Key:</b> the one you saved</li>
</ul>
<p>Press <b>Start</b>. To add another device after that, press <b>Show QR code</b> or <b>Show link</b> on the first one.</p>
<script>
	document.getElementById("server").textContent = location.origin;${COPY}
</script>`,
);

/** What a QR code opens. The code is in the part of the address after #, which browsers never send to the server. */
const PAIR = page(
	// What apps show as a preview of the link.
	"Livewire: add a device",
	`<p><b id="from">One of your devices</b> invited this one. Its notes will be copied here, and kept the same on both.</p>
<ol>
	<li>In Obsidian, open the vault you want to sync. It can be a new, empty one.</li>
	<li>If you don't have the <b>Livewire</b> plugin, install <b>BRAT</b> from Community plugins, then <a href="obsidian://brat?plugin=aidan-gallagher/obsidian-livewire">add Livewire</a>.</li>
	<li>Press the button. Obsidian asks before anything is synced.</li>
</ol>
<a class="button" id="open">Open in Obsidian</a>
<ul class="small">
	<li>This link works once, within 10 minutes</li>
	<li>Keep it private, as it gives access to your notes</li>
</ul>
<script>
	const link = document.getElementById("open");
	const given = new URLSearchParams(location.hash.slice(1));
	if (given.get("from")) document.getElementById("from").textContent = given.get("from");
	if (given.get("name")) document.querySelector("h1").textContent = "Sync “" + given.get("name") + "” on this device";
	if (given.get("vault") && given.get("code")) {
		// Not called "vault", because Obsidian would look for a vault with that name on the phone.
		const query = new URLSearchParams({ server: location.origin, id: given.get("vault"), code: given.get("code") });
		link.href = "obsidian://livewire?" + query;
	} else {
		link.replaceWith("This link is not complete. Scan the QR code again, or copy the whole link.");
	}
</script>`,
	"Sync your notes on this device",
);

function html(body: string): Response {
	return new Response(body, {
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
			"Cache-Control": "no-store",
		},
	});
}

export const homePage = (hasKey: boolean) => html(hasKey ? READY : NEW_SERVER);
export const pairPage = () => html(PAIR);
