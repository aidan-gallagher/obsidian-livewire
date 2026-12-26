import { Compartment, EditorState, Transaction } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import type { EditorView } from "@codemirror/view";
import { fromBase64, toBase64 } from "lib0/buffer";
import { MarkdownView } from "obsidian";
import type { Workspace } from "obsidian";
import { yCollab, ySyncAnnotation } from "y-codemirror.next";
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";

import type { Engine } from "../client/engine.ts";
import { REMOTE } from "../client/note.ts";
import type { Note } from "../client/note.ts";
import { showsItsFile } from "./views.ts";
import type { ViewInternals } from "./views.ts";

const RETRY_MS = 500;
const MAX_RETRIES = 10;
const COLOURS = ["#e5484d", "#f76b15", "#30a46c", "#0090ff", "#8e4ec6", "#d6409f"];

const slot = new Compartment();

/** Register this with Obsidian. Editors are attached to notes through it. */
export const editorSlot: Extension = slot.of([]);

export interface EditorsOptions {
	workspace: Workspace;
	engine: Engine;
	device: string;
	sendCursor(note: string, update: string): void;
	onError(path: string, error: unknown): void;
}

/** Connects open editors to their notes, so typing appears on other devices without waiting for a save. */
export class Editors {
	private readonly options: EditorsOptions;
	/** By note ID. */
	private readonly cursors = new Map<string, Awareness>();
	private retryTimer: ReturnType<typeof setTimeout> | undefined;
	private stopped = false;

	constructor(options: EditorsOptions) {
		this.options = options;
	}

	/** Call when panes, their files or their modes may have changed, or which notes are ignored. */
	refresh(retries = MAX_RETRIES): void {
		if (this.stopped) return;
		clearTimeout(this.retryTimer);

		for (const view of this.views()) {
			const path = view.file?.path;
			if (view.getMode() !== "source") {
				// Obsidian ignores the editor of a pane in reading mode, so edits that arrive there would never be saved.
				unbind(view);
			} else if (path && this.options.engine.ignores(path)) {
				unbind(view);
			} else if (path && !isBound(view)) {
				this.attach(view, path).then(
					(attached) => {
						if (!attached && retries > 0) this.retryTimer = setTimeout(() => this.refresh(retries - 1), RETRY_MS);
					},
					(error: unknown) => this.options.onError(path, error),
				);
			}
		}
	}

	/**
	 * Call when a file changes. Panes showing the same note share every edit but save separately, so without this
	 * Obsidian takes one pane's save for an outside change, and merges text the other pane already has into it again.
	 */
	shareSave(path: string): void {
		const views = this.views().filter((view) => view.file?.path === path && isBound(view)) as unknown as ViewInternals[];
		const saved = views.find((view) => view.saving);
		if (saved) for (const view of views) if (!view.saving) view.lastSavedData = saved.lastSavedData;
	}

	receiveCursor(note: string, update: string): void {
		const awareness = this.cursors.get(note);
		if (awareness) applyAwarenessUpdate(awareness, fromBase64(update), REMOTE);
	}

	/** Call when disconnected, because nobody can say when the other cursors move or leave. */
	hideCursors(): void {
		for (const awareness of this.cursors.values()) {
			const others = [...awareness.getStates().keys()].filter((id) => id !== awareness.clientID);
			removeAwarenessStates(awareness, others, REMOTE);
		}
	}

	stop(): void {
		this.stopped = true;
		clearTimeout(this.retryTimer);
		for (const view of this.views()) unbind(view);
	}

	private views(): MarkdownView[] {
		const leaves = this.options.workspace.getLeavesOfType("markdown");
		return leaves.map((leaf) => leaf.view).filter((view) => view instanceof MarkdownView);
	}

	private async attach(view: MarkdownView, path: string): Promise<boolean> {
		const read = () => {
			const usable = !this.stopped && view.file?.path === path && view.getMode() === "source" && !isBound(view);
			if (!usable || !showsItsFile(view)) return undefined;
			const { lastSavedData, saving } = view as unknown as ViewInternals;
			return { text: editorView(view).state.doc.toString(), saved: lastSavedData, saving };
		};
		return await this.options.engine.attach(path, read, (note) => {
			editorView(view).dispatch({ effects: slot.reconfigure(this.binding(note)) });
		});
	}

	private binding(note: Note): Extension {
		const awareness = this.cursors.get(note.id) ?? this.shareCursor(note);
		return [
			yCollab(note.content, awareness, { undoManager: false }),
			// Keeps other devices' edits out of Obsidian's own undo, including the undo button on phones.
			EditorState.transactionExtender.of((transaction) =>
				transaction.annotation(ySyncAnnotation) ? { annotations: Transaction.addToHistory.of(false) } : null,
			),
			// Obsidian can also replace the editor's state, which ends up here without `unbind`.
			ViewPlugin.define(() => ({
				destroy: () => void this.options.engine.detach(note).then(() => this.refresh()),
			})),
		];
	}

	private shareCursor(note: Note): Awareness {
		const { device, sendCursor } = this.options;
		// Destroys itself, telling other devices, when the last editor closes and the engine destroys the document.
		const awareness = new Awareness(note.doc);
		const color = COLOURS[note.doc.clientID % COLOURS.length]!;
		awareness.setLocalStateField("user", { name: device, color, colorLight: `${color}33` });
		awareness.on("update", (changes: Record<"added" | "updated" | "removed", number[]>, origin: unknown) => {
			if (origin === REMOTE) return;
			const changed = [...changes.added, ...changes.updated, ...changes.removed];
			sendCursor(note.id, toBase64(encodeAwarenessUpdate(awareness, changed)));
		});
		awareness.on("destroy", () => this.cursors.delete(note.id));
		this.cursors.set(note.id, awareness);
		return awareness;
	}
}

function editorView(view: MarkdownView): EditorView {
	return (view.editor as unknown as { cm: EditorView }).cm;
}

export function isBound(view: MarkdownView): boolean {
	const content = slot.get(editorView(view).state);
	return Array.isArray(content) && content.length > 0;
}

export function unbind(view: MarkdownView): void {
	if (isBound(view)) editorView(view).dispatch({ effects: slot.reconfigure([]) });
}
