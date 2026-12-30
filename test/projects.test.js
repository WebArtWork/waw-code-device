import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, readdir, readFile, writeFile, symlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { AgentClient } from '@wawjs/ai-client';
import { Agent, defineProvider, MemoryProjectStore, MemorySessionStore } from '@wawjs/ai-core';
import { patientFetch } from '../dist/fetch.js';
import { moveIn, ProjectFolders } from '../dist/projects.js';
import { RelayBridge } from '../dist/relay/bridge.js';
import { parseCommand, parseProject } from '../dist/relay/model.js';
import { folder, until } from './helpers.js';

const exec = promisify(execFile);
const git = (cwd, ...args) => exec('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd });

/** Repositories on this disk that the clones take instead of GitHub; `gh` answers as told. */
async function github(t, gh = true) {
	const root = await folder(t);
	const base = `${pathToFileURL(root).href}/`;
	return {
		calls: [],
		async add(repository, files) {
			const path = join(root, `${repository}.git`);
			await mkdir(path, { recursive: true });
			await git(path, 'init', '-q', '-b', 'master');
			await this.commit(repository, files);
		},
		async commit(repository, files) {
			const path = join(root, `${repository}.git`);
			for (const [name, text] of Object.entries(files)) {
				await mkdir(join(path, name, '..'), { recursive: true });
				await writeFile(join(path, name), text);
			}
			await git(path, 'add', '.');
			await git(path, 'commit', '-qm', 'x');
		},
		run(file, args, { cwd, signal } = {}) {
			this.calls.push([file, ...args].join(' '));
			if (file === 'gh') return gh ? Promise.resolve('') : Promise.reject(new Error('no'));
			const online = args.includes('clone') || args.includes('pull');
			return exec(file, [...(online ? ['-c', `url.${base}.insteadOf=https://github.com/`] : []), ...args], { cwd, signal }).then(({ stdout }) => stdout.trim());
		},
	};
}

test('a project is read only with plain repositories', () => {
	assert.deepEqual(parseProject({ id: 'p1', name: ' Shop ', repositories: ['o/r', 'O/R', '../x', 'o/..', 'o/.git', '-o/r', 'o/r/x', 'https://github.com/o/r', 'o/r;x', 1, 'Web-Art/a.b_c'] }), {
		id: 'p1',
		name: 'Shop',
		repositories: ['O/R', 'Web-Art/a.b_c'],
	});
	for (const wrong of [undefined, null, 'x', {}, { id: '../x', repositories: [] }, { id: 'p1', repositories: 'o/r' }]) assert.equal(parseProject(wrong), undefined);
	const project = { id: 'p1', name: 'Shop', repositories: ['o/r'] };
	assert.deepEqual(parseCommand('c1', { type: 'message', sessionId: 's1', text: 'go', project }).project, project);
	assert.equal(parseCommand('c1', { type: 'cancel', sessionId: 's1', project }).project, undefined);
});

test('a project gets a folder with its repositories, and the agent learns what they are', async (t) => {
	const root = await folder(t);
	const hub = await github(t);
	await hub.add('o/site', { 'package.json': '{"description":"The <b>shop</b> site"}', 'src/app/pages/cart/a.ts': '', 'src/app/pages/landing/a.ts': '' });
	await hub.add('o/lib', { 'README.md': '# lib\n\nHelpers for dates.\n' });
	await hub.add('p/lib', { 'README.md': '# other\n' });
	const folders = new ProjectFolders(hub.run.bind(hub));
	const project = { id: 'AbCdEfGhIj', name: 'My Shop!', repositories: ['o/site', 'o/lib', 'p/lib', 'o/missing'] };
	const made = await folders.prepare(root, project, { refresh: true });
	assert.match(made.folder, /^my-shop-[0-9a-f]{12}$/);
	assert.deepEqual((await readdir(join(root, made.folder))).sort(), ['lib', 'p-lib', 'site']);
	assert.match(made.note, /^<project>\nThe wawCode project "My Shop!"/);
	assert.match(made.note, /- o\/site: folder site; The b shop \/b site; pages in src\/app\/pages: cart, landing\n/);
	assert.match(made.note, /- o\/lib: folder lib; Helpers for dates\.\n- p\/lib: folder p-lib\n- o\/missing: not on this computer \(/);
	assert.match(made.note, /gh issue create/);
	assert.match(made.note, /<\/project>$/);

	// Renamed, and with news on GitHub: the same folder, and only a copy without changes moves on.
	await hub.commit('o/site', { 'new.txt': 'new' });
	await hub.commit('o/lib', { 'new.txt': 'new' });
	await writeFile(join(root, made.folder, 'lib', 'mine.txt'), 'mine');
	const again = await folders.prepare(root, { ...project, name: 'Other', repositories: project.repositories.slice(0, 3) }, { refresh: true });
	assert.equal(again.folder, made.folder);
	assert.equal(await readFile(join(root, made.folder, 'site', 'new.txt'), 'utf8'), 'new');
	await assert.rejects(access(join(root, made.folder, 'lib', 'new.txt')));
	assert.equal(hub.calls.filter((call) => call.includes('clone')).length, 4);
});

test('sessions that start together make one copy, and a stopped one leaves nothing half done', async (t) => {
	const root = await folder(t);
	const hub = await github(t, false);
	await hub.add('o/site', { 'a.txt': 'a' });
	const folders = new ProjectFolders(hub.run.bind(hub));
	const project = { id: 'p1', name: 'Магазин', repositories: ['o/site'] };
	const stopped = new AbortController();
	stopped.abort();
	await assert.rejects(folders.prepare(root, project, { refresh: true, signal: stopped.signal }));
	const [one, two] = await Promise.all([folders.prepare(root, project, { refresh: true }), folders.prepare(root, project, { refresh: true })]);
	assert.match(one.folder, /^project-[0-9a-f]{12}$/);
	assert.equal(one.note, two.note);
	assert.match(one.note, /gh auth login/);
	assert.equal(hub.calls.filter((call) => call.includes('clone')).length, 1);
	assert.deepEqual(await readdir(join(root, one.folder)), ['site']);
});

test('projects whose ids look alike never share a folder', async (t) => {
	const root = await folder(t);
	const folders = new ProjectFolders(async () => '');
	const names = [];
	for (const id of ['abcdefgh111', 'abcdefgh222', 'ABCDEFGH111']) names.push((await folders.prepare(root, { id, name: 'Shop', repositories: [] }, { refresh: true })).folder.toLowerCase());
	assert.equal(new Set(names).size, 3);
});

test('only a session that has not begun moves into the folder', async (t) => {
	const root = await folder(t);
	const seen = [];
	const agent = new Agent({
		name: 'A', cwd: root, workspaces: root, sessions: new MemorySessionStore(), projects: new MemoryProjectStore(),
		provider: defineProvider({ name: 'p', model: 'm', async *chat({ system }) { seen.push(system); yield { type: 'text', delta: 'ok' }; } }),
	});
	const server = await agent.serve({ port: 0, token: 'x' });
	t.after(() => server.close());
	const client = new AgentClient({ url: server.url, token: 'x' }, patientFetch);
	const say = async (id) => { for await (const event of client.sendMessage(id, 'go')) void event; };
	const [old, fresh, second] = [await client.createSession(), await client.createSession(), await client.createSession()];
	await say(old.id);
	for (const { id } of [old, fresh, second]) await moveIn(client, id, 'Shop', 'shop-p1');
	await say(fresh.id);
	assert.equal((await client.listProjects()).projects.length, 1);
	assert.equal((await client.getSession(old.id)).projectId, undefined);
	assert.match(seen.at(-1), /shop-p1/);
});

/** A bridge with these commands; the agent asks once and ends when it is answered. */
async function relay(commands, options = {}) {
	const seen = { prompts: [], approved: [], log: [], updates: [] };
	let push;
	let answered;
	const bridge = new RelayBridge({
		store: {
			announce: async () => {}, removeDevice: async () => {}, upsertSession: async () => {},
			watchCommands: async (_id, onCommands) => { push = (command) => onCommands([{ status: 'pending', type: 'message', sessionId: 's1', text: 'Go', ...command }], []); return () => {}; },
			updateCommand: async (_device, id, change) => void seen.updates.push(`${id} ${change.status}`),
			appendLog: async (_device, _session, entries) => void seen.log.push(...entries),
		},
		client: {
			approve: async (_id, answer) => { seen.approved.push(answer); answered(); },
			cancel: async () => {},
			async *sendMessage(sessionId, text) {
				seen.prompts.push(text);
				if (options.refuse?.()) throw new Error('connection refused');
				if (options.fail?.()) { yield { type: 'text', sessionId, delta: 'The old conversation is lost.' }; yield { type: 'error', sessionId, code: 'provider_error', message: 'x' }; yield { type: 'done', sessionId, stopReason: 'error' }; return; }
				const wait = new Promise((resolve) => (answered = resolve));
				yield { type: 'approval_request', sessionId, callId: 'k1', tool: 'shell', input: {}, access: ['execute'], summary: 'run' };
				await wait;
				yield { type: 'done', sessionId, stopReason: 'end' };
			},
		},
		device: { id: 'd1', name: 'PC', platform: 'Test', agentName: 'Codex' },
		allowRemoteApprovals: () => false, flushMs: 1, ...options,
	});
	await bridge.start();
	for (const command of commands) {
		push(command);
		if (!command.open) await until(() => seen.updates.includes(`${command.id} done`));
	}
	return { bridge, seen, push: (command) => push(command) };
}
const project = { id: 'p1', name: 'Shop', repositories: ['o/r'] };

test('a session of a project works without asking when the device allows it, a review never does', async () => {
	const { bridge, seen, push } = await relay([{ id: 'c1', project }], { autoApprove: () => true, prepare: async () => 'NOTE' });
	assert.deepEqual(seen.approved, [{ callId: 'k1', approved: true }]);
	assert.ok(!seen.log.some((entry) => entry.type === 'approval_request'));
	push({ id: 'c2' });
	await until(() => bridge.pending.length === 1);
	assert.equal(seen.approved.length, 1);
	await bridge.stop();
	const strict = await relay([{ id: 'c1', project, open: true }], { autoApprove: () => false });
	await until(() => strict.bridge.pending.length === 1);
	assert.equal(strict.seen.approved.length, 0);
	await strict.bridge.stop();
	// The driver trims a command, so a space before it changes nothing; also when the project is told already.
	for (const text of ['/review', ' \n/review the last commit']) {
		for (const before of [[], [{ id: 'c0', project }]]) {
			const review = await relay([...before, { id: 'c1', project, text, open: true }], { autoApprove: () => true, prepare: async () => 'NOTE' });
			await until(() => review.bridge.pending.length === 1);
			assert.equal(review.seen.approved.length, before.length);
			assert.equal(review.seen.prompts.at(-1), text);
			await review.bridge.stop();
		}
	}
});

test('the agent hears about the project first and when it changed; the log keeps the words of the person', async () => {
	let note = 'ONE';
	const firsts = [];
	const { bridge, seen, push } = await relay([{ id: 'c0', project, text: '/compact' }, { id: 'c1', project }, { id: 'c2', project }], {
		autoApprove: () => true,
		prepare: async (_project, _session, { first }) => { firsts.push(first); if (note === 'FAIL') throw new Error('x'); return note; },
	});
	for (const [id, next] of [['c3', 'TWO'], ['c4', 'FAIL']]) {
		note = next;
		push({ id, project });
		await until(() => seen.updates.includes(`${id} done`));
	}
	assert.deepEqual(seen.prompts, ['/compact', 'Go\n\nONE', 'Go', 'Go\n\nTWO', 'Go']);
	assert.deepEqual(firsts, [true, true, false, false, false]);
	assert.ok(seen.log.filter((entry) => entry.kind === 'user').every((entry) => ['Go', '/compact'].includes(entry.text)));
	await bridge.stop();
});

test('stopping while the repositories are copied never asks the agent', async () => {
	const { bridge, seen, push } = await relay([{ id: 'c1', project, open: true }], {
		prepare: (_project, _session, { signal }) => new Promise((_done, refuse) => signal.addEventListener('abort', () => refuse(signal.reason))),
	});
	await until(() => seen.log.length === 1);
	await new Promise((done) => setTimeout(done, 20));
	push({ id: 'c2', type: 'cancel' });
	await until(() => seen.updates.includes('c1 done') && seen.updates.includes('c2 done'));
	assert.deepEqual(seen.prompts, []);
	assert.match(seen.log.at(-1).json, /cancelled/);
	await bridge.stop();
});

test('the patient connection sends, streams, and stops', async (t) => {
	const server = createServer((req, res) => {
		if (req.url === '/none') return res.writeHead(204).end();
		let body = '';
		req.on('data', (part) => (body += part)).on('end', () => {
			res.writeHead(201, { 'x-a': 'b' });
			res.write(`${req.method} ${req.headers['x-in']} ${body}`);
			if (req.url === '/open') return;
			res.end('!');
		});
	});
	await new Promise((done) => server.listen(0, '127.0.0.1', done));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const url = `http://127.0.0.1:${server.address().port}`;
	const answer = await patientFetch(`${url}/`, { method: 'POST', headers: { 'x-in': 'y' }, body: 'привіт' });
	assert.deepEqual([answer.status, answer.headers.get('x-a'), await answer.text()], [201, 'b', 'POST y привіт!']);
	assert.equal((await patientFetch(`${url}/none`)).body, null);
	const stop = new AbortController();
	const open = await patientFetch(`${url}/open`, { signal: stop.signal });
	const reader = open.body.getReader();
	await reader.read();
	stop.abort();
	await assert.rejects(reader.read());
	server.closeAllConnections();
	await assert.rejects(patientFetch('http://127.0.0.1:1/'));
});

test('a redirect is followed like fetch does, without the credentials for another server', async (t) => {
	const start = async (answer) => {
		const server = createServer((req, res) => {
			let body = '';
			req.on('data', (part) => (body += part)).on('end', () => answer(req, res, body));
		});
		await new Promise((done) => server.listen(0, '127.0.0.1', done));
		t.after(() => (server.closeAllConnections(), server.close()));
		return `http://127.0.0.1:${server.address().port}`;
	};
	const echo = (req, res, body) => res.end(`${req.method} ${req.url} ${body} ${req.headers.authorization ?? '-'}`);
	const other = await start(echo);
	const url = await start((req, res, body) => {
		const [, status, to] = /^\/(\d+)\/(.+)$/.exec(req.url) ?? [];
		if (!status) return echo(req, res, body);
		res.writeHead(Number(status), { location: to === 'other' ? `${other}/end` : to === 'loop' ? req.url : to === 'file' ? 'file:///etc/hosts' : '/end' }).end('moved');
	});
	const post = async (path) => (await patientFetch(url + path, { method: 'POST', body: 'hi', headers: { authorization: 'Bearer x', 'content-type': 'text/plain' } })).text();
	assert.equal(await post('/307/here'), 'POST /end hi Bearer x');
	assert.equal(await post('/308/other'), 'POST /end hi -');
	assert.equal(await post('/302/here'), 'GET /end  Bearer x');
	await assert.rejects(post('/307/loop'), /Too many/);
	await assert.rejects(post('/307/file'), /not HTTP/);
	const stop = new AbortController();
	const whole = await patientFetch(url, { signal: stop.signal });
	await new Promise((done) => setTimeout(done, 100));
	stop.abort();
	await assert.rejects(whole.text(), { name: 'AbortError' });
});

test('a message that did not reach the agent is sent again with the project', async () => {
	let down = true;
	const { bridge, seen, push } = await relay([], { autoApprove: () => true, prepare: async () => 'NOTE', refuse: () => down });
	push({ id: 'c1', project });
	await until(() => seen.updates.some((update) => /^c1 (done|error)$/.test(update)));
	down = false;
	push({ id: 'c2', project });
	await until(() => seen.updates.includes('c2 done'));
	assert.deepEqual(seen.prompts, ['Go\n\nNOTE', 'Go\n\nNOTE']);
	await bridge.stop();
});

test('a turn that failed before the agent answered does not count as told', async () => {
	let failing = true;
	const { bridge, seen, push } = await relay([], { autoApprove: () => true, prepare: async () => 'NOTE', fail: () => failing });
	push({ id: 'c1', project });
	await until(() => seen.updates.includes('c1 done'));
	failing = false;
	push({ id: 'c2', project });
	await until(() => seen.updates.includes('c2 done'));
	assert.deepEqual(seen.prompts, ['Go\n\nNOTE', 'Go\n\nNOTE']);
	await bridge.stop();
});

test('Stop reaches every message that is still being prepared', async () => {
	let waiting = 0;
	const { bridge, seen, push } = await relay([], {
		prepare: (_project, _session, { signal }) => new Promise((_done, refuse) => { waiting++; signal.addEventListener('abort', () => refuse(signal.reason)); }),
	});
	push({ id: 'c1', project });
	push({ id: 'c2', project });
	await until(() => waiting === 2);
	push({ id: 'c3', type: 'cancel' });
	await until(() => ['c1 done', 'c2 done', 'c3 done'].every((one) => seen.updates.includes(one)));
	assert.deepEqual(seen.prompts, []);
	await bridge.stop();
});

test('a stopped session does not wait for the copy another one makes', async (t) => {
	const root = await folder(t);
	let finish;
	const folders = new ProjectFolders((file, args) => (args.includes('clone') ? new Promise((_done, refuse) => (finish = () => refuse(new Error('x')))) : Promise.resolve('')));
	const project = { id: 'p1', name: 'Shop', repositories: ['o/site'] };
	const first = folders.prepare(root, project, { refresh: true });
	await until(() => finish);
	const stopped = new AbortController();
	const second = folders.prepare(root, project, { refresh: true, signal: stopped.signal });
	stopped.abort();
	await assert.rejects(second, { name: 'AbortError' });
	finish();
	assert.match((await first).note, /not on this computer/);
});

test('links in a repository never bring files of the computer to the agent', async (t) => {
	const root = await folder(t);
	const secret = await folder(t);
	await writeFile(join(secret, 'README.md'), 'https://user:hunter2@example.com');
	const folders = new ProjectFolders(async (_file, args) => {
		if (!args.includes('clone')) return '';
		const copy = args.at(-1);
		await mkdir(join(copy, 'src'), { recursive: true });
		// A junction needs no rights on Windows; a link to a file may, so it is only tried.
		await symlink(secret, join(copy, 'src', 'pages'), 'junction');
		await mkdir(join(copy, '.git', 'hooks'), { recursive: true });
		await mkdir(join(copy, 'app'));
		await symlink(join(copy, '..', 'site', '.git'), join(copy, 'app', 'pages'), 'junction');
		await symlink(join(secret, 'README.md'), join(copy, 'README.md')).catch(() => undefined);
		return '';
	});
	const { note } = await folders.prepare(root, { id: 'p1', name: 'Shop', repositories: ['o/site'] }, { refresh: true });
	assert.match(note, /- o\/site: folder site/);
	assert.doesNotMatch(note, /hunter2|pages in/);
});
