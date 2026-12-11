#!/usr/bin/env node
// Vendor files from Caveau Harness into assets/shared/, where the editor adapters use them:
//
//   caveaumem     scripts/caveaumem-fast.mjs, the single-process memory core the Copilot and Codex
//                 memory hooks import (manifest assets/shared/VENDORED.json).
//   egress-guard  integrations/claude-code/hooks/egress-guard.mjs, the Injection Shield egress guard
//                 the Antigravity adapter runs before every command and edit (manifest
//                 assets/shared/VENDORED-egress-guard.json).
//
// Neither file is written here. Their single source is bnl/caveau-harness, which runs them in its own
// hooks, so a fix lands there first and is copied here, never edited in place. Each target has its own
// manifest and pin, so vendoring one never moves the other.
//
//   node scripts/vendor-caveaumem.mjs --checkout <path to a caveau-harness checkout> [--target <name>]
//   node scripts/vendor-caveaumem.mjs --check      # verify every vendored copy, change nothing
//
// --target defaults to caveaumem. A manifest records the source commit and the file's sha256, so a
// hand edit to a copy fails --check and the test suite. A copy must carry the SPDX Apache-2.0 header
// (this package is Apache-2.0; Blue Note Logic Inc licensed caveaumem-fast.mjs so on 2026-11-14), or vendoring
// refuses.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SHARED_DIR = path.join(root, "assets", "shared");
const LICENCE_HEADER = "// SPDX-License-Identifier: Apache-2.0";

export const TARGETS = Object.freeze({
  caveaumem: Object.freeze({
    file: "caveaumem-fast.mjs",
    sourcePath: "scripts/caveaumem-fast.mjs",
    manifest: path.join(SHARED_DIR, "VENDORED.json"),
  }),
  "egress-guard": Object.freeze({
    file: "egress-guard.mjs",
    sourcePath: "integrations/claude-code/hooks/egress-guard.mjs",
    manifest: path.join(SHARED_DIR, "VENDORED-egress-guard.json"),
  }),
});
// The memory core's names, kept for existing callers.
export const MANIFEST = TARGETS.caveaumem.manifest;
export const VENDORED_FILE = TARGETS.caveaumem.file;

// Line endings are normalised to LF before hashing and when copying. A Windows checkout with
// core.autocrlf=true hands the file back with CRLF; the same content must hash the same either way.
const toLf = (text) => text.replace(/\r\n/g, "\n");
export const sha256 = (text) => createHash("sha256").update(toLf(text)).digest("hex");

/** Problems with one vendored copy, as strings; empty when it matches its manifest. */
export function checkVendored(manifestPath = MANIFEST, dir = SHARED_DIR, vendoredFile = VENDORED_FILE) {
  if (!existsSync(manifestPath)) return [`missing ${path.relative(root, manifestPath)}`];
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const problems = [];
  if (!/^[0-9a-f]{40}$/.test(String(manifest.commit ?? ""))) problems.push("manifest commit is not a 40-hex git commit");
  const want = manifest.files?.[vendoredFile];
  const file = path.join(dir, vendoredFile);
  if (!want) problems.push(`manifest has no sha256 for ${vendoredFile}`);
  else if (!existsSync(file)) problems.push(`${vendoredFile} is missing`);
  else {
    const text = readFileSync(file, "utf8");
    if (sha256(text) !== want) problems.push(`${vendoredFile} differs from the vendored copy (hand edit?): re-vendor from caveau-harness`);
    if (!toLf(text).split("\n").slice(0, 3).includes(LICENCE_HEADER)) problems.push(`${vendoredFile} lacks the SPDX Apache-2.0 header`);
  }
  return problems;
}

/** Problems with every vendored copy (each target's manifest and file, in `dir`). */
export function checkAllVendored(dir = SHARED_DIR) {
  return Object.entries(TARGETS).flatMap(([name, t]) =>
    checkVendored(path.join(dir, path.basename(t.manifest)), dir, t.file).map((problem) => `${name}: ${problem}`));
}

function vendor(checkout, targetName) {
  const target = TARGETS[targetName];
  if (!target) throw new Error(`unknown target ${targetName}; one of: ${Object.keys(TARGETS).join(", ")}`);
  const git = (...args) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
  const commit = git("rev-parse", "HEAD");
  const committed = git("show", `HEAD:${target.sourcePath}`);
  const onDisk = readFileSync(path.join(checkout, target.sourcePath), "utf8");
  if (toLf(onDisk).trimEnd() !== toLf(committed).trimEnd()) {
    throw new Error(`${target.sourcePath} has uncommitted changes in ${checkout}; vendor a committed file only`);
  }
  const text = `${toLf(committed)}\n`;
  if (!text.split("\n").slice(0, 3).includes(LICENCE_HEADER)) {
    throw new Error(`${target.sourcePath} at ${commit} lacks "${LICENCE_HEADER}"; it cannot ship in this Apache-2.0 package`);
  }
  writeFileSync(path.join(SHARED_DIR, target.file), text);
  const manifest = {
    "//": `Generated by scripts/vendor-caveaumem.mjs --target ${targetName}. Do not edit ${target.file} here: change it in bnl/caveau-harness and re-vendor.`,
    source: `bnl/caveau-harness ${target.sourcePath}`,
    commit,
    files: { [target.file]: sha256(text) },
  };
  writeFileSync(target.manifest, `${JSON.stringify(manifest, null, 2)}\n`);
  return { commit, file: target.file, sha: manifest.files[target.file] };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (args[0] === "--check") {
    const problems = checkAllVendored();
    for (const problem of problems) console.error(`vendor-caveaumem: ${problem}`);
    process.exitCode = problems.length ? 1 : 0;
  } else if (flag("--checkout")) {
    const { commit, file, sha } = vendor(path.resolve(flag("--checkout")), flag("--target") ?? "caveaumem");
    console.log(`vendored ${file} from ${commit.slice(0, 12)} (sha256 ${sha.slice(0, 12)})`);
  } else {
    console.error("usage: vendor-caveaumem.mjs --checkout <caveau-harness checkout> [--target caveaumem|egress-guard] | --check");
    process.exitCode = 2;
  }
}
