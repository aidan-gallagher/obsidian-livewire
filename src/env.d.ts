declare namespace Cloudflare {
	interface Env {
		/** Needed to start a vault, and signs invitations and device tokens. Changing it disconnects every device. Missing until a new server's owner adds it. */
		SERVER_KEY?: string;
	}
}
