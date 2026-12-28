import { readFile } from 'node:fs/promises';
import { controlFile, type ControlFile } from './store.js';

/** Calls the running device from the command line. */
export class DeviceClient {
	constructor(private readonly home: string) {}

	private async control(): Promise<ControlFile | undefined> {
		try {
			return JSON.parse(await readFile(controlFile(this.home), 'utf8')) as ControlFile;
		} catch (error) {
			if ((error as { code?: string }).code === 'EACCES') throw new Error('This device runs as a service: use sudo.');
			return undefined;
		}
	}

	async running(): Promise<boolean> {
		const control = await this.control();
		if (!control) return false;
		try {
			const response = await fetch(`http://127.0.0.1:${control.port}/device/v1/state`, { headers: { authorization: `Bearer ${control.token}` }, signal: AbortSignal.timeout(5000) });
			await response.body?.cancel();
			return response.ok;
		} catch {
			return false;
		}
	}

	/** The process of the device and its version, which may be older than this command. */
	async process(): Promise<{ pid: number; version: string } | undefined> {
		const control = await this.control();
		return control && { pid: control.pid, version: control.version };
	}

	async call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
		const control = await this.control();
		const stopped = 'The device does not run. Start it with: waw-code-device start';
		if (!control) throw new Error(stopped);
		let response: Response;
		try {
			response = await fetch(`http://127.0.0.1:${control.port}/device/v1${path}`, {
				method,
				headers: { authorization: `Bearer ${control.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
		} catch {
			throw new Error(stopped);
		}
		const text = await response.text();
		const answer = text ? (JSON.parse(text) as { error?: string }) : undefined;
		if (!response.ok) throw new Error(answer?.error ?? `The device answered ${response.status}.`);
		return answer as T;
	}
}
