import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { ModelInfo } from '@wawjs/ai-core';
import type { AskRequest, Turn, TurnResult } from '../agent.js';
import { accountEnv, killTree, type ToolCommand } from '../tools.js';
import { usageFromClaudeEvent, usageFromClaudeText, type Usage } from '../usage.js';
import { ClaudeApprovals } from './claude-approvals.js';
import type { AccountDriver, AccountStatus, LoginMethod, LoginStep } from './driver.js';
import { Threads } from './threads.js';

/** The names Claude Code keeps pointing at its newest models; "default" follows the subscription. */
const MODELS: ModelInfo[] = [
	{ id: 'default', label: 'Default of the subscription' },
	{ id: 'opus', label: 'Claude Opus' },
	{ id: 'sonnet', label: 'Claude Sonnet' },
	{ id: 'haiku', label: 'Claude Haiku' },
];

const EXTRA_PROMPT = [
	'You work inside wawCode, which shows your messages as plain text.',
	'Before you change a project, read AGENTS.md and CLAUDE.md in its folder when they exist, and follow them.',
	'When a permission is refused, do not try the same thing another way; ask the person what they want.',
].join(' ');

const LOGIN_URL = /https:\/\/\S*\/oauth\/authorize\?\S+/;
const NOT_SIGNED_IN = /not logged in|please run \/login|invalid api key|oauth token|authentication_error|session (has )?expired/i;

interface Thread {
	id: string;
	/** Claude has saved the conversation, so it can be resumed. */
	started: boolean;
}

/** A Claude subscription in the unmodified Claude Code, with a CLAUDE_CONFIG_DIR of its own. */
export class ClaudeDriver implements AccountDriver {
	readonly provider = 'claude';
	private account: AccountStatus = { state: 'starting' };
	private limits?: Usage;
	private step?: LoginStep;
	private failure?: string;
	private signing?: ChildProcess;
	private readonly threads: Threads<Thread>;
	private readonly turns = new Set<ChildProcess>();
	private readonly approvals = new ClaudeApprovals();
	/** Counts the stops, so that a turn that was still being prepared then does not start after one. */
	private stops = 0;
	private stopped = false;

	constructor(
		private readonly folder: string,
		private readonly command: () => ToolCommand,
		private readonly changed: () => void,
	) {
		this.threads = new Threads(folder);
	}

	status = () => this.account;
	usage = () => this.limits;
	login = () => this.step;
	loginError = () => this.failure;
	defaultModel = () => 'default';
	models = async () => MODELS;

	private set(status: AccountStatus): void {
		this.account = status;
		this.changed();
	}

	private get home(): string {
		return join(this.folder, 'login');
	}

	private env(set: Record<string, string> = {}): Record<string, string> {
		return accountEnv({ CLAUDE_CONFIG_DIR: this.home, DISABLE_AUTOUPDATER: '1', ...set });
	}

	private spawn(args: string[], options: { cwd?: string; env?: Record<string, string> } = {}): ChildProcess {
		const { file, args: first } = this.command();
		return spawn(file, [...first, ...args], {
			cwd: options.cwd ?? this.home,
			env: this.env(options.env),
			windowsHide: true,
			detached: process.platform !== 'win32',
			stdio: ['pipe', 'pipe', 'pipe'],
		});
	}

	private async run(args: string[], input = '', timeoutMs = 45_000): Promise<{ code: number | null; output: string }> {
		await mkdir(this.home, { recursive: true, mode: 0o700 });
		return new Promise((done) => {
			const child = this.spawn(args);
			let output = '';
			child.stdout!.on('data', (data: Buffer) => (output += data));
			child.stderr!.on('data', (data: Buffer) => (output += data));
			child.stdin!.on('error', () => undefined);
			child.stdin!.end(input);
			const timer = setTimeout(() => killTree(child), timeoutMs);
			child.on('error', (error) => done({ code: -1, output: error.message }));
			child.on('close', (code) => {
				clearTimeout(timer);
				done({ code, output });
			});
		});
	}

	async start(): Promise<void> {
		this.stopped = false;
		try {
			await this.readAccount();
		} catch (error) {
			this.set({ state: 'error', error: message(error) });
		}
	}

	async stop(): Promise<void> {
		this.stops++;
		this.stopped = true;
		await this.cancelLogin();
		for (const child of this.turns) killTree(child);
		await this.approvals.stop();
	}

	private async readAccount(): Promise<void> {
		const { output } = await this.run(['auth', 'status']);
		let answer: { loggedIn?: boolean; authMethod?: string; email?: string; subscriptionType?: string };
		try {
			answer = JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1));
		} catch {
			throw new Error(`Claude Code did not tell who is signed in. ${output.trim().split('\n').at(-1) ?? ''}`.trim());
		}
		if (!(answer.loggedIn ?? (answer.authMethod && answer.authMethod !== 'none'))) {
			this.limits = undefined;
			this.set({ state: 'signed_out' });
			return;
		}
		this.set({ state: 'ready', ...(answer.email ? { email: answer.email } : {}), ...(answer.subscriptionType ? { plan: answer.subscriptionType } : {}) });
		void this.refreshUsage().catch(() => undefined);
	}

	/** `/usage` answers without calling a model, so asking costs nothing of the limit. */
	async refreshUsage(): Promise<Usage | undefined> {
		if (this.account.state !== 'ready') return this.limits;
		const before = this.limits;
		const { output } = await this.run(['-p', '--output-format', 'json', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config'], '/usage');
		try {
			const answer = JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1)) as { result?: string; is_error?: boolean };
			if (answer.is_error && NOT_SIGNED_IN.test(answer.result ?? '')) this.set({ ...this.account, state: 'sign_in_again' });
			// A turn that ended meanwhile brought newer numbers than this answer.
			if (this.limits === before) this.limits = usageFromClaudeText(answer.result ?? '') ?? this.limits;
			this.changed();
		} catch {
			// An answer in another shape: the limits still come with the next turn.
		}
		return this.limits;
	}

	// Sign-in

	async startLogin(method: LoginMethod): Promise<LoginStep> {
		await this.cancelLogin();
		this.failure = undefined;
		await mkdir(this.home, { recursive: true, mode: 0o700 });
		// Claude Code opens the browser itself; for a sign-in from another device nothing should open here.
		const child = this.spawn(['auth', 'login', '--claudeai'], method === 'code' ? { env: { BROWSER: process.platform === 'win32' ? 'where' : 'true' } } : {});
		this.signing = child;
		let output = '';
		child.stdin!.on('error', () => undefined);
		const step = await new Promise<LoginStep>((resolve, reject) => {
			const timer = setTimeout(() => {
				killTree(child);
				reject(new Error('Claude Code gave no sign-in link.'));
			}, 30_000);
			const read = (data: Buffer) => {
				output = `${output}${data}`.slice(-20_000);
				// The link may come in pieces: wait for the end of its line.
				const url = LOGIN_URL.exec(output);
				if (url && output.length > url.index + url[0].length) {
					clearTimeout(timer);
					resolve({ url: url[0], needsCode: true });
				}
			};
			child.stdout!.on('data', read);
			child.stderr!.on('data', read);
			child.on('error', reject);
			child.on('close', (code) => {
				clearTimeout(timer);
				reject(new Error(`Claude Code stopped before the sign-in (code ${code}). ${lastLine(output)}`.trim()));
				if (this.signing !== child) return;
				this.signing = undefined;
				this.step = undefined;
				if (code !== 0) this.failure = `The sign-in did not finish. ${lastLine(output)}`.trim();
				this.changed();
				if (code === 0) void this.readAccount().catch((error: unknown) => this.set({ state: 'error', error: message(error) }));
			});
		});
		if (this.signing !== child) throw new Error('The sign-in was cancelled.');
		this.step = step;
		this.changed();
		return step;
	}

	async finishLogin(code: string): Promise<void> {
		if (!this.signing || !this.step) throw new Error('Start the sign-in first.');
		const clean = code.trim();
		if (!/^[\w.#~-]{8,2000}$/.test(clean)) throw new Error('This is not a sign-in code. Copy it again from the Claude page.');
		this.signing.stdin!.write(`${clean}\n`);
	}

	async cancelLogin(): Promise<void> {
		const child = this.signing;
		this.signing = undefined;
		this.step = undefined;
		if (child) {
			killTree(child);
			this.changed();
		}
	}

	async logout(): Promise<void> {
		await this.cancelLogin();
		await this.run(['auth', 'logout']);
		await this.readAccount();
	}

	// Turns

	async forget(sessionId: string): Promise<void> {
		await this.threads.delete(sessionId);
	}

	async turn(turn: Turn): Promise<TurnResult> {
		if (this.stopped) return { error: 'This account is stopped, for example for an update. Try again in a moment.' };
		if (this.account.state !== 'ready') {
			return { error: this.account.state === 'error' ? (this.account.error ?? 'Claude Code is not running.') : 'Sign in to this Claude account first.' };
		}
		const { stops } = this;
		const over = () => turn.signal.aborted || stops !== this.stops;
		const thread = (await this.threads.get(turn.sessionId)) ?? { id: randomUUID(), started: false };
		await mkdir(turn.cwd, { recursive: true });
		if (over()) return {};
		const approvals = await this.approvals.open(async ({ tool, input, toolUseId }) => {
			const { approved, reason } = await turn.ask({ ...question(tool, input, toolUseId || randomUUID()), valid: () => !over() });
			return approved && !over() ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: `The person refused this${reason ? `: ${reason}` : ''}.` };
		});
		if (over()) {
			// Stopped while it was being prepared: the prompt is not sent.
			approvals.close();
			return {};
		}
		const child = this.spawn(
			[
				'-p',
				'--output-format',
				'stream-json',
				'--verbose',
				'--include-partial-messages',
				...(thread.started ? ['--resume', thread.id] : ['--session-id', thread.id]),
				...(turn.model && turn.model !== 'default' ? ['--model', turn.model] : []),
				'--permission-mode',
				'default',
				'--permission-prompt-tool',
				ClaudeApprovals.tool,
				'--mcp-config',
				approvals.config,
				'--strict-mcp-config',
				// The account's settings only: a repository's own settings could allow commands without asking.
				'--setting-sources',
				'user',
				'--disallowedTools',
				'AskUserQuestion',
				'--append-system-prompt',
				EXTRA_PROMPT,
			],
			{ cwd: turn.cwd, env: { MCP_TOOL_TIMEOUT: String(60 * 60_000) } },
		);
		this.turns.add(child);
		const stop = () => killTree(child);
		turn.signal.addEventListener('abort', stop, { once: true });
		if (turn.signal.aborted) stop();
		try {
			child.stdin!.on('error', () => undefined);
			child.stdin!.end(turn.text);
			const reader = new ClaudeReader(turn, (usage) => {
				this.limits = usage;
				this.changed();
			});
			let errors = '';
			child.stderr!.on('data', (data: Buffer) => (errors = `${errors}${data}`.slice(-2000)));
			createInterface({ input: child.stdout! }).on('line', (line) => reader.line(line));
			const code = await new Promise<number | null>((done) => {
				child.on('error', (error) => {
					errors = error.message;
					done(-1);
				});
				child.on('close', done);
			});
			if (reader.sessionSaved && !thread.started) {
				await this.threads.set(turn.sessionId, { id: thread.id, started: true });
			}
			const result = reader.result ?? { error: `Claude Code stopped (code ${code}). ${lastLine(errors)}`.trim() };
			if (result.error && NOT_SIGNED_IN.test(result.error)) this.set({ ...this.account, state: 'sign_in_again' });
			return result;
		} finally {
			turn.signal.removeEventListener('abort', stop);
			this.turns.delete(child);
			approvals.close();
		}
	}
}

/** Reads Claude Code's stream-json output into a turn. */
export class ClaudeReader {
	result?: TurnResult;
	/** Claude answered, so the conversation is on disk and can be resumed. */
	sessionSaved = false;
	private readonly streamed = new Set<string>();
	private streaming = '';

	constructor(
		private readonly turn: Turn,
		private readonly onUsage: (usage: Usage) => void,
	) {}

	line(line: string): void {
		if (!line.trim()) return;
		let message: Record<string, any>;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		// What a helper agent of Claude says belongs to its own work; the main conversation reports the outcome.
		if (message['parent_tool_use_id']) return;
		switch (message['type']) {
			case 'stream_event': {
				const event = message['event'] ?? {};
				if (event.type === 'message_start') this.streaming = event.message?.id ?? '';
				else if (event.type === 'content_block_start' && event.content_block?.type === 'text') this.turn.newMessage();
				else if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
					this.streamed.add(this.streaming);
					this.turn.say(event.delta.text);
				}
				return;
			}
			case 'assistant': {
				this.sessionSaved = true;
				for (const part of message['message']?.content ?? []) {
					if (part.type === 'tool_use') this.turn.toolCall(part.id, toolName(part.name), record(part.input));
					// Text normally came in pieces already.
					else if (part.type === 'text' && !this.streamed.has(message['message'].id)) {
						this.turn.newMessage();
						this.turn.say(part.text);
					}
				}
				return;
			}
			case 'user': {
				const content = message['message']?.content;
				for (const part of Array.isArray(content) ? content : []) {
					if (part.type === 'tool_result') this.turn.toolResult(part.tool_use_id, textOf(part.content), part.is_error === true);
				}
				return;
			}
			case 'rate_limit_event': {
				const usage = usageFromClaudeEvent(message['rate_limit_info']);
				if (usage) this.onUsage(usage);
				return;
			}
			case 'result': {
				const usage = message['usage'];
				this.result = {
					...(message['is_error'] || message['subtype'] !== 'success' ? { error: String(message['result'] || message['errors']?.[0] || `Claude Code could not finish (${message['subtype']}).`) } : {}),
					...(usage
						? {
								usage: {
									inputTokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
									outputTokens: usage.output_tokens ?? 0,
								},
							}
						: {}),
				};
			}
		}
	}
}

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

const textOf = (content: unknown): string =>
	typeof content === 'string'
		? content
		: Array.isArray(content)
			? content.map((part: { type?: string; text?: string }) => (part.type === 'text' ? (part.text ?? '') : `[${part.type ?? 'content'}]`)).join('\n')
			: '';

const NAMES: Record<string, string> = {
	Bash: 'shell',
	PowerShell: 'shell',
	Read: 'files.read',
	Write: 'files.write',
	Edit: 'files.edit',
	MultiEdit: 'files.edit',
	NotebookEdit: 'files.edit',
	Glob: 'files.glob',
	Grep: 'files.search',
	WebFetch: 'web.fetch',
	WebSearch: 'web.search',
};

export const toolName = (name: string) => NAMES[name] ?? name;

/** What the person is asked, in words. */
export function question(name: string, input: Record<string, unknown>, id: string): Omit<AskRequest, 'valid'> {
	const tool = toolName(name);
	const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '');
	const file = text('file_path') || text('notebook_path') || text('path');
	switch (tool) {
		case 'shell':
			return { id, tool, input, access: ['execute'], summary: `Run ${text('command')}` };
		case 'files.write':
		case 'files.edit':
			return { id, tool, input, access: ['write'], summary: `Change ${file}` };
		case 'files.read':
		case 'files.glob':
		case 'files.search':
			return { id, tool, input, access: ['read'], summary: `Read ${file || 'outside the project folder'}` };
		case 'web.fetch':
		case 'web.search':
			return { id, tool, input, access: ['network'], summary: `Open ${text('url') || text('query')}` };
		default:
			return { id, tool, input, access: ['execute'], summary: `Use ${name}` };
	}
}

const lastLine = (text: string) => (text.trim().split(/\r?\n/).at(-1) ?? '').replace(/^.*Paste code here[^>]*>\s*/, '');
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
