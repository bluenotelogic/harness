// Test only, loaded with `node --import`: the CLI run by a test stands in for a person at an
// interactive terminal. stdin and stdout are marked as a TTY, so --egress-allowlist shows what it
// would add and reads the answer the test writes to stdin (src/terminal.ts). The CLI itself has no
// flag or environment variable that skips the question.
Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
