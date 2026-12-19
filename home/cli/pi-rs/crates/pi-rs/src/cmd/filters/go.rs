//! Go wrapper: compact passing `go test` package noise while retaining all
//! failures, compiler diagnostics, warnings, and explicit `-v`/`-json` output.

use clap::Args;

use super::{DEFAULT_HEAD_LINES, DEFAULT_TAIL_LINES, run_filtered, run_passthrough};

#[derive(Args, Debug)]
pub struct GoArgs {
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    pub args: Vec<String>,
}

pub fn run(args: GoArgs) -> anyhow::Result<()> {
    let refs: Vec<&str> = args.args.iter().map(String::as_str).collect();
    let compact = should_compact(&refs);
    let code = if compact {
        let hint = match refs.first() {
            Some(sub) => format!("go_{sub}"),
            None => "go".into(),
        };
        run_filtered("go", &refs, &hint, DEFAULT_HEAD_LINES, DEFAULT_TAIL_LINES)?
    } else {
        run_passthrough("go", &refs)?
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
    if !matches!(sub, "test" | "build" | "vet") {
        return false;
    }
    !args
        .iter()
        .skip(1)
        .any(|a| matches!(*a, "-json" | "-v" | "--json"))
}

/// Omit passing package lines and `? ... [no test files]` noise from `go test`,
/// while keeping every failure block, compiler diagnostic, and unknown line.
pub fn summarize(text: &str) -> String {
    let mut ok_pkgs: u32 = 0;
    let mut skipped_pkgs: u32 = 0;
    let mut out = String::new();
    let mut in_failure = false;

    for line in text.split_inclusive('\n') {
        let trimmed = line.trim_end();
        if trimmed.starts_with("--- FAIL:")
            || trimmed.starts_with("FAIL\t")
            || trimmed.starts_with("FAIL ")
            || trimmed == "FAIL"
            || trimmed.starts_with("panic:")
        {
            in_failure = true;
        }
        if !in_failure && trimmed.starts_with("ok  \t") {
            ok_pkgs += 1;
            continue;
        }
        if !in_failure
            && trimmed.starts_with("?   \t")
            && (trimmed.ends_with("[no test files]") || trimmed.ends_with("[no tests to run]"))
        {
            skipped_pkgs += 1;
            continue;
        }
        out.push_str(line);
    }

    if ok_pkgs > 0 || skipped_pkgs > 0 {
        let mut parts = Vec::new();
        if ok_pkgs > 0 {
            parts.push(format!(
                "{ok_pkgs} package{} ok",
                if ok_pkgs == 1 { "" } else { "s" }
            ));
        }
        if skipped_pkgs > 0 {
            parts.push(format!("{skipped_pkgs} without tests"));
        }
        out.push_str(&format!("[go test: {}]\n", parts.join(", ")));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compacts_passing_and_empty_packages_while_keeping_failures() {
        let raw = concat!(
            "?   \texample.com/cmd/empty\t[no test files]\n",
            "ok  \texample.com/pkg/a\t0.012s\n",
            "ok  \texample.com/pkg/b\t0.034s (cached)\n",
            "--- FAIL: TestBroken (0.00s)\n",
            "    broken_test.go:12: want 1, got 2\n",
            "FAIL\texample.com/pkg/broken\t0.005s\n",
        );
        let summary = summarize(raw);
        assert!(!summary.contains("example.com/pkg/a"));
        assert!(!summary.contains("example.com/cmd/empty"));
        assert!(summary.contains("--- FAIL: TestBroken"));
        assert!(summary.contains("broken_test.go:12: want 1, got 2"));
        assert!(summary.contains("[go test: 2 packages ok, 1 without tests]"));
    }

    #[test]
    fn passthrough_on_verbose_or_json() {
        assert!(should_compact(&["test", "./..."]));
        assert!(!should_compact(&["test", "-v", "./..."]));
        assert!(!should_compact(&["test", "-json", "./..."]));
        assert!(!should_compact(&["run", "."]));
    }
}
