#!/usr/bin/env node
// claude-memory-hook.mjs: what Claude Code runs for each ProofMEM memory hook (the proofmem-memory
// plugin). It always prints one JSON object and exits 0, whatever fails below it, so a memory hook can
// never stop a session or a prompt.
const NOTHING = "{}";
let line = NOTHING;
process.on("uncaughtException", () => { process.exitCode = 0; });
process.on("unhandledRejection", () => { process.exitCode = 0; });
try {
  const { main } = await import("./claude-adapter.mjs");
  line = (await main(process.argv[2] ?? "")) || NOTHING;
} catch {
  line = NOTHING;
}
process.stdout.write(`${line}\n`);
process.exitCode = 0;
