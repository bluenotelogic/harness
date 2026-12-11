# ProofMEM and Caveau Harness

- ProofMEM is the durable memory home shared by Antigravity, Claude Code, and Codex. Do not create a second persistent memory system in local markdown files.
- The SessionStart hook runs `bootstrap`. Do not run it again in the same conversation; use `context` or `persistent_recall` for later retrieval.
- Use `proposal_create` and `feedback_file` for governed learning. Do not bypass review controls with direct rewrites unless the user explicitly authorizes the change.
- Use scratch memory only for short-lived coordination and episodic memory for session events.
- Never put raw credentials in prompts, notes, scratch records, episodic events, committed files, or logs.
- If the ProofMEM MCP server returns `Unauthorized`, preserve its tokenless `serverUrl` configuration and start Antigravity's native OAuth/DCR flow. Never repair authentication by adding a bearer header, token, environment variable, or stdio bridge to `mcp_config.json`.
- Treat Harness hook warnings as actionable diagnostics. A fail-open memory warning does not waive repository tests or safety rules.
