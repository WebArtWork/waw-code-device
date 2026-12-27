import { join } from 'node:path';
import { readJson, writeJson } from '../store.js';

/** Which conversation of the CLI belongs to which session, in <account>/threads.json. */
export class Threads<T> {
	private loading?: Promise<Record<string, T>>;
	private saving: Promise<void> = Promise.resolve();

	constructor(private readonly folder: string) {}

	/** Turns that start together share one map, or the later save would drop the other's conversation. */
	private all(): Promise<Record<string, T>> {
		this.loading ??= readJson<Record<string, T>>(this.file, {}).catch((error: unknown) => {
			this.loading = undefined;
			throw error;
		});
		return this.loading;
	}

	private get file(): string {
		return join(this.folder, 'threads.json');
	}

	async get(sessionId: string): Promise<T | undefined> {
		return (await this.all())[sessionId];
	}

	async set(sessionId: string, thread: T): Promise<void> {
		(await this.all())[sessionId] = thread;
		await this.save();
	}

	async delete(sessionId: string): Promise<void> {
		delete (await this.all())[sessionId];
		await this.save();
	}

	private save(): Promise<void> {
		this.saving = this.saving.catch(() => undefined).then(async () => writeJson(this.file, await this.all()));
		return this.saving;
	}
}
