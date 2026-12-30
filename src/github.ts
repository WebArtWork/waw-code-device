import { execFile } from 'node:child_process';

/**
 * Whether agents of this computer can use GitHub: the name of the account that the `gh` command is signed in with, or
 * why there is none. The app reads the same words.
 */
export type GithubStatus = string;
export const SIGNED_OUT = '!signed-out';
export const NOT_INSTALLED = '!not-installed';

/** GitHub takes no longer comment. */
export const MAX_COMMENT = 65_000;
const TARGET = /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})#([1-9]\d{0,9})$/;
const LOGIN = /^[A-Za-z0-9_-]{1,60}$/;
const ANSWER_MS = 20_000;
/** Nobody waits longer than this to hear whether the device runs; `gh` goes on and the next question gets its answer. */
const SOON_MS = 1500;
/** An account that works is asked about rarely, a missing one again soon. */
const KNOWN_MS = 5 * 60_000;
const MISSING_MS = 25_000;

/** "owner/name#25", an issue or a pull request. */
export const isTarget = (value: unknown): value is string => typeof value === 'string' && TARGET.test(value) && !/\/\.{1,2}#/.test(value);

export type RunGh = (args: string[], input?: string) => Promise<string>;

const runGh: RunGh = (args, input) =>
	new Promise((done, refuse) => {
		const child = execFile('gh', args, { timeout: ANSWER_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' } }, (error, stdout, stderr) =>
			error ? refuse(Object.assign(new Error(stderr.trim() || error.message), { code: error.code })) : done(stdout.trim()),
		);
		// `gh` may be missing, or end before it has read everything.
		child.stdin?.on('error', () => undefined);
		child.stdin?.end(input ?? '');
	});

/** GitHub through the `gh` command of this computer and the account that its person signed in there. */
export class Github {
	private known?: GithubStatus;
	private at = 0;
	private asking?: Promise<GithubStatus | undefined>;
	/** Grows with each sign-in: an answer that was asked for before it counts for nothing. */
	private round = 0;

	constructor(
		private readonly run: RunGh = runGh,
		private readonly soonMs = SOON_MS,
	) {}

	/** Soon, so perhaps the last answer. Undefined while it is not known. */
	async status(): Promise<GithubStatus | undefined> {
		let timer: NodeJS.Timeout | undefined;
		const late = new Promise<GithubStatus | undefined>((done) => (timer = setTimeout(() => done(this.known), this.soonMs)));
		return Promise.race([this.check(), late]).finally(() => clearTimeout(timer));
	}

	/** Waits for `gh`. Without a connection the last answer stays. */
	async check(): Promise<GithubStatus | undefined> {
		if (this.known !== undefined && Date.now() - this.at < (this.known.startsWith('!') ? MISSING_MS : KNOWN_MS)) return this.known;
		if (!this.asking) {
			const asking: Promise<GithubStatus | undefined> = this.ask(this.round).finally(() => {
				if (this.asking === asking) this.asking = undefined;
			});
			this.asking = asking;
		}
		return this.asking;
	}

	/** After a sign-in: the next question goes to `gh`. */
	forget(): void {
		this.at = 0;
		this.round++;
		this.asking = undefined;
	}

	private async ask(round: number): Promise<GithubStatus | undefined> {
		let answer: GithubStatus;
		try {
			const login = await this.run(['api', 'user', '--hostname', 'github.com', '--jq', '.login']);
			if (!LOGIN.test(login)) return this.known;
			answer = login;
		} catch (error) {
			const { code, message } = error as { code?: unknown; message: string };
			if (code === 'ENOENT') answer = NOT_INSTALLED;
			else if (code === 4 || /gh auth login|HTTP 401/.test(message)) answer = SIGNED_OUT;
			else return this.known;
		}
		if (round === this.round) {
			this.known = answer;
			this.at = Date.now();
		}
		return this.known;
	}

	/** Writes a comment under an issue or a pull request, as the account of this computer. */
	async comment(target: string, body: string): Promise<void> {
		const [, repository, number] = TARGET.exec(target) ?? [];
		if (!repository || !isTarget(target)) throw new Error('Not an issue or a pull request.');
		if (!body.trim() || body.length > MAX_COMMENT) throw new Error('The comment is empty or too long.');
		try {
			// Through the input: the text can be longer than a command line, and is never read as an option.
			await this.run(['api', '--hostname', 'github.com', '--method', 'POST', `repos/${repository}/issues/${number}/comments`, '--input', '-', '--silent'], JSON.stringify({ body }));
		} catch (error) {
			this.forget();
			const { code, message } = error as { code?: unknown; message: string };
			if (code === 'ENOENT' || code === 4 || /HTTP 401/.test(message)) throw new Error('This device is not signed in to GitHub. Run on it: waw-code-device github');
			if (/HTTP 40[34]/.test(message)) throw new Error('The GitHub account of this device may not comment there.');
			throw new Error('GitHub did not take the comment.');
		}
	}
}
