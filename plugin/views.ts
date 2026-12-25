import { MarkdownView, Notice } from "obsidian";
import type { TFile, Workspace } from "obsidian";

/** The parts of Obsidian's Markdown views that are not in its public types. */
export interface ViewInternals {
	readonly saving: boolean;
	/** The text last loaded from or saved to the file, or null before the first load. */
	lastSavedData: string | null;
	onInternalDataChange(): void;
	writeData(file: TFile, text: string, previous: string): Promise<void>;
}

export interface ViewHooks {
	/** The view is about to show another file. */
	onUnload(view: MarkdownView): void;
	/** The view is about to write `text` to its file. */
	onSave(view: MarkdownView, text: string): void;
}

const shown = new WeakMap<MarkdownView, TFile>();

/** While Obsidian switches files, a view already names the new file but its editor still holds the old one's text. */
export function showsItsFile(view: MarkdownView): boolean {
	return view.file !== null && shown.get(view) === view.file;
}

/**
 * Follows which file each editor shows and what it saves. Returns a function that stops.
 * If Obsidian changes in a way this does not understand, no view counts as showing its file, so notes sync on save only.
 */
export function trackViews(workspace: Workspace, hooks: ViewHooks): () => void {
	const prototype = MarkdownView.prototype as unknown as MarkdownView & ViewInternals;
	const { setViewData, onUnloadFile, onInternalDataChange, writeData } = prototype;
	if (!onInternalDataChange || !writeData) {
		new Notice("Live Vault Sync: this version of Obsidian is not supported yet, so notes sync when saved instead of as you type.");
		return () => {};
	}

	for (const { view } of workspace.getLeavesOfType("markdown")) {
		const loaded = view instanceof MarkdownView && (view as unknown as ViewInternals).lastSavedData !== null;
		if (loaded && view.file) shown.set(view, view.file);
	}

	prototype.setViewData = function (data, clear) {
		setViewData.call(this, data, clear);
		if (this.file) shown.set(this, this.file);
	};
	prototype.onUnloadFile = async function (file) {
		await onUnloadFile.call(this, file);
		shown.delete(this);
		hooks.onUnload(this);
	};
	prototype.onInternalDataChange = function () {
		// Runs 10 ms after an edit, to update other panes that show the same file. After a quick switch
		// it would give them the old file's text, and that would sync.
		if (showsItsFile(this)) onInternalDataChange.call(this);
	};
	prototype.writeData = async function (file, text, previous) {
		hooks.onSave(this, text);
		try {
			await writeData.call(this, file, text, previous);
		} catch (error) {
			hooks.onSave(this, previous);
			throw error;
		}
	};
	return () => Object.assign(prototype, { setViewData, onUnloadFile, onInternalDataChange, writeData });
}
