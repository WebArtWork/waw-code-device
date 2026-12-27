import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelInfo } from '@wawjs/ai-core';
import type { Turn, TurnResult } from '../agent.js';
import { accountEnv, killTree, type ToolCommand } from '../tools.js';
import type { Usage } from '../usage.js';
import { Rpc, RpcError } from './rpc.js';
import type { AccountDriver, AccountStatus, LoginMethod, LoginStep } from './driver.js';
import { Threads } from './threads.js';

type Params = Record<string, any>;

/**
 * Grok's own settings for this account. Without them Grok also takes over what the person set up for Claude and
 * Cursor on this computer: their MCP servers, hooks, and the commands Claude may run without asking.
 * `imported` is Grok's switch for leaving Claude's allow rules alone.
 */
const CONFIG = `# Written by waw-code-device at every start.
[claude_compat]
imported = true

[ui]
permission_mode = "default"

[compat.claude]
skills = false
rules = false
agents = false
mcps = false
hooks = false

[compat.cursor]
skills = false
rules = false
agents = false
mcps = false
hooks = false
`;

const AUTH_REQUIRED = -32000;
const STOP_MS = 5000;

interface Call {
	title: string;
	kind: string;
	input: Record<string, unknown>;
	output: string;
}

interface Opened {
	rpc: Rpc;
	/** The conversation can be continued without repeating it. */
	resume: boolean;
	models?: ModelState;
}

interface ModelState {
	currentModelId?: string;
	availableModels?: Array<{ modelId?: string; name?: string }>;
}

/**
 * A SuperGrok or X Premium+ account in Grok Build, through `grok agent stdio` (the Agent Client Protocol) with a
 * GROK_HOME of its own. Each turn has its own process: a stop, a crash or a new sign-in touches no other session.
 */
export class GrokDriver implements AccountDriver {
	readonly provider = 'grok';
	private account: AccountStatus = { state: 'starting' };
	private step?: LoginStep;
	private signing?: ChildProcess;
	private failure?: string;
	private list: ModelInfo[] = [];
	private preferred = 'default';
	private stopped = false;
	private readonly open = new Set<Rpc>();
	private readonly threads: Threads<string>;
	private readonly home: string;
	/** Says that somebody signed in here. The sign-in itself is Grok's file, which is never read. */
	private readonly marker: string;

	constructor(
		private readonly folder: string,
		private readonly command: () => ToolCommand,
		private readonly version: string,
		private readonly changed: () => void,
	) {
		this.threads = new Threads(folder);
		this.home = join(folder, 'login');
		this.marker = join(folder, 'signed-in');
	}

	status = () => this.account;
	/** Grok shows the limits only on its own screen, so there is nothing to read here yet. */
	usage = (): Usage | undefined => undefined;
	refreshUsage = async (): Promise<Usage | undefined> => undefined;
	login = () => this.step;
	loginError = () => this.failure;
	defaultModel = () => this.preferred;
	models = async (): Promise<ModelInfo[]> => (this.account.state === 'ready' ? this.list : []);

	private set(status: AccountStatus): void {
		this.account = status;
		this.changed();
	}

	private env(): Record<string, string> {
		return accountEnv({ GROK_HOME: this.home, GROK_DISABLE_AUTOUPDATER: '1' });
	}

	private async prepare(): Promise<void> {
		await mkdir(this.home, { recursive: true, mode: 0o700 });
		await writeFile(join(this.home, 'config.toml'), CONFIG, { mode: 0o600 });
	}

	async start(): Promise<void> {
		this.stopped = false;
		try {
			await this.prepare();
			await this.check();
		} catch (error) {
			if (!this.stopped) this.set({ state: 'error', error: message(error) });
		}
	}

	async stop(): Promise<void> {
		this.stopped = true;
		await this.cancelLogin();
		this.closeAll();
	}

	private closeAll(): void {
		for (const rpc of [...this.open]) rpc.close();
	}

	/** Whether the sign-in works, and which models it has. No prompt is sent. */
	private async check(): Promise<void> {
		if (this.stopped) return;
		if (!existsSync(this.marker)) return this.set({ state: 'signed_out' });
		const cwd = join(this.folder, 'check');
		await mkdir(cwd, { recursive: true });
		let opened: Opened | undefined;
		try {
			opened = await this.connect(cwd, { notify: () => undefined, answer: refuse, exit: () => undefined });
			const session = await opened.rpc.request<Params>('session/new', { cwd, mcpServers: [] });
			this.readModels(session['models'] ?? opened.models);
			if (!this.stopped) this.set({ state: 'ready' });
		} catch (error) {
			if (this.stopped) return;
			if (!needsSignIn(error)) throw error;
			this.set({ state: 'sign_in_again' });
		} finally {
			opened?.rpc.close();
		}
	}

	private readModels(state: ModelState | undefined): void {
		const models = (state?.availableModels ?? []).filter((model) => typeof model.modelId === 'string');
		if (!models.length) return;
		this.list = models.map((model) => ({ id: model.modelId!, label: model.name ?? model.modelId! }));
		this.preferred = state?.currentModelId ?? this.list[0]!.id;
	}

	private async connect(cwd: string, handlers: ConstructorParameters<typeof Rpc>[2], signal?: AbortSignal): Promise<Opened> {
		if (this.stopped) throw new Error('This account is stopped.');
		if (signal?.aborted) throw new Error('Stopped.');
		const rpc: Rpc = new Rpc(this.command(), this.env(), { ...handlers, exit: (why) => (this.open.delete(rpc), handlers.exit(why)) }, {
			name: 'Grok',
			args: ['agent', '--no-leader', 'stdio'],
			version: '2.0',
			cwd,
		});
		this.open.add(rpc);
		// A stop does not wait for a CLI that is still starting.
		const abort = () => rpc.close();
		signal?.addEventListener('abort', abort, { once: true });
		try {
			const hello = await rpc.request<Params>('initialize', {
				protocolVersion: 1,
				clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
				clientInfo: { name: 'waw-code-device', title: 'wawCode device', version: this.version },
			});
			// Only the saved sign-in: any other method would open a sign-in page by itself.
			const methods = ((hello['authMethods'] ?? []) as Array<{ id: string }>).map((method) => method.id);
			if (methods.includes('cached_token')) await rpc.request('authenticate', { methodId: 'cached_token' });
			return { rpc, resume: !!hello['agentCapabilities']?.sessionCapabilities?.resume, models: hello['_meta']?.modelState };
		} catch (error) {
			rpc.close();
			throw error;
		} finally {
			signal?.removeEventListener('abort', abort);
		}
	}

	// Sign-in

	async startLogin(method: LoginMethod): Promise<LoginStep> {
		await this.cancelLogin();
		this.failure = undefined;
		await this.prepare();
		const { file, args } = this.command();
		// Grok opens the browser itself; for a sign-in from another device nothing should open here.
		const quiet = method === 'code' ? { BROWSER: process.platform === 'win32' ? 'where' : 'true' } : {};
		const child = spawn(file, [...args, 'login', '--device-auth'], {
			env: { ...this.env(), ...quiet },
			windowsHide: true,
			detached: process.platform !== 'win32',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		this.signing = child;
		let output = '';
		const step = await new Promise<LoginStep>((resolve, reject) => {
			const timer = setTimeout(() => {
				killTree(child);
				reject(new Error('Grok gave no sign-in link.'));
			}, 30_000);
			const read = (data: Buffer) => {
				output = `${output}${data}`.slice(-20_000);
				const found = loginStep(output);
				if (!found) return;
				clearTimeout(timer);
				resolve(found);
			};
			child.stdout!.on('data', read);
			child.stderr!.on('data', read);
			child.on('error', reject);
			child.on('close', (code) => {
				clearTimeout(timer);
				reject(new Error(`Grok stopped before the sign-in (code ${code}). ${lastLine(output)}`.trim()));
				if (this.signing !== child) return;
				void this.signedIn(child, code, output);
			});
		});
		if (this.signing !== child) throw new Error('The sign-in was cancelled.');
		this.step = step;
		this.changed();
		return step;
	}

	private async signedIn(child: ChildProcess, code: number | null, output: string): Promise<void> {
		try {
			if (code === 0) {
				await writeFile(this.marker, '');
				if (this.signing !== child) return;
				this.set({ state: 'starting' });
				this.step = undefined;
				await this.check();
			} else {
				this.failure = `The sign-in did not finish. ${lastLine(output)}`.trim();
			}
		} catch (error) {
			if (!this.stopped) this.set({ state: 'error', error: message(error) });
		} finally {
			if (this.signing === child) {
				this.signing = undefined;
				this.step = undefined;
				this.changed();
			}
		}
	}

	async finishLogin(): Promise<void> {
		throw new Error('Grok needs no code here: enter the code it shows on the page.');
	}

	async cancelLogin(): Promise<void> {
		const child = this.signing;
		if (!child) return;
		this.signing = undefined;
		this.step = undefined;
		killTree(child);
		this.changed();
	}

	async logout(): Promise<void> {
		await this.cancelLogin();
		this.closeAll();
		// The local sign-in goes even when Grok cannot reach its server.
		await this.run(['logout']).catch(() => undefined);
		await rm(join(this.home, 'auth.json'), { force: true });
		await rm(this.marker, { force: true });
		this.list = [];
		this.preferred = 'default';
		this.set({ state: 'signed_out' });
	}

	private run(more: string[]): Promise<void> {
		const { file, args } = this.command();
		return new Promise((done, reject) => {
			const child = spawn(file, [...args, ...more], { env: this.env(), windowsHide: true, detached: process.platform !== 'win32', stdio: 'ignore' });
			const timer = setTimeout(() => killTree(child), 15_000);
			child.on('error', reject);
			child.on('close', (code) => {
				clearTimeout(timer);
				if (code === 0) done();
				else reject(new Error(`Grok ended with code ${code}.`));
			});
		});
	}

	// Turns

	async forget(sessionId: string): Promise<void> {
		await this.threads.delete(sessionId);
	}

	async turn(turn: Turn): Promise<TurnResult> {
		if (this.account.state !== 'ready') {
			return { error: this.account.state === 'error' ? (this.account.error ?? 'Grok does not work.') : 'Sign in to this Grok account first.' };
		}
		await mkdir(turn.cwd, { recursive: true });
		const calls = new Map<string, Call>();
		let sessionId = '';
		// A loaded conversation is repeated first; only what comes after the prompt is new.
		let live = false;
		let speaking = false;
		let ended = false;

		const show = (update: Params): Call => {
			const id = String(update['toolCallId']);
			const known = calls.get(id);
			const call: Call = known ?? { title: '', kind: 'other', input: {}, output: '' };
			if (update['title']) call.title = String(update['title']);
			if (update['kind']) call.kind = String(update['kind']);
			if (isObject(update['rawInput'])) call.input = update['rawInput'];
			call.output = outputOf(update) || call.output;
			calls.set(id, call);
			return call;
		};
		const announce = (id: string, call: Call) => {
			speaking = false;
			turn.toolCall(id, toolName(call), inputOf(call));
		};
		const onUpdate = (update: Params) => {
			switch (update['sessionUpdate']) {
				case 'agent_message_chunk':
					if (update['content']?.type !== 'text') return;
					if (!speaking) turn.newMessage();
					speaking = true;
					turn.say(String(update['content'].text));
					return;
				case 'tool_call':
				case 'tool_call_update': {
					const id = String(update['toolCallId']);
					const call = show(update);
					announce(id, call);
					if (update['status'] === 'completed' || update['status'] === 'failed') {
						turn.toolResult(id, call.output || (update['status'] === 'failed' ? 'It failed or was refused.' : 'Done.'), update['status'] === 'failed');
					}
				}
			}
		};
		const onAsk = async (method: string, params: Params): Promise<unknown> => {
			if (method !== 'session/request_permission') return refuse(method);
			const cancelled = { outcome: { outcome: 'cancelled' } };
			if (!live || ended || params['sessionId'] !== sessionId || !params['toolCall']?.toolCallId) return cancelled;
			const id = String(params['toolCall'].toolCallId);
			const call = show(params['toolCall']);
			const { approved } = await turn.ask({
				id,
				tool: toolName(call),
				input: inputOf(call),
				access: accessOf(call.kind),
				summary: summaryOf(call),
				valid: () => !this.stopped && !ended,
			});
			if (turn.signal.aborted || ended) return cancelled;
			// Only ever this one time: what is remembered for the session is kept by the device, not by Grok.
			const wanted = approved ? 'allow_once' : 'reject_once';
			const option = ((params['options'] ?? []) as Array<{ optionId: string; kind: string }>).find((one) => one.kind === wanted);
			return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : cancelled;
		};

		let opened: Opened | undefined;
		let timer: NodeJS.Timeout | undefined;
		const abort = () => {
			if (!opened) return;
			if (!live) return opened.rpc.close();
			opened.rpc.notify('session/cancel', { sessionId });
			// Closing ends what Grok still runs, when it does not follow the cancel.
			timer = setTimeout(() => opened?.rpc.close(), STOP_MS);
		};
		turn.signal.addEventListener('abort', abort, { once: true });
		try {
			opened = await this.connect(turn.cwd, {
				notify: (method, params) => {
					if (method === 'session/update' && live && !ended && params['sessionId'] === sessionId && params['update']) onUpdate(params['update']);
				},
				answer: onAsk,
				exit: () => undefined,
			}, turn.signal);
			if (turn.signal.aborted) return {};
			const { rpc } = opened;
			const session = await this.sessionOf(turn, opened);
			sessionId = session.id;
			this.readModels(session.models ?? opened.models);
			if (turn.model && turn.model !== 'default' && turn.model !== session.models?.currentModelId) {
				await rpc.request('session/set_config_option', { sessionId, configId: 'model', value: turn.model });
			}
			// Stopped while it was being prepared: the prompt is not sent.
			if (turn.signal.aborted) return {};
			live = true;
			// A turn may take hours, so this one request has no time limit.
			const answer = await rpc.request<Params>('session/prompt', { sessionId, prompt: [{ type: 'text', text: turn.text }] }, 0);
			const used = answer?.['usage'];
			const usage = typeof used?.inputTokens === 'number' && typeof used?.outputTokens === 'number' ? { usage: { inputTokens: used.inputTokens, outputTokens: used.outputTokens } } : {};
			const error = STOP_REASONS[answer?.['stopReason'] as string];
			return { ...(error ? { error } : {}), ...usage };
		} catch (error) {
			if (turn.signal.aborted) return {};
			if (needsSignIn(error)) {
				this.set({ ...this.account, state: 'sign_in_again' });
				return { error: 'Sign in to this Grok account again.' };
			}
			return { error: message(error) };
		} finally {
			ended = true;
			clearTimeout(timer);
			turn.signal.removeEventListener('abort', abort);
			opened?.rpc.close();
		}
	}

	private async sessionOf(turn: Turn, { rpc, resume }: Opened): Promise<{ id: string; models?: ModelState }> {
		const place = { cwd: turn.cwd, mcpServers: [] };
		const known = await this.threads.get(turn.sessionId);
		if (known) {
			try {
				const session = await rpc.request<Params | null>(resume ? 'session/resume' : 'session/load', { sessionId: known, ...place });
				return { id: known, models: session?.['models'] };
			} catch (error) {
				if (rpc.closed || needsSignIn(error)) throw error;
				turn.say(`Grok could not continue the earlier conversation (${message(error)}), so it starts without it.\n\n`);
				turn.newMessage();
			}
		}
		const session = await rpc.request<Params>('session/new', place);
		const id = String(session['sessionId']);
		await this.threads.set(turn.sessionId, id);
		return { id, models: session['models'] };
	}
}

const STOP_REASONS: Record<string, string | undefined> = {
	refusal: 'Grok refused to answer this.',
	max_tokens: 'Grok reached the longest answer it can give.',
	max_turn_requests: 'Grok reached the most steps it takes in one turn.',
};

async function refuse(method: string): Promise<never> {
	throw new RpcError(-32601, `${method} is not supported by wawCode.`);
}

/** The page and the code of `grok login --device-auth`, once both lines are complete. */
export function loginStep(output: string): LoginStep | undefined {
	const plain = output.replace(/\u001b\[[\d;]*m/g, '');
	const url = /https:\/\/[^\s]+(?=\s)/.exec(plain)?.[0];
	const code = /^\s*([A-Z0-9]{4}-[A-Z0-9]{4})\s*\n/m.exec(plain)?.[1];
	return url && code ? { url, code } : undefined;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

const TOOL_NAMES: Record<string, string> = { execute: 'shell', edit: 'files.edit', delete: 'files.delete', move: 'files.move', read: 'files.read', search: 'files.search', fetch: 'web.fetch' };

/** An unknown kind keeps its own title, so that allowing one such tool for a session allows no other. */
const toolName = (call: Call) => TOOL_NAMES[call.kind] ?? (call.title || 'tool').slice(0, 80);

const inputOf = (call: Call) => (Object.keys(call.input).length ? call.input : { title: call.title });

function summaryOf(call: Call): string {
	const command = call.input['command'];
	return call.kind === 'execute' && typeof command === 'string' ? `Run ${command}` : call.title || 'Use a tool';
}

function accessOf(kind: string): Array<'read' | 'write' | 'delete' | 'execute' | 'network'> {
	switch (kind) {
		case 'read':
		case 'search':
			return ['read'];
		case 'edit':
		case 'move':
			return ['write'];
		case 'delete':
			return ['delete'];
		case 'fetch':
			return ['network'];
		default:
			return ['execute'];
	}
}

function outputOf(update: Params): string {
	const parts = ((Array.isArray(update['content']) ? update['content'] : []) as Params[]).map((part) =>
		part['type'] === 'content' && part['content']?.type === 'text' ? String(part['content'].text) : part['type'] === 'diff' ? `${part['path']}\n${part['newText'] ?? ''}`.trim() : '',
	);
	return parts.filter(Boolean).join('\n').trim() || (typeof update['rawOutput'] === 'string' ? update['rawOutput'].trim() : '');
}

const needsSignIn = (error: unknown) => error instanceof RpcError && error.code === AUTH_REQUIRED;
const lastLine = (text: string) => text.trim().split('\n').at(-1)?.trim() ?? '';
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
