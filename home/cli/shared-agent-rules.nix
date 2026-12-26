{
  core = ''
    Never estimate time, hours, effort, or duration. If asked, refuse and
    offer concrete scope instead (files touched, comparable prior work,
    decision points, unknowns).

    Never commit or push unless explicitly asked or authorized by an invoked workflow.
  '';

  codegraph = ''
    # CodeGraph

    When `.codegraph/` exists, use CodeGraph for architecture, multi-hop call flows, and impact analysis (`codegraph_explore` via `mcp__codegraph` / `tool_search` in main sessions; `codegraph explore "<query>"` via `bash` in `--no-mcp` subagents). Treat returned source as read unless flagged stale. Use `code_search`/`code_summary` for literal/regex lookups, uncommitted edits, and unindexed repos.
  '';
}
