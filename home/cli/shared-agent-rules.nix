{
  core = ''
    Never estimate time, hours, effort, or duration. If asked, refuse and
    offer concrete scope instead (files touched, comparable prior work,
    decision points, unknowns).

    Never commit or push unless explicitly asked or authorized by an invoked workflow.
  '';

  codegraph = ''
    # CodeGraph

    When `.codegraph/` exists in the workspace root, use CodeGraph for
    architectural questions, multi-hop call flows, and blast-radius / impact
    analysis instead of chaining many search+read hops:
    - Main session: call `codegraph_explore` (via `mcp__codegraph` in
      `codemode` or `tool_search` for `codegraph_explore`).
    - Subagents (`--no-mcp`): run `codegraph explore "<query>"` via `bash`
      (plus `codegraph query` / `codegraph node` as needed).
    - Treat returned verbatim source as already read; if a staleness banner
      appears, `read` that file directly.
    - Keep `code_search` and `code_summary` as the default for targeted
      literal/regex lookups, live uncommitted edits, and unindexed repos.
  '';
}
