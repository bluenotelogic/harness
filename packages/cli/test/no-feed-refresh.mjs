/**
 * Every test file that can run the egress guard imports this FIRST. The guard refreshes its signed IOC
 * feed from proofmem.com in a detached process when it runs; in a test that means real network traffic
 * and a race (the doctor's "IOC feed" line reads "ok" or "none yet" depending on who wins). The guard
 * honours EGRESS_GUARD_NO_FEED_REFRESH=1, and every child process the tests start inherits process.env.
 * Not a *.test.js file, so `node --test test/*.test.js` does not run it on its own.
 */
process.env.EGRESS_GUARD_NO_FEED_REFRESH = "1";
