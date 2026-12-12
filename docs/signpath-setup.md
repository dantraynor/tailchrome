# SignPath Foundation signing

SignPath Foundation accepted Tailchrome on October 8, 2026. The `tailchrome`
project has a `test-signing` policy using **Test certificate 2026**, and
**GitHub.com** is linked as a trusted build system. The
[test-signing run](https://github.com/dantraynor/tailchrome/actions/runs/37815038448)
passed that day. Production activation requires the Foundation-issued
certificate and the policy checks below; no production publisher subject has
been approved in the repository yet.

The manual [SignPath Test Signing workflow](../.github/workflows/signpath-test.yml)
builds both Windows helpers, signs them with the test policy, builds the MSI
from the signed amd64 helper, and signs the outer MSI. It verifies the exact
test certificate, SHA-256 signatures, RFC 3161 timestamps, and a byte-identical
MSI payload using the existing Windows release verifier.

Its outputs are self-signed onboarding artifacts, not release candidates.
Keep `WINDOWS_ALLOW_UNSIGNED_RELEASE` and `WINDOWS_EXPECTED_SIGNER_SUBJECT`
separate from this setup; the test certificate must never become the expected
production signer.

## SignPath dashboard

Open the `tailchrome` project, which should list
`https://github.com/dantraynor/tailchrome.git` as its repository URL.

1. Under **Artifact Configurations**, add two custom XML configurations with
   these exact slugs:

   | Slug | XML to paste |
   | --- | --- |
   | `windows-executables` | [windows-executables.xml](../packaging/windows/signpath/windows-executables.xml) |
   | `windows-msi` | [windows-msi.xml](../packaging/windows/signpath/windows-msi.xml) |

   The initial single-PE configuration does not match GitHub's artifact ZIPs.
   The workflow explicitly selects the two configurations above, so neither
   needs to be the default.

2. Confirm **GitHub.com** is linked under **Trusted Build Systems** and its
   organization-level configuration permits this repository. Install the
   [SignPath GitHub App](https://github.com/apps/signpath/installations/new)
   for `dantraynor`, choosing **Only select repositories → tailchrome**. If
   already installed, confirm it is active and has access to this repository.
   The pipeline connector reports `Failed to retrieve GitHub App token` when
   it cannot use that installation. In the
   `test-signing` policy, choose **Edit** and enable **Require trusted build
   system**; the project-level link alone does not enforce it. All jobs leading
   up to these requests use GitHub-hosted runners.
3. Confirm `test-signing` uses **Test certificate 2026** and RFC 3161
   timestamping. The initial test policy approves requests automatically; if
   approval is enabled later, the workflow waits for it. Grant the API token's
   user submitter access to this test policy. Scope that access to test signing
   for onboarding. Production signing still requires the explicit approvals
   in the code-signing policy.
4. Open **Test certificate 2026** from the signing policy's **Certificate**
   link. Download the public certificate and obtain its SHA-256 fingerprint
   independently of any returned signed artifact. For a DER-encoded `.cer` on
   macOS or Linux:

   ```bash
   openssl x509 -inform DER -in test-certificate.cer -noout -fingerprint -sha256
   ```

   For a PEM-encoded download, omit `-inform DER`. Use the hex fingerprint
   after `=`; colon separators are accepted. This is the certificate's SHA-256
   fingerprint, not its SHA-1 thumbprint and not a hash of the PEM text.
5. Open **CI builds** from the policy's **Submitters** list and generate a
   token in its **API Token** section. Store it directly as the GitHub secret
   below; SignPath only displays a token when it is generated.

Do not enable signing of the MSI's nested EXE in the second configuration.
That EXE is already signed in the first request. Re-signing it would change its
bytes and fail the verifier's embedded/raw equality check.

## GitHub settings

In **Settings → Secrets and variables → Actions**, configure:

| Kind | Name | Value |
| --- | --- | --- |
| Variable | `SIGNPATH_ORGANIZATION_ID` | `3e3cbe9e-5a38-453b-8edd-a8c4596a5f3e` |
| Variable | `SIGNPATH_TEST_CERTIFICATE_SHA256` | The downloaded test certificate's SHA-256 fingerprint |
| Secret | `SIGNPATH_API_TOKEN` | A SignPath API token authorized to submit to `tailchrome` / `test-signing` |

The project slug (`tailchrome`), policy (`test-signing`), and artifact
configuration slugs are fixed in the workflow. There is no production-policy
input. Neither organization ID nor certificate fingerprint is a secret.

The API token can also be stored with an interactive prompt:

```bash
gh secret set SIGNPATH_API_TOKEN --repo dantraynor/tailchrome
```

Keep the token in GitHub Secrets. No private certificate or signing key is
needed in GitHub: SignPath holds the signing key.

## Run and review

After the workflow is merged into the default branch:

1. Open **Actions → SignPath Test Signing → Run workflow** and select the
   reviewed branch or tag. The workflow builds that revision and uses it for
   MSI packaging and verification as well. It has no local-artifact input.
2. The EXE request uses the policy's automatic approval. If approvals have
   been enabled, review the source revision and approve it in SignPath. The
   workflow waits up to 30 minutes for each request.
3. When the signed EXEs return, the workflow checks the amd64 signer's
   fingerprint before temporarily trusting its self-signed certificate in the
   disposable Windows runner's local-machine root store. The import runs
   noninteractively using the hosted runner's administrator access. It builds
   the MSI with the usual signature checks enabled, then submits the second
   request.
4. The outer-MSI request follows the same approval settings. The workflow
   verifies all final signatures and certificate fingerprints, checks the
   embedded EXE, and uploads `signpath-test-verified`. The run summary lists both signing request IDs;
   the artifact contains the signed files, verification hashes, source SHA,
   run URL, and signing request IDs. Artifacts expire after seven days.
5. Provide SignPath with the successful run URL and both signing request IDs
   for their setup review. Download the evidence if review will take longer
   than the artifact retention period.

The unsigned submission ZIPs are also retained as
`signpath-test-unsigned-executables` and `signpath-test-unsigned-msi`. GitHub's
upload action creates each ZIP with the files at its root; do not wrap the
files in another ZIP or include a `dist/` directory in the artifact XML paths.

Test helpers identify themselves as `v0.0.0-signpath-test.<run-id>.<attempt>`;
the MSI uses version `0.0.0`. The workflow removes temporary certificate trust
even if subsequent steps fail. Do not install that trust certificate on user
machines or distribute these files as signed production releases.

## Activate production signing

The [Release Candidate workflow](../.github/workflows/release.yml) uses only
`tailchrome` / `release-signing` for production. It submits the two EXEs with
`windows-executables`, builds the MSI from the signed amd64 EXE, then submits
only the outer MSI with `windows-msi`. Both requests use GitHub artifact IDs
from the same run. There is no policy, certificate, or local-file input.

Before enabling that path:

1. Confirm that SignPath has reviewed the test run and attached a production
   certificate to `release-signing`. Inspect its issuer, validity, code-signing
   usage, and public certificate. It must chain through normal Windows trust;
   do not import the test certificate or a private root to make it pass.
   Record the exact Windows `X509Certificate2.Subject` value in
   [WINDOWS_CODE_SIGNING_POLICY.md](WINDOWS_CODE_SIGNING_POLICY.md). OpenSSL's
   displayed subject ordering is not necessarily the Windows string.
2. Require **trusted build system** and **origin verification** on
   `release-signing`, with **GitHub.com** and this repository as the source.
   Confirm the policy accepts reviewed release tags. Keep both artifact
   configurations identical to the reviewed XML above. Require explicit
   maintainer approval for each request and RFC 3161 timestamping.
3. Grant the CI submitter access to `release-signing` without granting it
   approval rights. Confirm that the GitHub `SIGNPATH_API_TOKEN` secret belongs
   to that submitter. If a replacement is needed, transfer it directly from
   SignPath into GitHub Secrets; never put it in source, logs, or artifacts.
4. Set `WINDOWS_EXPECTED_SIGNER_SUBJECT` to the verified production subject and
   remove `WINDOWS_ALLOW_UNSIGNED_RELEASE` before starting a new candidate.
   Keep `SIGNPATH_ORGANIZATION_ID` set to the approved organization above.
   The configuration validator rejects conflicting signed/unsigned settings,
   missing credentials or SignTool, and production requests from branches,
   pull requests, or another repository.
5. Create a new reviewed version and tag. Do not resign or replace a published
   release, including v0.1.15. Review each signing request's source SHA and
   GitHub provenance in SignPath before approving it. The workflow waits up
   to 30 minutes per request and never falls back to unsigned output.

The final verifier checks normal Windows trust, the exact publisher, SHA-256
signatures, RFC 3161 timestamps, and byte equality between the raw and embedded
amd64 EXE. `windows-signpath-signing` preserves both request IDs, the source
commit, run/attempt, publisher, and signature report for 90 days. Download that
evidence with the candidate's security records before it expires.

The existing Defender, Malwarebytes, native ARM64, and protected publication
gates still apply. Complete the
[browser-download and Explorer test](windows-smartscreen-validation.md) on the
exact final MSI as well. A trusted signature establishes publisher identity;
it does not guarantee SmartScreen reputation. The test-signing workflow does
not publish releases or satisfy these production gates.

## References

- [SignPath GitHub trusted-build integration](https://about.signpath.io/documentation/trusted-build-systems/github)
- [SignPath artifact configuration](https://about.signpath.io/documentation/artifact-configuration/)
- [Artifact configuration examples](https://about.signpath.io/documentation/artifact-configuration/examples)
- [SignPath users and API tokens](https://docs.signpath.io/users#api-tokens)
