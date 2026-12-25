/** What a QR code opens. The code is in the part of the address after #, which browsers never send to the server. */
const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Connect to your vault</title>
<style>
	body { font: 17px/1.5 system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1.25rem; color-scheme: light dark; }
	a.button { display: block; margin: 1.5rem 0; padding: .9rem; border-radius: .6rem; background: #6d4ad8; color: #fff; text-align: center; text-decoration: none; font-weight: 600; }
	small { opacity: .75; }
</style>
<h1>Connect to your vault</h1>
<ol>
	<li>In Obsidian, open the vault you want to sync. It can be a new, empty one.</li>
	<li>If you don't have the <b>Livewire</b> plugin, install <b>BRAT</b> from Community plugins, then <a href="obsidian://brat?plugin=aidan-gallagher/obsidian-livewire-plugin">add Livewire</a>.</li>
	<li>Tap the button. Obsidian asks before anything is synced.</li>
</ol>
<a class="button" id="open">Open in Obsidian</a>
<small>This link works once, for ten minutes. Anyone who opens it first gets your notes, so don't share it.</small>
<script>
	const link = document.getElementById("open");
	const given = new URLSearchParams(location.hash.slice(1));
	if (given.get("vault") && given.get("code")) {
		// Not called "vault", because Obsidian would look for a vault with that name on the phone.
		const query = new URLSearchParams({ server: location.origin, id: given.get("vault"), code: given.get("code") });
		link.href = "obsidian://livewire?" + query;
	} else {
		link.replaceWith("This link is not complete. Scan the QR code again.");
	}
</script>
</html>`;

export function pairPage(): Response {
	return new Response(PAGE, {
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
			"Cache-Control": "no-store",
		},
	});
}
