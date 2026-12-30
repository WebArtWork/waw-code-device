import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { APP_ORIGINS, DeviceError, type Device } from './device.js';

const MAX_BODY = 64 * 1024;

type Handler = (body: Record<string, any>, id: string) => Promise<unknown> | unknown;

const text = (value: unknown): string => {
	if (typeof value !== 'string') throw new DeviceError(400, 'A text value is missing.');
	return value;
};

/** The device's own API for the desktop app and the command line, on this computer only and with a token. */
export function controlRoutes(device: Device): Record<string, Handler> {
	return {
		'GET /state': () => device.state(),
		'PATCH /settings': (body) =>
			device.update({
				...(body['name'] !== undefined ? { name: text(body['name']) } : {}),
				...(body['allowRemoteApprovals'] !== undefined ? { allowRemoteApprovals: body['allowRemoteApprovals'] === true } : {}),
				...(body['autoApprove'] !== undefined ? { autoApprove: body['autoApprove'] === true } : {}),
				...(body['workspaces'] !== undefined ? { workspaces: text(body['workspaces']) } : {}),
			}),
		'POST /github': async () => ({ github: await device.checkGithub() }),
		'POST /link/browser': async () => ({ url: await device.linkInBrowser() }),
		'POST /link': (body) => device.linkWithToken(text(body['idToken'])),
		'DELETE /link': () => device.unlink(),
		'POST /accounts': (body) => device.addAccount(body['kind'], body['name'] === undefined ? undefined : text(body['name'])),
		'PATCH /accounts/:id': (body, id) => device.renameAccount(id, text(body['name'])),
		'DELETE /accounts/:id': (_body, id) => device.removeAccount(id),
		'POST /accounts/:id/retry': (_body, id) => device.retryAccount(id),
		'POST /accounts/:id/login': (body, id) => device.login(id, body['method'] === 'code' ? 'code' : 'browser'),
		'POST /accounts/:id/code': (body, id) => device.finishLogin(id, text(body['code'])),
		'DELETE /accounts/:id/login': (_body, id) => device.cancelLogin(id),
		'POST /accounts/:id/logout': (_body, id) => device.logout(id),
		'POST /accounts/:id/usage': async (_body, id) => ({ usage: await device.refreshUsage(id) }),
		'POST /tools/update': () => device.updateTools(),
		'POST /agents/:id': (_body, id) => device.addAgent(id),
		'PATCH /agents/:id': (body, id) => {
			const set = body['env'];
			if (!set || typeof set !== 'object' || Object.values(set).some((value) => typeof value !== 'string')) throw new DeviceError(400, 'Give env as names and text values.');
			return device.setAgentEnv(id, set);
		},
		'DELETE /agents/:id': (_body, id) => device.removeAgent(id),
		'POST /organizations/:id/share': (_body, id) => device.shareWith(id),
		'DELETE /organizations/:id/share': (_body, id) => device.unshareWith(id),
		'POST /ollama': () => device.installOllama(),
		'POST /models/:id': (_body, id) => device.installModel(id),
		'POST /approvals/:id': (body, id) => {
			const decision = body['decision'];
			if (!['approve', 'deny', 'remember'].includes(decision)) throw new DeviceError(400, 'The decision is approve, deny or remember.');
			return device.answer(id, decision);
		},
	};
}

async function readBody(req: IncomingMessage): Promise<Record<string, any>> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY) throw new DeviceError(400, 'The request is too large.');
		chunks.push(chunk as Buffer);
	}
	if (!size) return {};
	try {
		const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
		if (body && typeof body === 'object' && !Array.isArray(body)) return body;
	} catch {
		// Refused below.
	}
	throw new DeviceError(400, 'The request is not a JSON object.');
}

export async function serveControl(device: Device, options: { port: number; token: string }): Promise<{ port: number; server: Server }> {
	const routes = controlRoutes(device);
	const expected = Buffer.from(`Bearer ${options.token}`);
	const server = createServer(async (req, res) => {
		const send = (status: number, body?: unknown) => {
			if (body === undefined) res.writeHead(status).end();
			else res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body));
		};
		const origin = req.headers.origin;
		if (origin && APP_ORIGINS.includes(origin)) {
			res.setHeader('access-control-allow-origin', origin);
			res.setHeader('vary', 'origin');
			res.setHeader('access-control-allow-headers', 'authorization, content-type');
			res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, DELETE');
		}
		if (req.method === 'OPTIONS') return send(204);
		try {
			const given = Buffer.from(req.headers.authorization ?? '');
			if (given.length !== expected.length || !timingSafeEqual(given, expected)) return send(401, { error: 'The token is wrong.' });
			const path = new URL(req.url ?? '/', 'http://device').pathname;
			const parts = path.split('/').filter(Boolean);
			if (parts[0] !== 'device' || parts[1] !== 'v1') return send(404, { error: 'Not found.' });
			const [, , area, rawId, action] = parts;
			let id = '';
			try {
				id = decodeURIComponent(rawId ?? '');
			} catch {
				throw new DeviceError(400, 'The address is not valid.');
			}
			const route = routes[`${req.method} /${area}${rawId ? (action ? `/:id/${action}` : '/:id') : ''}`] ?? (action ? undefined : routes[`${req.method} /${area}/${rawId}`]);
			if (!route) return send(404, { error: 'Not found.' });
			const answer = await route(await readBody(req), id);
			send(answer === undefined ? 204 : 200, answer);
		} catch (error) {
			if (res.headersSent) return void res.end();
			send(error instanceof DeviceError ? error.status : 500, { error: error instanceof Error ? error.message : String(error) });
		}
	});
	// Installing an agent answers when npm is done.
	server.requestTimeout = 0;
	const listen = (port: number) =>
		new Promise<void>((done, reject) => {
			server.once('error', reject);
			server.listen(port, '127.0.0.1', () => {
				server.removeListener('error', reject);
				done();
			});
		});
	try {
		await listen(options.port);
	} catch (error) {
		if ((error as { code?: string }).code !== 'EADDRINUSE') throw error;
		await listen(0);
	}
	return { port: (server.address() as AddressInfo).port, server };
}
