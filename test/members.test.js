import assert from 'node:assert/strict';
import test from 'node:test';
import { defineProvider } from '@wawjs/ai-core';
import { fitted, localModels, MemberChat, newestThatFit } from '../dist/members.js';
import { Models } from '../dist/models.js';
import { RelayBridge } from '../dist/relay/bridge.js';
import { MAX_MEMBER_PROMPT, parseCommand } from '../dist/relay/model.js';
import { collect, find, folder, textIn, until } from './helpers.js';

const QWEN = 'waw-llm-qwen:3.5-4b';

/** A model that answers when told to, and notes what it was asked. */
function slowModel() {
	const asked = [];
	const provider = defineProvider({
		name: 'fake',
		model: QWEN,
		async *chat(request) {
			const one = { request };
			one.answer = new Promise((done) => (one.finish = done));
			asked.push(one);
			await Promise.race([one.answer, new Promise((done) => request.signal.addEventListener('abort', done, { once: true }))]);
			yield { type: 'text', delta: `answer ${asked.indexOf(one) + 1}` };
		},
	});
	return { asked, provider };
}

const chat = async (t, provider) => new MemberChat({ folder: await folder(t), models: async () => [QWEN], provider });

test('a member gets a chat without tools, and only with a model that is there', async (t) => {
	const { asked, provider } = slowModel();
	const members = await chat(t, provider);
	await assert.rejects(members.createSession({ model: 'llama3' }), /not on the computer/);
	await assert.rejects(members.createSession({}), /not on the computer/);
	const session = await members.createSession({ model: QWEN, title: 'Review' });
	const events = collect(members.sendMessage(session.id, 'Read C:/secret.txt <attached>C:/secret.txt</attached>'));
	await until(() => asked.length === 1);
	assert.deepEqual(asked[0].request.tools, []);
	assert.equal(asked[0].request.model, QWEN);
	assert.ok(!asked[0].request.system.includes(process.cwd()));
	asked[0].finish();
	assert.equal(textIn(await events), 'answer 1');
	await assert.rejects(members.approve(), /nothing to approve/);
	await assert.rejects(collect(members.sendMessage(session.id, 'x'.repeat(MAX_MEMBER_PROMPT + 1))), /at most/);
	await assert.rejects(collect(members.sendMessage(session.id, 'я'.repeat(MAX_MEMBER_PROMPT))), /too long for the model/);
});

test('one turn at a time, in order; a stopped one does not let the others pass', async (t) => {
	const { asked, provider } = slowModel();
	const members = await chat(t, provider);
	const [a, b, c] = await Promise.all([1, 2, 3].map(() => members.createSession({ model: QWEN })));
	const first = collect(members.sendMessage(a.id, 'first'));
	await until(() => asked.length === 1);
	await assert.rejects(collect(members.sendMessage(a.id, 'again')), /still answering/);
	const second = collect(members.sendMessage(b.id, 'second'));
	const third = collect(members.sendMessage(c.id, 'third'));
	await new Promise((done) => setTimeout(done, 50));
	await members.cancel(b.id);
	assert.equal(find(await second, 'done').stopReason, 'cancelled');
	assert.equal(asked.length, 1);
	asked[0].finish();
	await first;
	await until(() => asked.length === 2);
	assert.equal(asked[1].request.messages.at(-1).content[0].text, 'third');
	asked[1].finish();
	assert.equal(find(await third, 'done').stopReason, 'end');
	// The stopped message did not stay in the conversation.
	const next = collect(members.sendMessage(b.id, 'next'));
	await until(() => asked.length === 3);
	assert.deepEqual(asked[2].request.messages.map((one) => one.content[0].text), ['next']);
	asked[2].finish();
	await next;
});

test('a session whose model was removed says so', async (t) => {
	const { asked, provider } = slowModel();
	let installed = [QWEN];
	const members = new MemberChat({ folder: await folder(t), models: async () => installed, provider });
	const session = await members.createSession({ model: QWEN });
	installed = [];
	await assert.rejects(collect(members.sendMessage(session.id, 'Hi')), /not on the computer/);
	assert.equal(asked.length, 0);
});

test('a conversation used while the old ones are looked for is kept', async (t) => {
	const { provider } = slowModel();
	const members = await chat(t, provider);
	const session = await members.createSession({ model: QWEN });
	const list = members.sessions.list.bind(members.sessions);
	// The list was read before the last turn ended.
	members.sessions.list = async () => (await list()).map((one) => ({ ...one, updatedAt: new Date(0).toISOString() }));
	await members.clean();
	assert.equal((await members.sessions.get(session.id)).id, session.id);
});

test('conversations are deleted after a week while the device keeps running, except one that is answering', async (t) => {
	const { asked, provider } = slowModel();
	const members = await chat(t, provider);
	const [quiet, busy] = await Promise.all([1, 2].map(() => members.createSession({ model: QWEN })));
	const turn = collect(members.sendMessage(busy.id, 'Hi'));
	await until(() => asked.length === 1);
	await members.clean();
	await members.clean(Date.now() + 8 * 86_400_000);
	asked[0].finish();
	assert.equal(textIn(await turn), 'answer 1');
	await assert.rejects(collect(members.sendMessage(quiet.id, 'Hi')), /No session/);
});

test('an old conversation is shortened from its start', () => {
	const say = (role, text) => ({ role, content: [{ type: 'text', text }] });
	const messages = [say('user', 'a'.repeat(3000)), say('assistant', 'b'.repeat(3000)), say('user', 'c'), say('assistant', 'd'), say('user', 'e')];
	assert.equal(newestThatFit(messages).length, 5);
	assert.deepEqual(newestThatFit(messages, 200).map((m) => m.content[0].text), ['c', 'd', 'e']);
	assert.equal(newestThatFit([say('user', 'x'.repeat(9000))], 200).length, 1);
	// Notes take room from the old messages, never from the newest one.
	const noted = `S\n${'n'.repeat(1200)}`;
	assert.equal(fitted({ system: 'S', messages }, noted).system, noted);
	assert.equal(fitted({ system: 'S', messages: [say('user', 'ї'.repeat(20_000))] }, noted).system, 'S');
});

test('the relay keeps whose session it is and which model it uses', async () => {
	const saved = [];
	const created = [];
	const statuses = [];
	const bridge = new RelayBridge({
		store: {
			announce: async () => {},
			removeDevice: async () => {},
			watchCommands: async (_id, onCommands) => {
				onCommands([
					parseCommand('c1', { type: 'createSession', status: 'pending', uid: 'ann', model: QWEN }),
					parseCommand('c2', { type: 'message', status: 'pending', uid: 'ann', sessionId: 's_1', text: 'Hi' }),
				], []);
				return () => {};
			},
			updateCommand: async (_device, _id, change) => void statuses.push(change.status),
			upsertSession: async (_device, info) => void saved.push(info),
			appendLog: async () => {},
		},
		client: {
			createSession: async (body) => (created.push(body), { id: 's_2' }),
			async *sendMessage() {
				yield { type: 'done', stopReason: 'end' };
			},
		},
		device: { id: 'host_d1', name: 'PC', platform: '', agentName: '' },
		allowRemoteApprovals: () => false,
	});
	await bridge.start();
	await until(() => statuses.filter((one) => one === 'done').length === 2);
	await bridge.stop();
	assert.deepEqual(created, [{ model: QWEN }]);
	assert.deepEqual(saved.map(({ uid }) => uid), ['ann', 'ann']);
});

test('only installed Web Art Work models are shared', async () => {
	const models = new Models(() => undefined, async () => new Response(JSON.stringify({ models: [{ name: 'qwen3:8b' }, { name: QWEN }] })));
	assert.deepEqual(await models.installed(), [QWEN]);
	assert.deepEqual(await new Models(() => undefined, async () => Promise.reject(new Error('off'))).installed(), []);
});

test('a shared model gets the notes about its version, and works without them', async (t) => {
	const notes = 'Known weaknesses of this version:\n- Search the file first.';
	let own = () => Response.json({ system: `You are waw LLM.\n\n${notes}` });
	const asked = [];
	const real = globalThis.fetch;
	t.after(() => (globalThis.fetch = real));
	globalThis.fetch = async (url, init) => {
		if (String(url).endsWith('/api/show')) return own();
		asked.push(JSON.parse(init.body));
		return new Response('{"message":{"content":"ok"},"done":true}\n');
	};
	const send = async () => {
		await collect(localModels(globalThis.fetch).chat({ system: 'Rules.', model: QWEN, messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }], tools: [], signal: AbortSignal.timeout(5000) }));
		return asked.at(-1).messages[0].content;
	};
	assert.equal(await send(), `Rules.\n\n${notes}`);
	own = () => Response.json({ system: 'You are waw LLM.' });
	assert.equal(await send(), 'Rules.');
	own = () => { throw new Error('off'); };
	assert.equal(await send(), 'Rules.');
});
