import * as vscode from 'vscode';
import * as tm from './transport/meta';
import { extContext, dataStor } from './extension';
import { encodeToBase36 } from './baseCoder';

export const RECENT_CONN_KEY = "recentConnDetails";
export const CONNMGR_DATA_GENID_KEY = "connectionDataGenId";

const CONNDATA_FILENAME = "remotes.json";

// internal data versioning
const CONNMGR_DATA_VERSION_KEY = "version";
const CURR_CONNMGR_DATA_VERSION = 3;
// version that we support upgrading from
const MINIMUM_SUPPORTED_VERSION = 2;

const labelRe = /^[\w\-\. ]+$/;
const tokenRe = /^[\w\-]+$/;

// vscode's file accessor for extension
const wsfs = vscode.workspace.fs;

// caching for getConnData
let currGenId: number = -1;
let connDataFilePath: vscode.Uri | undefined;
let currConnData: ContainerInfo | undefined;

// tail of the queue of loads and saves: see runExclusive
let connDataQueue: Promise<unknown> = Promise.resolve();

export class RemoteInfo {
	public readonly displayLabel: string;
	// description is for display in remote selector
	// it consists of "protocol+addr spec", without label or token
	public readonly description: string;
	// resource label is for display in the status bar
	public readonly resourceLabel: string;
	// fullAuthority is for passing around to "vscode-remote://"
	public readonly fullAuthority: string;
	// address is for user input. It is "transportMethod+authorityPart"
	public readonly address: string;

	constructor(
		public readonly transport: tm.TransportMethod,
		public readonly transportinfo: tm.TransportInfo,
		public readonly label?: string,
		public readonly connectionToken?: string
	) {
		// "jra"+transport method+encoded(authorityPart)+connection token+label
		const fullAuthComp: string[] = ["jra", transport];
		// transport method+authorityPart+connection token
		const addressComp: string[] = [transport];

		addressComp.push(transportinfo.authorityPart);
		fullAuthComp.push(encodeToBase36(transportinfo.authorityPart));

		if (connectionToken !== undefined) {
			RemoteInfo.checkTokenValid(connectionToken);
			fullAuthComp.push(connectionToken);
			addressComp.push(connectionToken);
		} else {
			// empty string connection token for fullAuthority only (not address)
			fullAuthComp.push("");
		}

		// authorityPart only if unlabelled
		this.resourceLabel = transportinfo.authorityPart
		// transport method+authorityPart
		this.description = this.displayLabel =
			[transport, transportinfo.authorityPart].join("+");
		if (label) {
			RemoteInfo.checkLabelValid(label);
			fullAuthComp.push(label);
			this.resourceLabel = this.displayLabel = label;
		}

		this.fullAuthority = fullAuthComp.join("+");
		this.address = addressComp.join("+");
	}

	toJSON() {
		return {
			transport: this.transport,
			transportinfo: this.transportinfo,
			label: this.label,
			connectionToken: this.connectionToken
		}
	}

	static checkLabelValid(label: string | undefined) {
		if (label === undefined) return;
		if (!label.length) {
			throw new Error("Label is empty");
		}
		if (!labelRe.test(label)) {
			throw new Error("Invalid label. Label must consist of \
				alphanumerical, space, dash, or dot characters only")
		}
	}

	static checkTokenValid(token: string | undefined) {
		if (token === undefined) return;
		if (!token.length) {
			throw new Error("Token is empty");
		}
		if (!tokenRe.test(token)) {
			throw new Error("Invalid token. Tokens can only consist of \
				alphanumerical or dash characters only")
		}
	}

	static fromJSON(obj: any): RemoteInfo {
		let transportinfo: tm.TransportInfo;
		switch (obj.transport) {
			case tm.TransportMethod.TCP:
				transportinfo = tm.TcpTransportInfo.fromJSON(obj.transportinfo);
				break;
			case tm.TransportMethod.UDS:
				transportinfo = tm.UdsTransportInfo.fromJSON(obj.transportinfo);
				break;
			case tm.TransportMethod.PIPE:
				transportinfo = tm.PipeTransportInfo.fromJSON(obj.transportinfo);
				break;
			default:
				throw new Error("Transport method is not supported");
		}
		return new RemoteInfo(obj.transport, transportinfo, obj.label, obj.connectionToken);
	}
}

export class DirectoryInfo {
	public dirIds: string[] = [];
	public remoteIds: string[] = [];

	constructor(
		public label: string,
		dirIds: string[] | undefined = undefined,
		remoteIds: string[] | undefined = undefined
	) {
		if (Array.isArray(dirIds)) {
			this.dirIds = dirIds;
		}
		if (Array.isArray(remoteIds)) {
			this.remoteIds = remoteIds;
		}
	}

	static fromJSON(obj: any): DirectoryInfo {
		return new DirectoryInfo(obj.label, obj.dirIds, obj.remoteIds);
	}

	toJSON() {
		return {
			label: this.label,
			dirIds: this.dirIds,
			remoteIds: this.remoteIds
		}
	}

	get displayLabel(): string {
		// for interface consistency with RemoteInfo
		return this.label;
	}
}

export class ContainerInfo {
	public directories = new Map<string, DirectoryInfo>();
	public remotes = new Map<string, RemoteInfo>();

	static fromJSON(obj: any): ContainerInfo {
		const ret = new ContainerInfo();
		Object.entries(obj.directories).forEach(v => {
			ret.directories.set(v[0], DirectoryInfo.fromJSON(v[1]));
		});
		Object.entries(obj.remotes).forEach(v => {
			ret.remotes.set(v[0], RemoteInfo.fromJSON(v[1]));
		});
		return ret;
	}

	toJSON(): any {
		return {
			"directories": Object.fromEntries(this.directories),
			"remotes": Object.fromEntries(this.remotes)
		}
	}
}

/**
 * Manage storage of connection data in globalStoragePath/remotes.json
 */
function populateConnDataFilePath() {
	if (!connDataFilePath) {
		connDataFilePath = vscode.Uri.joinPath(extContext.globalStorageUri, CONNDATA_FILENAME);
	}
}

/**
 * @returns content of the file, or undefined if there is no file yet
 */
async function readConnDataRaw(): Promise<string | undefined> {
	populateConnDataFilePath();
	try {
		return new TextDecoder().decode(await wsfs.readFile(connDataFilePath!));
	} catch (err) {
		// any other error does not mean that there is no data
		if (err instanceof vscode.FileSystemError && err.code === 'FileNotFound') {
			return undefined;
		}
		throw err;
	}
}

async function writeConnData(connData: ContainerInfo): Promise<any> {
	populateConnDataFilePath();
	const rawData = new TextEncoder().encode(JSON.stringify(connData));
	await wsfs.writeFile(connDataFilePath!, rawData);
}

/**
 * Run the loads and saves of this window one at a time, so that they never see
 * each other's intermediate state.
 */
function runExclusive<T>(task: () => Promise<T>): Promise<T> {
	const ret = connDataQueue.then(task);
	connDataQueue = ret.catch(() => { });
	return ret;
}

/**
 * Save the data, then tell the other windows about it. Only saved data is cached.
 */
async function updateConnData(connData: ContainerInfo) {
	currConnData = undefined;
	try {
		await writeConnData(connData);
	} catch (err) {
		throw new Error(`Cannot save the remote list: ${err.message}`);
	}
	currConnData = connData;
	// other windows reload when this changes: the file must be complete by now
	currGenId = (dataStor.get<number>(CONNMGR_DATA_GENID_KEY, 0) + 1) % 0xFFFF;
	await dataStor.update(CONNMGR_DATA_GENID_KEY, currGenId);
}

/**
 * Fix the folder structure, so that every entry is reachable from root exactly once.
 * Nothing but broken references is dropped: orphaned entries are appended to root.
 * @param obj parsed content of the data file. It is not modified.
 */
export function repairConnData(obj: any): { data: any, repaired: boolean } {
	const isObject = (v: any) => typeof v === 'object' && v !== null && !Array.isArray(v);
	if (!isObject(obj) || !isObject(obj.directories ?? {}) || !isObject(obj.remotes ?? {})) {
		throw new Error("Unexpected data structure");
	}

	let repaired = false;
	const remotes = new Map<string, any>(Object.entries(obj.remotes ?? {}));
	const directories = new Map<string, { label: any, dirIds: any[], remoteIds: any[] }>();
	const toArray = (v: any): any[] => {
		if (Array.isArray(v)) return v;
		repaired = true;
		return [];
	};
	for (const [id, dir] of Object.entries<any>(obj.directories ?? {})) {
		if (isObject(dir)) {
			directories.set(id, {
				label: dir.label,
				dirIds: toArray(dir.dirIds),
				remoteIds: toArray(dir.remoteIds)
			});
		} else {
			repaired = true;
		}
	}
	if (!directories.has("root")) {
		directories.set("root", { label: "root", dirIds: [], remoteIds: [] });
		repaired = true;
	}

	// root counts as seen from the start, hence it can never be a child
	const seenDirs = new Set<string>(["root"]);
	const seenRemotes = new Set<string>();
	const filterIds = (ids: any[], known: Map<string, any>, seen: Set<string>) => ids.filter(id => {
		if (!known.has(id) || seen.has(id)) {
			repaired = true;
			return false;
		}
		seen.add(id);
		return true;
	});
	// breadth first: the occurrence nearest to the top is the one to keep
	const visit = (startId: string) => {
		const queue = [startId];
		for (const id of queue) {
			const dir = directories.get(id)!;
			dir.dirIds = filterIds(dir.dirIds, directories, seenDirs);
			dir.remoteIds = filterIds(dir.remoteIds, remotes, seenRemotes);
			queue.push(...dir.dirIds);
		}
	};
	visit("root");

	const root = directories.get("root")!;
	const orphansBelow = (dirId: string) => {
		const ret = new Set<string>();
		const queue = [dirId];
		for (const id of queue) {
			for (const child of directories.get(id)!.dirIds) {
				if (directories.has(child) && !seenDirs.has(child) && !ret.has(child)) {
					ret.add(child);
					queue.push(child);
				}
			}
		}
		return ret;
	};
	for (const dirId of directories.keys()) {
		if (seenDirs.has(dirId)) continue;
		// find the top of this subtree. Folders in a cycle are below each other:
		// any one of them will do.
		let topId = dirId;
		for (const otherId of directories.keys()) {
			if (!seenDirs.has(otherId) && orphansBelow(otherId).has(topId) && !orphansBelow(topId).has(otherId)) {
				topId = otherId;
			}
		}
		root.dirIds.push(topId);
		seenDirs.add(topId);
		visit(topId);
		repaired = true;
	}
	for (const remoteId of remotes.keys()) {
		if (!seenRemotes.has(remoteId)) {
			root.remoteIds.push(remoteId);
			repaired = true;
		}
	}

	return {
		data: {
			directories: Object.fromEntries(directories),
			remotes: Object.fromEntries(remotes)
		},
		repaired
	};
}

/**
 * Read the file into the cache. On failure, the file is left untouched.
 */
async function loadConnData(): Promise<ContainerInfo> {
	populateConnDataFilePath();
	const dataVer = dataStor.get<number>(CONNMGR_DATA_VERSION_KEY, CURR_CONNMGR_DATA_VERSION);

	let connData: ContainerInfo;
	let needsSave: boolean;
	let gsGenId: number;
	try {
		if (dataVer < MINIMUM_SUPPORTED_VERSION || dataVer > CURR_CONNMGR_DATA_VERSION) {
			throw new Error(`Data version ${dataVer} is unsupported`);
		}

		let strData: string | undefined;
		do {
			// read again if another window saved in the meantime
			gsGenId = dataStor.get<number>(CONNMGR_DATA_GENID_KEY, 0);
			strData = await readConnDataRaw();
		} while (gsGenId !== dataStor.get<number>(CONNMGR_DATA_GENID_KEY, 0));

		const jsonData = strData === undefined ? {} : JSON.parse(strData);
		const upgraded = dataVer === 2 && connDataUpgrade2(jsonData);
		const { data, repaired } = repairConnData(jsonData);
		connData = ContainerInfo.fromJSON(data);
		needsSave = upgraded || repaired;
	} catch (err) {
		throw new Error(`Cannot load the remote list from '${connDataFilePath!.fsPath}': ${err.message}`);
	}

	if (needsSave) {
		await updateConnData(connData);
	} else {
		currConnData = connData;
		currGenId = gsGenId;
	}
	if (dataVer !== CURR_CONNMGR_DATA_VERSION) {
		// only now that the converted data is safely stored
		await dataStor.update(CONNMGR_DATA_VERSION_KEY, CURR_CONNMGR_DATA_VERSION);
	}
	return connData;
}

/**
 * Get the data for reading. Use modifyConnData to change it.
 */
export function getConnData(): Promise<ContainerInfo> {
	return runExclusive(async () => {
		const gsGenId = dataStor.get<number>(CONNMGR_DATA_GENID_KEY, 0);
		if (currConnData === undefined || gsGenId !== currGenId) {
			return await loadConnData();
		}
		return currConnData;
	});
}

/**
 * Change the data and save it.
 * @param mutate Applies the change to the data, which is freshly read from the file.
 * It is synchronous so that nothing can come in between. Returns false if there is
 * nothing to change, or throws to refuse the change: nothing is saved then.
 */
export function modifyConnData(mutate: (connData: ContainerInfo) => boolean): Promise<void> {
	return runExclusive(async () => {
		const connData = await loadConnData();
		// do not cache a change that is not saved
		currConnData = undefined;
		if (mutate(connData)) {
			await updateConnData(connData);
		} else {
			currConnData = connData;
		}
	});
}

/**
 * @returns IDs of the given folder and all the folders below it
 */
export function getDirIdsRecursive(connData: ContainerInfo, dirId: string): Set<string> {
	const ret = new Set<string>([dirId]);
	// a Set iterates over the items added meanwhile, and ignores duplicates
	for (const id of ret) {
		connData.directories.get(id)?.dirIds.forEach(v => ret.add(v));
	}
	return ret;
}

/**
 * @returns false if the remote does not exist
 */
export function deleteRemote(connData: ContainerInfo, remoteId: string): boolean {
	if (!connData.remotes.delete(remoteId)) return false;
	for (const dirInfo of connData.directories.values()) {
		dirInfo.remoteIds = dirInfo.remoteIds.filter(v => v !== remoteId);
	}
	return true;
}

/**
 * Delete a folder and everything in it.
 * @returns false if the folder does not exist
 */
export function deleteDirectory(connData: ContainerInfo, dirId: string): boolean {
	if (!connData.directories.has(dirId)) return false;
	for (const id of getDirIdsRecursive(connData, dirId)) {
		connData.directories.get(id)?.remoteIds.forEach(v => connData.remotes.delete(v));
		connData.directories.delete(id);
	}
	for (const dirInfo of connData.directories.values()) {
		dirInfo.dirIds = dirInfo.dirIds.filter(v => v !== dirId);
	}
	return true;
}

export function genId(kind: "dir" | "remote", contInfo: ContainerInfo): string {
	const mapData: Map<string, any> = kind === "remote" ? contInfo.remotes : contInfo.directories;
	while (true) {
		let newId = kind.charAt(0);
		const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
		for (let i = 0; i < 12; ++i) {
			newId += characters.charAt(Math.random() * characters.length);
		}

		if (!mapData.has(newId)) {
			return newId;
		}
	}
}

/**
 * Check whether the stored data is of a version that this extension can use. An
 * older supported version is converted when the data is loaded.
 */
export async function checkConnDataVersion() {
	const dataVer = dataStor.get<number>(CONNMGR_DATA_VERSION_KEY);
	if (dataVer === undefined) {
		// initialize with a new blank settings instead
		await dataStor.update(CONNMGR_DATA_VERSION_KEY, CURR_CONNMGR_DATA_VERSION);
		return;
	}

	if (dataVer > CURR_CONNMGR_DATA_VERSION) {
		throw new Error(`Stored data version ${dataVer} is unsupported: ` +
			"it came from a newer version of this app.");
	}

	if (dataVer < MINIMUM_SUPPORTED_VERSION) {
		const rs = await vscode.window.showWarningMessage(
			"Data version is too old. " +
			"Click 'Yes' to reset data or 'No' to stop loading this extension.",
			"Yes", "No");
		if (rs === 'Yes') {
			try {
				// repairing nothing gives an empty root
				await updateConnData(ContainerInfo.fromJSON(repairConnData({}).data));
				await dataStor.update(CONNMGR_DATA_VERSION_KEY, CURR_CONNMGR_DATA_VERSION);
			} catch (err) {
				vscode.window.showErrorMessage(err.message);
			}
			return;
		} else {
			vscode.window.showInformationMessage(
				"Older version of this app can be used to upgrade to supported version. " +
				"See documentation or release notes for more details.");
			throw new Error("Data version is too old.");
		}
	}

	if (dataVer === 2) {
		// more straightfoward to just remove the recent connection entry
		await dataStor.update(RECENT_CONN_KEY, undefined);
	}
}

/**
 * Convert parsed data from version 2 to 3 in place.
 * @returns whether anything was converted
 */
function connDataUpgrade2(jsonData: any): boolean {
	console.warn("Upgrading data version 2 to 3 ...");
	const remotes = (jsonData?.remotes ?? {}) as { [index: string]: any };
	let converted = false;
	for (const remoteId in remotes) {
		const remoteObj = remotes[remoteId];
		// already converted, but the new version number could not be stored
		if (remoteObj.transport !== undefined) continue;
		// old version always uses TCP
		remotes[remoteId] = {
			"transport": "tcp",
			"transportinfo": {
				"host": remoteObj.host,
				"port": remoteObj.port,
			},
			"label": remoteObj.label,
			"connectionToken": remoteObj.connectionToken
		}
		converted = true;
	}
	return converted;
}
