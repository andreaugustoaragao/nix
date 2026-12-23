{
  config,
  lib,
  pkgs,
  personalOnly,
  isServer ? false,
  isCloudAgent ? false,
  isDarwinHost ? false,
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
  inherit (pkgs.callPackage ../../pkgs/agent-binaries { }) pi;
  enableLiteLLM = !personalOnly && (!isServer || isCloudAgent);
  piRs = pkgs.callPackage ./pi-rs { };
  piUsageAudit = pkgs.callPackage ../../pkgs/pi-usage-audit { };
  scorecardArgs = [
    (lib.getExe piUsageAudit)
    "--scorecard"
    "--scorecard-dir"
    "${config.xdg.stateHome}/pi-usage-audit/orchestrator"
  ]
  ++ lib.optional (!isServer && !isCloudAgent) "--notify";
  piWt = pkgs.callPackage ../../pkgs/pi-wt.nix { };
  piElevateAskpass = pkgs.callPackage ../../pkgs/pi-elevate { };
  piElevateExtension = pkgs.runCommand "pi-elevate-extension" { } ''
    cp -r ${./pi-extensions/elevate} "$out"
    chmod -R u+w "$out"
    substituteInPlace "$out/runner.ts" \
      --replace-fail __PI_ELEVATE_ASKPASS__ "${lib.getExe piElevateAskpass}"
  '';
  piGpgUnlockExtension = pkgs.runCommand "pi-gpg-unlock-extension" { } ''
    cp -r ${./pi-extensions/gpg-unlock} "$out"
    chmod -R u+w "$out"
    substituteInPlace "$out/runner.ts" \
      --replace-fail __PI_GPG_BIN__ "${pkgs.gnupg}/bin/gpg" \
      --replace-fail __PI_GPG_CONNECT_AGENT_BIN__ "${pkgs.gnupg}/bin/gpg-connect-agent" \
      --replace-fail __PI_GIT_BIN__ "${lib.getExe pkgs.git}"
  '';
  hmStamp = lib.getExe (pkgs.callPackage ../../pkgs/hm-activation-stamp.nix { });
  pythonMcp = pkgs.python3.withPackages (ps: [
    ps.tomlkit
    ps.json5
  ]);
  atlassianMcpManifest = pkgs.writeText "pi-atlassian-mcp-registrations.json" (
    builtins.toJSON {
      version = 1;
      name = "atlassian";
      clients = [
        {
          kind = "pi";
          target = "${config.home.homeDirectory}/.pi/agent/mcp.json";
          desired =
            if !personalOnly then
              {
                type = "http";
                url = "https://mcp.atlassian.com/v2/mcp";
              }
            else
              null;
        }
      ];
    }
  );
  atlassianStateDir = "${config.xdg.stateHome}/pi-atlassian/registrations";
  atlassianConfigureCmd = "${lib.getExe pythonMcp} ${./shared-vault-configure.py} --manifest ${atlassianMcpManifest} --state-directory ${lib.escapeShellArg atlassianStateDir}";
  atlassianStampFlags = tag: ''
    ${hmStamp} \
      --stamp ${lib.escapeShellArg "${config.xdg.stateHome}/hm-stamps/pi-atlassian-mcp-settled.sha256"} \
      --id ${lib.escapeShellArg atlassianConfigureCmd} ${
        lib.optionalString (tag == "prepare") "--prepare-only"
      } \
      --store ${atlassianMcpManifest} \
      --file ${lib.escapeShellArg atlassianStateDir} \
      --file ${lib.escapeShellArg "${atlassianStateDir}/lock"} \
      --file ${lib.escapeShellArg "${config.home.homeDirectory}/.pi/agent/mcp.json"} \
      --file ${lib.escapeShellArg "${atlassianStateDir}/pi.json"} \
      --file ${lib.escapeShellArg "${atlassianStateDir}/activation.json"} \
      -- ${atlassianConfigureCmd} --${tag}
  '';
  piVim = pkgs.callPackage ../../pkgs/pi-vim.nix { };
  localModels = config.services.piModels.providers.llama-cpp.models or [ ];
  localModel = if localModels == [ ] then "" else "llama-cpp/${(builtins.head localModels).id}";
  piTask = pkgs.writeShellApplication {
    name = "pi-task";
    text =
      builtins.replaceStrings
        [ "@pi@" "@local-model@" ]
        [ (lib.escapeShellArg "${pi}/bin/pi") (lib.escapeShellArg localModel) ]
        (builtins.readFile ./pi-task.sh);
  };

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
  webFetchOmpExtension = pkgs.callPackage ./pi-extensions/web-fetch { inherit piRs; };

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
        exposure: "deferred",
        promptSnippet: "Resolve library IDs and fetch up-to-date docs/examples from Context7",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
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
                  isError: true,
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
                    isError: true,
                  };
                }
                return {
                  content: [{
                    type: "text",
                    text: "Context7 search failed: " + msg,
                  }],
                  details: { tool: params.tool, error: "api_error", message: msg },
                  isError: true,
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
                  isError: true,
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
                    isError: true,
                  };
                }
                return {
                  content: [{
                    type: "text",
                    text: "Context7 docs lookup failed: " + msg,
                  }],
                  details: { tool: params.tool, error: "api_error", message: msg },
                  isError: true,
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
                isError: true,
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

  # Pi extension: `code_search` tool. Backed by `pi-rs grep`.
  codeSearchExtension = pkgs.writeText "code-search.ts" (
    builtins.replaceStrings [ "___PI_RS_BIN___" ] [ "${piRs}/bin/pi-rs" ] (
      builtins.readFile ./pi-extensions/code-search.ts
    )
  );

  # Pi extension: `code_summary` tool. Backed by `pi-rs summary`.
  codeSummaryExtension = pkgs.writeText "code-summary.ts" (
    builtins.replaceStrings [ "___PI_RS_BIN___" ] [ "${piRs}/bin/pi-rs" ] (
      builtins.readFile ./pi-extensions/code-summary.ts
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

  # Keep extensions and their relative imports co-located after Pi resolves
  # Home Manager symlinks. The same registry drives copying, TS checks and links.
  managedSources = {
    "ask-user.ts" = ./pi-extensions/ask-user.ts;
    "ast-edit.ts" = astEditExtension;
    "ast-grep.ts" = astGrepExtension;
    "btw.ts" = ./pi-extensions/btw.ts;
    "code-search.ts" = codeSearchExtension;
    "code-summary.ts" = codeSummaryExtension;
    "codemode-ui.ts" = ./pi-extensions/codemode-ui.ts;
    "context-view.ts" = ./pi-extensions/context-view.ts;
    "context7.ts" = context7Extension;
    "inline-images.ts" = ./pi-extensions/inline-images.ts;
    "inline-skills.ts" = ./pi-extensions/inline-skills.ts;
    "lib/hashline.ts" = ./pi-extensions/lib/hashline.ts;
    "lib/lifecycle.ts" = ./pi-extensions/lib/lifecycle.ts;
    "lib/osc.ts" = ./pi-extensions/lib/osc.ts;
    "lib/tool-frame.ts" = ./pi-extensions/lib/tool-frame.ts;
    "lib/worktree.ts" = ./pi-extensions/lib/worktree.ts;
    "loop-guard.ts" = ./pi-extensions/loop-guard.ts;
    "lsp.ts" = lspExtension;
    "mcp-nixos.ts" = ./pi-extensions/mcp-nixos.ts;
    "minimal-ui.ts" = ./pi-extensions/minimal-ui.ts;
    "pi-rs-rewrite.ts" = piRsRewriteExtension;
    "plan-mode.ts" = ./pi-extensions/plan-mode.ts;
    "safety-net.ts" = ./pi-extensions/safety-net.ts;
    "session-search.ts" = ./pi-extensions/session-search.ts;
    "smart-edit.ts" = ./pi-extensions/smart-edit.ts;
    "throughput.ts" = ./pi-extensions/throughput.ts;
    "tool-ergonomics.ts" = ./pi-extensions/tool-ergonomics.ts;
    "worktree-context.ts" = ./pi-extensions/worktree-context.ts;
  };
  enabledSources =
    if config.my.agentHarness.piMinimalUi.enable then
      removeAttrs managedSources [ "codemode-ui.ts" ]
    else
      removeAttrs managedSources [ "minimal-ui.ts" ];
  piManagedTsconfig = pkgs.writeText "pi-managed-tsconfig.json" (
    builtins.toJSON (
      lib.recursiveUpdate (builtins.fromJSON (builtins.readFile ./tsconfig.json)) {
        files = builtins.attrNames enabledSources;
        compilerOptions = {
          paths = {
            "typebox/value" = [ "${pi}/lib/node_modules/typebox/build/value/index.d.mts" ];
            "*" = [ "${pi}/lib/node_modules/*" ];
          };
          typeRoots = [ "${pi}/lib/node_modules/@types" ];
        };
      }
    )
  );
  piManagedExtensions = pkgs.runCommand "pi-managed-extensions" { } ''
    mkdir -p "$out/lib"
    cp ${piManagedTsconfig} "$out/tsconfig.json"
    ${lib.concatStringsSep "\n" (
      lib.mapAttrsToList (name: src: ''
        cp ${src} "$out/${name}"
      '') managedSources
    )}
    # Co-locate directory extensions that import ../lib/*.ts so symlinks
    # under ~/.pi/agent/extensions/ resolve relative imports natively with zero rewrites.
    cp -r ${./pi-extensions/orchestrator} "$out/orchestrator"
    cp -r ${./pi-extensions/subagent} "$out/subagent"
    cp -r ${./pi-extensions/usage-footer} "$out/usage-footer"
    cp -r ${./pi-extensions/work-plan} "$out/work-plan"
    cp -r ${./pi-extensions/next-step} "$out/next-step"
    cp -r ${./pi-extensions/session-brief} "$out/session-brief"
    cp -r ${./pi-extensions/outline} "$out/outline"
    chmod -R u+w "$out/orchestrator" "$out/subagent" "$out/usage-footer" "$out/work-plan" "$out/next-step" "$out/session-brief" "$out/outline"
    mkdir -p "$out/usage-footer/fonts"
    ln -s "${pkgs.nerd-fonts.fira-code}/share/fonts/truetype/NerdFonts/FiraCode/FiraCodeNerdFont-Regular.ttf" "$out/usage-footer/fonts/regular.ttf"
    ln -s "${pkgs.nerd-fonts.fira-code}/share/fonts/truetype/NerdFonts/FiraCode/FiraCodeNerdFont-Medium.ttf" "$out/usage-footer/fonts/medium.ttf"
    ln -s "${pkgs.nerd-fonts.fira-code}/share/fonts/truetype/NerdFonts/FiraCode/FiraCodeNerdFont-SemiBold.ttf" "$out/usage-footer/fonts/semibold.ttf"
    substituteInPlace "$out/codemode-ui.ts" \
      --replace-fail __PI_PRETTIER_MODULE__ "${pkgs.prettier}/lib/node_modules/prettier/index.mjs"
    substituteInPlace "$out/lsp.ts" --replace-fail '"./pi-extensions/lib/lifecycle.ts"' '"./lib/lifecycle.ts"'
  '';
  settings = {
    my.agentHarness.piManagedExtensions = piManagedExtensions;

    # Suppress the "Update Available" notice pi prints at startup. Pi checks
    # https://pi.dev/api/latest-version on launch; PI_SKIP_VERSION_CHECK makes
    # checkForNewPiVersion() a no-op (see pi-coding-agent dist/utils/version-
    # check.js). Updates still happen manually via `pi update` / Nix rebuilds.
    # Align pi-rs output budget with tool-ergonomics's 16,000-char bash cap so
    # 16–32 KB outputs are not double-truncated into /tmp/pi-bash-*.log.
    home.sessionVariables = {
      PI_SKIP_VERSION_CHECK = "1";
      PI_RS_MAX_OUTPUT_BYTES = "16000";
      PI_GIT_BIN = lib.getExe pkgs.git;
    };

    home.packages = [
      pi
      piTask
      piRs # PATH backend for the code-* extensions
      piUsageAudit
      piWt
    ]
    ++ lib.optional isLinux piElevateAskpass;

    home.file.".local/bin/pi" = {
      source = "${pi}/bin/pi";
      force = true;
    };
    home.file.".local/bin/pi-task" = {
      source = lib.getExe piTask;
      force = true;
    };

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
            def with_tool_search:
              if (. | type) != "array" or (. | length) == 0 then
                ["+tool_search"]
              elif all(.[]; (type == "string") and (startswith("+") or startswith("-"))) then
                if any(.[]; . == "+tool_search" or . == "-tool_search") then . else . + ["+tool_search"] end
              else
                if any(.[]; . == "tool_search") then . else . + ["tool_search"] end
              end;
            .packages = ([ (.packages // [])[] | select(managed_vim | not) ] + [$pkg] | unique)
            | .defaultProjectTrust = "always"
            | .quietStartup = true
            | .defaultTools = ((.defaultTools // []) | with_tool_search)
            | .notices = ((.notices // {}) + { cacheMisses: false, reasoningDrops: true })
            ${lib.optionalString appearance.isGruvbox ''| .theme = "gruvbox-light/gruvbox-dark"''}
          ' \
        > "$target.tmp"
      mv "$target.tmp" "$target"
      chmod 0600 "$target"
    '';

    home.activation.retirePiExtensionBackups = lib.hm.dag.entryAfter [ "linkGeneration" ] ''
      run ${import ./retire-hm-backups.nix { inherit pkgs; }} \
        ${lib.escapeShellArg "${config.home.homeDirectory}/.pi/agent/extensions"} \
        ${lib.escapeShellArg "${config.xdg.stateHome}/nix-skill-adoption/hm-backups/.pi/agent/extensions"}
    '';

    home.activation.piAtlassianMcpPrepare =
      lib.hm.dag.entryBetween [ "linkGeneration" ] [ "writeBoundary" ]
        ''
          run ${atlassianStampFlags "prepare"}
        '';
    home.activation.piAtlassianMcp =
      lib.hm.dag.entryAfter [ "linkGeneration" "vaultV2Clients" "tylerBrowserMcp" ]
        ''
          run ${atlassianStampFlags "apply"}
        '';

    home.file.".pi/agent/extensions/tsconfig.json".source = "${piManagedExtensions}/tsconfig.json";
    home.file.".pi/agent/node_modules".source = "${pi}/lib/node_modules";

    # Opt-in Nexo-RACE-inspired context masking mode (`--race` / `/race`).
    home.file.".pi/agent/extensions/race".source = ./pi-extensions/race;

    # Antigravity-style intra-turn Planner + Executor virtual model (`pi/orchestrator`).
    # Gated to LiteLLM hosts so keyless/server hosts never synthesize an unbacked orchestrator.
    home.file.".pi/agent/extensions/orchestrator" = lib.mkIf enableLiteLLM {
      source = "${piManagedExtensions}/orchestrator";
    };

    # Footer status-bar / UI directory extensions.
    home.file.".pi/agent/extensions/usage-footer".source = "${piManagedExtensions}/usage-footer";
    home.file.".pi/agent/extensions/work-plan".source = "${piManagedExtensions}/work-plan";
    home.file.".pi/agent/extensions/next-step".source = "${piManagedExtensions}/next-step";
    home.file.".pi/agent/extensions/session-brief".source = "${piManagedExtensions}/session-brief";
    home.file.".pi/agent/extensions/outline".source = "${piManagedExtensions}/outline";
    home.file.".pi/agent/extensions/gpg-unlock".source = piGpgUnlockExtension;
    home.file.".pi/agent/extensions/subagent".source = "${piManagedExtensions}/subagent";
    home.file.".pi/agent/extensions/elevate" = lib.mkIf isLinux {
      source = piElevateExtension;
    };

    # Nix-managed Agent Profiles (individual symlinks keep ~/.pi/agent/agents writable
    # for optional user-local profiles alongside managed roles).
    home.file.".pi/agent/agents/scout.md".source = ./pi-agents/scout.md;
    home.file.".pi/agent/agents/reviewer.md".source = ./pi-agents/reviewer.md;
    home.file.".pi/agent/agents/researcher.md".source = ./pi-agents/researcher.md;
    home.file.".pi/agent/agents/worker.md".source = ./pi-agents/worker.md;

    # Directory-style `web_fetch` and `web_search` extensions, both forked
    # from oh-my-pi. They register the canonical tool names; the older
    # single-file ddgr+trafilatura versions were retired in favor of these.
    home.file.".pi/agent/extensions/web-fetch".source = webFetchOmpExtension;
    home.file.".pi/agent/extensions/web-search".source = webSearchOmpExtension;

    # Master cycle list for Ctrl+P / Shift+Ctrl+P. Seeded into
    # ~/.pi/agent/settings.json -> enabledModels by
    # home/services/pi-models.nix on the first activation that finds
    # the field unset. Activation maintains the full WebAI wildcard and
    # strips retired direct `anthropic/*` entries; other provider scopes
    # remain editable through pi's /scoped-models UI.
    #
    # Direct Anthropic API key decryption was retired (fd912a2), so keep
    # only active provider wildcards in the cycle. The local wildcard selects
    # Qwen4 on the workstation and Bonsai 2 on VM hosts using mac-work.
    services.piModels.enabledModels =
      lib.optionals enableLiteLLM [
        "pi/orchestrator"
        "litellm/*"
      ]
      ++ lib.optionals (config.services.piModels.providers ? llama-cpp) [ "llama-cpp/*-local" ];

    services.piModels.defaultModel = lib.mkIf enableLiteLLM "pi/orchestrator";

    services.piModels.modelThinkingLevels = lib.mkIf enableLiteLLM {
      "pi/orchestrator" = "medium";
      "litellm/gemini-4-neon" = "medium";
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

    # Disclosed reference for local Pi commands/shortcuts/knobs (single source of
    # truth in docs/pi-extensions.md, symlinked so the pointer works from any cwd).
    home.file.".pi/agent/docs/extensions.md".source = ../../docs/pi-extensions.md;

    # Global pi context file. Loaded into every pi session's system prompt.
    # See: pi-coding-agent/README.md (Context Files).
    home.file.".pi/agent/AGENTS.md".text = ''
      Never estimate time, hours, effort, or duration. If asked, refuse and
      offer concrete scope instead (files touched, comparable prior work,
      decision points, unknowns).

      For local Pi slash commands, shortcuts, or extension env vars, read `~/.pi/agent/docs/extensions.md`.

      # Pi subagents

      Use the built-in `subagent` tool instead of shelling out to `pi -p` via
      `bash`. It streams live progress in the dock above the editor (press
      `Alt+A` or run `/subagents` to inspect full tool timelines and cancel
      individual runs) and supports single, parallel (`tasks`, up to 8 tasks /
      4 concurrent), sequential (`chain` with `{previous}`), and async
      (`background: true`, managed via `action: "status" | "wait" | "cancel"`)
      modes:
      - Named Agent Profiles: `scout` (read-only codebase recon), `reviewer`
        (read-only diff/architecture review), `researcher` (web/docs/NixOS),
        `worker` (full coding tools), or omit `agent` for an ad-hoc run.
      - Slow reasoning models such as `litellm/gemini-4-carbon` inherit a 600s
        default per-run timeout (overridable via `timeoutSec`). For code and
        plan reviews, keep `thinking: "high"` with `timeoutSec: 1800` and split
        multi-file reviews into parallel subsystem-scoped `tasks` rather than
        downgrading to `thinking: "low"`.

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
    ''
    + lib.optionalString isLinux (import ./browser-instructions.nix);

    # Pi skill: exploratory frontend testing powered by Tyler (progressive-disclosure MCP).
    home.file.".pi/agent/skills/explore-frontend/SKILL.md" = lib.mkIf isLinux {
      text = ''
        ---
        name: explore-frontend
        description: |
          Explore and stress-test a frontend in the isolated Tyler automation browser.
          Trigger phrases include "explore the UI", "chaos test", "bug hunt the UI",
          "smoke test the UI", and "post-deploy UX verification".
        ---

        # Explore frontend

        Act as a curious, adversarial user. Exercise every reachable path and
        record defects with reproducible steps and evidence. Ask for the target
        URL if neither the request nor project context identifies it.

        ## Start an isolated Tyler session

        Use the progressive-disclosure `tyler` MCP (`tyler_help` + `tyler_call`) or
        `tyler-mcp --profile=automation --auto-spawn --background call ...` (see the
        `tyler-browser` skill). Start by creating an ephemeral tab:
        `tyler_call({ tool: "create_ephemeral_tab", arguments: { url: URL, return_observation: true } })`
        and retain its `tab_id`. Tyler runs silently in `special:tyler-auto` without
        stealing focus (`Mod+Shift+F10` to inspect) and auto-exits after 5m idle.
        Never drive the everyday personal/work browser unless the user explicitly leases a tab.

        ## Map & audit the app

        Use `observe_page` (or `diff: true` after interactions) to map visible links,
        forms, buttons, navigation, and page regions into a checklist. On every key
        view, run:
        - `audit_page` (horizontal overflow, clipped text, unlabeled controls, duplicate IDs, broken images, overlapping interactive targets)
        - `get_console_logs` (uncaught errors, rejected promises, console errors)
        - `get_network_requests` (4xx/5xx responses, failed fetches, scrubbed error bodies)

        ## Stress each path

        Use `locator_action` (role/label/testid/text/css with push auto-wait),
        `batch_actions` (multi-step in one roundtrip), `click_hint` / `type_hint`,
        and `press_key` for Enter, Tab, Escape, and keyboard shortcuts.
        Check narrow and wide layouts with `emulate_viewport` (e.g. `390x844` mobile
        and `1280x800` desktop) and dark/light/reduced-motion with `emulate_media`.
        Test error/degraded states using per-tab `mock_route` (and clean up with `clear_routes`),
        and capture inline PNG/JPEG evidence via `capture_screenshot` on visible failures.

        Test links, deep URLs, validation, empty and long inputs, double submits,
        destructive confirmation, unexpected action order, navigation during a
        flow, empty states, and keyboard access when the app permits them. Try
        adversarial text such as long strings, markup, unicode, negative values,
        and invalid dates. Never assume a mutation is safe in a real account.
        Open a second ephemeral tab via `create_ephemeral_tab` when comparing
        state across tabs.

        A finding needs a user-visible failure and evidence. Record crashes,
        broken UI, missing validation, lost input, dead controls, bad navigation,
        missing feedback, duplicate mutations, console/network errors, and keyboard traps.
        Do not report styling preferences, missing features, or unsupported guesses as defects.

        ## Report & cleanup

        Write findings to the project's existing bug location. If there is no
        convention, write `EXPLORATION-FINDINGS.md` in the working directory.
        For each finding include severity, URL, steps, expected and actual
        results, screenshot/console/network evidence, and a suggested fix when clear.
        Use critical for crashes, data loss, or security defects; high for a broken core
        flow; medium for partial loss or confusing recovery; low for minor visual defects.
        Close every opened tab with `close_leased_tab` when finished.
      '';
    };
  };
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

  config = lib.mkMerge [
    settings
    (lib.optionalAttrs (enableLiteLLM && !isDarwinHost) {
      systemd.user.services.pi-orchestrator-scorecard = {
        Unit = {
          Description = "Summarize the previous local day of Pi Orchestrator activity";
          ConditionPathIsDirectory = "%h/.pi/agent/sessions";
        };
        Service = {
          Type = "oneshot";
          ExecStart = lib.escapeShellArgs scorecardArgs;
          Environment =
            lib.optional (!isServer && !isCloudAgent)
              "PATH=${lib.makeBinPath [ pkgs.libnotify ]}";
          UMask = "0077";
          NoNewPrivileges = true;
          RestrictAddressFamilies = "AF_UNIX";
        };
      };
      systemd.user.timers.pi-orchestrator-scorecard = {
        Unit.Description = "Daily private Pi Orchestrator scorecard";
        Timer = {
          OnCalendar = "*-*-* 00:15:00";
          Persistent = true;
        };
        Install.WantedBy = [ "timers.target" ];
      };
    })
    (lib.optionalAttrs (enableLiteLLM && isDarwinHost) {
      launchd.agents.pi-orchestrator-scorecard = {
        enable = true;
        config = {
          Label = "org.nix-home.pi-orchestrator-scorecard";
          ProgramArguments = scorecardArgs;
          StartCalendarInterval = [
            {
              Hour = 0;
              Minute = 15;
            }
          ];
          RunAtLoad = true;
        };
      };
    })
    {
      home.file = lib.mapAttrs' (
        name: _:
        lib.nameValuePair ".pi/agent/extensions/${name}" {
          source = "${piManagedExtensions}/${name}";
        }
      ) enabledSources;
    }
  ];
}
