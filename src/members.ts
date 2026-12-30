import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createAgent, defineProvider, FileSessionStore, type Agent, type Event, type Provider } from '@wawjs/ai-core';
import { ollama } from '@wawjs/ai-ollama';
import { patientFetch } from './fetch.js';
import { LOCAL_MODELS, ollamaUrl, withNotes } from './models.js';
import type { BridgeClient } from './relay/bridge.js';
import { KEEP_DAYS, MAX_MEMBER_PROMPT } from './relay/model.js';

/** Room for a pull request's diff; the models' own setting (8k) is too small for it. */
const CONTEXT = 12_288;
/** Room for the answer and the instructions, in tokens. */
const RESERVED = 2_000;
/** One turn of a slow computer; the others wait for it. */
const TURN_MS = 25 * 60_000;
const MAX_WAITING = 20;
const CLEAN_MS = 6 * 60 * 60_000;
const MODEL_GONE = 'This model is not on the computer any more.';

const SYSTEM =
	'You are waw LLM, a coding assistant by Web Art Work. You only have this conversation: no files, no commands, no internet. Work with what the message contains and ask for what is missing. Give correct, short, practical answers. If you are not sure, say so instead of guessing. Do not invent functions, files or APIs.';

type Messages = Parameters<Provider['chat']>[0]['messages'];

/** Tokens of a text, on the safe side: Cyrillic takes about one token for two characters, code and English for three. */
const tokens = (text: string) => {
	const wide = text.replace(/[\x00-\x7f]/g, '').length;
	return Math.ceil(wide / 2 + (text.length - wide) / 3);
};

/** The newest part of a conversation that fits, starting with a message of the person; the last one always stays. */
export function newestThatFit(messages: Messages, room = CONTEXT - RESERVED): Messages {
	let used = 0;
	let from = messages.length - 1;
	for (let at = messages.length - 1; at >= 0; at--) {
		used += tokens(JSON.stringify(messages[at]!.content));
		if (used > room) break;
		if (messages[at]!.role === 'user') from = at;
	}
	return messages.slice(Math.max(from, 0));
}

/** The conversation next to the instructions with notes; a message that leaves them no room goes without the notes. */
export function fitted({ system, messages }: { system: string; messages: Messages }, noted: string): { system: string; messages: Messages } {
	const room = CONTEXT - RESERVED;
	const left = room - tokens(noted.slice(system.length));
	const newest = messages.at(-1);
	return newest && tokens(JSON.stringify(newest.content)) > left ? { system, messages: newestThatFit(messages, room) } : { system: noted, messages: newestThatFit(messages, left) };
}

export function localModels(request: typeof fetch = patientFetch): Provider {
	const inner = ollama({ model: LOCAL_MODELS[0]!.name, host: ollamaUrl(process.env['OLLAMA_HOST']), think: false, keepAlive: '10m', options: { num_ctx: CONTEXT }, fetch: request });
	return defineProvider({
		name: inner.name,
		model: inner.model,
		async *chat(request) {
			yield* inner.chat({ ...request, ...fitted(request, await withNotes(request.system, request.model ?? inner.model)) });
		},
	});
}

export interface MemberChatOptions {
	/** Where these conversations are kept, apart from the person's own. */
	folder: string;
	/** The models that may be used now. */
	models: () => Promise<string[]>;
	/** For tests. */
	provider?: Provider;
}

/**
 * What the members of an organization reach on this computer: a chat with its local models. It has no tools at all, so
 * nothing a member writes can read a file, run a command or touch the person's accounts and sessions. One turn runs at
 * a time, in the order they came.
 */
export class MemberChat implements BridgeClient {
	private agent?: Promise<Agent>;
	private readonly turns = new Map<string, AbortController>();
	private last: Promise<void> = Promise.resolve();

	private readonly sessions: FileSessionStore;

	constructor(private readonly options: MemberChatOptions) {
		this.sessions = new FileSessionStore(join(options.folder, 'sessions'));
		const clean = () => void this.clean().catch((error: unknown) => console.error('Old conversations of members:', error));
		clean();
		setInterval(clean, CLEAN_MS).unref();
	}

	/** Deletes the conversations nobody used for a week, whether or not anybody writes now. */
	async clean(now = Date.now()): Promise<void> {
		for (const session of await this.sessions.list()) {
			const old = (at: string) => Date.parse(at) < now - KEEP_DAYS * 86_400_000;
			if (!old(session.updatedAt) || this.turns.has(session.id)) continue;
			// The list may be older than a turn that has just ended, so it is read again while no turn can start.
			this.turns.set(session.id, new AbortController());
			try {
				const current = await this.sessions.get(session.id);
				if (current && old(current.updatedAt)) await this.sessions.delete(session.id);
			} finally {
				this.turns.delete(session.id);
			}
		}
	}

	private ready(): Promise<Agent> {
		return (this.agent ??= this.open().catch((error: unknown) => {
			this.agent = undefined;
			throw error;
		}));
	}

	private async open(): Promise<Agent> {
		const { folder, provider } = this.options;
		// Nothing is ever read from it: the agent just needs a folder that is not the person's.
		const empty = join(folder, 'empty');
		await mkdir(empty, { recursive: true, mode: 0o700 });
		return createAgent({ name: 'waw-llm', provider: provider ?? localModels(), system: SYSTEM, baseDir: empty, cwd: empty, tools: [], maxSteps: 1, sessions: this.sessions });
	}

	async createSession(body: { title?: string; model?: string } = {}) {
		if (!body.model || !(await this.options.models()).includes(body.model)) throw new Error(MODEL_GONE);
		return (await this.ready()).createSession({ model: body.model, ...(body.title ? { title: body.title } : {}) });
	}

	async *sendMessage(id: string, text: string, signal?: AbortSignal): AsyncGenerator<Event> {
		if (text.length > MAX_MEMBER_PROMPT) throw new Error(`A message has at most ${MAX_MEMBER_PROMPT} characters here.`);
		if (tokens(text) > CONTEXT - RESERVED) throw new Error('This message is too long for the model. Send a shorter one.');
		if (this.turns.has(id)) throw new Error('This session is still answering.');
		if (this.turns.size >= MAX_WAITING) throw new Error('Too many people wait for this computer. Try again later.');
		const controller = new AbortController();
		this.turns.set(id, controller);
		const stopped = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
		const before = this.last;
		let release!: () => void;
		const mine = new Promise<void>((done) => (release = done));
		// The next one waits for the turns before this one too, also when this one is stopped while it waits.
		this.last = before.then(() => mine);
		try {
			const agent = await this.ready();
			const model = (await this.sessions.get(id))?.model;
			if (model && !(await this.options.models()).includes(model)) throw new Error(MODEL_GONE);
			await Promise.race([before, new Promise<void>((done) => (stopped.aborted ? done() : stopped.addEventListener('abort', () => done(), { once: true })))]);
			if (stopped.aborted) {
				// Stopped while it waited: the message never enters the conversation.
				yield { schemaVersion: '0.2', sessionId: id, seq: 0, type: 'done', stopReason: 'cancelled' } as Event;
				return;
			}
			yield* agent.send(id, text, { signal: AbortSignal.any([stopped, AbortSignal.timeout(TURN_MS)]) });
		} finally {
			this.turns.delete(id);
			release();
		}
	}

	async cancel(id: string): Promise<void> {
		this.turns.get(id)?.abort();
	}

	async approve(): Promise<void> {
		throw new Error('There is nothing to approve: a shared model has no tools.');
	}
}
