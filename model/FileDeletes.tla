---- MODULE FileDeletes ----
\* The files that no record lists any longer, and the list of the ones that wait for a purge.
\*
\* `purge` (src/core/inbox.ts) deletes the records of old cards, then their files and every file on
\* the list, and awaits the store. `sweep` adds the images of an old sent card to the list, and may
\* run while a purge awaits. Each of them reads and writes the list in one synchronous step.
\*
\* `Reread = TRUE` is the code: after its await, a purge reads the list again, takes out what it
\* tried and puts back what failed. `Reread = FALSE` is the purge from before sweeps added to the
\* list: it wrote its own failures over the list, and touched it only when it had failures to add or
\* files to take out.
\*
\* The model leaves out two things. Past a cap of 1,000 files, the code drops a file whose delete just
\* failed. A crash while a purge awaits loses the files of the cards it had just deleted.
EXTENDS Naturals

CONSTANT Reread

FILES == 1..3

VARIABLES
  listed,   \* the files a record still lists
  stored,   \* the files in the store
  pending,  \* the list of files that wait for a purge
  waits,    \* a purge awaits its deletes
  tried,    \* the files that purge deletes
  began     \* the list as that purge read it when it started

vars == <<listed, stored, pending, waits, tried, began>>

Init == /\ listed = FILES
        /\ stored = FILES
        /\ pending = {}
        /\ waits = FALSE
        /\ tried = {}
        /\ began = {}

\* A sweep deletes a sent card and leaves its image to a purge.
Sweep(f) == /\ f \in listed
            /\ listed' = listed \ {f}
            /\ pending' = pending \union {f}
            /\ UNCHANGED <<stored, waits, tried, began>>

\* A purge deletes the cards that list `old`, then waits for the delete of their files and the list's.
PurgeStarts(old) == /\ ~waits
                    /\ old \subseteq listed
                    /\ pending \union old # {}
                    /\ waits' = TRUE
                    /\ tried' = pending \union old
                    /\ began' = pending
                    /\ listed' = listed \ old
                    /\ UNCHANGED <<stored, pending>>

PurgeEnds(failed) == /\ waits
                     /\ failed \subseteq tried
                     /\ stored' = stored \ (tried \ failed)
                     /\ pending' = (IF Reread THEN (pending \ tried) \union failed
                                    ELSE IF failed \union began # {} THEN failed ELSE pending)
                     /\ waits' = FALSE
                     /\ tried' = {}
                     /\ began' = {}
                     /\ UNCHANGED <<listed>>

Next == \/ \E f \in FILES : Sweep(f)
        \/ \E old \in SUBSET FILES : PurgeStarts(old)
        \/ \E failed \in SUBSET FILES : PurgeEnds(failed)
Spec == Init /\ [][Next]_vars

\* ---- Invariant ----

\* A file in the store is on a record, on the list, or among the ones a purge deletes now.
NoFileForgotten == stored \subseteq (listed \union pending \union tried)
====
