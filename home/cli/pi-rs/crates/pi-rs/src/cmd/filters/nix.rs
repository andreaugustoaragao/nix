//! Nix wrapper: compact noisy `nix build` and `nix flake check` progress lines
//! while preserving every warning, error, build log, and output path.
//! Interactive, machine-readable, and streaming subcommands pass through.

use clap::Args;

use super::{DEFAULT_HEAD_LINES, DEFAULT_TAIL_LINES, run_filtered, run_passthrough};

#[derive(Args, Debug)]
pub struct NixArgs {
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    pub args: Vec<String>,
}

pub fn run(args: NixArgs) -> anyhow::Result<()> {
    let refs: Vec<&str> = args.args.iter().map(String::as_str).collect();
    let compact = should_compact(&refs);
    let code = if compact {
        let hint = match refs.first() {
            Some(sub) => format!("nix_{sub}"),
            None => "nix".into(),
        };
        run_filtered("nix", &refs, &hint, DEFAULT_HEAD_LINES, DEFAULT_TAIL_LINES)?
    } else {
        run_passthrough("nix", &refs)?
    };
    if code != 0 {
        std::process::exit(code);
    }
    Ok(())
}

pub(crate) fn is_flake_check_run(args: &[&str]) -> bool {
    args.first() == Some(&"run")
        && args
            .iter()
            .skip(1)
            .any(|a| a.ends_with("#nix-flake-check"))
}

fn should_compact(args: &[&str]) -> bool {
    let Some(&sub) = args.first() else {
        return false;
    };
    let is_target = sub == "build"
        || (sub == "flake" && args.get(1) == Some(&"check"))
        || is_flake_check_run(args);
    if !is_target {
        return false;
    }
    !args
        .iter()
        .any(|a| matches!(*a, "--json" | "--raw" | "--dry-run"))
}

/// Omit repetitive Nix evaluation/copying/build-log progress lines while
/// preserving all warnings, errors, failure traces, and final status lines.
pub fn summarize(text: &str) -> String {
    let mut omitted: u32 = 0;
    let mut in_error = false;
    let mut out = String::new();

    for line in text.split_inclusive('\n') {
        let trimmed = line.trim_end();
        if trimmed.starts_with("error:") || trimmed.starts_with("error (") {
            in_error = true;
        }
        if !in_error && is_progress_noise(trimmed) {
            omitted += 1;
            continue;
        }
        out.push_str(line);
    }

    if omitted > 0 {
        out.push_str(&format!("[{omitted} nix progress lines omitted]\n"));
    }
    out
}

fn is_progress_noise(trimmed: &str) -> bool {
    if trimmed.starts_with("checking flake output '")
        || trimmed.starts_with("checking NixOS configuration '")
        || trimmed.starts_with("checking Darwin configuration '")
        || trimmed.starts_with("checking derivation ")
        || trimmed.starts_with("derivation evaluated to /nix/store/")
        || trimmed.starts_with("checking app '")
        || trimmed.starts_with("copying path '/nix/store/")
        || trimmed.starts_with("copying '/nix/store/")
        || trimmed.starts_with("fetching path '/nix/store/")
        || trimmed.starts_with("building '/nix/store/")
        || trimmed.starts_with("evaluating derivation ")
        || (trimmed.starts_with("  /nix/store/") && trimmed.ends_with(".drv"))
    {
        return true;
    }
    // `-L` / `--print-build-logs` prefixes derivation lines with `<drv>> ...`.
    // Drop routine phase/install chatter while keeping every warning, error,
    // failure, or test-summary line.
    if let Some((prefix, body)) = trimmed.split_once("> ")
        && !prefix.is_empty()
        && !prefix.contains(char::is_whitespace)
        && prefix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'+'))
    {
        let lower = body.to_ascii_lowercase();
        let keep = lower.contains("error")
            || lower.contains("fail")
            || lower.contains("warn")
            || lower.contains("panic")
            || lower.contains("assert")
            || lower.contains("fatal")
            || lower.contains("passed")
            || lower.contains("test result:");
        return !keep;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compacts_flake_check_progress_and_preserves_warnings_and_errors() {
        let raw = concat!(
            "evaluating flake...\n",
            "checking flake output 'packages'...\n",
            "checking derivation packages.x86_64-linux.pi-rs...\n",
            "derivation evaluated to /nix/store/abc-pi-rs.drv\n",
            "evaluation warning: something deprecated\n",
            "all checks passed!\n",
        );
        let summary = summarize(raw);
        assert!(!summary.contains("checking derivation"));
        assert!(!summary.contains("derivation evaluated to"));
        assert!(summary.contains("evaluation warning: something deprecated"));
        assert!(summary.contains("all checks passed!"));
        assert!(summary.contains("[3 nix progress lines omitted]"));
    }

    #[test]
    fn compacts_build_logs_and_flake_check_run_while_passing_through_machine_formats() {
        assert!(should_compact(&["build", "--no-link", ".#checks.x86_64-linux.fast"]));
        assert!(should_compact(&["build", "-L", "--no-link", ".#pi-rs"]));
        assert!(should_compact(&["build", "--print-build-logs", ".#pi-rs"]));
        assert!(should_compact(&["flake", "check"]));
        assert!(should_compact(&["run", ".#nix-flake-check"]));
        assert!(!should_compact(&["build", "--json", ".#pi-rs"]));
        assert!(!should_compact(&["build", "--dry-run", ".#pi-rs"]));
        assert!(!should_compact(&["eval", ".#nixosConfigurations"]));
        assert!(!should_compact(&["run", ".#flake-bump"]));
    }

    #[test]
    fn filters_routine_build_log_lines_but_keeps_diagnostics() {
        let raw = concat!(
            "building '/nix/store/abc-pi-rs.drv'...\n",
            "pi-rs> Running phase: unpackPhase\n",
            "pi-rs> unpacking source archive /nix/store/xyz-source\n",
            "pi-rs> warning: unused variable x\n",
            "pi-rs> test result: ok. 42 passed; 0 failed\n",
        );
        let summary = summarize(raw);
        assert!(!summary.contains("unpackPhase"));
        assert!(!summary.contains("building '/nix/store/"));
        assert!(summary.contains("warning: unused variable x"));
        assert!(summary.contains("test result: ok. 42 passed; 0 failed"));
        assert!(summary.contains("[3 nix progress lines omitted]"));
    }
}
