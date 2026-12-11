#!/usr/bin/env node
// codex-memory-hook.mjs: what Codex runs for each ProofMEM memory hook. It always prints one JSON
// object and exits 0, whatever fails below it, so a memory hook can never stop a session.
// 🔴 The file name is load-bearing: Caveau Harness's Codex adapter stands its own memory down when
// $CODEX_HOME/hooks.json registers a file of exactly this name (scripts/codex-hook.mjs,
// USER_MEMORY_HOOKS). Renamed, memory would arrive twice in harness repositories.
const NOTHING = '{"continue":true}';
let line = NOTHING;
process.on("uncaughtException", () => { process.exitCode = 0; });
process.on("unhandledRejection", () => { process.exitCode = 0; });
try {
  const { main } = await import("./codex-adapter.mjs");
  line = (await main(process.argv[2] ?? "")) || NOTHING;
} catch {
  line = NOTHING;
}
process.stdout.write(`${line}\n`);
process.exitCode = 0;
