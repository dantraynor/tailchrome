# Windows Code Signing Policy

This policy covers the Windows helper executable and MSI published from
<https://github.com/dantraynor/tailchrome>.

## Current release gate

Signed Windows publication is blocked until one signing provider has accepted
the project, issued one stable publisher identity, and produced a successfully
timestamped test signature. SignPath Foundation accepted the project on
October 8, 2026; the isolated
[test-signing run](https://github.com/dantraynor/tailchrome/actions/runs/37815038448)
passed that day. Production certificate issuance and release integration are
pending. The repository has no approved production Authenticode signer subject.
A release must not substitute a locally generated certificate or a second
provider when signing is unavailable.

While provider onboarding is pending, the maintainer may explicitly ship
unsigned Windows binaries by setting the `WINDOWS_ALLOW_UNSIGNED_RELEASE`
repository variable to `true`. Unsigned mode is mutually exclusive with a
configured signer subject, requires the same Defender clearance evidence, records
`windowsSigning: unsigned` in the candidate metadata, and still requires the
protected publication approval. Users installing these builds see the ordinary
SmartScreen unknown-publisher warning. The variable must be removed as soon as
a signing provider and expected signer subject are recorded, at which point the
fail-closed signed gate below is the only release path again.

SignPath is the accepted onboarding provider. The isolated
[test-signing workflow](signpath-setup.md) uses its self-signed test certificate
only for setup review. It cannot produce publishable release candidates.
Production signing remains blocked until
the Foundation reviews the setup and issues the production certificate, and
the release integration and exact production signer subject are recorded here.

If SignPath supplies the production signature, the project home and download
surfaces must include this acknowledgement:

> Free code signing provided by SignPath.io, certificate by SignPath Foundation

The acknowledgement must be removed or revised if SignPath is not the service
providing the published signatures.

## Public project and artifacts

- Project home: <https://tesseras.org/tailchrome>
- Source: <https://github.com/dantraynor/tailchrome>
- Release artifacts: <https://github.com/dantraynor/tailchrome/releases>
- Privacy policy: [privacy-policy.md](privacy-policy.md)
- Security policy and reporting: [SECURITY.md](SECURITY.md)

The signed Windows release consists of:

- `tailscale-browser-ext-windows-amd64.exe`;
- `tailscale-browser-ext-windows-arm64.exe`;
- the signed amd64 executable embedded as `tailscale-browser-ext.exe` inside
  `tailchrome-helper-windows-x64.msi`; and
- the signed outer `tailchrome-helper-windows-x64.msi`.

## Roles

- **Maintainer, author, committer, and reviewer:** [Daniel Traynor
  (`dantraynor`)](https://github.com/dantraynor) approves policy changes,
  provider selection, publisher migrations, and releases. Changes proposed by
  other contributors require his review before merge.
- **Developer:** a contributor may prepare source changes but cannot approve a
  signing request solely by authoring those changes.
- **Signing submitter and approver:** [Daniel Traynor
  (`dantraynor`)](https://github.com/dantraynor) submits only artifacts produced
  by the reviewed, GitHub-hosted release workflow and explicitly reviews each
  source revision and signing request before the provider releases a signature.
- **Release reviewer:** [Daniel Traynor
  (`dantraynor`)](https://github.com/dantraynor) compares the automated
  Defender evidence, and for full-lane releases the desktop Defender and
  Malwarebytes results, with the exact candidate hashes and approves the
  protected publication environment.

One person may hold more than one role for a small project, but the workflow's
provider approval and protected publication approval must remain explicit.

## Eligible build source

Only a tagged commit in this public repository built by the checked-in GitHub
Actions workflow on GitHub-hosted runners is eligible for production signing.
Local binaries, fork workflow runs, pull-request artifacts, rebuilt candidates,
and artifacts modified after the candidate manifest was generated are not
eligible for publication.

The signing order is fixed:

1. Build the raw Windows helper from the tagged source.
2. Sign and timestamp both raw EXEs.
3. Verify each EXE's subject, chain, digest, timestamp, and SHA-256.
4. Build the x64 MSI from that exact signed amd64 EXE.
5. Sign and timestamp the outer MSI with the same publisher identity.
6. Extract the MSI without executing it and prove the embedded EXE is
   byte-identical to the signed raw EXE.
7. Verify all three final files again before candidate assembly and publication.

Signing configuration is mandatory. A missing credential, OIDC permission,
provider approval, expected subject, timestamp, or verification tool fails the
whole Windows release path.

## Provider authentication and secrets

The selected integration must use the provider's supported GitHub trusted-build
or OIDC flow. No private signing key, certificate file, identity document,
billing detail, or long-lived provider credential may be committed to the
repository or included in a workflow artifact.

Repository secrets and environment protection rules may contain only the
minimum configuration required by the selected provider. Identity and billing
documents stay in the provider account. Production signing configuration must
not expose a workflow input that switches providers or publisher identities.

## Signature and timestamp requirements

All four Windows signature surfaces—the amd64 raw EXE, ARM64 raw EXE,
MSI-embedded amd64 EXE, and outer MSI—must:

- report a valid Authenticode status;
- chain to the one expected signer subject recorded in this policy;
- use SHA-256 file digesting;
- contain a valid RFC 3161 timestamp proving the certificate was valid when the
  artifact was signed; and
- pass the pinned Windows SDK `signtool verify /pa /all /v` check.

`Get-AuthenticodeSignature` supplies an additional structured assertion; it
does not replace SignTool chain, digest, and timestamp verification.

Checksums are generated only after signing, MSI construction, notarization of
other platform artifacts, and final package staging. The exact signed Windows
hashes in that manifest are the hashes reviewed for security clearance.

## Security clearance

A clean signature does not establish that runtime behavior is safe. Before
publication, both exact final EXEs and the MSI must pass current Defender file
checks on the controlled Windows runner. On the same runner, under Defender
behavior monitoring, a new standard user must install, repair, and uninstall
the exact MSI, and the installed helper must answer native messaging. The
ARM64 helper also requires native ARM64 runtime validation; an x64 build or
cross-compilation alone does not satisfy it.

Full-lane releases also require a manual desktop pass on a clean Windows 11
machine: current Defender and Malwarebytes file and behavioral checks plus the
install, use, repair, and uninstall lifecycle. A release is in the
dependency-patch lane only when, since the previous published release, it
changes nothing but Go module requirements, package versions, and its release
notes, and the last full release is at most 90 days and two dependency-patch
releases old. See [Release lanes](RELEASE_CHECKLIST.md#release-lanes).

In either lane, a malware, PUA, or behavioral detection blocks publication
until the vendor returns a clean determination and the same hash passes again
with current definitions.

A validly signed SmartScreen unknown-reputation prompt is documented for users
but is not itself a malware detection. An invalid signature or an actual
SmartScreen/Defender classification remains blocking.

The complete procedure is in [RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md).

## Compromise, revocation, and publisher migration

Anyone who suspects signing-account compromise, unauthorized submission,
credential exposure, or a misissued signature must stop publication and report
it through [SECURITY.md](SECURITY.md). The maintainer must:

1. disable the affected provider project, workflow credential, or OIDC trust;
2. preserve the relevant run IDs, hashes, signing logs, and timestamps;
3. request certificate revocation or provider incident response as applicable;
4. identify every release signed by the affected identity;
5. publish a security notice and replacement artifacts only after a new review
   and exact-candidate clearance; and
6. rotate repository credentials and environment approvals before re-enabling
   signing.

Changing provider or signer subject is a publisher migration, not an automatic
fallback. It requires a separately reviewed policy and workflow change,
documented user notice, a fresh test signature, and a new security-clearance
cycle. The release workflow must never alternate identities silently.
