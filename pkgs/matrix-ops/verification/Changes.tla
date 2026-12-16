---------------------------- MODULE Changes ----------------------------
EXTENDS Naturals, FiniteSets

CONSTANT Mode
Workers == {1, 2}
Events == {1, 2}
VARIABLES step, batch, incomplete, cursor, disk, recent, committed, transactions
vars == <<step, batch, incomplete, cursor, disk, recent, committed, transactions>>
Idle == \A w \in Workers : step[w] = "idle"
Head(w) == IF 1 \in batch[w] THEN 1 ELSE 2

Init == /\ step = [w \in Workers |-> "idle"]
        /\ batch = [w \in Workers |-> {}]
        /\ incomplete = {}
        /\ cursor = FALSE /\ disk = FALSE
        /\ recent = {} /\ committed = {}
        /\ transactions = {}

BeginPoll ==
    \E w \in Workers :
        /\ step[w] = "idle" /\ (Idle \/ Mode = "parallel")
        /\ step' = [step EXCEPT ![w] = "reading"]
        /\ UNCHANGED <<batch, incomplete, cursor, disk, recent, committed, transactions>>

QueryLoki ==
    \E w \in Workers, failed \in BOOLEAN :
        LET available == (IF failed THEN {2} ELSE Events) \ recent
            queue == IF failed /\ Mode # "partial" THEN {}
                     ELSE IF Mode = "busy" /\ available = Events THEN {2}
                     ELSE available
        IN /\ step[w] = "reading"
           /\ step' = [step EXCEPT ![w] = IF queue = {} THEN "idle" ELSE "posting"]
           /\ batch' = [batch EXCEPT ![w] = queue]
           /\ incomplete' = IF failed /\ queue # {} THEN incomplete \cup {w} ELSE incomplete
           /\ UNCHANGED <<cursor, disk, recent, committed, transactions>>

SendTransaction ==
    \E w \in Workers, accepted \in BOOLEAN :
        LET event == Head(w)
            id == IF Mode = "retry" /\ <<event, 1>> \in transactions THEN 2 ELSE 1
        IN /\ step[w] = "posting"
           /\ transactions' = transactions \cup {<<event, id>>}
           /\ step' = [step EXCEPT ![w] = IF accepted THEN "saving" ELSE "idle"]
           /\ batch' = [batch EXCEPT ![w] = IF accepted THEN @ ELSE {}]
           /\ incomplete' = IF accepted THEN incomplete ELSE incomplete \ {w}
           /\ UNCHANGED <<cursor, disk, recent, committed>>

CommitChanges ==
    \E w \in Workers, saved \in BOOLEAN :
        LET event == Head(w)
            rest == batch[w] \ {event}
            advance == rest = {}
        IN /\ step[w] = "saving"
           /\ disk' = (disk \/ (advance /\ saved))
           /\ cursor' = (cursor \/ (advance /\ (saved \/ Mode = "write")))
           /\ committed' = IF saved THEN committed \cup {event} ELSE committed
           /\ recent' = IF saved THEN recent \cup {event} ELSE recent
           /\ batch' = [batch EXCEPT ![w] = IF saved THEN rest ELSE {}]
           /\ step' = [step EXCEPT ![w] = IF saved /\ ~advance THEN "posting" ELSE "idle"]
           /\ incomplete' = incomplete \ {w}
           /\ UNCHANGED transactions

Restart ==
    /\ Idle
    /\ cursor' = disk
    /\ recent' = IF Mode = "restart" THEN {} ELSE committed
    /\ UNCHANGED <<step, batch, incomplete, disk, committed, transactions>>

Next == BeginPoll \/ QueryLoki \/ SendTransaction \/ CommitChanges \/ Restart

NoOverlapReplay == \A w \in Workers : batch[w] \cap committed = {}
CompletePoll == incomplete = {}
SameTransaction == \A event \in Events :
    Cardinality({id \in {1,2} : <<event,id>> \in transactions}) <= 1
DurableCursor == cursor = disk
SinglePoll == batch[1] \cap batch[2] = {}
NoSkippedEvent == disk => committed = Events
=============================================================================
