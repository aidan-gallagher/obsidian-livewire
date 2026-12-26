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

const GET_PLUGIN = `<li>If you don't have the <b>Livewire</b> plugin, install <b>BRAT</b> from Community plugins, then <a href="obsidian://brat?plugin=aidan-gallagher/obsidian-livewire">add Livewire</a>.</li>`;

const ready = (hasKey: boolean) =>
	page(
		"Your Livewire server is ready",
		`<p>To connect your first device:</p>
<ol>
	<li>In Obsidian, open the vault you want to sync.</li>
	${GET_PLUGIN}
	<li>Press the button, then press <b>Start</b> in Obsidian.${hasKey ? " It asks for the key you gave this server." : ""}</li>
</ol>
<a class="button" id="open">Open in Obsidian</a>
<ul class="small">
	<li>If the button does nothing, open <b>Settings → Livewire</b> in Obsidian, press <b>No, this is my first</b> and enter this address: <code id="server"></code> <button>Copy</button></li>
	<li>To add another device after that, press <b>Show QR code</b> or <b>Show link</b> on the first one</li>
</ul>
<script>
	document.getElementById("server").textContent = location.origin;
	document.getElementById("open").href = "obsidian://livewire?" + new URLSearchParams({ server: location.origin });${COPY}
</script>`,
	);

/** What a QR code opens. The code is in the part of the address after #, which browsers never send to the server. */
const PAIR = page(
	// What apps show as a preview of the link.
	"Livewire: add a device",
	`<p>Your notes from <b id="from">another device</b> will show up here, and stay in sync.</p>
<ol>
	<li>In Obsidian, open the vault you want to sync. It can be a new, empty one.</li>
	${GET_PLUGIN}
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
	if (given.has("new")) {
		document.querySelector("h1").textContent = "Sync another vault";
		document.querySelector("p").textContent = "Its notes will be copied to your server, separately from your other vaults.";
		document.querySelector(".small li:last-child").textContent = "Keep it private, as it gives access to your server";
	} else if (given.get("name")) document.querySelector("h1").textContent = "Sync “" + given.get("name") + "” on this device";
	if (given.get("vault") && given.get("code")) {
		// Not called "vault", because Obsidian would look for a vault with that name on the phone.
		const query = new URLSearchParams({ server: location.origin, id: given.get("vault"), code: given.get("code") });
		if (given.has("new")) query.set("new", "1");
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

export const homePage = (hasKey: boolean) => html(ready(hasKey));
export const pairPage = () => html(PAIR);
