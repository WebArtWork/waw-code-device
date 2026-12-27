import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { ClaudeApprovals } from '../dist/drivers/claude-approvals.js';
import { ClaudeDriver, question } from '../dist/drivers/claude.js';
import { agentOf, collect, fake, find, folder, no, textIn, until, yes } from './helpers.js';

async function setup(t, signedIn) {
	const home = await folder(t);
	if (signedIn) {
		await mkdir(join(home, 'login'), { recursive: true });
		await writeFile(join(home, 'login', 'signed-in'), '');
	}
	const driver = new ClaudeDriver(home, fake('claude'), () => undefined);
	return { driver, agent: await agentOf(t, home, driver) };
}

test('signs in with the code from the page and reads the limits', async (t) => {
	const { driver } = await setup(t, false);
	assert.equal(driver.status().state, 'signed_out');
	const step = await driver.startLogin('code');
	assert.equal(step.url, 'https://claude.com/cai/oauth/authorize?code=true&state=abc');
	assert.equal(step.needsCode, true);
	await assert.rejects(driver.finishLogin('two\nlines'), /not a sign-in code/);
	await driver.finishLogin(' good-code#state ');
	await until(() => driver.status().state === 'ready' && driver.usage());
	assert.deepEqual(driver.status(), { state: 'ready', email: 'me@example.com', plan: 'max' });
	assert.deepEqual(driver.usage().windows.map((w) => [w.id, w.usedPercent]), [['five_hour', 12], ['weekly', 41]]);
	await driver.logout();
	assert.equal(driver.status().state, 'signed_out');
});

test('a wrong code says why', async (t) => {
	const { driver } = await setup(t, false);
	await driver.startLogin('code');
	await driver.finishLogin('wrong-code#x');
	await until(() => driver.loginError());
	assert.match(driver.loginError(), /Invalid code/);
	assert.equal(driver.login(), undefined);
});

test('runs a turn with an approval, then resumes the conversation', async (t) => {
	const { agent, driver } = await setup(t, true);
	const session = await agent.createSession();
	const events = await collect(agent.send(session, 'test it', { approve: yes }));
	assert.equal(textIn(events), 'Hello.Done.');
	assert.equal(find(events, 'approval_request').summary, 'Run npm test');
	assert.equal(find(events, 'tool_call').tool, 'shell');
	assert.equal(find(events, 'tool_result').output, 'all pass');
	assert.deepEqual(find(events, 'done').usage, { inputTokens: 10, outputTokens: 3 });
	assert.deepEqual(driver.usage().windows.map((w) => w.usedPercent), [13, 42]);
	assert.match(textIn(await collect(agent.send(session, 'more', { approve: yes }))), /^Again\./);
});

test('a refused command is refused to Claude', async (t) => {
	const { agent } = await setup(t, true);
	const result = find(await collect(agent.send(await agent.createSession(), 'test it', { approve: no })), 'tool_result');
	assert.equal(result.isError, true);
	assert.match(result.output, /refused this: not now/);
});

test('an expired sign-in asks to sign in again', async (t) => {
	const { agent, driver } = await setup(t, true);
	assert.ok(find(await collect(agent.send(await agent.createSession(), 'expired')), 'error'));
	assert.equal(driver.status().state, 'sign_in_again');
});

test('the approval server answers only the addresses it gave', async (t) => {
	const approvals = new ClaudeApprovals();
	t.after(() => approvals.stop());
	const { config, close } = await approvals.open(async () => ({ behavior: 'deny', message: 'no' }));
	const { url } = JSON.parse(config).mcpServers.waw;
	const list = () => fetch(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
	assert.equal((await (await list()).json()).result.tools[0].name, 'approve');
	assert.equal((await fetch(new URL('/guess', url), { method: 'POST', body: '{}' })).status, 404);
	close();
	assert.equal((await list()).status, 404);
});

test('sessions that start together keep their own conversations', async (t) => {
	const { agent } = await setup(t, true);
	const sessions = await Promise.all([1, 2, 3].map(() => agent.createSession()));
	const first = await Promise.all(sessions.map(async (session) => collect(agent.send(session, 'one', { approve: yes }))));
	assert.ok(first.every((events) => find(events, 'tool_result')?.isError === false));
	const again = await Promise.all(sessions.map(async (session) => collect(agent.send(session, 'two', { approve: yes }))));
	assert.ok(again.every((events) => /^Again/.test(textIn(events))));
});

test('approval channels opened together have a real address', async (t) => {
	const approvals = new ClaudeApprovals();
	t.after(() => approvals.stop());
	const channels = await Promise.all([1, 2].map(() => approvals.open(async () => ({ behavior: 'deny', message: 'no' }))));
	for (const { config } of channels) assert.notEqual(new URL(JSON.parse(config).mcpServers.waw.url).port, '0');
	assert.equal(new Set(channels.map(({ config }) => config)).size, 2);
});

test('questions are in words', () => {
	assert.equal(question('Write', { file_path: 'a.ts' }, '1').summary, 'Change a.ts');
	assert.deepEqual(question('WebFetch', { url: 'https://x.y' }, '1').access, ['network']);
});

test('a turn that is being prepared does not start after the account is stopped', async (t) => {
	const { driver } = await setup(t, true);
	let release;
	const held = new Promise((resolve) => (release = resolve));
	driver.threads.get = async () => void (await held);
	const said = [];
	const turn = driver.turn({ sessionId: 's_1', text: 'hello', model: 'default', cwd: await folder(t), signal: new AbortController().signal, newMessage: () => {}, say: (text) => said.push(text), toolCall: () => {}, toolResult: () => {}, ask: async () => ({ approved: true }) });
	await driver.stop();
	release();
	assert.deepEqual(await turn, {});
	assert.deepEqual(said, []);
});

test('a stopped account takes no turns until it is started again', async (t) => {
	const { driver, agent } = await setup(t, true);
	const session = await agent.createSession();
	await driver.stop();
	const refused = await collect(agent.send(session, 'one', { approve: yes }));
	assert.match(find(refused, 'error').message, /stopped/);
	assert.equal(find(refused, 'approval_request'), undefined);
	await driver.start();
	const events = await collect(agent.send(session, 'two', { approve: yes }));
	assert.equal(find(events, 'tool_result').isError, false);
});

test('an answer after the account was stopped is not remembered', async (t) => {
	const { agent, driver } = await setup(t, true);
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
