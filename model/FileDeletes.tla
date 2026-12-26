---- MODULE FileDeletes ----
\* The files that no record lists any longer, and the list of the ones to delete.
\*
\* `purge`, `sweep` and `reset` (src/core/inbox.ts) list the files of the records they are about to
\* delete, then delete those records. A write that fails halfway keeps some of them.
\* A post that replaces a file lists it, then writes the card without it. It then deletes that file
\* alone (`discard` in src/core/uploads.ts), where a purge and a reset delete the whole list. Each
\* delete awaits the store, so other changes run meanwhile. The inbox may stop at any step.
\*
\* A purge that makes room deletes its cards first and lists their files after, in one step here
\* (`MakesRoom`). That rests on a promise of the platform. Only the hosted inbox makes room, and a
\* Durable Object saves writes with no `await` between them together or not at all ("Write
\* coalescing" in Cloudflare's Rules of Durable Objects).
\*
\* The model assumes that the storage refuses no write. The code can lose a file when it refuses to
\* write the list and the file's delete fails too, or when it also refuses another write of a purge
\* that makes room.
\*
\* With each constant TRUE, the model follows the code, apart from what the last list leaves out.
\*   Reread      After its await, a call takes off the list only what it deleted. FALSE is the purge
\*               from before sweeps added to the list: it wrote its own failures over the list, and
\*               touched it only when it had failures to add or files to take out.
\*   ListsFirst  A file is on the list before its record goes. FALSE is the code that listed a file
\*               only once its delete had failed.
\*   Checks      A purge leaves alone a file on the list that a record still lists, and takes it off.
\*
\* The model leaves out these things:
\*   - It never adds a file: no upload, no new card, and no id that a second card takes.
\*   - Past a cap of 1,000 files, the code drops a file whose delete just failed.
\*   - A stop during an upload or a refund leaves a file that no record or list has, and its charge.
\*   - A locked inbox can't read a sent card, so a purge there takes its image for one no record
\*     lists. Only a sweep or a reset lists such an image, to delete the record that goes with it.
EXTENDS Naturals

CONSTANTS Reread, ListsFirst, Checks

FILES == 1..3
CALLS == 1..2

VARIABLES
  listed,   \* the files a record lists
  stored,   \* the files in the store
  pending,  \* the list of files to delete
  going,    \* the files that a change is about to take off their records
  tried,    \* for each call that awaits its deletes, the files it deletes
  began     \* the list as that call read it when it started

vars == <<listed, stored, pending, going, tried, began>>

Init == /\ listed = FILES
        /\ stored = FILES
        /\ pending = {}
        /\ going = {}
        /\ tried = [c \in CALLS |-> {}]
        /\ began = [c \in CALLS |-> {}]

\* A purge, a sweep or a reset picks its records, or a post the files it drops. Nothing else runs
\* until the records list those files no longer.
Picks(fs) == /\ going = {}
             /\ fs # {}
             /\ fs \subseteq listed
             /\ going' = fs
             /\ pending' = (IF ListsFirst THEN pending \union fs ELSE pending)
             /\ UNCHANGED <<listed, stored, tried, began>>

\* The files in `gone` go off their records, and the others stay. With ListsFirst FALSE, the change
\* goes straight on to delete the files.
Deletes(c, gone) == /\ going # {}
                    /\ gone \subseteq going
                    /\ going' = {}
                    /\ listed' = listed \ gone
                    /\ IF ListsFirst THEN UNCHANGED <<tried, began>>
                       ELSE /\ tried[c] = {}
                            /\ tried' = [tried EXCEPT ![c] = pending \union gone]
                            /\ began' = [began EXCEPT ![c] = pending]
                    /\ UNCHANGED <<stored, pending>>

\* A purge deletes cards to make room and lists their files, in one step.
MakesRoom(gone) == /\ ListsFirst
                   /\ going = {}
                   /\ gone # {}
                   /\ gone \subseteq listed
                   /\ listed' = listed \ gone
                   /\ pending' = pending \union gone
                   /\ UNCHANGED <<stored, going, tried, began>>

\* A post deletes the files it dropped. The model lets a call take any files that only the list has.
Discards(c, fs) == /\ going = {}
                   /\ tried[c] = {}
                   /\ fs # {}
                   /\ fs \subseteq (pending \ listed)
                   /\ tried' = [tried EXCEPT ![c] = fs]
                   /\ began' = [began EXCEPT ![c] = {}]
                   /\ UNCHANGED <<listed, stored, pending, going>>

\* The end of a purge or a reset starts the deletes of every file on the list.
Free == IF Checks THEN pending \ listed ELSE pending
PurgeStarts(c) == /\ going = {}
                  /\ tried[c] = {}
                  /\ pending # {}
                  /\ pending' = Free
                  /\ tried' = [tried EXCEPT ![c] = Free]
                  /\ began' = [began EXCEPT ![c] = Free]
                  /\ UNCHANGED <<listed, stored, going>>

Ends(c, failed) == /\ going = {}
                   /\ tried[c] # {}
                   /\ failed \subseteq tried[c]
                   /\ stored' = stored \ (tried[c] \ failed)
                   /\ pending' = (IF Reread
                                  THEN (IF ListsFirst THEN pending \ (tried[c] \ failed)
                                        ELSE (pending \ tried[c]) \union failed)
                                  ELSE IF failed \union began[c] # {} THEN failed ELSE pending)
                   /\ tried' = [tried EXCEPT ![c] = {}]
                   /\ began' = [began EXCEPT ![c] = {}]
                   /\ UNCHANGED <<listed, going>>

\* The inbox stops. What it wrote stays, and what it was doing is gone.
Stops == /\ going' = {}
         /\ tried' = [c \in CALLS |-> {}]
         /\ began' = [c \in CALLS |-> {}]
         /\ UNCHANGED <<listed, stored, pending>>

Next == \/ \E fs \in SUBSET FILES : Picks(fs)
        \/ \E c \in CALLS : \E gone \in SUBSET FILES : Deletes(c, gone)
        \/ \E gone \in SUBSET FILES : MakesRoom(gone)
        \/ \E c \in CALLS : \E fs \in SUBSET FILES : Discards(c, fs)
        \/ \E c \in CALLS : PurgeStarts(c)
        \/ \E c \in CALLS : \E failed \in SUBSET FILES : Ends(c, failed)
        \/ Stops
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* A file in the store is on a record, on the list, or among the ones a call deletes now.
NoFileForgotten == stored \subseteq (listed \union pending \union UNION {tried[c] : c \in CALLS})

\* A file that a record lists is in the store.
NoListedFileDeleted == listed \subseteq stored
====
