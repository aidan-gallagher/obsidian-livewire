#!/usr/bin/env bash
# Makes an empty vault with the plugin in it and turned on, and a zip of it for a phone.
# Usage: scripts/new-vault.sh <folder>
set -euo pipefail

# ---------------------------------------------------------------------------- #
#                                   settings                                   #
# ---------------------------------------------------------------------------- #
vault=$(realpath -m "${1:?Usage: scripts/new-vault.sh <folder>}")
plugin="$vault/.obsidian/plugins/live-vault-sync"
if [[ -e $vault ]]; then
	echo "$vault already exists" >&2
	exit 1
fi

# ---------------------------------------------------------------------------- #
#                                    vault                                     #
# ---------------------------------------------------------------------------- #
cd "$(dirname "$0")/.."
npm run --silent build:plugin
mkdir -p "$plugin"
cp dist/plugin/* "$plugin/"
echo '["live-vault-sync"]' > "$vault/.obsidian/community-plugins.json"

# ---------------------------------------------------------------------------- #
#                                     zip                                      #
# ---------------------------------------------------------------------------- #
cd "$(dirname "$vault")"
zip -qr "$vault.zip" "$(basename "$vault")"
echo "Made $vault, and $vault.zip for a phone"
