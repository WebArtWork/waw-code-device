import assert from 'node:assert/strict';
import test from 'node:test';
import { Github, isTarget, NOT_INSTALLED, SIGNED_OUT } from '../dist/github.js';
import { RelayBridge } from '../dist/relay/bridge.js';
import { parseCommand } from '../dist/relay/model.js';
import { until } from './helpers.js';

const failure = (code, message = '') => Object.assign(new Error(message), { code });

test('the status is the account of gh, or why there is none', async () => {
	let answer = async () => 'octo-cat';
	let asked = 0;
	const github = new Github((args) => (asked++, answer(args)));
	assert.deepEqual(await Promise.all([github.status(), github.status()]), ['octo-cat', 'octo-cat']);
	assert.equal(asked, 1, 'asked once');
	for (const [error, expected] of [
		[failure(1, 'error connecting to api.github.com'), 'octo-cat'],
		[failure(4, 'please run: gh auth login'), SIGNED_OUT],
		[failure(1, 'gh: Bad credentials (HTTP 401)'), SIGNED_OUT],
		[failure('ENOENT'), NOT_INSTALLED],
	]) {
		answer = async () => Promise.reject(error);
		github.forget();
		assert.equal(await github.status(), expected);
	}
	assert.equal(await new Github(async () => Promise.reject(failure(1, 'offline'))).status(), undefined);
});

test('a comment goes to its issue through the input, and a failure says what to do', async () => {
	const calls = [];
	let error;
	const github = new Github(async (args, input) => { calls.push([args, input]); if (error) throw error; return ''; });
	await github.comment('o/r.x#25', '--help "ю"\n$(x)');
	assert.ok(calls[0][0].includes('repos/o/r.x/issues/25/comments'));
	assert.ok(!calls[0][0].join(' ').includes('--help'));
	assert.deepEqual(JSON.parse(calls[0][1]), { body: '--help "ю"\n$(x)' });
	for (const target of ['o/r', 'o/r#0', 'o/../x#1', 'o/..#1', '-X/r/x#1', 'o/r#1?x', 1]) {
		assert.equal(isTarget(target), false, String(target));
		await assert.rejects(github.comment(String(target), 'Hi'), /Not an issue/);
	}
	await assert.rejects(github.comment('o/r#1', ' '), /empty/);
	await assert.rejects(github.comment('o/r#1', 'x'.repeat(65_001)), /too long/);
	assert.equal(calls.length, 1);
	for (const [thrown, text] of [[failure(4), /waw-code-device github/], [failure(1, 'HTTP 403'), /may not comment/], [failure(1, 'HTTP 502'), /did not take/]]) {
		error = thrown;
		await assert.rejects(github.comment('o/r#1', 'Hi'), text);
	}
});

test('a device announces its account and posts a comment once; a shared one never does', async () => {
	assert.equal(parseCommand('c1', { type: 'comment', text: 'Hi' }), null);
	assert.equal(parseCommand('c1', { type: 'comment', text: ' ', target: 'o/r#1' }), null);
	const command = parseCommand('c1', { type: 'comment', status: 'pending', text: 'Hi', target: 'o/r#1' });
	assert.equal(command.target, 'o/r#1');
	for (const own of [true, false]) {
		const [posted, updates, announced] = [[], [], []];
		const bridge = new RelayBridge({
			store: {
				announce: async (device) => void announced.push(device), removeDevice: async () => {},
				watchCommands: async (_id, onCommands) => { onCommands([command], []); onCommands([command], []); return () => {}; },
				updateCommand: async (_device, _id, change) => void updates.push(change.status),
			},
			client: {}, device: { id: 'd1', name: 'PC', platform: '', agentName: '' }, allowRemoteApprovals: () => false,
			...(own ? { github: { status: async () => 'octo-cat', comment: async (...args) => void posted.push(args) } } : {}),
		});
		await bridge.start();
		await until(() => updates.length === 2);
		await bridge.stop();
		assert.deepEqual(updates, ['running', own ? 'done' : 'error']);
		assert.deepEqual(posted, own ? [['o/r#1', 'Hi']] : []);
		assert.equal(announced[0].github, own ? 'octo-cat' : undefined);
	}
});

test('a slow gh holds nobody up, and its answer is there the next time', async () => {
	let answer;
	const github = new Github(() => new Promise((done) => (answer = done)), 20);
	assert.equal(await github.status(), undefined);
	const whole = github.check();
	answer('octo-cat');
	assert.equal(await whole, 'octo-cat');
	assert.equal(await github.status(), 'octo-cat');
});

test('an answer from before the sign-in does not count after it', async () => {
	const answers = [];
	const github = new Github(() => new Promise((done, refuse) => answers.push({ done, refuse })));
	const before = github.check();
	github.forget();
	const after = github.check();
	assert.equal(answers.length, 2);
	answers[1].done('octo-cat');
	assert.equal(await after, 'octo-cat');
	answers[0].refuse(failure(4));
	await before;
	assert.equal(await github.check(), 'octo-cat');
});
