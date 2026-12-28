import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { controlFile, type ControlFile } from './store.js';

/** How long a question to the device may take: `status` must end also when the device hangs. */
const READ_MS = 60_000;

/**
 * Without a time limit unless `limitMs` is given: `fetch` gives up after 5 minutes, and a download such as Ollama's takes
 * longer on a slow connection.
 */
function send({ port, token }: ControlFile, method: string, path: string, body: unknown, limitMs?: number): Promise<{ status: number; text: string }> {
	return new Promise((done, refuse) => {
		const text = body === undefined ? undefined : JSON.stringify(body);
		const call = request(
			{
				host: '127.0.0.1',
				port,
				method,
				path: `/device/v1${path}`,
				...(limitMs ? { signal: AbortSignal.timeout(limitMs) } : {}),
				headers: { authorization: `Bearer ${token}`, ...(text === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }) },
			},
			(response) => {
				const parts: Buffer[] = [];
				response.on('data', (part: Buffer) => parts.push(part));
				response.on('error', refuse);
				response.on('end', () => done({ status: response.statusCode ?? 0, text: Buffer.concat(parts).toString('utf8') }));
			},
		);
		call.on('error', refuse);
		call.end(text);
	});
}

/** Calls the running device from the command line. */
export class DeviceClient {
	constructor(
		private readonly home: string,
		private readonly readMs = READ_MS,
	) {}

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
		const { status, text } = await send(control, method, path, body, method === 'GET' ? this.readMs : undefined).catch((error: { code?: string; name?: string }) => {
			if (error.name === 'AbortError' || error.name === 'TimeoutError') throw new Error('The device does not answer. Restart it with: waw-code-device stop, then waw-code-device start');
			throw new Error(error.code === 'ECONNREFUSED' ? stopped : 'The connection to the device was lost. See: waw-code-device status');
		});
		const answer = text ? (JSON.parse(text) as { error?: string }) : undefined;
		if (status < 200 || status > 299) throw new Error(answer?.error ?? `The device answered ${status}.`);
		return answer as T;
	}
}
