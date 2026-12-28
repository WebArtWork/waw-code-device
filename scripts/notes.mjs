// Copies the notes about the weaknesses of each waw LLM Qwen version from its repository into src/notes.ts.
//   node scripts/notes.mjs <commit>   take the notes of that commit
//   node scripts/notes.mjs --check    fail when src/notes.ts differs from the commit it names (CI)
import { readFile, writeFile } from 'node:fs/promises';

const file = new URL('../src/notes.ts', import.meta.url);
const versions = ['3.5-0.8b', '3.5-2b', '3.5-4b', '3.5-9b', '4-35b'];
const current = await readFile(file, 'utf8').catch(() => '');
const check = process.argv[2] === '--check';
const commit = check ? /NOTES_COMMIT = '([0-9a-f]{40})'/.exec(current)?.[1] : process.argv[2];
if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('Give a full commit of WebArtWork/waw-llm-qwen, or --check.');

const quoted = (text) => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
const entries = await Promise.all(
	versions.map(async (version) => {
		const response = await fetch(`https://raw.githubusercontent.com/WebArtWork/waw-llm-qwen/${commit}/versions/${version}/notes.md`, { signal: AbortSignal.timeout(20_000) });
		if (!response.ok) throw new Error(`${version}: GitHub answered ${response.status}.`);
		const notes = (await response.text()).split(/\r?\n/).filter((line) => line.startsWith('- '));
		return `\t'waw-llm-qwen:${version}': [${notes.length ? `\n${notes.map((note) => `\t\t${quoted(note)},\n`).join('')}\t` : ''}],\n`;
	}),
);
const text = `// Written by scripts/notes.mjs from https://github.com/WebArtWork/waw-llm-qwen: change the notes there, not here.
export const NOTES_COMMIT = '${commit}';

/** What each version often does wrong, one general habit a line. */
export const NOTES: Record<string, string[]> = {
${entries.join('')}};
`;
if (!check) await writeFile(file, text);
else if (current.replaceAll('\r\n', '\n') !== text) {
	console.error('src/notes.ts differs from the notes in waw-llm-qwen. Run: node scripts/notes.mjs <commit>');
	process.exit(1);
}
console.log(check ? 'The notes match.' : `Notes of ${commit} written.`);
