import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { LiveRemote } from "../client/live.ts";

let sockets: FakeSocket[];
class FakeSocket extends EventTarget {
	static readonly OPEN = 1;
	readyState = 0;
	constructor() {
		super();
		sockets.push(this);
	}
	readonly sent: string[] = [];
	send(data: string): void {
		this.sent.push(data);
	}
	close(): void {}
}

let live: LiveRemote;
beforeEach(() => {
	sockets = [];
	vi.useFakeTimers();
	vi.stubGlobal("WebSocket", FakeSocket);
	const handlers = { onConnected() {}, onDisconnected() {}, onRemoved() {}, onUpdate() {}, onIgnoreFile() {}, onCursor() {}, onAttachment() {} };
	live = new LiveRemote({ server: "https://example.com", vault: "vault", token: "token" }, handlers);
	live.connect();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("reconnects at once when the device wakes up, unless it is still connected", () => {
	live.wake();
	expect(sockets.length).toBe(1);
	sockets[0]!.dispatchEvent(new Event("close"));
	live.wake();
	expect(sockets.length).toBe(2);
	// Asleep, so no timers ran and nothing reported that the connection died.
	vi.setSystemTime(Date.now() + 60_000);
	live.wake();
	expect(sockets.length).toBe(3);
});

it("checks the connection when the network changes, and replaces it if nothing answers", () => {
	const [first] = sockets;
	first!.readyState = FakeSocket.OPEN;
	first!.dispatchEvent(new Event("open"));
	vi.advanceTimersByTime(10);
	live.wake();
	expect(first!.sent).toEqual(["ping"]);
	first!.dispatchEvent(new MessageEvent("message", { data: "pong" }));
	vi.advanceTimersByTime(5000);
	expect(sockets.length).toBe(1);

	live.wake();
	vi.advanceTimersByTime(5000);
	expect(sockets.length).toBe(2);
});

it("gives up on a connection that never opens, and tries again", () => {
	vi.advanceTimersByTime(45_000);
	expect(sockets.length).toBe(2);
});

it("stays disconnected after being told to", () => {
	live.close();
	live.wake();
	vi.advanceTimersByTime(120_000);
	expect(sockets.length).toBe(1);
});
