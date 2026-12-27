/**
 * Rules on where folders and remotes land when they are moved. This only changes the lists
 * of the folders. It must only import types from 'vscode', so that it can be run on its own.
 */

import type { TreeDropPosition } from 'vscode';

export interface FolderLists {
	readonly label: string;
	// changed in place
	readonly dirIds: string[];
	readonly remoteIds: string[];
}

/** The part of common.ContainerInfo that matters here. */
export interface FolderData {
	readonly directories: ReadonlyMap<string, FolderLists>;
}

export interface Entry {
	readonly kind: 'dir' | 'remote';
	readonly id: string;
}

export interface MoveDestination {
	readonly dirId: string;
	// labels from the top level down to the folder. Empty for the top level itself.
	readonly path: readonly string[];
}

const ROOT_ID = 'root';

export function isSameEntry(a: Entry, b: Entry): boolean {
	return a.kind === b.kind && a.id === b.id;
}

/**
 * @returns ID of the folder that directly contains the entry, or undefined if there is none
 */
export function findParentDirId(data: FolderData, entry: Entry): string | undefined {
	for (const [dirId, dir] of data.directories) {
		if (getList(dir, entry.kind).includes(entry.id)) return dirId;
	}
	return undefined;
}

/**
 * Move entries to where they were dropped.
 * @param target The entry dropped on, or undefined for the empty area.
 * @returns false if nothing changed
 */
export function dropEntries(
	data: FolderData,
	sources: readonly Entry[],
	target: Entry | undefined,
	position: TreeDropPosition
): boolean {
	const { dirIds, remoteIds } = getTopmostIds(data, sources);

	if (!target) {
		const dirsChanged = place(data, 'dir', dirIds, ROOT_ID, list => list.length);
		const remotesChanged = place(data, 'remote', remoteIds, ROOT_ID, list => list.length);
		return dirsChanged || remotesChanged;
	}

	const parentId = findParentDirId(data, target);
	// deleted in the meantime
	if (parentId === undefined) return false;

	if (target.kind === 'remote') {
		if (remoteIds.includes(target.id) || isInside(data, parentId, dirIds)) return false;
		// folders stay above the remotes: the nearest place is below the last folder
		const dirsChanged = place(data, 'dir', dirIds, parentId, list => list.length);
		const remotesChanged = place(data, 'remote', remoteIds, parentId,
			list => list.indexOf(target.id) + (position === 'after' ? 1 : 0));
		return dirsChanged || remotesChanged;
	}

	// remotes cannot be arranged among folders
	if (position === 'inside' || remoteIds.length) {
		return moveEntriesToFolder(data, sources, target.id);
	}
	if (isInside(data, target.id, dirIds)) return false;
	if (position === 'insideStart') {
		return place(data, 'dir', dirIds, target.id, () => 0);
	}
	return place(data, 'dir', dirIds, parentId,
		list => list.indexOf(target.id) + (position === 'after' ? 1 : 0));
}

/**
 * Move entries to the end of a folder. Those that are directly in it already stay in place.
 * @returns false if nothing changed
 */
export function moveEntriesToFolder(data: FolderData, sources: readonly Entry[], dirId: string): boolean {
	const dir = data.directories.get(dirId);
	if (!dir) return false;
	const { dirIds, remoteIds } = getTopmostIds(data, sources);
	if (isInside(data, dirId, dirIds)) return false;

	const dirsChanged = place(data, 'dir', dirIds.filter(id => !dir.dirIds.includes(id)),
		dirId, list => list.length);
	const remotesChanged = place(data, 'remote', remoteIds.filter(id => !dir.remoteIds.includes(id)),
		dirId, list => list.length);
	return dirsChanged || remotesChanged;
}

/**
 * Move each entry one place up or down among its siblings of the same kind. Entries never
 * pass each other: one that is stopped by the edge also stops the entry next to it.
 * @returns false if nothing changed
 */
export function shiftEntries(data: FolderData, sources: readonly Entry[], direction: 'up' | 'down'): boolean {
	const { dirIds, remoteIds } = getTopmostIds(data, sources);
	const moving = { dir: new Set(dirIds), remote: new Set(remoteIds) };
	const step = direction === 'up' ? -1 : 1;
	let changed = false;
	for (const dir of data.directories.values()) {
		for (const kind of ['dir', 'remote'] as const) {
			const list = getList(dir, kind);
			// start at the edge that the entries move to
			for (let n = 1; n < list.length; ++n) {
				const from = direction === 'up' ? n : list.length - 1 - n;
				const to = from + step;
				if (moving[kind].has(list[from]) && !moving[kind].has(list[to])) {
					[list[from], list[to]] = [list[to], list[from]];
					changed = true;
				}
			}
		}
	}
	return changed;
}

/**
 * @returns The folders, in the order of the tree, that the entries can be moved to
 */
export function getMoveDestinations(data: FolderData, sources: readonly Entry[]): MoveDestination[] {
	const { dirIds, remoteIds } = getTopmostIds(data, sources);
	const ret: MoveDestination[] = [];
	if (!dirIds.length && !remoteIds.length) return ret;

	const visit = (dirId: string, path: readonly string[]) => {
		const dir = data.directories.get(dirId);
		// a moved folder cannot be moved into itself or its descendants
		if (!dir || dirIds.includes(dirId)) return;
		const hasAll = dirIds.every(id => dir.dirIds.includes(id)) &&
			remoteIds.every(id => dir.remoteIds.includes(id));
		if (!hasAll) {
			ret.push({ dirId, path });
		}
		for (const childId of dir.dirIds) {
			visit(childId, [...path, data.directories.get(childId)?.label ?? ""]);
		}
	};
	visit(ROOT_ID, []);
	return ret;
}

function getList(dir: FolderLists, kind: Entry['kind']): string[] {
	return kind === 'dir' ? dir.dirIds : dir.remoteIds;
}

/**
 * Get the entries to move in the order of the tree. Leaves out those that no longer exist,
 * and those that move along with a folder above them.
 */
function getTopmostIds(data: FolderData, sources: readonly Entry[]): { dirIds: string[], remoteIds: string[] } {
	const isSource = (kind: Entry['kind'], id: string) => sources.some(v => isSameEntry(v, { kind, id }));
	const dirIds: string[] = [];
	const remoteIds: string[] = [];
	const visit = (dirId: string) => {
		const dir = data.directories.get(dirId);
		if (!dir) return;
		for (const id of dir.dirIds) {
			if (isSource('dir', id)) {
				dirIds.push(id);
			} else {
				visit(id);
			}
		}
		remoteIds.push(...dir.remoteIds.filter(id => isSource('remote', id)));
	};
	visit(ROOT_ID);
	return { dirIds, remoteIds };
}

/**
 * @returns whether the folder is one of the given folders, or below one of them
 */
function isInside(data: FolderData, dirId: string, dirIds: readonly string[]): boolean {
	for (let id: string | undefined = dirId; id !== undefined; id = findParentDirId(data, { kind: 'dir', id })) {
		if (dirIds.includes(id)) return true;
	}
	return false;
}

/**
 * Put entries of one kind next to each other into a folder.
 * @param getIndex Gets the position in the list, which no longer has the moved entries.
 * @returns false if nothing changed
 */
function place(
	data: FolderData,
	kind: Entry['kind'],
	ids: readonly string[],
	dirId: string,
	getIndex: (list: readonly string[]) => number
): boolean {
	const targetList = getList(data.directories.get(dirId)!, kind);
	const before = [...targetList];
	for (const dir of data.directories.values()) {
		const list = getList(dir, kind);
		for (let i = list.length - 1; i >= 0; --i) {
			if (ids.includes(list[i])) {
				list.splice(i, 1);
			}
		}
	}
	targetList.splice(getIndex(targetList), 0, ...ids);
	// an entry from another folder makes the list longer
	return targetList.length !== before.length || targetList.some((id, i) => id !== before[i]);
}
