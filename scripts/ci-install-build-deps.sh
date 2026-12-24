#!/usr/bin/env bash
# The WSL services need Rust and Node built-ins only. Stage them while Bun
# installs packages, then join both before any build consumes the resources.
set -euo pipefail

install_dependencies() {
  case "$1" in
    server) bun install --frozen-lockfile --ignore-scripts && node node_modules/bun/install.js ;;
    desktop) bun install --frozen-lockfile ;;
    *) echo "Expected server or desktop" >&2; exit 1 ;;
  esac
}

stage_wsl() {
  local hashes=tmp/wsl-services.sha256
  local files=(
    resources/wsl-helpers/{wslfs,wslexec}/manifest.json
    resources/wsl-helpers/wslfs/linux-{x64,arm64}/poracode-wslfs
    resources/wsl-helpers/wslexec/linux-{x64,arm64}/poracode-wslexec
  )
  if [[ "${WSL_CACHE_HIT:-}" == true && -f "$hashes" ]] &&
    sha256sum "${files[@]}" | cmp -s "$hashes" - &&
    node scripts/prepare-wslexec.mjs --check; then
    echo "Verified cached WSL services for x64 and arm64"
    return
  fi
  node scripts/prepare-wslfs.mjs --require
  node scripts/prepare-wslexec.mjs --require
  mkdir -p tmp
  sha256sum "${files[@]}" > "$hashes"
}

if [[ "$RUNNER_OS" == Windows ]]; then
  stage_wsl &
  wsl_pid=$!
fi

install_status=0
for attempt in 1 2 3; do
  if install_dependencies "$1"; then
    break
  fi
  if [[ "$attempt" == 3 ]]; then
    echo "::error::Dependency installation failed after $attempt attempts."
    install_status=1
    break
  fi
  echo "::warning::Dependency installation attempt $attempt failed; retrying."
  sleep $((attempt * 10))
done

if [[ "$RUNNER_OS" == Windows ]]; then
  wait "$wsl_pid"
fi
exit "$install_status"
