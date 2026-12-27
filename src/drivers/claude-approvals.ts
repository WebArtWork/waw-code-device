import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface PermissionQuestion {
	tool: string;
	input: Record<string, unknown>;
	toolUseId: string;
}

export type PermissionAnswer = { behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string };

type Asker = (question: PermissionQuestion) => Promise<PermissionAnswer>;

const KEEP_ALIVE_MS = 15_000;
const MAX_BODY = 20 * 1024 * 1024;

/**
 * The small MCP server Claude Code asks through `--permission-prompt-tool`. It listens on this computer only, and every
 * turn has its own address that cannot be guessed, so one turn cannot answer for another.
 */
export class ClaudeApprovals {
	static readonly tool = 'mcp__waw__approve';
	private server?: Server;
	private starting?: Promise<void>;
	private port = 0;
	private readonly turns = new Map<string, Asker>();

	async open(ask: Asker): Promise<{ config: string; close: () => void }> {
		await this.listen();
		const key = randomBytes(24).toString('base64url');
		this.turns.set(key, ask);
		return {
			config: JSON.stringify({ mcpServers: { waw: { type: 'http', url: `http://127.0.0.1:${this.port}/${key}` } } }),
			close: () => void this.turns.delete(key),
		};
	}

	async stop(): Promise<void> {
		this.turns.clear();
		this.server?.closeAllConnections();
		this.server?.close();
		this.server = undefined;
		this.starting = undefined;
	}

	/** Turns that start together wait for the same server. */
	private listen(): Promise<void> {
		this.starting ??= this.start().catch((error: unknown) => {
			this.starting = undefined;
			throw error;
		});
		return this.starting;
	}

	private async start(): Promise<void> {
		const server = createServer((req, res) => void this.handle(req, res).catch(() => (res.headersSent ? res.end() : res.writeHead(500).end())));
		this.server = server;
		// An answer may take a person several minutes.
		server.requestTimeout = 0;
		await new Promise<void>((done, reject) => {
			server.once('error', reject);
			server.listen(0, '127.0.0.1', done);
		});
		this.port = (server.address() as AddressInfo).port;
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const ask = this.turns.get((req.url ?? '').slice(1));
		if (!ask) return void res.writeHead(404).end();
		if (req.method !== 'POST') return void res.writeHead(405).end();
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of req) {
			size += (chunk as Buffer).length;
			if (size > MAX_BODY) return void res.writeHead(413).end();
			chunks.push(chunk as Buffer);
		}
		const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number | string; method: string; params?: any };
		if (id === undefined) return void res.writeHead(202).end();
		const envelope = (result: unknown) => JSON.stringify({ jsonrpc: '2.0', id, result });
		const send = (result: unknown) => void res.writeHead(200, { 'content-type': 'application/json' }).end(envelope(result));
		switch (method) {
			case 'initialize':
				return send({ protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'waw', version: '1' } });
			case 'tools/list':
				return send({
					tools: [{ name: 'approve', description: 'Asks the person in wawCode for permission.', inputSchema: { type: 'object', properties: {}, additionalProperties: true } }],
				});
			case 'tools/call': {
				// A stream, so the connection stays alive while the person decides.
				res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
				res.write(': waiting\n\n');
				const alive = setInterval(() => res.write(': waiting\n\n'), KEEP_ALIVE_MS);
				try {
					const given = params?.arguments ?? {};
					const input = given.input && typeof given.input === 'object' ? given.input : {};
					const answer = await ask({ tool: String(given.tool_name ?? ''), input, toolUseId: String(given.tool_use_id ?? '') }).catch(
						(): PermissionAnswer => ({ behavior: 'deny', message: 'The question could not be shown to the person.' }),
					);
					res.end(`event: message\ndata: ${envelope({ content: [{ type: 'text', text: JSON.stringify(answer) }] })}\n\n`);
				} finally {
					clearInterval(alive);
				}
				return;
			}
			case 'ping':
				return send({});
			default:
				return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Not supported.' } }));
		}
	}
}
