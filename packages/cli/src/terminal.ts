/**
 * Asking a person. Some changes widen where coding agents may send code: the egress allowlist
 * (`init --egress-allowlist`), and later a company trust list. The egress guard refuses an agent that
 * runs such a command; this is the second lock, for agents the guard does not watch and for a command
 * pasted from a page someone else wrote: the change needs a person at an interactive terminal who reads
 * what it adds and types "yes". No flag or environment variable skips it.
 */

import { createInterface } from "node:readline";

export interface Terminal {
  /** stdin and stdout are both a terminal a person can type in. */
  interactive: boolean;
  /** Print the question and read one line; "" when the input ends first. */
  ask(question: string): Promise<string>;
}

export function processTerminal(): Terminal {
  return {
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    ask: (question) =>
      new Promise((resolveAnswer) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
        let answered = false;
        rl.on("close", () => {
          if (!answered) resolveAnswer("");
        });
        rl.question(question, (answer) => {
          answered = true;
          rl.close();
          resolveAnswer(answer);
        });
      }),
  };
}

/**
 * Show the entries `--egress-allowlist` would add and ask the person to type "yes". Returns null when
 * they did, else why nothing may be written. `dryRun` is the command that shows the same list safely.
 */
export async function confirmAllowlistAddition(
  add: string[],
  file: string,
  dryRun: string,
  term: Terminal = processTerminal()
): Promise<string | null> {
  if (!term.interactive) {
    return (
      "--egress-allowlist decides where your coding agents may send code, so a person confirms it in a " +
      "terminal. This run has no terminal to ask in (an agent or a script started it), so nothing was " +
      `changed. Run it yourself in a terminal. To see what it would add without changing anything: ${dryRun}`
    );
  }
  console.log("");
  console.log("  --egress-allowlist would let coding agents on this machine push code to:");
  for (const entry of add) console.log(`    ${entry}`);
  console.log(`  It adds them to ${file}. Only add places you trust with your code.`);
  const answer = (await term.ask('  Type "yes" to add them: ')).trim().toLowerCase();
  return answer === "yes" ? null : "--egress-allowlist was not confirmed (the answer was not \"yes\"), so nothing was changed.";
}

/**
 * Show the lines `egress review --apply` would add and ask the person to type "yes". Returns null when
 * they did, else why nothing may be written. `readOnly` is the command that shows the same list safely.
 */
export async function confirmTrustAddition(
  add: { git: string[]; hosts: string[] },
  file: string,
  command: string,
  readOnly: string,
  term: Terminal = processTerminal()
): Promise<string | null> {
  if (!term.interactive) {
    return (
      `${command} decides where your coding agents may send code, so a person confirms it in a terminal. ` +
      "This run has no terminal to ask in (an agent or a script started it), so nothing was changed. " +
      `Run it yourself in a terminal. To see the same list without changing anything: ${readOnly}`
    );
  }
  console.log("");
  if (add.git.length) {
    console.log("  It would let coding agents on this machine push code to:");
    for (const entry of add.git) console.log(`    ${entry}`);
  }
  if (add.hosts.length) {
    console.log("  It would let coding agents on this machine send data (uploads, ssh, network connections) to:");
    for (const entry of add.hosts) console.log(`    ${entry}`);
  }
  console.log(`  It adds them to ${file}. Only add places you trust with your code.`);
  const answer = (await term.ask('  Type "yes" to add them: ')).trim().toLowerCase();
  return answer === "yes" ? null : `${command} was not confirmed (the answer was not "yes"), so nothing was changed.`;
}
