// A stand-in for Gitea's `gt` in the installer tests. It answers `gt --version` and nothing else,
// and appends every call (its arguments, and whether gt's release check and extensions were turned
// off) to FAKE_GT_LOG, so a test proves the installer only ever asks gt for its version.
//
//   FAKE_GT_VERSION   the version to report (default 2.0.0); "graphite" answers like Graphite's
//                     CLI (a bare version number), "broken" exits 1
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_GT_LOG) {
  const call = {
    args,
    noUpdateNotifier: process.env.GITEA_CLI_NO_UPDATE_NOTIFIER ?? null,
    noExtensions: process.env.GITEA_CLI_NO_EXTENSIONS ?? null,
  };
  appendFileSync(process.env.FAKE_GT_LOG, `${JSON.stringify(call)}\n`);
}
if (args.length !== 1 || args[0] !== "--version") {
  process.stderr.write(`fake gt: refusing ${JSON.stringify(args)}; the installer may only run gt --version\n`);
  process.exit(2);
}
const version = process.env.FAKE_GT_VERSION ?? "2.0.0";
if (version === "broken") {
  process.stderr.write("fake gt: broken\n");
  process.exit(1);
}
if (version === "graphite") {
  process.stdout.write("1.4.3\n");
  process.exit(0);
}
process.stdout.write(`gt version ${version} (2026-11-18)\nhttps://gitea.com/gitea/cli/releases/tag/v${version}\nbuilt with go1.27.4\n`);
