import type { NewLogEntry, RelayCommand, RelayDevice } from './model.js';

export type Unsubscribe = () => void;
export type Failure = (error: unknown) => void;

/** What a host announces about itself (the store adds the heartbeat time). */
export type DeviceRecord = Omit<RelayDevice, 'lastSeen'> & {
	/** Groups the agents of one computer. */
	machineId?: string;
	/** The model new sessions run on. */
	model?: string;
	/** The longest prompt the device takes; also says it lets another device refuse an approval. */
	maxPrompt?: number;
	/** The account's limits as JSON (see usage.ts), for the other devices' screens. */
	usage?: string;
	/** The GitHub account of the computer, or why it has none (see github.ts). */
	github?: string;
};

/** The device was taken off the list by another device of the account. */
export class DeviceRemoved extends Error {
	constructor() {
		super('This device was removed from the account.');
	}
}

/** The host's part of the relay's storage. */
export interface RelayStore {
	/** Lists the device and stamps the heartbeat. Throws DeviceRemoved when the person removed it. */
	announce(device: DeviceRecord): Promise<void>;
	removeDevice(deviceId: string): Promise<void>;
	watchCommands(deviceId: string, onChange: (commands: RelayCommand[], invalid: string[]) => void, onError: Failure): Promise<Unsubscribe>;
	updateCommand(deviceId: string, id: string, patch: Partial<Pick<RelayCommand, 'status' | 'error' | 'resultSessionId'>>): Promise<void>;
	upsertSession(deviceId: string, info: { id: string; title?: string; uid?: string }): Promise<void>;
	appendLog(deviceId: string, sessionId: string, entries: NewLogEntry[]): Promise<void>;
}
