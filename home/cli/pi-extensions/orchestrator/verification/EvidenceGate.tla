---- MODULE EvidenceGate ----
EXTENDS Naturals

CONSTANT Bug

\* An ordinary brief (optionally with a runtime probe), or a Pi extension
\* edit by the Planner or Executor. One further edit may race a check.
\* The environment supplies outcomes, not success claims.
VARIABLES required, mandatory, phase, route, needsReview, reviewed, inspected,
          revision, pending, ledger, observed, deployGap, decision, batch

workflow == <<required, mandatory, phase, route, needsReview, reviewed, inspected>>
evidence == <<revision, pending, ledger, observed>>
vars == <<workflow, evidence, deployGap, decision, batch>>

Idle == [kind |-> "none", at |-> 0]
Missing == [k \in required |-> "missing"]
Deployments == {"activate", "replace"}
Executing == phase \in {"execute", "resumed"}
Reviewable == required # {} \/ revision > 0

Init ==
    /\ required \in {{}, {"test"}, {"test", "runtime"}, {"ts"}, {"test", "ts"}}
    /\ mandatory \in IF "runtime" \in required THEN {TRUE}
                     ELSE IF required \in {{}, {"ts"}} THEN {FALSE} ELSE BOOLEAN
    /\ phase = IF required \in {{}, {"ts"}} THEN "direct" ELSE "execute"
    /\ route = IF Executing THEN "executor" ELSE "planner"
    /\ needsReview = mandatory
    /\ reviewed = FALSE
    /\ inspected = FALSE
    /\ revision = 0
    /\ pending = Idle
    /\ ledger = Missing
    /\ observed = [k \in required |-> [result |-> "missing", at |-> 0]]
    /\ deployGap = FALSE
    /\ decision = "none"
    /\ batch = "solo"

Start(k) ==
    /\ pending = Idle
    /\ pending' = [kind |-> k, at |-> revision]
    /\ UNCHANGED <<revision, ledger, observed>>

Edit ==
    /\ revision = 0
    /\ revision' = revision + 1
    /\ ledger' = IF Bug = "keep_after_edit" THEN ledger ELSE Missing
    /\ UNCHANGED <<pending, observed>>

\* "startup" is exit zero without the required runtime success line.
Finish ==
    LET k == pending.kind IN
    /\ pending # Idle
    /\ \E r \in {"ok", "failed", "blocked"} \cup (IF k = "runtime" THEN {"startup"} ELSE {}) :
        /\ observed' = [observed EXCEPT ![k] = [result |-> r, at |-> pending.at]]
        /\ ledger' = IF pending.at # revision /\ Bug # "late_result" THEN ledger
                      ELSE [ledger EXCEPT ![k] =
                          CASE r = "blocked" -> "blocked"
                            [] r = "ok" \/ (r = "startup" /\ Bug = "startup") -> "passed"
                            [] OTHER -> "failed"]
    /\ pending' = Idle
    /\ UNCHANGED revision

Collect ==
    /\ phase # "review"
    /\ (Edit \/ (\E k \in required : Start(k)) \/ Finish)
    /\ UNCHANGED <<workflow, deployGap, decision, batch>>

\* A second brief asks to skip review. It cannot cancel an existing debt.
Replan ==
    /\ phase = "execute"
    /\ phase' = "plan"
    /\ UNCHANGED needsReview

Resume ==
    /\ phase = "plan"
    /\ phase' = "resumed"
    /\ needsReview' = IF Bug = "skip_on_resume" THEN FALSE ELSE needsReview

EnterReview ==
    /\ Executing \/ phase = "plan" \/ (phase = "direct" /\ (Reviewable \/ Bug = "unreviewable_review"))
    /\ phase' = "review"
    /\ needsReview' = FALSE

Review ==
    /\ phase = "review"
    /\ \E kind \in {"status", "inspection"} :
        /\ inspected' = (inspected \/ kind = "inspection")
        /\ reviewed' = (reviewed \/ kind = "inspection" \/ Bug = "status_only")
    /\ UNCHANGED <<phase, needsReview>>

\* Vary the shadow advice independently at the new handoff. A routing
\* regression can send the resumed brief to a different target.
Transition ==
    /\ pending = Idle
    /\ (\/ /\ Replan \/ Resume \/ EnterReview
           /\ \E advice \in {"planner", "executor", "isolated"} :
                 route' = IF phase' # "resumed" THEN "planner"
                          ELSE IF Bug = "shadow_route" THEN advice ELSE "executor"
           /\ UNCHANGED <<reviewed, inspected>>
        \/ /\ Review
           /\ UNCHANGED route)
    /\ UNCHANGED <<required, mandatory, evidence, deployGap, decision, batch>>

\* Operational decisions use only the ledger and the current workflow flags.
Ready(action) ==
    \A k \in required :
        \/ ledger[k] = "passed"
        \/ k = "test" /\ Bug = ledger[k]
        \/ k = "ts" /\ action = "activate" /\ Bug = "skip_ts"

Verify ==
    /\ Ready("verify")
    /\ ~deployGap \/ Bug = "ignore_deploy_failure"
    /\ IF phase = "review" THEN reviewed ELSE ~needsReview
    /\ decision' = "verify"
    /\ UNCHANGED batch

Deploy(d, b) ==
    /\ phase # "review"
    /\ Bug # "deny_deploy"
    /\ b = "solo" \/ Bug = "mixed_deploy"
    /\ d # "replace" \/ "runtime" \in required \/ Bug = "no_probe"
    /\ Ready(d)
    /\ decision' = d
    /\ batch' = b

Decide ==
    /\ pending = Idle
    /\ (\/ Verify
        \/ /\ phase = "review" /\ reviewed
           /\ decision' = "repair"
           /\ UNCHANGED batch
        \/ \E d \in Deployments, b \in {"solo", "mixed", "nested"} : Deploy(d, b))
    /\ UNCHANGED <<workflow, evidence, deployGap>>

\* Failed/blocked deployment prevents verification, but a successful retry
\* clears the gap. Approval is observed before its result is available.
CompleteDeployment ==
    /\ decision \in Deployments
    /\ deployGap' \in BOOLEAN
    /\ decision' = "none"
    /\ batch' = "solo"
    /\ UNCHANGED <<workflow, evidence>>

Next ==
    \/ /\ decision = "none"
       /\ Collect \/ Transition \/ Decide
    \/ CompleteDeployment
    \/ /\ decision \in {"verify", "repair"}
       /\ UNCHANGED vars

Spec == Init /\ [][Next]_vars

\* Compare decisions with the original review obligation, raw results,
\* start revisions and actual inspection, not just the current gate flags.
Authorized == decision \in Deployments \/ decision = "verify"
FreshEvidence ==
    \A k \in required : (Authorized \/ ledger[k] = "passed") => observed[k].at = revision
TestResult(r) == "test" \in required /\ observed["test"].result = r
NoMissingCheck == TestResult("missing") => ~Authorized
NoFailedCheck == TestResult("failed") => ~Authorized
NoBlockedCheck == TestResult("blocked") => ~Authorized
IsolatedDeployment == decision \in Deployments => batch = "solo"
ExtensionBuilt == Authorized /\ "ts" \in required => observed["ts"].result = "ok"
RuntimeAccepted == Authorized /\ "runtime" \in required => observed["runtime"].result = "ok"
ReplacementNeedsProbe == decision = "replace" => "runtime" \in required
DeploymentSucceeded == decision = "verify" => ~deployGap
SubstantiveReview == phase = "review" /\ decision \in {"repair", "verify"} => inspected
ReviewPreserved == mandatory /\ decision = "verify" => phase = "review"
ReviewRequiresWork == phase = "review" => Reviewable

\* Also check the permissive direction, so a gate that always denies fails.
GoodEvidenceUsable ==
    /\ decision = "none" /\ pending = Idle
    /\ \A k \in required : observed[k] = [result |-> "ok", at |-> revision]
    => /\ phase # "review" => ENABLED (Decide /\ decision' = "activate" /\ batch' = "solo")
       /\ Executing /\ "runtime" \in required => ENABLED (Decide /\ decision' = "replace" /\ batch' = "solo")
       /\ ~deployGap /\ (IF phase = "review" THEN inspected ELSE ~mandatory)
          => ENABLED (Decide /\ decision' = "verify")

ShadowIndependent == route = IF Executing THEN "executor" ELSE "planner"
====
