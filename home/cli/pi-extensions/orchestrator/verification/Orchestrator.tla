---- MODULE Orchestrator ----
EXTENDS Integers, Sequences

CONSTANTS
    MaxHandoffs,
    MaxReviews,
    MidTurnFlipBug,
    BudgetOverflowBug

VARIABLES
    phase,          \* "plan" | "execute" | "review"
    pendingPhase,   \* "none" | "plan" | "execute" | "review"
    handoffs,       \* 0..MaxHandoffs
    reviews,        \* 0..MaxReviews
    turnActive,     \* BOOLEAN: true while sibling tool calls are still running in the turn
    phaseChangedInTurn \* BOOLEAN: true if phase flipped mid-turn while turnActive = TRUE

vars == <<phase, pendingPhase, handoffs, reviews, turnActive, phaseChangedInTurn>>

Init ==
    /\ phase = "plan"
    /\ pendingPhase = "none"
    /\ handoffs = 0
    /\ reviews = 0
    /\ turnActive = FALSE
    /\ phaseChangedInTurn = FALSE

StartTurn ==
    /\ ~turnActive
    /\ turnActive' = TRUE
    /\ phaseChangedInTurn' = FALSE
    /\ UNCHANGED <<phase, pendingPhase, handoffs, reviews>>

HandoffExecute ==
    /\ turnActive
    /\ phase \in {"plan", "review"}
    /\ (BudgetOverflowBug \/ handoffs < MaxHandoffs)
    /\ handoffs' = handoffs + 1
    /\ IF MidTurnFlipBug THEN
           /\ phase' = "execute"
           /\ pendingPhase' = "none"
           /\ phaseChangedInTurn' = TRUE
       ELSE
           /\ pendingPhase' = "execute"
           /\ UNCHANGED <<phase, phaseChangedInTurn>>
    /\ UNCHANGED <<reviews, turnActive>>

HandoffReview ==
    /\ turnActive
    /\ phase = "execute"
    /\ reviews < MaxReviews
    /\ reviews' = reviews + 1
    /\ IF MidTurnFlipBug THEN
           /\ phase' = "review"
           /\ pendingPhase' = "none"
           /\ phaseChangedInTurn' = TRUE
       ELSE
           /\ pendingPhase' = "review"
           /\ UNCHANGED <<phase, phaseChangedInTurn>>
    /\ UNCHANGED <<handoffs, turnActive>>

EndTurn ==
    /\ turnActive
    /\ turnActive' = FALSE
    /\ phaseChangedInTurn' = FALSE
    /\ IF pendingPhase /= "none" THEN
           /\ phase' = pendingPhase
           /\ pendingPhase' = "none"
       ELSE
           /\ UNCHANGED <<phase, pendingPhase>>
    /\ UNCHANGED <<handoffs, reviews>>

Next ==
    \/ StartTurn
    \/ HandoffExecute
    \/ HandoffReview
    \/ EndTurn

Spec == Init /\ [][Next]_vars

\* Invariants
NoMidTurnPhaseFlip == ~phaseChangedInTurn
BoundedHandoffs == handoffs <= MaxHandoffs
BoundedReviews == reviews <= MaxReviews
====
