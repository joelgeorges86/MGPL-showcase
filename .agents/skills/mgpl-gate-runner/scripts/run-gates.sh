#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPOSITORY_ROOT="$(cd -- "$SCRIPT_DIR/../../../../" && pwd)"
cd -- "$REPOSITORY_ROOT"

if [[ "$(uname -sr 2>/dev/null)" =~ (Microsoft|microsoft|WSL|wsl) ]]; then
  echo "WSL launchers are not supported; run this script through Windows Git Bash or the PowerShell runner." >&2
  exit 1
fi

if [[ ! -f package.json || ! -f gates/run-all.sh ]]; then
  echo "MGPL repository root could not be verified: $REPOSITORY_ROOT" >&2
  exit 1
fi

if command -v doppler >/dev/null 2>&1; then
  DOPPLER_COMMAND="$(command -v doppler)"
else
  DOPPLER_COMMAND=""
  for candidate in \
    "/c/Users/dev/AppData/Local/Microsoft/WinGet/Links/doppler.exe"; do
    if [[ -f "$candidate" ]]; then
      DOPPLER_COMMAND="$candidate"
      break
    fi
  done
  if [[ -z "$DOPPLER_COMMAND" ]]; then
    echo "Doppler CLI could not be resolved from PATH or the validated Windows installation path." >&2
    exit 1
  fi
  echo "Using Doppler fallback executable: $DOPPLER_COMMAND"
fi

if ! NODE_COMMAND="$(command -v node)"; then
  echo "Node.js was not found on PATH." >&2
  exit 1
fi
if ! BASH_COMMAND_PATH="$(command -v bash)"; then
  echo "bash was not found on PATH." >&2
  exit 1
fi

# One fixed-command session runs all seven stages, observes every exit itself,
# and is the only writer of the gate evidence receipt. Its per-run diagnostics
# are kept under .mgpl/runs/<runId>/ and are never overwritten by a later run.
session_exit=0
"$DOPPLER_COMMAND" run -- "$NODE_COMMAND" scripts/mgpl-gate-session.js \
  --runner-id bash \
  --scope local \
  --doppler "$DOPPLER_COMMAND" \
  --bash "$BASH_COMMAND_PATH" \
  --node "$NODE_COMMAND" \
  --repository-root "$REPOSITORY_ROOT" || session_exit=$?

if [[ "$session_exit" -ne 0 ]]; then
  echo "MGPL gate runner failed: the gate session exited with code $session_exit. See .mgpl/runs/ for the per-run diagnostics." >&2
  exit "$session_exit"
fi
