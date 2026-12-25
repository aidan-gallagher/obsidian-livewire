declare namespace Cloudflare {
	interface Env {
		/** Signs the setup code, invitations and device tokens. Changing it disconnects every device. Missing until a new server's owner adds it. */
		SERVER_KEY?: string;
	}
}
