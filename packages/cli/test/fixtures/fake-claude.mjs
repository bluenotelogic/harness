#!/usr/bin/env node
// A stand-in for Claude Code's CLI in tests: it records its arguments, one JSON array per line, in
// $FAKE_CLAUDE_LOG, and does what `claude mcp add --scope user --transport http <name> <url>` does to
// Claude Code's config, so a doctor run afterwards sees the server.
//
// It refuses to write anywhere but under $FAKE_CLAUDE_WRITE_ROOT (a test's temp folder): a test that
// forgot to isolate CLAUDE_CONFIG_DIR must fail, never touch a developer's real ~/.claude.json.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const args = process.argv.slice(2);
if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify(args)}\n`);
if (process.env.FAKE_CLAUDE_EXIT) process.exit(Number(process.env.FAKE_CLAUDE_EXIT));

if (args[0] === "mcp" && args[1] === "add") {
  let scope = "local";
  let transport = "stdio";
  const positional = [];
  for (let i = 2; i < args.length; i += 1) {
    if (args[i] === "--scope" || args[i] === "-s") scope = args[++i];
    else if (args[i] === "--transport" || args[i] === "-t") transport = args[++i];
    else positional.push(args[i]);
  }
  const [name, url] = positional;
  const configDir = (process.env.CLAUDE_CONFIG_DIR ?? "").trim();
  const file = resolve(configDir ? join(configDir, ".claude.json") : join(homedir(), ".claude.json"));
  const root = resolve(process.env.FAKE_CLAUDE_WRITE_ROOT ?? "/nonexistent-root");
  if (!file.toLowerCase().startsWith(root.toLowerCase())) {
    console.error(`fake claude: refusing to write ${file}, outside FAKE_CLAUDE_WRITE_ROOT`);
    process.exit(4);
  }
  if (scope !== "user") {
    console.error("fake claude: this stand-in only does --scope user");
    process.exit(3);
  }
  const doc = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  doc.mcpServers ??= {};
  if (doc.mcpServers[name]) {
    console.error(`MCP server ${name} already exists in user config`);
    process.exit(1);
  }
  doc.mcpServers[name] = { type: transport, url };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`Added ${transport.toUpperCase()} MCP server ${name} with URL: ${url} to user config`);
}

// `claude plugin marketplace add <dir>`, `claude plugin install <plugin>@<marketplace>` and
// `claude plugin list --json`, as Claude Code 2.1.337 does them for a directory marketplace: both
// writes are idempotent, and a plugin from a directory marketplace is read in place from its folder
// (readFromFolder). The state lives in $CLAUDE_CONFIG_DIR/fake-plugins.json, which a test may edit
// (enabled: false) to stand for a plugin someone disabled.
if (args[0] === "plugin") {
  const configDir = resolve((process.env.CLAUDE_CONFIG_DIR ?? "").trim() || join(homedir(), ".claude"));
  const root = resolve(process.env.FAKE_CLAUDE_WRITE_ROOT ?? "/nonexistent-root");
  const file = join(configDir, "fake-plugins.json");
  if (!file.toLowerCase().startsWith(root.toLowerCase())) {
    console.error(`fake claude: refusing to write ${file}, outside FAKE_CLAUDE_WRITE_ROOT`);
    process.exit(4);
  }
  const state = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { marketplaces: {}, plugins: {} };
  const save = () => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  };
  const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
  if (args[1] === "marketplace" && args[2] === "add") {
    const dir = resolve(args[3]);
    const market = readJson(join(dir, ".claude-plugin", "marketplace.json"));
    state.marketplaces[market.name] = dir;
    save();
    console.log(`Successfully added marketplace: ${market.name}`);
  } else if (args[1] === "install") {
    const [plugin, marketName] = String(args[2]).split("@");
    const dir = state.marketplaces[marketName];
    if (!dir) {
      console.error(`Plugin "${args[2]}" not found: marketplace "${marketName}" is not added`);
      process.exit(1);
    }
    const entry = readJson(join(dir, ".claude-plugin", "marketplace.json")).plugins.find((p) => p.name === plugin);
    if (!entry) {
      console.error(`Plugin "${plugin}" not found in marketplace "${marketName}"`);
      process.exit(1);
    }
    state.plugins[args[2]] ??= { enabled: true };
    state.plugins[args[2]].folder = resolve(dir, entry.source);
    save();
    console.log(`Successfully installed plugin: ${args[2]} (scope: user)`);
  } else if (args[1] === "list" && args.includes("--json")) {
    const list = Object.entries(state.plugins).map(([id, p]) => ({
      id,
      version: readJson(join(p.folder, ".claude-plugin", "plugin.json")).version,
      scope: "user",
      enabled: p.enabled,
      readFromFolder: p.folder,
    }));
    console.log(JSON.stringify(list, null, 2));
  } else {
    console.error(`fake claude: unsupported plugin command: ${args.join(" ")}`);
    process.exit(2);
  }
}
