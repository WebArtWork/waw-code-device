import type { Github } from '../github.js';
import type { AgentClient, Event } from '@wawjs/ai-client';
import {
	coalesce,
	FLUSH_MS,
	LOG_TRIES,
	HEARTBEAT_MS,
	shrinkEvent,
	type NewLogEntry,
	type PendingApproval,
	type RelayCommand,
	type RelayProject,
} from './model.js';
import { DeviceRemoved, type DeviceRecord, type RelayStore } from './store.js';

/** The part of the agent client the bridge uses. */
export type BridgeClient = Pick<AgentClient, 'createSession' | 'sendMessage' | 'approve' | 'cancel'>;

export type BridgeState = 'starting' | 'on' | 'error';

export interface BridgeOptions {
	store: RelayStore;
	client: BridgeClient;
	/** This device as the other devices see it. `allowRemoteApprovals` is read again at each use. */
	device: Omit<DeviceRecord, 'allowRemoteApprovals'>;
	allowRemoteApprovals: () => boolean;
	/** The agent of a project's session works without asking anybody. Read again at each question. */
	autoApprove?: () => boolean;
	/** Gets the project's files ready for the session and gives what the agent is told about them. */
	prepare?: (project: RelayProject, sessionId: string, options: { first: boolean; signal: AbortSignal }) => Promise<string>;
	/** The GitHub account of this computer, and comments written with it; missing for a computer shared with members. */
	github?: Pick<Github, 'status' | 'comment'>;
	/** The account's limits, read again at each heartbeat. */
	usage?: () => string | undefined;
	/** The model new sessions run on, read again at each heartbeat. */
	model?: () => Promise<string | undefined>;
	/** Another device of the account took this one off the list. */
	onRemoved?: () => void;
	/** The approvals waiting for a person at this computer. */
	onPending?: (pending: PendingApproval[]) => void;
	onState?: (state: BridgeState, message?: string) => void;
	heartbeatMs?: number;
	flushMs?: number;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The host side of the relay: lists this computer, runs the commands other devices write against the
 * local agent, and writes what the agent says to the log. It never exposes the agent: only the four
 * kinds of command below are carried out, and only for sessions it is told about by id.
 */
export class RelayBridge {
	private readonly _opts: BridgeOptions;
	private readonly _active = new Set<string>();
	private readonly _pending = new Map<string, PendingApproval>();
	private readonly _titled = new Set<string>();
	private readonly _controllers = new Set<AbortController>();
	/** Sessions whose files are being made ready: the agent cannot be told to stop yet. */
	private readonly _preparing = new Map<string, Set<AbortController>>();
	/** What the agent was last told about the project, by session. */
	private readonly _told = new Map<string, string>();
	private _heartbeat: ReturnType<typeof setInterval> | undefined;
	private _retry: ReturnType<typeof setTimeout> | undefined;
	private _stopWatching: (() => void) | undefined;
	private _chain: Promise<void> = Promise.resolve();
	private _last = 0;
	private _stopped = false;

	constructor(options: BridgeOptions) {
		this._opts = options;
	}

	get pending(): PendingApproval[] {
		return [...this._pending.values()];
	}

	async start(): Promise<void> {
		this._stopped = false;
		this._opts.onState?.('starting');
		await this._open();
	}

	/** Lists the device and listens; tries again until it works, since the connection may be down at the start. */
	private async _open(): Promise<void> {
		try {
			await this._announce();

			if (this._stopped) {
				return;
			}

			this._heartbeat = setInterval(
				() => void this._announce().catch((error) => this._fail(error)),
				this._opts.heartbeatMs ?? HEARTBEAT_MS,
			);
			const stopWatching = await this._opts.store.watchCommands(
				this._opts.device.id,
				(commands, invalid) => this._onCommands(commands, invalid),
				(error) => {
					// A refused listener ends for good. Without it the device would look online and take no commands.
					this._fail(error);
					clearInterval(this._heartbeat);
					this._again();
				},
			);

			if (this._stopped) {
				stopWatching();
				return;
			}

			this._stopWatching = stopWatching;
			this._opts.onState?.('on');
		} catch (error) {
			clearInterval(this._heartbeat);
			this._fail(error);

			if (!(error instanceof DeviceRemoved)) {
				this._again();
			}
		}
	}

	private _again(): void {
		clearTimeout(this._retry);

		if (!this._stopped) {
			this._retry = setTimeout(() => void this._open(), this._opts.heartbeatMs ?? HEARTBEAT_MS);
		}
	}

	/** Stops listening, ends the turns it started and takes the device off the list. */
	async stop(): Promise<void> {
		this._stopped = true;
		clearInterval(this._heartbeat);
		clearTimeout(this._retry);
		this._stopWatching?.();
		this._stopWatching = undefined;

		for (const controller of this._controllers) {
			controller.abort();
		}

		this._controllers.clear();
		this._setPending(() => this._pending.clear());

		try {
			await this._opts.store.removeDevice(this._opts.device.id);
		} catch (error) {
			console.error(error);
		}
	}

	/** A person at this computer answers an approval that a remote turn is waiting for. */
	async resolve(callId: string, decision: 'approve' | 'deny' | 'remember'): Promise<void> {
		const request = this._pending.get(callId);

		if (!request) {
			return;
		}

		this._setPending(() => this._pending.delete(callId));
		await this._opts.client.approve(request.sessionId, {
			callId,
			approved: decision !== 'deny',
			...(decision === 'remember' ? { remember: true } : {}),
		});
	}

	private async _announce() {
		const [model, github] = await Promise.all([this._opts.model?.().catch(() => undefined), this._opts.github?.status()]);

		// Stopped while the agent was asked: the device must not come back on the list.
		if (this._stopped) {
			return;
		}

		await this._opts.store.announce({
			...this._opts.device,
			allowRemoteApprovals: this._opts.allowRemoteApprovals(),
			usage: this._opts.usage?.(),
			...(model ? { model } : {}),
			...(github ? { github } : {}),
		});
	}

	private _fail(error: unknown) {
		if (this._stopped) {
			return;
		}

		if (error instanceof DeviceRemoved) {
			this._opts.onRemoved?.();
			return;
		}

		console.error(error);
		this._opts.onState?.('error', message(error));
	}

	private _setPending(change: () => void) {
		change();
		this._opts.onPending?.(this.pending);
	}

	private _next(): number {
		this._last = Math.max(this._last + 1, Date.now() * 1000);

		return this._last;
	}

	private _onCommands(commands: RelayCommand[], invalid: string[]) {
		const deviceId = this._opts.device.id;

		for (const id of invalid) {
			void this._opts.store.updateCommand(deviceId, id, { status: 'error', error: 'Not a valid command.' });
		}

		for (const command of commands) {
			if (this._active.has(command.id)) {
				continue;
			}

			if (command.status === 'running') {
				// Left over from before this app restarted: nothing is running it.
				void this._opts.store.updateCommand(deviceId, command.id, {
					status: 'error',
					error: 'Interrupted: the app on the computer restarted.',
				});
				continue;
			}

			if (command.status === 'pending') {
				this._active.add(command.id);
				void this._run(command).finally(() => this._active.delete(command.id));
			}
		}
	}

	private async _run(command: RelayCommand) {
		const { store, client, device } = this._opts;

		try {
			await store.updateCommand(device.id, command.id, { status: 'running' });

			if (this._stopped) {
				// Sharing ended while the update was on its way: nothing new starts.
				throw new Error('Interrupted: sharing was turned off.');
			}

			switch (command.type) {
				case 'createSession': {
					const session = await client.createSession(
						{
							...(command.text?.trim() ? { title: command.text.trim().slice(0, 80) } : {}),
							...(command.model ? { model: command.model } : {}),
						},
					);

					await store.upsertSession(device.id, {
						id: session.id,
						...(session.title ? { title: session.title } : {}),
						...(command.uid ? { uid: command.uid } : {}),
					});
					await store.updateCommand(device.id, command.id, { status: 'done', resultSessionId: session.id });
					return;
				}

				case 'cancel':
					{
						const preparing = [...(this._preparing.get(command.sessionId!) ?? [])];

						for (const controller of preparing) {
							controller.abort();
						}

						// Another message of the session may be with the agent already; with none there, that is no failure.
						await client.cancel(command.sessionId!).catch((error) => {
							if (!preparing.length) {
								throw error;
							}
						});
					}

					await store.updateCommand(device.id, command.id, { status: 'done' });
					return;

				case 'approval': {
					// Refusing is always safe, so another device may do it; allowing needs the setting.
					if (command.decision !== 'deny' && !this._opts.allowRemoteApprovals()) {
						await store.updateCommand(device.id, command.id, {
							status: 'error',
							error: 'Approvals are answered on the computer that runs the agent.',
						});
						return;
					}

					this._setPending(() => this._pending.delete(command.callId!));
					await client.approve(command.sessionId!, {
						callId: command.callId!,
						approved: command.decision !== 'deny',
						...(command.decision === 'remember' ? { remember: true } : {}),
					});
					await store.updateCommand(device.id, command.id, { status: 'done' });
					return;
				}

				case 'comment':
					if (!this._opts.github) throw new Error('This device does not write comments.');
					await this._opts.github.comment(command.target!, command.text!);
					await store.updateCommand(device.id, command.id, { status: 'done' });
					return;

				case 'message':
					await this._turn(command);
					await store.updateCommand(device.id, command.id, { status: 'done' });
					return;
			}
		} catch (error) {
			await store
				.updateCommand(device.id, command.id, { status: 'error', error: message(error).slice(0, 300) })
				.catch((failure) => console.error(failure));
		}
	}

	/** Writes to the log, a few times when the connection fails: entries have their number, so a repeat changes nothing. */
	private async _append(sessionId: string, entries: NewLogEntry[]): Promise<void> {
		for (let attempt = 1; ; attempt++) {
			try {
				return await this._opts.store.appendLog(this._opts.device.id, sessionId, entries);
			} catch (error) {
				if (attempt === LOG_TRIES || this._stopped) {
					throw error;
				}

				await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * (this._opts.flushMs ?? FLUSH_MS)));
			}
		}
	}

	/** The prompt with what the agent has to know about the project: with the first message, and when it changed. */
	private async _withProject(project: RelayProject, sessionId: string, text: string): Promise<{ prompt: string; note?: string } | undefined> {
		const controller = new AbortController();
		const first = !this._told.has(sessionId);

		const preparing = this._preparing.get(sessionId) ?? new Set();

		this._preparing.set(sessionId, preparing.add(controller));
		this._controllers.add(controller);

		try {
			const note = await this._opts.prepare!(project, sessionId, { first, signal: controller.signal });

			controller.signal.throwIfAborted();

			// A command such as /review must stay as it is; the next message tells.
			if (text.trimStart().startsWith('/') || this._told.get(sessionId) === note) {
				return { prompt: text };
			}

			// At the end, so that the session is still named after the person's words.
			return { prompt: `${text}\n\n${note}`, note };
		} catch (error) {
			if (controller.signal.aborted) {
				return undefined;
			}

			// The agent can work without it.
			console.error('Project:', message(error));

			return { prompt: text };
		} finally {
			preparing.delete(controller);

			if (!preparing.size) {
				this._preparing.delete(sessionId);
			}

			this._controllers.delete(controller);
		}
	}

	/** Sends the prompt to the agent and writes the whole turn to the session's log. */
	private async _turn(command: RelayCommand) {
		const { store, client, device } = this._opts;
		const sessionId = command.sessionId!;
		const text = command.text!;
		const controller = new AbortController();
		let buffer: Event[] = [];
		let timer: ReturnType<typeof setTimeout> | undefined;

		this._controllers.add(controller);

		let lost: unknown;
		const write = (entries: NewLogEntry[]) => {
			this._chain = this._chain
				.then(() => this._append(sessionId, entries))
				.catch((error) => {
					lost = error;
					this._fail(error);
				});

			return this._chain;
		};
		const flush = () => {
			clearTimeout(timer);
			timer = undefined;

			if (!buffer.length) {
				return this._chain;
			}

			const events = coalesce(buffer);

			buffer = [];

			return write(
				events.map((event) => ({ n: this._next(), kind: 'event', type: event.type, json: shrinkEvent(event) })),
			);
		};

		const first = !this._titled.has(sessionId);

		this._titled.add(sessionId);
		await store.upsertSession(device.id, {
			id: sessionId,
			...(first ? { title: text.trim().slice(0, 60) } : {}),
			...(command.uid ? { uid: command.uid } : {}),
		});
		await write([{ n: this._next(), kind: 'user', text }]);

		let ended = false;

		try {
			controller.signal.throwIfAborted();

			const asked = command.project && this._opts.prepare ? await this._withProject(command.project, sessionId, text) : { prompt: text };

			if (!asked) {
				// Stopped before the agent was asked.
				buffer.push({ schemaVersion: '0.2', sessionId, seq: 0, type: 'done', stopReason: 'cancelled' } as Event);
				ended = true;
				return;
			}

			controller.signal.throwIfAborted();

			for await (const event of client.sendMessage(sessionId, asked.prompt, controller.signal)) {
				// Only a turn that went through shows that the agent has it. After a failure or a stop the note goes again, which does no harm.
				if (asked.note !== undefined && event.type === 'done' && !['error', 'cancelled'].includes(event.stopReason)) {
					this._told.set(sessionId, asked.note);
				}

				// A code review only reads, so whatever it asks for goes to a person.
				if (event.type === 'approval_request' && command.project && !/^\/review\b/i.test(text.trim()) && this._opts.autoApprove?.()) {
					try {
						await client.approve(sessionId, { callId: event.callId, approved: true });
						continue;
					} catch (error) {
						// Then a person is asked, as without the setting.
						console.error('Approval:', message(error));
					}
				}

				buffer.push(event);

				if (event.type === 'approval_request') {
					this._setPending(() =>
						this._pending.set(event.callId, {
							sessionId,
							callId: event.callId,
							tool: event.tool,
							summary: event.summary,
							access: event.access,
						}),
					);
				} else if (event.type === 'tool_result') {
					this._setPending(() => this._pending.delete(event.callId));
				}

				if (event.type === 'done') {
					ended = true;
				}

				if (event.type === 'text' || event.type === 'message_start') {
					timer ??= setTimeout(() => void flush(), this._opts.flushMs ?? FLUSH_MS);
				} else {
					await flush();
				}
			}
		} catch (error) {
			if (!this._stopped) {
				buffer.push({
					schemaVersion: '0.2',
					sessionId,
					seq: 0,
					type: 'error',
					code: 'internal',
					message: message(error).slice(0, 300),
				} as Event);
			}

			throw error;
		} finally {
			if (!ended) {
				buffer.push({ schemaVersion: '0.2', sessionId, seq: 0, type: 'done', stopReason: 'error' } as Event);
			}

			await flush();
			this._controllers.delete(controller);
			this._setPending(() => {
				for (const [callId, request] of this._pending) {
					if (request.sessionId === sessionId) {
						this._pending.delete(callId);
					}
				}
			});
		}

		if (lost && !this._stopped) {
			throw new Error(`A part of the answer could not be sent here (${message(lost)}). It is complete on the computer.`);
		}
	}
}
