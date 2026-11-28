---- MODULE Free ----
\* Freeing a child ends its parent's ownership of it (Bellwether issue #262, merged).
\*
\* `agent_free` checks everything first, then writes: the far machine's relay record gets
\* `freed` before anything here changes (free.ts:124-133, server.ts relay-free); each side
\* gets a peer book holding one token and the other's address; the child leaves the parent's
\* registry for its `freed` history; and `hooks.forget` drops the watcher's state and every
\* unread event of that child (watcher.ts:348). A far child keeps the relay link, because the
\* parent's daemon is the only one that dials, and both sides reach each other with
\* `peer_send`, which carries the pair's token (peers.ts, free.ts peerSend).
\*
\* Two children, so an invariant must be read per child: a parent that frees one of two still
\* hears the other, and a guard that stopped everything would show up here.
\*
\* What the freed child's former parent may no longer do, and what it still can, is what this
\* spec states. The child's tools are recomputed from `freedOf(childId)` when its session
\* connects (server.ts:150), so a `parent_report` after a freeing is refused; a message to a
\* freed relay record needs the pair's token (server.ts relayMessage); an act on the child is
\* refused by the parent's own tool (`freedNotice`). The refusal for `agent_restart`,
\* `agent_retire` and `agent_read` lives in the parent's client, not on the wire: `relay-read`
\* answers a transcript by harness, session and cwd with no record check at all
\* (server.ts:1036-1044), and the parent's `freed` history keeps the child's session and cwd
\* (free.ts:140). A process of the same user can therefore ask the far daemon directly, and
\* the same user is the boundary issue #209 states the daemon already cannot hold.
EXTENDS Naturals

CONSTANTS ParentBypassesTool, \* TRUE: a process of the same user, or a parent whose model runs one, calls the daemon directly
          FarChild            \* TRUE: the children run on another machine, so they have relay records and a link

Children == 1..2

VARIABLES
  where,       \* per child: "registry" holds it, "freed" holds the history entry
  farRecord,   \* per child, on its machine: "held" (a live relay record), "freed", or "none" for a local child
  book,        \* per child: the pair's books are written
  link,        \* the parent's daemon holds a relay link to the children's machine
  tools,       \* per child: its session is offered the tools of a child, parent_report among them
  events,      \* the parent's watcher holds an unread event of the child
  reportAfter, \* per child, a report it sent after the freeing: "none", "taken" or "refused"
  acts,        \* the parent restarted or retired the child after the freeing
  read         \* the parent obtained text the freed child keeps to itself: a transcript, or a grant's file

vars == <<where, farRecord, book, link, tools, events, reportAfter, acts, read>>

Init == /\ where = [c \in Children |-> "registry"]
        /\ farRecord = [c \in Children |-> IF FarChild THEN "held" ELSE "none"]
        /\ book = {}
        /\ link = FarChild
        /\ tools = [c \in Children |-> TRUE]
        /\ events = {}
        /\ reportAfter = [c \in Children |-> "none"]
        /\ acts = {}
        /\ read = {}

\* The watcher hears a child of the registry.
Event(c) == where[c] = "registry" /\ c \notin events /\ events' = events \cup {c}
           /\ UNCHANGED <<where, farRecord, book, link, tools, reportAfter, acts, read>>
\* The parent's turn takes that event.
Take(c) == c \in events /\ events' = events \ {c}
           /\ UNCHANGED <<where, farRecord, book, link, tools, reportAfter, acts, read>>

\* agent_free of one child. The far machine records the freeing before anything here changes,
\* so a far refusal leaves this side as it was; a local child has no far record to write.
Free(c) ==
  /\ where[c] = "registry"
  /\ farRecord' = [farRecord EXCEPT ![c] = IF FarChild THEN "freed" ELSE "none"]
  /\ book' = book \cup {c}
  /\ where' = [where EXCEPT ![c] = "freed"]
  /\ tools' = [tools EXCEPT ![c] = FALSE]
  /\ events' = events \ {c}
  /\ UNCHANGED <<link, reportAfter, acts, read>>

\* A report the child sends after its freeing: no parent on that machine holds it, so the
\* daemon refuses it with the reason (report.ts, parent_report in server.ts:150).
ReportAfter(c) == where[c] = "freed" /\ reportAfter[c] = "none"
                  /\ reportAfter' = [reportAfter EXCEPT ![c] = "refused"]
                  /\ UNCHANGED <<where, farRecord, book, link, tools, events, acts, read>>

\* relay-restart or relay-retire for a freed child. The parent's own tool refuses it
\* (freedNotice); these two requests do not check the far record's `freed` mark (server.ts), so
\* a caller that skips its own tool reaches the child.
ActOnWire(c) == where[c] = "freed" /\ ParentBypassesTool /\ link /\ c \notin acts
                /\ acts' = acts \cup {c}
                /\ UNCHANGED <<where, farRecord, book, link, tools, events, reportAfter, read>>

\* relay-read for a freed child. The parent's own tool refuses it; this request needs no
\* record, and the parent's history kept the session and the cwd.
ReadOnWire(c) == where[c] = "freed" /\ ParentBypassesTool /\ link /\ c \notin read
                 /\ read' = read \cup {c}
                 /\ UNCHANGED <<where, farRecord, book, link, tools, events, reportAfter, acts>>

Next == \E c \in Children : Event(c) \/ Take(c) \/ Free(c) \/ ReportAfter(c) \/ ActOnWire(c) \/ ReadOnWire(c)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* 4 (the events). A freed child's turns no longer wake its former parent.
FreeEndsEvents == \A c \in Children : where[c] = "freed" => c \notin events

\* 4 (the reports). A report the child sends after the freeing is refused, never taken.
FreeEndsReports == \A c \in Children : where[c] = "freed" => reportAfter[c] /= "taken"

\* 4 (the acts). The former parent restarts or retires no freed child.
FreeEndsActs == \A c \in Children : where[c] = "freed" => c \notin acts

\* 4 (the reading). The former parent reads neither the freed child's conversation, where its
\* peer messages land, nor the file a grant was written to.
FreeEndsReading == \A c \in Children : where[c] = "freed" => c \notin read
====
