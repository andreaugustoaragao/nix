---
name: verify-network-changes
description: Verify Network change notifications after edits to Loki reads, poll overlap, Matrix retries, deduplication or state persistence in pkgs/matrix-ops.
---

# Network change delivery

Run `go run -C pkgs/matrix-ops ./verification` from the Nix repository root with Go 1.26+ and Java 21. First use downloads checksum-pinned TLC 1.7.4. An offline run can use the cache or `TLA2TOOLS` pointing to that jar.

Read every result with pstack `/statechart`. Use `verification/Changes.tla` and each configuration in that directory. If a replay unexpectedly passes, check that its historical transition is still reachable. A failed fixed invariant can mean a lost or duplicate room announcement. Reproduce its shortest path with the Go HTTP and disk tests before changing the model. Keep security and legal assertions intact.

| Action | Production source under `pkgs/matrix-ops/internal` |
| --- | --- |
| BeginPoll, QueryLoki | `changes/watcher.go` Watcher.PollOnce and `clients/clients.go` Backend.QueryLokiRange |
| SendTransaction | `changes/watcher.go` Watcher.post and `matrix/client.go` Client.SendTransaction |
| CommitChanges, Restart | `state/state.go` Store.CommitChanges, Store.ChangeReceipts and Load |

Two calls share one watcher. Two events represent consecutive notification batches in one overlap window. Each model batch holds one event. Each send accepts or rejects an unchanged batch. A failed save writes nothing. Restarts occur between polls before receipts expire. The model excludes page boundaries, elapsed time, changed batches on retry, multiple processes, ambiguous network acknowledgments, power loss and delivery liveness. HTTP tests cover actual batch sizes and disk reloads.

The fixed configuration must satisfy all six invariants and deadlock checks. Each other configuration must break its named invariant. A parser failure or timeout proves nothing.

Replay baseline `e5e2aa7769484ee88e86a6f4e2b5a387bc6ced65`. Fixed source reviewed at `381465317d8479e3bd4cca22ba7836b8085e9054`. Compare the fixed source against `verification/reviewed.sha256` with `cd pkgs/matrix-ops && sha256sum -c verification/reviewed.sha256`. Update the reviewed revision only after tracing changed transitions and rerunning both the checker and real tests.
