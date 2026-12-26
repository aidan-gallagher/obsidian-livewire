import { API, REMOVED, SOCKET_PROTOCOL } from "../src/protocol.ts";
import type {
	Attachment,
	AttachmentChange,
	AttachmentReply,
	Call,
	Calls,
	ClientMessage,
	Connection,
	Feature,
	NoteSummary,
	ServerMessage,
	SyncReply,
	SyncRequest,
} from "../src/protocol.ts";
import type { AttachmentRemote, Bytes } from "./attachments.ts";
import { download, upload } from "./contents.ts";
import type { Remote } from "./engine.ts";

export interface LiveHandlers {
	onConnected(): void;
	onDisconnected(): void;
	/** The server no longer accepts this device. The connection is not tried again. */
	onRemoved(): void;
	onUpdate(note: string, version: number, update: string | null): void;
	/** Another device changed the ignore file. */
	onIgnoreFile(): void;
	onAttachment(attachment: Attachment): void;
	onCursor(note: string, update: string): void;
}

const TIMEOUT_MS = 10_000;
/** A long text file takes a while on a slow network. */
const SYNC_TIMEOUT_MS = 60_000;
const PING_MS = 20_000;
const MAX_RETRY_MS = 30_000;
const WAKE_MS = 3000;

/** A connection that stays open, and reopens itself, so edits arrive as they are made. */
export class LiveRemote implements Remote, AttachmentRemote {
	private readonly connection: Connection;
	private readonly handlers: LiveHandlers;
	private readonly waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
	private socket: WebSocket | undefined;
	private nextId = 1;
	private retryMs = 1000;
	private retryTimer: ReturnType<typeof setTimeout> | undefined;
	private pingTimer: ReturnType<typeof setInterval> | undefined;
	private heardAt = 0;
	private unsent = 0;

	constructor(connection: Connection, handlers: LiveHandlers) {
		this.connection = connection;
		this.handlers = handlers;
	}

	connect(): void {
		this.close();
		const { server, vault, token } = this.connection;
		const socket = new WebSocket(`${server.replace(/^http/, "ws")}${API}/${vault}/live`, [SOCKET_PROTOCOL, token]);
		this.socket = socket;
		this.heardAt = Date.now();
		this.pingTimer = setInterval(() => this.ping(socket), PING_MS);
		socket.addEventListener("open", () => {
			if (this.socket !== socket) return;
			this.retryMs = 1000;
			this.heardAt = Date.now();
			this.handlers.onConnected();
		});
		socket.addEventListener("message", (event) => {
			this.heardAt = Date.now();
			if (this.socket === socket && event.data !== "pong") this.receive(JSON.parse(String(event.data)) as ServerMessage);
		});
		socket.addEventListener("close", ({ code }) => {
			if (this.socket !== socket) return;
			this.close();
			if (code === REMOVED) return this.handlers.onRemoved();
			this.retryTimer = setTimeout(() => this.connect(), this.retryMs);
			this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
		});
	}

	close(): void {
		clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
		clearInterval(this.pingTimer);
		const socket = this.socket;
		if (!socket) return;
		this.socket = undefined;
		socket.close();
		for (const request of this.waiting.values()) request.reject(new Error("Disconnected"));
		this.waiting.clear();
		this.handlers.onDisconnected();
	}

	/** Call when the device wakes up or changes network, so a connection that died is replaced now rather than at the next ping. */
	wake(): void {
		const { socket } = this;
		if (this.retryTimer !== undefined) return this.connect();
		if (!socket) return;
		const asked = Date.now();
		const isOpen = socket.readyState === WebSocket.OPEN;
		if (this.isSilent() || (!isOpen && asked - this.heardAt > WAKE_MS)) return this.connect();
		if (!isOpen) return;
		socket.send("ping");
		setTimeout(() => {
			if (this.socket === socket && this.heardAt < asked) this.connect();
		}, WAKE_MS);
	}

	list(): Promise<NoteSummary[]> {
		return this.call("list", { ignoreFile: true, textFiles: true, attachments: true });
	}

	features(): Promise<Feature[]> {
		return this.call("features", undefined);
	}

	sync(request: SyncRequest): Promise<SyncReply> {
		return this.call("sync", request);
	}

	attachments(): Promise<Attachment[]> {
		return this.call("attachments", undefined);
	}

	setAttachment(change: AttachmentChange): Promise<AttachmentReply> {
		return this.call("setAttachment", change);
	}

	upload(hash: string, data: Bytes): Promise<void> {
		return upload(this.connection, hash, data);
	}

	download(hash: string): Promise<Bytes> {
		return download(this.connection, hash);
	}

	sendCursor(note: string, update: string): void {
		if (this.socket?.readyState === WebSocket.OPEN) this.send({ type: "cursor", note, update });
	}

	call<Type extends keyof Calls>(type: Type, request: Calls[Type]["request"]): Promise<Calls[Type]["result"]> {
		if (this.socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Not connected"));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => this.waiting.get(id)?.reject(new Error("The server did not reply")), type === "sync" ? SYNC_TIMEOUT_MS : TIMEOUT_MS);
			const finish = () => {
				clearTimeout(timer);
				this.waiting.delete(id);
			};
			this.waiting.set(id, {
				resolve: (value) => (finish(), resolve(value as Calls[Type]["result"])),
				reject: (error) => (finish(), reject(error)),
			});
			this.send({ type: "call", id, call: { type, request } as Call });
		});
	}

	private send(message: ClientMessage): void {
		this.socket?.send(JSON.stringify(message));
	}

	/** A phone that slept can hold a dead socket that never reports closing, and a bad network one that never opens. */
	private ping(socket: WebSocket): void {
		// Pings wait behind a long message, but the connection works as long as less of that is left each time.
		if (socket.bufferedAmount < this.unsent) this.heardAt = Date.now();
		this.unsent = socket.bufferedAmount;
		if (this.isSilent()) this.connect();
		else if (socket.readyState === WebSocket.OPEN) socket.send("ping");
	}

	private isSilent(): boolean {
		return Date.now() - this.heardAt > PING_MS + TIMEOUT_MS;
	}

	private receive(message: ServerMessage): void {
		if (message.type === "update") {
			this.handlers.onUpdate(message.note, message.version, message.update);
		} else if (message.type === "ignoreFile") {
			this.handlers.onIgnoreFile();
		} else if (message.type === "attachment") {
			this.handlers.onAttachment(message.attachment);
		} else if (message.type === "cursor") {
			this.handlers.onCursor(message.note, message.update);
		} else if ("error" in message.reply) {
			this.waiting.get(message.id)?.reject(new Error(message.reply.error));
		} else {
			this.waiting.get(message.id)?.resolve(message.reply.result);
		}
	}
}
