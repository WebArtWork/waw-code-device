import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { SERVICE_HOME, SERVICE_WORKSPACES } from './store.js';

const UNIT = 'waw-code-device.service';
const USER = 'waw-code';
export { USER as SERVICE_USER };
const SYSTEM_UNIT = `/etc/systemd/system/${UNIT}`;

export interface Autostart {
	/** The file that starts the device. */
	file: string;
	content: string;
}

/** Quotes one word of a systemd command line. */
const unitWord = (word: string) => `"${word.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;

/** The Linux service: its own user without admin rights, and no way to gain them. */
export function systemUnit(node: string, cli: string): string {
	return `[Unit]
Description=wawCode device
Documentation=https://github.com/WebArtWork/waw-code-device
After=network-online.target
Wants=network-online.target

[Service]
User=${USER}
Group=${USER}
Environment=WAW_CODE_DEVICE_HOME=${SERVICE_HOME}
Environment=HOME=${SERVICE_HOME}
Environment=PATH=${dirname(node)}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WorkingDirectory=${SERVICE_WORKSPACES}
ExecStart=${unitWord(node)} ${unitWord(cli)} start --foreground
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true

[Install]
WantedBy=multi-user.target
`;
}

/** How the device starts with this person's session on their own computer. */
export function userAutostart(platform: NodeJS.Platform, node: string, cli: string, home = homedir(), appData = process.env['APPDATA']): Autostart {
	if (platform === 'win32') {
		const quoted = (word: string) => `""${word}""`;
		return {
			file: join(appData ?? join(home, 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'wawCode device.vbs'),
			// Window style 0: no console window. UTF-16 is the encoding Windows Script reads for any user name.
			content: `CreateObject("WScript.Shell").Run "${quoted(node)} ${quoted(cli)} start --foreground", 0, False\r\n`,
		};
	}
	if (platform === 'darwin') {
		const xml = (word: string) => word.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
		return {
			file: join(home, 'Library', 'LaunchAgents', 'work.webart.waw-code-device.plist'),
			content: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>work.webart.waw-code-device</string>
<key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(cli)}</string><string>start</string><string>--foreground</string></array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(dirname(node))}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
<key>RunAtLoad</key><true/>
</dict></plist>
`,
		};
	}
	return {
		file: join(home, '.config', 'systemd', 'user', UNIT),
		content: `[Unit]
Description=wawCode device

[Service]
Environment=PATH=${dirname(node)}:/usr/local/bin:/usr/bin:/bin
ExecStart=${unitWord(node)} ${unitWord(cli)} start --foreground
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`,
	};
}

/** Node.js in someone's home folder (nvm, fnm, volta) is closed to the service's user and moves with each version. */
export function nodeForService(node: string, cli: string): void {
	const inHome = [node, cli].find((path) => /^\/(home|root|Users)\//.test(path));
	if (inHome) {
		throw new Error(
			`${inHome} is in a home folder, so the service could not use it. Install Node.js 24 for the whole system (https://nodejs.org), then run: sudo npm install -g @wawjs/waw-code-device`,
		);
	}
}

const isRoot = () => process.getuid?.() === 0;
const run = (file: string, args: string[]) => execFileSync(file, args, { stdio: ['ignore', 'inherit', 'inherit'] });

/** Makes the device start by itself and starts it. Safe to run again. */
export function setup(node: string, cli: string): string {
	if (process.platform === 'linux' && isRoot()) {
		nodeForService(node, cli);
		if (!existsSync('/run/systemd/system')) throw new Error('This server has no systemd. Run "waw-code-device start --foreground" with your own service manager.');
		try {
			execFileSync('id', ['-u', USER], { stdio: 'ignore' });
		} catch {
			run('useradd', ['--system', '--user-group', '--home-dir', SERVICE_HOME, '--shell', '/usr/sbin/nologin', USER]);
		}
		run('install', ['-d', '-o', USER, '-g', USER, '-m', '0700', SERVICE_HOME]);
		run('install', ['-d', '-o', USER, '-g', USER, '-m', '0750', SERVICE_WORKSPACES]);
		writeFileSync(SYSTEM_UNIT, systemUnit(node, cli), { mode: 0o644 });
		run('systemctl', ['daemon-reload']);
		run('systemctl', ['enable', '--quiet', UNIT]);
		run('systemctl', ['restart', UNIT]);
		return `The device runs as the service ${UNIT} and starts with the server. Projects: ${SERVICE_WORKSPACES}.`;
	}
	const { file, content } = userAutostart(process.platform, node, cli);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, process.platform === 'win32' ? Buffer.from(`\ufeff${content}`, 'utf16le') : content);
	if (process.platform === 'linux') {
		run('systemctl', ['--user', 'daemon-reload']);
		run('systemctl', ['--user', 'enable', '--now', '--quiet', UNIT]);
	}
	return `The device starts when you sign in to this computer (${file}).`;
}

/** Undoes setup. Accounts, sessions and projects stay. */
export function removeSetup(): string {
	if (process.platform === 'linux' && existsSync(SYSTEM_UNIT)) {
		if (!isRoot()) throw new Error('Run it with sudo.');
		run('systemctl', ['disable', '--now', '--quiet', UNIT]);
		rmSync(SYSTEM_UNIT);
		run('systemctl', ['daemon-reload']);
		return `The service is removed. Its data stays in ${SERVICE_HOME} and projects in ${SERVICE_WORKSPACES}.`;
	}
	const { file } = userAutostart(process.platform, '', '');
	if (process.platform === 'linux' && existsSync(file)) run('systemctl', ['--user', 'disable', '--now', '--quiet', UNIT]);
	rmSync(file, { force: true });
	return 'The device no longer starts by itself.';
}

/** Starts the device without a window, apart from the program that asked. Its output goes to <home>/device.log. */
export function startDetached(node: string, cli: string, home: string): void {
	mkdirSync(home, { recursive: true, mode: 0o700 });
	const file = join(home, 'device.log');
	const large = existsSync(file) && statSync(file).size > 5 * 1024 * 1024;
	const log = openSync(file, large ? 'w' : 'a', 0o600);
	const child = spawn(node, [cli, 'start', '--foreground'], { detached: true, windowsHide: true, stdio: ['ignore', log, log], env: { ...process.env, WAW_CODE_DEVICE_HOME: home } });
	child.on('error', () => undefined);
	child.unref();
	closeSync(log);
}
