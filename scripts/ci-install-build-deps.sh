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

if [[ "$RUNNER_OS" == Windows ]]; then
  (
    node scripts/prepare-wslfs.mjs --require &&
      node scripts/prepare-wslexec.mjs --require
  ) &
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
