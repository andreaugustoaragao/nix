# Code Search Research: Current `code_search` Audit, State of the Art, and Improvement Roadmap

> All external claims below are verified against primary sources (official documentation, first-party source code, specifications, engineering blogs, and arXiv papers). Local claims cite exact repository paths and symbols.

---

## 1. Audit of Our Current `code_search` Implementation

### 1.1 Architecture & Surface
- **Pi extension wrapper**: `home/cli/pi-extensions/code-search.ts` registers the `code_search` tool and invokes `pi-rs grep --json --no-hash -e <pattern> -p <path>...` via `child_process.execFile` (60 s timeout, 64 MiB `maxBuffer`).
  - Exposed parameters: `pattern`, `paths` (1+), `globs` (include / `!` exclude), `fixed_strings`, `files_only`, `ignore_case`, `hidden`, `no_gitignore`, `context_before` (default `1`, max `50`), `context_after` (default `3`, max `50`), `limit` (default `100`, max `1000`), `skip` (default `0`), `per_file_cap` (default `20` multi-file, `200` single-file).
  - Structured output (`CodeSearchOutputSchema`): `pattern`, `filesOnly`, `matchCount`, `totalMatches`, `fileCount`, `filesSearched`, `files`, `fileMatches`, `matches` (`{path, line, text}`), `limitReached`, `truncated`, `recoveryPath`, `missingPaths`.
- **Rust implementation**: `home/cli/pi-rs/crates/pi-rs/src/cmd/grep.rs`.
  - Uses `ignore::WalkBuilder`, `globset::GlobSet`, `grep_regex::RegexMatcherBuilder`, `grep_searcher::SearcherBuilder`, and `rayon::par_iter`.
  - Includes agent-friendly pattern sanitization (`sanitize_braces` escaping non-quantifier `{...}` plus preceding `$` so `${platform}` matches literally, and `escape_unescaped_parens` fallback on compile error) and round-robin pagination across files (`collate()`).
- **Crates already linked in `pi-rs`** (`home/cli/pi-rs/Cargo.toml` & `home/cli/pi-rs/crates/pi-rs/Cargo.toml`):
  - Search & walk: `grep-matcher = "0.1"`, `grep-regex = "0.1"`, `grep-searcher = "0.1"`, `ignore = "0.4"`, `globset = "0.4"`, `regex = "1"`, `rayon = "1"`.
  - AST & structural: `tree-sitter = "0.27"`, `ast-grep-core = "0.51"`, vendored `pi-ast` (`crates/pi-ast/src/language/mod.rs` with 50+ tree-sitter grammars, `SupportLang::from_extension`, and `crates/pi-ast/src/summary.rs` with `is_elidable_kind` / `is_comment_kind`). `pi-rs` already exposes `ast-grep`, `ast-edit`, and `summary` subcommands (`crates/pi-rs/src/main.rs`).

### 1.2 Concrete Gaps Identified in `grep.rs` and `code-search.ts`

1. **Single-threaded directory walk + per-file `fs::canonicalize`** (`grep.rs:176-210`): `WalkBuilder::new(&p).build()` walks directories on one thread and calls `fs::canonicalize(&abs)` on every file before `rayon` starts, adding extra `lstat`/`readlink` syscalls across large trees.
2. **Whole-file `read_to_end` + redundant UTF-8/line split** (`grep.rs:334-367`): `search_file()` reads each entire file into a `Vec<u8>` with no size cap (even huge lockfiles/bundles), runs `searcher.search_slice` with `before_context(0)`/`after_context(0)`, and then re-decodes the whole buffer via `String::from_utf8_lossy(&buf).lines().collect()` to slice context lines manually.
3. **Missing non-contiguous hunk separator** (`grep.rs:473-501`): `format_output_with_notes()` merges match and context lines into a `BTreeMap<u64, (bool, &str)>` and prints them consecutively without emitting a `--` / `⋮` separator when line numbers jump (e.g., line 13 followed immediately by line 499).
4. **Head-only line truncation hides matches on long/minified lines** (`grep.rs:407-413`): `truncate()` keeps only the first `--max-columns` (1024) characters. If a match occurs at column 2000 of a minified JS/JSON line, the returned text does not even show the match.
5. **Alphabetical-only file ordering** (`grep.rs:423`): `collate()` sorts hits by `relative_path`, so test fixtures, generated files, lockfiles, and stale paths crowd out recently edited production files on page 1.
6. **Under-used `grep-regex` & `ignore` capabilities**: No `case_smart`, no `word` boundary flag (`-w`), no `ignore::types::TypesBuilder` file-type filter (`type: "rust"` / `type_not`), no `max_filesize` guard, and no PCRE2 lookaround/backreference fallback.
7. **Blind line-window context (`-B 1 -A 3`)**: Despite linking `tree-sitter` and `pi-ast`, `grep.rs` cannot attach enclosing function/class/struct scope headers to matches.
8. **Blind byte-budget truncation** (`grep.rs:289-297`, `compress/tee.rs:73-96`): When output exceeds `PI_RS_MAX_OUTPUT_BYTES` (32 KB), `truncate_with_tee` cuts by weighted head/tail bytes (`head_lines: 2, tail_lines: 1`), which can sever a file group mid-hunk rather than trimming cleanly at file/match boundaries.
9. **Bare zero-match & error feedback** (`grep.rs:455`): Returns `"No matches found\n"` without probing whether `.gitignore`, `hidden`, case sensitivity, or regex syntax filtered out real hits.
10. **Single-pattern only**: No multi-term file intersection (boolean AND across a file) and no built-in lockfile/minified/generated noise suppression.

---

## 2. State of the Art Across Primary Sources

### 2.1 Lexical / Ripgrep-Class Engines & Crates

| Capability | Primary Source Evidence |
|---|---|
| **Parallel directory walk + ignore precedence** | `ignore::WalkBuilder` ([docs.rs/ignore 0.4.35](https://docs.rs/ignore/latest/ignore/struct.WalkBuilder.html)) supports `build_parallel()` returning `WalkParallel` ([docs.rs/ignore `WalkParallel`](https://docs.rs/ignore/latest/ignore/struct.WalkParallel.html)), `max_filesize(Option<u64>)`, `types(Types)`, `overrides(Override)`, and `.ignore` / `.gitignore` / `.git/info/exclude` / global gitignore precedence. |
| **Built-in file type definitions** | `ignore::types::TypesBuilder` ([docs.rs/ignore `TypesBuilder`](https://docs.rs/ignore/latest/ignore/types/struct.TypesBuilder.html)) ships `add_defaults()`, `select("rust")`, and `negate("lock")` — avoiding hand-rolled multi-extension globs like `*.{c,h}` ([BurntSushi/ripgrep `GUIDE.md`](https://github.com/BurntSushi/ripgrep/blob/master/GUIDE.md)). |
| **Matcher ergonomics & optimizations** | `grep_regex::RegexMatcherBuilder` ([docs.rs/grep-regex 0.1.15](https://docs.rs/grep-regex/latest/grep_regex/struct.RegexMatcherBuilder.html)) directly provides `case_smart(bool)`, `word(bool)`, `fixed_strings(bool)`, `dot_matches_new_line(bool)`, `line_terminator(Some(b'\n'))` (unlocking fast literal-prefiltered candidate-line scanning), `build_many(&[P])`, and `build_literals(&[B])`. |
| **Searcher streaming, mmap, and limits** | `grep_searcher::SearcherBuilder` ([docs.rs/grep-searcher 0.1.18](https://docs.rs/grep-searcher/latest/grep_searcher/struct.SearcherBuilder.html)) natively supports `before_context`, `after_context`, `memory_map(MmapChoice)`, `heap_limit(Option<usize>)`, `max_matches(Option<u64>)`, `max_bytes(Option<u64>)`, and `binary_detection(BinaryDetection)`. |
| **PCRE2 vs finite-automata tradeoff** | `ripgrep` uses Rust `regex` (finite state machines, linear worst-case time) by default and opts into PCRE2 (`-P`) only for lookaround/backreferences ([BurntSushi/ripgrep `FAQ.md`](https://github.com/BurntSushi/ripgrep/blob/master/FAQ.md)). |
| **Parallelism vs deterministic sort** | `ripgrep` warns that `--sort path` disables parallelism because files must be traversed in order; post-search sorting of matched files preserves parallel I/O while keeping deterministic output ([BurntSushi/ripgrep `FAQ.md`](https://github.com/BurntSushi/ripgrep/blob/master/FAQ.md)). |
| **Boolean expressions & function context in `git grep`** | `git grep` supports `--and` / `--or` / `--not` / `--all-match` for multi-pattern file intersection, plus `-p`/`--show-function` and `-W`/`--function-context` ([git-scm.com `git-grep`](https://git-scm.com/docs/git-grep)). |

### 2.2 Coding Agents' Search Tools

- **oh-my-pi (`omp`)** — [`can1357/oh-my-pi`](https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/tools/grep.ts) and its Rust engine [`crates/xfs/src/grep/`](https://github.com/can1357/oh-my-pi/tree/main/crates/xfs/src/grep):
  - **Tiered regex fallback** (`crates/xfs/src/grep/engine.rs`): sanitizes non-quantifier `{...}` while preserving Unicode escapes (`\p{...}`, `\x{...}`, `\u{...}`), compiles with Rust `regex` (with `line_terminator(Some(b'\n'))` for `find_candidate_line` prefiltering), falls back to **PCRE2** for lookaround/backreferences, then retries escaping stray `(` / `)` on unclosed-group errors, and finally falls back to `regex::escape(pattern)` literal matching.
  - **Match-centered windowing on long lines** (`crates/xfs/src/grep/render.rs`, `window_matched_line`): when a matched line exceeds `max_columns`, re-locates the first match in the line, centers a `...<window>...` slice around it, and returns the 1-indexed `column` so the agent always sees the match even on minified files.
  - **Two-pass oversized file handling** (`crates/xfs/src/grep/run.rs`): caps per-file in-memory reads at `MAX_FILE_BYTES` (4 MiB), defers oversized files to a second prefix pass if the result budget isn't already satisfied, and reports `skipped_oversized` and `binary_matches` (files skipped as binary whose content actually matched).
  - **Zero-match gitignore probe** (`packages/coding-agent/src/tools/grep.ts`): reserves a 5 s `GITIGNORE_PROBE_TIMEOUT_MS` to check whether `.gitignore` hid matches when a search returns 0 hits.
  - **Diversity caps**: `DEFAULT_FILE_LIMIT = 20`, `MULTI_FILE_PER_FILE_MATCHES = 10`, `SINGLE_FILE_MATCHES = 50`, plus a 30 s wall-clock timeout and cooperative `AtomicBool` halt flag on drop/cancel.
- **Roo Code** — [`RooCodeInc/Roo-Code/src/services/ripgrep/index.ts`](https://github.com/RooCodeInc/Roo-Code/blob/main/src/services/ripgrep/index.ts):
  - Spawns `rg --json --context 1`, kills the child process early once `MAX_RESULTS * 5` lines are read (`MAX_RESULTS = 300`, `MAX_LINE_LENGTH = 500`), groups contiguous lines into hunks separated explicitly by `----` within each `# file` section, and omits `--glob "*"` when unfiltered so `.gitignore` stays active.
- **Aider** — [Repository Map docs](https://aider.chat/docs/repomap.html), [Tree-sitter repo map engineering post](https://aider.chat/2023/10/22/repomap.html), and [`Aider-AI/grep-ast`](https://github.com/Aider-AI/grep-ast/blob/main/grep_ast/grep_ast.py):
  - **Graph-ranked repo map**: extracts symbol definitions and references with tree-sitter, builds a file-dependency graph, runs PageRank to rank the most referenced definitions, and packs them into an adaptive token budget (`--map-tokens`, default 1k tokens).
  - **AST-scoped grep (`TreeContext`)**: parses each matched file with tree-sitter, computes enclosing scope headers (`add_parent_scopes`) and optionally top-level child outlines (`add_child_context`) around matching lines of interest, closes 1-line gaps (`close_small_gaps`), and emits `⋮` elision markers between non-contiguous scopes.
- **Cursor** — [Improving agent with semantic search (Nov 2025)](https://cursor.com/blog/semsearch):
  - Combines **grep + custom semantic search** (trained on LLM-ranked agent session traces).
  - On *Cursor Context Bench* offline evals, adding semantic search alongside grep yielded **+12.5% average accuracy** (6.5%–23.5% across frontier models).
  - In online A/B tests, availability of semantic search improved agent **code retention by +0.3% overall and +2.6% on large codebases (≥1,000 files)**, while removing semantic search caused a **+2.2% increase in dissatisfied follow-up requests**. Cursor explicitly concludes that *the combination of grep and semantic search* outperforms either alone.

### 2.3 Structural & Symbol-Aware Search

- **AST pattern search (`ast-grep`)**: [ast-grep introduction](https://ast-grep.github.io/guide/introduction.html) uses tree-sitter code patterns (`var code = $PAT`) to match syntax trees across languages in sub-second multi-core scans, eliminating false positives in comments/strings and formatting differences. (`pi-rs` already embeds `ast-grep-core = "0.51"` and `pi-ast`.)
- **Tree-sitter enclosing-scope context**: Demonstrated in `Aider-AI/grep-ast` (`TreeContext::add_parent_scopes`) and validated structurally by **cAST** ([arXiv:2506.15655](https://arxiv.org/abs/2506.15655), Zhang et al., 2025), which showed that AST-aligned code units beat naive line-based windows (+4.3 Recall@5 on RepoEval retrieval, +2.67 Pass@1 on SWE-bench generation).
- **LSP semantic navigation**: The [LSP 3.17 specification](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/) defines `workspace/symbol`, `textDocument/documentSymbol`, `textDocument/definition`, and `textDocument/references` — the only mechanism that resolves cross-file type-checked call sites, trait/interface implementations, and aliased imports where lexical search has high false-positive rates.
- **Symbol-definition boosting**: Sourcegraph Zoekt indexes symbol definitions via `universal-ctags` ([`sourcegraph/zoekt/doc/ctags.md`](https://github.com/sourcegraph/zoekt/blob/main/doc/ctags.md)) and boosts matches that coincide with symbol definitions or word boundaries ([`sourcegraph/zoekt/doc/design.md`](https://github.com/sourcegraph/zoekt/blob/main/doc/design.md)).

### 2.4 Indexed & Hybrid Search (and Empirical Evidence)

- **Sourcegraph Zoekt** ([`doc/design.md`](https://github.com/sourcegraph/zoekt/blob/main/doc/design.md), [`doc/query_syntax.md`](https://github.com/sourcegraph/zoekt/blob/main/doc/query_syntax.md)):
  - Uses **positional trigrams** (3-grams + rune offsets) in mmap'd shards (~3–3.5× corpus size on disk, ~1.2× RAM) for sub-50 ms search across gigabyte repos (Android/Chromium).
  - Rich boolean query DSL: implicit `AND`, explicit `or`, `-` negation, `file:`, `lang:`, `sym:`, `case:auto` (smart case), `type:filematch|filename|repo`.
  - Multi-signal ranking: atom match count, proximity between atoms, word-boundary alignment, file recency, filename length, comment/string demotion, symbol-definition boost, and optional **BM25** (`UseBM25Scoring`) for multi-term queries.
- **Tantivy (Rust BM25 full-text engine)** ([`quickwit-oss/tantivy`](https://github.com/quickwit-oss/tantivy/blob/main/README.md)):
  - Lucene-inspired Rust crate with <10 ms CLI startup, mmap directory, SIMD integer compression, incremental indexing, and BM25 scoring (~2× faster than Lucene in its benchmark suite). Strong fit if we ever want a persistent local lexical/BM25 index for multi-repo or monorepo search, at the cost of index lifecycle management.
- **Primary empirical evidence on lexical vs graph/structural vs semantic localization**:
  - **Agentless** ([arXiv:2407.01489](https://arxiv.org/abs/2407.01489), Xia et al., 2024): Hierarchical localization (repo structure → file skeletons → exact edit locations) achieved 32.0% on SWE-bench Lite at $0.70/issue, showing that compact structural outlines + targeted retrieval outperform noisy full-file dumps.
  - **LocAgent** ([arXiv:2503.09089](https://arxiv.org/abs/2503.09089), Chen et al., 2025): Representing codebases as heterogeneous graphs (files/classes/functions + imports/invocations/inheritance) for multi-hop agent search reached **92.7% file-level localization accuracy** and improved downstream GitHub issue resolution by **+12% Pass@10** at ~86% lower cost than proprietary baselines.
  - **Cursor** ([cursor.com/blog/semsearch](https://cursor.com/blog/semsearch), 2025): Lexical grep wins for exact identifiers, error strings, regexes, and small/medium repos; semantic embeddings provide the largest incremental gain (+2.6% retention) on **large codebases (≥1,000 files)** and conceptual/natural-language queries where the agent doesn't yet know the symbol name.

---

## 3. Prioritized Improvement Proposals for `code_search`

Proposals are ordered by **impact-to-effort ratio**, separating zero-dependency upgrades (using crates already in `home/cli/pi-rs/Cargo.toml`) from changes requiring new dependencies or background indexing.

### Tier 1 — High-Impact, Zero New Dependencies (Pure `grep.rs` + `code-search.ts`)

| # | Proposal | Reuses Existing Crates | Tradeoffs & Notes |
|---|---|---|---|
| **1.1** | **Fix non-contiguous hunk separators & match-centered line windowing** | `grep-matcher`, `grep-regex` | Emit `--` (or `⋮`) between non-adjacent line ranges in `format_output_with_notes()`. Port `omp`'s `window_matched_line` (`crates/xfs/src/grep/render.rs`) so lines > `max_columns` center on the first match and return 1-based `column` in `matches`. Zero latency cost; eliminates silent misreads and hidden minified matches. |
| **1.2** | **Parallel directory walk + streaming/bounded reads + `max_filesize`** | `ignore::WalkParallel`, `grep-searcher` | Replace single-threaded `WalkBuilder::build()` + per-file `fs::canonicalize()` with `WalkBuilder::build_parallel()` (deduping only when multiple overlapping `paths` are passed) and `max_filesize(Some(4 * 1024 * 1024))` (deferring/reporting `skippedOversized`). Use `SearcherBuilder::before_context`/`after_context` + `search_path` (or `memory_map(MmapChoice::auto())`) instead of `read_to_end` + full-file `String::from_utf8_lossy().lines().collect()`. Significant latency & RAM reduction on large repos. |
| **1.3** | **Expose `smart_case`, `word`, and `file_type` (`type` / `type_not`)** | `grep_regex::RegexMatcherBuilder`, `ignore::types::TypesBuilder` | Add `case_mode: "sensitive" \| "insensitive" \| "smart"` (or `smart_case` default-on when `ignore_case` unset, matching Zoekt `case:auto` & `rg -S`), `word: bool` (`RegexMatcherBuilder::word(true)`), and `types: string[]` (`TypesBuilder::add_defaults()` supporting `rust`, `!lock`, etc.). Low complexity; eliminates verbose glob arrays and false substring matches. |
| **1.4** | **Relevance-aware file ranking + default noise suppression** | `std::fs::Metadata::modified`, `globset` | Add `sort: "relevance" \| "mtime" \| "path"` (default `"relevance"` or `"mtime"`). Score/tier files: (1) symbol-definition/production source files, (2) recently modified (`mtime`), (3) tests/docs, (4) lockfiles/generated/minified (`*.lock`, `package-lock.json`, `*.min.js`, `*.map`) demoted or excluded unless explicitly requested. Keeps parallel scan; sorts only the matched-file list (`all`). |
| **1.5** | **Budget-aware truncation at match/file boundaries** | `grep.rs` (bypass raw byte-slice in `compress/tee.rs` for `--json`) | Track rendered byte/char budget while formatting `visible_groups` and stop cleanly at a file or hunk boundary with exact `--skip <next>` pagination, rather than letting `truncate_with_tee` slice mid-hunk with `head_lines: 2, tail_lines: 1`. Saves tokens and preserves valid structured `matches` ↔ text parity. |
| **1.6** | **Actionable zero-match diagnostics & binary-match reporting** | `ignore`, `grep-searcher` | On 0 matches: report `binaryMatches` (files skipped by NUL detection that matched) and run a fast bounded probe (e.g., 2 s timeout) with `no_gitignore: true` / `ignore_case: true` to emit a 1-line hint (`"0 matches (found hits in .gitignore'd files; retry with no_gitignore: true)"`). Reduces wasted agent retry loops. |
| **1.7** | **Multi-pattern boolean file intersection (`must_also_match` / `patterns`)** | `grep-regex` (`RegexMatcher`) | Support an optional `all_of: string[]` (or `must_also_match: string`) parameter: scan for the primary `pattern`, then verify secondary matchers exist anywhere in the same file (analogous to `git grep --all-match` and Zoekt implicit `AND`). Trivial to add in `search_file` before emitting `FileHits`; huge precision win for narrowing broad terms. |

### Tier 2 — Structural & AST-Aware Search (Reusing `tree-sitter` & `pi-ast` Already in `pi-rs`)

| # | Proposal | Reuses Existing Crates | Tradeoffs & Notes |
|---|---|---|---|
| **2.1** | **Enclosing-scope context mode (`scope_context: true`)** | `tree-sitter = "0.27"`, `pi-ast` (`SupportLang::from_extension`, 50+ grammars) | After `grep` finds matching lines in a file (only for the top-N surfaced files, so zero cost on non-matching files!), parse those matched files with `pi-ast`'s tree-sitter parser and walk ancestor nodes from each match line to attach enclosing function/method/class/impl/module signature lines (like `Aider-AI/grep-ast`'s `TreeContext::add_parent_scopes`). Dramatically improves agent comprehension per token vs blind `-B 1 -A 3`. Tradeoff: ~1–5 ms per surfaced file (negligible for ≤20 files). |
| **2.2** | **Symbol-definition boosting & `definitions_only` filter** | `tree-sitter`, `pi-ast` | Using `pi-ast` on matched files (or a lightweight AST node-kind check on the matched line's enclosing declaration), tag matches as `definition` vs `reference` vs `comment/string` (`is_comment_kind` already exists in `crates/pi-ast/src/summary.rs`). Boost definitions to the top of results and optionally filter out comment/string noise (`exclude_comments: true`). Tradeoff: parse cost scales with matched file count, so apply only when `files_with_matches <= 200` (or cap AST pass). |
| **2.3** | **Expose `pi-rs ast-grep` as a first-class Pi tool (or `mode: "ast"` in `code_search`)** | `ast-grep-core = "0.51"`, `pi-ast`, `crates/pi-rs/src/cmd/ast.rs` | `pi-rs` already implements `ast-grep` and `ast-edit`, yet `home/cli/pi-extensions/` only wraps `code-search.ts` and `code-summary.ts`. Exposing `ast_search` (or a structural mode) lets agents run syntax-aware queries (`fn $NAME($$$ARGS) -> Result<$T>`) when regex is brittle. |

### Tier 3 — New Dependencies / Persistent Indexing (Evaluate When Scaling Beyond ~50k Files)

| # | Proposal | New Dependencies | Tradeoffs & Notes |
|---|---|---|---|
| **3.1** | **Automatic PCRE2 fallback for lookaround & backreferences** | `grep-pcre2` (and `pcre2` C lib via Nix) | Mirrors `omp`'s `Engine::compile` (`crates/xfs/src/grep/engine.rs`): keep fast linear-time Rust `regex` as default, fall back to PCRE2 only when a pattern uses lookahead/lookbehind/backreferences. Tradeoff: adds C library linkage and macOS JIT caveat (disable JIT on macOS, as `omp` notes in `engine.rs`). |
| **3.2** | **LSP symbol & reference companion tool** | External LSP servers (`rust-analyzer`, `gopls`, `tsserver`, `nil`) | Complementary tool rather than part of `pi-rs grep`: `workspace/symbol`, `textDocument/definition`, `textDocument/references`. Best for type-resolved call graphs; high startup latency and per-language daemon lifecycle, so keep decoupled from stateless `code_search`. |
| **3.3** | **Optional persistent lexical (trigram / Tantivy BM25) or hybrid semantic index** | `tantivy` or Zoekt sidecar; local embedding model + vector store | Only justified for **large repositories (≥1,000–50,000+ files)** or multi-repo workspaces where cold ripgrep scans exceed ~200 ms or conceptual queries miss lexical terms (Cursor's A/B data shows +2.6% retention at ≥1,000 files). High complexity: requires background file watching/incremental re-indexing, branch/worktree invalidation, and disk cache management (~3× corpus for trigrams). Not recommended as a replacement for stateless `code_search`, only as an opt-in sidecar index. |

---

## 4. Recommended Implementation Sequence

1. **Quick wins (1 PR, zero new crates)**: Tier **1.1** (hunk `--` separators + match-centered line windowing + `column`), **1.2** (`WalkParallel` + `max_filesize` + native `Searcher` context), **1.3** (`smart_case`, `word`, `types`), **1.5** (boundary-aware byte budget).
2. **Agent ergonomics pass (1 PR, zero new crates)**: Tier **1.4** (mtime/relevance sorting + default lockfile/minified demotion), **1.6** (zero-match `.gitignore`/case probe + `binaryMatches`), **1.7** (`must_also_match` boolean AND).
3. **Tree-sitter superpower pass (1 PR, zero new crates — reuses `pi-ast`)**: Tier **2.1** (`scope_context: true` enclosing function/class headers), **2.2** (`exclude_comments` / definition boosting using `pi-ast`), and **2.3** (registering `pi-rs ast-grep` in Pi extensions).
4. **Deferred / opt-in**: Tier **3.1** (`grep-pcre2` if agents frequently hit lookaround errors), **3.2** (LSP tool), **3.3** (Tantivy/Zoekt/semantic sidecar only for ≥1,000-file repos).

---

## 5. Primary Source Index

- **Local repository**:
  - `home/cli/pi-extensions/code-search.ts`
  - `home/cli/pi-rs/crates/pi-rs/src/cmd/grep.rs`
  - `home/cli/pi-rs/crates/pi-rs/src/compress/tee.rs`
  - `home/cli/pi-rs/crates/pi-rs/src/main.rs`
  - `home/cli/pi-rs/crates/pi-ast/src/language/mod.rs` & `home/cli/pi-rs/crates/pi-ast/src/summary.rs`
  - `home/cli/pi-rs/Cargo.toml` & `home/cli/pi-rs/crates/pi-rs/Cargo.toml`
- **Ripgrep & crates**:
  - <https://github.com/BurntSushi/ripgrep/blob/master/GUIDE.md>
  - <https://github.com/BurntSushi/ripgrep/blob/master/FAQ.md>
  - <https://docs.rs/grep-regex/latest/grep_regex/struct.RegexMatcherBuilder.html>
  - <https://docs.rs/grep-searcher/latest/grep_searcher/struct.SearcherBuilder.html>
  - <https://docs.rs/ignore/latest/ignore/struct.WalkBuilder.html>
  - <https://docs.rs/ignore/latest/ignore/struct.WalkParallel.html>
  - <https://docs.rs/ignore/latest/ignore/types/struct.TypesBuilder.html>
  - <https://git-scm.com/docs/git-grep>
- **Coding agents**:
  - <https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/tools/grep.ts>
  - <https://github.com/can1357/oh-my-pi/blob/main/crates/xfs/src/grep/engine.rs>
  - <https://github.com/can1357/oh-my-pi/blob/main/crates/xfs/src/grep/scan.rs>
  - <https://github.com/can1357/oh-my-pi/blob/main/crates/xfs/src/grep/render.rs>
  - <https://github.com/can1357/oh-my-pi/blob/main/crates/xfs/src/grep/run.rs>
  - <https://github.com/RooCodeInc/Roo-Code/blob/main/src/services/ripgrep/index.ts>
  - <https://aider.chat/docs/repomap.html> & <https://aider.chat/2023/10/22/repomap.html>
  - <https://github.com/Aider-AI/grep-ast/blob/main/grep_ast/grep_ast.py>
  - <https://cursor.com/blog/semsearch>
- **Structural, indexed, & academic**:
  - <https://ast-grep.github.io/guide/introduction.html>
  - <https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/>
  - <https://github.com/sourcegraph/zoekt/blob/main/doc/design.md>
  - <https://github.com/sourcegraph/zoekt/blob/main/doc/query_syntax.md>
  - <https://github.com/sourcegraph/zoekt/blob/main/doc/ctags.md>
  - <https://github.com/quickwit-oss/tantivy/blob/main/README.md>
  - Agentless (Xia et al., 2024): <https://arxiv.org/abs/2407.01489>
  - LocAgent (Chen et al., 2025): <https://arxiv.org/abs/2503.09089>
  - cAST (Zhang et al., 2025): <https://arxiv.org/abs/2506.15655>
