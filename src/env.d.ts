declare namespace Cloudflare {
	interface Env {
		/** Optional: takes the place of the key the server makes for itself, and is then needed to start a vault without an invitation. Adding or changing it disconnects every device. */
		SERVER_KEY?: string;
	}
}
