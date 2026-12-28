import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { readLinkCode } from '../dist/link.js';
import { computerFrom, readWindowsCards } from '../dist/computer.js';
import { fit, LOCAL_MODELS, Models, ollamaUrl, suggest } from '../dist/models.js';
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

const model = (name) => LOCAL_MODELS.find((one) => one.name === `waw-llm-qwen:${name}`);
const pc = (memory, cores, card) => ({ memory: memory * GB, cores, unified: false, ...(card ? { card: { name: 'Card', memory: card * GB } } : {}) });
const empty = (disk) => ({ disk: disk * GB, installed: false });

test('a model must fit the computer', () => {
	const small = model('3.5-4b');
	assert.deepEqual(fit(small, pc(4, 4), empty(100)).missing, { what: 'memory', neededGb: 8 });
	assert.deepEqual(fit(small, pc(16, 4), empty(2)).missing, { what: 'disk', neededGb: 6 });
	assert.equal(fit(small, pc(16, 4), { ...empty(2), installed: true }).fits, true);
	assert.equal(fit(small, pc(7.7, 4), empty(20)).fits, true);
	assert.match(fit(small, pc(7.7, 4), empty(20)).note, /too weak/);
	assert.match(fit(small, pc(16, 4, 8), empty(20)).note, /graphics card/);
	assert.equal(ollamaUrl('0.0.0.0'), 'http://127.0.0.1:11434');
	assert.equal(ollamaUrl('box:1234'), 'http://box:1234');
});

test('suggests the best Qwen that runs well on the computer', () => {
	const best = (computer, disk = 500) => suggest(computer, () => empty(disk))?.name.split(':')[1];
	const mac = (memory) => computerFrom({ memory: { totalBytes: memory * GB }, cpu: { model: 'Apple M', cores: 10 }, gpus: [{ name: 'Apple M', vendor: 'apple' }], unifiedMemory: true });
	assert.equal(best(pc(2, 2)), undefined);
	assert.equal(best(pc(3.8, 2)), '3.5-0.8b');
	assert.equal(best(pc(7.7, 4)), '3.5-2b');
	assert.equal(best(pc(15.4, 4, 0.5)), '3.5-4b', 'a laptop without a card of its own');
	assert.equal(best(pc(15.6, 2)), '3.5-2b', 'a small server');
	assert.equal(best(pc(7.7, 8, 6)), '3.5-4b');
	assert.equal(best(pc(16, 16, 12)), '3.5-9b');
	assert.equal(best(pc(32, 16)), '3.5-9b');
	assert.equal(best(pc(48, 16, 24)), '4-35b', 'memory of the card and the computer together');
	assert.equal(best(pc(64, 16)), '4-35b');
	assert.equal(best(pc(64, 16), 20), '3.5-9b', 'no room on the disk');
	assert.deepEqual([8, 16, 48, 64].map((memory) => best(mac(memory))), ['3.5-2b', '3.5-9b', '3.5-9b', '4-35b']);
});

test('a slow look at the hardware does not hold up the state', async () => {
	let found;
	const models = new Models(() => undefined, ollama('x').request, 'http://o', () => new Promise((done) => (found = done)), 20);
	const early = await models.state();
	assert.equal(early.computer.checking, true);
	found(pc(64, 16, 48));
	await new Promise((done) => setTimeout(done, 5));
	const { computer } = await models.state();
	assert.deepEqual(computer, { memoryGb: 64, cores: 16, card: { name: 'Card', memoryGb: 48 } });
	// The flag belongs to the hardware in the same answer, also when the look ends a moment later.
	const soon = new Models(() => undefined, async () => { await new Promise((done) => setTimeout(done, 40)); return Response.json({ models: [] }); }, 'http://o', () => new Promise((done) => setTimeout(() => done(pc(64, 16, 48)), 20)), 5);
	const first = await soon.state();
	assert.deepEqual([first.computer.checking, first.computer.card], [true, undefined]);
	const weak = new Models(() => undefined, ollama('x').request, 'http://o', () => new Promise((done) => setTimeout(() => done(pc(4, 4)), 20)), 5);
	await assert.rejects(weak.check('waw-llm-qwen:3.5-4b'), /Needs 8 GB/);
	const broken = new Models(() => undefined, ollama('x').request, 'http://o', async () => { throw new Error('no'); });
	assert.equal((await broken.state()).computer.checking, undefined);
});

test('finds the graphics card with the most memory', () => {
	const system = { memory: { totalBytes: 32 * GB }, cpu: { model: 'x', cores: 16 }, gpus: [{ name: 'Intel UHD', vendor: 'intel', vramBytes: GB }, { name: 'Radeon', vendor: 'amd' }], unifiedMemory: false };
	assert.deepEqual(readWindowsCards('17163091968|AMD Radeon RX 7800 XT\r\n\r\nbad\r\n'), [{ name: 'AMD Radeon RX 7800 XT', memory: 17163091968 }]);
	assert.equal(computerFrom(system, readWindowsCards('17163091968|AMD Radeon RX 7800 XT')).card.name, 'AMD Radeon RX 7800 XT');
	assert.equal(computerFrom(system).card.name, 'Intel UHD');
	assert.equal(computerFrom({ ...system, gpus: [] }).card, undefined);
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
	const small = model('3.5-0.8b');
	const strong = async () => pc(64, 16);
	const good = ollama(small.weights);
	const models = new Models(() => undefined, good.request, 'http://o', strong);
	await models.install(small.name);
	const create = good.calls.find(([path]) => path === '/api/create')[1];
	assert.equal(create.from, 'qwen3.5:0.8b');
	assert.equal(create.parameters.num_ctx, 8192);
	assert.match(create.system, /Qwen3\.5-0\.8B by Alibaba Cloud/);
	const state = await models.state();
	assert.equal(state.models[0].installed, true);
	assert.deepEqual(state.computer, { memoryGb: 64, cores: 16 });
	assert.ok(state.suggested);
	const other = ollama('sha256-other');
	await assert.rejects(new Models(() => undefined, other.request, 'http://o', strong).install(small.name), /other weights/);
	assert.ok(!other.calls.some(([path]) => path === '/api/create'));
	await assert.rejects(models.install('waw-llm-phi:4-mini'), /There is no model/);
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

test('a device says its model, and is listed also when the agent does not', async () => {
	for (const [model, expected] of [
		[async () => 'gpt-5', 'gpt-5'],
		[async () => Promise.reject(new Error('busy')), undefined],
	]) {
		const announced = [];
		const bridge = new RelayBridge({
			store: { announce: async (device) => void announced.push(device), removeDevice: async () => {}, watchCommands: async () => () => {} },
			client: {},
			device: { id: 'd1', name: 'PC', platform: 'Test', agentName: 'Codex' },
			allowRemoteApprovals: () => false,
			model,
		});
		await bridge.start();
		await bridge.stop();
		assert.deepEqual(announced.map((device) => device.model), [expected]);
	}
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

test('installed models get the notes of this package from their base, without a download', async () => {
	const [first, second, third] = LOCAL_MODELS;
	const noted = { ...first, notes: ['- Search the file before you report a missing import.', '- Кома: 1,5.'] };
	const text = `Known weaknesses of this version:\n${noted.notes.join('\n')}`;
	const calls = [];
	const systems = new Map([[noted.name, 'You are waw LLM.\n\nKnown weaknesses of this version:\n- An old one.']]);
	let names = [noted.name, noted.base, second.name, third.name];
	const request = async (url, init) => {
		const path = new URL(url).pathname;
		const body = init?.body ? JSON.parse(init.body) : undefined;
		calls.push(path);
		if (path === '/api/tags') return Response.json({ models: names.map((name) => ({ name })) });
		if (path === '/api/show') return Response.json({ system: systems.get(body.model), modelfile: `FROM /blobs/${noted.weights}` });
		if (path === '/api/create') {
			assert.equal(body.from, noted.base);
			systems.set(body.model, body.system);
		}
		return new Response('{"status":"success"}\n');
	};
	const models = new Models(() => undefined, request, 'http://o', async () => pc(64, 16));
	const created = () => calls.filter((path) => path === '/api/create').length;
	// The base of the second is not here any more: it stays as it is, as creating it would download the base.
	const catalog = [noted, { ...second, notes: ['- New.'] }, third];
	assert.equal(await models.refreshNotes(catalog), true);
	assert.equal(created(), 1);
	assert.ok(systems.get(noted.name).endsWith(`APIs.\n\n${text}`));
	assert.equal(await models.refreshNotes(catalog), true);
	assert.equal(created(), 1, 'they are the same now');
	await models.refreshNotes([first]);
	assert.ok(!systems.get(noted.name).includes('Known weaknesses'), 'no notes, no line');
	systems.set(noted.name, 'You are waw LLM.');
	await models.refreshNotes([{ ...noted, weights: 'sha256-other' }]);
	assert.equal(created(), 2, 'other weights stay as they are');
	assert.ok(!calls.includes('/api/pull'));
	const off = new Models(() => undefined, async () => { throw new Error('off'); }, 'http://o', async () => pc(64, 16));
	assert.equal(await off.refreshNotes(catalog), false);
	systems.set(noted.name, 'You are waw LLM.');
	models.progress.set(noted.name, { status: 'Downloading', percent: 1 });
	assert.equal(await models.refreshNotes([noted]), false, 'the installation that runs may fail');
	const broken = new Models(() => undefined, async (url) => (url.endsWith('/api/show') ? Response.json({ error: 'busy' }, { status: 500 }) : Response.json({ models: [{ name: noted.name }, { name: noted.base }] })), 'http://o', async () => pc(64, 16));
	await assert.rejects(broken.refreshNotes([noted]), /500/);
});
