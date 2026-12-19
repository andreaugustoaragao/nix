//! Rewrite oracle: maps shell commands to their pi-rs-compressed equivalents.
//!
//! Consumed by `pi-rs rewrite "<cmd>"` (the Pi `tool_call` extension API).
//! The Pi TS extension funnels bash commands through [`rewrite()`].
//!
//! Behavior (compound-aware and pipeline-safe):
//!
//! 1. Collapse POSIX line continuations (`\` followed by `\n` or `\r\n`) outside
//!    single quotes so wrapped commands like multiline `nix build ... \` can be
//!    rewritten cleanly.
//! 2. Bail to [`Decision::Passthrough`] if raw newlines, unbalanced quotes,
//!    comments, or shell control-flow keywords (`if`/`for`/`while`/`case`/...)
//!    remain.
//! 3. Split on top-level unquoted `&&`, `||`, and `;` into segments, keeping
//!    each separator verbatim.
//! 4. For each segment independently:
//!    - Peel leading POSIX `NAME=VALUE` env assignments (kept verbatim).
//!    - Peel an optional trailing `2>&1` redirection (kept verbatim).
//!    - If the remaining core command contains any unquoted shell operator or
//!      expansion (`|`, `&`, `<`, `>`, `` ` ``, `$(`, `$`, `*`, `?`, `[`, `{`,
//!      `~`, `(`, `)`), keep the segment verbatim.
//!    - Tokenize via [`shell_words::split`], preserve explicit `/` paths,
//!      check [`config::Config::exclude`], look up [`rules::RULES`], and apply
//!      [`rules::Rule::argv_compatible`].
//!    - Replace `argv[0]` with `pi-rs <rule.subcmd>` and re-emit via
//!      [`shell_words::join`].
//! 5. Return [`Decision::Rewrite`] when at least one segment changed; otherwise
//!    [`Decision::Passthrough`].
//!
//! Wrappers that *do* accept anything (`git`, `cargo`, `gh`, …) leave
//! `argv_compatible = None` and rely on their internal external-subcommand
//! / trailing-var-arg passthrough.

pub mod config;
pub mod rules;

use config::Config;
use rules::{RULES, Rule};

/// Outcome of a rewrite lookup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// No rule matched, argv[0] was excluded, tokenization failed, or the
    /// rule's `argv_compatible` predicate rejected the shape.
    Passthrough,
    /// A rule matched. The rewritten command string is provided.
    Rewrite(String),
}

/// Apply the rewrite oracle to a shell command string.
///
/// See module-level docs for the full algorithm. Uses the global
/// [`RULES`] table; for unit-testable variants see [`rewrite_with_rules`].
pub fn rewrite(command: &str, config: &Config) -> Decision {
    rewrite_with_rules(command, RULES, config)
}

/// Variant of [`rewrite`] that takes the rules table explicitly. Used by
/// tests so coverage doesn't depend on the populated state of [`RULES`].
pub fn rewrite_with_rules(command: &str, rules: &[Rule], config: &Config) -> Decision {
    if rules.is_empty() {
        return Decision::Passthrough;
    }

    let normalized = collapse_line_continuations(command);
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Decision::Passthrough;
    }

    // Raw newlines, comments, unbalanced quotes, or shell control-flow blocks
    // stay untouched so we never disturb scripts or heredocs.
    let Some(parts) = split_compound_segments(trimmed) else {
        return Decision::Passthrough;
    };

    let mut out = String::with_capacity(trimmed.len() + 16);
    let mut changed = false;

    for (seg, sep) in parts {
        if let Some(rewritten) = rewrite_segment(seg, rules, config) {
            out.push_str(&rewritten);
            changed = true;
        } else {
            out.push_str(seg);
        }
        out.push_str(sep);
    }

    if changed {
        Decision::Rewrite(out)
    } else {
        Decision::Passthrough
    }
}

/// Remove POSIX `\` + newline line continuations outside single quotes.
fn collapse_line_continuations(command: &str) -> String {
    if !command.contains('\n') && !command.contains('\r') {
        return command.to_owned();
    }
    let bytes = command.as_bytes();
    let mut out = String::with_capacity(command.len());
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;
    while i < bytes.len() {
        let c = bytes[i];
        if in_single {
            if c == b'\'' {
                in_single = false;
            }
            out.push(c as char);
            i += 1;
            continue;
        }
        if c == b'\\' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                i += 2;
                continue;
            }
            if i + 2 < bytes.len() && bytes[i + 1] == b'\r' && bytes[i + 2] == b'\n' {
                i += 3;
                continue;
            }
            if i + 1 < bytes.len() {
                // Keep non-continuation escape pair intact (UTF-8 safe via str slice).
                let next_char_len = command[i + 1..]
                    .chars()
                    .next()
                    .map_or(0, char::len_utf8);
                out.push_str(&command[i..i + 1 + next_char_len]);
                i += 1 + next_char_len;
                continue;
            }
        }
        if c == b'"' {
            in_double = !in_double;
        } else if c == b'\'' && !in_double {
            in_single = true;
        }
        let ch_len = command[i..].chars().next().map_or(1, char::len_utf8);
        out.push_str(&command[i..i + ch_len]);
        i += ch_len;
    }
    out
}

const CONTROL_KEYWORDS: &[&str] = &[
    "if", "then", "elif", "else", "fi", "for", "select", "while", "until", "do", "done", "case",
    "esac", "function", "coproc",
];

/// Split `command` into `(segment, separator)` pairs on top-level unquoted
/// `&&`, `||`, and `;`. Returns `None` on raw newlines, comments, unbalanced
/// quotes/delimiters, or shell control-flow keywords.
fn split_compound_segments(command: &str) -> Option<Vec<(&str, &str)>> {
    let bytes = command.as_bytes();
    let mut parts: Vec<(&str, &str)> = Vec::new();
    let mut seg_start = 0_usize;
    let mut i = 0_usize;
    let mut in_single = false;
    let mut in_double = false;
    let mut paren_depth = 0_usize;
    let mut brace_depth = 0_usize;

    while i < bytes.len() {
        let c = bytes[i];
        if in_single {
            if c == b'\'' {
                in_single = false;
            }
            i += 1;
            continue;
        }
        if in_double {
            if c == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if c == b'"' {
                in_double = false;
            }
            i += 1;
            continue;
        }
        match c {
            b'\\' if i + 1 < bytes.len() => {
                i += 2;
                continue;
            }
            b'\'' => in_single = true,
            b'"' => in_double = true,
            b'\n' | b'\r' => return None,
            b'#' if i == 0 || bytes[i - 1].is_ascii_whitespace() => return None,
            b'(' => paren_depth += 1,
            b')' => {
                paren_depth = paren_depth.checked_sub(1)?;
            }
            b'{' if i == 0 || bytes[i - 1].is_ascii_whitespace() => brace_depth += 1,
            b'}' if brace_depth > 0 => brace_depth -= 1,
            b';' if paren_depth == 0 && brace_depth == 0 => {
                // `;;` is a case terminator — reject control flow.
                if i + 1 < bytes.len() && bytes[i + 1] == b';' {
                    return None;
                }
                parts.push((&command[seg_start..i], &command[i..i + 1]));
                i += 1;
                seg_start = i;
                continue;
            }
            b'&' if paren_depth == 0
                && brace_depth == 0
                && i + 1 < bytes.len()
                && bytes[i + 1] == b'&' =>
            {
                parts.push((&command[seg_start..i], &command[i..i + 2]));
                i += 2;
                seg_start = i;
                continue;
            }
            b'|' if paren_depth == 0
                && brace_depth == 0
                && i + 1 < bytes.len()
                && bytes[i + 1] == b'|' =>
            {
                parts.push((&command[seg_start..i], &command[i..i + 2]));
                i += 2;
                seg_start = i;
                continue;
            }
            _ => {}
        }
        i += 1;
    }

    if in_single || in_double || paren_depth != 0 || brace_depth != 0 {
        return None;
    }

    parts.push((&command[seg_start..], ""));

    // Reject control-flow scripts (e.g. `for ...; do ...; done` or `if ...; then ...; fi`).
    for &(seg, _) in &parts {
        let first = seg.split_whitespace().next().unwrap_or("");
        if CONTROL_KEYWORDS.contains(&first) {
            return None;
        }
    }

    Some(parts)
}

/// Rewrite one compound segment, preserving surrounding whitespace, leading
/// `NAME=VALUE` env assignments, and an optional trailing `2>&1` redirection.
fn rewrite_segment(segment: &str, rules: &[Rule], config: &Config) -> Option<String> {
    let lead_len = segment.len() - segment.trim_start().len();
    let trail_len = segment.len() - segment.trim_end().len();
    if lead_len + trail_len >= segment.len() {
        return None;
    }
    let lead = &segment[..lead_len];
    let trail = &segment[segment.len() - trail_len..];
    let inner = &segment[lead_len..segment.len() - trail_len];

    let (env_prefix, after_env) = split_env_prefix(inner);
    if after_env.is_empty() {
        return None;
    }
    let (core, redir_suffix) = split_trailing_stderr_to_stdout(after_env);
    let rewritten_core = rewrite_simple_command(core, rules, config)?;
    Some(format!(
        "{lead}{env_prefix}{rewritten_core}{redir_suffix}{trail}"
    ))
}

/// Peel zero or more leading POSIX `NAME=VALUE` assignments, returning
/// `(prefix_including_trailing_space, remainder)`.
fn split_env_prefix(input: &str) -> (&str, &str) {
    let bytes = input.as_bytes();
    let mut pos = 0_usize;

    loop {
        let tok_start = pos;
        let mut i = pos;
        let mut eq_idx: Option<usize> = None;
        let mut in_single = false;
        let mut in_double = false;
        let mut saw_unsafe = false;

        while i < bytes.len() {
            let c = bytes[i];
            if in_single {
                if c == b'\'' {
                    in_single = false;
                }
                i += 1;
                continue;
            }
            if in_double {
                if c == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if c == b'"' {
                    in_double = false;
                } else if c == b'`' || c == b'$' {
                    saw_unsafe = true;
                }
                i += 1;
                continue;
            }
            if c.is_ascii_whitespace() {
                break;
            }
            if c == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if c == b'\'' {
                in_single = true;
            } else if c == b'"' {
                in_double = true;
            } else if c == b'=' && eq_idx.is_none() {
                eq_idx = Some(i);
            } else if matches!(
                c,
                b'|' | b'&' | b';' | b'<' | b'>' | b'`' | b'(' | b')' | b'$'
            ) {
                saw_unsafe = true;
            }
            i += 1;
        }

        let Some(eq) = eq_idx else {
            break;
        };
        if in_single || in_double || saw_unsafe {
            break;
        }
        let name = &input[tok_start..eq];
        if !is_valid_env_name(name) {
            break;
        }
        let mut next = i;
        while next < bytes.len() && bytes[next].is_ascii_whitespace() {
            next += 1;
        }
        pos = next;
        if pos >= bytes.len() {
            break;
        }
    }

    (&input[..pos], &input[pos..])
}

fn is_valid_env_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Strip a trailing `2>&1` preceded by whitespace (preserved verbatim outside
/// the rewritten `pi-rs` invocation).
fn split_trailing_stderr_to_stdout(input: &str) -> (&str, &str) {
    if let Some(before) = input.strip_suffix("2>&1")
        && before.bytes().last().is_some_and(|b| b.is_ascii_whitespace())
    {
        let core = before.trim_end();
        let suffix = &input[core.len()..];
        return (core, suffix);
    }
    (input, "")
}

fn rewrite_simple_command(trimmed: &str, rules: &[Rule], config: &Config) -> Option<String> {
    if trimmed.is_empty() || contains_shell_operator(trimmed) {
        return None;
    }

    // Tokenize. Malformed quoting → passthrough.
    let argv = match shell_words::split(trimmed) {
        Ok(v) if !v.is_empty() => v,
        _ => return None,
    };

    // The caller selected a particular executable. The wrappers resolve
    // their child through PATH, so replacing an explicit path could run a
    // different program (including a different toolchain or local script).
    if argv[0].contains('/') {
        return None;
    }

    let bin = basename(&argv[0]);

    // Exclude list wins over rule lookup.
    if config.exclude.iter().any(|e| e == bin) {
        return None;
    }

    let rule = rules.iter().find(|r| r.bin == bin)?;

    // Per-rule argv shape check.
    if let Some(pred) = rule.argv_compatible
        && !pred(&argv[1..])
    {
        return None;
    }

    // Replace argv[0] with `pi-rs <subcmd>`. shell_words::join re-quotes any
    // arg that needs it (spaces, shell metacharacters, etc.).
    let mut out_argv: Vec<&str> = Vec::with_capacity(argv.len() + 1);
    out_argv.push("pi-rs");
    out_argv.push(rule.subcmd);
    for a in argv.iter().skip(1) {
        out_argv.push(a.as_str());
    }
    Some(shell_words::join(out_argv))
}

/// Extract the basename of a command (last `/`-separated segment).
///
/// Examples:
/// - `git` → `git`
/// - `/usr/bin/git` → `git`
/// - `./scripts/foo.sh` → `foo.sh`
fn basename(s: &str) -> &str {
    s.rsplit('/').next().unwrap_or(s)
}

/// Detect any unquoted shell operator that means "this command is part of
/// a composition bash needs to parse".
///
/// Tracks single-quote and double-quote state so `grep 'a|b' file` is not
/// treated as a pipeline. Inside double quotes, `$` and `` ` ``
/// trigger (variable / command substitution) — bare `|` `>` etc. are
/// literal inside `"..."`. Backslash escapes one byte in unquoted /
/// double-quoted regions; single quotes do not honour escapes (matches
/// POSIX shell).
pub fn contains_shell_operator(command: &str) -> bool {
    let bytes = command.as_bytes();
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;
    while i < bytes.len() {
        let c = bytes[i];
        if in_single {
            if c == b'\'' {
                in_single = false;
            }
            i += 1;
            continue;
        }
        if in_double {
            if c == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if c == b'"' {
                in_double = false;
                i += 1;
                continue;
            }
            if c == b'`' {
                return true;
            }
            if c == b'$' {
                return true;
            }
            i += 1;
            continue;
        }
        // Unquoted region.
        match c {
            b'\\' if i + 1 < bytes.len() => {
                i += 2;
                continue;
            }
            b'\'' => in_single = true,
            b'"' => in_double = true,
            b'|' | b'&' | b';' | b'<' | b'>' | b'`' | b'(' | b')' | b'$' | b'*' | b'?' | b'['
            | b']' | b'{' | b'}' | b'~' | b'\n' | b'\r' => return true,
            b'#' if i == 0 || bytes[i - 1].is_ascii_whitespace() => return true,
            _ => {}
        }
        i += 1;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg_empty() -> Config {
        Config::default()
    }

    fn cfg_excluding(s: &str) -> Config {
        Config {
            exclude: vec![s.into()],
        }
    }

    /// Predicate that always rejects, used to exercise the
    /// `argv_compatible` branch deterministically.
    fn never_ok(_: &[String]) -> bool {
        false
    }

    const TEST_RULES: &[Rule] = &[
        Rule {
            bin: "git",
            subcmd: "git",
            argv_compatible: None,
        },
        Rule {
            bin: "cat",
            subcmd: "read",
            argv_compatible: None,
        },
        Rule {
            bin: "ls",
            subcmd: "ls",
            argv_compatible: Some(never_ok),
        },
    ];

    #[test]
    fn empty_input_passes_through() {
        assert_eq!(
            rewrite_with_rules("", TEST_RULES, &cfg_empty()),
            Decision::Passthrough
        );
    }

    #[test]
    fn whitespace_only_passes_through() {
        assert_eq!(
            rewrite_with_rules("   ", TEST_RULES, &cfg_empty()),
            Decision::Passthrough
        );
    }

    #[test]
    fn unknown_command_passes_through() {
        assert_eq!(
            rewrite_with_rules("foozle bar baz", TEST_RULES, &cfg_empty()),
            Decision::Passthrough
        );
    }

    #[test]
    fn known_command_rewrites() {
        assert_eq!(
            rewrite_with_rules("git status", TEST_RULES, &cfg_empty()),
            Decision::Rewrite("pi-rs git status".into())
        );
    }

    #[test]
    fn rule_subcmd_can_differ_from_bin() {
        // cat → read remap: argv[0] replaced by `pi-rs read`.
        assert_eq!(
            rewrite_with_rules("cat /etc/passwd", TEST_RULES, &cfg_empty()),
            Decision::Rewrite("pi-rs read /etc/passwd".into())
        );
    }

    #[test]
    fn preserves_explicit_executable_paths() {
        assert_eq!(
            rewrite_with_rules("/usr/bin/git status", TEST_RULES, &cfg_empty()),
            Decision::Passthrough
        );
    }

    #[test]
    fn leaves_shell_expansion_to_the_shell() {
        for command in [
            "git diff $BASE",
            "git diff \"$BASE\"",
            "git diff ${BASE}",
            "git add *.rs",
            "cat ~/notes",
            "git show HEAD # note",
            "git status\ngit diff",
            "git add file{1,2}",
        ] {
            assert_eq!(
                rewrite(command, &cfg_empty()),
                Decision::Passthrough,
                "{command}"
            );
        }
        assert_eq!(
            rewrite("git commit -m '$literal'", &cfg_empty()),
            Decision::Rewrite("pi-rs git commit -m '$literal'".into())
        );
    }

    #[test]
    fn exclude_list_blocks_rewrite() {
        assert_eq!(
            rewrite_with_rules("git status", TEST_RULES, &cfg_excluding("git")),
            Decision::Passthrough
        );
    }

    #[test]
    fn exclude_matches_basename_not_full_argv0() {
        // Excluding "git" should also block /usr/bin/git.
        assert_eq!(
            rewrite_with_rules("/usr/bin/git status", TEST_RULES, &cfg_excluding("git")),
            Decision::Passthrough
        );
    }

    #[test]
    fn args_with_spaces_are_requoted() {
        // shell-words::join single-quotes args containing whitespace so the
        // emitted string is shell-safe to re-execute.
        assert_eq!(
            rewrite_with_rules("git commit -m 'fix bug'", TEST_RULES, &cfg_empty()),
            Decision::Rewrite("pi-rs git commit -m 'fix bug'".into())
        );
    }

    #[test]
    fn malformed_quoting_passes_through() {
        // Unbalanced quote → shell-words returns Err → we passthrough rather
        // than crash the hook.
        assert_eq!(
            rewrite_with_rules("git commit -m \"unclosed", TEST_RULES, &cfg_empty()),
            Decision::Passthrough
        );
    }

    #[test]
    fn empty_rules_table_yields_passthrough() {
        // Phase 2 invariant: with no rules populated, every input
        // passes through unchanged.
        assert_eq!(
            rewrite_with_rules("git status", &[], &cfg_empty()),
            Decision::Passthrough
        );
        assert_eq!(
            rewrite_with_rules("cargo test", &[], &cfg_empty()),
            Decision::Passthrough
        );
    }

    #[test]
    fn pipeline_passes_through() {
        // The whole point of the operator check: don't break pipelines.
        assert_eq!(
            rewrite_with_rules("git status -s | head -80", TEST_RULES, &cfg_empty()),
            Decision::Passthrough
        );
        assert_eq!(
            rewrite_with_rules(
                "git ls-files | grep -E 'bench|perf'",
                TEST_RULES,
                &cfg_empty()
            ),
            Decision::Passthrough
        );
    }

    #[test]
    fn redirection_passes_through() {
        assert_eq!(
            rewrite_with_rules("cat /etc/hosts > /tmp/h", TEST_RULES, &cfg_empty()),
            Decision::Passthrough
        );
        assert_eq!(
            rewrite_with_rules("git diff 2>/dev/null > /tmp/d", TEST_RULES, &cfg_empty()),
            Decision::Passthrough
        );
    }

    #[test]
    fn logical_operators_rewrite_safe_segments() {
        assert_eq!(
            rewrite_with_rules("git status && git push", TEST_RULES, &cfg_empty()),
            Decision::Rewrite("pi-rs git status && pi-rs git push".into())
        );
        assert_eq!(
            rewrite_with_rules("git status || true", TEST_RULES, &cfg_empty()),
            Decision::Rewrite("pi-rs git status || true".into())
        );
        assert_eq!(
            rewrite_with_rules("git status; git diff", TEST_RULES, &cfg_empty()),
            Decision::Rewrite("pi-rs git status; pi-rs git diff".into())
        );
        assert_eq!(
            rewrite_with_rules("cd /tmp && git status && git diff | head -20", TEST_RULES, &cfg_empty()),
            Decision::Rewrite("cd /tmp && pi-rs git status && git diff | head -20".into())
        );
    }

    #[test]
    fn env_prefix_line_continuations_and_stderr_merge_rewrite() {
        assert_eq!(
            rewrite_with_rules("GIT_PAGER=cat git log --oneline", TEST_RULES, &cfg_empty()),
            Decision::Rewrite("GIT_PAGER=cat pi-rs git log --oneline".into())
        );
        assert_eq!(
            rewrite_with_rules("git status 2>&1", TEST_RULES, &cfg_empty()),
            Decision::Rewrite("pi-rs git status 2>&1".into())
        );
        assert_eq!(
            rewrite(
                "nix build --builders '' --no-link \\\n  .#checks.x86_64-linux.fast",
                &cfg_empty()
            ),
            Decision::Rewrite(
                "pi-rs nix build --builders '' --no-link '.#checks.x86_64-linux.fast'".into()
            )
        );
        // Bare variable assignment + non-rewritable command stays passthrough.
        assert_eq!(
            rewrite("D=/nix/store/abc; grep -rn foo \"$D\"", &cfg_empty()),
            Decision::Passthrough
        );
        // Control-flow blocks always stay passthrough.
        assert_eq!(
            rewrite("for i in 1 2; do git status; done", &cfg_empty()),
            Decision::Passthrough
        );
        assert_eq!(
            rewrite("if git status; then echo ok; fi", &cfg_empty()),
            Decision::Passthrough
        );
    }

    #[test]
    fn command_substitution_passes_through() {
        assert_eq!(
            rewrite_with_rules("cat $(which bash)", TEST_RULES, &cfg_empty()),
            Decision::Passthrough
        );
        assert_eq!(
            rewrite_with_rules("cat `which bash`", TEST_RULES, &cfg_empty()),
            Decision::Passthrough
        );
        assert_eq!(
            rewrite_with_rules("(git status)", TEST_RULES, &cfg_empty()),
            Decision::Passthrough
        );
    }

    #[test]
    fn quoted_operators_do_not_trigger() {
        // The `|` is inside single quotes, so the operator scan sees it
        // as part of a quoted region and does not bail out. The exact
        // re-quoting style is up to shell_words::join — it wraps the
        // whole token containing a metacharacter in single quotes, which
        // bash parses identically to the input.
        match rewrite_with_rules("git log --grep='foo|bar'", TEST_RULES, &cfg_empty()) {
            Decision::Rewrite(s) => {
                assert!(
                    s.starts_with("pi-rs git log "),
                    "expected pi-rs git log rewrite, got: {s}"
                );
                assert!(
                    s.contains("foo|bar"),
                    "expected the quoted pipe to survive in: {s}"
                );
            }
            other => panic!("expected Rewrite, got {other:?}"),
        }
    }

    #[test]
    fn argv_predicate_can_force_passthrough() {
        // The `ls` test rule has `argv_compatible: Some(never_ok)`,
        // so any `ls …` invocation passes through.
        assert_eq!(
            rewrite_with_rules("ls", TEST_RULES, &cfg_empty()),
            Decision::Passthrough
        );
        assert_eq!(
            rewrite_with_rules("ls -la /tmp", TEST_RULES, &cfg_empty()),
            Decision::Passthrough
        );
    }

    #[test]
    fn basename_handles_no_slashes() {
        assert_eq!(basename("git"), "git");
    }

    #[test]
    fn basename_strips_leading_path() {
        assert_eq!(basename("/usr/bin/git"), "git");
        assert_eq!(basename("./scripts/foo.sh"), "foo.sh");
    }

    #[test]
    fn basename_empty_string() {
        assert_eq!(basename(""), "");
    }

    #[test]
    fn contains_shell_operator_basics() {
        assert!(!contains_shell_operator("git status"));
        assert!(!contains_shell_operator("rg --pattern foo --path src"));
        assert!(contains_shell_operator("a | b"));
        assert!(contains_shell_operator("a||b"));
        assert!(contains_shell_operator("a&&b"));
        assert!(contains_shell_operator("a;b"));
        assert!(contains_shell_operator("a & b"));
        assert!(contains_shell_operator("a > b"));
        assert!(contains_shell_operator("a < b"));
        assert!(contains_shell_operator("a >> b"));
        assert!(contains_shell_operator("a 2>/dev/null"));
        assert!(contains_shell_operator("a `b`"));
        assert!(contains_shell_operator("a $(b)"));
        assert!(contains_shell_operator("(a)"));
    }

    #[test]
    fn contains_shell_operator_respects_quotes() {
        assert!(!contains_shell_operator("grep 'a|b' file"));
        assert!(!contains_shell_operator("grep \"a|b\" file"));
        assert!(!contains_shell_operator("grep 'a;b' file"));
        // Double quotes do allow command substitution.
        assert!(contains_shell_operator("echo \"$(date)\""));
        assert!(contains_shell_operator("echo \"`date`\""));
        // Escaped operator is not an operator.
        assert!(!contains_shell_operator("printf 'a\\|b'"));
    }
}
