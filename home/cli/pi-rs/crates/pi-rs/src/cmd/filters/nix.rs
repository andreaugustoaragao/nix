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

fn should_compact(args: &[&str]) -> bool {
    let Some(&sub) = args.first() else {
        return false;
    };
    let is_target = sub == "build" || (sub == "flake" && args.get(1) == Some(&"check"));
    if !is_target {
        return false;
    }
    !args.iter().any(|a| {
        matches!(
            *a,
            "--json" | "--raw" | "-L" | "--print-build-logs" | "--dry-run"
        )
    })
}

/// Omit repetitive Nix evaluation/copying progress lines while preserving all
/// warnings, errors, failure traces, and final status lines.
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
    trimmed.starts_with("checking flake output '")
        || trimmed.starts_with("checking NixOS configuration '")
        || trimmed.starts_with("checking Darwin configuration '")
        || trimmed.starts_with("checking derivation ")
        || trimmed.starts_with("derivation evaluated to /nix/store/")
        || trimmed.starts_with("checking app '")
        || trimmed.starts_with("copying path '/nix/store/")
        || trimmed.starts_with("fetching path '/nix/store/")
        || (trimmed.starts_with("  /nix/store/") && trimmed.ends_with(".drv"))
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
    fn passthrough_on_json_eval_and_build_logs() {
        assert!(should_compact(&["build", "--no-link", ".#checks.x86_64-linux.fast"]));
        assert!(should_compact(&["flake", "check"]));
        assert!(!should_compact(&["build", "--json", ".#pi-rs"]));
        assert!(!should_compact(&["build", "--print-build-logs", ".#pi-rs"]));
        assert!(!should_compact(&["eval", ".#nixosConfigurations"]));
        assert!(!should_compact(&["run", ".#nix-flake-check"]));
    }
}
