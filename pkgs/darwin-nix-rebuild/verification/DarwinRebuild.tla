---- MODULE DarwinRebuild ----
EXTENDS Integers

CONSTANTS
    NoLaunchLockBug,
    EarlyUnlockBug

VARIABLES
    launchOwner,    \* 0 (free) | 1 | 2 (launcher process)
    runOwner,       \* 0 (free) | 1 | 2 (runner process)
    pc1,            \* "idle" | "checking" | "spawning" | "done"
    pc2,            \* "idle" | "checking" | "spawning" | "done"
    activeRunners   \* 0..2

vars == <<launchOwner, runOwner, pc1, pc2, activeRunners>>

Init ==
    /\ launchOwner = 0
    /\ runOwner = 0
    /\ pc1 = "idle"
    /\ pc2 = "idle"
    /\ activeRunners = 0

AcquireLaunch(p) ==
    /\ (p = 1 /\ pc1 = "idle") \/ (p = 2 /\ pc2 = "idle")
    /\ IF NoLaunchLockBug THEN
           TRUE
       ELSE
           launchOwner = 0 /\ launchOwner' = p
    /\ IF NoLaunchLockBug THEN UNCHANGED launchOwner ELSE TRUE
    /\ IF p = 1 THEN pc1' = "checking" /\ UNCHANGED pc2 ELSE pc2' = "checking" /\ UNCHANGED pc1
    /\ UNCHANGED <<runOwner, activeRunners>>

CheckAndSpawn(p) ==
    /\ (p = 1 /\ pc1 = "checking") \/ (p = 2 /\ pc2 = "checking")
    /\ IF NoLaunchLockBug \/ EarlyUnlockBug THEN
           \* Both launchers can observe runOwner = 0 before either runner acquires run.lock.
           TRUE
       ELSE
           runOwner = 0
    /\ runOwner' = p
    /\ activeRunners' = activeRunners + 1
    /\ IF EarlyUnlockBug /\ ~NoLaunchLockBug THEN
           launchOwner' = 0
       ELSE
           UNCHANGED launchOwner
    /\ IF p = 1 THEN pc1' = "spawning" /\ UNCHANGED pc2 ELSE pc2' = "spawning" /\ UNCHANGED pc1

FinishLaunch(p) ==
    /\ (p = 1 /\ pc1 = "spawning") \/ (p = 2 /\ pc2 = "spawning")
    /\ IF ~NoLaunchLockBug /\ launchOwner = p THEN launchOwner' = 0 ELSE UNCHANGED launchOwner
    /\ IF p = 1 THEN pc1' = "idle" /\ UNCHANGED pc2 ELSE pc2' = "idle" /\ UNCHANGED pc1
    /\ UNCHANGED <<runOwner, activeRunners>>

FinishRunner(p) ==
    /\ runOwner = p
    /\ runOwner' = 0
    /\ activeRunners' = activeRunners - 1
    /\ UNCHANGED <<launchOwner, pc1, pc2>>

Next ==
    \/ \E p \in {1, 2}: AcquireLaunch(p)
    \/ \E p \in {1, 2}: CheckAndSpawn(p)
    \/ \E p \in {1, 2}: FinishLaunch(p)
    \/ \E p \in {1, 2}: FinishRunner(p)

Spec == Init /\ [][Next]_vars

AtMostOneActiveRunner == activeRunners <= 1
====
