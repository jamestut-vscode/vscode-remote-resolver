import * as vscode from 'vscode';
import * as common from './common';
import * as remoteParse from './remoteParse';
import * as treeview from './treeview';
import * as uihelper from './uihelper';
import * as commands from './commands';
import { getMoveDestinations, moveEntriesToFolder, shiftEntries } from './moveEntries';

export async function remoteManagerEditOrAddCommand(
    remoteItem: treeview.DirectoryTreeItem | treeview.RemoteTreeItem | treeview.RecentRemoteTreeItem | undefined
) {
    const connData = await uihelper.getConnDataOrShowError();
    if (!connData) return;

    let remoteToEdit: common.RemoteInfo | undefined = undefined;
    // only used if we're adding a new remote
    let parentDirId = "root";
    if (remoteItem instanceof treeview.DirectoryTreeItem) {
        // we're adding a new remote from a folder
        parentDirId = remoteItem.entryId;
    } else if (remoteItem instanceof treeview.RemoteTreeItem) {
        // prefer the current data, as the tree might be outdated
        remoteToEdit = connData.remotes.get(remoteItem.entryId) ?? remoteItem.remoteInfo;
    } else {
        remoteToEdit = remoteItem?.remoteInfo;
    }

    const inputAddr = await uihelper.promptRemoteInput(
        remoteToEdit,
        `${remoteItem instanceof treeview.RemoteTreeItem ? "Edit" : "Add"} Remote Address`
    );
    if (inputAddr === undefined) return;

    let inputLabel = await uihelper.promptLabelInput(remoteToEdit);
    // user changed their mind while entering the nickname
    if (inputLabel === undefined) return;

    // use default value if label is falsy but not undefined (e.g. empty string)
    if (!inputLabel)
        inputLabel = undefined;

    let newRemoteInfo: common.RemoteInfo;
    try {
        newRemoteInfo = remoteParse.remoteFromAddress(inputAddr, inputLabel);
    } catch (err) {
        vscode.window.showErrorMessage(err.message);
        return;
    }

    await treeview.modifyConnData(connData => {
        if (remoteItem instanceof treeview.RemoteTreeItem) {
            if (!connData.remotes.has(remoteItem.entryId)) {
                throw new Error(`Remote '${remoteItem.remoteInfo.displayLabel}' no longer exists`);
            }
            connData.remotes.set(remoteItem.entryId, newRemoteInfo);
        } else {
            // we're creating new remote instead of editing: update the dir info of the parent
            const remoteId = common.genId("remote", connData);
            getDirInfo(connData, parentDirId).remoteIds.push(remoteId);
            connData.remotes.set(remoteId, newRemoteInfo);
        }
        return true;
    });
}

/**
 * Delete folders and remotes, also a mix of them.
 * @param selected All selected items, if the clicked one is one of them.
 */
export function remoteManagerDeleteCommand(
    clicked: treeview.DirectoryTreeItem | treeview.RemoteTreeItem,
    selected?: readonly vscode.TreeItem[]
) {
    const items = selected?.includes(clicked) ? selected : [clicked];
    const dirs = items.filter(v => v instanceof treeview.DirectoryTreeItem);
    const remotes = items.filter(v => v instanceof treeview.RemoteTreeItem);

    const parts: string[] = [];
    if (dirs.length === 1) {
        parts.push(`'${dirs[0].label}' and all of its entries`);
    } else if (dirs.length) {
        parts.push(`${dirs.length} folders and all of their entries`);
    }
    if (remotes.length === 1) {
        parts.push(`'${remotes[0].remoteInfo.displayLabel}'`);
    } else if (remotes.length) {
        parts.push(`${remotes.length} remotes`);
    }
    uihelper.commonDeleteConfirmDialog(`Confirm delete ${parts.join(", and ")}`, () => {
        treeview.modifyConnData(connData => {
            // some might be deleted already, also along with a folder above them
            const deletedRemotes = remotes.filter(v => common.deleteRemote(connData, v.entryId));
            const deletedDirs = dirs.filter(v => common.deleteDirectory(connData, v.entryId));
            return deletedRemotes.length > 0 || deletedDirs.length > 0;
        });
    });
}

export async function remoteManagerShiftCommand(direction: 'up' | 'down', clicked: unknown, selected: unknown) {
    const source = treeview.getMoveSource(clicked, selected);
    if (!source) return;
    await treeview.moveAndReveal(source, connData => shiftEntries(connData, source.entries, direction));
}

export async function remoteManagerMoveToFolderCommand(clicked: unknown, selected: unknown) {
    const source = treeview.getMoveSource(clicked, selected);
    if (!source) return;
    const connData = await uihelper.getConnDataOrShowError();
    if (!connData) return;

    const destinations = getMoveDestinations(connData, source.entries);
    if (!destinations.length) {
        vscode.window.showInformationMessage("There is no other folder to move to");
        return;
    }
    const picked = await vscode.window.showQuickPick(
        destinations.map(({ dirId, path }) => ({
            label: path.length ? path.join("/") : "(Top Level)",
            dirId
        })),
        {
            title: "Move to Folder",
            placeHolder: "Select the folder to move to"
        }
    );
    if (!picked) return;

    await treeview.moveAndReveal(source, connData => {
        // refuse if it is deleted in the meantime
        getDirInfo(connData, picked.dirId);
        return moveEntriesToFolder(connData, source.entries, picked.dirId);
    });
}

function getDirInfo(connData: common.ContainerInfo, dirId: string): common.DirectoryInfo {
    const dirInfo = connData.directories.get(dirId);
    if (!dirInfo) {
        throw new Error("The folder no longer exists");
    }
    return dirInfo;
}

export async function remoteManagerRenameDirCommand(dirItem: treeview.DirectoryTreeItem) {
    const currName = dirItem.label?.toString();
    await commonFolderNameInputDialog(currName, async (newName) => {
        if (newName === currName) {
            return;
        }
        await treeview.modifyConnData(connData => {
            getDirInfo(connData, dirItem.entryId).label = newName;
            return true;
        });
    });
}

export async function remoteManagerAddDirCommand(parentDir: treeview.DirectoryTreeItem | undefined) {
    await commonFolderNameInputDialog(undefined, async (newName) => {
        await treeview.modifyConnData(connData => {
            const newDirId = common.genId("dir", connData);
            getDirInfo(connData, treeview.getDirId(parentDir)).dirIds.push(newDirId);
            connData.directories.set(newDirId, new common.DirectoryInfo(newName));
            return true;
        });
    });
}

async function commonFolderNameInputDialog(prefill: string | undefined, confirmCallback: (arg: string) => Promise<void>) {
    // refuse early if the data cannot be loaded
    if (!await uihelper.getConnDataOrShowError()) return;

    const inputLabel = await vscode.window.showInputBox({
        title: "Folder name",
        value: prefill
    });

    // all folders must have name
    if (!inputLabel)
        return;

    await confirmCallback(inputLabel);
}

export function connect(
    item: treeview.RemoteTreeItem | treeview.RecentRemoteTreeItem,
    reuseWindow: boolean
) {
    return commands.connectAuthority(item.remoteInfo, reuseWindow);
}
