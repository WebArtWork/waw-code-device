import assert from 'node:assert/strict';
import { access, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { GrokDriver, loginStep } from '../dist/drivers/grok.js';
import { agentOf, collect, fake, find, folder, no, textIn, until, yes } from './helpers.js';

const make = (home) => new GrokDriver(home, fake('grok'), '1.0.0', () => undefined);

async function signedIn(t) {
	const home = await folder(t);
	const driver = make(home);
	const agent = await agentOf(t, home, driver);
	await driver.startLogin('code');
	await until(() => driver.status().state === 'ready');
	return { home, driver, agent, login: join(home, 'login') };
}

test('Grok signs in with a code, lists its models, and signs out', async (t) => {
	const home = await folder(t);
	const driver = make(home);
	const agent = await agentOf(t, home, driver);
	assert.equal(driver.status().state, 'signed_out');
	assert.match(find(await collect(agent.send(await agent.createSession(), 'hi')), 'error').message, /Sign in/);
	assert.deepEqual(await driver.startLogin('code'), { url: 'https://accounts.example/device?user_code=ABCD-1234', code: 'ABCD-1234' });
	await until(() => driver.status().state === 'ready' && !driver.login());
	const { models, default: preferred } = await agent.models();
	assert.deepEqual(models.map((m) => m.id), ['grok-a', 'grok-b']);
	assert.equal(preferred, 'grok-a');
	assert.equal(await driver.refreshUsage(), undefined);
	await driver.logout();
	assert.equal(driver.status().state, 'signed_out');
	await assert.rejects(access(join(home, 'login', 'auth.json')));
});

test('a sign-in that does not finish says why and keeps the account signed out', async (t) => {
	const home = await folder(t);
	const driver = make(home);
	await agentOf(t, home, driver);
	await writeFile(join(home, 'login', 'refuse'), '');
	await driver.startLogin('code');
	await until(() => driver.loginError());
	assert.match(driver.loginError(), /code expired/);
	assert.equal(driver.login(), undefined);
	assert.equal(driver.status().state, 'signed_out');
});

test('the link is read only when its line and the code are complete', () => {
	const text = 'open:\n\n  https://a.example/d?user_code=ABCD-1234\n\nConfirm:\n\n  ABCD-1234\n';
	for (let length = 0; length < text.length; length++) assert.equal(loginStep(text.slice(0, length)), undefined);
	assert.deepEqual(loginStep(text), { url: 'https://a.example/d?user_code=ABCD-1234', code: 'ABCD-1234' });
});

test('Grok takes nothing over from Claude and Cursor on this computer', async (t) => {
	const { login } = await signedIn(t);
	const config = await readFile(join(login, 'config.toml'), 'utf8');
	assert.match(config, /imported = true/);
	assert.match(config, /permission_mode = "default"/);
	assert.equal(config.match(/(mcps|hooks|skills|rules|agents) = false/g).length, 10);
});

test('Grok runs a turn with an approval and continues the conversation', async (t) => {
	const { agent, driver } = await signedIn(t);
	const session = await agent.createSession();
	const events = await collect(agent.send(session, 'test it', { approve: yes }));
	assert.equal(textIn(events), 'I will look.Done.');
	assert.equal(find(events, 'approval_request').summary, 'Run npm test');
	assert.equal(find(events, 'approval_request').tool, 'shell');
	assert.equal(find(events, 'tool_result').output, 'all pass');
	assert.deepEqual(find(events, 'done').usage, { inputTokens: 10, outputTokens: 2 });
	assert.deepEqual((await agent.sessions.get(session.id)).messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);

	// One conversation for the check at the sign-in and one for this session, also after a restart.
	await driver.stop();
	await driver.start();
	assert.equal(textIn(await collect(agent.send(session.id, 'history'))).split(',').length, 3);
});

test('a conversation that Grok repeats is not shown again', async (t) => {
	const { agent, login } = await signedIn(t);
	const session = await agent.createSession();
	await collect(agent.send(session, 'model'));
	await writeFile(join(login, 'no-resume'), '');
	assert.equal(textIn(await collect(agent.send(session.id, 'model'))), 'grok-a');
});

test('a refused command is refused to Grok, and it is never allowed for good', async (t) => {
	const { agent } = await signedIn(t);
	const session = await agent.createSession();
	const refused = await collect(agent.send(session, 'test it', { approve: no }));
	assert.equal(find(refused, 'tool_result').isError, true);
	assert.match(textIn(refused), /Picked no/);
	assert.match(textIn(await collect(agent.send(session.id, 'only always', { approve: yes }))), /Picked cancelled/);
});

test('remembering one unknown tool of Grok does not allow commands', async (t) => {
	const { agent } = await signedIn(t);
	const session = await agent.createSession();
	await collect(agent.send(session, 'other tool', { approve: async () => ({ approved: true, remember: true }) }));
	assert.match(textIn(await collect(agent.send(session.id, 'test it', { approve: no }))), /Picked no/);
});

test('the chosen model is used', async (t) => {
	const { agent } = await signedIn(t);
	assert.equal(textIn(await collect(agent.send(await agent.createSession({ model: 'grok-b' }), 'model'))), 'grok-b');
});

for (const text of ['wait', 'stuck']) {
	test(`stopping ends a Grok turn (${text})`, async (t) => {
		const { agent } = await signedIn(t);
		const stop = new AbortController();
		const events = [];
		for await (const event of agent.send(await agent.createSession(), text, { signal: stop.signal })) {
			events.push(event);
			if (event.type === 'text') stop.abort();
		}
		assert.equal(find(events, 'done').stopReason, 'cancelled');
		assert.equal(find(events, 'error'), undefined);
	});
}

test('stopping does not wait for a Grok that is still starting', async (t) => {
	const { agent, login } = await signedIn(t);
	await writeFile(join(login, 'slow'), '');
	const stop = new AbortController();
	setTimeout(() => stop.abort(), 300);
	const started = Date.now();
	const events = await collect(agent.send(await agent.createSession(), 'hi', { signal: stop.signal }));
	assert.equal(find(events, 'done').stopReason, 'cancelled');
	assert.ok(Date.now() - started < 5000);
});

test('a crash, a refusal and a lost sign-in of Grok are said, and only the last one asks to sign in', async (t) => {
	const { agent, driver, login, home } = await signedIn(t);
	const problem = async (text) => find(await collect(agent.send(await agent.createSession(), text)), 'error').message;
	assert.match(await problem('crash'), /Grok stopped/);
	assert.match(await problem('refusal'), /refused/);
	assert.equal(driver.status().state, 'ready');
	await rm(join(login, 'auth.json'));
	assert.match(await problem('hi'), /again/);
	assert.equal(driver.status().state, 'sign_in_again');
	const later = make(home);
	t.after(() => later.stop());
	await later.start();
	assert.equal(later.status().state, 'sign_in_again');
});

test('an answer after the Grok account was stopped is not remembered', async (t) => {
	const { agent, driver } = await signedIn(t);
	const session = await agent.createSession();
	await collect(agent.send(session, 'test it', { approve: async () => (await driver.stop(), { approved: true, remember: true }) }));
	await driver.start();
	assert.match(textIn(await collect(agent.send(session.id, 'test it', { approve: no }))), /Picked no/);
});
