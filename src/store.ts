import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name: string; version: string };

export const PACKAGE_NAME = PACKAGE.name;
export const VERSION = PACKAGE.version;

/** Where the Linux service keeps its data; a device started by a person uses their home folder. */
export const SERVICE_HOME = '/var/lib/waw-code-device';
export const SERVICE_WORKSPACES = '/srv/waw-code';
export const CONTROL_PORT = 53200;

/** The data folder: WAW_CODE_DEVICE_HOME, else the service's when it is set up here, else ~/.waw-code-device. */
export function deviceHome(env: NodeJS.ProcessEnv = process.env): string {
	if (env['WAW_CODE_DEVICE_HOME']) return resolve(env['WAW_CODE_DEVICE_HOME']);
	if (process.platform === 'linux' && existsSync(SERVICE_HOME)) return SERVICE_HOME;
	return join(homedir(), '.waw-code-device');
}

export async function readJson<T>(file: string, fallback: T): Promise<T> {
	try {
		return JSON.parse(await readFile(file, 'utf8')) as T;
	} catch (error) {
		// A missing file is a first run. A damaged or unreadable one must not be replaced by an empty one.
		if ((error as { code?: string }).code === 'ENOENT') return fallback;
		throw new Error(`Cannot read ${file}: ${(error as Error).message}`);
	}
}

/** Writes through a temporary file, readable by this user only. */
export async function writeJson(file: string, value: unknown): Promise<void> {
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(value, null, '\t')}\n`, { mode: 0o600 });
		for (let attempt = 0; ; attempt++) {
			try {
				await rename(temporary, file);
				break;
			} catch (error) {
				// Windows refuses while another program reads the file: wait and try again.
				if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as { code?: string }).code ?? '')) throw error;
				await new Promise((done) => setTimeout(done, 10 + attempt * 10));
			}
		}
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
	try {
		chmodSync(file, 0o600);
	} catch {
		// Windows has no such modes; the user's profile folder is private there.
	}
}

export type AccountKind = 'codex' | 'claude' | 'grok';

export interface AccountRecord {
	id: string;
	kind: AccountKind;
	name: string;
	port: number;
	/** The API token of this account's agent; it stays on this device. */
	token: string;
	/** Who signed in last, to notice another account in the same place. */
	email?: string;
}

export interface DeviceConfig {
	id: string;
	name: string;
	/** Other devices of the same Google account may answer approvals. Off by default. */
	allowRemoteApprovals: boolean;
	/** Agents work in the sessions of projects without asking. Off by default; `link` asks. */
	autoApprove: boolean;
	/** The folder projects live in; every account works on the same files. */
	workspaces: string;
	accounts: AccountRecord[];
	/** The notes the installed local models were last brought up to date with. */
	notesCommit?: string;
}

/** What a client on this computer needs to call the running device. */
export interface ControlFile {
	port: number;
	token: string;
	pid: number;
	version: string;
}

export const controlFile = (home: string) => join(home, 'control.json');
export const configFile = (home: string) => join(home, 'device.json');
export const newToken = () => randomBytes(32).toString('base64url');
