#!/usr/bin/env bash
# Publishes the built plugin and command as a GitHub release, so BRAT can install and update the plugin. Raise the version in manifest.json first.
set -euo pipefail

# ---------------------------------------------------------------------------- #
#                                    checks                                    #
# ---------------------------------------------------------------------------- #
cd "$(dirname "$0")/.."
version=$(jq -r .version manifest.json)

git fetch --quiet origin main
if [[ -n $(git status --porcelain) || $(git rev-parse HEAD) != "$(git rev-parse origin/main)" ]]; then
	echo "Commit your changes and push them to main first" >&2
	exit 1
fi
if gh release view "$version" > /dev/null 2>&1; then
	echo "Version $version is already released. Raise it in manifest.json" >&2
	exit 1
fi

# ---------------------------------------------------------------------------- #
#                                   release                                    #
# ---------------------------------------------------------------------------- #
npm run --silent typecheck > /dev/null
npm test > /dev/null
npm run --silent build
gh release create "$version" dist/plugin/main.js dist/plugin/manifest.json dist/livewire.mjs --target main --title "$version" --generate-notes
