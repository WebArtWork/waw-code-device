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

/** `codex app-server` over its standard input and output: one JSON message per line. */
export class CodexRpc {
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
	) {
		this.child = spawn(command.file, [...command.args, '-c', 'cli_auth_credentials_store="file"', 'app-server'], {
			env,
			windowsHide: true,
			detached: process.platform !== 'win32',
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		createInterface({ input: this.child.stdout! }).on('line', (line) => this.read(line));
		this.child.stderr!.on('data', (data: Buffer) => (this.lastError = `${this.lastError}${data}`.slice(-2000)));
		this.child.stdin!.on('error', () => undefined);
		this.child.on('error', (error) => this.end(error.message));
		this.child.on('exit', (code) => this.end(`Codex stopped (code ${code}). ${this.lastError.trim().split('\n').at(-1) ?? ''}`.trim()));
	}

	get closed(): boolean {
		return this.ended;
	}

	request<T = any>(method: string, params?: Params, timeoutMs = 60_000): Promise<T> {
		if (this.ended) return Promise.reject(new Error('Codex is not running.'));
		const id = ++this.next;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.waiting.delete(id);
				reject(new Error(`Codex did not answer ${method}.`));
			}, timeoutMs);
			const settle = <A>(then: (value: A) => void) => (value: A) => {
				clearTimeout(timer);
				then(value);
			};
			this.waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
			this.write({ id, method, ...(params ? { params } : {}) });
		});
	}

	notify(method: string): void {
		this.write({ method });
	}

	close(): void {
		this.end('Stopped.');
		killTree(this.child);
	}

	private write(message: unknown): void {
		if (this.ended) return;
		this.child.stdin!.write(`${JSON.stringify(message)}\n`);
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
