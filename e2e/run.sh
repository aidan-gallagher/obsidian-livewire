#!/usr/bin/env bash
# Runs the Obsidian tests on this machine, which needs Node 22, Obsidian, xvfb, dbus-x11 and libasound2.
# Stops any running Obsidian and Node, so use a spare machine.
set -uo pipefail
trap 'echo $? > /tmp/e2e.exit' EXIT

# ---------------------------------------------------------------------------- #
#                                    clean                                     #
# ---------------------------------------------------------------------------- #
pkill -x obsidian
pkill -x node
rm -rf /tmp/e2e-* .cloudflare/state e2e/screenshots

# ---------------------------------------------------------------------------- #
#                                     run                                      #
# ---------------------------------------------------------------------------- #
npm ci > /dev/null && npm run build > /dev/null || exit 1
timeout 600 xvfb-run -a -s "-screen 0 1400x900x24" dbus-run-session node e2e/run.ts "${ONLY:-}"
