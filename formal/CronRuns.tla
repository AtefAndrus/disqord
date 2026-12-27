------------------------------ MODULE CronRuns ------------------------------
(***************************************************************************)
(* Runs of one scheduled job: when a time is consumed, what stops a run     *)
(* that is under way, and what a second process on the same database does.  *)
(*                                                                         *)
(* A step of the model is what the code does between two awaits.  The       *)
(* waits are those of src/services/cronService.ts:                          *)
(*   "settings"  tick() and runNow() read the guild's settings              *)
(*   "resolve"   perform() resolves the destination                        *)
(*   "generate"  perform() waits for the model's answer                    *)
(*   "send"      perform() posts the page                                   *)
(*                                                                         *)
(* Another process can act between two statements of a step.  The model     *)
(* takes a step as indivisible, which holds for the database as long as     *)
(* each change to the row is one statement or one immediate transaction     *)
(* that checks its own conditions.  Nothing here checks that.  One change   *)
(* does not: setStatus() reads the failure count before it pauses a job,    *)
(* and can write back a count that another process has just changed.        *)
(*                                                                         *)
(* For the smaller configurations, scripts/formal/cronRuns.ts makes each    *)
(* transition that TLC finds with the real CronService and CronRepository   *)
(* and compares the state after it, so a step that the code takes           *)
(* differently fails there.  Of the operations that the model does not      *)
(* allow in a state, it tries only another tick().                          *)
(*                                                                         *)
(* Left out: proposals and edits, permissions, the allowed channels,        *)
(* answers of more than one page, silent jobs, startup, cron expressions    *)
(* and pauseInvalid(), a destination that no longer exists, resuming a job  *)
(* that runs a single time, a second runNow() while one is under way, and   *)
(* the wait for the notice after the third failure, during which the code   *)
(* still counts the run as under way.  With two processes, the feature is   *)
(* never turned off, so skip() runs with one process only.  The settings    *)
(* that perform() reads after resolving the destination are read in the     *)
(* same step.                                                               *)
(*                                                                         *)
(* Each MUT_ constant removes one guard; its configuration must then        *)
(* violate the property that the guard keeps.                               *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
  Procs,      \* 1..n, the bot processes on the database
  MaxClock,   \* the clock counts intervals of the job
  MaxVer,     \* bounds the changes to the job
  Once,       \* TRUE for a job that runs a single time
  StartFails, \* the failure counts to begin with; the third failure in a row pauses the job
  Lifecycle,  \* FALSE leaves out resuming and turning the feature off and on
  Search,     \* FALSE leaves out switching the job's web search
  MUT_NO_CONSUME_CHECK, MUT_NO_RUNNING_CHECK, MUT_NO_VERSION_CHECK

VARIABLES
  clock,
  enabled,   \* cron_enabled of the guild
  job,       \* the row; next = 0 is NULL, and status "gone" is a deleted row
  tick,      \* per process, what its tick() waits for, and the row it read
  manual,    \* per process, the same for runNow()
  closing,   \* per process, stop() was called
  started    \* history: how many runs each time has led to

vars == <<clock, enabled, job, tick, manual, closing, started>>

Idle == [pc |-> "idle", ver |-> 0, slot |-> 0]
Running == {"resolve", "generate", "send"}
Busy(p) == tick[p].pc \in Running \/ manual[p].pc \in Running

Current(ver) == job.status # "gone" /\ job.ver = ver
After == IF Once THEN 0 ELSE clock + 1

Init ==
  /\ clock = 0 /\ enabled = TRUE
  /\ job \in [status : {"active"}, ver : {1}, next : {1}, fails : StartFails]
  /\ tick = [p \in Procs |-> Idle] /\ manual = [p \in Procs |-> Idle]
  /\ closing = [p \in Procs |-> FALSE]
  /\ started = [s \in 1..MaxClock |-> 0]

----------------------------------------------------------------------------
(* The clock and the panel *)

Advance ==
  /\ clock < MaxClock /\ clock' = clock + 1
  /\ UNCHANGED <<enabled, job, tick, manual, closing, started>>

Toggle ==
  /\ Lifecycle /\ enabled' = ~enabled
  /\ UNCHANGED <<clock, job, tick, manual, closing, started>>

Pause ==
  /\ job.status = "active" /\ job.ver < MaxVer
  /\ job' = [job EXCEPT !.status = "paused", !.ver = @ + 1, !.next = 0]
  /\ UNCHANGED <<clock, enabled, tick, manual, closing, started>>

Resume ==
  /\ Lifecycle /\ ~Once
  /\ job.status = "paused" /\ enabled /\ job.ver < MaxVer
  /\ job' = [status |-> "active", ver |-> job.ver + 1, next |-> clock + 1, fails |-> 0]
  /\ UNCHANGED <<clock, enabled, tick, manual, closing, started>>

\* setJobWebSearch(): a new version of the row with the same next time.
WebSearch ==
  /\ Search /\ enabled
  /\ job.status \in {"active", "paused"} /\ job.ver < MaxVer
  /\ job' = [job EXCEPT !.ver = @ + 1]
  /\ UNCHANGED <<clock, enabled, tick, manual, closing, started>>

Delete ==
  /\ job.status # "gone"
  /\ job' = [status |-> "gone", ver |-> 0, next |-> 0, fails |-> 0]
  /\ UNCHANGED <<clock, enabled, tick, manual, closing, started>>

----------------------------------------------------------------------------
(* A run, shared by tick() and runNow() *)

\* saveFailure(): the third failure in a row pauses a repeating job.
Failed(ver) ==
  IF ~Current(ver) THEN job
  ELSE IF job.status = "active" /\ ~Once /\ job.fails + 1 >= 3
    THEN [status |-> "paused", ver |-> job.ver + 1, next |-> 0, fails |-> job.fails + 1]
    ELSE [job EXCEPT !.fails = @ + 1]

\* The destination is resolved.  An interrupted run, as after stop() or a disabled guild, is no failure.
Resolved(p, run) ==
  /\ run[p].pc = "resolve"
  /\ run' = [run EXCEPT ![p] = IF closing[p] \/ ~enabled THEN Idle ELSE [@ EXCEPT !.pc = "generate"]]
  /\ UNCHANGED <<clock, enabled, job, closing, started>>

Generated(p, run) ==
  /\ run[p].pc = "generate"
  /\ run' = [run EXCEPT ![p] =
       IF Current(run[p].ver) \/ MUT_NO_VERSION_CHECK THEN [@ EXCEPT !.pc = "send"] ELSE Idle]
  /\ UNCHANGED <<clock, enabled, job, closing, started>>

Sent(p, run, scheduled) ==
  /\ run[p].pc = "send"
  /\ run' = [run EXCEPT ![p] = Idle]
  /\ job' = IF scheduled /\ Current(run[p].ver) THEN [job EXCEPT !.fails = 0] ELSE job
  /\ UNCHANGED <<clock, enabled, closing, started>>

Fail(p, run, scheduled) ==
  /\ run[p].pc \in Running
  /\ run' = [run EXCEPT ![p] = Idle]
  /\ job' = IF scheduled /\ ~closing[p] THEN Failed(run[p].ver) ELSE job
  /\ UNCHANGED <<clock, enabled, closing, started>>

----------------------------------------------------------------------------
(* tick() *)

TickStart(p) ==
  /\ tick[p].pc = "idle" /\ ~closing[p] /\ ~Busy(p)
  /\ job.status = "active" /\ job.next <= clock
  /\ tick' = [tick EXCEPT ![p] = [pc |-> "settings", ver |-> job.ver, slot |-> job.next]]
  /\ UNCHANGED <<clock, enabled, job, manual, closing, started>>

\* consume() and skip() change the row only while it is as tick() read it.
TickSettings(p) ==
  LET t == tick[p]
      same == Current(t.ver) /\ job.status = "active" /\ job.next = t.slot
      take == same \/ (MUT_NO_CONSUME_CHECK /\ job.status # "gone")
      moved == [job EXCEPT !.next = After, !.status = IF Once THEN "done" ELSE "active"]
      idle == tick' = [tick EXCEPT ![p] = Idle]
  IN /\ t.pc = "settings"
     /\ IF closing[p] THEN idle /\ UNCHANGED <<job, started>>
        ELSE IF ~enabled THEN idle /\ job' = (IF same THEN moved ELSE job) /\ UNCHANGED started
        ELSE IF Busy(p) /\ ~MUT_NO_RUNNING_CHECK THEN idle /\ UNCHANGED <<job, started>>
        ELSE IF ~take THEN idle /\ UNCHANGED <<job, started>>
        ELSE /\ tick' = [tick EXCEPT ![p].pc = "resolve"]
             /\ job' = moved
             /\ started' = [started EXCEPT ![t.slot] = @ + 1]
     /\ UNCHANGED <<clock, enabled, manual, closing>>

TickResolved(p) == Resolved(p, tick) /\ UNCHANGED manual
TickGenerated(p) == Generated(p, tick) /\ UNCHANGED manual
TickSent(p) == Sent(p, tick, TRUE) /\ UNCHANGED manual
TickFail(p) == Fail(p, tick, TRUE) /\ UNCHANGED manual

----------------------------------------------------------------------------
(* runNow() with the version that the panel shows *)

ManualStart(p) ==
  /\ manual[p].pc = "idle" /\ ~closing[p] /\ job.status # "gone"
  /\ manual' = [manual EXCEPT ![p] = [pc |-> "settings", ver |-> job.ver, slot |-> 0]]
  /\ UNCHANGED <<clock, enabled, job, tick, closing, started>>

ManualSettings(p) ==
  /\ manual[p].pc = "settings"
  /\ manual' = [manual EXCEPT ![p] =
       IF ~closing[p] /\ enabled /\ Current(@.ver) /\ ~Busy(p) THEN [@ EXCEPT !.pc = "resolve"] ELSE Idle]
  /\ UNCHANGED <<clock, enabled, job, tick, closing, started>>

ManualResolved(p) == Resolved(p, manual) /\ UNCHANGED tick
ManualGenerated(p) == Generated(p, manual) /\ UNCHANGED tick
ManualSent(p) == Sent(p, manual, FALSE) /\ UNCHANGED tick
ManualFail(p) == Fail(p, manual, FALSE) /\ UNCHANGED tick

----------------------------------------------------------------------------

\* stop() ends the waits for the model and for Discord's send; the others end when their answer comes.
Stop(p) ==
  LET cut(run) == [run EXCEPT ![p] = IF @.pc \in {"generate", "send"} THEN Idle ELSE @]
  IN /\ ~closing[p] /\ closing' = [closing EXCEPT ![p] = TRUE]
     /\ tick' = cut(tick) /\ manual' = cut(manual)
     /\ UNCHANGED <<clock, enabled, job, started>>

Next ==
  \/ Advance \/ Toggle \/ Pause \/ Resume \/ WebSearch \/ Delete
  \/ \E p \in Procs :
       \/ TickStart(p) \/ TickSettings(p) \/ TickResolved(p) \/ TickGenerated(p) \/ TickSent(p) \/ TickFail(p)
       \/ ManualStart(p) \/ ManualSettings(p) \/ ManualResolved(p) \/ ManualGenerated(p) \/ ManualSent(p)
       \/ ManualFail(p) \/ Stop(p)

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
(* Properties *)

\* A time runs at most once, also when two processes share the database.
RunsOnce == \A s \in DOMAIN started : started[s] <= 1

\* In one process, a scheduled and a manual run of the job are never under way together.
OneAtATime == \A p \in Procs : ~(tick[p].pc \in Running /\ manual[p].pc \in Running)

\* tick() picks a job by its next time, so an active row must have one, and no other row may.
NextIffActive == (job.status = "active") <=> (job.next # 0)

\* A page starts being posted only for the job as the run read it, and never while stopping.
PostsOnlyCurrent ==
  [][\A p \in Procs :
       /\ (tick[p].pc # "send" /\ tick'[p].pc = "send") => Current(tick[p].ver) /\ ~closing[p]
       /\ (manual[p].pc # "send" /\ manual'[p].pc = "send") => Current(manual[p].ver) /\ ~closing[p]]_vars

\* The model, which is paid for, is asked only while the feature is on.
GeneratesOnlyEnabled ==
  [][\A p \in Procs :
       ((tick[p].pc # "generate" /\ tick'[p].pc = "generate")
        \/ (manual[p].pc # "generate" /\ manual'[p].pc = "generate")) => enabled /\ ~closing[p]]_vars

\* A manual run leaves the schedule and the failure count as they are.
ManualLeavesRow == [][\A p \in Procs : manual'[p] # manual[p] /\ closing'[p] = closing[p] => job' = job]_vars
=============================================================================
