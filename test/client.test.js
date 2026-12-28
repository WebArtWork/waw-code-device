import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DeviceClient } from '../dist/client.js';

test('a command tells an answer, a refusal, a lost connection and a stopped device apart', async (t) => {
	const home = await mkdtemp(join(tmpdir(), 'waw-client-'));
	const server = createServer(async (req, res) => {
		let body = '';
		for await (const part of req) body += part;
		if (req.url === '/device/v1/lost') return req.socket.destroy();
		if (req.url === '/device/v1/hangs') return;
		if (req.url === '/device/v1/slow') await new Promise((done) => setTimeout(done, 600));
		res.statusCode = req.url === '/device/v1/no' ? 409 : req.url === '/device/v1/empty' ? 204 : 200;
		res.end(res.statusCode === 204 ? '' : JSON.stringify(res.statusCode === 409 ? { error: 'Not now.' } : { method: req.method, token: req.headers.authorization, body: body && JSON.parse(body) }));
	});
	await new Promise((done) => server.listen(0, '127.0.0.1', done));
	const stop = () => {
		server.closeAllConnections();
		return new Promise((done) => server.close(done));
	};
	t.after(async () => {
		await stop();
		await rm(home, { recursive: true, force: true });
	});
	await writeFile(join(home, 'control.json'), JSON.stringify({ port: server.address().port, token: 'secret', pid: 1, version: '0' }));
	const client = new DeviceClient(home, 300);

	assert.deepEqual(await client.call('PATCH', '/settings', { name: 'Ноутбук' }), { method: 'PATCH', token: 'Bearer secret', body: { name: 'Ноутбук' } });
	assert.equal(await client.call('POST', '/empty'), undefined);
	await assert.rejects(client.call('POST', '/no'), /^Error: Not now\.$/);
	await assert.rejects(client.call('POST', '/lost'), /connection to the device was lost/);
	// A question ends when the device hangs; a command waits as long as its work takes.
	await assert.rejects(client.call('GET', '/hangs'), /does not answer/);
	assert.equal((await client.call('POST', '/slow')).method, 'POST');
	await stop();
	await assert.rejects(client.call('GET', '/state'), /does not run/);
});
