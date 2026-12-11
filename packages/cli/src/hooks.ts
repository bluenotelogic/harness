/**
 * What every installed memory hook shares: the command it is registered with, the doctor's load
 * drill, and the door (which repositories they serve). The hooks themselves are
 * assets/shared/*.mjs; each target (copilot.ts, codex.ts) installs them into its own folder and
 * registers them in its own file, with the one hook key (hookkey.ts).
 */

import { execFileSync } from "node:child_process";

// Inside "..." PowerShell reads $ and `, bash reads $ ` ! and \, and cmd.exe expands %. One quoting
// rule cannot fit all of them, so a path holding any of these (or a quote) is refused instead.
const UNSAFE_HOOK_PATH = /["$`!%'\r\n]/;

/**
 * The command an agent runs for one hook: `node "<shim>" <action>`, with forward slashes. Every
 * agent gets the same string in each of its command fields: P0 measured that Copilot and Codex run
 * hooks through PowerShell on Windows, and the string is valid in bash too. `homeHint` names what
 * moves the agent's folder, for the refusal message.
 */
export function hookCommand(shim: string, action: string, agent: string, homeHint: string): string {
  const path = shim.replace(/\\/g, "/");
  if (UNSAFE_HOOK_PATH.test(path)) {
    throw new Error(
      `refusing to register a ${agent} hook for ${shim}: the path contains a character a shell would read ` +
        `(one of " $ \` ! % '). Point ${homeHint} at a plainer path.`
    );
  }
  return `node "${path}" ${action}`;
}

/** Runs an installed shim's probe the way the agents find node: by name, on PATH. null: no node there. */
export function probeShim(shim: string): string | null {
  try {
    return execFileSync("node", [shim, "probe"], {
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return String((error as { stdout?: unknown }).stdout ?? "");
  }
}

/** True when a probe's answer says the shim loaded its adapter and every module under it. */
export function probeAnsweredOk(answer: string | null): boolean {
  try {
    return (JSON.parse(String(answer ?? "")) as { ok?: unknown } | null)?.ok === true;
  } catch {
    return false;
  }
}

/** The two calls the doctor makes into assets/shared/door.mjs. */
interface DoorModule {
  loadDoor(options: { env: NodeJS.ProcessEnv }): { mode: string; repos: string[]; source: string; file: string };
  decide(options: { cwd: string; env: NodeJS.ProcessEnv; door: unknown }): { route: string; slug: string; reason: string };
}

export interface DoorVerdict {
  /** "proofmem" or "skip": what the memory hooks do in a session started in that folder. */
  route: string;
  /** decide()'s own reason, e.g. "ai-portal is not in the pilot list (bnl)". */
  reason: string;
  /** "door.json", "bnl" (the BNL door's mode and repos), "default" or "invalid". */
  source: string;
  /** The door file that applies, or would. */
  file: string;
}

/**
 * The door's verdict for a folder, from the same door.mjs the memory hooks run (this package's copy,
 * which every hook target installs), with this process's environment and home folder.
 */
export async function doorVerdict(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<DoorVerdict> {
  const door = (await import(new URL("../assets/shared/door.mjs", import.meta.url).href)) as DoorModule;
  const loaded = door.loadDoor({ env });
  const { route, reason } = door.decide({ cwd: dir, env, door: loaded });
  return { route, reason, source: loaded.source, file: loaded.file };
}

/** The doctor's failure for a door file the hooks cannot read, which turns them off everywhere. */
export function invalidDoorFailure(file: string): string {
  const own = /(^|[\\/])door\.json$/i.test(file);
  return (
    `Door: ${file} is not a valid door, so the memory hooks add nothing in any repository; ` +
    (own
      ? 'fix it (for example {"version": 1, "mode": "all"}) or delete it to serve every repository'
      : "fix it; the BNL door's own hooks read it too, so do not delete it")
  );
}
