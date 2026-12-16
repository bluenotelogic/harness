/**
 * Asking a person before the egress allowlist grows (src/terminal.ts). A stand-in terminal records
 * what was asked, so these tests also show that nothing is asked where no one can answer.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { confirmAllowlistAddition, processTerminal } from "../dist/terminal.js";

function fakeTerminal(interactive, answer) {
  const asked = [];
  return {
    asked,
    interactive,
    ask: async (question) => {
      asked.push(question);
      return answer;
    },
  };
}

/** Run `fn` with console.log captured; resolves with its result and the printed lines. */
async function captureLog(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...parts) => lines.push(parts.join(" "));
  try {
    return { result: await fn(), lines };
  } finally {
    console.log = original;
  }
}

const ADD = ["git.acme.example/acme", "git.acme.example/tools"];
const FILE = "/home/someone/.claude/security/egress-allowlist.json";
const DRY = "the same command with --dry-run";

test("no terminal: refused without asking, and the refusal says how to see the list safely", async () => {
  const term = fakeTerminal(false, "yes");
  const { result, lines } = await captureLog(() => confirmAllowlistAddition(ADD, FILE, DRY, term));
  assert.deepEqual(term.asked, [], "nothing is asked where no one can answer");
  assert.deepEqual(lines, [], "and nothing is printed as if someone could");
  assert.match(result, /a person confirms it in a terminal/);
  assert.match(result, /no terminal to ask in .*nothing was changed/);
  assert.ok(result.endsWith(DRY));
});

test("a person who types yes: allowed, after seeing every entry and the file", async () => {
  for (const answer of ["yes", "YES", "  Yes  "]) {
    const term = fakeTerminal(true, answer);
    const { result, lines } = await captureLog(() => confirmAllowlistAddition(ADD, FILE, DRY, term));
    assert.equal(result, null, `answer ${JSON.stringify(answer)}`);
    assert.equal(term.asked.length, 1);
    assert.match(term.asked[0], /Type "yes" to add them/);
    const shown = lines.join("\n");
    for (const entry of ADD) assert.ok(shown.includes(entry), `${entry} is shown`);
    assert.ok(shown.includes(FILE), "the file is shown");
    assert.match(shown, /push code to:/);
  }
});

test("any other answer, or input that ends: refused", async () => {
  for (const answer of ["", "no", "y", "yes please", "ok", "yes\u200b"]) {
    const term = fakeTerminal(true, answer);
    const { result } = await captureLog(() => confirmAllowlistAddition(ADD, FILE, DRY, term));
    assert.match(String(result), /was not confirmed .*nothing was changed/, `answer ${JSON.stringify(answer)}`);
    assert.equal(term.asked.length, 1);
  }
});

test("processTerminal: interactive only when both stdin and stdout are a terminal", () => {
  const saved = [process.stdin, process.stdout].map((s) => Object.getOwnPropertyDescriptor(s, "isTTY"));
  const set = (stream, value) => Object.defineProperty(stream, "isTTY", { value, configurable: true });
  try {
    for (const [stdin, stdout, expected] of [[true, true, true], [true, undefined, false], [undefined, true, false], [undefined, undefined, false]]) {
      set(process.stdin, stdin);
      set(process.stdout, stdout);
      assert.equal(processTerminal().interactive, expected, `stdin ${stdin}, stdout ${stdout}`);
    }
  } finally {
    [process.stdin, process.stdout].forEach((s, i) => (saved[i] ? Object.defineProperty(s, "isTTY", saved[i]) : delete s.isTTY));
  }
});
