#!/usr/bin/env bash
# Copyright (c) 2026 Lawson Fingland (https://github.com/coolguy1333)
# SPDX-License-Identifier: GPL-3.0-or-later
# Pull the latest Vencord and rebuild it (with its user plugins) for Vesktop.
# Run it from the plugin folder inside a Vencord checkout (src/userplugins/voiceLeveler),
# or set VENCORD_DIR. Vesktop loads the checkout's dist folder (its "Vencord location"); the new
# build is used the next time Vesktop starts. Run it by hand now and then (Vesktop's own Vencord updates are off with a custom build).
set -euo pipefail
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
cd "${VENCORD_DIR:-$(dirname "$(readlink -f "$0")")/../../..}"
if [[ ! -f package.json || ! -d src/userplugins ]]; then
    echo "Not a Vencord checkout: $PWD (set VENCORD_DIR)" >&2
    exit 1
fi
mkdir -p "${XDG_CACHE_HOME:-$HOME/.cache}"
log="${XDG_CACHE_HOME:-$HOME/.cache}/vencord-build.log"

git pull --ff-only --quiet
head=$(git rev-parse HEAD)
built=$(cat dist/.built-from 2>/dev/null || true)
plugin_stamp=$(find src/userplugins -newer dist/vencordDesktopRenderer.js -type f 2>/dev/null | head -1 || true)
if [[ "$built" == "$head" && -z "$plugin_stamp" && "${1:-}" != "--force" ]]; then
    echo "Vencord is up to date ($(git rev-parse --short HEAD)), nothing to build"
    exit 0
fi

if command -v pnpm >/dev/null; then pnpm=(pnpm); else pnpm=(corepack pnpm); fi
"${pnpm[@]}" install --frozen-lockfile --silent
# keep the working build if the new one fails
rm -rf dist.prev
if [[ -d dist ]]; then cp -a dist dist.prev; fi
if "${pnpm[@]}" build --standalone --disable-updater >/dev/null 2>"$log"; then
    rm -rf dist.prev
    echo "$head" > dist/.built-from
    echo "Built Vencord $(git rev-parse --short HEAD); restart Vesktop to use it"
else
    rm -rf dist
    if [[ -d dist.prev ]]; then mv dist.prev dist; fi
    echo "Build of $(git rev-parse --short HEAD) FAILED, kept the old one; see $log" >&2
    exit 1
fi
