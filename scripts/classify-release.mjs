#!/usr/bin/env node

// Decides which Windows clearance lane a helper release candidate needs.
//
// A "dependency-patch" release changes nothing but Go module requirements,
// the package versions and its own release notes, relative to the previous
// published release. It still needs every automated gate, but not the manual
// Windows 11 desktop pass and Malwarebytes scan. Every other release is
// "full". See docs/RELEASE_CHECKLIST.md#release-lanes.

import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const releasePattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const dayMilliseconds = 24 * 60 * 60 * 1000;

export const MAX_DAYS_SINCE_FULL = 90;
export const MAX_CONSECUTIVE_DEPENDENCY_PATCHES = 2;
export const GO_MOD = "host/go.mod";
export const GO_SUM = "host/go.sum";
export const VERSION_FILES = Object.freeze([
  "packages/extension/package.json",
  "packages/shared/package.json",
]);
// Modules that may only move to a newer patch version in this lane. The
// helper is mostly Tailscale, so a Tailscale minor or major update is full.
export const PATCH_ONLY_MODULES = Object.freeze(["tailscale.com"]);

export function parseTag(tag) {
  const match = releasePattern.exec(String(tag));
  if (!match) return null;
  return { tag: String(tag), parts: match.slice(1).map(BigInt) };
}

export function compareTags(left, right) {
  const a = parseTag(left);
  const b = parseTag(right);
  if (!a || !b) throw new Error(`Cannot compare release tags ${left} and ${right}`);
  for (let i = 0; i < 3; i++) {
    if (a.parts[i] !== b.parts[i]) return a.parts[i] < b.parts[i] ? -1 : 1;
  }
  return 0;
}

export function isPatchUpdate(from, to) {
  const a = parseTag(from);
  const b = parseTag(to);
  return Boolean(a && b && a.parts[0] === b.parts[0] && a.parts[1] === b.parts[1] &&
    b.parts[2] > a.parts[2]);
}

// Accepts `gh release list --json tagName,publishedAt,isDraft,isPrerelease`
// output or the REST API's release objects.
export function normalizeReleases(releases) {
  if (!Array.isArray(releases)) throw new Error("The release list must be a JSON array");
  return releases.map((release) => ({
    tag: release.tagName ?? release.tag_name,
    publishedAt: release.publishedAt ?? release.published_at ?? null,
    draft: Boolean(release.isDraft ?? release.draft),
    prerelease: Boolean(release.isPrerelease ?? release.prerelease),
  }));
}

// Splits go.mod into its module requirements and everything else, so two
// files can be compared while ignoring requirement changes.
export function parseGoMod(contents) {
  const requirements = new Map();
  const rest = [];
  let inRequireBlock = false;
  const addRequirement = (code) => {
    const [module, version, ...extra] = code.split(/\s+/);
    if (!module || !version || extra.length > 0) {
      throw new Error(`${GO_MOD} has an unexpected require line: ${code}`);
    }
    requirements.set(module, version);
  };
  for (const rawLine of String(contents).split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const code = line.replace(/\/\/.*$/, "").trim();
    if (inRequireBlock) {
      if (code === ")") inRequireBlock = false;
      else if (code) addRequirement(code);
      continue;
    }
    if (/^require\s*\($/.test(code)) {
      inRequireBlock = true;
      continue;
    }
    if (/^require\s/.test(code)) {
      addRequirement(code.replace(/^require\s+/, ""));
      continue;
    }
    if (line.trim()) rest.push(line);
  }
  if (inRequireBlock) throw new Error(`${GO_MOD} has an unterminated require block`);
  return { requirements, rest: rest.join("\n") };
}

function git(repoDir, args) {
  return execFileSync("git", ["-C", repoDir, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function resolveTag(repoDir, tag) {
  try {
    return git(repoDir, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]).trim();
  } catch {
    throw new Error(`Tag ${tag} is not available in this checkout`);
  }
}

function readAt(repoDir, commit, file) {
  try {
    return git(repoDir, ["show", `${commit}:${file}`]);
  } catch {
    return null;
  }
}

function readPackage(repoDir, commit, file, tag, reasons) {
  const contents = readAt(repoDir, commit, file);
  if (contents === null) {
    reasons.push(`${file} is missing at ${tag}`);
    return null;
  }
  try {
    return JSON.parse(contents);
  } catch {
    reasons.push(`${file} is not valid JSON at ${tag}`);
    return null;
  }
}

function withoutVersion(manifest) {
  const copy = { ...manifest };
  delete copy.version;
  return JSON.stringify(copy);
}

function listed(paths, limit = 8) {
  const shown = paths.slice(0, limit).join(", ");
  return paths.length > limit ? `${shown} (+${paths.length - limit} more)` : shown;
}

function compareGoMod(repoDir, baseCommit, targetCommit, reasons) {
  const beforeText = readAt(repoDir, baseCommit, GO_MOD);
  const afterText = readAt(repoDir, targetCommit, GO_MOD);
  if (beforeText === null || afterText === null) {
    reasons.push(`${GO_MOD} was added or removed`);
    return;
  }
  const before = parseGoMod(beforeText);
  const after = parseGoMod(afterText);
  if (before.rest !== after.rest) {
    reasons.push(`${GO_MOD} changes more than its require directives`);
  }
  for (const module of PATCH_ONLY_MODULES) {
    const from = before.requirements.get(module);
    const to = after.requirements.get(module);
    if (from !== to && !isPatchUpdate(from, to)) {
      reasons.push(`${module} moves from ${from ?? "nothing"} to ${to ?? "nothing"}, ` +
        "which is not a patch update");
    }
  }
}

// Whether the change from `base` to `target` alone qualifies for the
// dependency-patch lane. History limits are applied by classifyRelease.
export function classifyChange({ repoDir, base, target }) {
  if (!parseTag(base) || !parseTag(target)) {
    throw new Error(`Invalid release tags ${base} and ${target}`);
  }
  const baseCommit = resolveTag(repoDir, base);
  const targetCommit = resolveTag(repoDir, target);
  const reasons = [];

  if (!isPatchUpdate(base, target)) reasons.push(`${target} is not a patch release after ${base}`);

  const changedPaths = git(repoDir, [
    "diff", "--name-only", "--no-renames", "-z", baseCommit, targetCommit, "--",
  ]).split("\0").filter(Boolean).sort();
  const allowed = new Set([GO_MOD, GO_SUM, ...VERSION_FILES, `docs/releases/${target}.md`]);
  const outside = changedPaths.filter((file) => !allowed.has(file));
  if (outside.length > 0) {
    reasons.push(`Files outside the dependency-patch allowlist changed: ${listed(outside)}`);
  }

  if (changedPaths.includes(GO_MOD)) compareGoMod(repoDir, baseCommit, targetCommit, reasons);

  const expectedVersion = target.slice(1);
  for (const file of VERSION_FILES) {
    const after = readPackage(repoDir, targetCommit, file, target, reasons);
    if (after && after.version !== expectedVersion) {
      reasons.push(`${file} has version ${after.version}, not ${expectedVersion}`);
    }
    if (after && changedPaths.includes(file)) {
      const before = readPackage(repoDir, baseCommit, file, base, reasons);
      if (before && withoutVersion(before) !== withoutVersion(after)) {
        reasons.push(`${file} changes more than its version`);
      }
    }
  }

  return { eligible: reasons.length === 0, reasons, changedPaths };
}

function timestamp(value, label) {
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(time)) throw new Error(`${label} is not a valid time`);
  return time;
}

export function classifyRelease({
  repoDir = ".",
  candidate,
  releases,
  now = new Date(),
  maxDaysSinceFull = MAX_DAYS_SINCE_FULL,
  maxConsecutiveDependencyPatches = MAX_CONSECUTIVE_DEPENDENCY_PATCHES,
}) {
  if (!parseTag(candidate)) throw new Error(`Invalid candidate tag ${candidate}`);
  const nowTime = timestamp(now, "The current time");
  const published = normalizeReleases(releases)
    .filter((release) => !release.draft && !release.prerelease && parseTag(release.tag))
    .filter((release) => compareTags(release.tag, candidate) < 0)
    .sort((a, b) => compareTags(a.tag, b.tag));
  const result = {
    schemaVersion: 1,
    candidate,
    baseline: null,
    lane: "full",
    desktopPassRequired: true,
    reasons: [],
    changedPaths: [],
    lastFullRelease: null,
    dependencyPatchReleasesSinceLastFull: 0,
    limits: { maxDaysSinceFull, maxConsecutiveDependencyPatches },
    history: [],
  };
  if (published.length === 0) {
    result.reasons.push("No earlier published release to compare with");
    return result;
  }

  // Replay the published history so that a run of dependency-patch releases
  // cannot postpone the full desktop pass indefinitely. Any error here fails
  // the whole classification rather than counting a release as full.
  let lastFull = null;
  let sinceFull = 0;
  const evaluate = (base, target, at) => {
    const change = classifyChange({ repoDir, base, target });
    const reasons = [...change.reasons];
    if (change.eligible) {
      if (sinceFull >= maxConsecutiveDependencyPatches) {
        reasons.push(
          `${sinceFull} dependency-patch releases followed the last full release ` +
          `${lastFull.tag}; the limit is ${maxConsecutiveDependencyPatches}`,
        );
      }
      const days = (at - lastFull.time) / dayMilliseconds;
      if (days > maxDaysSinceFull) {
        reasons.push(
          `The last full release ${lastFull.tag} is ${Math.floor(days)} days old; ` +
          `the limit is ${maxDaysSinceFull}`,
        );
      }
    }
    return { ...change, reasons, lane: reasons.length === 0 ? "dependency-patch" : "full" };
  };
  const record = (tag, time, lane) => {
    result.history.push({ tag, lane });
    if (lane === "full") {
      lastFull = { tag, time };
      sinceFull = 0;
    } else {
      sinceFull += 1;
    }
  };

  record(published[0].tag, timestamp(published[0].publishedAt, published[0].tag), "full");
  for (let i = 1; i < published.length; i++) {
    const release = published[i];
    const time = timestamp(release.publishedAt, release.tag);
    record(release.tag, time, evaluate(published[i - 1].tag, release.tag, time).lane);
  }

  const baseline = published.at(-1).tag;
  const outcome = evaluate(baseline, candidate, nowTime);
  return {
    ...result,
    baseline,
    lane: outcome.lane,
    desktopPassRequired: outcome.lane === "full",
    reasons: outcome.reasons,
    changedPaths: outcome.changedPaths,
    lastFullRelease: { tag: lastFull.tag, publishedAt: new Date(lastFull.time).toISOString() },
    dependencyPatchReleasesSinceLastFull: sinceFull,
  };
}

export function failClosed(candidate, error) {
  return {
    schemaVersion: 1,
    candidate,
    baseline: null,
    lane: "full",
    desktopPassRequired: true,
    reasons: [`Classification failed, so the full lane applies: ${error.message}`],
    changedPaths: [],
    lastFullRelease: null,
    dependencyPatchReleasesSinceLastFull: 0,
    limits: {
      maxDaysSinceFull: MAX_DAYS_SINCE_FULL,
      maxConsecutiveDependencyPatches: MAX_CONSECUTIVE_DEPENDENCY_PATCHES,
    },
    history: [],
  };
}

export function renderMarkdown(result) {
  const lines = ["## Windows clearance lane", ""];
  const compared = result.baseline ? ` (compared with \`${result.baseline}\`)` : "";
  lines.push(`- Candidate: \`${result.candidate}\`${compared}`);
  if (result.lane === "dependency-patch") {
    lines.push(
      "- Lane: **dependency-patch**. The Windows 11 desktop pass and the Malwarebytes scan " +
      "are not required; the automated Defender file and runtime checks are.",
    );
  } else {
    lines.push(
      "- Lane: **full**. Complete the Windows 11 desktop pass and the Malwarebytes scan " +
      "for these exact hashes before approving.",
    );
  }
  if (result.lastFullRelease) {
    lines.push(
      `- Last full release: \`${result.lastFullRelease.tag}\` ` +
      `(${result.lastFullRelease.publishedAt.slice(0, 10)}); dependency-patch releases since: ` +
      `${result.dependencyPatchReleasesSinceLastFull} of ` +
      `${result.limits.maxConsecutiveDependencyPatches}`,
    );
  }
  if (result.reasons.length > 0) {
    lines.push("", "Reasons for the full lane:");
    for (const reason of result.reasons) lines.push(`- ${reason}`);
  }
  if (result.changedPaths.length > 0) {
    lines.push("", "Changed files:");
    for (const file of result.changedPaths.slice(0, 40)) lines.push(`- \`${file}\``);
    if (result.changedPaths.length > 40) {
      lines.push(`- ... and ${result.changedPaths.length - 40} more`);
    }
  }
  return `${lines.join("\n")}\n`;
}

const usage = "Usage: classify-release.mjs --candidate vX.Y.Z --releases releases.json " +
  "[--repo DIR] [--now ISO-8601] [--json OUT] [--markdown OUT]";

function parseArguments(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const value = argv[i + 1];
    if (!name?.startsWith("--") || value === undefined) throw new Error(usage);
    options[name.slice(2)] = value;
  }
  if (!options.candidate || !options.releases) throw new Error(usage);
  return options;
}

// Classification problems select the full lane; only usage errors and
// unwritable outputs make the command fail.
export async function main(argv = process.argv.slice(2)) {
  const options = parseArguments(argv);
  let result;
  try {
    const releases = JSON.parse(await readFile(options.releases, "utf8"));
    result = classifyRelease({
      repoDir: options.repo ?? ".",
      candidate: options.candidate,
      releases,
      now: options.now ? new Date(timestamp(options.now, "--now")) : new Date(),
    });
  } catch (error) {
    result = failClosed(options.candidate, error);
  }
  const markdown = renderMarkdown(result);
  if (options.json) await writeFile(options.json, `${JSON.stringify(result, null, 2)}\n`);
  if (options.markdown) await writeFile(options.markdown, markdown);
  process.stdout.write(markdown);
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
