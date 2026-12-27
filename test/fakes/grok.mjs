// A stand-in for `grok login`, `grok logout` and `grok agent stdio`: the same messages, no network.
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = process.env.GROK_HOME;
const auth = join(home, 'auth.json');
const args = process.argv.slice(2);
if (args[0] === 'login') {
	const code = existsSync(join(home, 'refuse')) ? 1 : 0;
	process.stdout.write('\nTo sign in, open this URL in your browser:\n\n  https://accounts.example/device?user_code=ABCD-1234\n\nConfirm this code in your browser:\n\n  ABCD-1234\n\n');
	setTimeout(() => {
		if (!code) writeFileSync(auth, '{}');
		else console.error('The code expired.');
		process.exit(code);
	}, 100);
} else if (args[0] === 'logout') {
	rmSync(auth, { force: true });
} else {
	serve();
}

function serve() {
	if (args.join(' ') !== 'agent --no-leader stdio') process.exit(9);
	const sessions = join(home, 'sessions.json');
	const known = () => (existsSync(sessions) ? JSON.parse(readFileSync(sessions, 'utf8')) : []);
	const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
	const asked = new Map();
	let nextAsk = 0;
	let cancel;
	const fail = (code, message) => Object.assign(new Error(message), { code });
	const models = { currentModelId: 'grok-a', availableModels: [{ modelId: 'grok-a', name: 'Grok A' }, { modelId: 'grok-b', name: 'Grok B' }] };
	let model = 'grok-a';

	async function prompt({ sessionId, prompt: [{ text }] }) {
		const update = (body, id = sessionId) => send({ method: 'session/update', params: { sessionId: id, update: body } });
		const say = (value, id) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } }, id);
		if (!existsSync(auth)) throw fail(-32000, 'Authentication required');
		if (text === 'crash') process.exit(3);
		if (text === 'refusal') return { stopReason: 'refusal' };
		if (text === 'model') return say(model), { stopReason: 'end_turn' };
		if (text === 'history') return say(known().join(',')), { stopReason: 'end_turn' };
		if (text === 'stuck') return say('working'), new Promise(() => undefined);
		if (text === 'wait') return say('working'), new Promise((done) => (cancel = done)).then(() => ({ stopReason: 'cancelled' }));
		say('I will ');
		say('look.');
		say('not for you', 'another-session');
		send({ method: '_x.ai/mcp/servers_updated', params: {} });
		const toolCall = { toolCallId: 'call/1', title: 'npm test', kind: text === 'other tool' ? 'other' : 'execute', status: 'pending', rawInput: { command: 'npm test' } };
		update({ sessionUpdate: 'tool_call', ...toolCall });
		const options = [
			{ optionId: 'always', name: 'Always', kind: 'allow_always' },
			...(text === 'only always' ? [] : [{ optionId: 'once', name: 'Yes', kind: 'allow_once' }]),
			{ optionId: 'no', name: 'No', kind: 'reject_once' },
		];
		const answer = await new Promise((done) => {
			asked.set(++nextAsk, done);
			send({ id: nextAsk, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'call/1' }, options } });
		});
		const picked = answer.outcome.optionId ?? answer.outcome.outcome;
		if (picked !== 'once') {
			update({ sessionUpdate: 'tool_call_update', toolCallId: 'call/1', status: 'failed' });
			say(`Picked ${picked}.`);
			return { stopReason: 'end_turn' };
		}
		update({ sessionUpdate: 'tool_call_update', toolCallId: 'call/1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'all pass' } }] });
		say('Done.');
		return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } };
	}

	const methods = {
		initialize: () => existsSync(join(home, 'slow')) ? new Promise(() => undefined) : ({ protocolVersion: 1, authMethods: [...(existsSync(auth) ? [{ id: 'cached_token' }] : []), { id: 'grok.com' }], agentCapabilities: { loadSession: true, sessionCapabilities: existsSync(join(home, 'no-resume')) ? {} : { resume: {} } }, _meta: { modelState: models } }),
		authenticate: ({ methodId }) => {
			// Any other method would open a sign-in page.
			if (methodId !== 'cached_token') process.exit(8);
			return {};
		},
		'session/new': () => {
			if (!existsSync(auth) || existsSync(join(home, 'expired'))) throw fail(-32000, 'Authentication required');
			const sessionId = `s${Date.now()}`;
			writeFileSync(sessions, JSON.stringify([...known(), sessionId]));
			return { sessionId, models };
		},
		'session/resume': ({ sessionId }) => {
			if (!known().includes(sessionId)) throw fail(-32002, 'Session not found');
			return { models };
		},
		'session/load': ({ sessionId }) => {
			send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'said before' } } } });
			return { models };
		},
		'session/set_config_option': ({ value }) => ((model = value), { configOptions: [] }),
		'session/prompt': prompt,
	};

	createInterface({ input: process.stdin }).on('line', async (line) => {
		const message = JSON.parse(line);
		if (message.jsonrpc !== '2.0') process.exit(7);
		if (!message.method) return asked.get(message.id)?.(message.result);
		if (message.method === 'session/cancel') return cancel?.();
		try {
			send({ id: message.id, result: await methods[message.method](message.params) });
		} catch (error) {
			send({ id: message.id, error: { code: error.code ?? -32603, message: error.message } });
		}
	});
}
