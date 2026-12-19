# Workstation LLM stability trials

## Matrix model comparison and admission checks

The optional Nano trial shares the workstation GPUs with the usual Qwen
service. Maui's Network agent and Tala's Pua agent keep their existing
private forwards and request IDs. Both reach the workstation through
`127.0.0.1:8080`. The default Qwen service owns that address when the
trial is off. Its normal startup is unchanged.

Use `llm-trial history` to compare complete runs without touching the model.
`llm-trial compare` benchmarks the currently served endpoint and prints the
updated comparison. It returns a nonzero exit status if the service fails
the checks. It never swaps weights or takes an active endpoint offline.
To run it directly from the checkout, use
`"$(nix build --no-link --print-out-paths .#llm-stability)/bin/llm-trial" history`.

Every trial startup runs the comparison on the candidate before allowing
agent traffic. `nemochonk.service` loads the candidate on loopback port 8081.
Its companion `nemochonk-agents.service` waits up to two minutes for model
metadata, checks the running systemd invocation and command line, then runs
the suite with the same budget selection used for live requests. Port 8080
is unavailable during loading and qualification because both models need
the same GPUs. Start trials when the agents are idle. The bridge listens
only after a pass. On startup failure, systemd starts `local-llm.service`,
which conflicts with the trial and returns the agents to Qwen.
If an outbound connection temporarily uses 8080 as its source port, the
bridge retries the bind for up to 75 seconds. It leaves the owner alone.

The startup checks require all of the following.

- Every slot reports at least 196,608 tokens, with no inference in progress.
- At least 22 of 25 answers pass. This includes at least 10 of 12 agent
  cases, all four exact tool calls, at least nine of 12 reasoning questions
  and the image headline. Tool arguments must match as JSON objects.
- The 95th percentile is at most 45 seconds. Each request must complete
  before the 65-second agent deadline. HTTP failures, truncated responses,
  unexpected reply models, cached prompts and invalid token counts fail
  qualification. A slot advertising a large window is a capacity check.
  Run a long-document retrieval test separately to check recall.

For a bridge-only update, run `llm-trial qualify` against the already loaded
candidate. This leaves the current bridge running. A pass issues a single-use
approval valid for ten minutes for that binary path, model process, command
line, server build and systemd invocation. A new candidate must qualify
again. Normal service startup needs no manual preflight. Observe progress
with `journalctl --user -u nemochonk-agents.service -f`. Stop the trial
with `systemctl --user stop nemochonk.service` to return to Qwen.

### Per-request budgets

On the trial bridge, the last user message determines the reasoning budget.
Routine lookups, tool results and requests with thinking disabled keep the
96-token ceiling. Code, math and troubleshooting cues can raise it to 680.
The heuristic looks at the final 2,048 bytes of user text. It can miss an
implicit reasoning task or overestimate the difficulty of a simple request.
Explicit client budgets and reasoning settings take priority. The bridge
reserves up to 88 completion tokens for the answer and leaves the client's
overall limit unchanged. `X-Reasoning-Budget-Tokens` shows a budget inserted
by the bridge. Pua's transport returns just the JSON body, so check that
header on the workstation's port 8080. Calls directly to the underlying
port 8081 bypass the policy.

### Reproducible fixtures and results

The benchmark uses synthetic network and archive records, the existing 12
reasoning questions and the same local newspaper JPEG as the three-model
comparison. The workstation keeps it at
`~/.local/share/llm/fixtures/headline.jpg`. To restore the fixture, decode
the first image data URL from the original comparison's `image.json`.
The runner checks the SHA-256 before testing. Missing or changed fixtures
fail closed. The image and private runtime files stay outside Git.

Each completed run produces a mode-0600 JSONL file in
`$XDG_STATE_HOME/llm-trial/`, normally `~/.local/state/llm-trial/`.
Interrupted runs retain a
`.partial` suffix and are excluded from history. The trial saves task IDs,
pass/fail, budget, latency, token counts, load, CPU time, total VRAM and an
estimate of the two GPUs' energy. The latter includes desktop activity and
excludes CPU energy. Unavailable counters appear as `n/a`. The benchmark
does not record live messages or model reasoning. Compare runs with similar
load. A gate decision in history is informative and cannot authorize startup.

The optional user unit is built at
`share/systemd/user/nemochonk-agents.service` inside the `llm-stability`
output. The workstation pins that output at
`~/.local/share/llm/trial-package` and links its CLI and user unit. Keep
the existing `nemochonk.service.wants/nemochonk-agents.service` dependency.
For a first migration from the old socat bridge, stop that bridge while
its original unit definition is loaded. Otherwise socat's termination
status of 143 can trigger the new fallback. After updating the unit link,
reload the user manager and start the bridge. Subsequent bridge updates
can use a bridge-only restart when idle. The direct trial and Qwen
services remain mutually exclusive. No remote deployment is needed.

## Swift stability trials

The workstation default is Swift Q4_K_XL with calibrated K=10. The service
loads the patched b13171 library privately. Clients keep the existing
`qwen4-35b-a3b-local` alias. Set `useSwift = false;` in
`home/services/local-llm.nix` and rebuild to restore the original model,
projector and router together. Keep the original weights on disk. The
Swift second shard links to the identical stock shard on this machine.

Run `nix run .#llm-stability` on the workstation when the normal server is idle.
Port 8080 is unavailable during the trial, and restarting clears the prompt cache.
The tool checks all four slots before switching. A request arriving between
that check and shutdown can still be interrupted.

The default trial explicitly selects the original UD-Q4_K_XL weights and
unmodified router. It uses the installed server's two GPUs, a 92/8 layer
split, two-token MTP drafting and a shared 262,144-token context. It checks three
known answers before and after ten rounds. Each round uses greedy decoding with
a fixed seed, prompt caching disabled, and 192 generated tokens each for binary
search, an explanation of tides and Go unit tests. The reported rates measure
generation. These checks do not grade the generated code or measure full-context
accuracy.

## Running a comparison

- Use `nix run .#llm-stability -- -rounds 2` for a short baseline. Keep the same
  number of rounds across configurations for comparisons.
- Add `-icd /nix/store/…/share/vulkan/icd.d/radeon_icd.x86_64.json` to select
  a different Mesa build for the trial alone. The tool prints the actual loaded
  library path and the trial PID.
- Add `-sync` to disable asynchronous Vulkan execution.
- Add `-extended` for a solid-color vision check, four concurrent clients and
  a retrieval prompt of about 250,000 tokens. Allow several extra minutes.
- **Experimental** `-single` runs on the R9700 alone with a batch size of 1024
  and microbatch size of 256. This has triggered GPU resets. Other applications
  using that GPU may lose work. Reserve it for controlled driver testing.

## Native ROCm on the R9700

Build the pinned upstream HIP server before stopping the normal service.
The trial uses the same llama.cpp b13171 release and model files as Vulkan.

```sh
hip=$(nix build --no-link --print-out-paths .#llama-cpp-rocm)
nix run .#llm-stability -- -rocm "$hip/bin/llama-server" -rounds 12 -extended
```

The benchmark selects ROCm device zero and checks that only the R9700 is
visible. It removes `HSA_OVERRIDE_GFX_VERSION` for the trial so ROCm detects
gfx1201. It verifies that the server mapped both the selected HIP backend
and the HIP runtime. The trial uses a batch size of 1024 and microbatch size
of 256. Vulkan options `-icd` and `-sync` are incompatible with `-rocm`.

## Recovery

The temporary user service `llm-stability.service` listens on a private Unix
socket. Its systemd conflict stops `local-llm.service`. On success, error or
Ctrl-C the client stops the temporary unit, and systemd starts the original
service through `ExecStopPost`. The client checks the original command line,
slot count and context. If the client is killed, systemd limits the trial to
15 minutes for the original probes or 35 minutes per 200-task trial. No service file or system driver is replaced.

To stop a trial manually, run `systemctl --user stop llm-stability.service`.
Check `curl -fsS http://127.0.0.1:8080/health` after model loading. If needed,
run `systemctl --user start local-llm.service`. Inspect the trial journal with
`journalctl --user -u llm-stability.service -b` and match kernel timeout messages
in `journalctl -k -b` to the trial PID.

## December 2026 investigation

With llama.cpp b13171 and kernel 7.3.8, the R9700 alone reached about 160
tokens/s on code but produced Vulkan device loss on both compute and graphics
queues with Mesa 26.3.1. Mesa 26.3.2 failed on the compute queue in round 9 of
12. Mesa 26.3.1 with asynchronous Vulkan execution disabled failed in round 2
of 15. Both runs reported an amdgpu ring timeout for the trial PID and a
successful queue reset. The original service recovered after both failures
and a separate forced termination. These results leave the underlying cause
unresolved. Keep the dual-GPU configuration as the baseline.

## Swift efficiency and exact answers

The Swift comparison uses [UkisAI's Q4_K_XL GGUF](https://huggingface.co/ukisai/Swift-Qwen4-35B-A3B-GGUF/tree/660ec6cb76afef682697c24d03c331ee2d9c0d05).
Place the two Q4_K_XL shards and the matching BF16 projector together. The
second shard has the same SHA-256 as the installed base model's second shard
and can be symlinked. Verify all three files against the publisher's hashes
before use.

```sh
swift="$HOME/.local/share/llm/models/Swift-Qwen4-35B-A3B-Q4_K_XL"
nix run .#llm-stability -- -rounds 12 -reasoning high
nix run .#llm-stability -- -rounds 12 -reasoning high -swift "$swift"
```

The fixed-length rounds measure generation with thinking disabled. The
`-reasoning high` flag adds one pass over twelve local tasks using greedy decoding,
high reasoning effort and a 2,048-token limit per answer. Scoring requires a
normal stop and an exact answer after trimming outer whitespace. A wrong
answer counts against the score but does not interrupt later questions.
The benchmark counts the reasoning field with the local tokenizer because
b13171 omits that token count from chat usage. Elapsed time covers the chat
requests, excluding token counting, server startup and the fixed-length runs.
This small suite tests code tracing, math, ordering and formatting. It does
not reproduce Terminal-Bench or establish general model equivalence.

Use `-reasoning xhigh` for the second comparison. Both models get the same
effort, prompts, greedy sampling and cap. Warm-up checks tolerate boldface
around the three expected short answers. The twelve scored questions use
strict matching at both effort levels.

### Workstation results on December 12, 2026

Each generation rate below is the median in tokens/s over 12 fixed-length
rounds. Retrieval time measures prompt processing for the same 249,995-token
input. All three configurations returned the correct code without truncation
and passed the vision and concurrency checks.

| Configuration | Binary search | Tides | Unit tests | Retrieval prompt |
|---|---:|---:|---:|---:|
| Qwen4, dual Vulkan | 111.6 | 91.9 | 110.4 | 154.0 s |
| Qwen4, R9700 ROCm | 119.6 | 98.4 | 120.3 | 210.9 s |
| Swift, dual Vulkan | 119.9 | 87.7 | 120.0 | 156.5 s |

The ROCm trial loaded the upstream HIP build with the Nix ROCm 7.2.4 runtime.
It completed without a GPU reset. A separate system activation interrupted
one retrieval run, which was repeated from a fresh server. Its slower prompt
processing matters for long inputs despite higher generation rates.

Each reasoning row below is a single pass over the same twelve questions
on dual-GPU Vulkan. Times vary with workstation load. A Nix process was
active during part of the Swift high run.

| Model | Effort | Exact | Generated tokens | Thinking tokens | Elapsed |
|---|---|---:|---:|---:|---:|
| Qwen4 | high | 12/12 | 3,813 | 3,736 | 38.08 s |
| Swift | high | 11/12 | 3,298 | 3,221 | 33.54 s |
| Qwen4 | xhigh | 9/12 | 5,574 | 5,503 | 57.93 s |
| Swift | xhigh | 11/12 | 3,991 | 3,912 | 37.17 s |

The base model hit the 2,048-token limit on the Go loop question at xhigh.
Interpret the comparison as performance within that budget. Swift used fewer
thinking tokens at both efforts, but the installed Qwen4 at high effort had
the highest exact score. The deployed model and backend remain unchanged.

Focused reruns distinguished content errors from formatting. Swift at high
gave 220 paths instead of 150. Swift at xhigh gave the right count, 420,
wrapped in Markdown bold despite the plain-answer instruction. Base at xhigh
gave 7 instead of 10 on the Python question and 435 instead of 420 on the
counting question. The table retains the original strict scores.

## Expert routing experiment

Build the matching b13171 library and client once. Run the control and each
candidate separately while the server is idle. Each command takes port 8080
offline for the duration of that trial and then restores the normal server.

```sh
router=$(nix build --no-link --print-out-paths .#llama-token-alpha)
bench=$(nix build --no-link --print-out-paths .#llm-stability)/bin/llm-stability
"$bench" -rounds 1 -reasoning high -suite
"$bench" -rounds 1 -reasoning high -suite -router "$router" -experts 8 -alpha
"$bench" -rounds 1 -reasoning high -suite -router "$router" -experts 16
"$bench" -rounds 1 -reasoning high -suite -router "$router" -experts 16 -alpha
```

Repeat the calibrated command with 6, 10 or 12 experts. For Swift, add
`-swift "$swift"` to both control and candidate. The trial overrides the
library search path only in the temporary service and verifies the loaded
library via the server's memory mappings. The normal server and the GGUF
files are unchanged. The patch applies to routed layers including the MTP
block. Shared experts are unchanged.

The term K here counts routed experts per token. The sampling top-k setting
does not change. Let S(k) be the sum of the largest k router probabilities
for a token. The [published hook](https://gist.github.com/namastex888/89d6b67857b793d7cd961258d286dedc)
multiplies normalized weights by S(k)/S(8). The patch divides the selected
probabilities directly by S(8), using the original descending sort even for
K below eight. It retains llama.cpp's denominator clamp and bypasses the new
graph at K=8. The [research paper](https://arxiv.org/abs/2612.13386) studies
expert reduction. Increasing K is an experimental extension.

The suite adds 12 cases to the original twelve. The 24 cases include seven
code traces, four Brazilian Portuguese questions, four JSON formatting and
transformation tasks, and nine math and logic questions. JSON prompts test
exact output, without calling external tools. Fixed-length speed probes
ignore EOS to obtain 192 tokens. Scored chat tasks stop normally or at
2,048 tokens. Correct answers per minute uses only timed chat requests,
including unsuccessful attempts. A single greedy run is a screening test.
Small differences in elapsed time can reflect other workstation activity.

### Routing results on December 12, 2026

All rows used Q4_K_XL on the R9700 and RX 7900 GRE, Vulkan b13171, a 92/8
split, Q8 KV caches, two-token speculative drafting, four slots and the
262,144-token shared context. The scores below concern short prompts.
They do not establish long-context accuracy or parity with SGLang NVFP4.
Each timing is a single run, summed over the 24 chat calls. Small differences
should be interpreted in light of the 2.09-second spread between the controls.

| Model | Experts | Calibration | Exact | Tokens | Seconds | Correct/min |
|---|---:|---|---:|---:|---:|---:|
| Qwen4 | 8 | Installed | 23/24 | 5,380 | 55.68 | 24.78 |
| Qwen4 | 8 | Patched identity | 23/24 | 5,380 | 57.77 | 23.89 |
| Qwen4 | 6 | Token α | 22/24 | 7,387 | 75.14 | 17.57 |
| Qwen4 | 10 | None | 23/24 | 6,597 | 71.65 | 19.26 |
| Qwen4 | 10 | Token α | 24/24 | 5,536 | 62.02 | 23.22 |
| Qwen4 | 12 | Token α | 22/24 | 4,322 | 50.86 | 25.95 |
| Qwen4 | 16 | None | 22/24 | 4,548 | 57.11 | 23.11 |
| Qwen4 | 16 | Token α | 20/24 | 4,035 | 53.76 | 22.32 |
| Swift | 8 | Installed router | 22/24 | 4,481 | 44.15 | 29.89 |
| Swift | 10 | None | 24/24 | 4,451 | 47.96 | 30.03 |
| Swift | 10 | Token α | 23/24 | 3,992 | 42.83 | 32.22 |
| Swift | 16 | Token α | 22/24 | 3,570 | 43.05 | 30.66 |

The [reported K=16 result](https://x.com/AgentSparko/status/2131757665315369230)
did not reproduce here. Qwen4 generated 25% fewer tokens but saved just 1.92 s.
It missed Python aliasing, path counting, interval logic and compact JSON.
At K=10, calibration resolved a Python loop that exhausted the uncalibrated
token budget. It was the only perfect Qwen4 base run and took 11% longer than stock.
All configurations passed all four Portuguese questions.

Calibrated Swift K=10 solved the path and Go slice capacity cases missed by Swift K=8.
Its JSON answer had the correct keys and values but included spaces despite
the compact output requirement. Stock Qwen4 missed the Python loop. Equal
scores therefore hide a change in which prompts fail. Most of the time
saving came from switching models. Calibrated Swift K=10 took only 1.32 s less than
Swift K=8. In the three fixed-length probes calibrated Swift K=10 delivered 103.0,
87.4 and 108.3 tokens/s against 114.5, 91.7 and 108.3 for stock Qwen4.
The gain in completed answers came from shorter generations.

Across the scored calls the server accepted 71.89% of draft tokens on stock
Qwen4, 74.04% on calibrated Qwen4 K=10, 82.65% on Swift K=8 and 84.36% on
calibrated Swift K=10. Sampled GPU memory use was around 30 GB and 7.6 GB
on the two cards. These samples do not measure peak use.

A separate numerical check compared the patched weight calculation against
the explicit ratio in double precision on both Vulkan devices. Across 30,264
weights at K=6, 8, 10, 12 and 16, with 1, 3, 31 and 256 rows, maximum absolute
error was below 1.38e-7. The patched K=8 control reproduced stock per-task
scores and generated token counts.

Repeating calibrated Swift K=10 with `-extended` yielded 23/24 in 42.54 s
with identical per-task scores and token counts. Vision, four concurrent
clients and retrieval of a code at the beginning of 249,995 tokens passed.
Prompt processing took 165.07 s versus 154.0 s for the earlier Qwen4 control.
Nix checks overlapped part of the long prompt. A single retrieval probe
cannot establish accuracy across the context window.

Swift at K=10 without calibration scored 24/24 twice, taking 47.96 and
47.35 seconds. The second pass also passed vision, four simultaneous clients
and the same 249,995-token retrieval probe in 152.81 s. The mean short suite
time was 14.4% below stock Qwen4. The two runs repeated the same questions.
They demonstrate repeatability on these prompts, not broader accuracy.
The 200-task comparison below informed the subsequent choice of calibration.

```sh
"$bench" -rounds 1 -reasoning high -suite -router "$router" -experts 10 -swift "$swift" -extended
```

## Paired 200-task regression check

Run when port 8080 can be offline during each trial. The wrapper checks
that the four slots are idle before switching and verifies the installed
server after each trial. A two-pair test can take tens of minutes. Each
trial has its own systemd timeout. Interrupting the wrapper stops the trial
and restores the installed server.

```sh
bench=$(nix build --no-link --print-out-paths .#llm-stability)/bin/llm-stability
router=$(nix build --no-link --print-out-paths .#llama-token-alpha)
swift="$HOME/.local/share/llm/models/Swift-Qwen4-35B-A3B-Q4_K_XL"
"$bench" -rounds 1 -compare 2 -swift "$swift" -router "$router" -experts 10
```

The first pair runs stock then candidate, the second reverses that order.
Both first-pair runs must pass the image, concurrent clients and 249,995-token
retrieval probes. Each run requires four slots reporting 262,144 tokens.
The comparison exits with an error if a previously correct answer fails,
any category loses points, total time fails to improve, or correct answers
per minute fail to increase. The separate `target50` field checks for a
1.5× increase in correct answers per minute. The command never deploys
a candidate. A failed check leaves the normal server running.

For a single screening run replace `-compare 2` with `-holdout`. Add
`-extended` for the long probe in that mode. Use `-alpha` with the patched
router to test token calibration. Use `-direct` to turn off thinking for
the candidate's 200 requests. The paired stock control always uses high
effort. Redirect stdout to a file to retain one JSON line per question
alongside the trial markers and summaries. Only short failed final answers
or simulated calls are logged. Reasoning text is discarded.

### Scoring

Each run uses the same 200 prompts, separate from the initial 24. Each
request uses temperature zero, seed 42, a 2,048-token limit and no prompt
cache reuse. Timing covers serial requests, including misses. It excludes
startup, scoring, fixed-length speed probes and the extended checks.

- **Code** runs 50 generated Go integer expressions in a restricted
  interpreter against 288 input pairs each. It permits arithmetic, bitwise
  operators, min and max. It cannot invoke external commands. These tests
  cover small expressions, not full software engineering tasks.
- **Reasoning** includes 50 arithmetic, geometry, counting, logic, date
  and probability questions.
- **Brazilian Portuguese** includes 50 vocabulary, grammar, comprehension
  and everyday arithmetic questions. Both text groups use case-insensitive
  exact matching after trimming outer whitespace.
- **Tools** offers five simulated inventory functions on 50 English and
  Portuguese prompts. One native function call with the right name and
  matching parsed JSON arguments is required. No inventory is changed.

Repeats measure timing and reproducibility on the same questions. Related
tasks share patterns. A single long retrieval checks capacity and basic
recall. These probes cannot establish general model equivalence.

### December 12 workstation measurements

The two paired runs used the original Qwen4 model and Swift K=10 without
calibration. Both used high effort. Each model repeated the same per-task
scores and generated token counts in the reverse order. Times below are
means over the two passes.

| Group | Stock correct | Swift correct | Stock seconds | Swift seconds |
|---|---:|---:|---:|---:|
| Go expressions | 46 | 44 | 205.8 | 135.6 |
| Reasoning | 50 | 49 | 39.8 | 33.1 |
| Portuguese | 46 | 47 | 70.8 | 61.5 |
| Function calls | 45 | 45 | 186.1 | 123.5 |
| Total | 187/200 | 185/200 | 502.5 | 353.7 |

Stock generated 43,555 tokens and Swift generated 29,655 per run.
Throughput rose from 22.33 to 31.38 correct answers per minute (+40.56%).
Both passed vision, concurrency and retrieval. Processing 249,995 tokens
took 153.21 seconds on stock and 149.85 seconds on Swift.

The gate rejected Swift on both coding and reasoning. It lost code-21,
code-31, code-48, math-01, tool-18 and tool-19 while gaining code-37,
pt-14, tool-05 and tool-14. Equal tool scores concealed different failures.
For example, Swift returned no native call for two dispatch and receipt
requests that stock handled correctly.

Two further screens used the same questions and scoring against the paired
stock measurements. Disabling thinking on stock scored 145/200 in 99.03 s
on one run. Scores fell in all four groups (32, 32, 38, 43).

Calibrated Swift K=10 repeated 190/200 in 367.47 and 359.19 seconds, with
29,348 generated tokens each time. These two runs were consecutive, outside
the alternating pair. The earlier extended test of this configuration
passed retrieval, concurrency and vision.

| Group | Stock correct | Calibrated Swift correct | Calibrated Swift seconds |
|---|---:|---:|---:|
| Go expressions | 46 | 47 | 124.5 |
| Reasoning | 50 | 50 | 33.5 |
| Portuguese | 46 | 46 | 72.1 |
| Function calls | 45 | 47 | 133.3 |
| Total | 187/200 | 190/200 | 363.3 |

Calibrated Swift completed 31.38 correct answers per minute (+40.5%).
The 50% target required 33.49. Its speedup came from shorter generations.
It fixed code-30, code-37, pt-14, tool-05 and tool-14, but lost code-31
(bit toggle) and pt-17 (spelling of ideia). Those two regressions fail the
per-question rule even though every group matched or exceeded stock.
The workstation owner accepted those tradeoffs and selected calibrated Swift.
The automated gate still rejects individual regressions. These results alone
cannot establish a general accuracy advantage.

## Swift speculative decoding test

Run when the service can be interrupted. The sweep reads the active Swift
directory and routing library from the running server, verifies calibrated
K=10, and uses a private trial server for each depth. It restores port 8080
between trials. It expects the installed two-token configuration.

```sh
bench=$(nix build --no-link --print-out-paths .#llm-stability)/bin/llm-stability
"$bench" -mtp-sweep -rounds 4
"$bench" -mtp-depth 2 -rounds 1 -suite -reasoning high
```

The sweep starts and ends at depth 2. Use `-mtp-depth 0` to disable
speculation or select a single depth from 1 through 8. A single-depth
trial accepts `-holdout` and `-extended` for more extensive validation.
Each round hashes the three length-delimited generated strings together.
The decode rate divides the total number of generated tokens by the sum
of server prediction times. It excludes prompt processing and startup.
The draft acceptance fraction uses all proposed tokens in the timed probes.

### December 12, 2026 measurements

Four rounds of three 192-token requests per setting, 2,304 output tokens
per trial. Prompt columns are median tokens per second. Overall rates use
pooled prediction time. All drafting depths produced the same text in all
rounds. Disabling speculation produced different text.

| Draft limit | Binary search | Prose | Unit tests | Overall | Accepted |
|---|---:|---:|---:|---:|---:|
| 2 (first) | 96.7 | 83.6 | 104.9 | 94.80 | 1,352/1,872 |
| Off | 87.8 | 87.4 | 88.5 | 88.18 | — |
| 1 | 90.9 | 83.4 | 95.4 | 90.21 | 1,028/1,260 |
| 3 | 95.7 | 72.9 | 105.1 | 89.36 | 1,463/2,475 |
| 4 | 88.1 | 67.0 | 108.2 | 84.87 | 1,552/2,930 |
| 6 | 74.7 | 54.8 | 101.4 | 72.55 | 1,596/4,144 |
| 2 (repeat) | 101.4 | 87.7 | 109.4 | 99.17 | 1,352/1,872 |

The 24 high-effort questions were run at depths 1, 2, 3, 3 and 2 in that
order. Each run scored 23/24 and generated 3,992 tokens. The sole miss
was additional whitespace in otherwise correct JSON. Depth 1 took 48.20 s.
Depth 2 took 43.44 and 42.49 s. Depth 3 took 42.77 and 42.66 s. Their
relative order reversed and the means differed by only 0.25 s. Keep depth
2 for mixed workloads. It led the fixed-length sweep at both ends and
matched the other depths on the scored tasks. These trials did not retest
long-context retrieval or the 200-question suite.

## Final Swift tuning trials

The workstation tests use two GPUs, calibrated K=10, four slots, Q8 KV,
vision and a shared 262,144-token context. Each profile adds two uncached
8,195-token prompts with different verification codes. Both must be
retrieved exactly. Split ratios are llama.cpp layer-placement weights.
The logical batch limits a call and the physical batch limits each chunk.

```sh
bench=$(nix build --no-link --print-out-paths .#llm-stability)/bin/llm-stability
feedback=$(nix build --no-link --print-out-paths .#llama-feedback)
"$bench" -mtp-depth 2 -rounds 3 -tune primary
"$bench" -mtp-depth 2 -rounds 3 -tune control -feedback-lib "$feedback" -suite -reasoning high
"$bench" -mtp-depth 2 -rounds 3 -tune feedback -feedback-lib "$feedback" -suite -reasoning high
```

Only the last two commands load the trial libllama-common. The first of
these fixes the depth at two. The second starts at two and uses a cap of
three. At each verification it weights the latest accepted fraction by
20% and the previous estimate by 80%. Estimates below 55% select one
draft token, above 84% select three, and the rest select two. Each slot
resets its estimate to 72% on request start. The trial logs the previous
request's depth counts on the next start for that slot.

### GPU and batch measurements

The first control overlapped the end of a build during round one. For
all rows the generation rate pools equal-length requests from rounds two
and three, using the reported prompt-specific rates rounded to 0.1.
Prompt ingestion uses the total input tokens divided by total prompt time.
All retrieval probes passed. Only the 84/16 split changed the generated
text across the three short probes relative to the control.

| Profile | Split | Batch | Physical | Generation tok/s | Ingestion tok/s |
|---|---|---:|---:|---:|---:|
| control | 92/8 | 2048 | 512 | 103.1 | 2666 |
| balanced | 84/16 | 2048 | 512 | 102.1 | 2529 |
| primary | 95/5 | 2048 | 512 | 105.6 | 2723 |
| small | 92/8 | 1024 | 512 | 104.0 | 2661 |
| micro | 92/8 | 2048 | 256 | 103.7 | 2061 |
| large | 92/8 | 4096 | 512 | 103.8 | 2662 |
| wide | 92/8 | 2048 | 1024 | 102.2 | 2819 |
| control repeat | 92/8 | 2048 | 512 | 101.6 | 2662 |

### Matched acceptance-feedback test

Both runs loaded the same experimental library. A separate system
activation interrupted the first control, which was discarded and rerun.
The fixed control generated 100.74 tokens/s and completed the 24 scored
questions in 41.24 s. The adaptive run generated 96.09 tokens/s and took
42.01 s. Both scored 23/24 and generated 3,992 tokens on the questions.
The sole failure was whitespace in the compact JSON answer. The counters
logged 212, 1,007 and 791 verification steps at limits one, two and three
respectively, excluding each slot's final request. The acceptance feedback
was active, with no observed speed advantage.

### Combined hardware settings

The combined profile uses 95/5 with a 2,048 logical batch and 1,024 physical
batch. It and the normal 92/8, 2,048/512 control used the original common
library. They ran in both orders. Sampling the primary GPU showed about
1.2 GiB free with the combined settings and 4.0 GiB free with the control.
These are snapshots, not peak memory measurements.

| Configuration | First pass | Reverse order | Mean | Correct per pass |
|---|---:|---:|---:|---:|
| Normal | 44.87 s | 41.39 s | 43.13 s | 23/24 |
| Combined | 44.43 s | 42.10 s | 43.27 s | 23/24 |

The combined configuration read the 8,195-token prompts about 16.5% faster
(2,930 versus 2,515 tokens/s pooled across four prompts). It generated
4,054 tokens on the scored suite against 3,992 on the normal settings.
Both missed the same compact JSON formatting requirement. Neither won both
orders on completed answers. Retain fixed depth 2, 92/8 and 2,048/512 for
the general workstation service. The tuning runs verified the configured
context and 8,195-token retrieval. They did not repeat the 200-task suite
or the 249,995-token check.
