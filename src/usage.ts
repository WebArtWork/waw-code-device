/** One limit of a subscription, such as the five-hour or the weekly one. */
export interface UsageWindow {
	/** `five_hour`, `weekly`, or the provider's own name for another limit. */
	id: string;
	usedPercent: number;
	/** Milliseconds since the epoch, when the provider gives an exact time. */
	resetsAt?: number;
	/** The provider's own words for the reset time, when that is all it gives. */
	resetsText?: string;
}

export interface Usage {
	windows: UsageWindow[];
	/** The subscription refuses more work until a reset. */
	limited: boolean;
	updatedAt: number;
}

const percent = (value: number) => Math.min(100, Math.max(0, Math.round(value * 10) / 10));

function windowId(minutes: number | null | undefined, fallback: string): string {
	if (minutes === 300) return 'five_hour';
	if (minutes === 10_080) return 'weekly';
	return minutes ? `${minutes}_minutes` : fallback;
}

interface CodexWindow {
	usedPercent: number;
	windowDurationMins?: number | null;
	resetsAt?: number | null;
}

/** `account/rateLimits/read` of the Codex app-server. */
export function usageFromCodex(
	limits: { primary?: CodexWindow | null; secondary?: CodexWindow | null; rateLimitReachedType?: unknown } | null | undefined,
	now = Date.now(),
): Usage | undefined {
	const windows: UsageWindow[] = [];
	for (const [fallback, window] of [['primary', limits?.primary], ['secondary', limits?.secondary]] as const) {
		if (!window || typeof window.usedPercent !== 'number') continue;
		windows.push({
			id: windowId(window.windowDurationMins, fallback),
			usedPercent: percent(window.usedPercent),
			...(window.resetsAt ? { resetsAt: window.resetsAt * 1000 } : {}),
		});
	}
	if (!windows.length) return undefined;
	return { windows, limited: !!limits?.rateLimitReachedType || windows.some((w) => w.usedPercent >= 100), updatedAt: now };
}

interface ClaudeRateLimit {
	status?: string;
	resetsAt?: number;
	rateLimitType?: string;
	utilization?: number;
	unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number; status?: string }>;
}

const CLAUDE_IDS: Record<string, string> = { seven_day: 'weekly' };

/**
 * `rate_limit_event` of Claude Code's stream. Not in Anthropic's reference, so every field is optional here and an
 * event without percentages gives nothing instead of a wrong number.
 */
export function usageFromClaudeEvent(info: ClaudeRateLimit | null | undefined, now = Date.now()): Usage | undefined {
	const windows: UsageWindow[] = [];
	for (const [name, window] of Object.entries(info?.unifiedWindows ?? {})) {
		if (typeof window?.utilization !== 'number') continue;
		windows.push({
			id: CLAUDE_IDS[name] ?? name,
			usedPercent: percent(window.utilization * 100),
			...(window.resetsAt ? { resetsAt: window.resetsAt * 1000 } : {}),
		});
	}
	if (!windows.length && info?.rateLimitType && typeof info.utilization === 'number') {
		windows.push({
			id: CLAUDE_IDS[info.rateLimitType] ?? info.rateLimitType,
			usedPercent: percent(info.utilization * 100),
			...(info.resetsAt ? { resetsAt: info.resetsAt * 1000 } : {}),
		});
	}
	if (!windows.length) return undefined;
	return { windows, limited: info?.status === 'rejected', updatedAt: now };
}

/** The answer of `claude -p /usage`: "Current session: 12% used · resets Dec 27, 6:30am (Europe/Kyiv)". */
export function usageFromClaudeText(text: string, now = Date.now()): Usage | undefined {
	const windows: UsageWindow[] = [];
	for (const line of text.split(/\r?\n/)) {
		const match = /^\s*Current (session|week)(?: \(([^)]+)\))?:\s*([\d.]+)% used(.*)$/i.exec(line);
		if (!match) continue;
		const [, kind, scope, used, rest] = match;
		const resets = /resets\s+(.+?)\s*$/i.exec(rest!)?.[1];
		windows.push({
			id: kind!.toLowerCase() === 'session' ? 'five_hour' : !scope || /all models/i.test(scope) ? 'weekly' : `weekly ${scope}`,
			usedPercent: percent(Number(used)),
			...(resets ? { resetsText: resets } : {}),
		});
	}
	if (!windows.length) return undefined;
	return { windows, limited: windows.some((w) => w.usedPercent >= 100), updatedAt: now };
}
