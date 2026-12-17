import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { classifyRelease, parseGoMod, renderMarkdown } from "./classify-release.mjs";

const script = fileURLToPath(new URL("./classify-release.mjs", import.meta.url));

function goMod({ go = "1.27.5", tailscale = "v1.106.5", net = "v0.65.0" } = {}) {
  return `module github.com/dantraynor/tailchrome/host

go ${go}

require (
\tgolang.org/x/net ${net}
\ttailscale.com ${tailscale}
)

require github.com/example/indirect v1.0.0 // indirect
`;
}

function manifest(name, version, extra = {}) {
  return `${JSON.stringify({ name, version, private: true, ...extra }, null, 2)}\n`;
}

function git(directory, ...args) {
  return execFileSync("git", ["-C", directory, ...args], { encoding: "utf8", stdio: "pipe" });
}

async function writeFiles(directory, files) {
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await writeFile(path.join(directory, file), contents);
  }
}

async function tagRelease(directory, tag, files) {
  await writeFiles(directory, files);
  git(directory, "add", "-A");
  git(directory, "-c", "user.name=Test", "-c", "user.email=test@example.com",
    "commit", "-q", "--allow-empty", "-m", tag);
  git(directory, "tag", tag);
}

function versionFiles(tag, extra = {}) {
  const version = tag.slice(1);
  return {
    "packages/extension/package.json": manifest("@tailchrome/extension", version, extra),
    "packages/shared/package.json": manifest("@tailchrome/shared", version),
    [`docs/releases/${tag}.md`]: `# ${tag}\n`,
  };
}

// A release that only updates Go requirements and bumps the version.
function dependencyPatch(tag, tailscale) {
  return {
    ...versionFiles(tag),
    "host/go.mod": goMod({ tailscale }),
    "host/go.sum": `tailscale.com ${tailscale} h1:test\n`,
  };
}

async function repository(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "tailchrome-lane-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  git(directory, "init", "-q");
  await tagRelease(directory, "v0.3.0", {
    ...versionFiles("v0.3.0"),
    "host/go.mod": goMod(),
    "host/go.sum": "tailscale.com v1.106.5 h1:test\n",
    "host/main.go": "package main\n",
    "packaging/windows/Product.wxs": "<Wix />\n",
  });
  return directory;
}

function published(tag, publishedAt) {
  return { tagName: tag, publishedAt, isDraft: false, isPrerelease: false };
}

const firstRelease = published("v0.3.0", "2026-12-01T00:00:00Z");
const now = new Date("2026-12-17T00:00:00Z");

test("a Go requirement update with a version bump is a dependency patch", async (t) => {
  const repoDir = await repository(t);
  await tagRelease(repoDir, "v0.3.1", dependencyPatch("v0.3.1", "v1.106.7"));
  const result = classifyRelease({ repoDir, candidate: "v0.3.1", releases: [firstRelease], now });
  assert.equal(result.lane, "dependency-patch");
  assert.equal(result.desktopPassRequired, false);
  assert.equal(result.baseline, "v0.3.0");
  assert.deepEqual(result.reasons, []);
  assert.deepEqual(result.changedPaths, [
    "docs/releases/v0.3.1.md",
    "host/go.mod",
    "host/go.sum",
    "packages/extension/package.json",
    "packages/shared/package.json",
  ]);
  assert.deepEqual(result.lastFullRelease, { tag: "v0.3.0", publishedAt: "2026-12-01T00:00:00.000Z" });
  assert.match(renderMarkdown(result), /Lane: \*\*dependency-patch\*\*/);
});

test("anything beyond a dependency patch takes the full lane", async (t) => {
  const cases = [
    ["a minor release", "v0.4.0", dependencyPatch("v0.4.0", "v1.106.7"), /not a patch release/],
    ["an installer change", "v0.3.1", {
      ...dependencyPatch("v0.3.1", "v1.106.7"),
      "packaging/windows/Product.wxs": "<Wix Changed=\"yes\" />\n",
    }, /outside the dependency-patch allowlist changed: packaging\/windows\/Product\.wxs/],
    ["a helper source change", "v0.3.1", {
      ...versionFiles("v0.3.1"),
      "host/main.go": "package main\n\nfunc init() {}\n",
    }, /allowlist changed: host\/main\.go/],
    ["a Go toolchain change", "v0.3.1", {
      ...versionFiles("v0.3.1"),
      "host/go.mod": goMod({ go: "1.27.6" }),
    }, /changes more than its require directives/],
    ["a Tailscale minor update", "v0.3.1", dependencyPatch("v0.3.1", "v1.108.0"),
      /tailscale\.com moves from v1\.106\.5 to v1\.108\.0, which is not a patch update/],
    ["a package change beyond the version", "v0.3.1", versionFiles("v0.3.1", { type: "module" }),
      /packages\/extension\/package\.json changes more than its version/],
    ["package versions that do not match the tag", "v0.3.1", {
      [`docs/releases/v0.3.1.md`]: "# v0.3.1\n",
      "host/go.mod": goMod({ tailscale: "v1.106.7" }),
    }, /packages\/extension\/package\.json has version 0\.3\.0, not 0\.3\.1/],
  ];
  for (const [name, tag, files, reason] of cases) {
    await t.test(name, async (t) => {
      const repoDir = await repository(t);
      await tagRelease(repoDir, tag, files);
      const result = classifyRelease({ repoDir, candidate: tag, releases: [firstRelease], now });
      assert.equal(result.lane, "full");
      assert.equal(result.desktopPassRequired, true);
      assert.ok(result.reasons.some((text) => reason.test(text)), result.reasons.join("\n"));
    });
  }
});

test("other Go modules may take minor updates in a dependency patch", async (t) => {
  const repoDir = await repository(t);
  await tagRelease(repoDir, "v0.3.1", {
    ...versionFiles("v0.3.1"),
    "host/go.mod": goMod({ net: "v0.66.0" }),
  });
  const result = classifyRelease({ repoDir, candidate: "v0.3.1", releases: [firstRelease], now });
  assert.equal(result.lane, "dependency-patch", result.reasons.join("\n"));
});

test("a third consecutive dependency patch takes the full lane", async (t) => {
  const repoDir = await repository(t);
  await tagRelease(repoDir, "v0.3.1", dependencyPatch("v0.3.1", "v1.106.6"));
  await tagRelease(repoDir, "v0.3.2", dependencyPatch("v0.3.2", "v1.106.7"));
  await tagRelease(repoDir, "v0.3.3", dependencyPatch("v0.3.3", "v1.106.8"));
  const releases = [
    firstRelease,
    published("v0.3.1", "2026-12-05T00:00:00Z"),
    published("v0.3.2", "2026-12-10T00:00:00Z"),
  ];
  const result = classifyRelease({ repoDir, candidate: "v0.3.3", releases, now });
  assert.equal(result.lane, "full");
  assert.deepEqual(result.history, [
    { tag: "v0.3.0", lane: "full" },
    { tag: "v0.3.1", lane: "dependency-patch" },
    { tag: "v0.3.2", lane: "dependency-patch" },
  ]);
  assert.equal(result.dependencyPatchReleasesSinceLastFull, 2);
  assert.match(result.reasons.join("\n"), /2 dependency-patch releases followed the last full release v0\.3\.0; the limit is 2/);

  // A full release resets the count.
  await tagRelease(repoDir, "v0.3.4", {
    ...dependencyPatch("v0.3.4", "v1.106.9"),
    "host/main.go": "package main\n\nfunc init() {}\n",
  });
  await tagRelease(repoDir, "v0.3.5", dependencyPatch("v0.3.5", "v1.106.10"));
  const afterFull = classifyRelease({
    repoDir,
    candidate: "v0.3.5",
    releases: [
      ...releases,
      published("v0.3.3", "2026-12-12T00:00:00Z"),
      published("v0.3.4", "2026-12-14T00:00:00Z"),
    ],
    now,
  });
  assert.equal(afterFull.lane, "dependency-patch", afterFull.reasons.join("\n"));
  assert.equal(afterFull.lastFullRelease.tag, "v0.3.4");
  assert.equal(afterFull.dependencyPatchReleasesSinceLastFull, 0);
});

test("a dependency patch more than 90 days after the last full release takes the full lane", async (t) => {
  const repoDir = await repository(t);
  await tagRelease(repoDir, "v0.3.1", dependencyPatch("v0.3.1", "v1.106.7"));
  const releases = [published("v0.3.0", "2026-08-01T00:00:00Z")];
  const inside = classifyRelease({
    repoDir, candidate: "v0.3.1", releases, now: new Date("2026-10-29T00:00:00Z"),
  });
  assert.equal(inside.lane, "dependency-patch", inside.reasons.join("\n"));
  const outside = classifyRelease({ repoDir, candidate: "v0.3.1", releases, now });
  assert.equal(outside.lane, "full");
  assert.match(outside.reasons.join("\n"), /v0\.3\.0 is 138 days old; the limit is 90/);
});

test("drafts, prereleases and later releases are not baselines", async (t) => {
  const repoDir = await repository(t);
  await tagRelease(repoDir, "v0.3.1", dependencyPatch("v0.3.1", "v1.106.7"));
  const releases = [
    firstRelease,
    { tagName: "v0.3.1", publishedAt: null, isDraft: true, isPrerelease: false },
    { tag_name: "v0.2.9", published_at: "2026-11-30T00:00:00Z", draft: false, prerelease: true },
    published("v0.4.0", "2026-12-16T00:00:00Z"),
    published("beta", "2026-01-01T00:00:00Z"),
  ];
  const result = classifyRelease({ repoDir, candidate: "v0.3.1", releases, now });
  assert.equal(result.baseline, "v0.3.0");
  assert.deepEqual(result.history, [{ tag: "v0.3.0", lane: "full" }]);
  assert.equal(result.lane, "dependency-patch");
});

test("a candidate without an earlier published release takes the full lane", async (t) => {
  const repoDir = await repository(t);
  const result = classifyRelease({ repoDir, candidate: "v0.3.0", releases: [], now });
  assert.equal(result.lane, "full");
  assert.deepEqual(result.reasons, ["No earlier published release to compare with"]);
});

test("the CLI writes its outputs and fails closed", async (t) => {
  const repoDir = await repository(t);
  await tagRelease(repoDir, "v0.3.1", dependencyPatch("v0.3.1", "v1.106.7"));
  const releasesPath = path.join(repoDir, "releases.json");
  await writeFile(releasesPath, JSON.stringify([firstRelease]));
  const run = (candidate) => {
    const jsonPath = path.join(repoDir, `${candidate}.json`);
    const markdownPath = path.join(repoDir, `${candidate}.md`);
    const stdout = execFileSync(process.execPath, [
      script, "--candidate", candidate, "--releases", releasesPath, "--repo", repoDir,
      "--now", now.toISOString(), "--json", jsonPath, "--markdown", markdownPath,
    ], { encoding: "utf8" });
    return { stdout, jsonPath, markdownPath };
  };

  const eligible = run("v0.3.1");
  assert.equal(JSON.parse(await readFile(eligible.jsonPath, "utf8")).lane, "dependency-patch");
  assert.equal(await readFile(eligible.markdownPath, "utf8"), eligible.stdout);

  // v0.3.2 has not been tagged, so the classifier cannot compare it.
  const missing = run("v0.3.2");
  const failed = JSON.parse(await readFile(missing.jsonPath, "utf8"));
  assert.equal(failed.lane, "full");
  assert.match(failed.reasons[0], /Classification failed, so the full lane applies: Tag v0\.3\.2 is not available/);
  assert.match(missing.stdout, /Lane: \*\*full\*\*/);

  const usage = spawnSync(process.execPath, [script, "--candidate", "v0.3.1"], { encoding: "utf8" });
  assert.notEqual(usage.status, 0);
  assert.match(usage.stderr, /Usage:/);
});

test("go.mod parsing ignores comments and handles both require forms", () => {
  const parsed = parseGoMod(goMod());
  assert.deepEqual([...parsed.requirements], [
    ["golang.org/x/net", "v0.65.0"],
    ["tailscale.com", "v1.106.5"],
    ["github.com/example/indirect", "v1.0.0"],
  ]);
  assert.equal(parsed.rest, "module github.com/dantraynor/tailchrome/host\ngo 1.27.5");
  assert.throws(() => parseGoMod("require (\n\ttailscale.com v1.0.0\n"), /unterminated/);
});
