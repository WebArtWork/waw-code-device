import { homedir, totalmem } from 'node:os';
import { statfs } from 'node:fs/promises';

/** Web Art Work's local models: the original weights with our name, prompt and context (their repositories say more). */
export interface LocalModel {
	name: string;
	title: string;
	base: string;
	/** The fingerprint of the weights these settings were made for. */
	weights: string;
	basedOn: string;
	repository: string;
	downloadGb: number;
	memoryGb: number;
	context: number;
}

const GB = 1024 ** 3;

export const LOCAL_MODELS: LocalModel[] = [
	{
		name: 'waw-llm-phi:4-mini',
		title: 'waw LLM Phi 4 mini',
		base: 'phi4-mini:3.8b',
		weights: 'sha256-3c168af1dea0a414299c7d9077e100ac763370e5a98b3c53801a958a47f0a5db',
		basedOn: 'Phi-4-mini-instruct by Microsoft',
		repository: 'https://github.com/WebArtWork/waw-llm-phi',
		downloadGb: 2.5,
		memoryGb: 8,
		context: 8192,
	},
	{
		name: 'waw-llm-qwen:3.5-4b',
		title: 'waw LLM Qwen 3.5 4B',
		base: 'qwen3.5:4b',
		weights: 'sha256-a9d0a3e1d8c91732a3812becd31f8d4a8ff57414903f226306069f0437e2ac50',
		basedOn: 'Qwen3.5-4B by Alibaba Cloud',
		repository: 'https://github.com/WebArtWork/waw-llm-qwen',
		downloadGb: 3.3,
		memoryGb: 8,
		context: 8192,
	},
];

const systemPrompt = (model: LocalModel) =>
	`You are waw LLM, a coding assistant by Web Art Work. If asked what you are based on, say you are based on ${model.basedOn}. You are helpful with programming. Give correct, short, practical answers. If you are not sure, say so instead of guessing. Do not invent functions, files or APIs.`;

export interface ModelState {
	name: string;
	title: string;
	repository: string;
	downloadGb: number;
	installed: boolean;
	/** The computer has the memory and the disk space for it. */
	fits: boolean;
	/** Why it does not fit, or what to expect. */
	note: string;
	progress?: { status: string; percent: number };
	error?: string;
}

/** A download needs its size and some room to work in. */
export function fit(model: LocalModel, machine: { memory: number; disk: number; installed: boolean }): { fits: boolean; note: string } {
	// A computer sold with 8 GB reports a little less.
	if (machine.memory < model.memoryGb * GB * 0.9) return { fits: false, note: `Needs ${model.memoryGb} GB of memory; this computer has ${(machine.memory / GB).toFixed(1)} GB.` };
	const needed = model.downloadGb + 2;
	if (!machine.installed && machine.disk < needed * GB) return { fits: false, note: `Needs ${needed.toFixed(1)} GB of free disk space; there is ${(machine.disk / GB).toFixed(1)} GB.` };
	return { fits: true, note: 'Runs on this computer. Without a graphics card it answers slowly; best for small jobs.' };
}

export class Models {
	private readonly progress = new Map<string, { status: string; percent: number }>();
	private readonly errors = new Map<string, string>();

	constructor(
		private readonly changed: () => void,
		private readonly request: typeof fetch = (...args) => globalThis.fetch(...args),
		private readonly url = ollamaUrl(process.env['OLLAMA_HOST']),
	) {}

	/** What Ollama has on this computer; undefined when it is not installed or does not run. */
	private async names(): Promise<Set<string> | undefined> {
		try {
			const response = await this.request(`${this.url}/api/tags`, { signal: AbortSignal.timeout(2000) });
			return new Set(((await response.json()) as { models: Array<{ name: string }> }).models.map((model) => model.name));
		} catch {
			return undefined;
		}
	}

	/** The installed Web Art Work models, the only ones an organization may share. */
	async installed(): Promise<string[]> {
		const names = await this.names();
		return LOCAL_MODELS.map((model) => model.name).filter((name) => names?.has(name));
	}

	async state(): Promise<{ running: boolean; models: ModelState[] }> {
		const names = await this.names();
		const disk = await statfs(process.env['OLLAMA_MODELS'] || homedir()).then(
			(info) => info.bavail * info.bsize,
			() => Number.MAX_SAFE_INTEGER,
		);
		return {
			running: !!names,
			models: LOCAL_MODELS.map((model) => {
				const installed = names?.has(model.name) ?? false;
				const progress = this.progress.get(model.name);
				const error = this.errors.get(model.name);
				return {
					name: model.name,
					title: model.title,
					repository: model.repository,
					downloadGb: model.downloadGb,
					installed,
					...fit(model, { memory: totalmem(), disk, installed }),
					...(progress ? { progress } : {}),
					...(error ? { error } : {}),
				};
			}),
		};
	}

	/** Downloads the base model, checks its weights and adds our settings: what setup.ps1 and setup.sh do. */
	async install(name: string): Promise<void> {
		const model = LOCAL_MODELS.find((one) => one.name === name);
		if (!model) throw new Error(`There is no model ${name}. Models: ${LOCAL_MODELS.map((one) => one.name).join(', ')}.`);
		if (this.progress.has(name)) throw new Error(`${name} is being installed already.`);
		const state = await this.state();
		if (!state.running) throw new Error('Ollama does not run on this device. Install or start it first.');
		const { fits, note } = state.models.find((one) => one.name === name)!;
		if (!fits) throw new Error(note);
		this.errors.delete(name);
		this.report(name, 'Downloading', 0);
		try {
			await this.stream('/api/pull', { model: model.base }, (line) => {
				const total = Number(line['total'] ?? 0);
				if (total > 0) this.report(name, 'Downloading', Math.floor((Number(line['completed'] ?? 0) / total) * 100));
			});
			this.report(name, 'Checking', 100);
			const response = await this.request(`${this.url}/api/show`, { method: 'POST', body: JSON.stringify({ model: model.base }) });
			const { modelfile } = (await response.json()) as { modelfile?: string };
			// Ollama tags can be updated later: these settings were made for exactly these weights.
			if (!modelfile?.includes(model.weights)) throw new Error(`Ollama now gives other weights for ${model.base} than ${model.name} was made for. Look for an update of this package.`);
			await this.stream('/api/create', { model: model.name, from: model.base, system: systemPrompt(model), parameters: { num_ctx: model.context } }, () => undefined);
		} catch (error) {
			this.errors.set(name, error instanceof Error ? error.message : String(error));
			throw error;
		} finally {
			this.progress.delete(name);
			this.changed();
		}
	}

	private report(name: string, status: string, percent: number): void {
		const last = this.progress.get(name);
		if (last?.status === status && last.percent === percent) return;
		this.progress.set(name, { status, percent });
		this.changed();
	}

	private async stream(path: string, body: unknown, onLine: (line: Record<string, unknown>) => void): Promise<void> {
		const response = await this.request(`${this.url}${path}`, { method: 'POST', body: JSON.stringify(body) });
		if (!response.ok || !response.body) throw new Error(`Ollama answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
		let rest = '';
		const decoder = new TextDecoder();
		const read = (line: string) => {
			if (!line.trim()) return;
			const value = JSON.parse(line) as Record<string, unknown>;
			if (value['error']) throw new Error(`Ollama: ${String(value['error'])}`);
			onLine(value);
		};
		for await (const chunk of response.body) {
			const lines = (rest + decoder.decode(chunk as Uint8Array, { stream: true })).split('\n');
			rest = lines.pop()!;
			lines.forEach(read);
		}
		read(rest);
	}
}

/** OLLAMA_HOST may be only a host, or 0.0.0.0, which is where Ollama listens and not an address to call. */
export function ollamaUrl(host: string | undefined): string {
	if (!host) return 'http://127.0.0.1:11434';
	const url = new URL(/^https?:\/\//.test(host) ? host : `http://${host}`);
	if (!url.port && !/^https?:\/\//.test(host)) url.port = '11434';
	if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1';
	return url.origin;
}
