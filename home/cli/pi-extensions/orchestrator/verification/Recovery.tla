---- MODULE Recovery ----
EXTENDS Naturals

CONSTANTS Bug, MaxHandoffs, MaxReviews, MaxRepairs, MaxRechecks

\* One task, just after the first execute handoff. The primary check can
\* be a runtime probe. Repairs and steered resumes request skip and name
\* only the other check. Explicit replans retain the same requirements.
\* 'observed' belongs to the environment; 'tracked' is the gate's set of
\* obligations. Inspection is a substate of review, not task completion.
VARIABLES runtime, phase, worked, observed, tracked, needsReview,
          handoffs, reviews, repairs, rechecks, repairEdges

Checks == {"primary", "other"}
evidence == <<worked, observed>>
budgets == <<handoffs, reviews, repairs, rechecks>>
run == <<phase, evidence, tracked, needsReview, budgets>>
vars == <<runtime, run, repairEdges>>
Planning == phase \in {"plan", "steered"}
Reviewing == phase \in {"review", "inspected"}

Init ==
    /\ runtime \in BOOLEAN
    /\ phase = "execute"
    /\ worked = FALSE
    /\ observed = [k \in Checks |-> "missing"]
    /\ tracked = Checks
    /\ needsReview = runtime
    /\ handoffs = 1
    /\ reviews = 0
    /\ repairs = 0
    /\ rechecks = 0
    /\ repairEdges = 0

\* A declaration alone isn't work. An edit invalidates passes but cannot
\* turn a missing, failed or blocked check into a stale pass.
Work ==
    /\ phase = "execute"
    /\ worked' = TRUE
    /\ (\/ \E k \in Checks, r \in {"passed", "failed", "blocked"} :
                 observed' = [observed EXCEPT ![k] = r]
        \/ observed' = [k \in Checks |-> IF observed[k] = "passed" THEN "stale" ELSE observed[k]])
    /\ UNCHANGED <<phase, tracked, needsReview, budgets>>

Replan ==
    /\ phase = "execute"
    /\ phase' = "plan"
    /\ UNCHANGED <<evidence, tracked, needsReview, budgets>>

Steer ==
    /\ phase = "inspected"
    /\ phase' = "steered"
    /\ needsReview' = TRUE
    /\ tracked' = IF Bug = "clear_on_steer" THEN {} ELSE tracked
    /\ UNCHANGED <<evidence, budgets>>

\* Commit at turn end. A resume following an interrupted repair is not a
\* second repair, even though the task has previously entered review.
Execute ==
    /\ Planning \/ phase = "inspected"
    /\ handoffs < MaxHandoffs /\ reviews < MaxReviews
    /\ ~Reviewing \/ repairs < MaxRepairs
    /\ phase' = "execute"
    /\ handoffs' = handoffs + 1
    /\ repairs' = repairs + CASE Reviewing /\ Bug = "double_charge" -> 2
                                [] Reviewing /\ Bug # "free_repair" -> 1
                                [] Bug = "charge_resume" /\ phase = "plan" /\ reviews > 0 -> 1
                                [] OTHER -> 0
    /\ needsReview' = IF Reviewing THEN runtime /\ Bug # "skip_after_repair" ELSE needsReview
    /\ tracked' = IF phase = "steered" /\ Bug = "replace_on_steer" THEN {"other"} ELSE tracked
    /\ UNCHANGED <<evidence, reviews, rechecks>>

EnterReview ==
    /\ reviews < MaxReviews
    /\ phase' = "review"
    /\ needsReview' = FALSE
    /\ reviews' = reviews + 1
    /\ UNCHANGED <<evidence, tracked, handoffs, repairs, rechecks>>

Inspect ==
    /\ phase = "review"
    /\ phase' = "inspected"
    /\ UNCHANGED <<evidence, tracked, needsReview, budgets>>

\* Settlement is separate from explicit handoffs. A recheck asks for
\* another Executor turn; it neither performs a check nor grants a pass.
Gaps == {observed[k] : k \in tracked} \ {"passed"}
RecheckDue ==
    /\ phase = "execute"
    /\ Bug # "deny_recheck"
    /\ rechecks < MaxRechecks \/ Bug = "repeat_recheck"
    /\ Gaps = {"stale"} \/ (Bug = "mixed_recheck" /\ "stale" \in Gaps)
\* Check-level failures here have no separate in-phase fix remaining.
Fallback ==
    /\ ~Reviewing /\ reviews < MaxReviews
    /\ needsReview \/ "failed" \in Gaps \/ ("missing" \in Gaps /\ "blocked" \notin Gaps)
Outcome ==
    IF ~worked /\ ~(Bug = "empty_fallback" /\ Planning) THEN "pause"
    ELSE IF RecheckDue THEN "recheck"
    ELSE IF Fallback THEN "review"
    ELSE IF Gaps = {} /\ (IF Reviewing THEN phase = "inspected" ELSE ~needsReview)
         THEN "verify" ELSE "unverified"

Settle ==
    CASE Outcome = "review" -> EnterReview
      [] Outcome = "recheck" -> /\ rechecks' = rechecks + 1
                                /\ UNCHANGED <<phase, evidence, tracked, needsReview, handoffs, reviews, repairs>>
      [] OTHER -> UNCHANGED run

Next ==
    /\ \/ Work \/ Replan \/ Steer \/ Execute \/ Inspect \/ Settle
       \/ phase = "execute" /\ worked /\ EnterReview
    /\ UNCHANGED runtime
    \* Count actual committed phase edges independently of the budget update.
    /\ repairEdges' = repairEdges + (IF Reviewing /\ phase' = "execute" THEN 1 ELSE 0)

Spec == Init /\ [][Next]_vars

SteeringPreserved ==
    /\ \A k \in Checks : observed[k] # "passed" => k \in tracked
    /\ phase = "steered" => needsReview
Passed == \A k \in Checks : observed[k] = "passed"
RuntimeReviewed ==
    /\ runtime /\ Outcome = "verify" => phase = "inspected"
    /\ runtime /\ Passed /\ ~Reviewing /\ reviews < MaxReviews => Outcome = "review"
ReviewedPassUsable == phase = "inspected" /\ Passed => Outcome = "verify"
NoWorkPauses == ~worked => Outcome = "pause"
PartialWorkReviewed == Planning /\ worked /\ needsReview /\ reviews < MaxReviews => Outcome = "review"
RepairAvailable ==
    /\ phase = "inspected" /\ handoffs < MaxHandoffs /\ reviews < MaxReviews /\ repairEdges < MaxRepairs
    => ENABLED Execute
RepairAccounting == repairs = repairEdges
BoundedRepairs == repairs <= MaxRepairs
BoundedRechecks == rechecks <= MaxRechecks

\* Check eligibility in both directions against the raw pair, not Gaps.
OnlyStale ==
    /\ \E k \in Checks : observed[k] = "stale"
    /\ \A k \in Checks : observed[k] \in {"stale", "passed"}
RecheckOnlyStale == Outcome = "recheck" => phase = "execute" /\ OnlyStale
RecheckAvailable == phase = "execute" /\ OnlyStale /\ rechecks < MaxRechecks => Outcome = "recheck"
====
