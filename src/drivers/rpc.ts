import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { killTree, type ToolCommand } from '../tools.js';

type Params = Record<string, any>;

export class RpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
	) {
		super(message);
	}
}

/** How one CLI speaks JSON-RPC. */
export interface Dialect {
	/** What the CLI is called in messages. */
	name: string;
	args: string[];
	/** Sent as `jsonrpc` with every message; Codex wants none. */
	version?: string;
	cwd?: string;
}

/** A CLI over its standard input and output: one JSON message per line. */
export class Rpc {
	private readonly child: ChildProcess;
	private readonly waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
	private next = 0;
	private ended = false;
	private lastError = '';

	constructor(
		command: ToolCommand,
		env: Record<string, string>,
		private readonly handlers: {
			notify: (method: string, params: Params) => void;
			/** Answers a question of the server, such as an approval. */
			answer: (method: string, params: Params) => Promise<unknown>;
			exit: (why: string) => void;
		},
		private readonly dialect: Dialect,
	) {
		this.child = spawn(command.file, [...command.args, ...dialect.args], {
			env,
			...(dialect.cwd ? { cwd: dialect.cwd } : {}),
			windowsHide: true,
			detached: process.platform !== 'win32',
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		createInterface({ input: this.child.stdout! }).on('line', (line) => this.read(line));
		this.child.stderr!.on('data', (data: Buffer) => (this.lastError = `${this.lastError}${data}`.slice(-2000)));
		this.child.stdin!.on('error', () => undefined);
		this.child.on('error', (error) => this.end(error.message));
		this.child.on('exit', (code) => this.end(`${dialect.name} stopped (code ${code}). ${this.lastError.trim().split('\n').at(-1) ?? ''}`.trim()));
	}

	get closed(): boolean {
		return this.ended;
	}

	/** `timeoutMs` 0 waits as long as the CLI runs. */
	request<T = any>(method: string, params?: Params, timeoutMs = 60_000): Promise<T> {
		if (this.ended) return Promise.reject(new Error(`${this.dialect.name} is not running.`));
		const id = ++this.next;
		return new Promise<T>((resolve, reject) => {
			const timer = timeoutMs > 0 && setTimeout(() => {
				this.waiting.delete(id);
				reject(new Error(`${this.dialect.name} did not answer ${method}.`));
			}, timeoutMs);
			const settle = <A>(then: (value: A) => void) => (value: A) => {
				if (timer) clearTimeout(timer);
				then(value);
			};
			this.waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
			this.write({ id, method, ...(params ? { params } : {}) });
		});
	}

	notify(method: string, params?: Params): void {
		this.write({ method, ...(params ? { params } : {}) });
	}

	close(): void {
		this.end('Stopped.');
		killTree(this.child);
	}

	private write(message: object): void {
		if (this.ended) return;
		this.child.stdin!.write(`${JSON.stringify(this.dialect.version ? { jsonrpc: this.dialect.version, ...message } : message)}\n`);
	}

	private end(why: string): void {
		if (this.ended) return;
		this.ended = true;
		for (const { reject } of this.waiting.values()) reject(new Error(why));
		this.waiting.clear();
		this.handlers.exit(why);
	}

	private read(line: string): void {
		// A stopped process may still say something: it must not reach the turns of the next one.
		if (this.ended) return;
		let message: { id?: number | string; method?: string; params?: Params; result?: unknown; error?: { code: number; message: string } };
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (message.method !== undefined && message.id !== undefined) {
			const { id, method } = message;
			this.handlers.answer(method, message.params ?? {}).then(
				(result) => this.write({ id, result }),
				(error: unknown) => this.write({ id, error: { code: error instanceof RpcError ? error.code : -32603, message: error instanceof Error ? error.message : String(error) } }),
			);
		} else if (message.method !== undefined) {
			this.handlers.notify(message.method, message.params ?? {});
		} else if (typeof message.id === 'number') {
			const waiting = this.waiting.get(message.id);
			this.waiting.delete(message.id);
			if (message.error) waiting?.reject(new RpcError(message.error.code, message.error.message));
			else waiting?.resolve(message.result);
		}
	}
}
