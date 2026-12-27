#!/usr/bin/env bash
# Sets up a Debian or Ubuntu server as a wawCode device: Node.js 24 when it is missing, then the npm package and its
# service. Everything else is in the package. Run as root; safe to run again.
#
#   curl -fsSL https://raw.githubusercontent.com/WebArtWork/waw-code-device/master/install.sh | sudo bash
set -euo pipefail

main() {
	[ "$(id -u)" -eq 0 ] || { echo "Run it with sudo." >&2; exit 1; }
	command -v apt-get >/dev/null || { echo "This script knows Debian and Ubuntu. Elsewhere install Node.js 24, then: npm install -g @wawjs/waw-code-device" >&2; exit 1; }

	local major=0
	if command -v node >/dev/null; then major="$(node -p 'process.versions.node.split(".")[0]')"; fi
	if [ "$major" -lt 24 ]; then
		echo "Installing Node.js 24..."
		apt-get update -qq
		apt-get install -y -qq ca-certificates curl gnupg git
		install -d -m 0755 /etc/apt/keyrings
		curl -fsSL https://deb.nodesource.com/gpgkey/nodesource.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
		echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" >/etc/apt/sources.list.d/nodesource.list
		apt-get update -qq
		apt-get install -y -qq nodejs
	fi
	command -v git >/dev/null || apt-get install -y -qq git

	npm install -g --no-audit --no-fund @wawjs/waw-code-device@latest
	waw-code-device setup
}

# In a function, so a download that breaks off runs nothing.
main
