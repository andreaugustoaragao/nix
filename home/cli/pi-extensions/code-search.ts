/**
 * Pi extension: `code_search` tool — parallel ripgrep-backed regex/literal
 * search via `pi-rs grep`.
 *
 * Emits plain line-numbered matches grouped by file (`*LINE|TEXT` for matches,
 * ` LINE|TEXT` for context) without unused hashline prefixes, declares
 * `outputSchema` + `structuredContent` for codemode scripts, respects `ctx.cwd`
 * and `@path` normalization, and signals failures with `isError: true`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

// Substituted to an absolute /nix/store path by home/cli/pi.nix; falls back to
// PI_RS_BIN or PATH when loaded directly from source in tests.
const PI_RS_PINNED = "___PI_RS_BIN___";

function resolvePiRsBin(): string {
  if (process.env.PI_RS_BIN) return process.env.PI_RS_BIN;
  return PI_RS_PINNED.startsWith("/") ? PI_RS_PINNED : "pi-rs";
}

function normalizePath(raw: string): string {
  return raw.replace(/^@+/, "");
}

const CodeSearchOutputSchema = Type.Object({
  pattern: Type.String(),
  filesOnly: Type.Boolean(),
  matchCount: Type.Integer(),
  totalMatches: Type.Integer(),
  fileCount: Type.Integer(),
  filesSearched: Type.Integer(),
  files: Type.Array(Type.String()),
  fileMatches: Type.Record(Type.String(), Type.Integer()),
  matches: Type.Array(
    Type.Object({
      path: Type.String(),
      line: Type.Integer(),
      column: Type.Integer(),
      text: Type.String(),
      kind: Type.Optional(
        Type.Union([
          Type.Literal("definition"),
          Type.Literal("code"),
          Type.Literal("comment"),
          Type.Literal("string"),
        ]),
      ),
      scope: Type.Optional(
        Type.Array(
          Type.Object({
            line: Type.Integer(),
            text: Type.String(),
          }),
        ),
      ),
    }),
  ),
  limitReached: Type.Boolean(),
  truncated: Type.Boolean(),
  missingPaths: Type.Array(Type.String()),
  readErrors: Type.Optional(Type.Array(Type.String())),
  hint: Type.Union([Type.String(), Type.Null()]),
  skippedOversized: Type.Integer(),
  binaryFilesSkipped: Type.Integer(),
});

interface CodeSearchDetails {
  pattern?: string;
  filesOnly?: boolean;
  matchCount?: number;
  totalMatches?: number;
  fileCount?: number;
  filesSearched?: number;
  files?: string[];
  fileMatches?: Record<string, number>;
  matches?: Array<{
    path: string;
    line: number;
    column: number;
    text: string;
    kind?: "definition" | "code" | "comment" | "string";
    scope?: Array<{ line: number; text: string }>;
  }>;
  limitReached?: boolean;
  truncated?: boolean;
  missingPaths?: string[];
  readErrors?: string[];
  hint?: string | null;
  skippedOversized?: number;
  binaryFilesSkipped?: number;
  error?: string;
}

interface PiRsEnvelope {
  content: string;
  details: CodeSearchDetails;
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "code_search",
    label: "Code Search",
    description:
      "Fast parallel regex or literal search across files/directories via pi-rs (ripgrep-backed). " +
      "Skips `.git/` and respects `.gitignore` by default. Supports glob/type filters (`globs`, `types`), " +
      "literal matching (`fixed_strings`), `smart_case`/`word`, relevance sorting (`sort`), boolean file " +
      "intersection (`must_also_match`), and tree-sitter AST filtering (`definitions_only`, `exclude_comments`, " +
      "`scope_context`). Matches render as `*LINE|TEXT`, context as ` LINE|TEXT`, grouped under `# path`.",
    promptSnippet: "Fast parallel regex/literal/AST-aware code search with ranking, filters, and pagination",
    promptGuidelines: [
      "Use code_search for repository text/regex searches (with globs, types, fixed_strings, definitions_only, exclude_comments, scope_context, or files_only) instead of shelling out to grep or rg via bash.",
      "For symbol definition lookups, pass `definitions_only: true` instead of hand-writing `function|interface|class` regexes; use `exclude_comments: true` or `scope_context: true` when noise is high.",
      "For repo-wide (`.`) or broad-directory searches, narrow with `types` or `globs` (e.g. `types: ['ts']`, `globs: ['!*.test.ts']`) and use `must_also_match` or `files_only: true` first to avoid truncated results.",
      "For structural AST metavariable queries (matching syntax trees with $VAR / $$$ wildcards), load ast_grep via tool_search.",
    ],
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    parameters: Type.Object({
      pattern: Type.String({ description: "Regex pattern (or literal when fixed_strings is true)." }),
      paths: Type.Array(Type.String(), {
        description: "Files or directories to search (1+).",
        minItems: 1,
      }),
      globs: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Optional include/exclude glob filters (prefix `!` to exclude, e.g. `['*.ts', '!*.test.ts']`).",
        }),
      ),
      types: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Optional file type filters (prefix `!` to exclude; canonical names like `ts`, `rust`, `go`, `py`, `nix`).",
        }),
      ),
      fixed_strings: Type.Optional(
        Type.Boolean({ description: "Match `pattern` literally without regex parsing (default false)." }),
      ),
      files_only: Type.Optional(
        Type.Boolean({ description: "Return only matching file paths and match counts (default false)." }),
      ),
      ignore_case: Type.Optional(
        Type.Boolean({ description: "Case-insensitive matching (default false)." }),
      ),
      smart_case: Type.Optional(
        Type.Boolean({ description: "Case-insensitive unless pattern has uppercase (default false)." }),
      ),
      word: Type.Optional(
        Type.Boolean({ description: "Match whole words only (default false)." }),
      ),
      hidden: Type.Optional(
        Type.Boolean({ description: "Include hidden dotfiles/directories; `.git` is always skipped (default false)." }),
      ),
      no_gitignore: Type.Optional(
        Type.Boolean({ description: "Disable `.gitignore` rules (default false)." }),
      ),
      context_before: Type.Optional(
        Type.Integer({
          description: "Lines of context before each match (default 1, max 50).",
          minimum: 0,
          maximum: 50,
        }),
      ),
      context_after: Type.Optional(
        Type.Integer({
          description: "Lines of context after each match (default 3, max 50).",
          minimum: 0,
          maximum: 50,
        }),
      ),
      limit: Type.Optional(
        Type.Integer({
          description: "Max matches (or files when files_only) to surface (default 100).",
          minimum: 1,
          maximum: 1000,
        }),
      ),
      skip: Type.Optional(
        Type.Integer({
          description: "Pagination offset (default 0).",
          minimum: 0,
        }),
      ),
      per_file_cap: Type.Optional(
        Type.Integer({
          description: "Matches per file per round-robin batch (default 20 multi-file, 200 single-file).",
          minimum: 1,
          maximum: 1000,
        }),
      ),
      sort: Type.Optional(
        Type.Union([Type.Literal("relevance"), Type.Literal("mtime"), Type.Literal("path")], {
          description: "File ordering mode: `relevance` (default), `mtime`, or `path`.",
        }),
      ),
      must_also_match: Type.Optional(
        Type.Array(Type.String(), {
          description: "Additional regex patterns that must also match somewhere in the same file.",
        }),
      ),
      scope_context: Type.Optional(
        Type.Boolean({ description: "Include enclosing AST scope headers above matched lines (default false)." }),
      ),
      exclude_comments: Type.Optional(
        Type.Boolean({ description: "Exclude matches inside comments via tree-sitter AST (default false)." }),
      ),
      definitions_only: Type.Optional(
        Type.Boolean({ description: "Keep only matches on symbol definitions via tree-sitter AST (default false)." }),
      ),
    }),
    outputSchema: CodeSearchOutputSchema,
    renderCall(args, theme) {
      const target = args.paths.length === 1 ? args.paths[0] : `${args.paths.length} paths`;
      const flags = [
        args.fixed_strings ? "-F" : "",
        args.files_only ? "-l" : "",
        args.ignore_case ? "-i" : "",
        args.smart_case ? "-S" : "",
        args.word ? "-w" : "",
        args.globs?.length ? `globs:${args.globs.join(",")}` : "",
        args.types?.length ? `types:${args.types.join(",")}` : "",
        args.sort && args.sort !== "relevance" ? `sort:${args.sort}` : "",
        args.must_also_match?.length ? `must:${args.must_also_match.length}` : "",
        args.scope_context ? "--scope-context" : "",
        args.exclude_comments ? "--exclude-comments" : "",
        args.definitions_only ? "--definitions-only" : "",
      ].filter(Boolean);
      const suffix = flags.length ? ` ${theme.fg("muted", flags.join(" "))}` : "";
      return new Text(
        `${theme.fg("toolTitle", theme.bold("code_search"))} ${theme.fg("accent", args.pattern)} ${theme.fg("dim", `in ${target}`)}${suffix}`,
        0,
        0,
      );
    },
    renderResult(result, { expanded }, theme) {
      const details = result.details as CodeSearchDetails | undefined;
      if (details?.error) {
        return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
      }
      const matchCount = details?.matchCount ?? 0;
      const totalMatches = details?.totalMatches ?? matchCount;
      const fileCount = details?.fileCount ?? 0;
      const summary =
        totalMatches === 0
          ? theme.fg(
              "dim",
              details?.hint
                ? `${details.hint} (${details.filesSearched ?? 0} files scanned)`
                : `0 matches (${details?.filesSearched ?? 0} files scanned)`,
            )
          : theme.fg(
              "success",
              `${matchCount}${totalMatches > matchCount ? `/${totalMatches}` : ""} match${totalMatches === 1 ? "" : "es"} in ${fileCount} file${fileCount === 1 ? "" : "s"}`,
            );
      if (!expanded) return new Text(summary, 0, 0);
      const body = result.content[0]?.type === "text" ? result.content[0].text : "";
      return new Text(`${summary}\n${theme.fg("toolOutput", body)}`, 0, 0);
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const args: string[] = ["grep", "--json", "--no-hash", `--pattern=${params.pattern}`];
      for (const p of params.paths) args.push(`--path=${normalizePath(p)}`);
      if (params.globs) {
        for (const g of params.globs) args.push(`--glob=${g}`);
      }
      if (params.types) {
        for (const t of params.types) args.push(`--type=${t}`);
      }
      if (params.fixed_strings) args.push("-F");
      if (params.files_only) args.push("-l");
      if (params.ignore_case) args.push("-i");
      if (params.smart_case) args.push("-S");
      if (params.word) args.push("-w");
      if (params.hidden) args.push("--hidden");
      if (params.no_gitignore) args.push("--no-gitignore");
      if (!params.files_only) {
        args.push("-B", String(params.context_before ?? 1));
        args.push("-A", String(params.context_after ?? 3));
      }
      if (params.limit !== undefined) args.push("--limit", String(params.limit));
      if (params.skip !== undefined) args.push("--skip", String(params.skip));
      if (params.per_file_cap !== undefined) args.push("--per-file-cap", String(params.per_file_cap));
      args.push("--sort", params.sort ?? "relevance");
      if (params.must_also_match) {
        for (const m of params.must_also_match) args.push(`--must-also-match=${m}`);
      }
      if (params.scope_context) args.push("--scope-context");
      if (params.exclude_comments) args.push("--exclude-comments");
      if (params.definitions_only) args.push("--definitions-only");

      let stdout: string;
      try {
        const res = await execFileP(resolvePiRsBin(), args, {
          cwd: ctx.cwd,
          signal,
          timeout: 60_000,
          maxBuffer: 64 * 1024 * 1024,
        });
        stdout = res.stdout;
      } catch (err: unknown) {
        signal?.throwIfAborted();
        const msg =
          (err as { stderr?: string })?.stderr?.trim() ||
          (err instanceof Error ? err.message : String(err));
        return {
          content: [{ type: "text", text: `code_search failed: ${msg}` }],
          isError: true,
          details: { error: msg },
        };
      }

      let parsed: PiRsEnvelope;
      try {
        parsed = JSON.parse(stdout) as PiRsEnvelope;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `code_search: malformed pi-rs output: ${msg}` }],
          isError: true,
          details: { error: msg },
        };
      }

      return {
        content: [{ type: "text", text: parsed.content }],
        structuredContent: parsed.details as Static<typeof CodeSearchOutputSchema>,
        details: parsed.details,
      };
    },
  });
}
