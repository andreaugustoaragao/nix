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
      text: Type.String(),
    }),
  ),
  limitReached: Type.Boolean(),
  truncated: Type.Boolean(),
  recoveryPath: Type.Union([Type.String(), Type.Null()]),
  missingPaths: Type.Array(Type.String()),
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
  matches?: Array<{ path: string; line: number; text: string }>;
  limitReached?: boolean;
  truncated?: boolean;
  recoveryPath?: string | null;
  missingPaths?: string[];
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
      "Skips `.git/` and respects `.gitignore` by default. Supports include/exclude globs (`globs`), " +
      "literal matching (`fixed_strings`), and compact filename-only counts (`files_only`). " +
      "Matches render as `*LINE|TEXT`, context as ` LINE|TEXT`, grouped under `# path`.",
    promptSnippet: "Fast parallel regex/literal code search with glob filters and pagination",
    promptGuidelines: [
      "Use code_search for repository text/regex searches (with globs, fixed_strings, or files_only) instead of shelling out to grep or rg via bash.",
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
      fixed_strings: Type.Optional(
        Type.Boolean({ description: "Match `pattern` literally without regex parsing (default false)." }),
      ),
      files_only: Type.Optional(
        Type.Boolean({ description: "Return only matching file paths and match counts (default false)." }),
      ),
      ignore_case: Type.Optional(
        Type.Boolean({ description: "Case-insensitive matching (default false)." }),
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
    }),
    outputSchema: CodeSearchOutputSchema,
    renderCall(args, theme) {
      const target = args.paths.length === 1 ? args.paths[0] : `${args.paths.length} paths`;
      const flags = [
        args.fixed_strings ? "-F" : "",
        args.files_only ? "-l" : "",
        args.globs?.length ? `globs:${args.globs.join(",")}` : "",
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
          ? theme.fg("dim", `0 matches (${details?.filesSearched ?? 0} files scanned)`)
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
      const args: string[] = ["grep", "--json", "--no-hash", "-e", params.pattern];
      for (const p of params.paths) args.push("-p", normalizePath(p));
      if (params.globs) {
        for (const g of params.globs) args.push("-g", g);
      }
      if (params.fixed_strings) args.push("-F");
      if (params.files_only) args.push("-l");
      if (params.ignore_case) args.push("-i");
      if (params.hidden) args.push("--hidden");
      if (params.no_gitignore) args.push("--no-gitignore");
      if (!params.files_only) {
        args.push("-B", String(params.context_before ?? 1));
        args.push("-A", String(params.context_after ?? 3));
      }
      if (params.limit !== undefined) args.push("--limit", String(params.limit));
      if (params.skip !== undefined) args.push("--skip", String(params.skip));
      if (params.per_file_cap !== undefined) args.push("--per-file-cap", String(params.per_file_cap));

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
        const msg = err instanceof Error ? err.message : String(err);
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
