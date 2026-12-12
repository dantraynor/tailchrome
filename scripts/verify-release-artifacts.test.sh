#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
export GITHUB_REPOSITORY=example/project GITHUB_RUN_ID=42
digest="$(printf 'a%.0s' {1..64})"
export digest
producers="$(jq -cn --arg digest "$digest" '
  ["build", "sign-macos", "package-macos", "package-linux", "package-windows",
   "scan-windows-defender", "windows-arm64-native-smoke"] | to_entries |
  map({key: .value, value: {outputs: {artifact_id: ((.key + 1) | tostring), artifact_digest: $digest}}}) | from_entries
')"

gh() {
  local names=(unused build-output signed-darwin signed-macos-package linux-packages signed-windows windows-defender-evidence windows-arm64-smoke)
  local id="${2##*/}"
  [[ "$1" == api && "$2" == "repos/$GITHUB_REPOSITORY/actions/artifacts/$id" && "$id" =~ ^[1-7]$ ]] || return 1
  jq -cn --argjson id "$id" --arg name "${names[id]}" --arg digest "sha256:$digest" --argjson changes "${changes:-null}" '
    {id: $id, name: $name, workflow_run: {id: 42}, expired: false, digest: $digest} + $changes'
}
export -f gh

export PRODUCERS="$producers"
bash verify-release-artifacts.sh
reject() {
  if bash verify-release-artifacts.sh >/dev/null 2>&1; then
    echo "Unexpectedly accepted $1" >&2
    exit 1
  fi
}

for job in $(jq -r 'keys[]' <<<"$producers"); do
  PRODUCERS="$(jq --arg job "$job" 'del(.[$job].outputs.artifact_id)' <<<"$producers")" reject "missing ID for $job"
done
PRODUCERS="$(jq '.build.outputs.artifact_id = "1,2"' <<<"$producers")" reject 'multiple IDs'
PRODUCERS="$(jq '.build.outputs.artifact_digest = ""' <<<"$producers")" reject 'missing digest'
export changes
changes='{"id":99}' reject 'different artifact ID'
changes='{"workflow_run":{"id":43}}' reject 'different workflow run'
changes='{"name":"other"}' reject 'wrong name'
changes='{"expired":true}' reject 'expired artifact'
changes="{\"digest\":\"sha256:${digest//a/b}\"}" reject 'wrong digest'
echo 'Release artifact checks passed.'
