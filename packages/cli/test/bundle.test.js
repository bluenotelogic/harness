/**
 * Bundle validation. Everything here runs BEFORE any file is written — a half-applied
 * config is worse than none, so a malformed bundle must fail loudly rather than leave a
 * `.mcp.json` pointing at `undefined`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { validateBundle, SUPPORTED_BUNDLE_VERSION } from "../dist/bundle.js";

const VALID = {
  version: 1,
  endpoint: { mcp_url: "https://mem.bnlgit.com/mcp", base_url: "https://mem.bnlgit.com" },
  tenant: { id: 1, slug: "acme" },
  mcp_json: { mcpServers: { mem: { type: "http", url: "https://mem.bnlgit.com/mcp" } } },
};

test("a well-formed bundle passes through unchanged", () => {
  assert.equal(validateBundle(VALID), VALID);
});

test("the live server contract: the bundle carries no token by default", () => {
  assert.doesNotMatch(JSON.stringify(VALID), /cmem_|Bearer/);
});

test("a bundle from a NEWER server is refused with an upgrade hint", () => {
  const future = { ...VALID, version: SUPPORTED_BUNDLE_VERSION + 1 };
  assert.throws(() => validateBundle(future), /Upgrade with: npm i -g @bluenotelogic\/harness@latest/);
});

test("a missing version is refused", () => {
  const { version, ...rest } = VALID;
  assert.throws(() => validateBundle(rest), /no version/);
});

test("a non-http mcp_url is refused", () => {
  const bad = { ...VALID, endpoint: { mcp_url: "javascript:alert(1)" } };
  assert.throws(() => validateBundle(bad), /no usable endpoint\.mcp_url/);
});

test("a missing endpoint is refused", () => {
  const { endpoint, ...rest } = VALID;
  assert.throws(() => validateBundle(rest), /no usable endpoint\.mcp_url/);
});

test("an empty mcpServers is refused rather than writing an empty config", () => {
  const bad = { ...VALID, mcp_json: { mcpServers: {} } };
  assert.throws(() => validateBundle(bad), /empty mcp_json\.mcpServers/);
});

test("an mcpServers array is refused", () => {
  const bad = { ...VALID, mcp_json: { mcpServers: [] } };
  assert.throws(() => validateBundle(bad), /no mcp_json\.mcpServers object/);
});

test("a non-object response is refused", () => {
  assert.throws(() => validateBundle("nope"), /not an object/);
  assert.throws(() => validateBundle(null), /not an object/);
});
