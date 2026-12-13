# Workstation LLM stability trials

Run `nix run .#llm-stability` on the workstation when the normal server is idle.
Port 8080 is unavailable during the trial, and restarting clears the prompt cache.
The tool checks all four slots before switching. A request arriving between
that check and shutdown can still be interrupted.

The default trial uses the installed server's arguments, two GPUs, a 92/8 layer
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
Keep the installed default pending independent validation on real workloads.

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
