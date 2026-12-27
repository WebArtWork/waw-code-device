import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelInfo } from '@wawjs/ai-core';
import type { Turn, TurnResult } from '../agent.js';
import { accountEnv, type ToolCommand } from '../tools.js';
import { usageFromCodex, type Usage } from '../usage.js';
import { Rpc, RpcError } from './rpc.js';
import type { AccountDriver, AccountStatus, LoginMethod, LoginStep } from './driver.js';
import { Threads } from './threads.js';

type Item = Record<string, any> & { type: string; id: string };

interface Running {
	turn: Turn;
	turnId?: string;
	finish: (result: TurnResult) => void;
	streamed: Set<string>;
	items: Map<string, Item>;
	usage?: { inputTokens: number; outputTokens: number };
	/** Items still being written to the chat, such as a picture being copied. */
	pending: Set<Promise<void>>;
}

/** `/review`, `/review base <branch>`, `/review commit <sha>`: Codex's own code review. */
export function reviewTarget(text: string): Record<string, unknown> | undefined {
	const match = /^\/review(?:\s+(base|commit)\s+(\S+))?\s*$/.exec(text.trim());
	if (!match) return undefined;
	if (match[1] === 'base') return { type: 'baseBranch', branch: match[2] };
	if (match[1] === 'commit') return { type: 'commit', sha: match[2], title: null };
	return { type: 'uncommittedChanges' };
}

/** A ChatGPT account in Codex, through `codex app-server` with a CODEX_HOME of its own. */
export class CodexDriver implements AccountDriver {
	readonly provider = 'codex';
	private rpc?: Rpc;
	private opening?: Promise<Rpc>;
	private account: AccountStatus = { state: 'starting' };
	private limits?: Usage;
	private step?: LoginStep & { id: string };
	private failure?: string;
	private list?: ModelInfo[];
	private preferred = 'default';
	private stopped = false;
	/** The Codex thread of each session. */
	private readonly threads: Threads<string>;
	private readonly loaded = new Set<string>();
	private readonly running = new Map<string, Running>();
	/** Turns that are over here but that Codex may still report on, after a stop it did not follow in time. */
	private readonly past = new Set<string>();

	constructor(
		private readonly folder: string,
		private readonly command: () => ToolCommand,
		private readonly version: string,
		private readonly changed: () => void,
	) {
		this.threads = new Threads(folder);
	}

	status = () => this.account;
	usage = () => this.limits;
	loginError = () => this.failure;
	defaultModel = () => this.preferred;

	login(): LoginStep | undefined {
		if (!this.step) return undefined;
		const { id: _id, ...step } = this.step;
		return step;
	}

	private set(status: AccountStatus): void {
		this.account = status;
		this.changed();
	}

	/** The running app-server, started again when it stopped. */
	private open(): Promise<Rpc> {
		if (this.stopped) return Promise.reject(new Error('This account is stopped.'));
		if (this.rpc && !this.rpc.closed) return Promise.resolve(this.rpc);
		return (this.opening ??= (async () => {
			const home = join(this.folder, 'login');
			await mkdir(home, { recursive: true, mode: 0o700 });
			if (this.stopped) throw new Error('This account is stopped.');
			this.loaded.clear();
			this.past.clear();
			const rpc: Rpc = new Rpc(this.command(), accountEnv({ CODEX_HOME: home }), {
				notify: (method, params) => this.onNotify(method, params),
				answer: (method, params) => this.onAsk(method, params),
				exit: (why) => {
					if (this.rpc !== rpc) return;
					this.step = undefined;
					for (const run of this.running.values()) run.finish({ error: why });
					if (!this.stopped) this.set({ ...this.account, state: 'error', error: why });
				},
			}, { name: 'Codex', args: ['-c', 'cli_auth_credentials_store="file"', 'app-server'] });
			this.rpc = rpc;
			await rpc.request('initialize', {
				clientInfo: { name: 'waw_code_device', title: 'wawCode device', version: this.version },
				capabilities: null,
			});
			rpc.notify('initialized');
			return rpc;
		})().finally(() => (this.opening = undefined)));
	}

	async start(): Promise<void> {
		this.stopped = false;
		try {
			await this.open();
			await this.readAccount();
		} catch (error) {
			if (!this.stopped) this.set({ state: 'error', error: message(error) });
		}
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.rpc?.close();
		// A start that is still under way ends without a process.
		await this.opening?.catch(() => undefined);
		this.rpc = undefined;
	}

	private async readAccount(): Promise<void> {
		const rpc = await this.open();
		const { account } = await rpc.request<{ account: { type: string; email?: string | null; planType?: string } | null }>('account/read', { refreshToken: false });
		if (!account) {
			this.limits = undefined;
			this.set({ state: 'signed_out' });
			return;
		}
		this.set({ state: 'ready', ...(account.email ? { email: account.email } : {}), ...(account.planType ? { plan: account.planType } : {}) });
		await Promise.all([this.refreshUsage().catch(() => undefined), this.models().catch(() => undefined)]);
	}

	async refreshUsage(): Promise<Usage | undefined> {
		const rpc = await this.open();
		try {
			const { rateLimits } = await rpc.request<{ rateLimits: Parameters<typeof usageFromCodex>[0] }>('account/rateLimits/read');
			this.limits = usageFromCodex(rateLimits) ?? this.limits;
			this.changed();
		} catch (error) {
			if (/unauthori[sz]ed|401|sign in again|token.*(expired|revoked)/i.test(message(error))) this.signInAgain();
			throw error;
		}
		return this.limits;
	}

	private signInAgain(): void {
		this.set({ ...this.account, state: 'sign_in_again' });
	}

	async models(): Promise<ModelInfo[]> {
		if (this.list) return this.list;
		if (this.account.state !== 'ready') return [];
		const rpc = await this.open();
		const { data } = await rpc.request<{ data: Array<{ id: string; displayName: string; hidden: boolean; isDefault: boolean }> }>('model/list', {});
		const visible = data.filter((model) => !model.hidden);
		this.list = visible.map((model) => ({ id: model.id, label: model.displayName }));
		this.preferred = (visible.find((model) => model.isDefault) ?? visible[0])?.id ?? 'default';
		this.changed();
		return this.list;
	}

	// Sign-in

	async startLogin(method: LoginMethod): Promise<LoginStep> {
		await this.cancelLogin();
		this.failure = undefined;
		const rpc = await this.open();
		const answer = await rpc.request<{ loginId: string; authUrl?: string; verificationUrl?: string; userCode?: string }>('account/login/start', {
			type: method === 'code' ? 'chatgptDeviceCode' : 'chatgpt',
		});
		this.step = { id: answer.loginId, url: answer.authUrl ?? answer.verificationUrl ?? '', ...(answer.userCode ? { code: answer.userCode } : {}) };
		this.changed();
		return this.login()!;
	}

	async finishLogin(): Promise<void> {
		throw new Error('Codex needs no code here: enter the code it shows on the page.');
	}

	async cancelLogin(): Promise<void> {
		const step = this.step;
		if (!step) return;
		this.step = undefined;
		await this.rpc?.request('account/login/cancel', { loginId: step.id }).catch(() => undefined);
		this.changed();
	}

	async logout(): Promise<void> {
		const rpc = await this.open();
		await rpc.request('account/logout');
		this.list = undefined;
		await this.readAccount();
	}

	// Turns

	private async threadOf(turn: Turn, rpc: Rpc): Promise<string> {
		const settings = {
			cwd: turn.cwd,
			// Everything but plain reading asks the person, as wawCode does; what they allow still runs in Codex's sandbox.
			approvalPolicy: 'untrusted',
			sandbox: 'workspace-write',
			...(turn.model && turn.model !== 'default' ? { model: turn.model } : {}),
		};
		const known = await this.threads.get(turn.sessionId);
		if (known && this.loaded.has(known)) return known;
		if (known) {
			try {
				await rpc.request('thread/resume', { threadId: known, ...settings });
				this.loaded.add(known);
				return known;
			} catch (error) {
				if (rpc.closed) throw error;
				turn.say(`Codex could not continue the earlier conversation (${message(error)}), so it starts without it.\n\n`);
				turn.newMessage();
			}
		}
		const { thread } = await rpc.request<{ thread: { id: string } }>('thread/start', settings);
		this.loaded.add(thread.id);
		await this.threads.set(turn.sessionId, thread.id);
		return thread.id;
	}

	async forget(sessionId: string): Promise<void> {
		const thread = await this.threads.get(sessionId);
		if (!thread) return;
		await this.threads.delete(sessionId);
		if (this.rpc && !this.rpc.closed) await this.rpc.request('thread/archive', { threadId: thread }).catch(() => undefined);
	}

	async turn(turn: Turn): Promise<TurnResult> {
		if (this.account.state !== 'ready') {
			return { error: this.account.state === 'error' ? (this.account.error ?? 'Codex is not running.') : 'Sign in to this ChatGPT account first.' };
		}
		const rpc = await this.open();
		await mkdir(turn.cwd, { recursive: true });
		const threadId = await this.threadOf(turn, rpc);
		// Stopped while it was being prepared: the prompt is not sent.
		if (turn.signal.aborted) return {};
		const finished = new Promise<TurnResult>((resolve) => {
			this.running.set(threadId, { turn, finish: resolve, streamed: new Set(), items: new Map(), pending: new Set() });
		});
		const run = this.running.get(threadId)!;
		const interrupt = () => {
			if (run.turnId) void rpc.request('turn/interrupt', { threadId, turnId: run.turnId }).catch(() => undefined);
			// The interrupt normally ends the turn; a stuck one must not keep the session busy.
			setTimeout(() => run.finish({}), 5000).unref();
		};
		turn.signal.addEventListener('abort', interrupt, { once: true });
		try {
			const review = reviewTarget(turn.text);
			const started = review
				? await rpc.request<{ turn: { id: string } }>('review/start', { threadId, target: review, delivery: 'inline' })
				: await rpc.request<{ turn: { id: string } }>('turn/start', {
						threadId,
						input: [{ type: 'text', text: turn.text, text_elements: [] }],
						...(turn.model && turn.model !== 'default' ? { model: turn.model } : {}),
					});
			run.turnId = started.turn.id;
			if (turn.signal.aborted) interrupt();
			const result = await finished;
			await Promise.all(run.pending);
			void this.refreshUsage().catch(() => undefined);
			return { ...result, ...(run.usage ? { usage: run.usage } : {}) };
		} finally {
			turn.signal.removeEventListener('abort', interrupt);
			this.running.delete(threadId);
			if (run.turnId) this.past.add(run.turnId);
		}
	}

	/** The turn that a message is about; none when that turn is over, even if the thread has a new one. */
	private runOf(params: Record<string, any>): Running | undefined {
		return this.past.has(params['turnId'] ?? params['turn']?.id) ? undefined : this.running.get(params['threadId']);
	}

	private onNotify(method: string, params: Record<string, any>): void {
		if (method === 'account/login/completed') {
			if (this.step && params['loginId'] && params['loginId'] !== this.step.id) return;
			this.step = undefined;
			this.failure = params['success'] ? undefined : (params['error'] ?? 'The sign-in did not finish.');
			this.changed();
			if (params['success']) {
				this.list = undefined;
				void this.readAccount().catch((error: unknown) => this.set({ state: 'error', error: message(error) }));
			}
			return;
		}
		if (method === 'account/rateLimits/updated') {
			const usage = usageFromCodex(params['rateLimits']);
			// An update may carry only one of the limits; the full answer is read after each turn.
			if (usage && usage.windows.length >= (this.limits?.windows.length ?? 0)) this.limits = usage;
			this.changed();
			return;
		}
		const run = this.runOf(params);
		if (!run) return;
		const { turn } = run;
		switch (method) {
			case 'item/agentMessage/delta':
				if (!run.streamed.has(params['itemId'])) {
					run.streamed.add(params['itemId']);
					turn.newMessage();
				}
				turn.say(params['delta']);
				return;
			case 'item/started':
				run.items.set(params['item'].id, params['item']);
				this.show(run, params['item']);
				return;
			case 'item/completed': {
				const job = this.complete(run, params['item']);
				run.pending.add(job);
				void job.finally(() => run.pending.delete(job));
				return;
			}
			case 'thread/tokenUsage/updated': {
				const last = params['tokenUsage']?.last;
				if (last) run.usage = { inputTokens: (run.usage?.inputTokens ?? 0) + last.inputTokens, outputTokens: (run.usage?.outputTokens ?? 0) + last.outputTokens };
				return;
			}
			case 'turn/completed': {
				const { status, error } = params['turn'];
				if (error?.codexErrorInfo === 'unauthorized') this.signInAgain();
				run.finish(status === 'failed' ? { error: error?.message ?? 'Codex could not finish the turn.' } : {});
				return;
			}
		}
	}

	private show({ turn }: Running, item: Item): void {
		const call = describe(item);
		if (call) turn.toolCall(item.id, call.tool, call.input);
	}

	private async complete(run: Running, item: Item): Promise<void> {
		const { turn } = run;
		if (item.type === 'agentMessage') {
			if (!run.streamed.has(item.id) && item['text']) {
				turn.newMessage();
				turn.say(item['text']);
			}
			return;
		}
		if (item.type === 'exitedReviewMode') {
			turn.newMessage();
			turn.say(item['review'] ?? '');
			return;
		}
		this.show(run, item);
		switch (item.type) {
			case 'commandExecution': {
				const output = item['aggregatedOutput'] ?? '';
				const refused = item['status'] === 'declined';
				turn.toolResult(item.id, refused ? 'The person refused this command.' : `${output}${item['exitCode'] ? `\nExit code ${item['exitCode']}` : ''}`.trim(), refused || item['status'] === 'failed');
				return;
			}
			case 'fileChange':
				turn.toolResult(item.id, item['status'] === 'declined' ? 'The person refused this change.' : diffOf(item) || 'Done.', item['status'] !== 'completed');
				return;
			case 'mcpToolCall':
				turn.toolResult(item.id, item['error']?.message ?? JSON.stringify(item['result']?.content ?? ''), !!item['error']);
				return;
			case 'webSearch':
				turn.toolResult(item.id, 'Done.', false);
				return;
			case 'imageGeneration': {
				try {
					const file = await this.keepImage(turn.cwd, item);
					turn.toolResult(item.id, `Saved ${file}`, false);
				} catch (error) {
					turn.toolResult(item.id, `The picture could not be saved: ${message(error)}`, true);
				}
			}
		}
	}

	/** Pictures go to the project, where the person can find them. */
	private async keepImage(cwd: string, item: Item): Promise<string> {
		const folder = join(cwd, 'generated-images');
		const file = join(folder, `${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}-${item.id.replace(/[^\w-]/g, '').slice(-8)}.png`);
		await mkdir(folder, { recursive: true });
		if (item['savedPath']) await copyFile(item['savedPath'], file);
		else if (item['result']) await writeFile(file, Buffer.from(item['result'], 'base64'));
		else throw new Error('Codex sent no picture.');
		return file;
	}

	private async onAsk(method: string, params: Record<string, any>): Promise<unknown> {
		const run = this.runOf(params);
		const item = run?.items.get(params['itemId']);
		const id = params['itemId'] as string;
		const valid = () => !this.stopped && !!run && this.running.get(params['threadId']) === run;
		switch (method) {
			case 'item/commandExecution/requestApproval': {
				if (!run) return { decision: 'cancel' };
				const network = params['networkApprovalContext'];
				const command = params['command'] ?? item?.['command'] ?? '';
				const summary = network ? `Connect to ${network.host ?? 'the network'}: ${command}` : `Run ${command}${params['reason'] ? ` (${params['reason']})` : ''}`;
				const { approved } = await run.turn.ask({ id, tool: 'shell', input: { command, cwd: params['cwd'] ?? run.turn.cwd }, access: network ? ['execute', 'network'] : ['execute'], summary, valid });
				return { decision: approved ? 'accept' : 'decline' };
			}
			case 'item/fileChange/requestApproval': {
				if (!run) return { decision: 'cancel' };
				const call = item ? describe(item) : undefined;
				const files = (call?.input['files'] as string[] | undefined) ?? [];
				const { approved } = await run.turn.ask({
					id,
					tool: 'files.edit',
					input: call?.input ?? {},
					access: ['write'],
					summary: `Change ${files.join(', ') || 'files'}${params['grantRoot'] ? ` and allow writing in ${params['grantRoot']}` : ''}`,
					valid,
				});
				return { decision: approved ? 'accept' : 'decline' };
			}
			case 'item/permissions/requestApproval': {
				if (!run) return { permissions: {}, scope: 'turn' };
				const { approved } = await run.turn.ask({
					id,
					tool: 'permissions',
					input: { permissions: params['permissions'] ?? {} },
					access: ['write', 'network'],
					summary: params['reason'] ?? 'Give Codex more permissions for this turn',
					valid,
				});
				return { permissions: approved ? params['permissions'] : {}, scope: 'turn' };
			}
			case 'item/tool/requestUserInput':
				return { answers: {} };
			case 'mcpServer/elicitation/request':
				return { action: 'decline', content: null };
			default:
				throw new RpcError(-32601, `${method} is not supported by wawCode.`);
		}
	}
}

function describe(item: Item): { tool: string; input: Record<string, unknown> } | undefined {
	switch (item.type) {
		case 'commandExecution':
			return { tool: 'shell', input: { command: item['command'], cwd: item['cwd'] } };
		case 'fileChange':
			return { tool: 'files.edit', input: { files: ((item['changes'] ?? []) as Array<{ path: string }>).map((change) => change.path), diff: diffOf(item) } };
		case 'mcpToolCall':
			return { tool: `${item['server']}.${item['tool']}`, input: item['arguments'] && typeof item['arguments'] === 'object' && !Array.isArray(item['arguments']) ? item['arguments'] : {} };
		case 'webSearch':
			return { tool: 'web.search', input: { query: item['query'] ?? '' } };
		case 'imageGeneration':
			return { tool: 'image.generate', input: item['revisedPrompt'] ? { prompt: item['revisedPrompt'] } : {} };
		default:
			return undefined;
	}
}

const diffOf = (item: Item) => ((item['changes'] ?? []) as Array<{ path: string; diff?: string }>).map((change) => `${change.path}\n${change.diff ?? ''}`.trim()).join('\n\n');

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
