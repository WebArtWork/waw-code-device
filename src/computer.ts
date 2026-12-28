import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { detectSystem, type SystemInfo } from '@wawjs/ai-core';

const GB = 1024 ** 3;

/** What decides which local model runs well here. */
export interface Computer {
	memory: number;
	/** Logical processor cores. */
	cores: number;
	/** The graphics card with the most memory of its own, or the chip of an Apple computer. */
	card?: { name: string; memory: number };
	/** Apple silicon: `card.memory` is the part of the main memory that a model may take. */
	unified: boolean;
}

const run = (file: string, args: string[]) =>
	new Promise<string>((done) => execFile(file, args, { timeout: 5000, windowsHide: true }, (error, stdout) => done(error ? '' : stdout)));

/** Windows keeps the real size of every card here; the usual query stops at 4 GB. */
const WINDOWS_CARDS =
	"Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' -ErrorAction SilentlyContinue | Where-Object { $_.'HardwareInformation.qwMemorySize' } | ForEach-Object { [string]$_.'HardwareInformation.qwMemorySize' + '|' + $_.DriverDesc }";

export function readWindowsCards(text: string): Array<{ name: string; memory: number }> {
	return text.split(/\r?\n/).flatMap((line) => {
		const at = line.indexOf('|');
		const memory = Number(line.slice(0, at));
		return at > 0 && memory > 0 ? [{ name: line.slice(at + 1).trim() || 'Graphics card', memory }] : [];
	});
}

/** AMD cards on Linux say their memory in a file. */
async function linuxCards(root = '/sys/class/drm'): Promise<Array<{ name: string; memory: number }>> {
	const names = (await readdir(root).catch((): string[] => [])).filter((name) => /^card\d+$/.test(name));
	const sizes = await Promise.all(names.map((name) => readFile(join(root, name, 'device', 'mem_info_vram_total'), 'utf8').then(Number, () => 0)));
	return sizes.filter((memory) => memory > 0).map((memory) => ({ name: 'AMD graphics card', memory }));
}

export function computerFrom(system: SystemInfo, more: Array<{ name: string; memory: number }> = []): Computer {
	const memory = system.memory.totalBytes;
	const base = { memory, cores: system.cpu.cores, unified: system.unifiedMemory };
	if (system.unifiedMemory) {
		// macOS lets the graphics part use about two thirds of a small memory and three quarters of a large one.
		const name = system.gpus.find((one) => one.vendor === 'apple')?.name ?? system.cpu.model;
		return { ...base, card: { name, memory: memory * (memory > 36 * GB ? 0.75 : 0.6) } };
	}
	const cards = [...system.gpus.flatMap((one) => (one.vramBytes ? [{ name: one.name, memory: one.vramBytes }] : [])), ...more];
	const card = cards.sort((a, b) => b.memory - a.memory)[0];
	return card ? { ...base, card } : base;
}

export async function detectComputer(): Promise<Computer> {
	const [system, more] = await Promise.all([
		detectSystem(),
		process.platform === 'win32' ? run('powershell.exe', ['-NoProfile', '-Command', WINDOWS_CARDS]).then(readWindowsCards) : process.platform === 'linux' ? linuxCards() : [],
	]);
	return computerFrom(system, more);
}
