#!/usr/bin/env node
// copilot-hook.mjs: what GitHub Copilot runs for each ProofMEM memory hook
// ($COPILOT_HOME/hooks/proofmem.json). A memory hook must never block or break a session, so
// whatever happens, this prints one JSON object and exits 0. That covers a missing or broken
// adapter too (the doctor's crash drill).
let line = "{}";
process.on("uncaughtException", () => { process.exitCode = 0; });
process.on("unhandledRejection", () => { process.exitCode = 0; });
try {
  const { main } = await import("./copilot-adapter.mjs");
  line = (await main(process.argv[2] ?? "")) || "{}";
} catch {
  line = "{}";
}
process.stdout.write(`${line}\n`);
process.exitCode = 0;
