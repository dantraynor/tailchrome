# Homebrew installation

The [Tailchrome tap](https://github.com/dantraynor/homebrew-tailchrome) offers a
signed, notarized universal macOS cask. The formula builds from a checksummed source archive on
macOS and Linux, with Go as a build dependency. Both remain pinned to the
latest published release; development version bumps do not update the tap.

```bash
brew tap dantraynor/tailchrome
brew trust dantraynor/tailchrome
```

Current Homebrew refuses to load formulae and casks from a third-party tap until you trust it.

**Already tapped the application repository?** If you originally supplied
`https://github.com/dantraynor/tailchrome` as the tap URL, switch to the dedicated
repository once to receive future updates. The old definitions are frozen.
Save any local edits to the tap first: `update-reset` discards them in that checkout.

```bash
brew tap --custom-remote dantraynor/tailchrome https://github.com/dantraynor/homebrew-tailchrome
brew update-reset "$(brew --repository dantraynor/tailchrome)"
```

Install the browser extension separately from the
[Chrome Web Store](https://chromewebstore.google.com/detail/tailchrome/bhfeceecialgilpedkoflminjgcjljll)
or [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/tailchrome/).

## macOS cask

```bash
brew install --cask dantraynor/tailchrome/tailchrome
```

The package requires administrator access and supports Intel and Apple Silicon.
It installs `/Applications/Tailchrome Helper.app` and the helper at
`/Library/Application Support/Tailscale/BrowserExt/tailscale-browser-ext`.
Open that app in each account to register or repair discovery. Starting with
v0.1.14, registration points directly at the system package payload. Older
releases create a separate per-user runtime copy.

Disconnect Tailchrome and close browsers before upgrading:

```bash
brew update
brew upgrade --cask dantraynor/tailchrome/tailchrome
```

Reopen the helper app in other registered accounts after upgrading an older
release. To remove the package:

```bash
brew uninstall --cask dantraynor/tailchrome/tailchrome
```

The cask chooses the uninstall command supported by its pinned helper. Other
accounts should run the command printed by `brew info --cask tailchrome`
before the package is removed. Node identities are preserved.

## Source formula (macOS and Linux)

```bash
brew install --formula dantraynor/tailchrome/tailchrome
brew info --formula dantraynor/tailchrome/tailchrome
```

Run the registration command shown in the caveats without `sudo`. For v0.1.14
and later, this registers Homebrew's stable opt path:

```bash
helper="$(brew --prefix tailchrome)/bin/tailscale-browser-ext"
"$helper" install --binary-path "$helper"
```

The formula also provides the `tailchrome` command alias. Use the explicit
opt path for registration so normal `brew upgrade` and `brew cleanup` continue
to work without refreshing a separate runtime copy. The same registration
command repairs discovery.

The currently pinned v0.1.13 helper uses the legacy command instead:

```bash
tailscale-browser-ext -install-now
```

That older command copies a runtime to
`~/Library/Application Support/Tailscale/BrowserExt/` on macOS or
`~/.local/share/tailscale/browser-ext/` on Linux. Repeat it after upgrading an
older formula. Follow the installed formula's caveats when the tap is updated.

To remove a v0.1.14 or later formula, unregister in each account first:

```bash
helper="$(brew --prefix tailchrome)/bin/tailscale-browser-ext"
"$helper" uninstall --binary-path "$helper"
brew uninstall --formula dantraynor/tailchrome/tailchrome
```

For older helpers, use `tailscale-browser-ext -uninstall` before `brew uninstall`.
Older uninstallers do not understand ownership receipts: remove old packages
before switching installation methods, or rerun the new method's registration
afterward. Native node identities are preserved. See
[helper installation](../../docs/helper-installation.md).

Homebrew in WSL does not install a Windows helper. Use the
[Windows installer](../windows/README.md) for browsers running on Windows.

## Maintaining the tap

In `dantraynor/homebrew-tailchrome`, `Casks/tailchrome.rb` and
`Formula/tailchrome.rb` track the latest **published**
stable helper release. Do not bump them with `scripts/bump-version.sh`: the
cask's final checksum is available only after signing, notarization, and packaging.

After protected helper publication succeeds, `Publish Helper Release` calls
`Update Homebrew`. That workflow verifies the public release and the approved
`SHA256SUMS.txt` digest for the cask. It also downloads the release tag's source
archive, checks its declared version, and computes the formula's SHA-256.
GitHub's source archive is separate from the signed package manifest; review
its tag and checksum independently. The workflow updates both definitions,
tests the updater, and opens a pull request against `main` in the dedicated
tap. Merge there after the tap checks pass to publish through `brew update`.

In `dantraynor/tailchrome`, configure the Actions secret `HOMEBREW_TAP_TOKEN`
with a fine-grained token limited to `dantraynor/homebrew-tailchrome` with
**Contents** and **Pull requests** set to **Read and write**. Without it,
apply the saved patch in the tap checkout. The workflow saves a
`homebrew-update-vX.Y.Z` patch artifact so updates remain available when PR
creation is disabled or branch protection prevents the push. A PR creation
failure produces a warning with this fallback and does not fail the helper
publication job.

If an update fails, the helper release stays published. Re-run `Update Homebrew`
from `main` with the same `release_tag` and `sha256sums_digest`. The workflow
rejects drafts and prereleases; the updater rejects malformed/missing/duplicate
checksums and version downgrades. Existing update PRs are left for review.

For a manual update, replace `vX.Y.Z` with the published release tag:

```bash
mkdir -p .context/homebrew-update
git clone https://github.com/dantraynor/homebrew-tailchrome .context/homebrew-update/tap
gh release download vX.Y.Z --repo dantraynor/tailchrome \
  --pattern SHA256SUMS.txt --dir .context/homebrew-update
# Compare this digest with the approved publication summary before continuing.
shasum -a 256 .context/homebrew-update/SHA256SUMS.txt
curl --fail --location --proto '=https' --tlsv1.2 \
  https://github.com/dantraynor/tailchrome/archive/refs/tags/vX.Y.Z.tar.gz \
  --output .context/homebrew-update/vX.Y.Z.tar.gz
shasum -a 256 .context/homebrew-update/vX.Y.Z.tar.gz
node scripts/update-homebrew.mjs vX.Y.Z .context/homebrew-update/SHA256SUMS.txt \
  .context/homebrew-update/vX.Y.Z.tar.gz .context/homebrew-update/tap
pnpm test:homebrew
cd .context/homebrew-update/tap
git diff --check
git diff -- Casks/tailchrome.rb Formula/tailchrome.rb
```

Commit the reviewed definition updates through a pull request. CI builds the
formula from source on macOS and Linux and tests registration and removal in
Homebrew's temporary test home. It also checks cask syntax/style on macOS and
fetches the package to verify its checksum, signature, and stapled notarization
ticket. Full macOS cask install/upgrade/uninstall still needs a Mac with a
logged-in user; follow the commands above and check browser discovery after
each step.

## Preparing a Homebrew core submission

`Formula/tailchrome.rb` builds from source on both supported platforms and can
be proposed to [Homebrew/homebrew-core](https://github.com/Homebrew/homebrew-core)
as `Formula/t/tailchrome.rb`. Follow Homebrew's
[new formula checklist](https://docs.brew.sh/Adding-Software-to-Homebrew) and
[acceptance requirements](https://docs.brew.sh/Acceptable-Formulae). In a local
checkout of that tap, validate the formula before opening the upstream PR:

```bash
brew style --formula homebrew/core/tailchrome
brew audit --new --strict --online --formula homebrew/core/tailchrome
HOMEBREW_NO_INSTALL_FROM_API=1 brew install --build-from-source --formula homebrew/core/tailchrome
brew test homebrew/core/tailchrome
```

Homebrew reviews eligibility and generates bottles through its own CI. Core
acceptance is separate from this project's tap; the release workflow above
updates only the dedicated tap. Once accepted, submit later core updates through
Homebrew's contribution process as well.
