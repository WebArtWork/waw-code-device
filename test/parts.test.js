import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { readLinkCode } from '../dist/link.js';
import { fit, LOCAL_MODELS, Models, ollamaUrl } from '../dist/models.js';
import { RelayBridge } from '../dist/relay/bridge.js';
import { DeviceRemoved } from '../dist/relay/store.js';
import { nodeForService, systemUnit, userAutostart } from '../dist/service.js';
import { accountEnv, killTree } from '../dist/tools.js';
import { usageFromClaudeEvent, usageFromCodex } from '../dist/usage.js';
import { until } from './helpers.js';

const GB = 1024 ** 3;

test('an account never sees keys or settings of another sign-in', () => {
	assert.deepEqual(accountEnv({ CODEX_HOME: 'mine' }, { PATH: 'p', OPENAI_API_KEY: 'k', codex_home: 'x', ANTHROPIC_API_KEY: 'k', CLAUDECODE: '1', XAI_API_KEY: 'k', GROK_HOME: 'x', CLAUDE_CONFIG_DIR: 'x' }), { PATH: 'p', CODEX_HOME: 'mine' });
});

test('usage without numbers is unknown, not zero', () => {
	assert.equal(usageFromCodex({ primary: null, secondary: null }), undefined);
	assert.equal(usageFromClaudeEvent({ status: 'allowed', rateLimitType: 'five_hour' }), undefined);
	assert.equal(usageFromCodex({ primary: { usedPercent: 100, windowDurationMins: 300 } }).limited, true);
});

test('link codes', () => {
	assert.equal(readLinkCode(' waw1.aa.bb\n.cc '), 'aa.bb.cc');
	assert.throws(() => readLinkCode('aa.bb.cc'), /not a device code/);
});

test('a model must fit the computer', () => {
	const [phi] = LOCAL_MODELS;
	assert.equal(fit(phi, { memory: 4 * GB, disk: 100 * GB, installed: false }).fits, false);
	assert.equal(fit(phi, { memory: 16 * GB, disk: 2 * GB, installed: false }).fits, false);
	assert.equal(fit(phi, { memory: 7.7 * GB, disk: 20 * GB, installed: false }).fits, true);
	assert.equal(ollamaUrl('0.0.0.0'), 'http://127.0.0.1:11434');
	assert.equal(ollamaUrl('box:1234'), 'http://box:1234');
});

/** Ollama's API, with the given weights behind the base model. */
function ollama(weights) {
	const calls = [];
	const models = [];
	const request = async (url, init) => {
		const path = new URL(url).pathname;
		const body = init?.body ? JSON.parse(init.body) : undefined;
		calls.push([path, body]);
		if (path === '/api/tags') return Response.json({ models: models.map((name) => ({ name })) });
		if (path === '/api/show') return Response.json({ modelfile: `FROM /blobs/${weights}` });
		if (path === '/api/create') models.push(body.model);
		return new Response('{"status":"pulling","total":10,"completed":5}\n{"status":"success"}\n');
	};
	return { calls, request };
}

test('installs a model from the checked weights only', async () => {
	const [phi] = LOCAL_MODELS;
	const good = ollama(phi.weights);
	const models = new Models(() => undefined, good.request, 'http://o');
	const { models: before } = await models.state();
	if (!before[0].fits) return; // a small test computer refuses it, which the test above covers
	await models.install(phi.name);
	const create = good.calls.find(([path]) => path === '/api/create')[1];
	assert.equal(create.from, phi.base);
	assert.equal(create.parameters.num_ctx, 8192);
	assert.match(create.system, /Microsoft/);
	assert.equal((await models.state()).models[0].installed, true);
	const other = ollama('sha256-other');
	await assert.rejects(new Models(() => undefined, other.request, 'http://o').install(phi.name), /other weights/);
	assert.ok(!other.calls.some(([path]) => path === '/api/create'));
});

test('the service runs without admin rights and refuses Node.js from a home folder', () => {
	const unit = systemUnit('/usr/bin/node', '/usr/lib/node_modules/@wawjs/waw-code-device/dist/cli.js');
	assert.match(unit, /^User=waw-code$/m);
	assert.match(unit, /^NoNewPrivileges=true$/m);
	assert.match(unit, /^ExecStart="\/usr\/bin\/node" ".*cli\.js" start --foreground$/m);
	assert.throws(() => nodeForService('/home/me/.nvm/node', '/usr/lib/cli.js'), /home folder/);
	nodeForService('/usr/bin/node', '/usr/lib/cli.js');
});

test('starts with the person on each system', () => {
	const windows = userAutostart('win32', 'C:\\Program Files\\nodejs\\node.exe', 'C:\\x\\cli.js', 'C:\\Users\\me', 'C:\\Users\\me\\AppData\\Roaming');
	assert.match(windows.file, /Startup/);
	assert.equal(windows.content, 'CreateObject("WScript.Shell").Run """C:\\Program Files\\nodejs\\node.exe"" ""C:\\x\\cli.js"" start --foreground", 0, False\r\n');
	assert.match(userAutostart('darwin', '/usr/local/bin/node', '/a&b/cli.js', '/Users/me').content, /\/a&amp;b\/cli\.js/);
});

test('a device removed elsewhere tells its owner instead of coming back', async () => {
	let removed = false;
	const store = {
		announce: async () => Promise.reject(new DeviceRemoved()),
		watchCommands: async () => () => undefined,
		removeDevice: async () => undefined,
	};
	const bridge = new RelayBridge({
		store,
		client: { sessions: async () => [] },
		device: { id: 'd1', name: 'PC', platform: 'linux', agentName: 'Codex: Work' },
		allowRemoteApprovals: () => false,
		onRemoved: () => (removed = true),
		onPending: () => undefined,
		onState: () => undefined,
	});
	await bridge.start();
	await until(() => removed);
	await bridge.stop();
});

test('a command that waits while the device is unlinked starts nothing', async () => {
	let release;
	const held = new Promise((resolve) => (release = resolve));
	const updates = [];
	let sent = 0;
	const bridge = new RelayBridge({
		store: {
			announce: async () => {},
			removeDevice: async () => {},
			watchCommands: async (_id, onCommands) => {
				onCommands([{ id: 'c1', type: 'message', status: 'pending', sessionId: 's_1', text: 'go' }], []);
				return () => {};
			},
			updateCommand: async (_device, _id, change) => {
				updates.push(change.status);
				if (change.status === 'running') await held;
			},
			upsertSession: async () => {},
			appendLog: async () => {},
		},
		client: {
			async *sendMessage() {
				sent++;
			},
		},
		device: { id: 'd1', name: 'PC', platform: 'Test', agentName: 'Codex' },
		allowRemoteApprovals: () => false,
	});
	await bridge.start();
	await bridge.stop();
	release();
	await until(() => updates.includes('error'));
	assert.equal(sent, 0);
});

test('sharing starts by itself once the connection is back', async () => {
	let tries = 0;
	const states = [];
	const bridge = new RelayBridge({
		store: {
			announce: async () => {
				if (++tries === 1) throw new Error('offline');
			},
			watchCommands: async () => () => {},
			removeDevice: async () => {},
		},
		client: {},
		device: { id: 'd1', name: 'PC', platform: 'Test', agentName: 'Codex' },
		allowRemoteApprovals: () => false,
		onState: (state) => states.push(state),
		heartbeatMs: 20,
	});
	await bridge.start();
	await until(() => states.includes('on'));
	await bridge.stop();
	assert.deepEqual(states, ['starting', 'error', 'on']);
});

test('a refused listener is opened again', async () => {
	let watched = 0;
	const states = [];
	const bridge = new RelayBridge({
		store: {
			announce: async () => {},
			watchCommands: async (_id, _onCommands, onError) => {
				if (++watched === 1) setTimeout(() => onError(new Error('permission-denied')), 5);
				return () => {};
			},
			removeDevice: async () => {},
		},
		client: {},
		device: { id: 'd1', name: 'PC', platform: 'Test', agentName: 'Codex' },
		allowRemoteApprovals: () => false,
		onState: (state) => states.push(state),
		heartbeatMs: 20,
	});
	await bridge.start();
	await until(() => watched === 2 && states.at(-1) === 'on');
	await bridge.stop();
	assert.deepEqual(states, ['starting', 'on', 'error', 'on']);
});

test('an answer survives a failed write, and a lost one is not reported as done', async () => {
	const run = async (failures) => {
		const log = [];
		const statuses = [];
		let left = failures;
		const bridge = new RelayBridge({
			store: {
				announce: async () => {},
				removeDevice: async () => {},
				watchCommands: async (_id, onCommands) => {
					onCommands([{ id: 'c1', type: 'message', status: 'pending', sessionId: 's_1', text: 'go' }], []);
					return () => {};
				},
				updateCommand: async (_device, _id, change) => void statuses.push(change.status),
				upsertSession: async () => {},
				appendLog: async (_device, _session, entries) => {
					if (entries[0].kind === 'event' && left-- > 0) throw new Error('offline');
					log.push(...entries.map((entry) => entry.type ?? entry.kind));
				},
			},
			client: {
				async *sendMessage() {
					yield { type: 'text', delta: 'Hi' };
					yield { type: 'done', stopReason: 'end' };
				},
			},
			device: { id: 'd1', name: 'PC', platform: 'Test', agentName: 'Codex' },
			allowRemoteApprovals: () => false,
			flushMs: 1,
		});
		await bridge.start();
		await until(() => statuses.length === 2);
		await bridge.stop();
		return { log, end: statuses[1] };
	};
	assert.deepEqual(await run(2), { log: ['user', 'text', 'done'], end: 'done' });
	assert.equal((await run(100)).end, 'error');
});

test('a command that ignores the stop ends too, also after its CLI has ended', { skip: process.platform === 'win32' }, async () => {
	const stubborn = "process.on('SIGINT', () => {}); console.log(process.pid); setInterval(() => {}, 1000)";
	const cli = spawn(process.execPath, ['-e', `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(stubborn)}], { stdio: 'inherit' })`], {
		detached: true,
		stdio: ['ignore', 'pipe', 'inherit'],
	});
	const pid = await new Promise((resolve) => cli.stdout.once('data', (data) => resolve(Number(data))));
	const closed = new Promise((resolve) => cli.once('close', () => resolve('closed')));
	killTree(cli);
	// Its output closes only when the last process that holds it has ended.
	assert.equal(await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 10_000, `process ${pid} still runs`))]), 'closed');
});
