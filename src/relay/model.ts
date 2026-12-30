// The host side of the relay, in step with src/app/feature/relay/ of WebArtWork/code.webart.work.
import { isTarget } from '../github.js';
import type { Event } from '@wawjs/ai-client';

/**
 * Remote launch through Firestore. A computer that runs an agent (the host) lists itself as a device and
 * listens for commands; any other signed-in device of the same account writes commands and watches the
 * log of events. The agent token never goes to Firestore: the host talks to its own agent.
 *
 * agentApps/{appId}/users/{uid}/devices/{deviceId}                        the device
 *   .../commands/{commandId}                                              what a remote device asks for
 *   .../sessions/{sessionId}                                              a session the relay carries
 *   .../sessions/{sessionId}/log/{entryId}                                what the session said, in order
 */

/** A device counts as online when its heartbeat is newer than this. */
export const ONLINE_MS = 90_000;
export const HEARTBEAT_MS = 30_000;
/** Commands and log entries are kept this long; set a Firestore TTL policy on `expireAt`. */
export const KEEP_DAYS = 7;
/** A prompt is cut to this many characters: room for a pull request's diff. */
export const MAX_PROMPT = 70_000;
/** The same for a member of an organization: what fits a local model. The Firestore rules know it too. */
export const MAX_MEMBER_PROMPT = 24_000;
/** A log entry stays far below the 1 MiB limit of a Firestore document. */
export const MAX_ENTRY_JSON = 200_000;
export const MAX_NAME = 80;
/** Text events are merged for this long before one write. */
export const FLUSH_MS = 400;
/** How often a log entry is tried before its turn counts as failed. */
export const LOG_TRIES = 6;

export type CommandType = 'message' | 'approval' | 'cancel' | 'createSession' | 'comment';
export type CommandStatus = 'pending' | 'running' | 'done' | 'error';
export type Decision = 'approve' | 'deny' | 'remember';

export interface RelayDevice {
	id: string;
	name: string;
	platform: string;
	agentName: string;
	allowRemoteApprovals: boolean;
	/** ms since epoch of the last heartbeat, 0 when unknown. */
	lastSeen: number;
}

/** The project a message belongs to: the device copies its repositories and tells the agent about them. */
export interface RelayProject {
	id: string;
	name: string;
	/** GitHub repositories, "owner/name". */
	repositories: string[];
}

export interface RelayCommand {
	id: string;
	type: CommandType;
	status: CommandStatus;
	sessionId?: string;
	text?: string;
	callId?: string;
	decision?: Decision;
	/** The member of an organization who asks; missing on the account's own devices. */
	uid?: string;
	/** The shared model a member's new session uses. */
	model?: string;
	/** Only with a comment: the issue or pull request it goes under, "owner/name#25". */
	target?: string;
	/** Only with a message of a project's session; a code review has none. */
	project?: RelayProject;
	error?: string;
	resultSessionId?: string;
}

/** What a remote device sends (the store adds id, status and times). */
export type NewCommand = Pick<RelayCommand, 'type' | 'sessionId' | 'text' | 'callId' | 'decision'>;

export interface RelaySessionInfo {
	id: string;
	title: string;
	/** ms since epoch. */
	updatedAt: number;
}

/** One line of a session's log: the user's prompt or one event of the agent (as JSON). */
export interface LogEntry {
	id: string;
	/** Orders the log: milliseconds times 1000 plus a counter. */
	n: number;
	kind: 'user' | 'event';
	/** The event type (`done`, `text`, ...), kept apart so a log can be read without parsing. */
	type?: string;
	text?: string;
	json?: string;
}

export type NewLogEntry = Pick<LogEntry, 'n' | 'kind' | 'type' | 'text' | 'json'>;

export interface PendingApproval {
	sessionId: string;
	callId: string;
	tool: string;
	summary: string;
	access: string[];
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const TYPES: readonly CommandType[] = ['message', 'approval', 'cancel', 'createSession', 'comment'];
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
export const MAX_REPOSITORIES = 100;
const DECISIONS: readonly Decision[] = ['approve', 'deny', 'remember'];

export const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);

export function newId(prefix: string): string {
	const random = Math.random().toString(36).slice(2, 10);

	return `${prefix}${Date.now().toString(36)}${random}`.slice(0, 64);
}

export const cleanName = (value: string) => value.trim().slice(0, MAX_NAME);

export const expireAt = (now = Date.now()) => new Date(now + KEEP_DAYS * 86_400_000);

export const isOnline = (device: Pick<RelayDevice, 'lastSeen'>, now = Date.now()) =>
	device.lastSeen > 0 && now - device.lastSeen < ONLINE_MS;

/** The names become folders and arguments of git, so anything but plain ones is left out. */
export function parseProject(value: unknown): RelayProject | undefined {
	if (!value || typeof value !== 'object') {
		return undefined;
	}

	const { id, name, repositories } = value as Record<string, unknown>;

	if (!isId(id) || !Array.isArray(repositories)) {
		return undefined;
	}

	const valid = repositories.filter((item): item is string => typeof item === 'string' && REPOSITORY.test(item) && !/\/\.{1,2}$|\/\.git$/i.test(item));
	const unique = new Map(valid.map((item) => [item.toLowerCase(), item]));

	return { id, name: typeof name === 'string' ? cleanName(name) : '', repositories: [...unique.values()].slice(0, MAX_REPOSITORIES) };
}

/**
 * Reads a command document. The host trusts nothing in it: an unknown type, a bad id or a missing
 * piece gives null and the command is refused.
 */
export function parseCommand(id: string, data: Record<string, unknown>): RelayCommand | null {
	const type = data['type'];
	const status = data['status'];

	if (!isId(id) || !TYPES.includes(type as CommandType)) {
		return null;
	}

	const command: RelayCommand = {
		id,
		type: type as CommandType,
		status: ['pending', 'running', 'done', 'error'].includes(status as string)
			? (status as CommandStatus)
			: 'pending',
	};
	const sessionId = data['sessionId'];
	const text = data['text'];
	const callId = data['callId'];
	const decision = data['decision'];

	if (sessionId !== undefined) {
		if (!isId(sessionId)) {
			return null;
		}

		command.sessionId = sessionId;
	}

	if (typeof text === 'string') {
		command.text = text.slice(0, MAX_PROMPT);
	}

	if (callId !== undefined) {
		if (!isId(callId)) {
			return null;
		}

		command.callId = callId;
	}

	if (DECISIONS.includes(decision as Decision)) {
		command.decision = decision as Decision;
	}

	if (typeof data['uid'] === 'string') {
		command.uid = data['uid'].slice(0, 128);
	}

	if (typeof data['model'] === 'string') {
		command.model = data['model'].slice(0, 100);
	}

	const project = type === 'message' ? parseProject(data['project']) : undefined;

	if (project) {
		command.project = project;
	}

	// What the host answered, for the device that asked.
	if (typeof data['error'] === 'string') {
		command.error = data['error'].slice(0, 300);
	}

	if (isId(data['resultSessionId'])) {
		command.resultSessionId = data['resultSessionId'];
	}

	if (type === 'comment') {
		if (!isTarget(data['target']) || !command.text?.trim()) {
			return null;
		}

		command.target = data['target'];

		return command;
	}

	if (command.type !== 'createSession' && !command.sessionId) {
		return null;
	}

	if (command.type === 'message' && !command.text?.trim()) {
		return null;
	}

	if (command.type === 'approval' && (!command.callId || !command.decision)) {
		return null;
	}

	return command;
}

/** Cuts the parts of an event that can be huge (a tool result) so one entry fits a Firestore document. */
export function shrinkEvent(event: Event, max = MAX_ENTRY_JSON): string {
	const json = JSON.stringify(event);

	if (json.length <= max) {
		return json;
	}

	if (event.type === 'tool_result') {
		const room = Math.max(1000, max - 2000);
		const output = event.output.slice(0, room);

		return JSON.stringify({ ...event, output: `${output}\n... (cut: the result was too long to relay)` });
	}

	if (event.type === 'text') {
		return JSON.stringify({ ...event, delta: event.delta.slice(0, max - 2000) });
	}

	return JSON.stringify({
		schemaVersion: event.schemaVersion,
		sessionId: event.sessionId,
		seq: event.seq,
		type: 'error',
		code: 'internal',
		message: 'An event was too large to relay.',
	});
}

/** Merges neighbouring text events of one message, so a long reply is a few writes, not hundreds. */
export function coalesce(events: Event[]): Event[] {
	const merged: Event[] = [];

	for (const event of events) {
		const last = merged[merged.length - 1];

		if (last?.type === 'text' && event.type === 'text') {
			merged[merged.length - 1] = { ...last, delta: last.delta + event.delta };
		} else {
			merged.push(event);
		}
	}

	return merged;
}

