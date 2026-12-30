import assert from 'node:assert/strict';
import { access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { serveControl } from '../dist/control.js';
import { Device } from '../dist/device.js';
import { ClaudeDriver } from '../dist/drivers/claude.js';
import { CodexDriver } from '../dist/drivers/codex.js';
import { GrokDriver } from '../dist/drivers/grok.js';
import { Github } from '../dist/github.js';
import { Models } from '../dist/models.js';
import { fake, folder, until } from './helpers.js';

const noLink = { user: undefined, error: undefined, start: async () => undefined, stop: async () => undefined, signOut: async () => undefined };

async function open(home) {
	// Not the person's own project folder.
	await writeFile(join(home, 'device.json'), JSON.stringify({ workspaces: join(home, 'work') }), { flag: 'wx' }).catch(() => undefined);
	const device = new Device({
		home,
		link: noLink,
		github: new Github(async () => 'octo-cat'),
		models: new Models(() => undefined, async () => Promise.reject(new Error('no Ollama'))),
		makeDriver: (record, path, changed) => record.kind === 'claude' ? new ClaudeDriver(path, fake('claude'), changed) : new (record.kind === 'grok' ? GrokDriver : CodexDriver)(path, fake(record.kind), '1', changed),
	});
	await device.start();
	return device;
}

test('several accounts of each kind, each with its own agent, survive a restart', async (t) => {
	const home = await folder(t);
	let device = await open(home);
	t.after(() => device.stop());
	await device.update({ name: 'Test PC' });
	const work = await device.addAccount('codex', 'Work');
	const own = await device.addAccount('codex');
	const claude = await device.addAccount('claude');
	const grok = await device.addAccount('grok');
	assert.equal(grok.title, 'Grok: Main');
	assert.deepEqual((await device.state()).accountKinds, ['codex', 'claude', 'grok']);
	assert.deepEqual([work.title, own.title, claude.title], ['Codex: Work', 'Codex: Main', 'Claude: Main']);
	assert.equal(new Set([work.url, own.url, claude.url]).size, 3);
	await assert.rejects(device.addAccount('codex', 'work'), /already/);
	await until(async () => (await device.state()).accounts.every((a) => a.state === 'signed_out'));

	const agent = async (account, token = account.token) => fetch(`${account.url}/v1/sessions`, { headers: { authorization: `Bearer ${token}` } });
	assert.equal((await agent(work)).status, 200);
	assert.equal((await agent(work, own.token)).status, 401);

	await device.login(work.id, 'code');
	const signed = await until(async () => (await device.state()).accounts.find((a) => a.id === work.id && a.state === 'ready' && a.usage));
	assert.equal(signed.email, 'me@example.com');
	assert.equal((await device.state()).accounts.find((a) => a.id === own.id).state, 'signed_out');

	await device.stop();
	device = await open(home);
	const state = await device.state();
	assert.equal(state.name, 'Test PC');
	assert.equal(state.github, 'octo-cat');
	assert.deepEqual(state.accounts.map((a) => [a.id, a.url]), [work, own, claude, grok].map((a) => [a.id, a.url]));
	await until(async () => (await device.state()).accounts[0].state === 'ready');
	await device.removeAccount(work.id);
	assert.equal((await device.state()).accounts.length, 3);
	await assert.rejects(access(join(home, 'accounts', work.id)));
});

test('the control API needs its token and refuses other sites', async (t) => {
	const home = await folder(t);
	const device = await open(home);
	const { port, server } = await serveControl(device, { port: 0, token: 'secret' });
	t.after(async () => {
		server.closeAllConnections();
		server.close();
		await device.stop();
	});
	const call = (method, path, body, headers = { authorization: 'Bearer secret' }) =>
		fetch(`http://127.0.0.1:${port}/device/v1${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
	assert.equal((await call('GET', '/state', undefined, {})).status, 401);
	const evil = await call('GET', '/state', undefined, { authorization: 'Bearer secret', origin: 'https://evil.example' });
	assert.equal(evil.headers.get('access-control-allow-origin'), null);
	const app = await call('OPTIONS', '/state', undefined, { origin: 'capacitor-electron://localhost' });
	assert.equal(app.headers.get('access-control-allow-origin'), 'capacitor-electron://localhost');

	assert.equal((await call('PATCH', '/settings', { name: 'Server', allowRemoteApprovals: true })).status, 204);
	assert.equal((await call('POST', '/accounts', { kind: 'other' })).status, 400);
	const account = await (await call('POST', '/accounts', { kind: 'claude', name: 'Mine' })).json();
	await until(async () => (await device.state()).accounts[0].state === 'signed_out');
	const step = await (await call('POST', `/accounts/${account.id}/login`, { method: 'code' })).json();
	assert.equal(step.needsCode, true);
	assert.equal((await call('POST', `/accounts/${account.id}/code`, { code: 'good-code#state' })).status, 204);
	await until(async () => (await device.state()).accounts[0].state === 'ready');
	assert.equal((await call('PATCH', `/accounts/${account.id}`, { name: 'Ours' })).status, 204);
	const state = await (await call('GET', '/state')).json();
	assert.deepEqual([state.name, state.allowRemoteApprovals, state.accounts[0].title], ['Server', true, 'Claude: Ours']);
	assert.equal((await call('DELETE', '/accounts/nothing')).status, 404);
	assert.equal((await call('GET', '/nothing')).status, 404);
});

test('a device that is not linked cannot be shared', async (t) => {
	const device = await open(await folder(t));
	t.after(() => device.stop());
	assert.deepEqual((await device.state()).organizations, []);
	await assert.rejects(device.shareWith('Web Art Work'), /Link this device/);
	await assert.rejects(device.unshareWith('Web Art Work'), /Link this device/);
});
