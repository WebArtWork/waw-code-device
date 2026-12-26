// A stand-in for `codex app-server`: the same messages, no network.
import { createInterface } from 'node:readline';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const signedIn = join(process.env.CODEX_HOME, 'signed-in');
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => send({ method, params });
const asked = new Map();
let nextAsk = 100;
const ask = (method, params) =>
	new Promise((done) => {
		asked.set(++nextAsk, done);
		send({ id: nextAsk, method, params });
	});
let turns = 0;
let interrupted;
const known = new Set();

async function turn(threadId, turnId, text) {
	const done = (status = 'completed', error = null) => notify('turn/completed', { threadId, turn: { id: turnId, status, error } });
	if (text === 'fail') return done('failed', { message: 'Usage limit reached.', codexErrorInfo: 'usageLimitExceeded' });
	if (text === 'signed out') return done('failed', { message: 'Unauthorized', codexErrorInfo: 'unauthorized' });
	if (text === 'crash') process.exit(3);
	if (text === 'wait') return new Promise((stop) => (interrupted = stop)).then(() => done('interrupted'));
	if (text === 'image') {
		const item = { type: 'imageGeneration', id: 'ig_1', status: 'completed', revisedPrompt: 'a cat', result: Buffer.from('png').toString('base64'), savedPath: null };
		notify('item/started', { threadId, turnId, item });
		notify('item/completed', { threadId, turnId, item });
		return done();
	}
	notify('item/agentMessage/delta', { threadId, turnId, itemId: 'm1', delta: 'I will ' });
	notify('item/agentMessage/delta', { threadId, turnId, itemId: 'm1', delta: 'look.' });
	notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'm1', text: 'I will look.' } });
	const item = { type: 'commandExecution', id: 'call/1', command: 'npm test', cwd: process.cwd(), status: 'inProgress' };
	notify('item/started', { threadId, turnId, item });
	const { decision } = await ask('item/commandExecution/requestApproval', { threadId, turnId, itemId: item.id, command: item.command, cwd: item.cwd, reason: null });
	const ok = decision === 'accept';
	notify('item/completed', { threadId, turnId, item: { ...item, status: ok ? 'completed' : 'declined', exitCode: ok ? 0 : null, aggregatedOutput: ok ? 'all pass' : null } });
	notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { last: { inputTokens: 10, outputTokens: 2 } } });
	notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'm2', text: ok ? 'Done.' : 'Refused.' } });
	done();
}

const methods = {
	initialize: () => ({ userAgent: 'fake' }),
	'account/read': () => ({ account: existsSync(signedIn) ? { type: 'chatgpt', email: 'me@example.com', planType: 'plus' } : null, requiresOpenaiAuth: true }),
	'account/rateLimits/read': () => ({
		rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1798400000 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1798900000 } },
	}),
	'model/list': () => ({ data: [{ id: 'gpt-a', displayName: 'GPT A', hidden: false, isDefault: false }, { id: 'gpt-b', displayName: 'GPT B', hidden: false, isDefault: true }, { id: 'x', displayName: 'X', hidden: true, isDefault: false }] }),
	'account/login/start': ({ type }) => {
		setTimeout(() => {
			writeFileSync(signedIn, '');
			notify('account/login/completed', { loginId: 'l1', success: true, error: null });
		}, 50);
		return type === 'chatgpt' ? { type, loginId: 'l1', authUrl: 'https://auth.example/one' } : { type, loginId: 'l1', verificationUrl: 'https://auth.example/device', userCode: 'ABCD-1234' };
	},
	'account/login/cancel': () => ({}),
	'account/logout': () => {
		rmSync(signedIn, { force: true });
		return {};
	},
	'thread/start': () => {
		const id = `t${Date.now()}`;
		known.add(id);
		return { thread: { id } };
	},
	'thread/resume': ({ threadId }) => {
		if (existsSync(join(process.env.CODEX_HOME, 'lost'))) throw new Error('no rollout found');
		return { thread: { id: threadId } };
	},
	'thread/archive': () => ({}),
	'turn/start': ({ threadId, input }) => {
		const id = `turn${++turns}`;
		setTimeout(() => turn(threadId, id, input[0].text), 5);
		return { turn: { id } };
	},
	'review/start': ({ threadId, target }) => {
		const id = `turn${++turns}`;
		setTimeout(() => {
			notify('item/completed', { threadId, turnId: id, item: { type: 'exitedReviewMode', id: 'r1', review: `Reviewed ${target.type} ${target.branch ?? ''}`.trim() } });
			notify('turn/completed', { threadId, turn: { id, status: 'completed', error: null } });
		}, 5);
		return { turn: { id }, reviewThreadId: threadId };
	},
	'turn/interrupt': () => {
		interrupted?.();
		return {};
	},
};

createInterface({ input: process.stdin }).on('line', (line) => {
	const { id, method, params, result } = JSON.parse(line);
	if (method === undefined) return asked.get(id)?.(result);
	if (id === undefined) return;
	try {
		send({ id, result: methods[method](params ?? {}) });
	} catch (error) {
		send({ id, error: { code: -32600, message: error.message } });
	}
});
