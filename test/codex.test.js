import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { CodexDriver, reviewTarget } from '../dist/drivers/codex.js';
import { agentOf, collect, fake, find, folder, no, textIn, until, yes } from './helpers.js';

const make = (home) => new CodexDriver(home, fake('codex'), '1.0.0', () => undefined);

async function signedIn(t) {
	const home = await folder(t);
	await mkdir(join(home, 'login'), { recursive: true });
	await writeFile(join(home, 'login', 'signed-in'), '');
	const driver = make(home);
	return { home, driver, agent: await agentOf(t, home, driver) };
}

test('signs in with a code, reads the plan and the limits, and signs out', async (t) => {
	const home = await folder(t);
	const driver = make(home);
	const agent = await agentOf(t, home, driver);
	assert.equal(driver.status().state, 'signed_out');
	const session = await agent.createSession();
	assert.match(find(await collect(agent.send(session, 'hi')), 'error').message, /Sign in/);
	assert.deepEqual(await driver.startLogin('code'), { url: 'https://auth.example/device', code: 'ABCD-1234' });
	await until(() => driver.status().state === 'ready' && driver.usage());
	assert.equal(driver.login(), undefined);
	assert.deepEqual(driver.status(), { state: 'ready', email: 'me@example.com', plan: 'plus' });
	assert.deepEqual(driver.usage().windows, [
		{ id: 'five_hour', usedPercent: 12, resetsAt: 1798400000000 },
		{ id: 'weekly', usedPercent: 40, resetsAt: 1798900000000 },
	]);
	const { models, default: preferred } = await agent.models();
	assert.deepEqual(models.map((m) => m.id), ['gpt-a', 'gpt-b']);
	assert.equal(preferred, 'gpt-b');
	await driver.logout();
	assert.equal(driver.status().state, 'signed_out');
	assert.equal(driver.usage(), undefined);
});

test('runs a turn with an approval and keeps the conversation', async (t) => {
	const { agent } = await signedIn(t);
	const session = await agent.createSession();
	const events = await collect(agent.send(session, 'test it', { approve: yes }));
	assert.equal(textIn(events), 'I will look.Done.');
	assert.equal(find(events, 'approval_request').summary, 'Run npm test');
	assert.match(find(events, 'tool_call').callId, /^[\w-]+$/);
	assert.equal(find(events, 'tool_result').output, 'all pass');
	assert.deepEqual(find(events, 'done').usage, { inputTokens: 10, outputTokens: 2 });
	assert.deepEqual((await agent.sessions.get(session.id)).messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
});

test('a refused command is refused to Codex', async (t) => {
	const { agent } = await signedIn(t);
	const events = await collect(agent.send(await agent.createSession(), 'test it', { approve: no }));
	assert.equal(find(events, 'tool_result').isError, true);
	assert.match(textIn(events), /Refused/);
});

test('remember allows the tool for the rest of the session only', async (t) => {
	const { agent } = await signedIn(t);
	const session = await agent.createSession();
	await collect(agent.send(session, 'one', { approve: async () => ({ approved: true, remember: true }) }));
	const again = await collect(agent.send(session, 'two', { approve: no }));
	assert.equal(find(again, 'approval_request'), undefined);
	assert.equal(find(again, 'tool_result').isError, false);
	const other = await collect(agent.send(await agent.createSession(), 'three', { approve: no }));
	assert.equal(find(other, 'tool_result').isError, true);
});

test('stopping interrupts the turn', async (t) => {
	const { agent } = await signedIn(t);
	const stop = new AbortController();
	setTimeout(() => stop.abort(), 200);
	const events = await collect(agent.send(await agent.createSession(), 'wait', { signal: stop.signal }));
	assert.equal(find(events, 'done').stopReason, 'cancelled');
});

test('a limit is an error, and a lost sign-in asks to sign in again', async (t) => {
	const { agent, driver } = await signedIn(t);
	const limited = await collect(agent.send(await agent.createSession(), 'fail'));
	assert.equal(find(limited, 'error').message, 'Usage limit reached.');
	assert.equal(driver.status().state, 'ready');
	await collect(agent.send(await agent.createSession(), 'signed out'));
	assert.equal(driver.status().state, 'sign_in_again');
	assert.equal(driver.status().email, 'me@example.com');
});

test('a crash ends the turn, and the account comes back', async (t) => {
	const { agent, driver } = await signedIn(t);
	const events = await collect(agent.send(await agent.createSession(), 'crash'));
	assert.match(find(events, 'error').message, /code 3/);
	await driver.start();
	assert.equal(driver.status().state, 'ready');
});

test('a conversation Codex lost starts again with a note', async (t) => {
	const { home, agent, driver } = await signedIn(t);
	const session = await agent.createSession();
	await collect(agent.send(session, 'one', { approve: yes }));
	await driver.stop();
	await writeFile(join(home, 'login', 'lost'), '');
	await driver.start();
	assert.match(textIn(await collect(agent.send(session, 'two', { approve: yes }))), /without it.*Done\./s);
});

test('pictures are saved in the project', async (t) => {
	const { home, agent } = await signedIn(t);
	const session = await agent.createSession();
	const events = await collect(agent.send(session, 'image'));
	assert.match(find(events, 'tool_result').output, /generated-images/);
	const files = await readdir(join(home, 'work'), { recursive: true });
	assert.ok(files.some((file) => file.endsWith('.png')));
});

test('/review runs Codex code review', async (t) => {
	const { agent } = await signedIn(t);
	assert.equal(textIn(await collect(agent.send(await agent.createSession(), '/review base master'))), 'Reviewed baseBranch master');
	assert.deepEqual(reviewTarget('/review'), { type: 'uncommittedChanges' });
	assert.equal(reviewTarget('/review everything please'), undefined);
});

test('an answer after the turn was stopped is not remembered', async (t) => {
	const { agent } = await signedIn(t);
	const session = await agent.createSession();
	const stop = new AbortController();
	const late = async () => {
		stop.abort();
		return { approved: true, remember: true };
	};
	await collect(agent.send(session, 'one', { approve: late, signal: stop.signal }));
	const again = await collect(agent.send(session, 'two', { approve: no }));
	assert.ok(find(again, 'approval_request'));
	assert.equal(find(again, 'tool_result').isError, true);
});

test('a turn stopped while it is prepared never reaches Codex', async (t) => {
	const { driver } = await signedIn(t);
	const stop = new AbortController();
	const cwd = await folder(t);
	const said = [];
	const turn = driver.turn({ sessionId: 's_1', text: 'hello', model: 'default', cwd, signal: stop.signal, newMessage: () => {}, say: (text) => said.push(text), toolCall: () => {}, toolResult: () => {}, ask: async () => ({ approved: false }) });
	stop.abort();
	assert.deepEqual(await turn, {});
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.deepEqual(said, []);
});

test('the default model is known with the first list of models', async (t) => {
	const { agent, driver } = await signedIn(t);
	await until(() => driver.status().state === 'ready');
	driver.list = undefined;
	driver.preferred = 'default';
	const models = await agent.models();
	assert.equal(models.default, 'gpt-b');
	assert.deepEqual(models.models.map((model) => model.id), ['gpt-a', 'gpt-b']);
});

test('stopping during the start leaves no Codex behind, and it can start again', async (t) => {
	const { driver } = await signedIn(t);
	await driver.stop();
	const starting = driver.start();
	await driver.stop();
	await starting;
	assert.equal(driver.rpc, undefined);
	assert.notEqual(driver.status().state, 'error');
	await driver.start();
	assert.equal(driver.status().state, 'ready');
});

test('an answer after the account was stopped is not remembered', async (t) => {
	const { agent, driver } = await signedIn(t);
	const session = await agent.createSession();
	const late = async () => {
		await driver.stop();
		await driver.start();
		return { approved: true, remember: true };
	};
	await collect(agent.send(session, 'one', { approve: late }));
	const again = await collect(agent.send(session, 'two', { approve: no }));
	assert.ok(find(again, 'approval_request'));
	assert.equal(find(again, 'tool_result').isError, true);
});

test('a stopped turn that goes on in Codex does not reach the next one', async (t) => {
	const { agent } = await signedIn(t);
	const session = await agent.createSession();
	const stop = new AbortController();
	let release;
	const held = new Promise((resolve) => (release = resolve));
	const first = agent.send(session, 'one', { signal: stop.signal, approve: () => (stop.abort(), held) });
	await collect(first);
	const second = await collect(
		agent.send(session, 'two', {
			approve: async () => {
				release({ approved: true });
				await new Promise((resolve) => setTimeout(resolve, 300));
				return { approved: true };
			},
		}),
	);
	assert.equal(textIn(second), 'I will look.Done.');
	assert.equal(second.filter((event) => event.type === 'tool_result').length, 1);
	assert.equal(find(second, 'tool_result').isError, false);
});
