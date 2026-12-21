//! Exercise the real CLI boundary: output bytes, exit status, and recovery.
#![cfg(unix)]

use std::fs;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

// On Unix, a concurrent spawn can briefly inherit another test's writable
// script descriptor before exec closes it, making that script ETXTBSY. Keep
// fixture creation and child launches serialized; production concurrency is
// tested separately by the recovery module's scoped threads.
static CLI_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn pi(dir: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_pi-rs"));
    command
        .current_dir(dir)
        .env("XDG_DATA_HOME", dir.join("data"));
    command
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null");
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    command
}

fn fake_cargo(dir: &Path, script: &str) -> Command {
    fake_tool(dir, "cargo", script)
}

fn fake_tool(dir: &Path, program: &str, script: &str) -> Command {
    let search_path = std::env::var_os("PATH").unwrap();
    let shell = std::env::split_paths(&search_path)
        .map(|entry| entry.join("sh"))
        .find(|entry| entry.is_file())
        .expect("sh on PATH");
    let bin = dir.join(program);
    fs::write(&bin, format!("#!{}\n{script}\n", shell.display())).unwrap();
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
    let path = std::env::join_paths(
        std::iter::once(dir.to_path_buf()).chain(std::env::split_paths(&search_path)),
    )
    .unwrap();
    let mut command = pi(dir);
    command.env("PATH", path).arg(program);
    command
}

fn with_input(mut command: Command, input: &[u8]) -> Output {
    let mut child = command.stdin(Stdio::piped()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(input).unwrap();
    child.wait_with_output().unwrap()
}

const DIAGNOSTICS: &str = r"i=0; while [ $i -lt 300 ]; do printf '\033[31mRepeated diagnostic with context\033[0m\n'; i=$((i+1)); done; printf 'fatal: the operation failed\n' >&2; exit 42";

fn raw_diagnostics() -> String {
    "\x1b[31mRepeated diagnostic with context\x1b[0m\n".repeat(300)
        + "fatal: the operation failed\n"
}

#[test]
fn failed_command_keeps_its_status_and_a_complete_recovery_file() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let output = fake_cargo(tmp.path(), DIAGNOSTICS)
        .arg("test")
        .output()
        .unwrap();
    assert_eq!(
        output.status.code(),
        Some(42),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let shown = String::from_utf8(output.stdout).unwrap();
    assert!(shown.contains("fatal: the operation failed"));
    let path = shown
        .split("[full output: ")
        .nth(1)
        .unwrap()
        .split(']')
        .next()
        .unwrap();
    let recovered = pi(tmp.path())
        .args(["read", "--no-truncate", path])
        .output()
        .unwrap();
    assert!(recovered.status.success());
    assert_eq!(recovered.stdout, raw_diagnostics().as_bytes());
    assert!(shown.len() < raw_diagnostics().len());
}

#[test]
fn recovery_failure_keeps_the_full_output_and_the_original_failure() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    fs::write(tmp.path().join("data"), "not a directory").unwrap();
    let output = fake_cargo(tmp.path(), DIAGNOSTICS)
        .arg("test")
        .output()
        .unwrap();
    assert_eq!(
        output.status.code(),
        Some(42),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(String::from_utf8(output.stdout).unwrap(), raw_diagnostics());
}

#[test]
fn explicit_machine_formats_preserve_stdin_stdout_and_stderr_bytes() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    for (program, args) in [
        ("cargo", vec!["--message-format=json"]),
        ("kubectl", vec!["get", "pods", "-o", "json"]),
        ("kubectl", vec!["get", "pods", "--output=yaml"]),
    ] {
        let mut command = fake_tool(tmp.path(), program, "cat; printf 'stderr only\n' >&2");
        command.args(args);
        let input = b"same\nsame\n\x00\xff\n";
        let output = with_input(command, input);
        assert!(output.status.success());
        assert_eq!(output.stdout, input);
        assert_eq!(output.stderr, b"stderr only\n");
    }
}

#[test]
fn signals_propagate_as_shell_exit_codes() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let output = fake_cargo(tmp.path(), "kill -TERM $$")
        .arg("test")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(143));
}

fn git(dir: &Path, args: &[&str]) -> Output {
    Command::new("git")
        .current_dir(dir)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn git_global_options_and_explicit_formats_match_git() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    assert!(git(tmp.path(), &["init", "--quiet"]).status.success());
    fs::write(tmp.path().join("file with spaces"), "initial\n").unwrap();
    assert!(git(tmp.path(), &["add", "."]).status.success());
    assert!(
        git(
            tmp.path(),
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "commit",
                "--quiet",
                "-m",
                "first"
            ]
        )
        .status
        .success()
    );
    for args in [
        vec!["status", "--porcelain=v2", "-z"],
        vec!["log", "--format=%H%x00%s"],
        vec!["show", "HEAD:file with spaces"],
        vec!["-C", tmp.path().to_str().unwrap(), "rev-parse", "HEAD"],
    ] {
        let actual = pi(tmp.path()).arg("git").args(&args).output().unwrap();
        let expected = git(tmp.path(), &args);
        assert_eq!(actual.status.code(), expected.status.code());
        assert_eq!(actual.stdout, expected.stdout, "{args:?}");
        assert_eq!(actual.stderr, expected.stderr, "{args:?}");
    }
}

#[test]
fn recovery_logs_can_be_read_without_truncating_again() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let source = "diagnostic\n".repeat(1000);
    let path: PathBuf = tmp.path().join("long.log");
    fs::write(&path, &source).unwrap();
    let output = pi(tmp.path())
        .args(["read", "--no-truncate"])
        .arg(path)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, source.as_bytes());
}

#[test]
fn html_conversion_keeps_content_and_respects_image_option() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let mut command = pi(tmp.path());
    command.args(["html2md", "--no-clean", "--skip-images"]);
    let output = with_input(
        command,
        b"<h1>Title</h1><p>Keep <strong>this</strong>.</p><img src='photo.png' alt='photo'>",
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let markdown = String::from_utf8(output.stdout).unwrap();
    assert!(markdown.contains("# Title"));
    assert!(markdown.contains("**this**"));
    assert!(!markdown.contains("photo.png"));
}

fn stdout(output: Output) -> String {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn search_literal_unicode_context_and_plain_extension_protocol() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("unicode.txt");
    fs::write(&source, "outside\nbefore\nπ.a\nπ.a again\nafter\nend\n").unwrap();
    let plain = stdout(
        pi(tmp.path())
            .args(["grep", "-F", "-e", "π.a", "-p", "unicode.txt", "-C", "1"])
            .output()
            .unwrap(),
    );
    assert_eq!(plain, "2-before\n3:π.a\n4:π.a again\n5-after\n");
    let default = stdout(
        pi(tmp.path())
            .args(["grep", "-F", "-e", "π.a", "-p", "unicode.txt"])
            .output()
            .unwrap(),
    );
    assert_eq!(default, "3:π.a\n4:π.a again\n");
    let json = stdout(
        pi(tmp.path())
            .args(["grep", "--json", "-F", "-e", "π.a", "-p", "unicode.txt"])
            .output()
            .unwrap(),
    );
    let json: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(json["details"]["matchCount"], 2);
    assert!(json["content"].as_str().unwrap().starts_with("*3"));
    assert!(
        stdout(
            pi(tmp.path())
                .args(["grep", "-e", "π", "-p", "unicode.txt"])
                .output()
                .unwrap()
        )
        .contains("π.a")
    );
}

#[test]
fn search_pages_reach_all_matches_beyond_the_old_per_file_cap() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    for name in ["a", "b"] {
        fs::write(
            tmp.path().join(name),
            (0..57)
                .map(|i| format!("hit-{name}-{i}\n"))
                .collect::<String>(),
        )
        .unwrap();
    }
    let mut seen = std::collections::BTreeSet::new();
    for skip in (0..114).step_by(11) {
        let shown = stdout(
            pi(tmp.path())
                .args([
                    "grep",
                    "--json",
                    "-e",
                    "hit-",
                    "-p",
                    "a",
                    "b",
                    "--limit",
                    "11",
                    "--skip",
                    &skip.to_string(),
                ])
                .output()
                .unwrap(),
        );
        let value: serde_json::Value = serde_json::from_str(&shown).unwrap();
        let content = value["content"].as_str().unwrap();
        assert_eq!(value["details"]["totalMatches"], 114);
        for line in content.lines().filter(|l| l.starts_with('*')) {
            assert!(
                seen.insert(line.split_once('|').unwrap().1.to_string()),
                "duplicate match"
            );
        }
        if skip < 110 {
            assert!(content.contains("continue with skip:"));
        }
    }
    assert_eq!(seen.len(), 114);
}

#[test]
fn read_byte_budget_targeted_recovery_and_no_small_file_truncation() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let medium = (0..500)
        .map(|i| format!("setting_{i}=enabled\n"))
        .collect::<String>();
    fs::write(tmp.path().join("medium"), &medium).unwrap();
    assert_eq!(
        stdout(pi(tmp.path()).args(["read", "medium"]).output().unwrap()),
        medium
    );
    let large = (0..3000)
        .map(|i| format!("line_{i}: λ🙂{}\n", "payload".repeat(20)))
        .collect::<String>();
    fs::write(tmp.path().join("large"), &large).unwrap();
    let shown = stdout(
        pi(tmp.path())
            .args(["--max-output-bytes", "512", "read", "large"])
            .output()
            .unwrap(),
    );
    assert!(shown.len() <= 512);
    let recovery = shown
        .split("full output: ")
        .nth(1)
        .unwrap()
        .split(']')
        .next()
        .unwrap();
    let selected = stdout(
        pi(tmp.path())
            .args(["recall", recovery, "--grep", "line_1500:", "-F", "-n"])
            .output()
            .unwrap(),
    );
    assert!(selected.starts_with("1501:line_1500:"));
    assert_eq!(
        stdout(
            pi(tmp.path())
                .args(["recall", recovery, "--full"])
                .output()
                .unwrap()
        ),
        large
    );
    assert_eq!(
        pi(tmp.path())
            .args(["read", "large", "--grep", "ABSENT"])
            .output()
            .unwrap()
            .status
            .code(),
        Some(1)
    );
}

#[test]
fn logs_group_timestamps_preserve_diagnostics_identifiers_and_long_line_labels() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let mut raw = String::new();
    for i in 0..3000 {
        raw.push_str(&format!(
            "2026-10-09T10:{:02}:{:02}Z INFO heartbeat sequence={i:04}\n",
            i / 60,
            i % 60
        ));
        if i == 1500 {
            raw.push_str("WARN request_id=ABC stalled\nERROR request_id=XYZ failed\nunknown plugin diagnostic\n");
        }
    }
    for i in 0..10 {
        raw.push_str(&format!(
            "line={i:02} {}\n",
            "payload=abcdefgh ".repeat(900)
        ));
    }
    fs::write(tmp.path().join("log"), &raw).unwrap();
    let shown = stdout(pi(tmp.path()).args(["log", "log"]).output().unwrap());
    assert!(shown.len() < 2500, "{} bytes", shown.len());
    for fact in ["ABC", "XYZ", "unknown plugin diagnostic", "line=05"] {
        assert!(shown.contains(fact), "{fact}");
    }
    let path = shown
        .split("full output: ")
        .nth(1)
        .unwrap()
        .split(']')
        .next()
        .unwrap();
    assert_eq!(
        stdout(
            pi(tmp.path())
                .args(["read", path, "--full"])
                .output()
                .unwrap()
        ),
        raw
    );
}

#[test]
fn json_exposes_middle_exceptions_shapes_and_exact_pointer_filters() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let records: Vec<_> = (0..500).map(|i| serde_json::json!({"id": i, "status": if i == 250 {"failed"} else {"ready"}, "message": format!("record-{i:03}")})).collect();
    let raw = serde_json::to_string_pretty(&serde_json::json!({"records": records, "total": 500}))
        .unwrap();
    fs::write(tmp.path().join("response"), &raw).unwrap();
    let shown = stdout(pi(tmp.path()).args(["json", "response"]).output().unwrap());
    assert!(shown.contains("record-250"));
    assert!(shown.contains("total: 500"));
    assert!(shown.contains("omitted"));
    let recovery = shown
        .split("full output: ")
        .nth(1)
        .unwrap()
        .split(']')
        .next()
        .unwrap();
    assert_eq!(
        stdout(
            pi(tmp.path())
                .args(["read", recovery, "--full"])
                .output()
                .unwrap()
        ),
        raw
    );
    for args in [
        vec!["--pointer", "/records/250"],
        vec!["--pointer", "/records", "--where", "/status=\"failed\""],
    ] {
        let selected = stdout(
            pi(tmp.path())
                .args(["json", "response"])
                .args(args)
                .output()
                .unwrap(),
        );
        assert!(selected.contains("record-250"));
        assert!(!selected.contains("record-249"));
    }
    fs::write(
        tmp.path().join("heterogeneous"),
        "[{\"a\":1}, {\"a\":true,\"late\":null}, [\"x\"]]",
    )
    .unwrap();
    let structure = stdout(
        pi(tmp.path())
            .args(["json", "heterogeneous", "--structure"])
            .output()
            .unwrap(),
    );
    for fact in ["late", "bool", "null", "string"] {
        assert!(structure.contains(fact), "{structure}");
    }
}

#[test]
fn explicit_stream_has_native_arguments_and_immediate_first_byte() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    use std::{io::Read, sync::mpsc, time::Duration};
    let tmp = tempfile::tempdir().unwrap();
    // Print native args, then block on stdin before emitting stderr and exiting.
    let fake = fake_tool(
        tmp.path(),
        "git",
        "printf 'ARG:%s\n' \"$@\"; IFS= read -r _ || true; printf 'done\n' >&2",
    );
    let path = fake
        .get_envs()
        .find(|(k, _)| *k == "PATH")
        .unwrap()
        .1
        .unwrap()
        .to_os_string();
    let mut child = pi(tmp.path())
        .stdin(Stdio::piped())
        .env("PATH", path)
        .args(["--stream", "git", "log"])
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let (tx, rx) = mpsc::channel();
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut first = [0; 1];
        stdout.read_exact(&mut first).unwrap();
        let _ = tx.send(first[0]);
        stdout.read_to_end(&mut buf).unwrap();
        buf
    });
    let first_byte = match rx.recv_timeout(Duration::from_secs(10)) {
        Ok(byte) => byte,
        Err(err) => {
            drop(stdin);
            let _ = child.kill();
            let _ = child.wait();
            panic!("stream buffered until completion or timed out: {err}");
        }
    };
    assert_eq!(first_byte, b'A');
    stdin.write_all(b"\n").unwrap();
    drop(stdin);
    let rest_stdout = reader.join().unwrap();
    let status_and_err = child.wait_with_output().unwrap();
    assert!(status_and_err.status.success());
    assert_eq!(rest_stdout, b"RG:log\n");
    assert_eq!(status_and_err.stderr, b"done\n");
    assert!(
        !pi(tmp.path())
            .args(["--stream", "read", "git"])
            .output()
            .unwrap()
            .status
            .success()
    );
}

#[test]
fn automatic_follow_and_interactive_passthrough_preserve_arguments_and_bytes() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    for (tool, args) in [
        ("docker", vec!["logs", "--follow", "container"]),
        ("kubectl", vec!["get", "pods", "-w"]),
        ("pytest", vec!["--pdb"]),
    ] {
        let mut command = fake_tool(tmp.path(), tool, "printf '%s\n' \"$@\" >&2; cat");
        command.args(&args);
        let input = b"\xff\0\nline\n";
        let output = with_input(command, input);
        assert!(output.status.success());
        assert_eq!(output.stdout, input);
        assert_eq!(
            String::from_utf8(output.stderr).unwrap(),
            args.join("\n") + "\n"
        );
    }
}

#[test]
fn captured_stdout_stderr_chronology_and_unknown_output_are_preserved() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let script = "printf 'out1\n'; printf 'err1\n' >&2; printf 'out2\n'; printf 'err2\n' >&2";
    let shown = stdout(fake_cargo(tmp.path(), script).arg("test").output().unwrap());
    assert_eq!(shown, "out1\nerr1\nout2\nerr2\n");
    let mut cmd = fake_cargo(tmp.path(), "cat");
    cmd.arg("test");
    assert_eq!(with_input(cmd, b"\xff\0raw\n").stdout, b"\xff\0raw\n");
}

#[test]
fn cargo_summary_keeps_failure_blocks_warnings_and_unknown_formats() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let script = "i=0; while [ $i -lt 300 ]; do printf 'test suite::test_%s ... ok\n' $i; i=$((i+1)); done; printf 'warning: suspicious thing\nUNKNOWN plugin format\nfailures:\n---- broken stdout ----\nassertion failed: left 7 right 9\ntest result: FAILED. 300 passed; 1 failed\n'; exit 101";
    let output = fake_cargo(tmp.path(), script).arg("test").output().unwrap();
    assert_eq!(
        output.status.code(),
        Some(101),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let shown = String::from_utf8(output.stdout).unwrap();
    for fact in [
        "warning: suspicious thing",
        "UNKNOWN plugin format",
        "left 7 right 9",
        "300 passed; 1 failed",
    ] {
        assert!(shown.contains(fact));
    }
    assert!(!shown.contains("test_150 ... ok"));
}

#[test]
fn git_default_history_retains_author_and_depth_past_twenty() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    assert!(git(tmp.path(), &["init", "-q"]).status.success());
    for i in 0..25 {
        assert!(
            git(
                tmp.path(),
                &[
                    "-c",
                    "user.name=History Author",
                    "-c",
                    "user.email=history@example.invalid",
                    "commit",
                    "--allow-empty",
                    "-qm",
                    &format!("revision-{i:02}")
                ]
            )
            .status
            .success()
        );
    }
    let shown = stdout(pi(tmp.path()).args(["git", "log"]).output().unwrap());
    for fact in ["History Author", "revision-00", "revision-24"] {
        assert!(shown.contains(fact));
    }
}

#[test]
fn small_listings_match_native_and_empty_directories_emit_nothing() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let empty = stdout(pi(tmp.path()).arg("ls").output().unwrap());
    assert!(empty.is_empty());
    for name in ["a", "z", ".hidden"] {
        fs::write(tmp.path().join(name), "").unwrap();
    }
    fs::create_dir(tmp.path().join("sub")).unwrap();
    assert_eq!(
        stdout(pi(tmp.path()).arg("ls").output().unwrap()),
        "a\nsub\nz\n"
    );
    assert_eq!(
        stdout(pi(tmp.path()).args(["ls", "--all"]).output().unwrap()),
        ".hidden\na\nsub\nz\n"
    );
}

#[test]
fn native_help_flags_are_forwarded_through_wrappers() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    for program in ["git", "cargo", "pytest", "docker"] {
        let shown = stdout(
            fake_tool(tmp.path(), program, "printf 'native:%s\n' \"$@\"")
                .arg("--help")
                .output()
                .unwrap(),
        );
        assert_eq!(shown, "native:--help\n");
    }
}

#[test]
fn huge_key_value_diff_keeps_the_central_unsafe_change_and_original_patch() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    assert!(git(tmp.path(), &["init", "-q"]).status.success());
    let original = (0..600)
        .map(|i| format!("option_{i:03}=safe\n"))
        .collect::<String>();
    fs::write(tmp.path().join("config"), &original).unwrap();
    assert!(git(tmp.path(), &["add", "."]).status.success());
    assert!(
        git(
            tmp.path(),
            &[
                "-c",
                "user.name=T",
                "-c",
                "user.email=t@example.invalid",
                "commit",
                "-qm",
                "initial"
            ]
        )
        .status
        .success()
    );
    let changed = (0..600)
        .map(|i| {
            format!(
                "option_{i:03}={}\n",
                if i == 300 { "unsafe" } else { "changed" }
            )
        })
        .collect::<String>();
    fs::write(tmp.path().join("config"), changed).unwrap();
    let raw = git(tmp.path(), &["diff"]).stdout;
    let shown = stdout(pi(tmp.path()).args(["git", "diff"]).output().unwrap());
    assert!(shown.contains("option_300=unsafe [was safe]"));
    let recovery = shown
        .split("full output: ")
        .nth(1)
        .unwrap()
        .split(']')
        .next()
        .unwrap();
    assert_eq!(
        pi(tmp.path())
            .args(["read", recovery, "--full"])
            .output()
            .unwrap()
            .stdout,
        raw
    );
}

#[test]
fn sql_ast_works_with_the_updated_cc_build_library() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    fs::write(
        tmp.path().join("query.sql"),
        "SELECT id, name FROM users WHERE active = true;\n",
    )
    .unwrap();
    let output = stdout(
        pi(tmp.path())
            .args(["summary", "query.sql", "--json"])
            .output()
            .unwrap(),
    );
    let value: serde_json::Value = serde_json::from_str(&output).unwrap();
    assert_eq!(value["details"]["parsed"], true);
    assert!(value["content"].as_str().unwrap().contains("SELECT"));
}

#[test]
fn pytest_summary_omits_known_banner_but_keeps_warnings_and_unknown_plugins() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let script = "printf '================ test session starts ================\nplatform linux -- Python 3, pytest-9\nrootdir: /fixture\ncollected 100 items\ncustom plugin diagnostic\n'; i=0; while [ $i -lt 100 ]; do printf 'test_x.py::test_%s PASSED [100%%]\n' $i; i=$((i+1)); done; printf '================ warnings summary ================\nwarning: deprecated API at api.py:12\n================ 100 passed, 1 warning in 0.1s ================\n'";
    let shown = stdout(fake_tool(tmp.path(), "pytest", script).output().unwrap());
    assert!(!shown.contains("test session starts"));
    assert!(!shown.contains("test_50 PASSED"));
    for fact in [
        "custom plugin diagnostic",
        "deprecated API at api.py:12",
        "100 passed, 1 warning",
    ] {
        assert!(shown.contains(fact), "{shown}");
    }
    assert!(shown.contains("full output:"));
}

#[test]
fn broken_pipe_exits_cleanly_without_panic() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    fs::write(tmp.path().join("alpha.txt"), "hello\n").unwrap();

    let (reader, writer) = std::io::pipe().unwrap();
    drop(reader);
    let output = pi(tmp.path())
        .arg("ls")
        .stdout(Stdio::from(writer))
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "status={:?} stderr={stderr}", output.status);
    assert!(!stderr.contains("panicked"), "unexpected panic: {stderr}");
    assert!(!stderr.contains("Broken pipe"), "unexpected error: {stderr}");

    let (reader, writer) = std::io::pipe().unwrap();
    drop(reader);
    let failed = fake_cargo(tmp.path(), "printf 'failing output\\n'; exit 42")
        .arg("test")
        .stdout(Stdio::from(writer))
        .output()
        .unwrap();
    let failed_stderr = String::from_utf8_lossy(&failed.stderr);
    assert_eq!(failed.status.code(), Some(42), "stderr={failed_stderr}");
    assert!(!failed_stderr.contains("panicked"), "unexpected panic: {failed_stderr}");
    assert!(!failed_stderr.contains("Broken pipe"), "unexpected error: {failed_stderr}");
}

#[test]
fn json_accepts_dash_for_stdin() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let mut cmd = pi(tmp.path());
    cmd.args(["json", "-", "--pointer", "/service"]);
    let out = with_input(cmd, br#"{"service":"pi-rs","ok":true}"#);
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "\"pi-rs\"");
}

#[test]
fn find_skips_unreadable_subdirectories() {
    use std::os::unix::fs::PermissionsExt;
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let blocked = tmp.path().join("blocked");
    let visible = tmp.path().join("visible");
    fs::create_dir_all(&blocked).unwrap();
    fs::create_dir_all(&visible).unwrap();
    fs::write(blocked.join("secret.txt"), "x").unwrap();
    fs::write(visible.join("found.txt"), "y").unwrap();
    fs::set_permissions(&blocked, fs::Permissions::from_mode(0o000)).unwrap();

    let out = pi(tmp.path())
        .args(["find", "*.txt", "."])
        .output()
        .unwrap();
    let _ = fs::set_permissions(&blocked, fs::Permissions::from_mode(0o755));
    assert!(
        out.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    let shown = String::from_utf8_lossy(&out.stdout);
    assert!(shown.contains("found.txt"), "stdout={shown}");
}

#[test]
fn grep_skips_git_supports_globs_files_only_and_no_hash() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    fs::create_dir_all(tmp.path().join(".git")).unwrap();
    fs::write(tmp.path().join(".git/HEAD"), "needle in git\n").unwrap();
    fs::write(tmp.path().join(".hidden.ts"), "needle in hidden\n").unwrap();
    fs::write(tmp.path().join("app.ts"), "const x = 'needle';\n").unwrap();
    fs::write(tmp.path().join("app.test.ts"), "const y = 'needle';\n").unwrap();
    fs::write(tmp.path().join("readme.md"), "needle in md\n").unwrap();

    // Default walk skips .git and hidden files; globs filter include + exclude.
    let out = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "--no-hash",
                "-e",
                "needle",
                "-p",
                ".",
                "-g",
                "*.ts",
                "-g",
                "!*.test.ts",
            ])
            .output()
            .unwrap(),
    );
    let val: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(val["details"]["matchCount"], 1);
    assert_eq!(val["details"]["files"], serde_json::json!(["./app.ts"]));
    assert_eq!(
        val["details"]["matches"][0]["line"],
        serde_json::json!(1)
    );
    let content = val["content"].as_str().unwrap();
    assert!(content.contains("*1|const x = 'needle';"), "content={content}");
    assert!(!content.contains(".git"));
    assert!(!content.contains(".hidden.ts"));

    // --files-only lists matching files with counts and no line bodies.
    let files_only = stdout(
        pi(tmp.path())
            .args(["grep", "--json", "--files-only", "-e", "needle", "-p", "."])
            .output()
            .unwrap(),
    );
    let fval: serde_json::Value = serde_json::from_str(&files_only).unwrap();
    assert_eq!(fval["details"]["filesOnly"], true);
    assert_eq!(fval["details"]["fileCount"], 3);
    assert_eq!(fval["details"]["matches"], serde_json::json!([]));
    assert!(!fval["content"].as_str().unwrap().contains("const x"));
}

#[test]
fn ast_edit_json_ops_handles_arrow_functions_and_mixed_languages() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    fs::write(tmp.path().join("fn.ts"), "const add = (x) => x + 1;\n").unwrap();
    fs::write(tmp.path().join("note.nix"), "{ a = 1; }\n").unwrap();
    fs::create_dir_all(tmp.path().join(".git")).unwrap();
    fs::write(tmp.path().join(".git/old.ts"), "const keep = (x) => x;\n").unwrap();

    let ops = r#"[{"pat":"const $F = ($X) => $Y","out":"function $F($X) { return $Y; }"}]"#;
    let out = stdout(
        pi(tmp.path())
            .args([
                "ast-edit",
                "--ops-json",
                ops,
                "-p",
                ".",
                "-p",
                "missing.ts",
                "--apply",
            ])
            .output()
            .unwrap(),
    );
    let val: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(val["details"]["applied"], true);
    assert_eq!(val["details"]["totalReplacements"], 1);
    assert_eq!(val["details"]["filesTouched"], 1);
    assert_eq!(val["details"]["missingPaths"], serde_json::json!(["missing.ts"]));
    assert_eq!(
        fs::read_to_string(tmp.path().join("fn.ts")).unwrap(),
        "function add(x) { return x + 1; }\n"
    );
    assert_eq!(
        fs::read_to_string(tmp.path().join(".git/old.ts")).unwrap(),
        "const keep = (x) => x;\n"
    );
}

#[test]
fn ast_grep_multi_pattern_and_truncation() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    fs::write(
        tmp.path().join("sample.ts"),
        "console.log(1);\nconsole.warn(2);\n",
    )
    .unwrap();
    let out = stdout(
        pi(tmp.path())
            .args([
                "ast-grep",
                "-e",
                "console.log($A)",
                "-e",
                "console.warn($A)",
                "-p",
                "sample.ts",
            ])
            .output()
            .unwrap(),
    );
    let val: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(val["details"]["totalMatches"], 2);
    assert_eq!(val["details"]["truncated"], false);
}

#[test]
fn hash_truncates_under_budget_and_summary_supports_no_hash() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let big: String = (1..=300)
        .map(|i| format!("line-{i:04}: payload payload payload payload\n"))
        .collect();
    fs::write(tmp.path().join("big.txt"), &big).unwrap();
    let truncated = stdout(
        pi(tmp.path())
            .args(["--max-output-bytes", "600", "hash", "big.txt"])
            .output()
            .unwrap(),
    );
    assert!(truncated.len() <= 600, "len={}", truncated.len());
    assert!(truncated.contains("full output:"), "out={truncated}");

    fs::write(
        tmp.path().join("demo.ts"),
        "export function greet(name: string) {\n  const a = 1;\n  const b = 2;\n  const c = 3;\n  return name + a + b + c;\n}\n",
    )
    .unwrap();
    let sum = stdout(
        pi(tmp.path())
            .args(["summary", "--json", "--no-hash", "--unfold-until-lines", "0", "demo.ts"])
            .output()
            .unwrap(),
    );
    let sval: serde_json::Value = serde_json::from_str(&sum).unwrap();
    assert!(sval["content"].as_str().unwrap().starts_with("1|export function greet"));
    assert_eq!(sval["details"]["truncated"], false);
}

#[test]
fn rewrite_routes_go_and_nix() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let go_rw = stdout(pi(tmp.path()).args(["rewrite", "go test ./..."]).output().unwrap());
    assert_eq!(go_rw.trim(), "pi-rs go test ./...");
    let nix_rw = stdout(
        pi(tmp.path())
            .args(["rewrite", "nix build --no-link .#pi-rs"])
            .output()
            .unwrap(),
    );
    assert_eq!(nix_rw.trim(), "pi-rs nix build --no-link '.#pi-rs'");
    let compound = stdout(
        pi(tmp.path())
            .args([
                "rewrite",
                "--",
                "cd /tmp && RUSTFLAGS='-D warnings' cargo test --workspace 2>&1 && cargo clippy --workspace",
            ])
            .output()
            .unwrap(),
    );
    assert_eq!(
        compound.trim(),
        "cd /tmp && RUSTFLAGS='-D warnings' pi-rs cargo test --workspace 2>&1 && pi-rs cargo clippy --workspace"
    );
}

#[test]
fn grep_json_skips_tee_when_only_line_width_is_clipped() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let long_line = format!("const needle = \"{}\";\n", "x".repeat(4000));
    fs::write(tmp.path().join("minified.js"), &long_line).unwrap();
    let out = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "--no-hash",
                "-e",
                "needle",
                "-p",
                "minified.js",
            ])
            .output()
            .unwrap(),
    );
    let val: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(val["details"]["matchCount"], 1);
    assert_eq!(val["details"]["truncated"], false);
    assert!(val["details"].get("recoveryPath").is_none());
    let content = val["content"].as_str().unwrap();
    assert!(
        content.contains("read(path, offset, limit)"),
        "expected tool-mode clipped footer, got: {content}"
    );
    assert!(!content.contains("--max-columns"));
    let tee_dir = tmp.path().join("data/pi-rs/tee");
    assert!(
        !tee_dir.exists() || fs::read_dir(&tee_dir).unwrap().count() == 0,
        "grep --json must not write tee files on line-width clipping"
    );
}

#[test]
fn grep_hunk_separators_windowing_and_column() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let lines: Vec<String> = (1..=12)
        .map(|i| {
            if i == 2 {
                "αβγ target_one".to_string()
            } else if i == 11 {
                format!("{}target_two{}", "a".repeat(120), "b".repeat(120))
            } else {
                format!("filler_{i}")
            }
        })
        .collect();
    fs::write(tmp.path().join("sample.txt"), lines.join("\n") + "\n").unwrap();

    // Zero context: no `--` separator
    let zero_ctx = stdout(
        pi(tmp.path())
            .args(["grep", "-e", "target_", "-p", "sample.txt"])
            .output()
            .unwrap(),
    );
    assert!(!zero_ctx.contains("--\n"), "zero_ctx={zero_ctx}");

    // With context: `--` separator between non-contiguous hunks + centered windowing + 1-based char column
    let out = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "--no-hash",
                "-e",
                "target_",
                "-p",
                "sample.txt",
                "-C",
                "1",
                "--max-columns",
                "40",
            ])
            .output()
            .unwrap(),
    );
    let val: serde_json::Value = serde_json::from_str(&out).unwrap();
    let content = val["content"].as_str().unwrap();
    assert!(content.contains("--\n"), "expected hunk separator: {content}");
    let matches = val["details"]["matches"].as_array().unwrap();
    assert_eq!(matches.len(), 2);
    // "αβγ " is 4 chars, so target_one starts at 1-based char column 5
    assert_eq!(matches[0]["column"], 5);
    // Second match text in details is windowed around target_two
    let m2_text = matches[1]["text"].as_str().unwrap();
    assert!(m2_text.contains("target_two"), "m2_text={m2_text}");
    assert!(m2_text.chars().count() <= 40);
}

#[test]
fn grep_smart_case_word_types_and_must_also_match() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    fs::write(
        tmp.path().join("app.ts"),
        "export const FooBar = 1;\nexport const foo = 2;\n// marker_a\n",
    )
    .unwrap();
    fs::write(
        tmp.path().join("other.py"),
        "FooBar = 1\nfoobar = 2\n",
    )
    .unwrap();
    fs::write(tmp.path().join("readme.md"), "foo\n").unwrap();

    // smart_case: lowercase pattern matches case-insensitively; uppercase matches case-sensitively
    let sc_lower = stdout(
        pi(tmp.path())
            .args(["grep", "--json", "-S", "-e", "foobar", "-p", "."])
            .output()
            .unwrap(),
    );
    let sc_lower_v: serde_json::Value = serde_json::from_str(&sc_lower).unwrap();
    assert_eq!(sc_lower_v["details"]["totalMatches"], 3);

    let sc_upper = stdout(
        pi(tmp.path())
            .args(["grep", "--json", "-S", "-e", "FooBar", "-p", "."])
            .output()
            .unwrap(),
    );
    let sc_upper_v: serde_json::Value = serde_json::from_str(&sc_upper).unwrap();
    assert_eq!(sc_upper_v["details"]["totalMatches"], 2);

    // word + type alias + must_also_match
    let wt = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "-w",
                "-t",
                "typescript",
                "-e",
                "foo",
                "--must-also-match",
                "marker_a",
                "-p",
                ".",
            ])
            .output()
            .unwrap(),
    );
    let wt_v: serde_json::Value = serde_json::from_str(&wt).unwrap();
    assert_eq!(wt_v["details"]["totalMatches"], 1);
    assert_eq!(wt_v["details"]["files"][0], "./app.ts");
}

#[test]
fn grep_oversized_binary_and_zero_match_hints() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    fs::write(tmp.path().join("big.txt"), "needle ".repeat(200)).unwrap();
    fs::write(tmp.path().join("bin.dat"), b"needle\x00\x01\x02").unwrap();
    fs::write(tmp.path().join("case.txt"), "UpperNeedle\n").unwrap();
    fs::write(tmp.path().join(".hidden.txt"), "HiddenNeedle\n").unwrap();

    // max-filesize skips big.txt, binary_detection skips bin.dat
    let out = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "--max-filesize",
                "100",
                "-e",
                "needle",
                "-p",
                ".",
            ])
            .output()
            .unwrap(),
    );
    let val: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(val["details"]["totalMatches"], 0);
    assert_eq!(val["details"]["skippedOversized"], 1);
    assert_eq!(val["details"]["binaryFilesSkipped"], 1);
    assert!(
        val["details"]["hint"]
            .as_str()
            .unwrap()
            .contains("ignore_case: true")
    );

    // Hidden probe
    let hidden_out = stdout(
        pi(tmp.path())
            .args(["grep", "--json", "-e", "HiddenNeedle", "-p", "."])
            .output()
            .unwrap(),
    );
    let hidden_v: serde_json::Value = serde_json::from_str(&hidden_out).unwrap();
    assert!(
        hidden_v["details"]["hint"]
            .as_str()
            .unwrap()
            .contains("hidden: true")
    );
}

#[test]
fn grep_relevance_sort_and_lossless_json_budget_pagination() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    fs::create_dir_all(tmp.path().join("src")).unwrap();
    fs::create_dir_all(tmp.path().join("tests")).unwrap();
    fs::write(tmp.path().join("Cargo.lock"), "widget_sym\n").unwrap();
    fs::write(tmp.path().join("tests/widget_test.rs"), "fn t() { widget_sym(); }\n").unwrap();
    fs::write(tmp.path().join("src/caller.rs"), "fn c() { widget_sym(); }\n").unwrap();
    fs::write(tmp.path().join("src/def.rs"), "pub fn widget_sym() {}\n").unwrap();

    let rel = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "--sort",
                "relevance",
                "-e",
                "widget_sym",
                "-p",
                ".",
            ])
            .output()
            .unwrap(),
    );
    let rel_v: serde_json::Value = serde_json::from_str(&rel).unwrap();
    let files: Vec<&str> = rel_v["details"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_str().unwrap())
        .collect();
    assert_eq!(
        files,
        vec![
            "./src/def.rs",
            "./src/caller.rs",
            "./tests/widget_test.rs",
            "./Cargo.lock"
        ]
    );

    // Lossless JSON byte-budget pagination
    let many_lines: String = (1..=40)
        .map(|i| format!("let item_{i:02} = \"paginated_token_{i:02}_padding_padding\";\n"))
        .collect();
    fs::write(tmp.path().join("many.rs"), many_lines).unwrap();

    let page1 = stdout(
        pi(tmp.path())
            .args([
                "--max-output-bytes",
                "600",
                "grep",
                "--json",
                "--no-hash",
                "-e",
                "paginated_token_",
                "-p",
                "many.rs",
                "-B",
                "0",
                "-A",
                "0",
            ])
            .output()
            .unwrap(),
    );
    let p1: serde_json::Value = serde_json::from_str(&page1).unwrap();
    assert_eq!(p1["details"]["truncated"], true);
    assert_eq!(p1["details"]["limitReached"], true);
    assert!(p1["details"].get("recoveryPath").is_none());
    let p1_content = p1["content"].as_str().unwrap();
    assert!(
        p1_content.contains("continue with skip:"),
        "expected tool-mode pagination footer, got: {p1_content}"
    );
    assert!(!p1_content.contains("--skip"));
    let k1 = p1["details"]["matchCount"].as_u64().unwrap();
    assert!(k1 > 0 && k1 < 40);
    assert_eq!(p1["details"]["matches"].as_array().unwrap().len(), k1 as usize);

    let page2 = stdout(
        pi(tmp.path())
            .args([
                "--max-output-bytes",
                "600",
                "grep",
                "--json",
                "--no-hash",
                "-e",
                "paginated_token_",
                "-p",
                "many.rs",
                "-B",
                "0",
                "-A",
                "0",
                "--skip",
                &k1.to_string(),
            ])
            .output()
            .unwrap(),
    );
    let p2: serde_json::Value = serde_json::from_str(&page2).unwrap();
    let first_p2_line = p2["details"]["matches"][0]["line"].as_u64().unwrap();
    assert_eq!(first_p2_line, k1 + 1);
}

#[test]
fn grep_ast_exclude_comments_definitions_only_and_scope_context() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    fs::write(
        tmp.path().join("lib.rs"),
        "\
pub mod api {
    // comment mentioning compute
    pub fn compute(x: i32) -> i32 {
        let val = x + 1;
        val
    }
    pub fn caller() -> i32 {
        compute(41)
    }
}
",
    )
    .unwrap();

    // --exclude-comments keeps definition + call, preserves context
    let no_cmt = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "--no-hash",
                "--exclude-comments",
                "-C",
                "1",
                "-e",
                "compute",
                "-p",
                "lib.rs",
            ])
            .output()
            .unwrap(),
    );
    let no_cmt_v: serde_json::Value = serde_json::from_str(&no_cmt).unwrap();
    assert_eq!(no_cmt_v["details"]["totalMatches"], 2);
    assert!(no_cmt_v["content"].as_str().unwrap().contains("let val = x + 1;"));

    // --definitions-only keeps only line 3
    let defs = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "--no-hash",
                "--definitions-only",
                "-e",
                "compute",
                "-p",
                "lib.rs",
            ])
            .output()
            .unwrap(),
    );
    let defs_v: serde_json::Value = serde_json::from_str(&defs).unwrap();
    assert_eq!(defs_v["details"]["totalMatches"], 1);
    assert_eq!(defs_v["details"]["matches"][0]["line"], 3);
    assert_eq!(defs_v["details"]["matches"][0]["kind"], "definition");

    // --scope-context emits `⋮` and populates `scope` in JSON
    let scoped = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "--no-hash",
                "--scope-context",
                "-e",
                "val",
                "-p",
                "lib.rs",
            ])
            .output()
            .unwrap(),
    );
    let scoped_v: serde_json::Value = serde_json::from_str(&scoped).unwrap();
    let content = scoped_v["content"].as_str().unwrap();
    assert!(content.contains("pub mod api {"), "content={content}");
    assert!(content.contains("pub fn compute("), "content={content}");
    assert!(content.contains("⋮\n"), "content={content}");
    let first_match = &scoped_v["details"]["matches"][0];
    assert_eq!(first_match["kind"], "code");
    assert_eq!(first_match["scope"].as_array().unwrap().len(), 2);
}

#[test]
fn grep_same_line_multi_span_zero_match_hint_suppression_and_multiline_alignment() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    fs::write(
        tmp.path().join("multi.rs"),
        "\
/* foo */ pub fn foo() {}
pub fn target() {}
// only_comment_bar comment_only_baz
fn caller() {
    only_comment_bar();
}
",
    )
    .unwrap();

    // 1. Same-line `/* foo */ pub fn foo() {}` with --exclude-comments and --definitions-only
    let excl = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "--no-hash",
                "--exclude-comments",
                "-e",
                "foo",
                "-p",
                "multi.rs",
            ])
            .output()
            .unwrap(),
    );
    let excl_v: serde_json::Value = serde_json::from_str(&excl).unwrap();
    assert_eq!(excl_v["details"]["totalMatches"], 1);
    assert_eq!(excl_v["details"]["matches"][0]["line"], 1);
    assert_eq!(excl_v["details"]["matches"][0]["kind"], "definition");
    assert_eq!(excl_v["details"]["matches"][0]["column"], 18);

    let defs = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "--no-hash",
                "--definitions-only",
                "-e",
                "foo",
                "-p",
                "multi.rs",
            ])
            .output()
            .unwrap(),
    );
    let defs_v: serde_json::Value = serde_json::from_str(&defs).unwrap();
    assert_eq!(defs_v["details"]["totalMatches"], 1);
    assert_eq!(defs_v["details"]["matches"][0]["line"], 1);
    assert_eq!(defs_v["details"]["matches"][0]["kind"], "definition");
    assert_eq!(defs_v["details"]["matches"][0]["column"], 18);

    // 2. Zero-match query with --exclude-comments / --definitions-only / --must-also-match
    // where lowercase pattern exists in comments/calls -> hint must be null
    for extra_args in [
        vec!["--exclude-comments", "-e", "comment_only_baz"],
        vec!["--exclude-comments", "-e", "COMMENT_ONLY_BAZ"],
        vec!["--definitions-only", "-e", "only_comment_bar"],
        vec!["--must-also-match", "never_present_marker", "-e", "only_comment_bar"],
        vec!["--definitions-only", "-e", "ONLY_COMMENT_BAR"],
        vec!["--must-also-match", "never_present_marker", "-e", "ONLY_COMMENT_BAR"],
    ] {
        let mut cmd = pi(tmp.path());
        cmd.args(["grep", "--json", "--no-hash", "-p", "multi.rs"]);
        cmd.args(&extra_args);
        let out = stdout(cmd.output().unwrap());
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["details"]["totalMatches"], 0, "args={extra_args:?}");
        assert!(
            v["details"]["hint"].is_null(),
            "expected null hint for {extra_args:?}, got {}",
            v["details"]["hint"]
        );
    }

    // 3. Multiline pattern (`-e '\npub fn target'`) aligns line, column, and text
    let ml = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "--no-hash",
                "-e",
                "\\npub fn target",
                "-p",
                "multi.rs",
            ])
            .output()
            .unwrap(),
    );
    let ml_v: serde_json::Value = serde_json::from_str(&ml).unwrap();
    assert_eq!(ml_v["details"]["totalMatches"], 1);
    let m0 = &ml_v["details"]["matches"][0];
    assert_eq!(m0["line"], 2);
    assert_eq!(m0["column"], 1);
    assert_eq!(m0["text"], "pub fn target() {}");
}

#[test]
fn grep_hyphen_patterns_anchors_scope_budget_binary_probe_and_eof_context() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();

    // 1. Hyphen-prefixed patterns ("->" and "--no-hash")
    fs::write(
        tmp.path().join("flags.txt"),
        "const f = (x) => x -> y;\nconst args = [\"--no-hash\"];\n",
    )
    .unwrap();
    for pat in ["->", "--no-hash"] {
        let out = stdout(
            pi(tmp.path())
                .args(["grep", "--json", "--no-hash", "-e", pat, "-p", "flags.txt"])
                .output()
                .unwrap(),
        );
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["details"]["totalMatches"], 1, "pat={pat}");
    }

    // 2. $-anchored pattern with --definitions-only / --exclude-comments and ^-anchored --must-also-match
    fs::write(
        tmp.path().join("anchors.rs"),
        "// comment_end\npub fn def_end() {}\ninterior_marker\n",
    )
    .unwrap();
    let dollar_def = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "--no-hash",
                "--definitions-only",
                "-e",
                "def_end\\(\\) \\{\\}$",
                "--must-also-match",
                "^interior_marker$",
                "-p",
                "anchors.rs",
            ])
            .output()
            .unwrap(),
    );
    let dollar_def_v: serde_json::Value = serde_json::from_str(&dollar_def).unwrap();
    assert_eq!(dollar_def_v["details"]["totalMatches"], 1);
    assert_eq!(dollar_def_v["details"]["matches"][0]["kind"], "definition");

    let dollar_cmt = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "--no-hash",
                "--exclude-comments",
                "-e",
                "comment_end$",
                "-p",
                "anchors.rs",
            ])
            .output()
            .unwrap(),
    );
    let dollar_cmt_v: serde_json::Value = serde_json::from_str(&dollar_cmt).unwrap();
    assert_eq!(dollar_cmt_v["details"]["totalMatches"], 0);

    // 3. Post-collation --scope-context + tight --max-output-bytes on multi-span line
    let mut scoped_src = String::from("pub mod outer {\n    /* sym */ pub fn sym() {}\n");
    for i in 0..30 {
        scoped_src.push_str(&format!("    pub fn extra_{i:02}() {{ let sym = {i}; let _ = sym; }}\n"));
    }
    scoped_src.push_str("}\n");
    fs::write(tmp.path().join("scoped.rs"), scoped_src).unwrap();
    let budget_out = stdout(
        pi(tmp.path())
            .args([
                "--max-output-bytes",
                "512",
                "grep",
                "--json",
                "--no-hash",
                "--scope-context",
                "-e",
                "sym",
                "-p",
                "scoped.rs",
            ])
            .output()
            .unwrap(),
    );
    let budget_v: serde_json::Value = serde_json::from_str(&budget_out).unwrap();
    assert_eq!(budget_v["details"]["truncated"], true);
    let first = &budget_v["details"]["matches"][0];
    assert_eq!(first["kind"], "definition");
    assert_eq!(first["column"], 22);
    assert_eq!(first["scope"].as_array().unwrap().len(), 1);
    assert_eq!(first["scope"][0]["line"], 1);

    // 4. >64KB binary file with ASCII header match before \x00 -> zero-match probe returns hint == null
    let mut bin_data = b"ASCII_HEADER_NEEDLE\n".to_vec();
    bin_data.resize(70_000, b'a');
    bin_data.push(0);
    bin_data.extend_from_slice(b"tail");
    fs::write(tmp.path().join("large.bin"), bin_data).unwrap();
    let bin_out = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "--no-hash",
                "-e",
                "ascii_header_needle",
                "-p",
                "large.bin",
            ])
            .output()
            .unwrap(),
    );
    let bin_v: serde_json::Value = serde_json::from_str(&bin_out).unwrap();
    assert_eq!(bin_v["details"]["totalMatches"], 0);
    assert!(
        bin_v["details"]["hint"].is_null(),
        "expected null hint for binary file, got {}",
        bin_v["details"]["hint"]
    );

    // 5. recompute_context on newline-terminated file with --exclude-comments -A 2 -> no phantom EOF line
    fs::write(
        tmp.path().join("eof.rs"),
        "// cmt_needle\nfn keep_needle() {}\n",
    )
    .unwrap();
    let eof_out = stdout(
        pi(tmp.path())
            .args([
                "grep",
                "--json",
                "--no-hash",
                "--exclude-comments",
                "-A",
                "2",
                "-e",
                "needle",
                "-p",
                "eof.rs",
            ])
            .output()
            .unwrap(),
    );
    let eof_v: serde_json::Value = serde_json::from_str(&eof_out).unwrap();
    let eof_content = eof_v["content"].as_str().unwrap();
    assert!(!eof_content.contains(" 3|"), "phantom EOF line in: {eof_content}");
}

#[test]
fn grep_symlink_hint_and_read_errors_separation() {
    let _serial = CLI_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tmp = tempfile::tempdir().unwrap();
    let target_dir = tmp.path().join("target");
    let link_dir = tmp.path().join("links");
    fs::create_dir_all(&target_dir).unwrap();
    fs::create_dir_all(&link_dir).unwrap();
    fs::write(target_dir.join("real.ts"), "export const needle = 1;\n").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(target_dir.join("real.ts"), link_dir.join("real.ts")).unwrap();

    let sym_out = stdout(
        pi(tmp.path())
            .args(["grep", "--json", "--no-hash", "-e", "needle", "-p", "links"])
            .output()
            .unwrap(),
    );
    let sym_v: serde_json::Value = serde_json::from_str(&sym_out).unwrap();
    assert_eq!(sym_v["details"]["matchCount"], 0);
    assert_eq!(sym_v["details"]["filesSearched"], 0);
    let hint = sym_v["details"]["hint"].as_str().unwrap_or("");
    assert!(
        hint.contains("symlink") && hint.contains("skipped"),
        "expected symlink-skipped hint, got: {hint}"
    );
    assert_eq!(sym_v["details"]["missingPaths"].as_array().unwrap().len(), 0);
    assert_eq!(sym_v["details"]["readErrors"].as_array().unwrap().len(), 0);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let locked = tmp.path().join("locked.txt");
        fs::write(&locked, "needle\n").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();

        let err_out = stdout(
            pi(tmp.path())
                .args([
                    "grep",
                    "--json",
                    "--no-hash",
                    "-e",
                    "needle",
                    "-p",
                    "locked.txt",
                    "-p",
                    "does_not_exist.txt",
                ])
                .output()
                .unwrap(),
        );
        let _ = fs::set_permissions(&locked, fs::Permissions::from_mode(0o644));
        let err_v: serde_json::Value = serde_json::from_str(&err_out).unwrap();
        assert_eq!(err_v["details"]["missingPaths"], serde_json::json!(["does_not_exist.txt"]));
        let read_errs = err_v["details"]["readErrors"].as_array().unwrap();
        assert_eq!(read_errs.len(), 1);
        assert!(read_errs[0].as_str().unwrap().contains("locked.txt"));
    }
}
