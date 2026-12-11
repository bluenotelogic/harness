#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WSL_REFUSAL =
  "Git Bash was not found. Install Git for Windows; this launcher deliberately does not use WSL bash.";

export function gitBashCandidates(env = process.env) {
  const programFiles = env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const candidates = [
    path.join(programFiles, "Git", "bin", "bash.exe"),
    path.join(programFiles, "Git", "usr", "bin", "bash.exe"),
    path.join(programFilesX86, "Git", "bin", "bash.exe"),
  ];
  // Git for Windows' per-user ("only for me") installer location. Without it every hook silently
  // failed open on such machines.
  if (env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"));
  return candidates;
}

export function resolveBash({ platform = process.platform, env = process.env, exists = existsSync } = {}) {
  if (platform !== "win32") return "bash";
  for (const candidate of gitBashCandidates(env)) {
    if (exists(candidate)) return candidate;
  }
  throw new Error(WSL_REFUSAL);
}

export function runBash(args, options = {}) {
  return spawnSync(resolveBash(), args, { stdio: "inherit", windowsHide: true, ...options });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    const result = runBash(process.argv.slice(2));
    if (result.error) {
      console.error(result.error.message);
      process.exit(1);
    }
    process.exit(typeof result.status === "number" ? result.status : 1);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
