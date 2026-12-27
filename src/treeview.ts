import * as vscode from 'vscode';
import * as common from './common';
import { dataStor } from './extension';

export let remoteManagerDataProvider: RemoteManagerDataProvider;

class RemoteManagerDataProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
	private _connData = new common.ContainerInfo();
	// recent connection shown, as stored in dataStor
	private _recentRemoteInfoData: any;
	// last loading error shown, to not repeat it whenever the window is focused
	private _shownError: string | undefined;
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
		this._connData = connData;
		this._onDidChangeTreeData.fire();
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
			for (const chldDirId of dirInfo.dirIds) {
				const chldDir = this._connData.directories.get(chldDirId);
				if (chldDir) {
					ret.push(new DirectoryTreeItem(chldDir.label, chldDirId, parentElement));
				}
			}

			for (const chldRemoteId of dirInfo.remoteIds) {
				const remoteInfo = this._connData.remotes.get(chldRemoteId);
				if (remoteInfo) {
					ret.push(new RemoteTreeItem(remoteInfo, chldRemoteId, parentElement));
				}
			}
		}

		return ret;
	}
}

class RemoteManagerDragProvider implements vscode.TreeDragAndDropController<vscode.TreeItem> {
	dropMimeTypes: readonly string[] = ['application/vnd.code.tree.jramanager'];
	dragMimeTypes: readonly string[] = ['application/vnd.code.tree.jramanager'];

	private itemToMove: RemoteTreeItem | DirectoryTreeItem | undefined = undefined;

	handleDrag?(source: readonly vscode.TreeItem[], _dataTransfer: vscode.DataTransfer, _token: vscode.CancellationToken): void | Thenable<void> {
		const itemToMove = source[0];
		if (itemToMove instanceof RemoteTreeItem || itemToMove instanceof DirectoryTreeItem) {
			this.itemToMove = itemToMove;
		} else {
			this.itemToMove = undefined;
		}
	}

	async handleDrop?(target: vscode.TreeItem | undefined, _dataTransfer: vscode.DataTransfer, _token: vscode.CancellationToken): Promise<void> {
		const source = this.itemToMove;
		this.itemToMove = undefined;
		if (source === undefined) {
			return;
		}
		if (!(target instanceof RemoteTreeItem || target instanceof DirectoryTreeItem || target === undefined)) {
			// only these 2 items can be rearranged around
			return;
		}

		await modifyConnData(connData => moveEntry(connData, source, target));
	}
}

/**
 * Move an entry into a folder, or to the position of another remote. The tree items
 * may be outdated: only their IDs are used, everything else is looked up in connData.
 * @returns false if there is nothing to move
 */
function moveEntry(
	connData: common.ContainerInfo,
	source: DirectoryTreeItem | RemoteTreeItem,
	target: DirectoryTreeItem | RemoteTreeItem | undefined
): boolean {
	const listName = source instanceof DirectoryTreeItem ? 'dirIds' : 'remoteIds';
	const findList = (id: string) =>
		[...connData.directories.values()].map(v => v[listName]).find(v => v.includes(id));

	const srcList = findList(source.entryId);
	// deleted in the meantime
	if (!srcList) return false;
	const srcIndex = srcList.indexOf(source.entryId);

	let tgtList: string[] | undefined;
	let dstIndex: number;
	if (target instanceof RemoteTreeItem) {
		// a folder cannot be arranged among remotes
		if (source instanceof DirectoryTreeItem) return false;
		tgtList = findList(target.entryId);
		if (!tgtList) return false;
		dstIndex = tgtList.indexOf(target.entryId);
		if (srcList === tgtList && srcIndex === dstIndex) return false;
	} else {
		const tgtDirId = getDirId(target);
		tgtList = connData.directories.get(tgtDirId)?.[listName];
		// target deleted in the meantime, or the source is already in there
		if (!tgtList || srcList === tgtList) return false;
		// a folder cannot be moved into itself or its descendant
		if (source instanceof DirectoryTreeItem &&
			common.getDirIdsRecursive(connData, source.entryId).has(tgtDirId)) return false;
		dstIndex = tgtList.length;
	}

	srcList.splice(srcIndex, 1);
	tgtList.splice(dstIndex, 0, source.entryId);
	return true;
}

/**
 * Change the data, then update the tree. A failure is shown to the user: never rejects.
 * @param mutate See common.modifyConnData
 */
export async function modifyConnData(mutate: (connData: common.ContainerInfo) => boolean) {
	let failed = false;
	try {
		await common.modifyConnData(mutate);
	} catch (err) {
		failed = true;
		vscode.window.showErrorMessage(err.message);
	}
	// one error message is enough
	await remoteManagerDataProvider.refresh(failed);
}

export class RemoteTreeItem extends vscode.TreeItem {
	constructor(
		public readonly remoteInfo: common.RemoteInfo,
		public readonly entryId: string,
		public readonly parentDir: DirectoryTreeItem | undefined
	) {
		super(remoteInfo.displayLabel, vscode.TreeItemCollapsibleState.None);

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
	// for interface consistency with RemoteTreeItem
	public readonly parentDir: DirectoryTreeItem | undefined = undefined;

	constructor(
		public readonly remoteInfo: common.RemoteInfo
	) {
		super("Last Connected", vscode.TreeItemCollapsibleState.None);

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
		public readonly parentDir: DirectoryTreeItem | undefined
	) {
		super(label, vscode.TreeItemCollapsibleState.Collapsed);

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
	const remoteResolverManagerView = vscode.window.createTreeView('remoteResolverManagerView', {
		treeDataProvider: remoteManagerDataProvider,
		dragAndDropController: new RemoteManagerDragProvider()
	});

    // data might be modified from other window/view: refresh when view is focused
	remoteResolverManagerView.onDidChangeVisibility((e) => {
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
