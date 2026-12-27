import * as vscode from 'vscode';
import * as common from './common';
import { type Entry, dropEntries, findParentDirId, isSameEntry } from './moveEntries';
import { dataStor } from './extension';

export let remoteManagerDataProvider: RemoteManagerDataProvider;
let remoteManagerView: vscode.TreeView<vscode.TreeItem>;

class RemoteManagerDataProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
	private _connData = new common.ContainerInfo();
	// recent connection shown, as stored in dataStor
	private _recentRemoteInfoData: any;
	// last loading error shown, to not repeat it whenever the window is focused
	private _shownError: string | undefined;
	// IDs of the expanded folders. VSCode only remembers this for a folder that stays in its parent.
	private _expandedDirIds = new Set<string>();
	private _onDidChangeTreeData: vscode.EventEmitter<vscode.TreeItem | undefined | void> = new vscode.EventEmitter<vscode.TreeItem | undefined | void>();
	readonly onDidChangeTreeData: vscode.Event<vscode.TreeItem | undefined | void> = this._onDidChangeTreeData.event;

	/**
	 * Reload the tree if the data has changed. Never rejects.
	 * @param quiet Do not show an error message if the data cannot be loaded.
	 */
	async refresh(quiet: boolean = false) {
		// this comes first, as it does not depend on whether the data can be loaded
		const recentRemoteInfoData = dataStor.get(common.RECENT_CONN_KEY);
		if (JSON.stringify(recentRemoteInfoData) !== JSON.stringify(this._recentRemoteInfoData)) {
			this._recentRemoteInfoData = recentRemoteInfoData;
			this._onDidChangeTreeData.fire();
		}

		let connData: common.ContainerInfo;
		try {
			connData = await common.getConnData();
		} catch (err) {
			console.error(err);
			if (!quiet && err.message !== this._shownError) {
				this._shownError = err.message;
				vscode.window.showErrorMessage(err.message);
			}
			// keep the present tree: the next refresh tries again
			return;
		}
		this._shownError = undefined;

		// every reload and every change results in a new object
		if (connData === this._connData) return;
		const changed = JSON.stringify(connData) !== JSON.stringify(this._connData);
		this._connData = connData;
		// while the tree reloads, VSCode does not know the focused and selected items
		if (!changed) return;
		for (const dirId of this._expandedDirIds) {
			if (!connData.directories.has(dirId)) {
				this._expandedDirIds.delete(dirId);
			}
		}
		this._onDidChangeTreeData.fire();
	}

	setExpanded(element: vscode.TreeItem, expanded: boolean) {
		if (!(element instanceof DirectoryTreeItem)) return;
		if (expanded) {
			this._expandedDirIds.add(element.entryId);
		} else {
			this._expandedDirIds.delete(element.entryId);
		}
	}

	/**
	 * @returns whether the content of the folder is shown, which needs all folders above it to be expanded
	 */
	isContentShown(dirId: string): boolean {
		let id: string | undefined = dirId;
		while (id !== undefined && id !== "root") {
			if (!this._expandedDirIds.has(id)) return false;
			id = findParentDirId(this._connData, { kind: 'dir', id });
		}
		return true;
	}

	/**
	 * @returns undefined if the entry does not exist
	 */
	getItem(entry: Entry): DirectoryTreeItem | RemoteTreeItem | undefined {
		if (entry.kind === 'dir') {
			const dirInfo = this._connData.directories.get(entry.id);
			return dirInfo && new DirectoryTreeItem(dirInfo.label, entry.id, this._expandedDirIds.has(entry.id));
		}
		const remoteInfo = this._connData.remotes.get(entry.id);
		return remoteInfo && new RemoteTreeItem(remoteInfo, entry.id);
	}

	// needed for TreeView.reveal
	getParent(element: vscode.TreeItem): vscode.TreeItem | undefined {
		const entry = toEntry(element);
		const parentId = entry && findParentDirId(this._connData, entry);
		if (parentId === undefined || parentId === "root") return undefined;
		return this.getItem({ kind: 'dir', id: parentId });
	}

	getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
		return element;
	}

	getChildren(parentElement?: vscode.TreeItem | undefined): vscode.TreeItem[] {
		let dirId = "root";
		const ret: vscode.TreeItem[] = [];
		if (parentElement) {
			if (parentElement instanceof DirectoryTreeItem) {
				dirId = parentElement.entryId;
			} else {
				return ret;
			}
		} else {
			// This is root element.
			// we have a special item here: recent connection
			if (this._recentRemoteInfoData) {
				const recentRemoteInfo = common.RemoteInfo.fromJSON(this._recentRemoteInfoData);
				ret.push(new RecentRemoteTreeItem(recentRemoteInfo));
			}
		}

		const dirInfo = this._connData.directories.get(dirId);
		if (dirInfo) {
			// directories always come on top before the remotes
			const entries: Entry[] = [
				...dirInfo.dirIds.map((id): Entry => ({ kind: 'dir', id })),
				...dirInfo.remoteIds.map((id): Entry => ({ kind: 'remote', id }))
			];
			for (const entry of entries) {
				const item = this.getItem(entry);
				if (item) {
					ret.push(item);
				}
			}
		}

		return ret;
	}
}

class RemoteManagerDragProvider implements vscode.TreeDragAndDropController<vscode.TreeItem> {
	dropMimeTypes: readonly string[] = ['application/vnd.code.tree.jramanager'];
	dragMimeTypes: readonly string[] = ['application/vnd.code.tree.jramanager'];
	readonly dropPositions = {
		containers: ['remoteItemDir'],
		leaves: ['remoteItem']
	};

	private entriesToMove: Entry[] = [];

	handleDrag(source: readonly vscode.TreeItem[], _dataTransfer: vscode.DataTransfer, _token: vscode.CancellationToken): void {
		this.entriesToMove = toEntries(source);
	}

	async handleDrop(
		target: vscode.TreeItem | undefined,
		_dataTransfer: vscode.DataTransfer,
		_token: vscode.CancellationToken,
		position?: vscode.TreeDropPosition
	): Promise<void> {
		const entries = this.entriesToMove;
		this.entriesToMove = [];
		// dragged from elsewhere, such as another window
		if (!position) return;
		const targetEntry = target && toEntry(target);
		if (!entries.length || (target && !targetEntry)) {
			// only folders and remotes can be rearranged around
			return;
		}

		// the tree has focused one of the dropped items already
		const active = toEntry(remoteManagerView.activeItem);
		const focus = entries.find(v => active && isSameEntry(v, active)) ?? entries[0];
		await moveAndReveal(
			{ entries, focus, isFocused: true },
			connData => dropEntries(connData, entries, targetEntry, position)
		);
	}
}

function toEntry(item: unknown): Entry | undefined {
	if (item instanceof DirectoryTreeItem) return { kind: 'dir', id: item.entryId };
	if (item instanceof RemoteTreeItem) return { kind: 'remote', id: item.entryId };
	return undefined;
}

function toEntries(items: readonly unknown[]): Entry[] {
	return items.map(toEntry).filter(v => v !== undefined);
}

/**
 * Entries to move. Only their IDs are used, as the tree might be outdated.
 */
export interface MoveSource {
	readonly entries: readonly Entry[];
	// the one of the entries to focus after the move
	readonly focus: Entry;
	// whether the tree has its focus on that entry already
	readonly isFocused: boolean;
}

// Set from the start of a move until the tree shows its result. Meanwhile, VSCode does not
// know the focused and selected items: another move by keyboard continues with these.
let pendingMove: MoveSource | undefined;

/**
 * Get what a command has to move.
 * @param clicked The item of the context menu. Undefined for the keyboard and the command palette.
 * @param selected All selected items, if the clicked one is one of them.
 */
export function getMoveSource(clicked: unknown, selected: unknown): MoveSource | undefined {
	const { activeItem, selection } = remoteManagerView;
	const active = toEntry(activeItem);
	let items: readonly unknown[];
	let focus = toEntry(clicked);
	if (focus) {
		items = Array.isArray(selected) && selected.includes(clicked) ? selected : [clicked];
	} else {
		if (pendingMove) return pendingMove;
		items = !activeItem || selection.includes(activeItem) ? selection : [activeItem];
		focus = active;
	}
	const entries = toEntries(items);
	if (!entries.length) return undefined;
	focus ??= entries[0];
	return { entries, focus, isFocused: !!active && isSameEntry(active, focus) };
}

/**
 * Move entries, then keep them selected and focused in the tree. Never rejects.
 * @param mutate See common.modifyConnData
 */
export async function moveAndReveal(source: MoveSource, mutate: (connData: common.ContainerInfo) => boolean) {
	// a copy, to tell this move apart from others with the same entries
	const thisMove = pendingMove = { ...source };
	try {
		const parentIds = new Set<string>();
		const moved = await modifyConnData(connData => {
			if (!mutate(connData)) return false;
			for (const entry of source.entries) {
				const parentId = findParentDirId(connData, entry);
				if (parentId !== undefined) {
					parentIds.add(parentId);
				}
			}
			return true;
		}, async () => {
			// Selection and focus only survive if the entries are still shown afterwards,
			// and it is not possible to select several items again: expand the folders first.
			for (const id of parentIds) {
				if (!remoteManagerDataProvider.isContentShown(id)) {
					await revealEntry({ kind: 'dir', id }, { select: false, focus: false, expand: true });
				}
			}
		});
		// if there is a later move, that one takes care of it
		if (moved && (pendingMove === thisMove || pendingMove === undefined)) {
			// Focusing scrolls the item to the center: avoid that if the item has the focus already.
			await revealEntry(source.focus, { select: source.entries.length === 1, focus: !source.isFocused });
		}
	} finally {
		if (pendingMove === thisMove) {
			pendingMove = undefined;
		}
	}
}

/**
 * Show the entry in the tree, unless the view is hidden. Never rejects.
 */
async function revealEntry(entry: Entry, options: { select: boolean, focus: boolean, expand?: boolean }) {
	const item = remoteManagerDataProvider.getItem(entry);
	// this would open the view
	if (!item || !remoteManagerView.visible) return;
	try {
		await remoteManagerView.reveal(item, options);
	} catch (err) {
		// the tree might have changed again
		console.warn(err);
	}
}

/**
 * Change the data, then update the tree. A failure is shown to the user: never rejects.
 * @param mutate See common.modifyConnData
 * @param beforeRefresh Called after a change is saved, while the tree still shows the old data.
 * @returns whether a change was saved
 */
export async function modifyConnData(
	mutate: (connData: common.ContainerInfo) => boolean,
	beforeRefresh?: () => Promise<void>
): Promise<boolean> {
	let changed = false;
	let failed = false;
	try {
		await common.modifyConnData(connData => changed = mutate(connData));
		if (changed) {
			await beforeRefresh?.();
		}
	} catch (err) {
		failed = true;
		vscode.window.showErrorMessage(err.message);
	}
	// one error message is enough
	await remoteManagerDataProvider.refresh(failed);
	return changed && !failed;
}

export class RemoteTreeItem extends vscode.TreeItem {
	constructor(
		public readonly remoteInfo: common.RemoteInfo,
		public readonly entryId: string
	) {
		super(remoteInfo.displayLabel, vscode.TreeItemCollapsibleState.None);

		this.id = `remote:${entryId}`;
		this.tooltip = remoteInfo.displayLabel;
		this.description = remoteInfo.label ? remoteInfo.description : "";

		if (remoteInfo.connectionToken) {
			this.iconPath = new vscode.ThemeIcon('vm-active');
		} else {
			this.iconPath = new vscode.ThemeIcon('vm');
		}
	}

	override contextValue = 'remoteItem';
}

export class RecentRemoteTreeItem extends vscode.TreeItem {
	constructor(
		public readonly remoteInfo: common.RemoteInfo
	) {
		super("Last Connected", vscode.TreeItemCollapsibleState.None);

		this.id = "recent";
		this.tooltip = "Recently connected remote";
		this.description = remoteInfo.displayLabel;
	}

	override iconPath = new vscode.ThemeIcon('remote');
	override contextValue = 'remoteItemRecent';
}

export class DirectoryTreeItem extends vscode.TreeItem {
	override iconPath = new vscode.ThemeIcon('folder');

	constructor(
		label: string,
		public readonly entryId: string,
		expanded: boolean
	) {
		super(label, expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);

		this.id = `dir:${entryId}`;
		const contextVal = ['remoteItemDir'];
		this.contextValue = contextVal.join('_');
	}
}

export function getDirId(item: DirectoryTreeItem | undefined) {
	return item?.entryId || "root";
}

export async function initializeTreeView() {
	remoteManagerDataProvider = new RemoteManagerDataProvider();
	// if this fails, the tree stays empty until a later refresh succeeds
	await remoteManagerDataProvider.refresh();
	remoteManagerView = vscode.window.createTreeView('remoteResolverManagerView', {
		treeDataProvider: remoteManagerDataProvider,
		dragAndDropController: new RemoteManagerDragProvider(),
		canSelectMany: true
	});

	remoteManagerView.onDidExpandElement(e => remoteManagerDataProvider.setExpanded(e.element, true));
	remoteManagerView.onDidCollapseElement(e => remoteManagerDataProvider.setExpanded(e.element, false));

	// the user might have gone to another item: do not continue with the moved ones
	const forgetPendingMove = () => { pendingMove = undefined; };
	remoteManagerView.onDidChangeSelection(forgetPendingMove);
	remoteManagerView.onDidChangeActiveItem(forgetPendingMove);

    // data might be modified from other window/view: refresh when view is focused
	remoteManagerView.onDidChangeVisibility((e) => {
		if (e.visible) {
			remoteManagerDataProvider.refresh();
		}
	});
	vscode.window.onDidChangeWindowState((e) => {
		if (e.focused) {
			remoteManagerDataProvider.refresh();
		}
	});
}
