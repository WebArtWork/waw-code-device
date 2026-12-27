// A stand-in for Claude Code: its commands, its stream and its permission question over MCP.
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const home = process.env.CLAUDE_CONFIG_DIR;
const signedIn = join(home, 'signed-in');
const say = (message) => console.log(JSON.stringify(message));
const flag = (name) => args[args.indexOf(name) + 1];

if (args[0] === 'auth' && args[1] === 'status') {
	const yes = existsSync(signedIn);
	console.log(JSON.stringify(yes ? { loggedIn: true, authMethod: 'claude.ai', email: 'me@example.com', subscriptionType: 'max' } : { loggedIn: false, authMethod: 'none' }, null, 2));
	process.exit(yes ? 0 : 1);
} else if (args[0] === 'auth' && args[1] === 'login') {
	console.log('Opening browser to sign in...');
	console.log("If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&state=abc");
	createInterface({ input: process.stdin }).once('line', (code) => {
		if (code !== 'good-code#state') {
			console.error('Invalid code');
			process.exit(1);
		}
		writeFileSync(signedIn, '');
		process.exit(0);
	});
} else if (args[0] === 'auth') {
	rmSync(signedIn, { force: true });
} else {
	let prompt = '';
	for await (const chunk of process.stdin) prompt += chunk;
	if (prompt === '/usage') {
		say({ type: 'result', subtype: 'success', is_error: false, result: 'Current session: 12% used · resets Dec 27, 6:30am (Europe/Kyiv)\nCurrent week (all models): 41% used · resets Jan 2, 9am (Europe/Kyiv)' });
	} else if (prompt === 'expired') {
		say({ type: 'result', subtype: 'success', is_error: true, result: 'OAuth token has expired. Please run /login' });
	} else {
		say({ type: 'system', subtype: 'init', session_id: flag('--resume') ?? flag('--session-id') });
		say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'a1' } } });
		say({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
		say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: args.includes('--resume') ? 'Again.' : 'Hello.' } } });
		const input = { command: 'npm test' };
		say({ type: 'assistant', message: { id: 'a1', content: [{ type: 'text', text: 'Hello.' }, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input }] } });
		const { url } = JSON.parse(flag('--mcp-config')).mcpServers.waw;
		const call = async (id, method, params) => {
			const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', ...(id ? { id } : {}), method, params }) });
			const text = await response.text();
			const json = text.includes('data: ') ? text.slice(text.indexOf('data: ') + 6) : text;
			return json ? JSON.parse(json).result : undefined;
		};
		await call(1, 'initialize', { protocolVersion: '2025-06-18' });
		await call(0, 'notifications/initialized');
		const answer = JSON.parse((await call(2, 'tools/call', { name: 'approve', arguments: { tool_name: 'Bash', input, tool_use_id: 'toolu_1' } })).content[0].text);
		say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: answer.behavior === 'allow' ? 'all pass' : answer.message, is_error: answer.behavior !== 'allow' }] } });
		say({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.13, resetsAt: 1798400000 }, seven_day: { utilization: 0.42, resetsAt: 1798900000 } } } });
		say({ type: 'assistant', message: { id: 'a2', content: [{ type: 'text', text: 'Done.' }] } });
		say({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', usage: { input_tokens: 5, cache_read_input_tokens: 5, output_tokens: 3 } });
	}
}
