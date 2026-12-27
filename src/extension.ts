/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as common from './common';
import * as authority from './authority';
import * as commands from './commands';
import * as treeview from './treeview';
import * as treeviewCommands from './treeviewCommands';
import * as quickPick from './quickPick';

export let dataStor: vscode.Memento;
export let extContext: vscode.ExtensionContext;

export async function activate(context: vscode.ExtensionContext) {
    extContext = context;
    dataStor = context.globalState;

    vscode.commands.executeCommand('setContext', 'forwardedPortsViewEnabled', true);

    await common.checkConnDataVersion();

    // this also loads the data. If that fails, the user is told, and the rest must still work.
    await treeview.initializeTreeView();

    context.subscriptions.push(vscode.workspace.registerRemoteAuthorityResolver('jra',
        new authority.AuthorityResolver()));

    context.subscriptions.push(vscode.commands.registerCommand('remote-resolver.newWindow', async () => {
        return await commands.connectCommand(false);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('remote-resolver.currentWindow', async () => {
        return await commands.connectCommand(true);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('remote-resolver.quickPickRemote', async () => {
        return await quickPick.quickPickCommand();
    }));

    context.subscriptions.push(vscode.commands.registerCommand('remote-resolver.manager.connectNewWindow', async (arg) => {
        return await treeviewCommands.connect(arg, false);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('remote-resolver.manager.connectCurrentWindow', async (arg) => {
        return await treeviewCommands.connect(arg, true);
    }));

    for (const cmdId of ['remote-resolver.manager.add', 'remote-resolver.manager.addRecent', 'remote-resolver.manager.edit']) {
        context.subscriptions.push(vscode.commands.registerCommand(cmdId,
            treeviewCommands.remoteManagerEditOrAddCommand));
    }

    context.subscriptions.push(vscode.commands.registerCommand('remote-resolver.manager.remove',
        treeviewCommands.remoteManagerRemoveRemoteCommand));

    context.subscriptions.push(vscode.commands.registerCommand('remote-resolver.manager.addFolder',
        treeviewCommands.remoteManagerAddDirCommand));

    context.subscriptions.push(vscode.commands.registerCommand('remote-resolver.manager.renameFolder',
        treeviewCommands.remoteManagerRenameDirCommand));

    context.subscriptions.push(vscode.commands.registerCommand('remote-resolver.manager.removeFolder',
        treeviewCommands.remoteManagerRemoveDirCommand));

    // these get no arguments from the keyboard and the command palette
    context.subscriptions.push(vscode.commands.registerCommand('remote-resolver.manager.moveToFolder',
        treeviewCommands.remoteManagerMoveToFolderCommand));

    context.subscriptions.push(vscode.commands.registerCommand('remote-resolver.manager.moveUp', async (clicked, selected) => {
        return await treeviewCommands.remoteManagerShiftCommand('up', clicked, selected);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('remote-resolver.manager.moveDown', async (clicked, selected) => {
        return await treeviewCommands.remoteManagerShiftCommand('down', clicked, selected);
    }));

    // For the buttons in the view title: VSCode passes the last focused tree item to them, even
    // after clicking the empty area. Ignore it, so that these buttons always add to the root.
    context.subscriptions.push(vscode.commands.registerCommand('remote-resolver.manager.addToRoot', async () => {
        return await treeviewCommands.remoteManagerEditOrAddCommand(undefined);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('remote-resolver.manager.addFolderToRoot', async () => {
        return await treeviewCommands.remoteManagerAddDirCommand(undefined);
    }));
}

export function getContext(): vscode.ExtensionContext {
    return extContext;
}
