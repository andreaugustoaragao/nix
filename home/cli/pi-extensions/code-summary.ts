/**
 * Pi extension: `code_summary` tool — tree-sitter structural outline via
 * `pi-rs summary`.
 *
 * Emits plain line-numbered outlines (`LINE|TEXT`) with function bodies and
 * large literals collapsed to `...`, exposes `outputSchema` + `structuredContent`
 * for codemode scripts, respects `ctx.cwd` and `@path` normalization, and sets
 * `isError: true` on failure.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

const PI_RS_PINNED = "___PI_RS_BIN___";

function resolvePiRsBin(): string {
  if (process.env.PI_RS_BIN) return process.env.PI_RS_BIN;
  return PI_RS_PINNED.startsWith("/") ? PI_RS_PINNED : "pi-rs";
}

function normalizePath(raw: string): string {
  return raw.replace(/^@+/, "");
}

const CodeSummaryOutputSchema = Type.Object({
  path: Type.String(),
  language: Type.Union([Type.String(), Type.Null()]),
  parsed: Type.Boolean(),
  elided: Type.Boolean(),
  totalLines: Type.Integer(),
  elidedSpans: Type.Integer(),
  elidedLines: Type.Integer(),
  truncated: Type.Boolean(),
  recoveryPath: Type.Union([Type.String(), Type.Null()]),
});

interface CodeSummaryDetails {
  path?: string;
  language?: string | null;
  parsed?: boolean;
  elided?: boolean;
  totalLines?: number;
  elidedSpans?: number;
  elidedLines?: number;
  truncated?: boolean;
  recoveryPath?: string | null;
  error?: string;
}

interface PiRsEnvelope {
  content: string;
  details: CodeSummaryDetails;
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "code_summary",
    label: "Code Summary",
    description:
      "Tree-sitter structural summary of a source file. Returns the file's " +
      "outline (imports, signatures, top-level statements, type decls) with " +
      "function bodies and large literals elided as `...` (`LINE|TEXT` format). " +
      "Supports 50+ languages (Rust, TypeScript, Go, Python, Nix, etc.). " +
      "Use `read` with `offset`/`limit` for verbatim bodies.",
    promptSnippet: "Tree-sitter structural file outline (elides function bodies)",
    promptGuidelines: [
      "Use code_summary to inspect the outline of large unfamiliar source files before reading specific line ranges with read.",
    ],
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    parameters: Type.Object({
      path: Type.String({ description: "Path to the source file." }),
      lang: Type.Optional(
        Type.String({
          description:
            "Language alias override (e.g. 'rust', 'typescript', 'go'). " +
            "Inferred from the file extension when omitted.",
        }),
      ),
      min_body_lines: Type.Optional(
        Type.Integer({
          description: "Minimum total lines for a body/literal node before elision (default 4).",
          minimum: 2,
          maximum: 50,
        }),
      ),
      min_comment_lines: Type.Optional(
        Type.Integer({
          description: "Minimum total lines for a multiline comment before elision (default 6).",
          minimum: 4,
          maximum: 50,
        }),
      ),
      unfold_until_lines: Type.Optional(
        Type.Integer({
          description:
            "Reveal nested structure toward this visible-line target. Default 40; 0 keeps signatures only.",
          minimum: 0,
        }),
      ),
      unfold_limit_lines: Type.Optional(
        Type.Integer({
          description:
            "Unfold only while visible source lines stay within this limit. Defaults to twice the target.",
          minimum: 0,
        }),
      ),
    }),
    outputSchema: CodeSummaryOutputSchema,
    renderCall(args, theme) {
      const lang = args.lang ? ` ${theme.fg("muted", `[${args.lang}]`)}` : "";
      return new Text(
        `${theme.fg("toolTitle", theme.bold("code_summary"))} ${theme.fg("accent", args.path)}${lang}`,
        0,
        0,
      );
    },
    renderResult(result, { expanded }, theme) {
      const details = result.details as CodeSummaryDetails | undefined;
      if (details?.error) {
        return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
      }
      const total = details?.totalLines ?? 0;
      const elided = details?.elidedLines ?? 0;
      const lang = details?.language ?? "text";
      const summary = theme.fg(
        "success",
        `${lang} · ${total} lines${elided > 0 ? ` (${elided} elided)` : ""}`,
      );
      if (!expanded) return new Text(summary, 0, 0);
      const body = result.content[0]?.type === "text" ? result.content[0].text : "";
      return new Text(`${summary}\n${theme.fg("toolOutput", body)}`, 0, 0);
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const args: string[] = ["summary", "--json", "--no-hash", normalizePath(params.path)];
      if (params.lang) args.push("--lang", params.lang);
      if (params.min_body_lines !== undefined)
        args.push("--min-body-lines", String(params.min_body_lines));
      if (params.min_comment_lines !== undefined)
        args.push("--min-comment-lines", String(params.min_comment_lines));
      if (params.unfold_until_lines !== undefined)
        args.push("--unfold-until-lines", String(params.unfold_until_lines));
      if (params.unfold_limit_lines !== undefined)
        args.push("--unfold-limit-lines", String(params.unfold_limit_lines));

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
          content: [{ type: "text", text: `code_summary failed: ${msg}` }],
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
          content: [{ type: "text", text: `code_summary: malformed pi-rs output: ${msg}` }],
          isError: true,
          details: { error: msg },
        };
      }

      return {
        content: [{ type: "text", text: parsed.content }],
        structuredContent: parsed.details as Static<typeof CodeSummaryOutputSchema>,
        details: parsed.details,
      };
    },
  });
}
