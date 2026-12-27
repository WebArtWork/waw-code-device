import { exec, execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { AccountKind } from './store.js';

/** The official, unmodified CLIs, installed from npm into the device's own folder. */
const TOOLS: Record<AccountKind, { package: string; entry: string }> = {
	codex: { package: '@openai/codex', entry: 'bin/codex.js' },
	// The wrapper finds the platform's binary by itself, so it works when npm does not run install scripts.
	claude: { package: '@anthropic-ai/claude-code', entry: 'cli-wrapper.cjs' },
	grok: { package: '@xai-official/grok', entry: 'bin/grok' },
};

export interface ToolCommand {
	file: string;
	args: string[];
}

export class Tools {
	private readonly installing = new Map<AccountKind, Promise<void>>();

	constructor(private readonly home: string) {}

	private folder(kind: AccountKind): string {
		return join(this.home, 'tools', kind);
	}

	private packageFolder(kind: AccountKind): string {
		return join(this.folder(kind), 'node_modules', ...TOOLS[kind].package.split('/'));
	}

	version(kind: AccountKind): string | undefined {
		try {
			return (JSON.parse(readFileSync(join(this.packageFolder(kind), 'package.json'), 'utf8')) as { version: string }).version;
		} catch {
			return undefined;
		}
	}

	command(kind: AccountKind): ToolCommand {
		const entry = join(this.packageFolder(kind), TOOLS[kind].entry);
		if (!existsSync(entry)) throw new Error(`${TOOLS[kind].package} is not installed on this device.`);
		return { file: process.execPath, args: [entry] };
	}

	/** Installs the newest version. Two callers at once share one install. */
	install(kind: AccountKind): Promise<void> {
		const running = this.installing.get(kind);
		if (running) return running;
		const job = (async () => {
			const prefix = this.folder(kind);
			await mkdir(prefix, { recursive: true });
			await npm(['install', '--prefix', prefix, '--omit=dev', '--no-audit', '--no-fund', `${TOOLS[kind].package}@latest`]);
			this.command(kind);
		})().finally(() => this.installing.delete(kind));
		this.installing.set(kind, job);
		return job;
	}

	async ensure(kind: AccountKind): Promise<void> {
		if (!this.version(kind)) await this.install(kind);
	}
}

/** Runs npm. On Windows it is npm.cmd, which only cmd.exe can start. */
export function npm(args: string[], timeoutMs = 15 * 60_000): Promise<string> {
	return new Promise((done, reject) => {
		const settings = { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
		const finish = (error: Error | null, stdout: string, stderr: string) => {
			if (!error) return done(stdout);
			const why = `${stdout}${stderr}`.trim().split('\n').slice(-8).join('\n');
			reject(new Error(`npm ${args[0]} failed.\n${why || error.message}`));
		};
		if (process.platform === 'win32') {
			const line = ['npm', ...args]
				.map((arg) => {
					if (arg.includes('"') || arg.includes('%')) throw new Error(`${arg} cannot be passed to npm.`);
					return /[\s&|<>^()!,;=]/.test(arg) ? `"${arg}"` : arg;
				})
				.join(' ');
			exec(line, settings, finish);
		} else {
			execFile('npm', args, settings, finish);
		}
	});
}

/**
 * The environment of an account's CLI: the device's own, without API keys and settings of another sign-in, which
 * would silently win over the account's subscription.
 */
export function accountEnv(set: Record<string, string>, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const clean: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && !/^(OPENAI|CODEX|ANTHROPIC|CLAUDE|CLAUDECODE|GROK|XAI|WAW_CODE_DEVICE)(_|$)/i.test(key)) clean[key] = value;
	}
	return { ...clean, ...set };
}

/** Ends a process and everything it started. */
export function killTree(child: ChildProcess): void {
	if (!child.pid) return;
	const ended = () => child.exitCode !== null || child.signalCode !== null;
	if (process.platform === 'win32') {
		if (ended()) return;
		spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
		return;
	}
	const signal = (name: NodeJS.Signals) => {
		try {
			// The CLIs start in a process group of their own (detached), so their commands end with them.
			// The group can outlive the CLI itself, so it is asked even when the CLI has ended.
			process.kill(-child.pid!, name);
		} catch {
			if (!ended()) child.kill(name);
		}
	};
	signal('SIGINT');
	setTimeout(() => signal('SIGKILL'), 4000).unref();
}
