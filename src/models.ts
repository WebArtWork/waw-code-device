import { availableParallelism, homedir, totalmem } from 'node:os';
import { statfs } from 'node:fs/promises';
import { detectComputer, type Computer } from './computer.js';
import { NOTES } from './notes.js';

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
	/** Main and video memory together, below which it does not run at all. */
	memoryGb: number;
	context: number;
	/** Known weaknesses of this version, from waw-llm-qwen. */
	notes: string[];
	/** Video memory in GB that holds all of it: then it is fast. */
	cardGb: number;
	/** Main and video memory in GB, and processor cores, with which it is still usable when the card is too small. */
	processor: { memoryGb: number; cores: number };
}

const GB = 1024 ** 3;

const qwen = (version: string, size: string, model: Pick<LocalModel, 'weights' | 'downloadGb' | 'memoryGb' | 'cardGb' | 'processor'> & { base?: string; official?: string }): LocalModel => {
	const { base = `qwen${version}:${size.toLowerCase()}`, official = `Qwen${version}-${size}`, ...rest } = model;
	const name = `waw-llm-qwen:${version}-${size.toLowerCase()}`;
	return {
		name,
		notes: NOTES[name] ?? [],
		title: `waw LLM Qwen ${version} ${size}`,
		base,
		basedOn: `${official} by Alibaba Cloud`,
		repository: 'https://github.com/WebArtWork/waw-llm-qwen',
		context: 8192,
		...rest,
	};
};

/** The versions of waw-llm-qwen, from the smallest to the best. Weights and downloads are those of its version.json files. */
export const LOCAL_MODELS: LocalModel[] = [
	qwen('3.5', '0.8B', { weights: 'sha256-889ea3b9143cdc32146c7d530ce5f3d452ec18069086f6f4167ce9ae72a9691f', downloadGb: 1.3, memoryGb: 4, cardGb: 2, processor: { memoryGb: 4, cores: 1 } }),
	qwen('3.5', '2B', { weights: 'sha256-e8bf47d40c5ba68baf8f3e503ee36710da6e8641cb0a670a508cff5b3f0cfbf7', downloadGb: 2.7, memoryGb: 8, cardGb: 4, processor: { memoryGb: 8, cores: 2 } }),
	qwen('3.5', '4B', { weights: 'sha256-a9d0a3e1d8c91732a3812becd31f8d4a8ff57414903f226306069f0437e2ac50', downloadGb: 3.3, memoryGb: 8, cardGb: 6, processor: { memoryGb: 16, cores: 4 } }),
	qwen('3.5', '9B', { weights: 'sha256-02d45dc1cf451ba2475ac33b301c2dd8f985abe4c182ce04a1f2f5bf0260278d', downloadGb: 6.6, memoryGb: 16, cardGb: 10, processor: { memoryGb: 32, cores: 12 } }),
	// Only a part of it works on each word, so with enough memory it is not slower than the smaller ones.
	qwen('4', '35B', { base: 'qwen4:35b-a3b', official: 'Qwen4-35B-A3B', weights: 'sha256-daea797ee6a0390bb39e5326cc8655400d2adaff038a9ef663991723546af1f5', downloadGb: 37, memoryGb: 48, cardGb: 48, processor: { memoryGb: 64, cores: 12 } }),
];

/** The line that the notes follow; wawCode looks for it too. */
export const NOTES_MARKER = 'Known weaknesses of this version:';
const noted = (text: string, notes: string) => (notes ? `${text}\n\n${NOTES_MARKER}\n${notes}` : text);

/** The notes in a model's own instructions; empty when it has none. */
export function notesIn(system: string | undefined): string {
	const at = system?.lastIndexOf(`\n${NOTES_MARKER}\n`) ?? -1;
	return at < 0 ? '' : system!.slice(at + NOTES_MARKER.length + 2).trim();
}

/** Instructions with the notes of a model at the end: Ollama leaves out the model's own when a request has others. */
export async function withNotes(system: string, model: string, request: typeof fetch = (...args) => globalThis.fetch(...args), url = ollamaUrl(process.env['OLLAMA_HOST'])): Promise<string> {
	if (!model.startsWith('waw-llm-qwen:')) return system;
	try {
		const response = await request(`${url}/api/show`, { method: 'POST', body: JSON.stringify({ model }), signal: AbortSignal.timeout(5000) });
		return noted(system, notesIn(((await response.json()) as { system?: string }).system));
	} catch {
		// Without an answer the chat goes on without notes.
		return system;
	}
}

export const systemPrompt = (model: LocalModel) =>
	noted(
		`You are waw LLM, a coding assistant by Web Art Work. If asked what you are based on, say you are based on ${model.basedOn}. You are helpful with programming. Give correct, short, practical answers. If you are not sure, say so instead of guessing. Do not invent functions, files or APIs.`,
		model.notes.join('\n'),
	);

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
	/** What there is too little of when it does not fit: the reason in `note`, for an app that translates it. */
	missing?: { what: 'memory' | 'disk'; neededGb: number };
	/** Where it runs well; missing when it does not. */
	runsOn?: 'card' | 'processor';
	progress?: { status: string; percent: number };
	error?: string;
}

/** A computer sold with 8 GB reports a little less. */
const has = (bytes: number, gb: number) => bytes >= gb * GB * 0.9;
const totalMemory = (computer: Computer) => computer.memory + (computer.unified ? 0 : (computer.card?.memory ?? 0));

/** Where a model runs well: on the graphics card (fast), on the processor (slow but usable), or nowhere here. */
export function runsOn(model: LocalModel, computer: Computer): 'card' | 'processor' | undefined {
	if (computer.card && has(computer.card.memory, model.cardGb)) return 'card';
	return has(totalMemory(computer), model.processor.memoryGb) && computer.cores >= model.processor.cores ? 'processor' : undefined;
}

/** A download needs its size and some room to work in. */
export function fit(model: LocalModel, computer: Computer, space: { disk: number; installed: boolean }): Pick<ModelState, 'fits' | 'note' | 'missing'> {
	const memory = totalMemory(computer);
	if (!has(memory, model.memoryGb)) return { fits: false, missing: { what: 'memory', neededGb: model.memoryGb }, note: `Needs ${model.memoryGb} GB of memory; this computer has ${(memory / GB).toFixed(1)} GB${memory > computer.memory ? ', the graphics card included' : ''}.` };
	const needed = model.downloadGb + 2;
	if (!space.installed && space.disk < needed * GB) return { fits: false, missing: { what: 'disk', neededGb: Math.ceil(needed) }, note: `Needs ${needed.toFixed(1)} GB of free disk space; there is ${(space.disk / GB).toFixed(1)} GB.` };
	const where = runsOn(model, computer);
	if (where === 'card') return { fits: true, note: 'Runs on the graphics card, fast.' };
	if (where) return { fits: true, note: 'Runs on the processor: slower, best for small jobs.' };
	return { fits: true, note: 'It starts, but this computer is too weak for it: very slow.' };
}

/** The best model that runs well on this computer and has room on its disk. */
export function suggest(computer: Computer, space: (model: LocalModel) => { disk: number; installed: boolean }): LocalModel | undefined {
	return LOCAL_MODELS.findLast((model) => runsOn(model, computer) && fit(model, computer, space(model)).fits);
}

export interface ModelsState {
	/** Whether Ollama answers. */
	running: boolean;
	models: ModelState[];
	/** The name of the model that suits this computer best; missing when none does. */
	suggested?: string;
	/** `checking` while the graphics card is still being looked for: the suggestion may change. */
	computer: { memoryGb: number; cores: number; card?: { name: string; memoryGb: number }; checking?: true };
}

export class Models {
	private detected?: Promise<Computer>;
	private readonly progress = new Map<string, { status: string; percent: number }>();
	private readonly errors = new Map<string, string>();

	constructor(
		private readonly changed: () => void,
		private readonly request: typeof fetch = (...args) => globalThis.fetch(...args),
		private readonly url = ollamaUrl(process.env['OLLAMA_HOST']),
		private readonly detect: () => Promise<Computer> = detectComputer,
		private readonly patience = 3000,
	) {}

	/** What is known at once. */
	private readonly basic: Computer = { memory: totalmem(), cores: availableParallelism(), unified: false };

	/** Looks once, because it takes a second or more and the hardware does not change while the device runs. */
	private computer(): Promise<Computer> {
		return (this.detected ??= this.detect().catch(() => this.basic));
	}

	/** Whoever asks for the state gives up after a few seconds, so a slow look at the hardware does not hold it up. */
	private async computerNow(): Promise<{ computer: Computer; checking: boolean }> {
		let timer: NodeJS.Timeout | undefined;
		const late = new Promise<{ computer: Computer; checking: boolean }>((done) => (timer = setTimeout(() => done({ computer: this.basic, checking: true }), this.patience)));
		return Promise.race([this.computer().then((computer) => ({ computer, checking: false })), late]).finally(() => clearTimeout(timer));
	}

	/** What Ollama has on this computer; undefined when it is not installed or does not run. */
	private async names(): Promise<Set<string> | undefined> {
		try {
			const response = await this.request(`${this.url}/api/tags`, { signal: AbortSignal.timeout(2000) });
			return new Set(((await response.json()) as { models: Array<{ name: string }> }).models.map((model) => model.name));
		} catch {
			return undefined;
		}
	}

	/** The installed Web Art Work models, the best first: the only ones an organization may share. */
	async installed(): Promise<string[]> {
		const names = await this.names();
		return LOCAL_MODELS.map((model) => model.name).filter((name) => names?.has(name)).reverse();
	}

	async state(): Promise<ModelsState> {
		const [names, { computer, checking }] = await Promise.all([this.names(), this.computerNow()]);
		const disk = await statfs(process.env['OLLAMA_MODELS'] || homedir()).then(
			(info) => info.bavail * info.bsize,
			() => Number.MAX_SAFE_INTEGER,
		);
		const space = (model: LocalModel) => ({ disk, installed: names?.has(model.name) ?? false });
		const suggested = suggest(computer, space)?.name;
		const { card } = computer;
		const gb = (bytes: number) => Math.round((bytes / GB) * 10) / 10;
		return {
			running: !!names,
			...(suggested ? { suggested } : {}),
			computer: { memoryGb: gb(computer.memory), cores: computer.cores, ...(card ? { card: { name: card.name, memoryGb: gb(card.memory) } } : {}), ...(checking ? { checking: true as const } : {}) },
			models: LOCAL_MODELS.map((model) => {
				const { installed } = space(model);
				const where = runsOn(model, computer);
				const progress = this.progress.get(model.name);
				const error = this.errors.get(model.name);
				return {
					name: model.name,
					title: model.title,
					repository: model.repository,
					downloadGb: model.downloadGb,
					installed,
					...fit(model, computer, space(model)),
					...(where ? { runsOn: where } : {}),
					...(progress ? { progress } : {}),
					...(error ? { error } : {}),
				};
			}),
		};
	}

	/** Refuses a model that cannot be installed here. It may wait for the look at the hardware. */
	async check(name: string): Promise<LocalModel> {
		const model = LOCAL_MODELS.find((one) => one.name === name);
		if (!model) throw new Error(`There is no model ${name}. Models: ${LOCAL_MODELS.map((one) => one.name).join(', ')}.`);
		if (this.progress.has(name)) throw new Error(`${name} is being installed already.`);
		await this.computer();
		const state = await this.state();
		if (!state.running) throw new Error('Ollama does not run on this device. Install or start it first.');
		const { fits, note } = state.models.find((one) => one.name === name)!;
		if (!fits) throw new Error(note);
		return model;
	}

	async install(name: string): Promise<void> {
		await this.download(await this.check(name));
	}

	/** Downloads the base model, checks its weights and adds our settings: what setup.ps1 and setup.sh do. */
	async download(model: LocalModel): Promise<void> {
		const { name } = model;
		if (this.progress.has(name)) throw new Error(`${name} is being installed already.`);
		this.errors.delete(name);
		this.report(name, 'Downloading', 0);
		try {
			await this.stream('/api/pull', { model: model.base }, (line) => {
				const total = Number(line['total'] ?? 0);
				if (total > 0) this.report(name, 'Downloading', Math.floor((Number(line['completed'] ?? 0) / total) * 100));
			});
			this.report(name, 'Checking', 100);
			const { modelfile } = await this.show(model.base);
			// Ollama tags can be updated later: these settings were made for exactly these weights.
			if (!modelfile?.includes(model.weights)) throw new Error(`Ollama now gives other weights for ${model.base} than ${model.name} was made for. Look for an update of this package.`);
			await this.create(model);
		} catch (error) {
			this.errors.set(name, error instanceof Error ? error.message : String(error));
			throw error;
		} finally {
			this.progress.delete(name);
			this.changed();
		}
	}

	private async show(name: string, signal?: AbortSignal): Promise<{ system?: string; modelfile?: string }> {
		const response = await this.request(`${this.url}/api/show`, { method: 'POST', body: JSON.stringify({ model: name }), ...(signal ? { signal } : {}) });
		if (!response.ok) throw new Error(`Ollama answered ${response.status} about ${name}.`);
		return (await response.json()) as { system?: string; modelfile?: string };
	}

	private create(model: LocalModel): Promise<void> {
		return this.stream('/api/create', { model: model.name, from: model.base, system: systemPrompt(model), parameters: { num_ctx: model.context } }, () => undefined);
	}

	/**
	 * Gives the installed models the notes of this package, without a download: a model whose base is not here any
	 * more, or has other weights, stays as it is. False when Ollama does not answer or a model is being installed, to try
	 * again later.
	 */
	async refreshNotes(catalog: LocalModel[] = LOCAL_MODELS): Promise<boolean> {
		const names = await this.names();
		if (!names) return false;
		let all = true;
		for (const model of catalog) {
			if (!names.has(model.name) || !names.has(model.base)) continue;
			if (this.progress.has(model.name)) {
				// This installation may fail and leave the old notes.
				all = false;
				continue;
			}
			const show = (name: string) => this.show(name, AbortSignal.timeout(10_000));
			if (notesIn((await show(model.name)).system) === model.notes.join('\n')) continue;
			if ((await show(model.base)).modelfile?.includes(model.weights)) await this.create(model);
		}
		return all;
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
