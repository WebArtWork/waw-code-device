import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountAgent } from '../dist/agent.js';

export const fake = (name) => () => ({ file: process.execPath, args: [fileURLToPath(new URL(`./fakes/${name}.mjs`, import.meta.url))] });

export async function until(check, what = 'the condition', ms = 15_000) {
	for (const end = Date.now() + ms; Date.now() < end; ) {
		const value = await check();
		if (value) return value;
		await new Promise((done) => setTimeout(done, 20));
	}
	throw new Error(`Waited too long for ${what}.`);
}

export async function folder(t) {
	const path = await mkdtemp(join(tmpdir(), 'waw-code-device-'));
	t.after(() => rm(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
	return path;
}

export async function agentOf(t, home, driver) {
	t.after(() => driver.stop());
	await driver.start();
	return new AccountAgent({ name: 'Test', version: '1.0.0', description: '', folder: home, workspaces: join(home, 'work'), driver });
}

export async function collect(events) {
	const all = [];
	for await (const event of events) all.push(event);
	return all;
}

export const yes = async () => ({ approved: true });
export const no = async () => ({ approved: false, reason: 'not now' });
export const textIn = (events) => events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
export const find = (events, type) => events.find((e) => e.type === type);
