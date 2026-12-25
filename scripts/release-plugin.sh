#!/usr/bin/env bash
# Publishes the built plugin, so BRAT can install and update it. Raise the version in plugin/manifest.json first.
# This repository is private, so releases go to a public one that holds nothing but the built plugin.
set -euo pipefail

# ---------------------------------------------------------------------------- #
#                                   settings                                   #
# ---------------------------------------------------------------------------- #
public=aidan-gallagher/obsidian-livewire-plugin
cd "$(dirname "$0")/.."
version=$(jq -r .version plugin/manifest.json)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

if [[ -n $(git status --porcelain) ]]; then
	echo "Commit your changes first" >&2
	exit 1
fi
if gh release view "$version" --repo "$public" > /dev/null 2>&1; then
	echo "Version $version is already released. Raise it in plugin/manifest.json" >&2
	exit 1
fi

# ---------------------------------------------------------------------------- #
#                                    build                                     #
# ---------------------------------------------------------------------------- #
npm run --silent typecheck > /dev/null
npm test > /dev/null
npm run --silent build:plugin

# ---------------------------------------------------------------------------- #
#                                   publish                                    #
# ---------------------------------------------------------------------------- #
gh repo clone "$public" "$work" -- --quiet
cp plugin/public/* dist/plugin/manifest.json "$work/"
git -C "$work" add -A
git -C "$work" -c user.name=aidan-gallagher -c user.email=67737561+aidan-gallagher@users.noreply.github.com commit --quiet --allow-empty -m "$version"
git -C "$work" push --quiet origin HEAD:main
gh release create "$version" dist/plugin/main.js dist/plugin/manifest.json --repo "$public" --target main --title "$version" --notes "Built plugin, version $version"
