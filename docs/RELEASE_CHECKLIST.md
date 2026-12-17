# Helper Release Checklist

Use this checklist for every coordinated helper release. A candidate is
identified by all four values below; a clean result for any other build does
not apply.

| Field | Required value |
| --- | --- |
| Release tag | `v___.___.___` |
| Release Candidate workflow run ID | `________________` |
| `SHA256SUMS.txt` SHA-256 | `________________________________________________________________` |
| Source commit | `________________________________________` |
| Windows clearance lane | `dependency-patch / full` |

## Release lanes

Every release passes the same automated gates. The lane decides only whether
the manual Windows 11 desktop pass and the Malwarebytes scan are also required.
`Publish Helper Release` runs `scripts/classify-release.mjs` from its own
workflow commit and shows the lane in its summary for the protected reviewer.

- **Dependency-patch.** A patch release whose only changes since the previous
  published release are Go module requirements in `host/go.mod` and
  `host/go.sum`, the `version` field of both package manifests, and
  `docs/releases/<release-tag>.md`. The `tailscale.com` requirement may only
  move to a newer patch version. The automated Defender file and runtime
  checks on the controlled runner and the native ARM64 smoke test cover the
  Windows clearance.
- **Full.** Every other release, including a `go` directive or toolchain
  change, a Tailscale minor or major update, and any helper, installer,
  workflow, or extension change. A release that would otherwise be a
  dependency patch is full when two dependency-patch releases already followed
  the last full release, or when that full release was published more than 90
  days earlier. If the classification fails, the lane is full.

Release timing:

- When a Tailscale security bulletin affects the helper, release its patch as
  soon as it is available: merge the Renovate pull request, bump the version,
  add release notes, and tag. Renovate opens Tailscale patch updates
  immediately and holds minor and major updates for Dependency Dashboard
  approval.
- Other upstream patches wait for the next regular monthly release.
- Every helper release, in either lane, also bumps and submits the extension.
  The popup compares the helper's version with the extension's, and the
  installers fetch the latest published helper release.

## Before candidate creation

> **Unsigned Windows mode.** When the `WINDOWS_ALLOW_UNSIGNED_RELEASE`
> repository variable is `true` (see the code-signing policy), the
> signing-provider and `WINDOWS_EXPECTED_SIGNER_SUBJECT` items below do not
> apply. Defender-environment, controlled-runner, and exact-hash Windows
> security clearance requirements still apply. Candidate metadata must record
> `windowsSigning: unsigned`, the release notes must state that the Windows
> binaries are unsigned, and every other item still applies.

- [ ] The release tag exists in this repository and points to the reviewed source commit.
- [ ] Package versions match the release tag.
- [ ] `docs/releases/<release-tag>.md` is reviewed and describes the changes, upgrade requirements, and the candidate's Windows signing mode; publication uses this file from the tagged source.
- [ ] The Windows code-signing policy records exactly one selected provider and one exact expected signer subject.
- [ ] The selected Windows provider has produced a successful test signature through the repository workflow.
- [ ] `WINDOWS_EXPECTED_SIGNER_SUBJECT` exactly matches the documented subject.
- [ ] The protected `windows-defender-validation` environment requires review, prevents administrator bypass, permits only `v*` tags, and records the approved snapshot in `WINDOWS_DEFENDER_IMAGE_ID`; no repository- or organization-scoped variable uses that name.
- [ ] Restrict the Defender runner group to this repository and `.github/workflows/release.yml` at the approved tag where runner groups are available. For repository-only runners, verify external contributor approval and the host-owned allowlist before registration; labels alone are not access controls.
- [ ] A clean x64 Windows VM is registered only to this repository with `--ephemeral` and the run-specific `self-hosted`, `Windows`, `X64`, and `tailchrome-defender-<run-id>` labels.
- [ ] The VM's host-owned pre-job hook permits only the approved repository, workflow, job, run ID, tag, and source SHA and verifies `TAILCHROME_DEFENDER_IMAGE_ID` against the approved snapshot; the VM has no signing credentials or internal-network access.
- [ ] The controlled runner runs its jobs as LocalSystem, forwards diagnostic logs externally, passes `initialize-windows-defender.ps1 -RunDetectionSmokeTest`, and is destroyed after the job.
- [ ] The runner's lifetime leaves about five extra minutes for the standard-user MSI check. That check creates and then removes a temporary local user, logs it on interactively for the check, and while it runs gives that user access to the interactive desktop (`WinSta0\Default`) and sets the Windows Installer `DisableMSI` policy to 0.
- [ ] The `windows-release-clearance` environment exists with at least one required reviewer.
- [ ] Signing credentials and identity material are stored only in the provider or repository secret store.
- [ ] Repository tests, browser tests, host tests, workflow validation, and packaging smoke tests pass.

## Immutable candidate checks

- [ ] The Release Candidate workflow completed successfully.
- [ ] The workflow summary records the run ID, tag, source commit, sorted artifact hashes, and `SHA256SUMS.txt` digest.
- [ ] Assembly verified the seven producer artifact IDs, names, run IDs, and SHA-256 digests before downloading by ID. Do not substitute a same-named upload or retry only assembly after a mismatch.
- [ ] The candidate artifact is named `helper-release-candidate` and has 90-day retention.
- [ ] No GitHub Release was created or modified during candidate assembly.
- [ ] `SHA256SUMS.txt` was generated after signing, notarization, stapling, and packaging.
- [ ] Every checksum entry verifies.
- [ ] The artifact allowlist contains exactly:

  - `chrome.zip`
  - `firefox.zip`
  - `firefox-sources.zip`
  - `tailscale-browser-ext-darwin-amd64`
  - `tailscale-browser-ext-darwin-arm64`
  - `tailchrome-helper-macos.pkg`
  - `tailchrome-helper-macos-user.zip`
  - `tailscale-browser-ext-linux-amd64`
  - `tailscale-browser-ext-linux-arm64`
  - `tailchrome-helper-linux-amd64.deb`
  - `tailchrome-helper-linux-x86_64.rpm`
  - `tailscale-browser-ext-windows-amd64.exe`
  - `tailscale-browser-ext-windows-arm64.exe`
  - `tailchrome-helper-windows-x64.msi`
  - `tailchrome-install.sh`
  - `tailchrome-install.ps1`
  - `SHA256SUMS.txt`

- [ ] Each final file has an attestation from `.github/workflows/release.yml` at the exact release tag on a GitHub-hosted runner. Publication requires this; bootstrap installers enforce the same policy when authenticated GitHub CLI verification is available.
- [ ] The macOS raw helpers and repair app pass `codesign --verify --deep --strict` and Gatekeeper assessment.
- [ ] The macOS package and extracted per-user app pass signature and stapling validation.
- [ ] The Linux raw helpers report the intended amd64 and arm64 architectures.
- [ ] The DEB and RPM contain only their declared system paths and no per-user install hook.
- [ ] Each raw Windows EXE (amd64 and ARM64) has a valid SHA-256 Authenticode signature, a timestamp, and the exact expected subject.
- [ ] The MSI-embedded EXE has the same signature requirements and SHA-256 as the raw EXE.
- [ ] The outer MSI has one valid SHA-256 Authenticode signature, a timestamp, and the same expected subject.
- [ ] The fixed Windows SDK SignTool and `Get-AuthenticodeSignature` both accept all four Windows signature surfaces.

## Exact-hash Windows security clearance

Record evidence outside the shipped product and compare it with the hashes in the waiting publication workflow.

### Every release: automated checks

The Release Candidate and publication workflows enforce these. Confirm them in
the evidence.

- [ ] The automated Defender evidence comes from the controlled runner, with current definitions, cloud protection, and behavior monitoring, and no exclusions.
- [ ] All three final files were scanned before execution, with no detection.
- [ ] On the same runner, a new standard user installed, repaired, and removed the exact MSI. The installed helper answered native messaging after the install and after the repair, the uninstall kept an unrelated file, and Defender reported no detection (`runtime` in `windows-defender-verification.json`).
- [ ] Native ARM64 runtime evidence identifies the same final ARM64 executable hash as the candidate.
- [ ] The ARM64 helper installs, launches through native messaging, upgrades, and unregisters on native ARM64 Windows, including an emulated-shell install.

### Full lane: Windows 11 desktop pass

Skip this part only when the publication summary shows the
**dependency-patch** lane. Repeat both scanner checks and the lifecycle checks
in the clean Windows 11 VM before publication approval.

| Check | amd64 EXE result | ARM64 EXE result | x64 MSI result |
| --- | --- | --- | --- |
| SHA-256 | `________________` | `________________` | `________________` |
| Defender definition version/date | `________________` | `________________` | `________________` |
| Defender static scan | `clean / blocked` | `clean / blocked` | `clean / blocked` |
| Malwarebytes definition version/date | `________________` | `________________` | `________________` |
| Malwarebytes static scan | `clean / blocked` | `clean / blocked` | `clean / blocked` |
| Install/launch/use/repair/uninstall behavior | `clean / blocked` | `clean / blocked` | `clean / blocked` |
| Behavioral detection | `none / blocked` | `none / blocked` | `none / blocked` |
| SmartScreen reputation prompt | `none / unknown reputation / detection` | `none / unknown reputation / detection` | `none / unknown reputation / detection` |

- [ ] Current Defender definitions and cloud protection were active.
- [ ] Current Malwarebytes definitions were active.
- [ ] All three final files were scanned before execution.
- [ ] The MSI installed for a standard user.
- [ ] Native-host initialization and one normal connection succeeded.
- [ ] Repair or reinstall succeeded.
- [ ] Uninstall removed only registrations and executables owned by that installation; node state was preserved.
- [ ] No malware, PUA, or behavioral detection occurred.
- [ ] Any ordinary signed SmartScreen unknown-reputation prompt is recorded for release notes or support, but is not described as malware.

In either lane, if any scanner or the automated runtime check reports malware, PUA, or suspicious behavior, stop. Record the exact hash, detection name, definition version, vendor submission reference, determination, and same-hash retest. Do not approve publication while a determination is pending. A rebuild creates a new candidate and restarts every security check.

## Protected publication

- [ ] Dispatch `Publish Helper Release` with the original candidate run ID, release tag, and exact `SHA256SUMS.txt` digest.
- [ ] The workflow resolves a successful Release Candidate run from this repository and the expected workflow file.
- [ ] The run source commit is the supplied release tag commit.
- [ ] The original `helper-release-candidate` artifact is still available.
- [ ] Metadata, allowlist, checksums, Windows signatures, and macOS signatures revalidate.
- [ ] The protected reviewer read the Windows clearance lane in the workflow summary and compared the evidence that lane requires with the exact hashes shown there: the automated Defender evidence always, and the desktop pass and Malwarebytes results for the full lane.
- [ ] The protected reviewer approved `windows-release-clearance`.
- [ ] A retry byte-compared every existing draft asset and uploaded only missing files.
- [ ] No asset was overwritten with `--clobber`.
- [ ] The complete draft was downloaded and byte-compared with the candidate.
- [ ] The draft was made public only by the final publication step.

If the candidate artifact expires, or any file or digest differs, create a new candidate and repeat this checklist. Never rebuild, resign, repackage, regenerate checksums, or replace assets after clearance.

## After publication: Homebrew

- [ ] Inspect the `Update Homebrew` follow-up for the published release tag and the same approved `SHA256SUMS.txt` digest.
- [ ] Review the automated update in `dantraynor/homebrew-tailchrome`. If no PR was created, apply the `homebrew-update-vX.Y.Z` patch artifact there, or use the documented manual update.
- [ ] Confirm both definitions use the published version and that the cask's macOS package hash matches the approved release manifest.
- [ ] Verify the formula's source archive URL points to the reviewed release tag and independently check its SHA-256 against the downloaded archive; GitHub's tag archive is separate from the signed package manifest.
- [ ] Approve any pending CI workflow runs on the update PR and wait for the updater tests and Homebrew checks to pass.
- [ ] Merge into the dedicated tap's `main` branch and verify the published version after `brew update`.

See [Homebrew maintenance](../packaging/homebrew/README.md#maintaining-the-tap)
for workflow retries and manual updates. The helper release remains published
while this follow-up is completed.

## Helper setup regression checks

- [ ] The matching Bash and PowerShell installer assets were published before the extension's store rollout.
- [ ] Fresh installation and repeated registration work on each supported OS and architecture.
- [ ] Latest-default and explicitly pinned scripts select one immutable release and verify its matching binary.
- [ ] Failed registration, interrupted writes, concurrent installs and locked Windows executables preserve recovery data.
- [ ] Homebrew opt paths survive upgrade and cleanup without a stale runtime copy.
- [ ] macOS ZIP launch establishes a stable signed app location and rolls back a failed upgrade.
- [ ] New package/script uninstallers preserve the replacement owner's registrations. When migrating from v0.1.13 or older, remove the old package first or rerun the new helper's registration after removal.
- [ ] Custom XDG/browser-data paths and first-use browser registration work.
- [ ] Chrome and Firefox Flatpak install, helper launch, login, routing, upgrade and uninstall pass on a Linux machine supporting its namespaces; native registrations and state remain intact.
- [ ] The popup command/download flow retries discovery even after the popup closes.
