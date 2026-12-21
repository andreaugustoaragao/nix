//! `pi-rs grep` — ripgrep-backed search with omp-style hashline-anchored
//! grouped output.
//!
//! Behavior matches omp's `grep()` tool surface:
//!
//! - Multiline auto-enabled when the pattern contains a newline (literal or
//!   the two-char `\n`).
//! - `.gitignore` respected for directory walks (toggle via `--no-gitignore`).
//! - CLI context defaults to zero; extensions request their own context.
//! - Global `--skip` paginates across all files.
//! - Lines longer than `--max-columns` (default 1024) are windowed/truncated with `…`.
//! - Each directory page caps at `--limit` matches (default 100) and uses a
//!   round-robin across files so one hot file never monopolizes the page.
//! - Output is grouped by file with `# <path>` headers, `*LINE+HASH|line` for
//!   matches and ` LINE+HASH|line` for context.
//! - Invalid `{...}` repetition syntax is auto-escaped so template strings
//!   like `${platform}` match as literals — same sanitization omp's
//!   `build_matcher()` does before regex compile.

use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    fs,
    io::{self, Read},
    path::{Component, Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    time::{Duration, Instant, SystemTime},
};

use clap::{Args as ClapArgs, ValueEnum};
use globset::{Glob, GlobSet, GlobSetBuilder};
use grep_matcher::Matcher;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{
    BinaryDetection, Searcher, SearcherBuilder, Sink, SinkContext, SinkContextKind, SinkFinish,
    SinkMatch,
};
use ignore::{
    WalkBuilder, WalkState,
    types::{Types, TypesBuilder},
};
use pi_ast::scope::{LineAstInfo, LineTarget, MatchKind};
use rayon::prelude::*;
use serde_json::json;

use crate::{hashline::compute_line_hash, proto};

#[derive(ValueEnum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum SortMode {
    Path,
    Mtime,
    Relevance,
}

#[derive(ClapArgs, Debug)]
pub struct Args {
    /// Regex pattern. Multiline mode auto-enables when this contains a
    /// newline (literal or the two-char sequence `\n`).
    #[arg(long, short = 'e', allow_hyphen_values = true)]
    pub pattern: String,

    /// One or more files or directories to search. Repeat the flag
    /// for multiple targets.
    #[arg(long = "path", short = 'p', required = true, num_args = 1.., action = clap::ArgAction::Append)]
    pub paths: Vec<String>,

    /// Optional glob filters (repeatable). Prefix with `!` to exclude
    /// matching files (e.g. `-g '*.ts' -g '!*.test.ts'`). Bare globs without
    /// `/` match at any directory depth.
    #[arg(long = "glob", short = 'g', allow_hyphen_values = true, action = clap::ArgAction::Append)]
    pub globs: Vec<String>,

    /// Optional file type filters (repeatable, e.g. `-t rust -t '!md'`).
    #[arg(long = "type", short = 't', allow_hyphen_values = true, action = clap::ArgAction::Append)]
    pub types: Vec<String>,

    /// Emit only matching file paths and match counts (no line bodies).
    #[arg(long, short = 'l')]
    pub files_only: bool,

    /// Emit the Pi extension envelope.
    #[arg(long)]
    pub json: bool,

    /// Omit 2-char hashline prefixes in `--json` mode (emit `*LINE|TEXT` / ` LINE|TEXT`).
    #[arg(long)]
    pub no_hash: bool,

    /// Match the pattern literally.
    #[arg(short = 'F', long)]
    pub fixed_strings: bool,

    /// Symmetric context around matches.
    #[arg(short = 'C', long)]
    pub context: Option<u32>,

    /// Case-insensitive matching.
    #[arg(short = 'i', long)]
    pub ignore_case: bool,

    /// Smart-case matching (case-insensitive unless pattern has uppercase).
    #[arg(short = 'S', long)]
    pub smart_case: bool,

    /// Match whole words only.
    #[arg(short = 'w', long)]
    pub word: bool,

    /// Disable `.gitignore` traversal rules.
    #[arg(long)]
    pub no_gitignore: bool,

    /// Include hidden files / directories (`.git` is still skipped during
    /// directory walks).
    #[arg(long, default_value_t = false)]
    pub hidden: bool,

    /// Context lines before each match.
    #[arg(short = 'B', long, default_value_t = 0)]
    pub context_before: u32,

    /// Context lines after each match.
    #[arg(short = 'A', long, default_value_t = 0)]
    pub context_after: u32,

    /// Maximum line width before truncation (chars).
    #[arg(long, default_value_t = 1024)]
    pub max_columns: u32,

    /// Maximum total matches to surface in the model-facing page.
    #[arg(long, default_value_t = 100)]
    pub limit: u32,

    /// Global match offset (pagination).
    #[arg(long, default_value_t = 0)]
    pub skip: u32,

    /// Matches per file in each round-robin batch (no matches discarded).
    #[arg(long)]
    pub per_file_cap: Option<u32>,

    /// File ordering mode (`path`, `mtime`, or `relevance`).
    #[arg(long, value_enum, default_value_t = SortMode::Path)]
    pub sort: SortMode,

    /// Maximum file size in bytes (0 disables).
    #[arg(long, default_value_t = 4_194_304)]
    pub max_filesize: u64,

    /// Additional regex patterns that must also match somewhere in the same file.
    #[arg(long = "must-also-match", allow_hyphen_values = true, action = clap::ArgAction::Append)]
    pub must_also_match: Vec<String>,

    /// Include enclosing AST scope headers above matched lines.
    #[arg(long)]
    pub scope_context: bool,

    /// Exclude matches inside comments (via tree-sitter AST).
    #[arg(long)]
    pub exclude_comments: bool,

    /// Keep only matches on symbol definitions (via tree-sitter AST).
    #[arg(long)]
    pub definitions_only: bool,
}

fn build_matcher(
    pattern: &str,
    fixed_strings: bool,
    ignore_case: bool,
    smart_case: bool,
    word: bool,
    multiline: bool,
) -> anyhow::Result<RegexMatcher> {
    let sanitized = if fixed_strings {
        regex::escape(pattern)
    } else {
        sanitize_braces(pattern)
    };
    let mut builder = RegexMatcherBuilder::new();
    builder
        .case_insensitive(ignore_case)
        .case_smart(smart_case && !ignore_case)
        .word(word)
        .multi_line(true)
        .crlf(!multiline);
    if !multiline {
        builder.line_terminator(Some(b'\n'));
    }
    Ok(builder.build(&sanitized).or_else(|_| {
        let retry = escape_unescaped_parens(&sanitized);
        let mut retry_builder = RegexMatcherBuilder::new();
        retry_builder
            .case_insensitive(ignore_case)
            .case_smart(smart_case && !ignore_case)
            .word(word)
            .multi_line(true)
            .crlf(!multiline);
        if !multiline {
            retry_builder.line_terminator(Some(b'\n'));
        }
        retry_builder.build(&retry)
    })?)
}

fn map_type_alias(name: &str) -> &str {
    match name {
        "typescript" => "ts",
        "javascript" => "js",
        "python" => "py",
        "golang" => "go",
        "csharp" => "cs",
        "markdown" => "md",
        "rs" => "rust",
        "tsx" => "ts",
        "jsx" => "js",
        "yml" => "yaml",
        "bash" | "shell" => "sh",
        other => other,
    }
}

struct TypesFilter {
    types: Types,
    has_select: bool,
}

impl TypesFilter {
    fn compile(specs: &[String]) -> anyhow::Result<Option<Self>> {
        if specs.is_empty() {
            return Ok(None);
        }
        let mut tb = TypesBuilder::new();
        tb.add_defaults();
        let mut has_select = false;
        let mut any = false;
        for raw in specs {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let (negate, name) = match trimmed.strip_prefix('!') {
                Some(rest) => (true, rest.trim()),
                None => (false, trimmed),
            };
            if name.is_empty() {
                continue;
            }
            any = true;
            let mapped = map_type_alias(name);
            if negate {
                tb.negate(mapped);
            } else {
                has_select = true;
                tb.select(mapped);
            }
        }
        if !any {
            return Ok(None);
        }
        Ok(Some(Self {
            types: tb.build()?,
            has_select,
        }))
    }

    fn matches(&self, path: &Path) -> bool {
        let m = self.types.matched(path, false);
        if self.has_select {
            m.is_whitelist()
        } else {
            !m.is_ignore()
        }
    }
}

struct Candidate {
    abs: PathBuf,
    display: String,
    file_size: u64,
    mtime: Option<SystemTime>,
}

pub fn run(args: Args) -> anyhow::Result<()> {
    if args.pattern.is_empty() {
        anyhow::bail!("Pattern must not be empty");
    }
    let multiline =
        args.pattern.contains('\n') || (!args.fixed_strings && args.pattern.contains("\\n"));

    let matcher = build_matcher(
        &args.pattern,
        args.fixed_strings,
        args.ignore_case,
        args.smart_case,
        args.word,
        multiline,
    )?;

    let mut secondary_matchers = Vec::with_capacity(args.must_also_match.len());
    for sec in &args.must_also_match {
        if sec.is_empty() {
            anyhow::bail!("--must-also-match pattern must not be empty");
        }
        let sec_ml = sec.contains('\n') || (!args.fixed_strings && sec.contains("\\n"));
        secondary_matchers.push((
            build_matcher(
                sec,
                args.fixed_strings,
                args.ignore_case,
                args.smart_case,
                args.word,
                sec_ml,
            )?,
            sec_ml,
        ));
    }

    let glob_filter = GlobFilter::compile(&args.globs)?;
    let types_filter = TypesFilter::compile(&args.types)?;

    let before = if args.files_only {
        0
    } else {
        args.context.unwrap_or(args.context_before) as usize
    };
    let after = if args.files_only {
        0
    } else {
        args.context.unwrap_or(args.context_after) as usize
    };

    let mut candidates: Vec<Candidate> = Vec::new();
    let missing_mu: Mutex<Vec<String>> = Mutex::new(Vec::new());
    let skipped_oversized = AtomicU32::new(0);
    let dedup_needed = args.paths.len() > 1;
    let mut seen: BTreeSet<PathBuf> = BTreeSet::new();
    let read_errors_mu = Mutex::new(Vec::<String>::new());
    let symlinks_skipped = AtomicU32::new(0);
    let mut single_file_mode = false;

    for path_str in &args.paths {
        let p = PathBuf::from(path_str);
        if !p.exists() {
            missing_mu.lock().unwrap().push(path_str.clone());
            continue;
        }
        let md = fs::metadata(&p)?;
        if md.is_file() {
            if args.paths.len() == 1 {
                single_file_mode = true;
            }
            if dedup_needed && !seen.insert(fs::canonicalize(&p)?) {
                continue;
            }
            if args.max_filesize > 0 && md.len() > args.max_filesize {
                skipped_oversized.fetch_add(1, Ordering::Relaxed);
                continue;
            }
            let display = p.display().to_string();
            let type_ok = types_filter.as_ref().is_none_or(|tf| tf.matches(&p));
            if type_ok && glob_filter.matches(&display) {
                candidates.push(Candidate {
                    abs: p,
                    display,
                    file_size: md.len(),
                    mtime: md.modified().ok(),
                });
            }
        } else if md.is_dir() {
            let dir_candidates = collect_dir_candidates(
                &p,
                args.hidden,
                args.no_gitignore,
                args.max_filesize,
                &glob_filter,
                types_filter.as_ref(),
                &skipped_oversized,
                &symlinks_skipped,
                &read_errors_mu,
            );
            for c in dir_candidates {
                if dedup_needed {
                    let Ok(canon) = fs::canonicalize(&c.abs) else {
                        continue;
                    };
                    if !seen.insert(canon) {
                        continue;
                    }
                }
                candidates.push(c);
            }
        }
    }

    let missing = missing_mu.into_inner().unwrap();
    let mut read_errors = read_errors_mu.into_inner().unwrap();
    let symlinks_skipped_count = symlinks_skipped.load(Ordering::Relaxed);
    let skipped_oversized_count = skipped_oversized.load(Ordering::Relaxed);
    let files_searched = candidates.len() as u32;
    let binary_files_skipped = AtomicU32::new(0);
    let raw_primary_matches_found = AtomicBool::new(false);

    let search_results: Vec<Result<Option<FileHits>, String>> = candidates
        .par_iter()
        .map(|cand| {
            let mut searcher = SearcherBuilder::new()
                .binary_detection(BinaryDetection::quit(b'\x00'))
                .multi_line(multiline)
                .before_context(before)
                .after_context(after)
                .build();
            match search_file(
                &mut searcher,
                &matcher,
                &secondary_matchers,
                cand,
                args.max_filesize,
                &binary_files_skipped,
                &raw_primary_matches_found,
            ) {
                Ok(Some(hits)) if !hits.matches.is_empty() => Ok(Some(hits)),
                Ok(_) => Ok(None),
                Err(e) => Err(format!("{}: {e}", cand.abs.display())),
            }
        })
        .collect();

    let mut all: Vec<FileHits> = Vec::new();
    for res in search_results {
        match res {
            Ok(Some(hits)) => all.push(hits),
            Ok(None) => {}
            Err(err) => read_errors.push(err),
        }
    }
    const MAX_READ_ERRORS: usize = 10;
    let read_errors_total = read_errors.len();
    if read_errors.len() > MAX_READ_ERRORS {
        read_errors.truncate(MAX_READ_ERRORS);
        read_errors.push(format!(
            "... and {} more read error(s)",
            read_errors_total - MAX_READ_ERRORS
        ));
    }
    let binary_files_skipped_count = binary_files_skipped.load(Ordering::Relaxed);
    let raw_primary_matches_found = raw_primary_matches_found.load(Ordering::Relaxed);

    // Pre-collation AST pass (zero double-reads, context preservation)
    let need_ast_filter = args.exclude_comments || args.definitions_only;
    let tier0_small_count = all
        .iter()
        .filter(|fh| fh.file_size <= 262_144 && classify_file_tier(fh).0 == 0)
        .count();
    let want_relevance_boost = args.sort == SortMode::Relevance && tier0_small_count <= 50;
    if !all.is_empty() && (need_ast_filter || want_relevance_boost) {
        all.par_iter_mut().for_each(|fh| {
            if !need_ast_filter && (fh.file_size > 262_144 || classify_file_tier(fh).0 != 0) {
                return;
            }
            let Ok(bytes) = fs::read(&fh.abs_path) else {
                return;
            };
            let source = String::from_utf8_lossy(&bytes);
            if let Some(infos) = analyze_file_matches(&fh.abs_path, &source, &fh.matches) {
                let mut info_iter = infos.into_iter();
                for m in &mut fh.matches {
                    for s in &mut m.spans {
                        s.ast_info = info_iter.next();
                    }
                    if !need_ast_filter {
                        select_best_span(m);
                    }
                }
                if need_ast_filter {
                    let before_len = fh.matches.len();
                    fh.matches.retain_mut(|m| {
                        m.spans.retain(|s| {
                            let kind = s.ast_info.as_ref().map(|i| i.kind);
                            if args.exclude_comments && kind == Some(MatchKind::Comment) {
                                return false;
                            }
                            if args.definitions_only && kind != Some(MatchKind::Definition) {
                                return false;
                            }
                            true
                        });
                        if m.spans.is_empty() {
                            return false;
                        }
                        select_best_span(m);
                        true
                    });
                    if fh.matches.len() < before_len && (before > 0 || after > 0) {
                        recompute_context(&source, &mut fh.matches, before, after);
                    }
                }
            } else if args.definitions_only {
                fh.matches.clear();
            }
        });
        all.retain(|fh| !fh.matches.is_empty());
    }

    // Zero-match diagnostics
    let hint: Option<String> = if all.is_empty() && !(files_searched == 0 && !missing.is_empty()) {
        run_zero_match_probes(
            &args,
            multiline,
            &secondary_matchers,
            raw_primary_matches_found,
            &glob_filter,
            types_filter.as_ref(),
        )
        .or_else(|| {
            if symlinks_skipped_count > 0 && files_searched == 0 {
                Some(format!(
                    "0 matches ({symlinks_skipped_count} symlink{} skipped; symlinks are not followed by default — search the symlink target directory directly)",
                    if symlinks_skipped_count == 1 { "" } else { "s" }
                ))
            } else {
                None
            }
        })
    } else {
        None
    };

    sort_file_hits(&mut all, args.sort);

    let per_file_cap = args
        .per_file_cap
        .unwrap_or(if single_file_mode { 200 } else { 20 }) as usize;

    let format_mode = if args.files_only {
        FormatMode::FilesOnly
    } else if args.json {
        if args.no_hash {
            FormatMode::PlainLineBar
        } else {
            FormatMode::Hashline
        }
    } else {
        FormatMode::PlainColon
    };

    if args.files_only {
        let (visible_groups, total_matches, file_match_counts, limit_reached) =
            collate_files_only(all, args.skip as usize, args.limit as usize);
        let mut content = format_output_with_notes(
            &visible_groups,
            single_file_mode,
            &missing,
            &read_errors,
            hint.as_deref(),
            format_mode,
            &file_match_counts,
            0,
            before,
            after,
            false,
            args.json,
        );
        if !visible_groups.is_empty() && !missing.is_empty() {
            content.push_str(&format!(
                "\nSkipped missing paths: {}\n",
                missing.join(", ")
            ));
        }
        let file_count = visible_groups.len();
        let match_count: u32 = visible_groups
            .iter()
            .filter_map(|g| file_match_counts.get(&g.relative_path).copied())
            .sum();
        let next = args.skip as usize + file_count;
        let note = if limit_reached {
            if args.json {
                format!(
                    "\n[showing {file_count} of {} matching files; continue with skip: {next}]\n",
                    file_match_counts.len()
                )
            } else {
                format!(
                    "\n[showing {file_count} of {} matching files; continue with --skip {next}]\n",
                    file_match_counts.len()
                )
            }
        } else {
            String::new()
        };
        content.push_str(&note);

        let result = crate::compress::tee::truncate_with_tee(crate::compress::tee::TruncateRequest {
            content: &content,
            original: if args.json { None } else { Some(&content) },
            head_lines: 2,
            tail_lines: 1,
            tee_dir: None,
            max_bytes: None,
        })?;
        if !args.json {
            crate::proto::write_stdout_str(&result.content)?;
            return Ok(());
        }
        return proto::emit(
            &result.content,
            json!({
                "truncated": result.truncated,
                "pattern": args.pattern,
                "filesOnly": true,
                "matchCount": match_count,
                "totalMatches": total_matches,
                "fileCount": file_count,
                "filesSearched": files_searched,
                "files": visible_groups.iter().map(|g| &g.relative_path).collect::<Vec<_>>(),
                "fileMatches": file_match_counts,
                "matches": [],
                "limitReached": limit_reached,
                "missingPaths": missing,
                "readErrors": read_errors,
                "hint": hint,
                "skippedOversized": skipped_oversized_count,
                "binaryFilesSkipped": binary_files_skipped_count,
            }),
        );
    }

    let collated = collate_stream(all, per_file_cap, args.skip as usize, args.limit as usize);

    // Post-collation --scope-context pass (only on visible files)
    let mut visible_groups = build_groups_from_prefix(&collated.files_meta, &collated.stream);
    if args.scope_context && !visible_groups.is_empty() {
        visible_groups.par_iter_mut().for_each(|fh| {
            if fh.matches.iter().all(|m| m.ast_info.is_some()) {
                return;
            }
            let Ok(bytes) = fs::read(&fh.abs_path) else {
                return;
            };
            let source = String::from_utf8_lossy(&bytes);
            if let Some(infos) = analyze_file_matches(&fh.abs_path, &source, &fh.matches) {
                let mut info_iter = infos.into_iter();
                for m in &mut fh.matches {
                    for s in &mut m.spans {
                        s.ast_info = info_iter.next();
                    }
                    select_best_span(m);
                }
            }
        });
    }

    if !args.json {
        let full = render_page(
            &visible_groups,
            single_file_mode,
            &missing,
            &read_errors,
            hint.as_deref(),
            format_mode,
            &collated.file_match_counts,
            0,
            before,
            after,
            args.scope_context,
            args.skip as usize,
            collated.total_matches,
            collated.limit_reached,
            false,
        );
        let content = render_page(
            &visible_groups,
            single_file_mode,
            &missing,
            &read_errors,
            hint.as_deref(),
            format_mode,
            &collated.file_match_counts,
            args.max_columns as usize,
            before,
            after,
            args.scope_context,
            args.skip as usize,
            collated.total_matches,
            collated.limit_reached,
            false,
        );
        let result = crate::compress::tee::truncate_with_tee(crate::compress::tee::TruncateRequest {
            content: &content,
            original: Some(&full),
            head_lines: 2,
            tail_lines: 1,
            tee_dir: None,
            max_bytes: None,
        })?;
        crate::proto::write_stdout_str(&result.content)?;
        return Ok(());
    }

    // Lossless boundary-aware output budgeting in --json mode
    // Attach updated MatchRecords computed during --scope-context back onto collated.stream if we need prefix slicing
    let stream_with_ast: Vec<(usize, MatchRecord)> = if args.scope_context && !visible_groups.is_empty() {
        let fidx_by_path: BTreeMap<&str, usize> = collated
            .files_meta
            .iter()
            .enumerate()
            .map(|(idx, meta)| (meta.relative_path.as_str(), idx))
            .collect();
        let mut per_file_queues: BTreeMap<usize, VecDeque<MatchRecord>> = BTreeMap::new();
        for g in &visible_groups {
            if let Some(&fidx) = fidx_by_path.get(g.relative_path.as_str()) {
                per_file_queues.insert(fidx, g.matches.iter().cloned().collect());
            }
        }
        collated
            .stream
            .into_iter()
            .map(|(fidx, m)| {
                let updated = per_file_queues
                    .get_mut(&fidx)
                    .and_then(|q| q.pop_front())
                    .unwrap_or(m);
                (fidx, updated)
            })
            .collect()
    } else {
        collated.stream
    };

    let budget = crate::compress::tee::output_budget();
    let max_cols = args.max_columns as usize;
    let total_emitted = stream_with_ast.len();

    let mut chosen_groups = visible_groups;
    let mut chosen_limit_reached = collated.limit_reached;
    let mut budget_truncated = false;

    let mut content = render_page(
        &chosen_groups,
        single_file_mode,
        &missing,
        &read_errors,
        hint.as_deref(),
        format_mode,
        &collated.file_match_counts,
        max_cols,
        before,
        after,
        args.scope_context,
        args.skip as usize,
        collated.total_matches,
        chosen_limit_reached,
        args.json,
    );

    let mut effective_max_cols = max_cols;
    if total_emitted >= 1 && content.len() > budget {
        let mut best_k = 1usize;
        if total_emitted > 1 {
            let mut lo = 1usize;
            let mut hi = total_emitted - 1;
            while lo <= hi {
                let mid = lo + (hi - lo) / 2;
                let cand_groups =
                    build_groups_from_prefix(&collated.files_meta, &stream_with_ast[..mid]);
                let cand_content = render_page(
                    &cand_groups,
                    single_file_mode,
                    &missing,
                    &read_errors,
                    hint.as_deref(),
                    format_mode,
                    &collated.file_match_counts,
                    max_cols,
                    before,
                    after,
                    args.scope_context,
                    args.skip as usize,
                    collated.total_matches,
                    true,
                    args.json,
                );
                if cand_content.len() <= budget {
                    best_k = mid;
                    lo = mid + 1;
                } else {
                    if mid == 0 {
                        break;
                    }
                    hi = mid - 1;
                }
            }
            chosen_groups =
                build_groups_from_prefix(&collated.files_meta, &stream_with_ast[..best_k]);
            chosen_limit_reached = true;
            budget_truncated = true;
            content = render_page(
                &chosen_groups,
                single_file_mode,
                &missing,
                &read_errors,
                hint.as_deref(),
                format_mode,
                &collated.file_match_counts,
                max_cols,
                before,
                after,
                args.scope_context,
                args.skip as usize,
                collated.total_matches,
                chosen_limit_reached,
                args.json,
            );
        }

        if best_k == 1 && content.len() > budget {
            for g in &mut chosen_groups {
                for m in &mut g.matches {
                    m.context_before.clear();
                    m.context_after.clear();
                }
            }
            let mut fallback_width = if max_cols == 0 { 1024 } else { max_cols };
            chosen_limit_reached = total_emitted > 1 || collated.limit_reached;
            budget_truncated = true;
            loop {
                content = render_page(
                    &chosen_groups,
                    single_file_mode,
                    &missing,
                    &read_errors,
                    hint.as_deref(),
                    format_mode,
                    &collated.file_match_counts,
                    fallback_width,
                    0,
                    0,
                    args.scope_context,
                    args.skip as usize,
                    collated.total_matches,
                    chosen_limit_reached,
                    args.json,
                );
                effective_max_cols = fallback_width;
                if content.len() <= budget || fallback_width <= 32 {
                    break;
                }
                fallback_width = (fallback_width / 2).max(32);
            }
        }
    }

    let file_count = chosen_groups.len();
    let match_count: u32 = chosen_groups.iter().map(|g| g.matches.len() as u32).sum();

    let structured_matches: Vec<serde_json::Value> = chosen_groups
        .iter()
        .flat_map(|g| {
            g.matches.iter().map(|m| {
                let matched_line = m
                    .line
                    .split('\n')
                    .nth(m.match_line_offset as usize)
                    .unwrap_or(&m.line)
                    .trim_end_matches('\r');
                let (windowed_text, _) = if effective_max_cols > 0 {
                    window_matched_line(
                        matched_line,
                        effective_max_cols,
                        m.column.saturating_sub(1) as usize,
                        m.match_len_chars as usize,
                    )
                } else {
                    (matched_line.to_string(), false)
                };
                let mut obj = serde_json::Map::new();
                obj.insert("path".into(), json!(g.relative_path));
                obj.insert(
                    "line".into(),
                    json!(m.line_number + m.match_line_offset as u64),
                );
                obj.insert("column".into(), json!(m.column));
                obj.insert("text".into(), json!(windowed_text));
                if let Some(ref info) = m.ast_info {
                    obj.insert("kind".into(), json!(info.kind.as_str()));
                    if args.scope_context {
                        let scopes: Vec<serde_json::Value> = info
                            .scopes
                            .iter()
                            .map(|s| {
                                let text = if effective_max_cols > 0 {
                                    truncate(&s.text, effective_max_cols).0
                                } else {
                                    s.text.clone()
                                };
                                json!({ "line": s.line, "text": text })
                            })
                            .collect();
                        obj.insert("scope".into(), json!(scopes));
                    }
                }
                serde_json::Value::Object(obj)
            })
        })
        .collect();

    proto::emit(
        &content,
        json!({
            "truncated": budget_truncated,
            "pattern": args.pattern,
            "filesOnly": false,
            "matchCount": match_count,
            "totalMatches": collated.total_matches,
            "fileCount": file_count,
            "filesSearched": files_searched,
            "files": chosen_groups.iter().map(|g| &g.relative_path).collect::<Vec<_>>(),
            "fileMatches": collated.file_match_counts,
            "matches": structured_matches,
            "limitReached": chosen_limit_reached,
            "missingPaths": missing,
            "readErrors": read_errors,
            "hint": hint,
            "skippedOversized": skipped_oversized_count,
            "binaryFilesSkipped": binary_files_skipped_count,
        }),
    )
}

#[allow(clippy::too_many_arguments)]
#[allow(clippy::too_many_arguments)]
fn collect_dir_candidates(
    root: &Path,
    hidden: bool,
    no_gitignore: bool,
    max_filesize: u64,
    glob_filter: &GlobFilter,
    types_filter: Option<&TypesFilter>,
    skipped_oversized: &AtomicU32,
    symlinks_skipped: &AtomicU32,
    read_errors_mu: &Mutex<Vec<String>>,
) -> Vec<Candidate> {
    let mut wb = WalkBuilder::new(root);
    wb.hidden(!hidden)
        .git_ignore(!no_gitignore)
        .git_exclude(!no_gitignore)
        .git_global(!no_gitignore)
        .filter_entry(|entry| entry.file_name() != ".git");
    if let Some(tf) = types_filter {
        wb.types(tf.types.clone());
    }
    let collected = Mutex::new(Vec::new());
    wb.build_parallel().run(|| {
        struct Batch<'a> {
            items: Vec<Candidate>,
            out: &'a Mutex<Vec<Candidate>>,
        }
        impl Drop for Batch<'_> {
            fn drop(&mut self) {
                if !self.items.is_empty() {
                    let mut guard = self.out.lock().unwrap();
                    guard.append(&mut self.items);
                }
            }
        }
        let mut batch = Batch {
            items: Vec::new(),
            out: &collected,
        };
        Box::new(move |entry_res| {
            let entry = match entry_res {
                Ok(e) => e,
                Err(e) => {
                    read_errors_mu.lock().unwrap().push(e.to_string());
                    return WalkState::Continue;
                }
            };
            if entry.file_type().map(|t| t.is_symlink()).unwrap_or(false) {
                symlinks_skipped.fetch_add(1, Ordering::Relaxed);
                return WalkState::Continue;
            }
            if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                return WalkState::Continue;
            }
            let Ok(emd) = entry.metadata() else {
                return WalkState::Continue;
            };
            if max_filesize > 0 && emd.len() > max_filesize {
                skipped_oversized.fetch_add(1, Ordering::Relaxed);
                return WalkState::Continue;
            }
            let abs = entry.into_path();
            let display = abs.display().to_string();
            let rel_for_glob = abs
                .strip_prefix(root)
                .map(|r| r.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| display.replace('\\', "/"));
            if glob_filter.matches(&rel_for_glob) {
                batch.items.push(Candidate {
                    abs,
                    display,
                    file_size: emd.len(),
                    mtime: emd.modified().ok(),
                });
            }
            WalkState::Continue
        })
    });
    collected.into_inner().unwrap()
}

#[allow(clippy::too_many_arguments)]
fn render_page(
    visible_groups: &[FileHits],
    single_file_mode: bool,
    missing: &[String],
    read_errors: &[String],
    hint: Option<&str>,
    format_mode: FormatMode,
    file_match_counts: &BTreeMap<String, u32>,
    width: usize,
    before: usize,
    after: usize,
    scope_context: bool,
    skip: usize,
    total_matches: u32,
    limit_reached: bool,
    tool_mode: bool,
) -> String {
    let mut content = format_output_with_notes(
        visible_groups,
        single_file_mode,
        missing,
        read_errors,
        hint,
        format_mode,
        file_match_counts,
        width,
        before,
        after,
        scope_context,
        tool_mode,
    );
    if !visible_groups.is_empty() && !missing.is_empty() {
        content.push_str(&format!(
            "\nSkipped missing paths: {}\n",
            missing.join(", ")
        ));
    }
    let match_count: u32 = visible_groups.iter().map(|g| g.matches.len() as u32).sum();
    let next = skip + match_count as usize;
    if limit_reached {
        if tool_mode {
            content.push_str(&format!(
                "\n[showing {match_count} of {total_matches} matches; continue with skip: {next}]\n"
            ));
        } else {
            content.push_str(&format!(
                "\n[showing {match_count} of {total_matches} matches; continue with --skip {next}]\n"
            ));
        }
    }
    content
}

#[derive(Clone)]
struct FileHits {
    relative_path: String,
    abs_path: PathBuf,
    file_size: u64,
    mtime: Option<SystemTime>,
    matches: Vec<MatchRecord>,
}

#[derive(Clone)]
struct MatchSpan {
    line_offset: u32,
    column: u32,
    match_len_chars: u32,
    byte_col: u32,
    byte_end_col: u32,
    ast_info: Option<LineAstInfo>,
}

#[derive(Clone)]
struct MatchRecord {
    line_number: u64,
    line: String,
    column: u32,
    match_len_chars: u32,
    match_line_offset: u32,
    byte_col: u32,
    byte_end_col: u32,
    spans: Vec<MatchSpan>,
    context_before: Vec<ContextLine>,
    context_after: Vec<ContextLine>,
    ast_info: Option<LineAstInfo>,
}

fn match_kind_priority(kind: MatchKind) -> u8 {
    match kind {
        MatchKind::Definition => 3,
        MatchKind::Code => 2,
        MatchKind::StringLiteral => 1,
        MatchKind::Comment => 0,
    }
}

fn select_best_span(m: &mut MatchRecord) {
    let mut best: Option<&MatchSpan> = None;
    let mut best_prio = 0u8;
    for s in &m.spans {
        let prio = s
            .ast_info
            .as_ref()
            .map_or(0, |info| match_kind_priority(info.kind));
        if best.is_none() || prio > best_prio {
            best = Some(s);
            best_prio = prio;
        }
    }
    if let Some(b) = best {
        m.match_line_offset = b.line_offset;
        m.column = b.column;
        m.match_len_chars = b.match_len_chars;
        m.byte_col = b.byte_col;
        m.byte_end_col = b.byte_end_col;
        m.ast_info = b.ast_info.clone();
    }
}

fn analyze_file_matches(
    abs_path: &Path,
    source: &str,
    matches: &[MatchRecord],
) -> Option<Vec<LineAstInfo>> {
    let total_spans: usize = matches.iter().map(|m| m.spans.len()).sum();
    let mut targets = Vec::with_capacity(total_spans);
    for m in matches {
        for s in &m.spans {
            targets.push(LineTarget {
                line: m.line_number + s.line_offset as u64,
                byte_col: s.byte_col as usize,
                byte_end_col: s.byte_end_col as usize,
            });
        }
    }
    pi_ast::scope::analyze_lines(abs_path, source, &targets)
}

#[derive(Clone)]
struct ContextLine {
    line_number: u64,
    line: String,
}

fn recompute_context(source: &str, matches: &mut [MatchRecord], before: usize, after: usize) {
    let trimmed = source.strip_suffix('\n').unwrap_or(source);
    let lines: Vec<&str> = if trimmed.is_empty() {
        Vec::new()
    } else {
        trimmed
            .split('\n')
            .map(|l| l.trim_end_matches('\r'))
            .collect()
    };
    for m in matches {
        let i = m.line_number.saturating_sub(1) as usize;
        let end = i + m.line.split('\n').count().max(1);
        m.context_before = (i.saturating_sub(before)..i)
            .filter_map(|n| {
                lines.get(n).map(|l| ContextLine {
                    line_number: n as u64 + 1,
                    line: (*l).to_string(),
                })
            })
            .collect();
        m.context_after = (end..end.saturating_add(after).min(lines.len()))
            .filter_map(|n| {
                lines.get(n).map(|l| ContextLine {
                    line_number: n as u64 + 1,
                    line: (*l).to_string(),
                })
            })
            .collect();
    }
}

fn search_file(
    searcher: &mut Searcher,
    matcher: &RegexMatcher,
    secondary_matchers: &[(RegexMatcher, bool)],
    cand: &Candidate,
    max_filesize: u64,
    binary_files_skipped: &AtomicU32,
    raw_primary_matches_found: &AtomicBool,
) -> anyhow::Result<Option<FileHits>> {
    let mut collector = Collector {
        matcher,
        matches: Vec::new(),
        pending_before: Vec::new(),
        binary_skipped: false,
    };
    searcher
        .search_path(matcher, &cand.abs, &mut collector)
        .map_err(|e| anyhow::anyhow!("search failed: {e}"))?;
    if collector.binary_skipped {
        binary_files_skipped.fetch_add(1, Ordering::Relaxed);
        return Ok(None);
    }
    if collector.matches.is_empty() {
        return Ok(None);
    }
    raw_primary_matches_found.store(true, Ordering::Relaxed);
    if !secondary_matchers.is_empty() {
        let mut buf = Vec::new();
        let mut f = fs::File::open(&cand.abs)?;
        if max_filesize > 0 {
            f.take(max_filesize + 1).read_to_end(&mut buf)?;
        } else {
            f.read_to_end(&mut buf)?;
        }
        for (sec, sec_ml) in secondary_matchers {
            let mut sec_searcher = SearcherBuilder::new()
                .binary_detection(BinaryDetection::quit(b'\x00'))
                .multi_line(*sec_ml)
                .build();
            let mut sink = EarlyExitSink { found: false };
            sec_searcher
                .search_slice(sec, &buf, &mut sink)
                .map_err(|e| anyhow::anyhow!("secondary search failed: {e}"))?;
            if !sink.found {
                return Ok(None);
            }
        }
    }
    Ok(Some(FileHits {
        relative_path: cand.display.clone(),
        abs_path: cand.abs.clone(),
        file_size: cand.file_size,
        mtime: cand.mtime,
        matches: collector.matches,
    }))
}

struct EarlyExitSink {
    found: bool,
}

impl Sink for EarlyExitSink {
    type Error = io::Error;
    fn matched(
        &mut self,
        _s: &Searcher,
        _m: &SinkMatch<'_>,
    ) -> std::result::Result<bool, io::Error> {
        self.found = true;
        Ok(false)
    }
}

struct BinarySafeProbeSink {
    found: bool,
}

impl Sink for BinarySafeProbeSink {
    type Error = io::Error;
    fn matched(
        &mut self,
        _s: &Searcher,
        _m: &SinkMatch<'_>,
    ) -> std::result::Result<bool, io::Error> {
        self.found = true;
        Ok(true)
    }
    fn finish(
        &mut self,
        _s: &Searcher,
        finish: &SinkFinish,
    ) -> std::result::Result<(), io::Error> {
        if finish.binary_byte_offset().is_some() {
            self.found = false;
        }
        Ok(())
    }
}

struct Collector<'a> {
    matcher: &'a RegexMatcher,
    matches: Vec<MatchRecord>,
    pending_before: Vec<ContextLine>,
    binary_skipped: bool,
}

impl Sink for Collector<'_> {
    type Error = io::Error;
    fn matched(
        &mut self,
        _s: &Searcher,
        m: &SinkMatch<'_>,
    ) -> std::result::Result<bool, io::Error> {
        let bytes = m.bytes();
        let mut spans = Vec::new();
        let _ = self.matcher.find_iter(bytes, |mat| {
            if mat.start() == bytes.len() && bytes.ends_with(b"\n") {
                return true;
            }
            let mut eff_start = mat.start();
            while eff_start < mat.end() && matches!(bytes[eff_start], b'\r' | b'\n') {
                eff_start += 1;
            }
            if eff_start == mat.end() {
                eff_start = mat.start();
            }
            let prefix = &bytes[..eff_start];
            let line_offset = prefix.iter().filter(|&&b| b == b'\n').count() as u32;
            let line_start = prefix
                .iter()
                .rposition(|&b| b == b'\n')
                .map_or(0, |idx| idx + 1);
            let line_end = bytes[eff_start..]
                .iter()
                .position(|&b| b == b'\n')
                .map_or(bytes.len(), |idx| eff_start + idx)
                .min(bytes.len());
            let line_bytes = &bytes[line_start..line_end];
            let line_bytes_trimmed = line_bytes.strip_suffix(b"\r").unwrap_or(line_bytes);
            let b_col = (eff_start - line_start).min(line_bytes_trimmed.len());
            let b_end = (mat.end().min(line_end) - line_start)
                .max(b_col)
                .min(line_bytes_trimmed.len());
            let prefix_lossy = String::from_utf8_lossy(&line_bytes_trimmed[..b_col]);
            let match_lossy = String::from_utf8_lossy(&line_bytes_trimmed[b_col..b_end]);
            let col = prefix_lossy.chars().count() as u32 + 1;
            let len_chars = match_lossy.chars().count() as u32;
            let byte_col = prefix_lossy.len() as u32;
            let byte_end_col = (prefix_lossy.len() + match_lossy.len()) as u32;
            spans.push(MatchSpan {
                line_offset,
                column: col,
                match_len_chars: len_chars,
                byte_col,
                byte_end_col,
                ast_info: None,
            });
            true
        });

        let (column, match_len_chars, match_line_offset, byte_col, byte_end_col) =
            if let Some(first) = spans.first() {
                (
                    first.column,
                    first.match_len_chars,
                    first.line_offset,
                    first.byte_col,
                    first.byte_end_col,
                )
            } else {
                (1, 0, 0, 0, 0)
            };

        let raw = bytes_to_string(bytes);
        self.matches.push(MatchRecord {
            line_number: m.line_number().unwrap_or(0),
            line: raw,
            column,
            match_len_chars,
            match_line_offset,
            byte_col,
            byte_end_col,
            spans,
            context_before: std::mem::take(&mut self.pending_before),
            context_after: Vec::new(),
            ast_info: None,
        });
        Ok(true)
    }

    fn context(
        &mut self,
        _s: &Searcher,
        c: &SinkContext<'_>,
    ) -> std::result::Result<bool, io::Error> {
        let raw = bytes_to_string(c.bytes());
        let cl = ContextLine {
            line_number: c.line_number().unwrap_or(0),
            line: raw,
        };
        match c.kind() {
            SinkContextKind::Before => self.pending_before.push(cl),
            SinkContextKind::After => {
                if let Some(last) = self.matches.last_mut() {
                    last.context_after.push(cl);
                }
            }
            SinkContextKind::Other => {}
        }
        Ok(true)
    }

    fn context_break(&mut self, _s: &Searcher) -> std::result::Result<bool, io::Error> {
        self.pending_before.clear();
        Ok(true)
    }

    fn finish(
        &mut self,
        _s: &Searcher,
        finish: &SinkFinish,
    ) -> std::result::Result<(), io::Error> {
        if finish.binary_byte_offset().is_some() {
            self.matches.clear();
            self.binary_skipped = true;
        }
        Ok(())
    }
}

fn bytes_to_string(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(t) => t.trim_end_matches(['\n', '\r']).to_string(),
        Err(_) => String::from_utf8_lossy(bytes)
            .trim_end_matches(['\n', '\r'])
            .to_string(),
    }
}

fn truncate(line: &str, max_columns: usize) -> (String, bool) {
    if max_columns == 0 || line.len() <= max_columns || line.chars().count() <= max_columns {
        return (line.to_string(), false);
    }
    let mut out: String = line.chars().take(max_columns.saturating_sub(1)).collect();
    out.push('…');
    (out, true)
}

fn window_matched_line(
    line: &str,
    max_columns: usize,
    match_start_char: usize,
    match_len_chars: usize,
) -> (String, bool) {
    if max_columns == 0 || line.len() <= max_columns {
        return (line.to_string(), false);
    }
    let chars: Vec<char> = line.chars().collect();
    if chars.len() <= max_columns {
        return (line.to_string(), false);
    }
    if max_columns <= 2 {
        let mut out: String = chars.into_iter().take(max_columns.saturating_sub(1)).collect();
        out.push('…');
        return (out, true);
    }
    let m_start = match_start_char.min(chars.len());
    let m_end = m_start.saturating_add(match_len_chars).min(chars.len());
    let m_mid = m_start + (m_end - m_start) / 2;

    let mut start = m_mid.saturating_sub(max_columns / 2);
    let mut end = (start + max_columns).min(chars.len());
    if end == chars.len() {
        start = chars.len().saturating_sub(max_columns);
    }
    let ell_count = usize::from(start > 0) + usize::from(end < chars.len());
    let budget = max_columns.saturating_sub(ell_count);

    start = m_mid.saturating_sub(budget / 2);
    end = (start + budget).min(chars.len());
    if end == chars.len() {
        start = chars.len().saturating_sub(budget);
    }
    if usize::from(start > 0) + usize::from(end < chars.len()) > ell_count && end > start {
        end -= 1;
    }

    let has_left = start > 0;
    let has_right = end < chars.len();
    let mut out = String::with_capacity(max_columns + 4);
    if has_left {
        out.push('…');
    }
    out.extend(&chars[start..end]);
    if has_right {
        out.push('…');
    }
    (out, true)
}

fn classify_file_tier(fh: &FileHits) -> (u8, u8) {
    let path = Path::new(&fh.relative_path);
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy())
        .unwrap_or_default();

    // Tier 2: lockfiles, generated, minified
    if file_name.ends_with(".lock")
        || matches!(
            file_name.as_ref(),
            "Cargo.lock" | "flake.lock" | "package-lock.json" | "pnpm-lock.yaml" | "yarn.lock"
        )
        || file_name.ends_with(".min.js")
        || file_name.ends_with(".min.css")
        || file_name.ends_with(".map")
    {
        return (2, 0);
    }

    // Tier 1: tests & docs
    let is_test_or_doc_dir = path.components().any(|c| {
        matches!(
            c,
            Component::Normal(s)
                if matches!(
                    s.to_str(),
                    Some("tests" | "test" | "__tests__" | "docs" | "benches" | "examples")
                )
        )
    });
    if is_test_or_doc_dir
        || file_name.contains(".test.")
        || file_name.contains(".spec.")
        || file_name.contains("_test.")
        || file_name.ends_with(".md")
    {
        return (1, 0);
    }

    // Tier 0: production source
    let has_def = fh.matches.iter().any(|m| {
        if m.spans.is_empty() {
            m.ast_info
                .as_ref()
                .is_some_and(|i| i.kind == MatchKind::Definition)
        } else {
            m.spans.iter().any(|s| {
                s.ast_info
                    .as_ref()
                    .is_some_and(|i| i.kind == MatchKind::Definition)
            })
        }
    });
    if has_def {
        return (0, 0);
    }
    let all_comments = !fh.matches.is_empty()
        && fh.matches.iter().all(|m| {
            if m.spans.is_empty() {
                m.ast_info
                    .as_ref()
                    .is_some_and(|i| i.kind == MatchKind::Comment)
            } else {
                m.spans.iter().all(|s| {
                    s.ast_info
                        .as_ref()
                        .is_some_and(|i| i.kind == MatchKind::Comment)
                })
            }
        });
    if all_comments {
        (0, 2)
    } else {
        (0, 1)
    }
}

fn sort_file_hits(all: &mut [FileHits], mode: SortMode) {
    match mode {
        SortMode::Path => {
            all.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
        }
        SortMode::Mtime => {
            all.sort_by(|a, b| {
                b.mtime
                    .cmp(&a.mtime)
                    .then_with(|| a.relative_path.cmp(&b.relative_path))
            });
        }
        SortMode::Relevance => {
            all.sort_by(|a, b| {
                classify_file_tier(a)
                    .cmp(&classify_file_tier(b))
                    .then_with(|| b.mtime.cmp(&a.mtime))
                    .then_with(|| a.relative_path.cmp(&b.relative_path))
            });
        }
    }
}

struct FileHitsMeta {
    relative_path: String,
    abs_path: PathBuf,
    file_size: u64,
    mtime: Option<SystemTime>,
}

struct CollateResult {
    files_meta: Vec<FileHitsMeta>,
    stream: Vec<(usize, MatchRecord)>,
    total_matches: u32,
    file_match_counts: BTreeMap<String, u32>,
    limit_reached: bool,
}

fn collate_stream(
    all: Vec<FileHits>,
    per_file_cap: usize,
    skip: usize,
    limit: usize,
) -> CollateResult {
    let total_matches = all.iter().map(|f| f.matches.len() as u32).sum();
    let file_match_counts = all
        .iter()
        .map(|f| (f.relative_path.clone(), f.matches.len() as u32))
        .collect();
    let files_meta: Vec<FileHitsMeta> = all
        .iter()
        .map(|f| FileHitsMeta {
            relative_path: f.relative_path.clone(),
            abs_path: f.abs_path.clone(),
            file_size: f.file_size,
            mtime: f.mtime,
        })
        .collect();
    let mut queues: Vec<VecDeque<_>> = all.into_iter().map(|f| f.matches.into()).collect();
    let mut stream = Vec::with_capacity(limit.min(total_matches as usize));
    let mut offset = 0;
    let mut emitted = 0;
    let batch = per_file_cap.max(1);
    while queues.iter().any(|q| !q.is_empty()) && emitted < limit {
        for (i, q) in queues.iter_mut().enumerate() {
            for _ in 0..batch {
                let Some(m) = q.pop_front() else {
                    break;
                };
                if offset >= skip {
                    stream.push((i, m));
                    emitted += 1;
                }
                offset += 1;
                if emitted >= limit {
                    break;
                }
            }
            if emitted >= limit {
                break;
            }
        }
    }
    let limit_reached = skip.saturating_add(emitted) < total_matches as usize;
    CollateResult {
        files_meta,
        stream,
        total_matches,
        file_match_counts,
        limit_reached,
    }
}

fn build_groups_from_prefix(
    files_meta: &[FileHitsMeta],
    prefix: &[(usize, MatchRecord)],
) -> Vec<FileHits> {
    let mut groups: Vec<FileHits> = files_meta
        .iter()
        .map(|meta| FileHits {
            relative_path: meta.relative_path.clone(),
            abs_path: meta.abs_path.clone(),
            file_size: meta.file_size,
            mtime: meta.mtime,
            matches: Vec::new(),
        })
        .collect();
    for (file_idx, m) in prefix {
        groups[*file_idx].matches.push(m.clone());
    }
    groups.into_iter().filter(|g| !g.matches.is_empty()).collect()
}

fn run_zero_match_probes(
    args: &Args,
    multiline: bool,
    secondary_matchers: &[(RegexMatcher, bool)],
    raw_primary_matches_found: bool,
    glob_filter: &GlobFilter,
    types_filter: Option<&TypesFilter>,
) -> Option<String> {
    let deadline = Instant::now() + Duration::from_millis(1500);
    let has_post_filters =
        args.exclude_comments || args.definitions_only || !secondary_matchers.is_empty();
    let already_case_insensitive =
        args.ignore_case || (args.smart_case && !args.pattern.chars().any(char::is_uppercase));

    if !already_case_insensitive
        && !(has_post_filters && raw_primary_matches_found)
        && Instant::now() < deadline
        && probe_has_match(
            args,
            true,
            args.hidden,
            args.no_gitignore,
            multiline,
            secondary_matchers,
            glob_filter,
            types_filter,
            deadline,
        )
    {
        return Some(
            "0 matches (found case-insensitive hits; retry with ignore_case: true)".into(),
        );
    }

    if !args.hidden
        && Instant::now() < deadline
        && probe_has_match(
            args,
            args.ignore_case,
            true,
            args.no_gitignore,
            multiline,
            secondary_matchers,
            glob_filter,
            types_filter,
            deadline,
        )
    {
        return Some("0 matches (found hits in hidden files; retry with hidden: true)".into());
    }

    if !args.no_gitignore
        && Instant::now() < deadline
        && probe_has_match(
            args,
            args.ignore_case,
            args.hidden,
            true,
            multiline,
            secondary_matchers,
            glob_filter,
            types_filter,
            deadline,
        )
    {
        return Some(
            "0 matches (found hits in .gitignore'd files; retry with no_gitignore: true)".into(),
        );
    }

    None
}

fn probe_file_has_surviving_match(
    searcher: &mut Searcher,
    probe_matcher: &RegexMatcher,
    abs: &Path,
    max_filesize: u64,
    secondary_matchers: &[(RegexMatcher, bool)],
    exclude_comments: bool,
    definitions_only: bool,
) -> bool {
    if secondary_matchers.is_empty() && !exclude_comments && !definitions_only {
        let mut sink = BinarySafeProbeSink { found: false };
        return searcher.search_path(probe_matcher, abs, &mut sink).is_ok() && sink.found;
    }

    let mut collector = Collector {
        matcher: probe_matcher,
        matches: Vec::new(),
        pending_before: Vec::new(),
        binary_skipped: false,
    };
    if searcher
        .search_path(probe_matcher, abs, &mut collector)
        .is_err()
        || collector.binary_skipped
        || collector.matches.is_empty()
    {
        return false;
    }

    let mut buf = Vec::new();
    let Ok(mut f) = fs::File::open(abs) else {
        return false;
    };
    let read_res = if max_filesize > 0 {
        f.take(max_filesize + 1).read_to_end(&mut buf)
    } else {
        f.read_to_end(&mut buf)
    };
    if read_res.is_err() {
        return false;
    }

    if !secondary_matchers.is_empty() {
        for (sec, sec_ml) in secondary_matchers {
            let mut sec_searcher = SearcherBuilder::new()
                .binary_detection(BinaryDetection::quit(b'\x00'))
                .multi_line(*sec_ml)
                .build();
            let mut sink = EarlyExitSink { found: false };
            if sec_searcher.search_slice(sec, &buf, &mut sink).is_err() || !sink.found {
                return false;
            }
        }
    }

    if exclude_comments || definitions_only {
        let source = String::from_utf8_lossy(&buf);
        if let Some(infos) = analyze_file_matches(abs, &source, &collector.matches) {
            return infos.into_iter().any(|info| {
                if exclude_comments && info.kind == MatchKind::Comment {
                    return false;
                }
                if definitions_only && info.kind != MatchKind::Definition {
                    return false;
                }
                true
            });
        }
        return !definitions_only;
    }

    true
}

#[allow(clippy::too_many_arguments)]
fn probe_has_match(
    args: &Args,
    ignore_case: bool,
    hidden: bool,
    no_gitignore: bool,
    multiline: bool,
    secondary_matchers: &[(RegexMatcher, bool)],
    glob_filter: &GlobFilter,
    types_filter: Option<&TypesFilter>,
    deadline: Instant,
) -> bool {
    let Ok(probe_matcher) = build_matcher(
        &args.pattern,
        args.fixed_strings,
        ignore_case,
        args.smart_case,
        args.word,
        multiline,
    ) else {
        return false;
    };

    let found = AtomicBool::new(false);

    for path_str in &args.paths {
        if found.load(Ordering::Relaxed) || Instant::now() >= deadline {
            break;
        }
        let p = PathBuf::from(path_str);
        if !p.exists() {
            continue;
        }
        let Ok(md) = fs::metadata(&p) else {
            continue;
        };
        if md.is_file() {
            if args.max_filesize > 0 && md.len() > args.max_filesize {
                continue;
            }
            let display = p.display().to_string();
            let type_ok = types_filter.as_ref().is_none_or(|tf| tf.matches(&p));
            if type_ok && glob_filter.matches(&display) {
                let mut searcher = SearcherBuilder::new()
                    .binary_detection(BinaryDetection::quit(b'\x00'))
                    .multi_line(multiline)
                    .build();
                if probe_file_has_surviving_match(
                    &mut searcher,
                    &probe_matcher,
                    &p,
                    args.max_filesize,
                    secondary_matchers,
                    args.exclude_comments,
                    args.definitions_only,
                ) {
                    return true;
                }
            }
        } else if md.is_dir() {
            let mut wb = WalkBuilder::new(&p);
            wb.hidden(!hidden)
                .git_ignore(!no_gitignore)
                .git_exclude(!no_gitignore)
                .git_global(!no_gitignore)
                .filter_entry(|entry| entry.file_name() != ".git");
            if let Some(tf) = types_filter {
                wb.types(tf.types.clone());
            }
            let found_ref = &found;
            let matcher_ref = &probe_matcher;
            let p_ref = &p;
            let max_fs = args.max_filesize;
            wb.build_parallel().run(|| {
                let mut searcher = SearcherBuilder::new()
                    .binary_detection(BinaryDetection::quit(b'\x00'))
                    .multi_line(multiline)
                    .build();
                Box::new(move |entry_res| {
                    if found_ref.load(Ordering::Relaxed) || Instant::now() >= deadline {
                        return WalkState::Quit;
                    }
                    let Ok(entry) = entry_res else {
                        return WalkState::Continue;
                    };
                    if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                        return WalkState::Continue;
                    }
                    let Ok(emd) = entry.metadata() else {
                        return WalkState::Continue;
                    };
                    if max_fs > 0 && emd.len() > max_fs {
                        return WalkState::Continue;
                    }
                    let abs = entry.into_path();
                    let rel_for_glob = abs
                        .strip_prefix(p_ref)
                        .map(|r| r.to_string_lossy().replace('\\', "/"))
                        .unwrap_or_else(|_| abs.to_string_lossy().replace('\\', "/"));
                    if !glob_filter.matches(&rel_for_glob) {
                        return WalkState::Continue;
                    }
                    if probe_file_has_surviving_match(
                        &mut searcher,
                        matcher_ref,
                        &abs,
                        max_fs,
                        secondary_matchers,
                        args.exclude_comments,
                        args.definitions_only,
                    ) {
                        found_ref.store(true, Ordering::Relaxed);
                        return WalkState::Quit;
                    }
                    WalkState::Continue
                })
            });
        }
    }

    found.load(Ordering::Relaxed)
}

#[derive(Clone, Copy)]
enum FormatMode {
    PlainColon,
    Hashline,
    PlainLineBar,
    FilesOnly,
}

struct GlobFilter {
    includes: Option<GlobSet>,
    excludes: Option<GlobSet>,
}

impl GlobFilter {
    fn compile(patterns: &[String]) -> anyhow::Result<Self> {
        let mut inc = GlobSetBuilder::new();
        let mut exc = GlobSetBuilder::new();
        let mut has_inc = false;
        let mut has_exc = false;
        for raw in patterns {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let (is_exclude, pat) = match trimmed.strip_prefix('!') {
                Some(rest) => (true, rest.trim()),
                None => (false, trimmed),
            };
            if pat.is_empty() {
                continue;
            }
            let builder = if is_exclude {
                has_exc = true;
                &mut exc
            } else {
                has_inc = true;
                &mut inc
            };
            builder.add(Glob::new(pat)?);
            if !pat.contains('/') {
                builder.add(Glob::new(&format!("**/{pat}"))?);
            }
        }
        Ok(Self {
            includes: if has_inc { Some(inc.build()?) } else { None },
            excludes: if has_exc { Some(exc.build()?) } else { None },
        })
    }

    fn matches(&self, path: &str) -> bool {
        let normalized = path.trim_start_matches("./");
        if let Some(exc) = &self.excludes
            && exc.is_match(normalized)
        {
            return false;
        }
        if let Some(inc) = &self.includes {
            return inc.is_match(normalized);
        }
        true
    }
}

fn collate_files_only(
    all: Vec<FileHits>,
    skip: usize,
    limit: usize,
) -> (Vec<FileHits>, u32, BTreeMap<String, u32>, bool) {
    let total_matches = all.iter().map(|f| f.matches.len() as u32).sum();
    let total_files = all.len();
    let counts = all
        .iter()
        .map(|f| (f.relative_path.clone(), f.matches.len() as u32))
        .collect();
    let visible: Vec<FileHits> = all
        .into_iter()
        .skip(skip)
        .take(limit)
        .map(|f| FileHits {
            relative_path: f.relative_path,
            abs_path: f.abs_path,
            file_size: f.file_size,
            mtime: f.mtime,
            matches: Vec::new(),
        })
        .collect();
    let more = skip.saturating_add(visible.len()) < total_files;
    (visible, total_matches, counts, more)
}

struct LineEntry<'a> {
    matched: bool,
    raw: &'a str,
    is_match_start: bool,
    match_start_char: usize,
    match_len_chars: usize,
}

#[allow(clippy::too_many_arguments)]
#[allow(clippy::too_many_arguments)]
fn format_output_with_notes(
    groups: &[FileHits],
    single_file_mode: bool,
    missing: &[String],
    read_errors: &[String],
    hint: Option<&str>,
    mode: FormatMode,
    file_counts: &BTreeMap<String, u32>,
    width: usize,
    before: usize,
    after: usize,
    scope_context: bool,
    tool_mode: bool,
) -> String {
    if groups.is_empty() {
        let mut base = if let Some(h) = hint {
            format!("{h}\n")
        } else {
            "No matches found\n".to_string()
        };
        if !missing.is_empty() {
            base.push_str(&format!("Skipped paths: {}\n", missing.join(", ")));
        }
        if !read_errors.is_empty() {
            base.push_str(&format!("Read errors: {}\n", read_errors.join(", ")));
        }
        return base;
    }
    if matches!(mode, FormatMode::FilesOnly) {
        let mut out = String::new();
        for group in groups {
            let count = file_counts
                .get(&group.relative_path)
                .copied()
                .unwrap_or(0);
            out.push_str(&format!(
                "{} ({} match{})\n",
                group.relative_path,
                count,
                if count == 1 { "" } else { "es" }
            ));
        }
        return out;
    }
    let mut out = String::new();
    let mut clipped = false;
    let show_hunk_sep = before > 0 || after > 0 || scope_context;
    for group in groups {
        if !single_file_mode {
            out.push_str(&format!("# {}\n", group.relative_path));
        }
        let mut lines: BTreeMap<u64, LineEntry<'_>> = BTreeMap::new();
        if scope_context {
            for m in &group.matches {
                if let Some(ref info) = m.ast_info {
                    for sh in &info.scopes {
                        lines.entry(sh.line).or_insert(LineEntry {
                            matched: false,
                            raw: &sh.text,
                            is_match_start: false,
                            match_start_char: 0,
                            match_len_chars: 0,
                        });
                    }
                }
            }
        }
        for m in &group.matches {
            for c in m.context_before.iter().chain(&m.context_after) {
                lines.entry(c.line_number).or_insert(LineEntry {
                    matched: false,
                    raw: &c.line,
                    is_match_start: false,
                    match_start_char: 0,
                    match_len_chars: 0,
                });
            }
            for (n, raw_line) in m.line.split('\n').enumerate() {
                let line = raw_line.trim_end_matches('\r');
                let is_start = n == m.match_line_offset as usize;
                lines.insert(
                    m.line_number + n as u64,
                    LineEntry {
                        matched: true,
                        raw: line,
                        is_match_start: is_start,
                        match_start_char: if is_start {
                            m.column.saturating_sub(1) as usize
                        } else {
                            0
                        },
                        match_len_chars: if is_start {
                            m.match_len_chars as usize
                        } else {
                            0
                        },
                    },
                );
            }
        }
        let mut prev_line: Option<u64> = None;
        for (n, entry) in lines {
            if let Some(prev) = prev_line
                && n > prev + 1
                && show_hunk_sep
            {
                out.push_str(if scope_context { "⋮\n" } else { "--\n" });
            }
            prev_line = Some(n);

            let (line, truncated) = if width == 0 {
                (entry.raw.to_string(), false)
            } else if entry.is_match_start {
                window_matched_line(
                    entry.raw,
                    width,
                    entry.match_start_char,
                    entry.match_len_chars,
                )
            } else {
                truncate(entry.raw, width)
            };
            clipped |= truncated;
            match mode {
                FormatMode::Hashline => {
                    out.push_str(&format!(
                        "{}{n}{}|{line}\n",
                        if entry.matched { '*' } else { ' ' },
                        compute_line_hash(entry.raw)
                    ));
                }
                FormatMode::PlainLineBar => {
                    out.push_str(&format!(
                        "{}{n}|{line}\n",
                        if entry.matched { '*' } else { ' ' }
                    ));
                }
                FormatMode::PlainColon => {
                    out.push_str(&format!(
                        "{n}{}{line}\n",
                        if entry.matched { ':' } else { '-' }
                    ));
                }
                FormatMode::FilesOnly => {}
            }
        }
    }
    if clipped {
        if tool_mode {
            out.push_str(
                "[line widths clipped; use read(path, offset, limit) to inspect full lines]\n",
            );
        } else {
            out.push_str(
                "[line widths clipped; use --max-columns 0 or read FILE --from LINE --lines 1]\n",
            );
        }
    }
    out
}

fn ends_with_repeatable_atom(out: &str) -> bool {
    let Some(last) = out.chars().next_back() else {
        return false;
    };
    if matches!(last, '(' | '|' | '^' | '$' | '*' | '+' | '?') {
        let prefix = &out[..out.len() - last.len_utf8()];
        let bs = prefix.bytes().rev().take_while(|&b| b == b'\\').count();
        return bs % 2 == 1;
    }
    true
}

/// Escape `{...}` runs that cannot be valid `{N}`/`{N,}`/`{N,M}` repetition
/// quantifiers so they match as literal braces. Also escapes a preceding
/// `$` when it directly precedes a `{...}` literal so template-string
/// patterns like `${platform}` match as literals instead of having `$`
/// behave as an end-of-line anchor.
///
/// Preserves Unicode/hex escape sequences (`\p{...}`, `\P{...}`, `\x{...}`, `\u{...}`).
fn sanitize_braces(pattern: &str) -> String {
    let bytes: Vec<char> = pattern.chars().collect();
    let mut out = String::with_capacity(pattern.len());
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        if c == '\\' && i + 1 < bytes.len() {
            let next = bytes[i + 1];
            if matches!(next, 'p' | 'P' | 'x' | 'u')
                && i + 2 < bytes.len()
                && bytes[i + 2] == '{'
            {
                let mut j = i + 3;
                while j < bytes.len() && bytes[j] != '}' {
                    j += 1;
                }
                if j < bytes.len() {
                    out.extend(&bytes[i..=j]);
                    i = j + 1;
                    continue;
                }
            }
            out.push(c);
            out.push(next);
            i += 2;
            continue;
        }
        if c == '{' {
            let mut j = i + 1;
            while j < bytes.len() && !matches!(bytes[j], '{' | '}' | '\\') {
                j += 1;
            }
            if j < bytes.len()
                && bytes[j] == '}'
                && ends_with_repeatable_atom(&out)
                && is_repetition_body(&bytes[i + 1..j].iter().collect::<String>())
            {
                out.extend(&bytes[i..=j]);
                i = j + 1;
                continue;
            }
            if out.ends_with('$') {
                let without_dollar = &out[..out.len() - 1];
                let trailing_bs = without_dollar
                    .bytes()
                    .rev()
                    .take_while(|&b| b == b'\\')
                    .count();
                if trailing_bs % 2 == 0 {
                    out.pop();
                    out.push_str("\\$");
                }
            }
            out.push_str("\\{");
            if j < bytes.len() && bytes[j] == '}' {
                let body: String = bytes[i + 1..j].iter().collect();
                out.push_str(&body);
                out.push_str("\\}");
                i = j + 1;
            } else {
                i += 1;
            }
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

fn is_repetition_body(body: &str) -> bool {
    if body.is_empty() {
        return false;
    }
    if let Some((min_s, max_s)) = body.split_once(',') {
        if max_s.contains(',')
            || min_s.is_empty()
            || !min_s.bytes().all(|b| b.is_ascii_digit())
        {
            return false;
        }
        let Ok(min) = min_s.parse::<u32>() else {
            return false;
        };
        if min > 1000 {
            return false;
        }
        if max_s.is_empty() {
            return true;
        }
        if !max_s.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        let Ok(max) = max_s.parse::<u32>() else {
            return false;
        };
        min <= max && max <= 1000
    } else {
        body.bytes().all(|b| b.is_ascii_digit())
            && body.parse::<u32>().is_ok_and(|n| n <= 1000)
    }
}

/// Fallback for omp's "unopened/unclosed group" compile-error recovery.
/// Escape every unescaped `(` and `)` so accidental literal parens compile.
fn escape_unescaped_parens(pattern: &str) -> String {
    let bytes: Vec<char> = pattern.chars().collect();
    let mut out = String::with_capacity(pattern.len() + 8);
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        if c == '\\' && i + 1 < bytes.len() {
            out.push(c);
            out.push(bytes[i + 1]);
            i += 2;
            continue;
        }
        if c == '(' || c == ')' {
            out.push('\\');
        }
        out.push(c);
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn template_string_becomes_literal_match() {
        assert_eq!(sanitize_braces("${platform}"), "\\$\\{platform\\}");
        assert_eq!(sanitize_braces("${0}"), r"\$\{0\}");
        assert_eq!(sanitize_braces("${1}"), r"\$\{1\}");
        assert_eq!(sanitize_braces(r"\${1}"), r"\${1}");
        assert_eq!(sanitize_braces(r"\\${foo}"), r"\\\$\{foo\}");
        assert_eq!(sanitize_braces(r"\${foo}"), r"\$\{foo\}");
    }
    #[test]
    fn nested_and_invalid_braces_sanitized() {
        assert_eq!(sanitize_braces("${{ matrix.os }}"), r"\$\{\{ matrix.os \}}");
        assert_eq!(sanitize_braces("{{ .Values }}"), r"\{\{ .Values \}}");
        assert_eq!(sanitize_braces("foo{,}"), r"foo\{,\}");
        assert_eq!(sanitize_braces("a{5,2}"), r"a\{5,2\}");
        assert_eq!(sanitize_braces("a{1001}"), r"a\{1001\}");
        assert_eq!(sanitize_braces("{3}"), r"\{3\}");
        assert_eq!(sanitize_braces("a*{3}"), r"a*\{3\}");
        assert!(build_matcher("${{ matrix.os }}", false, false, false, false, false).is_ok());
        assert!(build_matcher("{{ .Values }}", false, false, false, false, false).is_ok());
    }
    #[test]
    fn real_quantifier_kept() {
        assert_eq!(sanitize_braces("a{2,4}"), "a{2,4}");
        assert_eq!(sanitize_braces("a{3}"), "a{3}");
    }
    #[test]
    fn unicode_and_hex_braces_preserved() {
        assert_eq!(sanitize_braces(r"\p{Letter}+"), r"\p{Letter}+");
        assert_eq!(sanitize_braces(r"\P{ASCII}"), r"\P{ASCII}");
        assert_eq!(sanitize_braces(r"\x{1F600}"), r"\x{1F600}");
        assert_eq!(sanitize_braces(r"\u{03C0}"), r"\u{03C0}");
    }
    #[test]
    fn dollar_anchor_kept_when_no_brace_follows() {
        assert_eq!(sanitize_braces("foo$"), "foo$");
        assert_eq!(sanitize_braces("$bar"), "$bar");
    }
    #[test]
    fn window_matched_line_centers_around_match() {
        let prefix = "a".repeat(100);
        let suffix = "b".repeat(100);
        let line = format!("{prefix}NEEDLE{suffix}");
        let (win, clipped) = window_matched_line(&line, 40, 100, 6);
        assert!(clipped);
        assert!(win.contains("NEEDLE"));
        assert!(win.starts_with('…'));
        assert!(win.ends_with('…'));
        assert_eq!(win.chars().count(), 40);
    }
}
