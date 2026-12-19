//! `pi-rs ast-grep` and `pi-rs ast-edit` — structural search and rewrite
//! across files / directories.
//!
//! Architectural notes:
//!
//! - The vendored `pi_ast::ops` module exposes the primitives (language
//!   resolution, pattern compilation with wrapped fallback, match collection,
//!   rewrite application).
//! - File discovery uses `ignore::WalkBuilder`, respects `.gitignore`, skips
//!   `.git/` unconditionally, skips hidden files by default (`--hidden` opts
//!   in), deduplicates canonical paths, and reports missing paths explicitly.
//! - `ast-grep` supports multiple `--pattern` flags and scans candidate files
//!   in parallel via `rayon`.
//! - `ast-edit` accepts structured JSON rules via `--ops-json` or `--ops-stdin`
//!   (avoiding `=>` delimiter collisions on JS/TS arrow functions, Rust match
//!   arms, and PHP arrays) as well as legacy `--op pat=>out`. It handles
//!   mixed-language directories by parsing each file in its own language and
//!   applying rules that compile for that language, and writes atomically via
//!   same-directory temp-file + rename.
//! - Both commands route rendered output through `truncate_with_tee` so large
//!   match/preview payloads respect the output byte budget with full recovery.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use ast_grep_core::{MatchStrictness, matcher::Pattern, source::Edit, tree_sitter::LanguageExt};
use clap::Args as ClapArgs;
use globset::{Glob, GlobSet, GlobSetBuilder};
use ignore::WalkBuilder;
use pi_ast::{
    SupportLang,
    ops::{self as shared_ops},
};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    compress::tee::{TruncateRequest, truncate_with_tee},
    proto,
};

const DEFAULT_FIND_LIMIT: u32 = 50;
const DEFAULT_MAX_FILES: u32 = 1000;
const DEFAULT_MAX_REPLACEMENTS: u32 = u32::MAX;
static ATOMIC_SEQ: AtomicU64 = AtomicU64::new(0);

// ─── ast-grep ──────────────────────────────────────────────────────────────

#[derive(ClapArgs, Debug)]
pub struct AstGrepArgs {
    /// Structural pattern(s) in ast-grep syntax. Repeat for multiple patterns.
    #[arg(long = "pattern", short = 'e', required = true, num_args = 1.., action = clap::ArgAction::Append)]
    pub patterns: Vec<String>,
    /// One or more files / directories. Repeat the flag for multiple targets.
    #[arg(long = "path", short = 'p', required = true, num_args = 1.., action = clap::ArgAction::Append)]
    pub paths: Vec<String>,
    /// Optional glob filter (relative to each search root).
    #[arg(long)]
    pub glob: Option<String>,
    /// Language override; otherwise inferred from each file's extension.
    #[arg(long)]
    pub lang: Option<String>,
    /// Rule selector for contextual ast-grep patterns.
    #[arg(long)]
    pub selector: Option<String>,
    /// Match strictness: cst, smart (default), ast, relaxed, signature, template.
    #[arg(long, default_value = "smart")]
    pub strictness: String,
    /// Maximum matches to return.
    #[arg(long, default_value_t = DEFAULT_FIND_LIMIT)]
    pub limit: u32,
    /// Skip the first N matches (pagination).
    #[arg(long, default_value_t = 0)]
    pub offset: u32,
    /// Include captured meta-variable bindings for every match.
    #[arg(long, default_value_t = false)]
    pub include_meta: bool,
    /// Include hidden files / directories (`.git` is always skipped).
    #[arg(long, default_value_t = false)]
    pub hidden: bool,
}

#[derive(Serialize)]
struct AstFindMatch {
    path: String,
    text: String,
    #[serde(rename = "byteStart")]
    byte_start: u32,
    #[serde(rename = "byteEnd")]
    byte_end: u32,
    #[serde(rename = "startLine")]
    start_line: u32,
    #[serde(rename = "startColumn")]
    start_column: u32,
    #[serde(rename = "endLine")]
    end_line: u32,
    #[serde(rename = "endColumn")]
    end_column: u32,
    #[serde(rename = "metaVariables", skip_serializing_if = "Option::is_none")]
    meta_variables: Option<HashMap<String, String>>,
}

pub fn grep_run(args: AstGrepArgs) -> anyhow::Result<()> {
    let patterns: Vec<&str> = args
        .patterns
        .iter()
        .map(|p| p.trim())
        .filter(|p| !p.is_empty())
        .collect();
    if patterns.is_empty() {
        anyhow::bail!("Pattern must not be empty");
    }
    let strictness = parse_strictness(&args.strictness)?;
    let explicit_lang = args
        .lang
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());

    let (candidates, missing_paths) =
        collect_candidates(&args.paths, args.glob.as_deref(), explicit_lang, args.hidden)?;
    let files_searched = candidates.len() as u32;

    // Compile each pattern per language present in the candidate set.
    let mut patterns_by_lang: HashMap<String, Vec<Pattern>> = HashMap::new();
    let mut parse_errors: Vec<String> = Vec::new();
    {
        let mut needed_langs: BTreeMap<&'static str, SupportLang> = BTreeMap::new();
        for c in &candidates {
            if let Some(lang) = c.language {
                needed_langs.entry(lang.canonical_name()).or_insert(lang);
            }
        }
        let multi_lang = needed_langs.len() > 1 && explicit_lang.is_none();
        for pat in &patterns {
            let mut compiled_anywhere = false;
            let mut per_lang_errors: Vec<String> = Vec::new();
            for lang in needed_langs.values() {
                let key = lang.canonical_name().to_string();
                match shared_ops::compile_pattern(
                    pat,
                    args.selector.as_deref(),
                    &strictness,
                    *lang,
                ) {
                    Ok(p) => {
                        compiled_anywhere = true;
                        patterns_by_lang.entry(key).or_default().push(p);
                    }
                    Err(e) => {
                        per_lang_errors.push(format!("{pat} ({key}): {e}"));
                    }
                }
            }
            if !multi_lang || !compiled_anywhere {
                parse_errors.extend(per_lang_errors);
            }
        }
    }

    let per_file: Vec<(Vec<AstFindMatch>, Vec<String>)> = candidates
        .par_iter()
        .map(|cand| {
            let Some(lang) = cand.language else {
                return (Vec::new(), Vec::new());
            };
            let lang_key = lang.canonical_name();
            let Some(compiled_list) = patterns_by_lang.get(lang_key) else {
                return (Vec::new(), Vec::new());
            };
            let source = match fs::read_to_string(&cand.absolute_path) {
                Ok(s) => s,
                Err(err) => {
                    return (
                        Vec::new(),
                        vec![format!("{}: {err}", cand.display_path)],
                    );
                }
            };
            let mut errs = Vec::new();
            let ast = lang.ast_grep(&source);
            if ast.root().dfs().any(|node| node.is_error()) {
                errs.push(format!(
                    "{}: parse error (syntax tree contains error nodes)",
                    cand.display_path
                ));
            }
            let mut matches = Vec::new();
            let mut seen_spans: BTreeSet<(usize, usize)> = BTreeSet::new();
            for compiled in compiled_list {
                for matched in ast.root().find_all(compiled.clone()) {
                    let range = matched.range();
                    if !seen_spans.insert((range.start, range.end)) {
                        continue;
                    }
                    let start = matched.start_pos();
                    let end = matched.end_pos();
                    let meta_variables = if args.include_meta {
                        Some(HashMap::<String, String>::from(matched.get_env().clone()))
                    } else {
                        None
                    };
                    matches.push(AstFindMatch {
                        path: cand.display_path.clone(),
                        text: matched.text().into_owned(),
                        byte_start: to_u32(range.start),
                        byte_end: to_u32(range.end),
                        start_line: to_u32(start.line() + 1),
                        start_column: to_u32(start.column(matched.get_node()) + 1),
                        end_line: to_u32(end.line() + 1),
                        end_column: to_u32(end.column(matched.get_node()) + 1),
                        meta_variables,
                    });
                }
            }
            (matches, errs)
        })
        .collect();

    let mut all_matches: Vec<AstFindMatch> = Vec::new();
    let mut files_with_matches: BTreeSet<String> = BTreeSet::new();
    for (matches, errs) in per_file {
        for m in matches {
            files_with_matches.insert(m.path.clone());
            all_matches.push(m);
        }
        parse_errors.extend(errs);
    }

    let total_matches = to_u32(all_matches.len());
    all_matches.sort_by(|a, b| {
        a.path
            .cmp(&b.path)
            .then(a.start_line.cmp(&b.start_line))
            .then(a.start_column.cmp(&b.start_column))
            .then(a.end_line.cmp(&b.end_line))
            .then(a.end_column.cmp(&b.end_column))
            .then(a.byte_start.cmp(&b.byte_start))
            .then(a.byte_end.cmp(&b.byte_end))
    });

    let visible: Vec<AstFindMatch> = all_matches.into_iter().skip(args.offset as usize).collect();
    let limit_reached = visible.len() > args.limit as usize;
    let page: Vec<AstFindMatch> = visible.into_iter().take(args.limit as usize).collect();

    let mut file_match_counts: BTreeMap<String, u32> = BTreeMap::new();
    for m in &page {
        *file_match_counts.entry(m.path.clone()).or_insert(0) += 1;
    }

    let raw_content = format_grep_text(
        &page,
        &file_match_counts,
        &parse_errors,
        &missing_paths,
        limit_reached,
    );
    let truncated = truncate_with_tee(TruncateRequest {
        content: &raw_content,
        original: None,
        head_lines: 2,
        tail_lines: 1,
        tee_dir: None,
        max_bytes: None,
    })?;
    let serialized: Vec<Value> = page
        .iter()
        .map(|m| serde_json::to_value(m).unwrap())
        .collect();

    proto::emit(
        &truncated.content,
        json!({
            "matches": serialized,
            "totalMatches": total_matches,
            "filesWithMatches": files_with_matches.len() as u32,
            "filesSearched": files_searched,
            "limitReached": limit_reached,
            "truncated": truncated.truncated,
            "recoveryPath": truncated.tee_path,
            "missingPaths": missing_paths,
            "parseErrors": if parse_errors.is_empty() { Value::Null } else { json!(parse_errors) },
        }),
    )
}

fn format_grep_text(
    matches: &[AstFindMatch],
    file_counts: &BTreeMap<String, u32>,
    parse_errors: &[String],
    missing_paths: &[String],
    limit_reached: bool,
) -> String {
    if matches.is_empty() {
        let mut out = String::from("No matches found");
        if !missing_paths.is_empty() {
            out.push_str(&format!(
                ".\nSkipped missing paths: {}",
                missing_paths.join(", ")
            ));
        }
        if !parse_errors.is_empty() {
            out.push_str(".\nParse issues:\n");
            for e in parse_errors.iter().take(20) {
                out.push_str("  - ");
                out.push_str(e);
                out.push('\n');
            }
            if parse_errors.len() > 20 {
                out.push_str(&format!("  ... {} more\n", parse_errors.len() - 20));
            }
        }
        return out;
    }
    let mut out = String::new();
    let mut current_file: Option<&str> = None;
    for m in matches {
        if current_file != Some(m.path.as_str()) {
            if current_file.is_some() {
                out.push('\n');
            }
            let count = file_counts.get(&m.path).copied().unwrap_or(0);
            out.push_str("# ");
            out.push_str(&m.path);
            out.push_str(&format!(
                " ({} match{})\n",
                count,
                if count == 1 { "" } else { "es" }
            ));
            current_file = Some(m.path.as_str());
        }
        out.push_str(&format!(
            "  {}:{}  {}\n",
            m.start_line,
            m.start_column,
            truncate_for_display(&m.text, 200),
        ));
        if let Some(meta) = &m.meta_variables
            && !meta.is_empty()
        {
            let mut pairs: Vec<(&String, &String)> = meta.iter().collect();
            pairs.sort_by(|a, b| a.0.cmp(b.0));
            let serialized = pairs
                .iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join(", ");
            out.push_str(&format!("    meta: {serialized}\n"));
        }
    }
    if limit_reached {
        out.push_str("\nResult limit reached; narrow paths or raise --limit.\n");
    }
    if !missing_paths.is_empty() {
        out.push_str(&format!(
            "\nSkipped missing paths: {}\n",
            missing_paths.join(", ")
        ));
    }
    if !parse_errors.is_empty() {
        out.push_str("\nParse issues:\n");
        for e in parse_errors.iter().take(20) {
            out.push_str("  - ");
            out.push_str(e);
            out.push('\n');
        }
        if parse_errors.len() > 20 {
            out.push_str(&format!("  ... {} more\n", parse_errors.len() - 20));
        }
    }
    out
}

fn truncate_for_display(text: &str, max: usize) -> String {
    let single_line: String = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = single_line.chars();
    let head: String = chars.by_ref().take(max).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

// ─── ast-edit ──────────────────────────────────────────────────────────────

#[derive(Deserialize, Debug)]
struct JsonOpRule {
    pat: String,
    out: String,
}

#[derive(ClapArgs, Debug)]
pub struct AstEditArgs {
    /// Rewrite rule in the form `pat=>out`. Repeat for multiple rules.
    /// For patterns containing `=>`, use `--ops-json` or `--ops-stdin`.
    #[arg(long = "op", num_args = 1.., action = clap::ArgAction::Append)]
    pub ops: Vec<String>,
    /// Rewrite rules as a JSON array of `{"pat": "...", "out": "..."}` objects.
    #[arg(long = "ops-json")]
    pub ops_json: Option<String>,
    /// Read rewrite rules as a JSON array of `{"pat": "...", "out": "..."}` from stdin.
    #[arg(long = "ops-stdin", default_value_t = false)]
    pub ops_stdin: bool,
    /// One or more files / directories. Repeat the flag for multiple targets.
    #[arg(long = "path", short = 'p', required = true, num_args = 1.., action = clap::ArgAction::Append)]
    pub paths: Vec<String>,
    /// Optional glob filter (relative to each search root).
    #[arg(long)]
    pub glob: Option<String>,
    /// Language override. When omitted, each file is parsed in its own inferred language.
    #[arg(long)]
    pub lang: Option<String>,
    /// Rule selector for contextual ast-grep patterns.
    #[arg(long)]
    pub selector: Option<String>,
    /// Match strictness: cst, smart (default), ast, relaxed, signature, template.
    #[arg(long, default_value = "smart")]
    pub strictness: String,
    /// Apply edits to disk (default: preview only).
    #[arg(long, default_value_t = false)]
    pub apply: bool,
    /// Cap on total replacements (all files).
    #[arg(long, default_value_t = DEFAULT_MAX_REPLACEMENTS)]
    pub max_replacements: u32,
    /// Cap on distinct files modified.
    #[arg(long, default_value_t = DEFAULT_MAX_FILES)]
    pub max_files: u32,
    /// Treat any parse error as fatal (default: collect and continue).
    #[arg(long, default_value_t = false)]
    pub fail_on_parse_error: bool,
    /// Include hidden files / directories (`.git` is always skipped).
    #[arg(long, default_value_t = false)]
    pub hidden: bool,
}

#[derive(Serialize)]
struct AstReplaceChange {
    path: String,
    before: String,
    after: String,
    #[serde(rename = "byteStart")]
    byte_start: u32,
    #[serde(rename = "byteEnd")]
    byte_end: u32,
    #[serde(rename = "deletedLength")]
    deleted_length: u32,
    #[serde(rename = "startLine")]
    start_line: u32,
    #[serde(rename = "startColumn")]
    start_column: u32,
    #[serde(rename = "endLine")]
    end_line: u32,
    #[serde(rename = "endColumn")]
    end_column: u32,
}

#[derive(Serialize, Clone)]
struct AstReplaceFileChange {
    path: String,
    count: u32,
}

pub fn edit_run(args: AstEditArgs) -> anyhow::Result<()> {
    let rewrites = collect_edit_rules(&args)?;
    if rewrites.is_empty() {
        anyhow::bail!("At least one rewrite rule is required (`--op`, `--ops-json`, or `--ops-stdin`)");
    }
    let strictness = parse_strictness(&args.strictness)?;
    let dry_run = !args.apply;
    let max_replacements = args.max_replacements.max(1);
    let max_files = args.max_files.max(1);
    let explicit_lang = args
        .lang
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());

    let (candidates, missing_paths) =
        collect_candidates(&args.paths, args.glob.as_deref(), explicit_lang, args.hidden)?;
    let files_searched = candidates.len() as u32;

    // Compile rules per language present in the candidate set (matching OMP's
    // mixed-language ast_edit behavior). When `--lang` is given, compile only
    // for that language.
    let mut needed_langs: BTreeMap<&'static str, SupportLang> = BTreeMap::new();
    if let Some(l) = explicit_lang {
        let resolved = shared_ops::resolve_supported_lang(l).map_err(|e| anyhow::anyhow!("{e}"))?;
        needed_langs.insert(resolved.canonical_name(), resolved);
    } else {
        for c in &candidates {
            if let Some(lang) = c.language {
                needed_langs.entry(lang.canonical_name()).or_insert(lang);
            }
        }
    }

    let mut parse_errors: Vec<String> = Vec::new();
    let mut compiled_by_lang: HashMap<String, Vec<(String, String, Pattern)>> = HashMap::new();
    let multi_lang = needed_langs.len() > 1 && explicit_lang.is_none();

    for (pat, out) in &rewrites {
        let mut compiled_anywhere = false;
        let mut per_lang_errors: Vec<String> = Vec::new();
        for lang in needed_langs.values() {
            let key = lang.canonical_name().to_string();
            match shared_ops::compile_pattern(pat, args.selector.as_deref(), &strictness, *lang) {
                Ok(c) => {
                    compiled_anywhere = true;
                    compiled_by_lang
                        .entry(key)
                        .or_default()
                        .push((pat.clone(), out.clone(), c));
                }
                Err(e) => {
                    if args.fail_on_parse_error && !multi_lang {
                        anyhow::bail!("{}", e);
                    }
                    per_lang_errors.push(format!("{pat} ({key}): {e}"));
                }
            }
        }
        if !compiled_anywhere {
            if args.fail_on_parse_error && !needed_langs.is_empty() {
                anyhow::bail!(
                    "{}",
                    per_lang_errors
                        .first()
                        .cloned()
                        .unwrap_or_else(|| format!("{pat}: failed to compile"))
                );
            }
            parse_errors.extend(per_lang_errors);
        } else if !multi_lang {
            parse_errors.extend(per_lang_errors);
        }
    }

    if compiled_by_lang.is_empty() {
        let mut content = if needed_langs.is_empty() {
            "No replacements made".to_string()
        } else if parse_errors.is_empty() {
            "No valid rewrite rules".to_string()
        } else {
            "All rewrite rules failed to compile".to_string()
        };
        if !missing_paths.is_empty() {
            content.push_str(&format!(
                "\nSkipped missing paths: {}",
                missing_paths.join(", ")
            ));
        }
        if !parse_errors.is_empty() {
            content.push_str("\nParse issues:\n");
            for e in parse_errors.iter().take(20) {
                content.push_str("  - ");
                content.push_str(e);
                content.push('\n');
            }
        }
        return proto::emit(
            &content,
            json!({
                "changes": [],
                "fileChanges": [],
                "totalReplacements": 0u32,
                "filesTouched": 0u32,
                "filesSearched": files_searched,
                "applied": !dry_run,
                "limitReached": false,
                "truncated": false,
                "recoveryPath": Value::Null,
                "missingPaths": missing_paths,
                "parseErrors": if parse_errors.is_empty() { Value::Null } else { json!(parse_errors) },
            }),
        );
    }

    let mut changes: Vec<AstReplaceChange> = Vec::new();
    let mut file_counts: BTreeMap<String, u32> = BTreeMap::new();
    let mut files_touched: u32 = 0;
    let mut limit_reached = false;

    'files: for cand in &candidates {
        let Some(effective_lang) = cand.language else {
            continue;
        };
        let Some(compiled_rules) = compiled_by_lang.get(effective_lang.canonical_name()) else {
            continue;
        };
        let source = match fs::read_to_string(&cand.absolute_path) {
            Ok(s) => s,
            Err(err) => {
                if args.fail_on_parse_error {
                    anyhow::bail!("{}: {err}", cand.display_path);
                }
                parse_errors.push(format!("{}: {err}", cand.display_path));
                continue;
            }
        };
        let ast = effective_lang.ast_grep(&source);
        if ast.root().dfs().any(|node| node.is_error()) {
            let msg = format!(
                "{}: parse error (syntax tree contains error nodes)",
                cand.display_path
            );
            if args.fail_on_parse_error {
                anyhow::bail!("{msg}");
            }
            parse_errors.push(msg);
            continue;
        }
        let mut file_changes: Vec<(AstReplaceChange, Edit<String>)> = Vec::new();
        let mut reached_max = false;
        'rules: for (_pat, out, compiled) in compiled_rules {
            for matched in ast.root().find_all(compiled.clone()) {
                if changes.len() + file_changes.len() >= max_replacements as usize {
                    limit_reached = true;
                    reached_max = true;
                    break 'rules;
                }
                let edit = matched.replace_by(out.as_str());
                let range = matched.range();
                let start = matched.start_pos();
                let end = matched.end_pos();
                let after = String::from_utf8(edit.inserted_text.clone()).map_err(|err| {
                    anyhow::anyhow!(
                        "{}: replacement text not valid UTF-8: {err}",
                        cand.display_path
                    )
                })?;
                file_changes.push((
                    AstReplaceChange {
                        path: cand.display_path.clone(),
                        before: matched.text().into_owned(),
                        after,
                        byte_start: to_u32(range.start),
                        byte_end: to_u32(range.end),
                        deleted_length: to_u32(edit.deleted_length),
                        start_line: to_u32(start.line() + 1),
                        start_column: to_u32(start.column(matched.get_node()) + 1),
                        end_line: to_u32(end.line() + 1),
                        end_column: to_u32(end.column(matched.get_node()) + 1),
                    },
                    edit,
                ));
            }
        }
        if file_changes.is_empty() {
            if reached_max {
                break 'files;
            }
            continue;
        }
        if files_touched >= max_files {
            limit_reached = true;
            break 'files;
        }
        files_touched = files_touched.saturating_add(1);
        file_counts.insert(cand.display_path.clone(), file_changes.len() as u32);

        if !dry_run {
            let edits: Vec<Edit<String>> = file_changes
                .iter()
                .map(|e| Edit {
                    position: e.1.position,
                    deleted_length: e.1.deleted_length,
                    inserted_text: e.1.inserted_text.clone(),
                })
                .collect();
            let written = shared_ops::apply_edits(&source, &edits)
                .map_err(|e| anyhow::anyhow!("{}: {e}", cand.display_path))?;
            if written != source {
                write_atomic(&cand.absolute_path, written.as_bytes()).map_err(|err| {
                    anyhow::anyhow!("Failed to write {}: {err}", cand.display_path)
                })?;
            }
        }
        for (change, _) in file_changes {
            changes.push(change);
        }
        if reached_max {
            break 'files;
        }
    }

    let file_changes: Vec<AstReplaceFileChange> = file_counts
        .into_iter()
        .map(|(path, count)| AstReplaceFileChange { path, count })
        .collect();

    let raw_content = format_edit_text(
        &changes,
        &file_changes,
        !dry_run,
        limit_reached,
        &missing_paths,
        &parse_errors,
    );
    let truncated = truncate_with_tee(TruncateRequest {
        content: &raw_content,
        original: None,
        head_lines: 2,
        tail_lines: 1,
        tee_dir: None,
        max_bytes: None,
    })?;
    let serialized_changes: Vec<Value> = changes
        .iter()
        .map(|c| serde_json::to_value(c).unwrap())
        .collect();
    let serialized_file_changes: Vec<Value> = file_changes
        .iter()
        .map(|c| serde_json::to_value(c).unwrap())
        .collect();

    proto::emit(
        &truncated.content,
        json!({
            "changes": serialized_changes,
            "fileChanges": serialized_file_changes,
            "totalReplacements": changes.len() as u32,
            "filesTouched": files_touched,
            "filesSearched": files_searched,
            "applied": !dry_run,
            "limitReached": limit_reached,
            "truncated": truncated.truncated,
            "recoveryPath": truncated.tee_path,
            "missingPaths": missing_paths,
            "parseErrors": if parse_errors.is_empty() { Value::Null } else { json!(parse_errors) },
        }),
    )
}

fn write_atomic(target: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let perms = fs::metadata(target).ok().map(|m| m.permissions());
    let pid = std::process::id();
    let seq = ATOMIC_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("ast-edit");
    let tmp_path = parent.join(format!(".{file_name}.pi-rs-tmp-{pid}-{seq}"));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)?;
    let write_res = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    if let Some(p) = perms {
        let _ = fs::set_permissions(&tmp_path, p);
    }
    if let Err(err) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

fn format_edit_text(
    changes: &[AstReplaceChange],
    file_changes: &[AstReplaceFileChange],
    applied: bool,
    limit_reached: bool,
    missing_paths: &[String],
    parse_errors: &[String],
) -> String {
    if changes.is_empty() {
        let mut out = String::from("No replacements made");
        if !missing_paths.is_empty() {
            out.push_str(&format!(
                "\nSkipped missing paths: {}",
                missing_paths.join(", ")
            ));
        }
        if !parse_errors.is_empty() {
            out.push_str("\nParse issues:\n");
            for e in parse_errors.iter().take(20) {
                out.push_str("  - ");
                out.push_str(e);
                out.push('\n');
            }
        }
        return out;
    }
    let mut out = String::new();
    let header = if applied { "Applied" } else { "Preview" };
    let total: u32 = file_changes.iter().map(|f| f.count).sum();
    out.push_str(&format!(
        "{header}: {} replacement{} across {} file{}.\n",
        total,
        if total == 1 { "" } else { "s" },
        file_changes.len(),
        if file_changes.len() == 1 { "" } else { "s" },
    ));
    let mut current_file: Option<&str> = None;
    let mut file_count_map: BTreeMap<&str, u32> = BTreeMap::new();
    for fc in file_changes {
        file_count_map.insert(fc.path.as_str(), fc.count);
    }
    for change in changes {
        if current_file != Some(change.path.as_str()) {
            if current_file.is_some() {
                out.push('\n');
            }
            let count = file_count_map
                .get(change.path.as_str())
                .copied()
                .unwrap_or(0);
            out.push_str("# ");
            out.push_str(&change.path);
            out.push_str(&format!(
                " ({} replacement{})\n",
                count,
                if count == 1 { "" } else { "s" }
            ));
            current_file = Some(change.path.as_str());
        }
        let before = truncate_for_display(&change.before, 120);
        let after = truncate_for_display(&change.after, 120);
        out.push_str(&format!(
            "- {}:{}  {}\n",
            change.start_line, change.start_column, before
        ));
        out.push_str(&format!(
            "+ {}:{}  {}\n",
            change.start_line, change.start_column, after
        ));
    }
    if limit_reached {
        out.push_str("\nLimit reached; narrow paths or raise --max-replacements / --max-files.\n");
    }
    if !missing_paths.is_empty() {
        out.push_str(&format!(
            "\nSkipped missing paths: {}\n",
            missing_paths.join(", ")
        ));
    }
    if !parse_errors.is_empty() {
        out.push_str("\nParse issues:\n");
        for e in parse_errors.iter().take(20) {
            out.push_str("  - ");
            out.push_str(e);
            out.push('\n');
        }
        if parse_errors.len() > 20 {
            out.push_str(&format!("  ... {} more\n", parse_errors.len() - 20));
        }
    }
    out
}

// ─── shared helpers ────────────────────────────────────────────────────────

struct Candidate {
    absolute_path: PathBuf,
    display_path: String,
    language: Option<SupportLang>,
}

fn collect_candidates(
    paths: &[String],
    glob: Option<&str>,
    explicit_lang: Option<&str>,
    hidden: bool,
) -> anyhow::Result<(Vec<Candidate>, Vec<String>)> {
    let glob_set = compile_globset(glob)?;
    let mut out: Vec<Candidate> = Vec::new();
    let mut missing: Vec<String> = Vec::new();
    let mut seen: BTreeSet<PathBuf> = BTreeSet::new();

    for path_str in paths {
        let root = PathBuf::from(path_str);
        let md = match fs::metadata(&root) {
            Ok(m) => m,
            Err(_) => {
                missing.push(path_str.clone());
                continue;
            }
        };
        if md.is_file() {
            if let Ok(canon) = fs::canonicalize(&root)
                && !seen.insert(canon)
            {
                continue;
            }
            if let Some(c) = make_candidate(&root, &root, explicit_lang, glob_set.as_ref())? {
                out.push(c);
            }
            continue;
        }
        if !md.is_dir() {
            continue;
        }
        let walker = WalkBuilder::new(&root)
            .hidden(!hidden)
            .git_ignore(true)
            .git_global(true)
            .git_exclude(true)
            .filter_entry(|entry| entry.file_name() != ".git")
            .build();
        for entry in walker.filter_map(|e| e.ok()) {
            if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                continue;
            }
            let abs = entry.into_path();
            if let Ok(canon) = fs::canonicalize(&abs)
                && !seen.insert(canon)
            {
                continue;
            }
            if let Some(c) = make_candidate(&abs, &root, explicit_lang, glob_set.as_ref())? {
                out.push(c);
            }
        }
    }

    out.sort_by(|a, b| a.display_path.cmp(&b.display_path));
    Ok((out, missing))
}

fn make_candidate(
    abs: &Path,
    base: &Path,
    explicit_lang: Option<&str>,
    glob_set: Option<&GlobSet>,
) -> anyhow::Result<Option<Candidate>> {
    if !shared_ops::is_supported_file(abs, explicit_lang) {
        return Ok(None);
    }
    // When the caller passed a single file (base == abs), preserve the input
    // path (instead of stripping to basename) so multi-file edits keep exact
    // paths; fall back to basename only if empty.
    let rel = abs.strip_prefix(base).unwrap_or(abs);
    let display = if rel.as_os_str().is_empty() {
        abs.to_string_lossy().replace('\\', "/")
    } else if base != Path::new(".") && base != Path::new("") {
        let joined = base.join(rel);
        joined.to_string_lossy().replace('\\', "/")
    } else {
        rel.to_string_lossy().replace('\\', "/")
    };
    let glob_target = if rel.as_os_str().is_empty() {
        display.as_str()
    } else {
        &rel.to_string_lossy().replace('\\', "/")
    };
    if let Some(g) = glob_set
        && !g.is_match(glob_target)
        && !g.is_match(&display)
    {
        return Ok(None);
    }
    let language = if let Some(l) = explicit_lang {
        Some(shared_ops::resolve_supported_lang(l).map_err(|e| anyhow::anyhow!("{e}"))?)
    } else {
        shared_ops::resolve_language(None, abs).ok()
    };
    Ok(Some(Candidate {
        absolute_path: abs.to_path_buf(),
        display_path: display,
        language,
    }))
}

fn compile_globset(glob: Option<&str>) -> anyhow::Result<Option<GlobSet>> {
    let Some(raw) = glob.map(str::trim).filter(|g| !g.is_empty()) else {
        return Ok(None);
    };
    let mut builder = GlobSetBuilder::new();
    builder.add(Glob::new(raw)?);
    if !raw.contains('/') {
        builder.add(Glob::new(&format!("**/{raw}"))?);
    }
    Ok(Some(builder.build()?))
}

fn parse_strictness(value: &str) -> anyhow::Result<MatchStrictness> {
    Ok(match value.trim().to_ascii_lowercase().as_str() {
        "cst" => MatchStrictness::Cst,
        "smart" => MatchStrictness::Smart,
        "ast" => MatchStrictness::Ast,
        "relaxed" => MatchStrictness::Relaxed,
        "signature" => MatchStrictness::Signature,
        "template" => MatchStrictness::Template,
        other => anyhow::bail!(
            "Unknown strictness `{other}` (cst, smart, ast, relaxed, signature, template)"
        ),
    })
}

fn collect_edit_rules(args: &AstEditArgs) -> anyhow::Result<Vec<(String, String)>> {
    let mut pairs = parse_op_rules(&args.ops)?;
    let mut seen: BTreeSet<String> = pairs.iter().map(|(p, _)| p.clone()).collect();
    if let Some(raw_json) = &args.ops_json {
        append_json_rules(raw_json, &mut pairs, &mut seen)?;
    }
    if args.ops_stdin {
        let mut buf = String::new();
        io::stdin().read_to_string(&mut buf)?;
        append_json_rules(&buf, &mut pairs, &mut seen)?;
    }
    Ok(pairs)
}

fn append_json_rules(
    raw_json: &str,
    out: &mut Vec<(String, String)>,
    seen: &mut BTreeSet<String>,
) -> anyhow::Result<()> {
    let rules: Vec<JsonOpRule> = serde_json::from_str(raw_json)
        .map_err(|e| anyhow::anyhow!("Invalid JSON rewrite rules: {e}"))?;
    for rule in rules {
        let pat = rule.pat.trim().to_string();
        if pat.is_empty() {
            anyhow::bail!("Rewrite rule `pat` must be non-empty");
        }
        if !seen.insert(pat.clone()) {
            anyhow::bail!("Duplicate rewrite pattern: {pat}");
        }
        out.push((pat, rule.out));
    }
    Ok(())
}

fn parse_op_rules(ops: &[String]) -> anyhow::Result<Vec<(String, String)>> {
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut out: Vec<(String, String)> = Vec::new();
    for raw in ops {
        let raw = raw.trim();
        if raw.is_empty() {
            anyhow::bail!("Empty --op value");
        }
        let (pat, out_text) = raw
            .split_once("=>")
            .ok_or_else(|| anyhow::anyhow!("--op `{raw}` must be in the form `pat=>out`"))?;
        let pat = pat.trim().to_string();
        let out_text = out_text.trim_start().to_string();
        if pat.is_empty() {
            anyhow::bail!("--op pattern must be non-empty");
        }
        if !seen.insert(pat.clone()) {
            anyhow::bail!("Duplicate rewrite pattern: {pat}");
        }
        out.push((pat, out_text));
    }
    Ok(out)
}

fn to_u32(value: usize) -> u32 {
    value.min(u32::MAX as usize) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_op_rule_simple() {
        let ops = vec!["foo($X)=>bar($X)".to_string()];
        let parsed = parse_op_rules(&ops).expect("parse should succeed");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].0, "foo($X)");
        assert_eq!(parsed[0].1, "bar($X)");
    }

    #[test]
    fn parse_op_rule_missing_separator_errors() {
        let ops = vec!["foo".to_string()];
        assert!(parse_op_rules(&ops).is_err());
    }

    #[test]
    fn parse_op_rule_duplicate_errors() {
        let ops = vec!["foo=>bar".to_string(), "foo=>baz".to_string()];
        assert!(parse_op_rules(&ops).is_err());
    }

    #[test]
    fn json_op_rules_allow_arrow_functions() {
        let raw = r#"[{"pat":"const $F = ($X) => $Y","out":"function $F($X) { return $Y; }"}]"#;
        let mut pairs = Vec::new();
        let mut seen = BTreeSet::new();
        append_json_rules(raw, &mut pairs, &mut seen).expect("json ops should parse");
        assert_eq!(pairs.len(), 1);
        assert_eq!(pairs[0].0, "const $F = ($X) => $Y");
        assert_eq!(pairs[0].1, "function $F($X) { return $Y; }");
    }

    #[test]
    fn strictness_aliases() {
        assert!(matches!(
            parse_strictness("smart").unwrap(),
            MatchStrictness::Smart
        ));
        assert!(matches!(
            parse_strictness("AST").unwrap(),
            MatchStrictness::Ast
        ));
        assert!(parse_strictness("brainfuck").is_err());
    }

    #[test]
    fn collect_candidates_skips_git_and_tracks_missing() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir_all(tmp.path().join(".git")).unwrap();
        fs::write(tmp.path().join(".git/sample.ts"), "console.log(1)\n").unwrap();
        fs::write(tmp.path().join("app.ts"), "console.log(2)\n").unwrap();
        let (cands, missing) = collect_candidates(
            &[
                tmp.path().to_string_lossy().into_owned(),
                tmp.path().join("nope.ts").to_string_lossy().into_owned(),
            ],
            None,
            None,
            true,
        )
        .unwrap();
        assert_eq!(cands.len(), 1);
        assert!(cands[0].display_path.ends_with("app.ts"));
        assert_eq!(missing.len(), 1);
    }

    #[test]
    fn write_atomic_replaces_content_cleanly() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("target.ts");
        fs::write(&path, "old").unwrap();
        write_atomic(&path, b"new").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "new");
        let entries: Vec<_> = fs::read_dir(tmp.path()).unwrap().collect();
        assert_eq!(entries.len(), 1);
    }
}
