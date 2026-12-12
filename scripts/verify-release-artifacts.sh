#!/usr/bin/env bash
set -euo pipefail

verify_artifact() {
  local job="$1" name="$2" id digest
  id="$(jq -er --arg job "$job" '.[$job].outputs.artifact_id | select(test("^[1-9][0-9]*$"))' <<<"$PRODUCERS")"
  digest="$(jq -er --arg job "$job" '.[$job].outputs.artifact_digest | select(test("^[0-9a-f]{64}$"))' <<<"$PRODUCERS")"
  gh api "repos/$GITHUB_REPOSITORY/actions/artifacts/$id" |
    jq -e --arg id "$id" --arg name "$name" --arg run "$GITHUB_RUN_ID" --arg digest "sha256:$digest" '
      (.id | tostring) == $id and .name == $name and .expired == false and
      (.workflow_run.id | tostring) == $run and .digest == $digest
    ' >/dev/null || {
      echo "Artifact provenance check failed for $name ($job, ID $id)." >&2
      return 1
    }
}

verify_artifact build build-output
verify_artifact sign-macos signed-darwin
verify_artifact package-macos signed-macos-package
verify_artifact package-linux linux-packages
verify_artifact package-windows signed-windows
verify_artifact scan-windows-defender windows-defender-evidence
verify_artifact windows-arm64-native-smoke windows-arm64-smoke
