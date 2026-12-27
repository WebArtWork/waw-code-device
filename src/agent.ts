import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
	Agent,
	AgentError,
	defineProvider,
	FileProjectStore,
	FileSessionStore,
	newId,
	SCHEMA_VERSION,
	type AgentInfo,
	type Event,
	type Message,
	type ModelInfo,
	type ModelList,
	type Session,
	type ToolResultPart,
	type TurnOptions,
} from '@wawjs/ai-core';

type Access = 'read' | 'write' | 'delete' | 'execute' | 'network' | 'install' | 'publish';

export interface AskRequest {
	/** The provider's id of the tool call. */
	id: string;
	tool: string;
	input: Record<string, unknown>;
	access: Access[];
	summary: string;
	/** False once the CLI that asked is gone: an answer then allows nothing, now or later. */
	valid: () => boolean;
}

/** One turn as a driver sees it: what to do, and where to put what the CLI says. */
export interface Turn {
	sessionId: string;
	text: string;
	/** Empty for the account's default. */
	model: string;
	cwd: string;
	signal: AbortSignal;
	/** The next text starts a new message. */
	newMessage(): void;
	say(delta: string): void;
	toolCall(id: string, tool: string, input: Record<string, unknown>): void;
	toolResult(id: string, output: string, isError: boolean): void;
	/** Asks the person; false when they refuse, stop the turn or do not answer in time. */
	ask(request: AskRequest): Promise<{ approved: boolean; reason?: string }>;
}

export interface TurnResult {
	/** A line for the person when the turn failed. */
	error?: string;
	usage?: { inputTokens: number; outputTokens: number };
}

/** What runs the turns: the Codex, Claude or Grok CLI under one account. */
export interface TurnDriver {
	readonly provider: string;
	defaultModel(): string;
	models(): Promise<ModelInfo[]>;
	turn(turn: Turn): Promise<TurnResult>;
	/** The session is gone; its thread may be forgotten. */
	forget(sessionId: string): Promise<void>;
}

export interface AccountAgentOptions {
	name: string;
	version: string;
	description: string;
	/** The account's folder: sessions and projects are kept here. */
	folder: string;
	workspaces: string;
	driver: TurnDriver;
}

/** Ids travel through URLs and the relay, which take only these characters. */
export function safeId(id: string): string {
	return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : `c_${createHash('sha256').update(id).digest('hex').slice(0, 24)}`;
}

type Body = Event extends infer E ? (E extends Event ? Omit<E, 'schemaVersion' | 'sessionId' | 'seq'> : never) : never;

/**
 * An account's CLI behind the agent API every wawCode app speaks. Sessions and projects come from ai-core; only the
 * turn is different: the CLI has its own model loop and tools, so its messages are translated instead of run here.
 */
export class AccountAgent extends Agent {
	private readonly driver: TurnDriver;
	private readonly about: { name: string; version: string; description: string };
	private readonly active = new Set<string>();
	/** Tools the person allowed for the rest of a session. */
	private readonly allowed = new Map<string, Set<string>>();

	constructor(options: AccountAgentOptions) {
		super({
			name: options.name,
			version: options.version,
			description: options.description,
			provider: defineProvider({ name: options.driver.provider, model: options.driver.defaultModel(), chat: async function* () {} }),
			cwd: options.workspaces,
			workspaces: options.workspaces,
			sessions: new FileSessionStore(join(options.folder, 'sessions')),
			projects: new FileProjectStore(join(options.folder, 'projects')),
		});
		this.driver = options.driver;
		this.about = { name: options.name, version: options.version, description: options.description };
	}

	rename(name: string): void {
		this.about.name = name;
	}

	override async info(): Promise<AgentInfo> {
		return { schemaVersion: SCHEMA_VERSION, agent: { ...this.about }, model: this.driver.defaultModel(), tools: [] };
	}

	override async models(): Promise<ModelList> {
		const models = await this.driver.models().catch(() => [] as ModelInfo[]);
		// Read after the list, which is what tells the default.
		const id = this.driver.defaultModel();
		return {
			schemaVersion: SCHEMA_VERSION,
			provider: this.driver.provider,
			default: id,
			models: models.some((model) => model.id === id) ? models : [{ id }, ...models],
		};
	}

	override createSession(options: { title?: string; model?: string; projectId?: string } = {}): Promise<Session> {
		return super.createSession({ ...options, model: options.model || this.driver.defaultModel() });
	}

	override async deleteSession(id: string): Promise<void> {
		if (this.active.has(id)) throw new AgentError('busy', `Session ${id} is running a turn; stop it first.`);
		await super.deleteSession(id);
		this.allowed.delete(id);
		await this.driver.forget(id);
	}

	override async *send(sessionOrId: Session | string, text: string, options: TurnOptions = {}): AsyncGenerator<Event, Session> {
		const id = typeof sessionOrId === 'string' ? sessionOrId : sessionOrId.id;
		const session = await this.sessions.get(id);
		if (!session) throw new AgentError('not_found', `No session ${id}.`);
		if (this.active.has(id)) throw new AgentError('busy', `Session ${id} is already running a turn.`);
		this.active.add(id);

		const signal = options.signal ?? new AbortController().signal;
		const allowed = this.allowed.get(id) ?? new Set<string>();
		this.allowed.set(id, allowed);
		const queue: Event[] = [];
		let wake: (() => void) | undefined;
		let seq = 0;
		const push = (body: Body) => {
			queue.push({ schemaVersion: SCHEMA_VERSION, sessionId: id, seq: seq++, ...body } as Event);
			wake?.();
		};
		const time = () => new Date().toISOString();
		const save = async () => {
			session.updatedAt = time();
			await this.sessions.save(session);
		};
		let message: Message | undefined;
		const current = () => {
			if (!message) {
				message = { id: newId('m'), role: 'assistant', content: [], createdAt: time() };
				session.messages.push(message);
				push({ type: 'message_start', messageId: message.id });
			}
			return message;
		};
		const open = new Map<string, string>();
		const toolCall = (callId: string, tool: string, input: Record<string, unknown>) => {
			if (open.has(callId)) return;
			open.set(callId, tool);
			current().content.push({ type: 'tool_call', callId, tool, input });
			push({ type: 'tool_call', callId, tool, input, needsApproval: false });
		};
		const toolResult = (callId: string, output: string, isError: boolean) => {
			const tool = open.get(callId);
			if (tool === undefined) return;
			open.delete(callId);
			const part: ToolResultPart = { type: 'tool_result', callId, tool, output, isError };
			const last = session.messages.at(-1);
			if (last?.role === 'tool') last.content.push(part);
			else session.messages.push({ id: newId('m'), role: 'tool', content: [part], createdAt: time() });
			// Answers to calls made together stay with their message; the next text starts a new one.
			message = undefined;
			push(part);
		};

		let result: TurnResult | undefined;
		const turn: Turn = {
			sessionId: id,
			text,
			model: session.model,
			cwd: await this.workingFolder(session).catch(() => this.cwd),
			signal,
			newMessage: () => (message = undefined),
			say: (delta) => {
				if (!delta) return;
				const { content } = current();
				const last = content.at(-1);
				if (last?.type === 'text') last.text += delta;
				else content.push({ type: 'text', text: delta });
				push({ type: 'text', delta });
			},
			toolCall: (raw, tool, input) => toolCall(safeId(raw), tool, input),
			toolResult: (raw, output, isError) => toolResult(safeId(raw), output, isError),
			ask: async ({ id: raw, tool, input, access, summary, valid }) => {
				const callId = safeId(raw);
				toolCall(callId, tool, input);
				if (signal.aborted) return { approved: false, reason: 'the turn was cancelled' };
				if (allowed.has(tool)) return { approved: true };
				if (!options.approve) return { approved: false, reason: 'nobody is there to approve it' };
				const request = { sessionId: id, callId, tool, input, access, summary };
				push({ type: 'approval_request', callId, tool, input, access, summary });
				const decision = await options.approve(request).catch(() => ({ approved: false, reason: 'the approval failed', remember: false }));
				// An answer that comes after the turn or the account was stopped allows nothing, now or later.
				const approved = decision.approved && !signal.aborted && !result && valid();
				if (approved && decision.remember) allowed.add(tool);
				return { approved, ...(decision.reason ? { reason: decision.reason } : {}) };
			},
		};

		try {
			session.messages.push({ id: newId('m'), role: 'user', content: [{ type: 'text', text }], createdAt: time() });
			session.title ??= titleOf(text);
			await save();
			const running = (signal.aborted ? Promise.resolve<TurnResult>({}) : this.driver.turn(turn))
				.catch((error: unknown): TurnResult => ({ error: error instanceof Error ? error.message : String(error) }))
				.then((value) => {
					result = value;
					wake?.();
				});
			while (!result || queue.length) {
				const next = queue.shift();
				if (next) {
					yield next;
					if (next.type === 'tool_result') await save();
					continue;
				}
				await new Promise<void>((resolve) => (wake = resolve));
				wake = undefined;
			}
			await running;
			// A call without an answer would stay "running" on screen for ever.
			for (const callId of [...open.keys()]) toolResult(callId, signal.aborted ? 'Stopped.' : 'It did not finish.', true);
			const failed = !signal.aborted && result.error;
			if (failed) push({ type: 'error', code: 'provider_error', message: failed });
			push({ type: 'done', stopReason: signal.aborted ? 'cancelled' : failed ? 'error' : 'end', ...(result.usage ? { usage: result.usage } : {}) });
			await save();
			yield* queue.splice(0);
			return session;
		} finally {
			this.active.delete(id);
		}
	}
}

function titleOf(text: string): string {
	const line = text.trim().split(/\r?\n/)[0] ?? '';
	return line.length > 60 ? `${line.slice(0, 57)}...` : line || 'New session';
}
