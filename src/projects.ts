import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rename, rm } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { AgentClient } from '@wawjs/ai-client';
import type { RelayProject } from './relay/model.js';

const CLONE_MS = 10 * 60_000;
const QUICK_MS = 60_000;
/** Copies made at the same time. */
const AT_ONCE = 3;
/** Repositories that are described to the agent; a local model has little room. */
const DESCRIBED = 20;

export type Run = (file: string, args: string[], options: { cwd?: string; timeoutMs: number; signal?: AbortSignal }) => Promise<string>;

/** Nobody can answer a question here, so git and gh fail instead of asking for a password. */
const run: Run = (file, args, { cwd, timeoutMs, signal }) =>
	new Promise((done, refuse) => {
		execFile(
			file,
			args,
			{ cwd, timeout: timeoutMs, signal, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GH_PROMPT_DISABLED: '1' } },
			(error, stdout, stderr) => (error ? refuse(new Error(stderr.trim().split('\n').at(-1) || error.message)) : done(stdout.trim())),
		);
	});

/** One plain line, which cannot close the block it stands in. */
const line = (text: string, max: number) => text.replace(/[<>\s]+/g, ' ').trim().slice(0, max);

export interface PreparedProject {
	/** The project's folder, relative to the agent's root. */
	folder: string;
	/** What the agent is told, to go after the person's message. */
	note: string;
}

interface Copy {
	repository: string;
	folder?: string;
	about?: string;
	error?: string;
}

/** A folder for each wawCode project, with a copy of each of its GitHub repositories. */
export class ProjectFolders {
	/** One at a time for a project: two sessions must not make the same copy. */
	private readonly busy = new Map<string, Promise<unknown>>();

	constructor(private readonly run_: Run = run) {}

	/** `refresh` also brings copies without changes up to date. It never throws for a repository that cannot be copied. */
	prepare(root: string, project: RelayProject, options: { refresh: boolean; signal?: AbortSignal }): Promise<PreparedProject> {
		const key = `${root}\n${project.id}`;
		const job = (this.busy.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => this.make(root, project, options));
		this.busy.set(key, job);
		const end = () => {
			if (this.busy.get(key) === job) this.busy.delete(key);
		};
		job.then(end, end);
		const { signal } = options;
		if (!signal) return job;
		// Stopped while another session still copies: nobody waits for that copy.
		return new Promise((done, refuse) => {
			const stop = () => refuse(signal.reason);
			if (signal.aborted) return stop();
			signal.addEventListener('abort', stop, { once: true });
			job.then(done, refuse).finally(() => signal.removeEventListener('abort', stop));
		});
	}

	private async make(root: string, project: RelayProject, { refresh, signal }: { refresh: boolean; signal?: AbortSignal }): Promise<PreparedProject> {
		await mkdir(root, { recursive: true });
		// Of the whole id, and in small letters: Windows and macOS do not tell "Ab" from "aB" in a name.
		const mark = `-${createHash('sha256').update(project.id).digest('hex').slice(0, 12)}`;
		// Found by its id, so a renamed project keeps its folder.
		const folder =
			(await readdir(root, { withFileTypes: true })).find((one) => one.isDirectory() && one.name.endsWith(mark))?.name ??
			`${project.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project'}${mark}`;
		const home = join(root, folder);
		await mkdir(home, { recursive: true });
		const copies: Copy[] = project.repositories.map((repository) => ({ repository }));
		const waiting = [...copies];
		const taken = new Set<string>();
		await Promise.all(
			Array.from({ length: AT_ONCE }, async () => {
				for (let copy = waiting.shift(); copy; copy = waiting.shift()) {
					signal?.throwIfAborted();
					try {
						copy.folder = await this.copy(home, copy.repository, taken, refresh, signal);
						copy.about = await about(join(home, copy.folder));
					} catch (error) {
						signal?.throwIfAborted();
						copy.error = error instanceof Error ? error.message : String(error);
					}
				}
			}),
		);
		const gh = copies.length > 0 && (await this.run_('gh', ['auth', 'status', '--hostname', 'github.com'], { timeoutMs: QUICK_MS, signal }).then(() => true, () => false));
		signal?.throwIfAborted();
		return { folder, note: describe(project, home, copies, gh) };
	}

	private async copy(home: string, repository: string, taken: Set<string>, refresh: boolean, signal?: AbortSignal): Promise<string> {
		const [owner, name] = repository.split('/') as [string, string];
		const git = (cwd: string, ...args: string[]) => this.run_('git', args, { cwd, timeoutMs: QUICK_MS, signal });
		// Two owners may have a repository of the same name.
		for (const folder of [name, `${owner}-${name}`]) {
			const path = join(home, folder);
			if (taken.has(folder.toLowerCase())) continue;
			if (existsSync(path)) {
				const origin = existsSync(join(path, '.git')) ? await git(path, 'remote', 'get-url', 'origin').catch(() => '') : '';
				if (!origin.toLowerCase().replace(/\.git$/, '').endsWith(`github.com/${repository.toLowerCase()}`) && !origin.toLowerCase().replace(/\.git$/, '').endsWith(`github.com:${repository.toLowerCase()}`)) continue;
				taken.add(folder.toLowerCase());
				// Only a copy nobody works in; without a connection it stays as it is.
				if (refresh) await this.update(path, git).catch(() => undefined);
				return folder;
			}
			taken.add(folder.toLowerCase());
			const part = join(home, `.copy-${randomBytes(4).toString('hex')}`);
			try {
				await this.run_('git', ['-c', 'core.longpaths=true', 'clone', '--quiet', '--filter=blob:none', '--', `https://github.com/${repository}.git`, part], { timeoutMs: CLONE_MS, signal });
				await moved(part, path);
			} catch (error) {
				await rm(part, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
				throw error;
			}
			return folder;
		}
		throw new Error('another folder has its name');
	}

	private async update(path: string, git: (cwd: string, ...args: string[]) => Promise<string>): Promise<void> {
		const main = (await git(path, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')).replace(/^origin\//, '');
		if ((await git(path, 'branch', '--show-current')) !== main || (await git(path, 'status', '--porcelain'))) return;
		await git(path, 'pull', '--quiet', '--ff-only');
	}
}

/** Windows refuses while a virus scanner still reads the new files. */
async function moved(from: string, to: string): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await rename(from, to);
		} catch (error) {
			if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as { code?: string }).code ?? '')) throw error;
			await new Promise((done) => setTimeout(done, 50 + attempt * 50));
		}
	}
}

/** What a repository is, in a line: enough to tell a website from a library. */
async function about(path: string): Promise<string> {
	const home = await realpath(path);
	/** A repository can hold links to files of this computer, and what is read here goes to the agent without asking. */
	const own = async (name: string) => {
		const real = await realpath(join(home, name));
		if (!real.startsWith(home + sep) || (real + sep).startsWith(join(home, '.git') + sep)) throw new Error('outside the copy');
		return real;
	};
	const read = (file: string) => own(file).then((real) => readFile(real, 'utf8')).catch(() => '');
	let text = '';
	try {
		text = String((JSON.parse(await read('package.json')) as { description?: unknown }).description ?? '');
	} catch {
		// No package.json: the README says it.
	}
	text ||= (await read('README.md')).split(/\r?\n/).find((one) => /^[A-Za-zА-Яа-яІіЇїЄє]/.test(one.trim())) ?? '';
	const parts = [line(text, 160)];
	for (const folder of ['src/app/pages', 'src/pages', 'app/pages']) {
		const pages = await own(folder).then((real) => readdir(real, { withFileTypes: true })).catch(() => []);
		const names = pages.map((one) => one.name.replace(/\.\w+$/, '')).filter((name) => !name.startsWith('.'));
		if (!names.length) continue;
		parts.push(`pages in ${folder}: ${line(names.slice(0, 12).join(', '), 200)}${names.length > 12 ? ', ...' : ''}`);
		break;
	}
	return parts.filter(Boolean).join('; ');
}

function describe(project: RelayProject, home: string, copies: Copy[], gh: boolean): string {
	const lines = [`The wawCode project "${line(project.name, 80)}". Its folder: ${home}`];
	if (!copies.length) lines.push('It has no repositories yet. If the task needs one, ask the person to add it to the project.');
	else {
		lines.push('Its GitHub repositories, each copied to a folder there:');
		for (const { repository, folder, about: text, error } of copies.slice(0, DESCRIBED)) {
			lines.push(`- ${repository}: ${folder ? `folder ${folder}${text ? `; ${text}` : ''}` : `not on this computer (${line(error ?? '', 160)})`}`);
		}
		if (copies.length > DESCRIBED) lines.push(`- and ${copies.length - DESCRIBED} more: ${copies.slice(DESCRIBED).map(({ repository }) => repository).join(', ')}`);
		lines.push(
			'When the message does not name a repository, choose it yourself from this list; look into those that could fit. Say which one you chose. Ask only when it is still unclear.',
			gh
				? 'The gh command is signed in: use it for GitHub, for example `gh issue create --repo owner/name --title "..." --body "..."`.'
				: 'The gh command is not signed in on this computer, so issues and pull requests cannot be made from here. If the task needs one, say that the person has to run `gh auth login` on it.',
		);
	}
	return `<project>\n${lines.join('\n')}\n</project>`;
}

/** Gives a new session the project's folder. One that has begun keeps its own: its conversation is tied to it. */
export async function moveIn(client: Pick<AgentClient, 'getSession' | 'updateSession' | 'listProjects' | 'createProject'>, sessionId: string, name: string, folder: string): Promise<void> {
	const session = await client.getSession(sessionId);
	if (session.projectId || session.messages.length) return;
	const known = (await client.listProjects()).projects.find((one) => one.folder === folder) ?? (await client.createProject({ name, folder }));
	await client.updateSession(sessionId, { projectId: known.id });
}
