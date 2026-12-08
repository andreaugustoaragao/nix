{
  config,
  inputs,
  lib,
  pkgs,
  personalOnly,
  osConfig ? { },
  isServer ? false,
  isCloudAgent ? false,
  appearance,
  ...
}:

let
  # Single-binary Rust toolbox of high-performance, context-aware primitives
  # invoked by pi extensions. Subcommands: hash, grep, summary, html2md,
  # ast-grep, ast-edit. Vendored from oh-my-pi (MIT, Can Boluk) under
  # home/cli/pi-rs/ and evolved independently. Builds natively on
  # x86_64-linux, aarch64-linux, and aarch64-darwin.
  inherit (pkgs.stdenv.hostPlatform) isLinux;
  agents = pkgs.callPackage ../../pkgs/agent-binaries { };
  piRs = pkgs.callPackage ../../home/cli/pi-rs { };
  browserTask =
    if isLinux then
      pkgs.callPackage ../../pkgs/browser-task.nix {
        browser-task-unwrapped =
          inputs.browser-task.packages.${pkgs.stdenv.hostPlatform.system}.browser-task;
      }
    else
      null;
  piVim = pkgs.callPackage ../../pkgs/pi-vim.nix { };
  mcpNixosCaBundle = osConfig.security.pki.caBundle or "${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt";
  mcpNixos = pkgs.writeShellScriptBin "mcp-nixos" ''
    if [ "''${NIX_SSL_CERT_FILE+x}" != x ]; then
      export NIX_SSL_CERT_FILE=${lib.escapeShellArg (toString mcpNixosCaBundle)}
    fi
    exec ${lib.getExe pkgs.mcp-nixos} "$@"
  '';

  # Pi 1.5's strict theme schema; the setting selects light/dark in that order.
  gruvboxTheme =
    mode:
    let
      c = appearance.${mode};
    in
    {
      "$schema" = "https://pi.dev/schemas/theme.schema.json";
      name = "gruvbox-${mode}";
      appearance = mode;
      colors = {
        accent = c.yellow;
        border = c.overlay0;
        borderAccent = c.yellow;
        borderMuted = c.surface2;
        success = c.green;
        error = c.red;
        warning = c.peach;
        muted = c.subtext0;
        dim = c.overlay0;
        inherit (c) text;
        thinkingText = c.subtext0;
        selectedBg = c.surface1;
        userMessageBg = c.surface0;
        userMessageText = c.text;
        customMessageBg = c.mantle;
        customMessageText = c.text;
        customMessageLabel = c.mauve;
        toolPendingBg = c.mantle;
        toolSuccessBg = c.mantle;
        toolErrorBg = c.surface0;
        toolTitle = c.text;
        toolOutput = c.subtext1;
        mdHeading = c.yellow;
        mdLink = c.blue;
        mdLinkUrl = c.teal;
        mdCode = c.green;
        mdCodeBlock = c.text;
        mdCodeBlockBorder = c.surface2;
        mdQuote = c.subtext0;
        mdQuoteBorder = c.teal;
        mdHr = c.surface2;
        mdListBullet = c.peach;
        toolDiffAdded = c.green;
        toolDiffRemoved = c.red;
        toolDiffContext = c.subtext0;
        syntaxComment = c.overlay0;
        syntaxKeyword = c.red;
        syntaxFunction = c.green;
        syntaxVariable = c.text;
        syntaxString = c.green;
        syntaxNumber = c.mauve;
        syntaxType = c.yellow;
        syntaxOperator = c.teal;
        syntaxPunctuation = c.subtext1;
        thinkingOff = c.surface2;
        thinkingMinimal = c.overlay0;
        thinkingLow = c.blue;
        thinkingMedium = c.teal;
        thinkingHigh = c.yellow;
        thinkingXhigh = c.peach;
        bashMode = c.green;
      };
      export = {
        pageBg = c.base;
        cardBg = c.surface0;
        infoBg = c.mantle;
      };
    };

  # Directory-style pi extension that forks oh-my-pi's 78 site-specific
  # web_fetch handlers (arxiv, github, npm, pypi, crates.io, docs.rs, mdn,
  # stackoverflow, hackernews, wikipedia, …). Builds a deterministic
  # node_modules tree (linkedom) via buildNpmPackage. The compat layer
  # under ./pi-extensions/web-fetch/compat/ remaps the omp internal
  # surface onto local primitives, including spawning `pi-rs html2md` in
  # place of bundling turndown.
  webFetchOmpExtension = pkgs.callPackage ./pi-extensions/web-fetch { };

  # Directory-style pi extension that forks oh-my-pi's multi-provider
  # web_search chain. Active providers: Anthropic (api-key, restored
  # locally) + Tavily, Perplexity, Brave, Jina, Kimi, Z.AI, Kagi,
  # Synthetic, SearXNG. Gemini, Codex, Exa-MCP, and Parallel remain
  # disabled — they need pi-ai OAuth vendoring.
  webSearchOmpExtension = pkgs.callPackage ./pi-extensions/web-search { };

  # NOTE: The legacy single-file `web_search` (ddgr-backed) and
  # `web_fetch` (trafilatura-backed) extensions used to live here. They
  # were retired once the directory-style forks of oh-my-pi's versions
  # took over those canonical names: ddgr was reliably CAPTCHA-blocked
  # by DuckDuckGo, and the trafilatura path had intermittent
  # ECONNRESETs on github.com. Both omp versions handle those cases.

  # Pi extension: `context7` tool. Wraps the Context7 REST API to fetch
  # up-to-date, version-specific library documentation and code examples.
  #
  # Uses two endpoints:
  #   1. https://context7.com/api/v2/libs/search — search by name + query
  #   2. https://context7.com/api/v2/context     — get docs for a library
  #
  # API key is optional (read from CONTEXT7_API_KEY env var). Works
  # without it at lower rate limits.
  context7Extension = pkgs.writeText "context7.ts" ''
    /**
     * Pi extension: `context7` tool for library documentation lookup.
     *
     * Generated by home/cli/pi.nix. Do not edit the deployed file directly;
     * edit the Nix source and rebuild.
     *
     * Wraps the Context7 REST API (https://context7.com/api/v2).
     * API key is optional — falls back to rate-limited unauthenticated access.
     */
    import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
    import { Type } from "typebox";
    import { StringEnum } from "@earendil-works/pi-ai";

    const BASE_URL = "https://context7.com/api/v2";
    const DEFAULT_TIMEOUT_MS = 30000;

    const apiKey = process.env.CONTEXT7_API_KEY ?? "";
    const authHeader: Record<string, string> = apiKey ? { "Authorization": "Bearer " + apiKey } : {};

    interface SearchResult {
      id: string;
      title: string;
      description: string;
      branch: string;
      lastUpdateDate: string;
      state: string;
      totalTokens: number;
      totalSnippets: number;
      stars: number;
      trustScore: number;
      benchmarkScore: number;
      versions?: string[];
    }

    interface SearchResponse {
      results: SearchResult[];
      searchFilterApplied: boolean;
    }

    interface CodeSnippet {
      codeTitle: string;
      codeDescription: string;
      codeLanguage: string;
      codeTokens: number;
      codeId: string;
      pageTitle: string;
      codeList: Array<{
        language: string;
        code: string;
      }>;
    }

    interface InfoSnippet {
      pageId: string;
      breadcrumb: string;
      content: string;
      contentTokens: number;
    }

    interface ContextResponse {
      codeSnippets: CodeSnippet[];
      infoSnippets: InfoSnippet[];
    }

    async function context7Fetch<T>(
      path: string,
      signal: AbortSignal | undefined,
    ): Promise<T> {
      const url = BASE_URL + path;
      const res = await fetch(url, {
        headers: { ...authHeader, "Content-Type": "application/json" },
        signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(
          "Context7 API " + res.status + ": " + text.slice(0, 500),
        );
      }
      return res.json();
    }

    function formatSearchResults(res: SearchResponse): string {
      if (!res.results || res.results.length === 0) {
        return "No libraries found matching your query.";
      }
      const lines = res.results.slice(0, 10).map((r, i) => {
        const ver = r.versions && r.versions.length > 0
          ? " (" + r.versions.slice(0, 3).join(", ") + "...)"
          : "";
        return (
          (i + 1) + ". " + r.title + " (" + r.id + ")" + ver + "\n" +
          "   " + r.description + "\n" +
          "   stars: " + r.stars + "  trust: " + r.trustScore +
          "  snippets: " + r.totalSnippets
        );
      });
      return "Found " + res.results.length + " libraries:\n\n" + lines.join("\n\n");
    }

    function formatContextResponse(res: ContextResponse): string {
      const parts: string[] = [];

      if (res.infoSnippets && res.infoSnippets.length > 0) {
        const info = res.infoSnippets.slice(0, 10).map((s) => {
          const content = s.content.length > 2000
            ? s.content.slice(0, 2000) + "... (truncated)"
            : s.content;
          return "---\n" + s.breadcrumb + "\n\n" + content;
        });
        parts.push("## Information\n" + info.join("\n"));
      }

      if (res.codeSnippets && res.codeSnippets.length > 0) {
        const code = res.codeSnippets.map((s) => {
          const codeBlock = s.codeList.map((c) =>
            "```" + c.language + "\n" + c.code + "\n```"
          ).join("\n\n");
          return "## " + s.codeTitle + " (" + s.pageTitle + ")\n" +
            (s.codeDescription ? s.codeDescription + "\n\n" : "") +
            codeBlock +
            "\nSource: " + s.codeId;
        });
        parts.push("## Code Examples\n" + code.join("\n\n"));
      }

      if (parts.length === 0) {
        return "No documentation found for this query.";
      }

      return parts.join("\n\n") + "\n";
    }

    export default function (pi: ExtensionAPI) {
      pi.registerTool({
        name: "context7",
        label: "Context7 Documentation",
        description:
          "Fetch up-to-date, version-specific library documentation and " +
          "code examples from Context7. Solves the problem of AI assistants " +
          "relying on outdated training data by fetching real-time docs from " +
          "the source. Two-step workflow: first search for the library " +
          "(resolve-library-id), then query its documentation (query-docs). " +
          "Use even when you think you know the answer — training data may " +
          "not reflect recent changes.",
        parameters: Type.Object({
          tool: StringEnum(
            ["resolve-library-id", "query-docs"] as const,
            {
              description:
                'Tool to call: "resolve-library-id" (search) or "query-docs" (fetch docs).',
            },
          ),
          libraryName: Type.Optional(Type.String({
            description:
              "Library name to search (e.g. \"Next.js\", \"React\", \"Prisma\"). " +
              "Used with resolve-library-id. If omitted, `query` is used " +
              "as the library name and a relevance-only search runs.",
          })),
          query: Type.String({
            description:
              "Query for relevance ranking. For resolve-library-id: describe " +
              "what you want to do with the library (also doubles as the " +
              "library name when libraryName is omitted). For query-docs: " +
              "your specific question about the library.",
          }),
          libraryId: Type.Optional(Type.String({
            description:
              "Library ID from resolve-library-id results (e.g. " +
              '"/vercel/next.js"). Required for query-docs.',
          })),
          maxResults: Type.Optional(Type.Integer({
            description:
              "Maximum results to return (default 10).",
            minimum: 1,
            maximum: 50,
          })),
        }),
        async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
          const timeoutCtl = new AbortController();
          const timeoutId = setTimeout(
            () => timeoutCtl.abort(),
            DEFAULT_TIMEOUT_MS,
          );
          const combinedSignal = signal
            ? AbortSignal.any([signal, timeoutCtl.signal])
            : timeoutCtl.signal;

          try {
            if (params.tool === "resolve-library-id") {
              // Fall back to `query` as the library name when libraryName
              // is omitted — the most common model-side mistake is to skip
              // libraryName and put everything in query, since omp/Context7
              // documents this as a single search call.
              const libraryName = params.libraryName ?? params.query;
              if (!libraryName) {
                return {
                  content: [{
                    type: "text",
                    text: "Error: provide `libraryName` or `query` to search for. " +
                      "Example: libraryName='React', query='How to use useEffect'.",
                  }],
                  details: { tool: params.tool, error: "missing_library_name" },
                };
              }
              const maxResults = params.maxResults ?? 10;
              const path =
                "/libs/search?libraryName=" +
                encodeURIComponent(libraryName) +
                "&query=" +
                encodeURIComponent(params.query) +
                "&maxResults=" + maxResults;

              let data: SearchResponse;
              try {
                data = await context7Fetch<SearchResponse>(path, combinedSignal);
              } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                if (msg.includes("401") || msg.includes("403")) {
                  return {
                    content: [{
                      type: "text",
                      text: "Context7 API returned 401/403. The API may require " +
                        "a free API key. Set CONTEXT7_API_KEY in your environment " +
                        "(get one at https://context7.com/dashboard, it\'s free). " +
                        "\n\nError: " + msg,
                    }],
                    details: { tool: params.tool, error: "auth_required" },
                  };
                }
                return {
                  content: [{
                    type: "text",
                    text: "Context7 search failed: " + msg,
                  }],
                  details: { tool: params.tool, error: "api_error", message: msg },
                };
              }

              return {
                content: [{ type: "text", text: formatSearchResults(data) }],
                details: {
                  tool: "resolve-library-id",
                  libraryName,
                  query: params.query,
                  count: data.results?.length ?? 0,
                },
              };
            } else if (params.tool === "query-docs") {
              const libraryId = params.libraryId;
              if (!libraryId) {
                return {
                  content: [{
                    type: "text",
                    text: "Error: libraryId is required for query-docs. " +
                      "First use resolve-library-id to find the library, then " +
                      "pass its ID here. Example: libraryId='/vercel/next.js'.",
                  }],
                  details: { tool: params.tool, error: "missing_library_id" },
                };
              }
              const path =
                "/context?libraryId=" +
                encodeURIComponent(libraryId) +
                "&query=" +
                encodeURIComponent(params.query) +
                "&type=json";

              let data: ContextResponse;
              try {
                data = await context7Fetch<ContextResponse>(path, combinedSignal);
              } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                if (msg.includes("401") || msg.includes("403")) {
                  return {
                    content: [{
                      type: "text",
                      text: "Context7 API returned 401/403. The API may require " +
                        "a free API key. Set CONTEXT7_API_KEY in your environment " +
                        "(get one at https://context7.com/dashboard, it\'s free). " +
                        "\n\nError: " + msg,
                    }],
                    details: { tool: params.tool, error: "auth_required" },
                  };
                }
                return {
                  content: [{
                    type: "text",
                    text: "Context7 docs lookup failed: " + msg,
                  }],
                  details: { tool: params.tool, error: "api_error", message: msg },
                };
              }

              return {
                content: [{ type: "text", text: formatContextResponse(data) }],
                details: {
                  tool: "query-docs",
                  libraryId: libraryId,
                  query: params.query,
                  snippets: data.codeSnippets?.length ?? 0,
                  info: data.infoSnippets?.length ?? 0,
                },
              };
            } else {
              return {
                content: [{
                  type: "text",
                  text: "Unknown tool: " + params.tool,
                }],
                details: { tool: params.tool, error: "unknown_tool" },
              };
            }
          } finally {
            clearTimeout(timeoutId);
          }
        },
      });
    }
  '';

  # Pi extension: single `lsp` tool exposing 14 actions across LSP
  # (diagnostics, hover, definition / type_definition / implementation,
  # references, document & workspace symbols, code_actions, rename,
  # rename_file, status, reload, capabilities, raw request). Language
  # server binaries are substituted from Nix store paths at build time.
  lspExtension = pkgs.writeText "lsp.ts" (
    builtins.replaceStrings
      [ "___GOLANG_LSP___" "___TS_LSP___" "___RUST_ANALYZER___" "___NIX_LSP___" ]
      [
        "${pkgs.gopls}/bin/gopls"
        "${pkgs.typescript-language-server}/bin/typescript-language-server"
        "${pkgs.rust-analyzer}/bin/rust-analyzer"
        "${pkgs.nil}/bin/nil"
      ]
      (builtins.readFile ./lsp-extension.ts)
  );

  # Pi extension: `ast_grep` tool. Backed by `pi-rs ast-grep` (in-tree
  # tree-sitter via the pi-ast crate). Replaces the previous wrapper
  # around the standalone `sg` binary; gives meta-variable capture,
  # parse-error collection, and pagination matching omp's surface.
  astGrepExtension = pkgs.writeText "ast-grep.ts" (
    builtins.replaceStrings [ "___PI_RS_BIN___" ] [ "${piRs}/bin/pi-rs" ] (
      builtins.readFile ./ast-grep-extension.ts
    )
  );

  # Pi extension: `ast_edit` tool. Backed by `pi-rs ast-edit`. Previews
  # rewrites by default; writes to disk when called with `apply: true`.
  astEditExtension = pkgs.writeText "ast-edit.ts" (
    builtins.replaceStrings [ "___PI_RS_BIN___" ] [ "${piRs}/bin/pi-rs" ] (
      builtins.readFile ./ast-edit-extension.ts
    )
  );

  # Pi extension: bash-command rewrite hook for pi-rs token compression.
  # Sits on the `tool_call` event; for every Bash tool invocation, calls
  # `pi-rs rewrite` and mutates `event.input.command` if a rule fires.
  # Mirror of the per-agent shims for cursor/codex — same binary
  # contract, single source of truth in rewrite/rules.rs.
  #
  # The template lives in the source tree and is also copied verbatim
  # into the pi-rs derivation's share/ output for the documentation
  # surface — we read directly from the source path here to avoid an
  # import-from-derivation that would force pi-rs to build during eval
  # (which breaks cross-arch `nix flake check`).
  piRsRewriteExtension = pkgs.writeText "pi-rs-rewrite.ts" (
    builtins.replaceStrings [ "___PI_RS_BIN___" ] [ "${piRs}/bin/pi-rs" ] (
      builtins.readFile ../../home/cli/pi-rs/agent-hooks/pi-rewrite-extension.ts
    )
  );

  browserMcpTemplate = pkgs.writeText "browser-mcp-template.ts" ''
    import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
    import { Type } from "typebox";
    import { type ChildProcessWithoutNullStreams } from "node:child_process";
    import { SessionCleanupTracker, spawnManagedGroup, raceSignal, combinedSignal, throwIfAborted } from "./lib/lifecycle.ts";
    import { Buffer } from "node:buffer";
    import { StringDecoder } from "node:string_decoder";

    export const DEV_BROWSER_SCHEMA = __DEV_BROWSER_SCHEMA__;
    export const BROWSER_TASK_SCHEMA = __BROWSER_TASK_SCHEMA__;
    const BROWSER_TASK = "${lib.getExe browserTask}";
    const MAX_FRAME = 12 * 1024 * 1024;
    const MAX_RESULT = 100000;
    type RpcReply = { id: number; result?: unknown; error?: unknown };
    type Details = { task: string; page: string; error?: string };
    type Pending = { resolve: (reply: RpcReply) => void; reject: (error: Error) => void };

    function isRecord(value: unknown): value is Record<string, unknown> {
      return typeof value === "object" && value !== null && !Array.isArray(value);
    }

    function isRpcReply(value: unknown): value is RpcReply {
      return isRecord(value) && typeof value.id === "number";
    }


    export class BrowserMcp {
      private group: ReturnType<typeof spawnManagedGroup>;
      private sessionSignal: AbortSignal;
      private child: ChildProcessWithoutNullStreams;
      private pending = new Map<number, Pending>();
      private nextId = 3;
      private buffer = "";
      private decoder = new StringDecoder("utf8");
      private stderr = "";
      private closed = false;
      readonly ready: Promise<Record<string, unknown>>;

      get stopped(): boolean { return this.closed; }

      constructor(sessionSignal: AbortSignal) {
        throwIfAborted(sessionSignal);
        this.sessionSignal = sessionSignal;
        this.group = spawnManagedGroup("browser-mcp", "browser-task", BROWSER_TASK, ["mcp"]);
        this.child = this.group.child;
        this.child.stdout.on("data", (data: Buffer) => this.onData(data));
        this.child.stdin.on("error", (error: Error) => this.fail(error));
        this.child.stderr.on("data", (data: Buffer) => {
          this.stderr = (this.stderr + data.toString("utf8")).slice(-2000);
        });
        this.child.on("error", (error: Error) => this.fail(error));
        this.child.on("close", (code) => {
          this.fail(new Error("browser-task mcp exited " + code + ": " + this.stderr));
        });
        this.ready = this.request("initialize", {
          protocolVersion: "2024-11-05", capabilities: {},
          clientInfo: { name: "pi-browser-task", version: "1" },
        }, 1, 10000, sessionSignal).then(async (init) => {
          if (init.error || !isRecord(init.result)) throw new Error("browser-task initialize failed");
          this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
          const reply = await this.request("tools/list", {}, 2, 10000, sessionSignal);
          if (reply.error) throw new Error("browser-task tools/list failed");
          const result = isRecord(reply.result) ? reply.result : {};
          const tools = Array.isArray(result.tools) ? result.tools : [];
          const browser = tools.find((item: unknown) => isRecord(item) && item.name === "dev_browser");
          if (!isRecord(browser) || !isRecord(browser.inputSchema)) {
            throw new Error("browser-task tools/list has no dev_browser schema");
          }
          return browser.inputSchema;
        });
      }

      private send(frame: Record<string, unknown>): void {
        if (this.closed) throw new Error("browser-task mcp is closed");
        this.child.stdin.write(JSON.stringify(frame) + "\n");
      }

      private onData(data: Buffer): void {
        this.buffer += this.decoder.write(data);
        let end: number;
        while ((end = this.buffer.indexOf("\n")) !== -1) {
          const line = this.buffer.slice(0, end);
          this.buffer = this.buffer.slice(end + 1);
          if (Buffer.byteLength(line, "utf8") > MAX_FRAME) {
            this.fail(new Error("browser-task mcp response exceeded limit"));
            void this.shutdown();
            return;
          }
          if (!line.trim()) continue;
          let value: unknown;
          try { value = JSON.parse(line); }
          catch { this.fail(new Error("invalid browser-task mcp response")); void this.shutdown(); return; }
          if (!isRpcReply(value)) continue;
          const pending = this.pending.get(value.id);
          if (!pending) continue;
          this.pending.delete(value.id);
          pending.resolve(value);
        }
        if (Buffer.byteLength(this.buffer, "utf8") > MAX_FRAME) {
          this.fail(new Error("browser-task mcp response exceeded limit"));
          void this.shutdown();
        }
      }

      private fail(error: Error): void {
        if (this.closed) return;
        this.closed = true;
        for (const pending of this.pending.values()) pending.reject(error);
        this.pending.clear();
      }

      private request(
        method: string, params: Record<string, unknown>, id: number, timeoutMs: number,
        signal?: AbortSignal,
      ): Promise<RpcReply> {
        return new Promise((resolve, reject) => {
          let settled = false;
          const finish = (error?: Error, reply?: RpcReply) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            this.pending.delete(id);
            if (error) reject(error);
            else if (reply) resolve(reply);
          };
          const cancel = (reason: string) => {
            try {
              this.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason } });
            } catch {}
            finish(new Error(reason));
          };
          const abort = () => cancel("browser action cancelled");
          const timer = setTimeout(() => cancel("browser action timed out"), timeoutMs);
          this.pending.set(id, {
            resolve: (reply) => finish(undefined, reply),
            reject: (error) => finish(error),
          });
          signal?.addEventListener("abort", abort, { once: true });
          if (signal?.aborted) { abort(); return; }
          try { this.send({ jsonrpc: "2.0", id, method, params }); }
          catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
        });
      }

      async callTool(
        name: "dev_browser" | "browser_task",
        args: Record<string, unknown>,
        timeout: number,
        signal?: AbortSignal,
      ): Promise<{ text: string; images: Array<{ type: "image"; data: string; mimeType: string }> }> {
        const callSignal = combinedSignal(this.sessionSignal, signal);
        await raceSignal(this.ready, callSignal);
        throwIfAborted(callSignal);
        const id = this.nextId++;
        const reply = await this.request("tools/call", { name, arguments: args }, id, (timeout + 5) * 1000, callSignal);
        if (reply.error) throw new Error(isRecord(reply.error) && typeof reply.error.message === "string" ? reply.error.message : "browser-task mcp error");
        const result = isRecord(reply.result) ? reply.result : {};
        const content = Array.isArray(result.content) ? result.content : [];
        const text = content
          .filter((item: unknown): item is { type: "text"; text: string } =>
            isRecord(item) && item.type === "text" && typeof item.text === "string")
          .map((item) => item.text)
          .join("\n");
        const images = content
          .filter((item: unknown): item is { type: "image"; data: string; mimeType: string } =>
            isRecord(item) && item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string")
          .map((item) => ({ type: "image" as const, data: item.data, mimeType: item.mimeType }));
        if (result.isError === true) throw new Error(text || "browser action failed");
        return {
          text: text.slice(0, MAX_RESULT) + (text.length > MAX_RESULT ? "\n[output truncated]" : ""),
          images,
        };
      }

      async action(args: Record<string, unknown>, timeout: number, signal?: AbortSignal): Promise<string> {
        return (await this.callTool("dev_browser", args, timeout, signal)).text;
      }

      shutdown() {
        this.fail(new Error("Pi session ended"));
        return this.group.shutdown();
      }

    }

    export default function (pi: ExtensionAPI) {
      let client: BrowserMcp | undefined;
      let sessionCtl = new AbortController();
      let tracker = new SessionCleanupTracker("browser-mcp");
      const activeRuns = new Set<Promise<unknown>>();
      let sessionId = "unstarted";
      pi.on("session_start", (_event, ctx) => {
        sessionCtl = new AbortController(); tracker = new SessionCleanupTracker("browser-mcp");
        sessionId = ctx.sessionManager.getSessionId();
      });
      pi.on("session_shutdown", async event => {
        sessionCtl.abort(); const c = client; client = undefined;
        await tracker.runSessionShutdown({ reason: event.reason, sessionId,
          activeCleanups: c ? [c.shutdown()] : [], drainPromises: [...activeRuns] });
      });
      const getClient = () => {
        throwIfAborted(sessionCtl.signal);
        if (client?.stopped) { tracker.trackRetiring(client.shutdown()); client = undefined; }
        if (!client) {
          const c = new BrowserMcp(sessionCtl.signal); client = c;
          c.ready.catch(() => {
            if (client === c) client = undefined;
            tracker.trackRetiring(c.shutdown());
          });
        }
        return client;
      };
      const schema: unknown = JSON.parse(DEV_BROWSER_SCHEMA);
      if (!isRecord(schema)) throw new Error("Invalid browser-task schema");
      const lifecycleSchema: unknown = JSON.parse(BROWSER_TASK_SCHEMA);
      if (!isRecord(lifecycleSchema)) throw new Error("Invalid browser_task lifecycle schema");
      pi.registerTool({
        name: "dev_browser",
        label: "Browser action",
        description: "Run one typed action or batch on an owned browser-task page. Supports compact/interactive/diff snapshots with short @e1 refs, batch macros, type/focus/select/hover/drag, rich waits, upload, download, and inline webp/jpeg/png screenshots.",
        parameters: Type.Unsafe<{ task: string; action: Record<string, unknown>; page?: string; timeout?: number }>(schema),
        async execute(_toolCallId, params, signal): Promise<AgentToolResult<Details>> {
          const page = params.page ?? "main";
          try {
            const callSignal = combinedSignal(sessionCtl.signal, signal);
            throwIfAborted(callSignal);
            const run = getClient().callTool("dev_browser", {
              task: params.task, action: params.action, page, timeout: params.timeout ?? 30,
            }, params.timeout ?? 30, callSignal);
            activeRuns.add(run);
            run.then(() => activeRuns.delete(run), () => activeRuns.delete(run));
            const result = await run;
            const content: AgentToolResult<Details>["content"] = [{ type: "text", text: result.text }, ...result.images];
            return { content, details: { task: params.task, page } };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { content: [{ type: "text", text: "browser action failed: " + message }], details: { task: params.task, page, error: message }, isError: true };
          }
        },
      });
      pi.registerTool({
        name: "browser_task",
        label: "Browser task lifecycle",
        description: "Manage browser-task lifecycle (start, open, info, list, keep, resume, finish, show, assist) on isolated accounts/development profiles.",
        parameters: Type.Unsafe<Record<string, unknown>>(lifecycleSchema),
        async execute(_toolCallId, params, signal): Promise<AgentToolResult<Details>> {
          const task = typeof params.task === "string" ? params.task : "";
          const page = typeof params.page === "string" ? params.page : "main";
          try {
            const callSignal = combinedSignal(sessionCtl.signal, signal);
            throwIfAborted(callSignal);
            const run = getClient().callTool("browser_task", params, 35, callSignal);
            activeRuns.add(run);
            run.then(() => activeRuns.delete(run), () => activeRuns.delete(run));
            const result = await run;
            return { content: [{ type: "text", text: result.text }], details: { task, page } };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { content: [{ type: "text", text: "browser lifecycle failed: " + message }], details: { task, page, error: message }, isError: true };
          }
        },
      });
    }
  '';
  piManagedTsconfig = pkgs.writeText "pi-managed-tsconfig.json" (
    builtins.toJSON (
      lib.recursiveUpdate (builtins.fromJSON (builtins.readFile ./tsconfig.json)) {
        files = [
          "lsp.ts"
          "mcp-nixos.ts"
          "context7.ts"
          "ast-grep.ts"
          "ast-edit.ts"
          "pi-rs-rewrite.ts"
          "codemode-ui.ts"
          "lib/lifecycle.ts"
        ]
        ++ lib.optionals config.my.agentHarness.piMinimalUi.enable [ "minimal-ui.ts" ]
        ++ lib.optionals isLinux [ "browser-mcp.ts" ];
        compilerOptions = {
          paths = {
            "typebox/value" = [ "${agents.pi}/lib/node_modules/typebox/build/value/index.d.mts" ];
            "*" = [ "${agents.pi}/lib/node_modules/*" ];
          };
          typeRoots = [ "${agents.pi}/lib/node_modules/@types" ];
        };
      }
    )
  );
  piManagedExtensions =
    pkgs.runCommand "pi-managed-extensions"
      {
        nativeBuildInputs = [ pkgs.python3 ];
      }
      ''
        mkdir -p "$out/lib"
        cp ${piManagedTsconfig} "$out/tsconfig.json"
        cp ${./pi-extensions/lib/lifecycle.ts} "$out/lib/lifecycle.ts"
        cp ${./pi-extensions/lib/tool-frame.ts} "$out/lib/tool-frame.ts"
        cp ${./pi-extensions/mcp-nixos.ts} "$out/mcp-nixos.ts"
        cp ${context7Extension} "$out/context7.ts"
        substitute ${./pi-extensions/codemode-ui.ts} "$out/codemode-ui.ts" \
          --replace-fail __PI_PRETTIER_MODULE__ "${pkgs.prettier}/lib/node_modules/prettier/index.mjs"
        cp ${./pi-extensions/minimal-ui.ts} "$out/minimal-ui.ts"
        cp ${astGrepExtension} "$out/ast-grep.ts"
        cp ${astEditExtension} "$out/ast-edit.ts"
        cp ${piRsRewriteExtension} "$out/pi-rs-rewrite.ts"
        cp ${lspExtension} "$out/lsp.ts"
        substituteInPlace "$out/lsp.ts" --replace-fail '"./pi-extensions/lib/lifecycle.ts"' '"./lib/lifecycle.ts"'
        ${lib.optionalString isLinux ''
          ${lib.getExe browserTask} schema > schema.json
          ${lib.getExe browserTask} schema --tool browser_task > lifecycle-schema.json
          python3 - ${browserMcpTemplate} schema.json lifecycle-schema.json "$out/browser-mcp.ts" <<'PYTHON'
          import json, pathlib, sys
          template = pathlib.Path(sys.argv[1]).read_text()
          schema = pathlib.Path(sys.argv[2]).read_text().strip()
          lifecycle_schema = pathlib.Path(sys.argv[3]).read_text().strip()
          assert template.count("__DEV_BROWSER_SCHEMA__") == 1
          assert template.count("__BROWSER_TASK_SCHEMA__") == 1
          rendered = template.replace("__DEV_BROWSER_SCHEMA__", json.dumps(schema)).replace("__BROWSER_TASK_SCHEMA__", json.dumps(lifecycle_schema))
          pathlib.Path(sys.argv[4]).write_text(rendered)
          PYTHON
        ''}
      '';
in
{
  options.my.agentHarness.piManagedExtensions = lib.mkOption {
    type = lib.types.package;
    readOnly = true;
    description = "Co-located immutable Pi extensions and lifecycle helper.";
  };

  options.my.agentHarness.piMinimalUi.enable =
    lib.mkEnableOption "the minimal-ui Pi extension (compact tool tables and terse final answers)"
    // {
      default = true;
    };
  config = {
    my.agentHarness.piManagedExtensions = piManagedExtensions;

    # Suppress the "Update Available" notice pi prints at startup. Pi checks
    # https://pi.dev/api/latest-version on launch; PI_SKIP_VERSION_CHECK makes
    # checkForNewPiVersion() a no-op (see pi-coding-agent dist/utils/version-
    # check.js). Updates still happen manually via `pi update` / Nix rebuilds.
    home.sessionVariables.PI_SKIP_VERSION_CHECK = "1";

    # Pi auto-discovers single-file extensions in this directory.
    # See: ~/.npm-global/lib/node_modules/@earendil-works/pi-coding-agent/README.md
    # (Customization → Extensions).
    # Install pi-rs into the user environment so the TS extensions can
    # spawn `pi-rs <subcommand>` without baking a per-host store path. Same
    # binary, three triples (x86_64-linux, aarch64-linux, aarch64-darwin).
    # piRs backs the code-* extensions; mcp-nixos is spawned per call by
    # the `nixos` bridge extension.
    home.packages = [
      piRs
      (lib.hiPrio mcpNixos)
    ]
    ++ lib.optionals isLinux [ browserTask ];

    home.file.".pi/agent/themes/gruvbox-dark.json" = lib.mkIf appearance.isGruvbox {
      text = builtins.toJSON (gruvboxTheme "dark");
    };
    home.file.".pi/agent/themes/gruvbox-light.json" = lib.mkIf appearance.isGruvbox {
      text = builtins.toJSON (gruvboxTheme "light");
    };

    # Pi has no built-in vim mode; @burneikis/pi-vim replaces the composer
    # with a vim-modal editor. Load the same immutable package on every host.
    # Pi already runs tools without approvals; trust
    # project resources by default as requested for unattended workers.
    # quietStartup keeps launches clean: no changelog/"what's new" banner
    # and no extension/MCP/package listing (--verbose overrides per run).
    home.activation.piVimMode = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      target="${config.home.homeDirectory}/.pi/agent/settings.json"
      mkdir -p "$(dirname "$target")"
      pkg="${piVim}/share/pi-vim"
      if [[ -f "$target" ]]; then
        existing="$(cat "$target")"
      else
        existing='{}'
      fi
      printf '%s' "$existing" \
        | ${pkgs.jq}/bin/jq --arg pkg "$pkg" '
            def managed_vim:
              (if type == "string" then . else (.source // "") end) as $source
              | ($source == "npm:@burneikis/pi-vim"
                 or ($source | startswith("npm:@burneikis/pi-vim@"))
                 or ($source | test("^/nix/store/[a-z0-9]{32}-pi-vim-[^/]+/share/pi-vim$")));
            .packages = ([ (.packages // [])[] | select(managed_vim | not) ] + [$pkg] | unique)
            | .defaultProjectTrust = "always"
            | .quietStartup = true
            ${lib.optionalString appearance.isGruvbox ''| .theme = "gruvbox-light/gruvbox-dark"''}
          ' \
        > "$target.tmp"
      mv "$target.tmp" "$target"
      chmod 0600 "$target"
    '';

    home.file.".pi/agent/extensions/context7.ts".source = "${piManagedExtensions}/context7.ts";
    home.file.".pi/agent/extensions/codemode-ui.ts".source = "${piManagedExtensions}/codemode-ui.ts";
    home.file.".pi/agent/extensions/minimal-ui.ts" =
      lib.mkIf config.my.agentHarness.piMinimalUi.enable
        {
          source = "${piManagedExtensions}/minimal-ui.ts";
        };
    home.file.".pi/agent/extensions/lsp.ts".source = "${piManagedExtensions}/lsp.ts";
    home.file.".pi/agent/extensions/ast-grep.ts".source = "${piManagedExtensions}/ast-grep.ts";
    home.file.".pi/agent/extensions/ast-edit.ts".source = "${piManagedExtensions}/ast-edit.ts";
    home.file.".pi/agent/extensions/browser-mcp.ts" = lib.mkIf isLinux {
      source = "${piManagedExtensions}/browser-mcp.ts";
    };
    home.file.".pi/agent/extensions/lib/lifecycle.ts".source =
      "${piManagedExtensions}/lib/lifecycle.ts";
    home.file.".pi/agent/extensions/lib/tool-frame.ts".source =
      "${piManagedExtensions}/lib/tool-frame.ts";
    home.file.".pi/agent/node_modules".source = "${agents.pi}/lib/node_modules";
    home.file.".pi/agent/extensions/tsconfig.json".text = builtins.toJSON (
      lib.recursiveUpdate (builtins.fromJSON (builtins.readFile ./tsconfig.json)) {
        files = [
          "lsp.ts"
          "mcp-nixos.ts"
          "context7.ts"
          "ast-grep.ts"
          "ast-edit.ts"
          "pi-rs-rewrite.ts"
          "codemode-ui.ts"
          "lib/lifecycle.ts"
        ]
        ++ lib.optionals config.my.agentHarness.piMinimalUi.enable [ "minimal-ui.ts" ]
        ++ lib.optionals isLinux [ "browser-mcp.ts" ];
        compilerOptions = {
          baseUrl = "${agents.pi}/lib/node_modules";
          typeRoots = [ "${agents.pi}/lib/node_modules/@types" ];
        };
      }
    );
    # User-facing task lifecycle UI; uses the managed browser-task CLI above.
    home.file.".pi/agent/extensions/browser-companion" = lib.mkIf isLinux {
      source = ./pi-extensions/browser-companion;
    };
    # Opt-in Nexo-RACE-inspired context masking mode (`--race` / `/race`).
    home.file.".pi/agent/extensions/race".source = ./pi-extensions/race;
    home.file.".pi/agent/extensions/pi-rs-rewrite.ts".source =
      "${piManagedExtensions}/pi-rs-rewrite.ts";

    # pi-rs-backed primitives. These are thin TS shells that spawn the
    # `pi-rs <subcommand>` binary installed via `home.packages` above.
    home.file.".pi/agent/extensions/code-search.ts".source = ./pi-extensions/code-search.ts;
    home.file.".pi/agent/extensions/code-summary.ts".source = ./pi-extensions/code-summary.ts;
    home.file.".pi/agent/extensions/code-hash.ts".source = ./pi-extensions/code-hash.ts;

    # Footer status-bar throughput metric: live ~tok/s estimate while the
    # assistant streams, replaced by the exact usage.output rate on completion.
    home.file.".pi/agent/extensions/throughput.ts".source = ./pi-extensions/throughput.ts;
    home.file.".pi/agent/extensions/usage-footer.ts".source = ./pi-extensions/usage-footer.ts;
    home.file.".pi/agent/extensions/work-plan".source = ./pi-extensions/work-plan;

    # One-shot NixOS bridge supplements Pi native MCP. This tool spawns
    # the mcp-nixos server (home.packages) over stdio per call.
    home.file.".pi/agent/extensions/mcp-nixos.ts".source = "${piManagedExtensions}/mcp-nixos.ts";

    # Directory-style `web_fetch` and `web_search` extensions, both forked
    # from oh-my-pi. They register the canonical tool names; the older
    # single-file ddgr+trafilatura versions were retired in favor of these.
    home.file.".pi/agent/extensions/web-fetch".source = webFetchOmpExtension;
    home.file.".pi/agent/extensions/web-search".source = webSearchOmpExtension;

    # Master cycle list for Ctrl+P / Shift+Ctrl+P. Seeded into
    # ~/.pi/agent/settings.json -> enabledModels by
    # home/services/pi-models.nix on the first activation that finds
    # the field unset. Activation maintains the full WebAI wildcard; other
    # provider scopes remain editable through pi's /scoped-models UI.
    #
    # Provider/id qualification is mandatory here: `claude-opus-4-7`
    # exists both as a built-in Anthropic model AND as a route on the
    # corporate LiteLLM gateway, so we have to be explicit about which
    # path each cycle slot takes. Anthropic models go direct via
    # ANTHROPIC_API_KEY (fish-exported from /run/secrets); the LiteLLM
    # wildcard includes the complete shared WebAI catalog. The local wildcard
    # selects Qwen3.6 on the workstation and Bonsai 2 on VM hosts using mac-work.
    services.piModels.enabledModels = [
      "anthropic/claude-opus-4-7"
    ]
    ++ lib.optionals (!personalOnly && (!isServer || isCloudAgent)) [ "litellm/*" ]
    ++ lib.optionals (config.services.piModels.providers ? llama-cpp) [ "llama-cpp/*-local" ];

    services.piModels.defaultModel = lib.mkIf (
      !personalOnly && (!isServer || isCloudAgent)
    ) "litellm/gpt-6.2-sol";

    services.piModels.modelThinkingLevels = lib.mkIf (!personalOnly && (!isServer || isCloudAgent)) {
      "litellm/gpt-6.2-sol" = "high";
    };
    assertions = [
      {
        assertion =
          !(
            personalOnly
            && (config.services.piModels.providers ? llama-cpp)
            && config.services.piModels.defaultModel == null
          );
        message = "A personal-only host with local LLM must explicitly select its Pi default model.";
      }
    ];

    # Global pi context file. Loaded into every pi session's system prompt.
    # See: pi-coding-agent/README.md (Context Files).
    home.file.".pi/agent/AGENTS.md".text = ''
      Never estimate time, hours, effort, or duration. If asked, refuse and
      offer concrete scope instead (files touched, comparable prior work,
      decision points, unknowns).
    ''
    + import ./browser-instructions.nix;

    # Pi skill: exploratory testing with the managed development browser.
    home.file.".pi/agent/skills/explore-frontend/SKILL.md".text = ''
      ---
      name: explore-frontend
      description: |
        Explore and stress-test a frontend in the managed development browser.
        Trigger phrases include "explore the UI", "chaos test", "bug hunt the UI",
        "smoke test the UI", and "post-deploy UX verification".
      ---

      # Explore frontend

      Act as a curious, adversarial user. Exercise every reachable path and
      record defects with reproducible steps and evidence. Ask for the target
      URL if neither the request nor project context identifies it.

      ## Start the task

      Run `browser-task start development --label "Frontend exploration"`
      and retain its UUID as `TASK`. Use `browser-task open TASK --page explore
      --url URL` for a named page, or start with `--url URL` and use `main`.
      Every `dev_browser` call takes that UUID, an `action`, the page name,
      and optional `timeout` in seconds. If the managed browser is unavailable,
      report its error. Do not attach to an everyday browser or install one.

      ## Map the app

      Call `dev_browser` with `{"task":"TASK","page":"explore","action":{"type":"snapshot"}}`.
      Record the visible links, forms, buttons, navigation, and page regions
      in a checklist. To visit another route, use a `navigate` action with its
      full URL or click a unique link target from the snapshot. Take a fresh
      snapshot after every navigation or state change. A new snapshot or
      navigation invalidates older refs.

      Use `evaluate` for synchronous page-local reads, such as
      `{"type":"evaluate","expression":"({url:location.href,title:document.title})"}`.
      The expression returns its value and has no host bindings or Promise
      support. Page globals remain until navigation. The native tool has no persistent console
      or network event listeners. Record that coverage limit in the report.

      ## Stress each path

      For each view, use one typed action at a time and inspect the result.
      Use `click` or `fill` with a snapshot ref or a unique accessible role
      and name. For example,
      `{"type":"click","target":{"role":"button","name":"Save"}}`.
      Use `key` for Enter, Tab, Escape, and browser shortcuts. Use `wait`
      for a visible or hidden target when the UI changes asynchronously.
      Use `viewport` to check narrow and wide layouts. A `screenshot` action
      returns a private artifact path to cite in findings.

      Test links, deep URLs, validation, empty and long inputs, double submits,
      destructive confirmation, unexpected action order, navigation during a
      flow, empty states, and keyboard access when the app permits them. Try
      adversarial text such as long strings, markup, unicode, negative values,
      and invalid dates. Never assume a mutation is safe in a real account.
      Open another owned page with `browser-task open TASK --page explore-tab2
      --url URL` to compare state across tabs. Do not select tabs through CDP.

      After each interaction, call `snapshot`. Capture a screenshot for a
      visible failure. Record the URL with a synchronous `evaluate` expression
      when needed. If an action fails, inspect the current state before a retry.
      Do not use `evaluate` to synthesize input or navigation. The native API
      has no network request interception, so mark network disruption tests
      as untested unless another authorized app-level method exists.

      A finding needs a user-visible failure and evidence. Record crashes,
      broken UI, missing validation, lost input, dead controls, bad navigation,
      missing feedback, duplicate mutations, and keyboard traps. Do not report
      styling preferences, missing features, or unsupported guesses as defects.

      ## Report

      Write findings to the project's existing bug location. If there is no
      convention, write `EXPLORATION-FINDINGS.md` in the working directory.
      For each finding include severity, URL, steps, expected and actual
      results, screenshot path, and a suggested fix when clear. Use critical
      for crashes, data loss, or security defects. Use high for a broken core
      flow, medium for partial loss or confusing recovery, and low for minor
      visual defects. Summarize paths and interactions tested. List untested
      console, network, or interception checks explicitly.

      Finish with `browser-task finish TASK` when the work is complete. Use
      `keep` for login or user review and `show` only on user request. Run
      `resume` before further automation of a kept or completed task.
    '';

    # Pi skill: typed actions on a task-owned browser page.
    home.file.".pi/agent/skills/dev-browser/SKILL.md".text = ''
      ---
      name: dev-browser
      description: |
        Use the native dev_browser tool to test or inspect a frontend in a
        managed browser, especially a local development server.
      ---

      # dev_browser

      Start with `browser-task start development --label "Frontend test"
      --url URL` and retain the returned UUID. Use `accounts` for signed-in
      services. Send `dev_browser` one typed action at a time with `task`,
      optional `page` (default `main`), and optional `timeout` (1 to 300
      seconds, default 30). Use `browser-task open TASK --page NAME [--url URL]`
      to create another owned page. The tool schema defines the full action
      arguments; `browser-task schema` prints the tool request schema.

      ## Common actions

      - Inspect the page with `{"type":"snapshot"}`. It returns text and
        opaque refs for live elements.
      - Navigate with `{"type":"navigate","url":"http://localhost:3000"}`.
      - Click with `{"type":"click","target":{"role":"button","name":"Login"}}`
        or a `{"ref":"..."}` target copied from a fresh snapshot.
      - Fill with `{"type":"fill","target":{"ref":"..."},"text":"alice@example.com"}`.
      - Press a key with `{"type":"key","key":"Enter"}`.
      - Wait with `{"type":"wait","target":{"role":"heading","name":"Welcome"},"state":"visible"}`.
      - Read a value with `{"type":"evaluate","expression":"({url:location.href,title:document.title})"}`.
      - Capture a private PNG artifact with `{"type":"screenshot","full_page":true}`.

      A role and name must identify one live accessible element. `click` and
      `fill` use trusted browser input and reject obscured or stale targets.
      Take a new snapshot after navigation or page changes. A new snapshot
      or navigation invalidates earlier refs. Inspect state before retrying a
      failed action. A screenshot returns a path, MIME type, and byte count.

      `evaluate` runs a synchronous expression in the owned page and returns
      its value. It has no host bindings or host filesystem API and rejects
      Promise results. Page globals remain until navigation. Use typed actions for navigation and input. There
      are no persistent console or network event APIs or request interception.

      ## Verify a login flow

      Navigate to the login URL. Take a snapshot and locate the email and
      password fields. Fill each field, then click the unique Submit button.
      Wait for the Welcome heading and inspect a fresh snapshot. On failure,
      capture a screenshot and report its returned path with the observed URL.
      Do not paste real credentials into the action arguments; use the
      managed accounts profile for user-assisted login.

      ## Task lifecycle

      `browser-task info TASK` shows ownership and state. `finish` starts
      one-hour retention when browser work is complete. Use `keep` for login
      or review, `show` only on user request, and `resume` before automation
      of a kept or completed task. If the profile is unavailable, report its
      error. Do not attach to another browser or install an unmanaged runtime.
    '';
  };
}
