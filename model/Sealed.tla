---- MODULE Sealed ----
\* The secret the two systems meet at: a value a person grants, sealed to a key, carried by
\* Bellwether to the child that asked for it, and never in a message body, a log or a record.
\*
\* your-attention: the source releases a value sealed to the public key on the card
\* (src/core/inbox.ts:2425-2440, `sources.release(source, candidate, publicKey)`), the inbox
\* stores the ciphertext in the answer and never the value, and the posting session receives
\* the ciphertext over the agent stream. The sealed format is RSA-OAEP-256+A256GCM
\* (src/core/sealed.ts:7). A card can name any RSA key today, and `card_post` overwrites the
\* key it finds with the posting session's own (`src/integrations/secrets.ts`), so a value a
\* card yields opens in the session that posted it and nowhere else.
\*
\* Bellwether (issue #209, merged as dcdff9b): the child's adapter makes a key pair per
\* request, the daemon records the public half, `secret_grant` hands the daemon a ciphertext
\* sealed to it, the adapter opens it, writes the plaintext to
\* `~/.bellwether/secrets/<child id>/<NAME>` with mode 0600 and tells the session the path.
\* The key goes with the open, and the record keeps `path` and `openedAt`. `secret_revoke`
\* drops the ciphertext from the record and tells the adapter to delete the file; a timer in
\* the adapter deletes it at the grant's ceiling, and a later adapter of the same child
\* deletes what an earlier process left. A request lives 10 minutes by default and at most
\* 60, and a grant lives 15 minutes by default and at most a day (`src/core/secrets.ts`).
\*
\* Where the two meet: the card must carry the child's key, which is the `recipient`
\* placement of issue #209 and is not in your-attention yet. `CardKey = "recipient"` is that
\* placement; `CardKey = "parent"` is what a card does today, and it seals to the posting
\* session, so the value reaches the parent and never the child. The spec models both, and
\* `OnlyGranteeHolds` says which of them keeps the person's grant where they meant it.
\*
\* The stored value of a sealed hosted inbox (issue #511) is the second half of this spec. The
\* inbox key K is made by a client and kept by every client. The inbox object holds it in memory
\* while a client has the inbox open (src/cloudflare/sealed-storage.ts, `open`), which derives the
\* keys and opens no row, and forgets it with every opened row when it sleeps. Storage holds a
\* content value in plain form only before the seal: `seal` writes every row sealed and deletes
\* its plain copy in one turn. After it, `put` stores a write's ciphertext in the same call, before
\* its memory changes, so the object answers only what storage holds, and a write that fails
\* leaves both as they were. A locked object keeps its sockets, and when content work comes due
\* its alarm sends them the locked frame once until the next open (inbox-object.ts, `tellLocked`).
\* `Store = FALSE` leaves that half at rest, so the configurations of the grant above keep their
\* state counts. `StoreBug` replays a mistake: "plainWrite" stores a write as it came,
\* "keyStored" writes K beside the check, "keepOnFail" changes memory before a write that then
\* fails, "answerEarly" answers a write that storage does not hold yet, "openAll" opens every row
\* at the open, and "tellAgain" sends the locked frame at every alarm.
EXTENDS Naturals

CONSTANTS CardKey,        \* "recipient": the card carries the child's key (issue #209).
                          \* "parent": the posting session's own key, which is all a card can carry today.
          ForChild,       \* TRUE: the person answered a card that satisfies a child's request.
          RelayUp,        \* TRUE: the daemon's revoke reaches the adapter on the child's machine.
          AdapterStays,   \* TRUE: the child's adapter process lives until the grant's ceiling.
          PlainFallback,  \* TRUE: the daemon would take a plain value in a sealed field, which it refuses.
          LateGrants,     \* TRUE: a request past its expiry still takes a grant, which secrets.ts refuses.
          DeclineReplayed,\* TRUE: a decline the child never heard goes out again, which the docs say it does not.
          MaskOutput,     \* TRUE: the adapter keeps a value out of the child's conversation, which Bellwether does not.
          Store,          \* TRUE: explore the sealed storage of a hosted inbox, the second half of the spec.
          StoreBug        \* "none", or the mistake to replay: "plainWrite", "keyStored", "keepOnFail", "answerEarly", "openAll", "tellAgain".

\* The places a plaintext can be. "source" is the machine's secret store, which holds it by
\* definition; "childFile" is the 0600 file the child's adapter writes; "command" is the
\* environment or argument list of one command of the child.
PlainPlaces == {"source", "parentSession", "record", "inbox", "childFile", "command", "transcript"}
\* The places the ciphertext can be. The inbox stores it in the answer, the parent's session
\* carries it to the daemon, the record keeps it, and the adapter holds it until it opens it.
CipherPlaces == {"inbox", "parentSession", "record", "adapter"}

VARIABLES
  sealedTo,   \* whose key the ciphertext is sealed to: "none", "child", "parent", or "late" for a grant a request took past its expiry
  cipher,      \* where the ciphertext is now
  plain,       \* where the plaintext is now
  revoked,     \* the person revoked the grant
  expired,     \* the grant reached its ceiling
  told,        \* the child's adapter heard the revoke and ran its delete
  pushed,      \* the daemon handed the ciphertext to the adapter once (markDelivered)
  alive,       \* the child's adapter process runs
  read,        \* what the child's last command read: "none", "before", "afterRevoke", "afterExpiry"
  requestExpired, \* the request's own clock ran out: 10 minutes by default, at most 60
  declined,    \* the request was declined: "none", "pushed" (the adapter heard) or "lost"
  sealedInbox, \* the hosted inbox is sealed
  keyIn,       \* where K is: a subset of {"client", "memory", "storage"}
  stored,      \* what storage holds of the content: a subset of {"plain", "cipher"}
  memPlain,    \* the object holds opened rows in memory
  pending,     \* a write is in memory and not yet in storage, which only "answerEarly" allows
  answeredEarly, \* the object answered a write that storage did not hold yet
  diverged,    \* memory holds a write that storage never received, after a failed write
  openedAtOpen, \* the last open opened rows
  workDue,     \* content work came due while the object is locked
  tells        \* locked frames sent since the last open

storeVars == <<sealedInbox, keyIn, stored, memPlain, pending, answeredEarly, diverged, openedAtOpen, workDue, tells>>
grantVars == <<sealedTo, cipher, plain, revoked, expired, told, pushed, alive, read, requestExpired, declined>>
vars == <<sealedTo, cipher, plain, revoked, expired, told, pushed, alive, read, requestExpired, declined, sealedInbox, keyIn, stored, memPlain, pending, answeredEarly, diverged, openedAtOpen, workDue, tells>>

Init == /\ sealedTo = "none" /\ cipher = {} /\ plain = {}
        /\ revoked = FALSE /\ expired = FALSE /\ told = FALSE /\ pushed = FALSE
        /\ alive = TRUE /\ read = "none"
        /\ requestExpired = FALSE /\ declined = "none"
        /\ sealedInbox = FALSE /\ keyIn = {} /\ stored = {} /\ memPlain = FALSE /\ pending = FALSE /\ answeredEarly = FALSE /\ diverged = FALSE
        /\ openedAtOpen = FALSE /\ workDue = FALSE /\ tells = 0

\* secret_request (secret-actions.ts): the child's adapter makes a key pair and asks for a
\* name. secret_open asks the same adapter for a key when the parent starts the request, so
\* either side leaves the spec here.
Request == sealedTo = "none" /\ sealedTo' = "child"
           /\ UNCHANGED <<cipher, plain, revoked, expired, told, pushed, alive, read, requestExpired, declined>>

\* The request's own clock runs out (SECRET_TTL_DEFAULT_MIN = 10, SECRET_TTL_MAX = 60).
RequestExpires == ~requestExpired /\ requestExpired' = TRUE
                  /\ UNCHANGED <<sealedTo, cipher, plain, revoked, expired, told, pushed, alive, read, declined>>

\* A decline is pushed to the adapter once. When that push does not arrive, nothing sends it
\* again, and the child's request simply expires.
Decline == declined = "none" /\ sealedTo /= "none" /\ declined' = "pushed"
           /\ UNCHANGED <<sealedTo, cipher, plain, revoked, expired, told, pushed, alive, read, requestExpired>>
DeclineLost == declined = "pushed" /\ ~DeclineReplayed /\ declined' = "lost"
               /\ UNCHANGED <<sealedTo, cipher, plain, revoked, expired, told, pushed, alive, read, requestExpired>>
DeclineAgain == declined = "lost" /\ DeclineReplayed /\ declined' = "pushed"
                /\ UNCHANGED <<sealedTo, cipher, plain, revoked, expired, told, pushed, alive, read, requestExpired>>

\* The person answers. The source seals the value to the card's key before the answer is
\* stored (inbox.ts:2425-2440): to the child's key when the card names it, otherwise to the
\* key the posting session gave. Neither the browser nor the source is modelled as a place,
\* because the value leaves them sealed and the inbox never sees it in plain.
PersonGrants ==
  /\ sealedTo /= "none" /\ "inbox" \notin cipher
  /\ plain' = plain \cup {"source"}
  /\ cipher' = cipher \cup {"inbox"}
  /\ sealedTo' = IF ForChild /\ CardKey = "recipient" THEN "child" ELSE "parent"
  /\ UNCHANGED <<revoked, expired, told, pushed, alive, read, requestExpired, declined>>

\* A grant a request took after its expiry, which secrets.ts refuses: "request <id> expired at
\* <t>, so it takes no grant. Ask again." The request was made, so `sealedTo` is "child", and it
\* carries no answer yet.
SealAfterExpiry == LateGrants /\ requestExpired /\ sealedTo = "child" /\ "inbox" \notin cipher
                   /\ sealedTo' = "late"
                   /\ UNCHANGED <<cipher, plain, revoked, expired, told, pushed, alive, read, requestExpired, declined>>

\* The answer reaches the session that posted the card (Answer.tla models which session that
\* is). The inbox keeps its copy; the record of the card keeps the ciphertext in its answer.
Deliver == "inbox" \in cipher /\ "parentSession" \notin cipher
           /\ cipher' = cipher \cup {"parentSession"}
           /\ UNCHANGED <<sealedTo, plain, revoked, expired, told, pushed, alive, read, requestExpired, declined>>

\* The posting session opens what is sealed to its own key. Nothing prevents this, and it is
\* where a card that names no recipient puts the value.
ParentOpens == sealedTo = "parent" /\ "parentSession" \in cipher /\ "parentSession" \notin plain
               /\ plain' = plain \cup {"parentSession"}
               /\ UNCHANGED <<sealedTo, cipher, revoked, expired, told, pushed, alive, read, requestExpired, declined>>

\* secret_grant with the ciphertext the card yielded: the session forwards it, and it enters
\* the ledger. The session never opens it, because it holds no key for it.
ForwardSealed == sealedTo = "child" /\ "parentSession" \in cipher /\ "record" \notin cipher
                 /\ cipher' = cipher \cup {"record"}
                 /\ UNCHANGED <<sealedTo, plain, revoked, expired, told, pushed, alive, read, requestExpired, declined>>

\* The design the daemon's refusal prevents: a sealed field accepts a value that is not
\* sealed, so a session that opened the card's value writes it into the ledger.
ForwardPlain == PlainFallback /\ "parentSession" \in plain /\ "record" \notin plain
                /\ plain' = plain \cup {"record"}
                /\ UNCHANGED <<sealedTo, cipher, revoked, expired, told, pushed, alive, read, requestExpired, declined>>

\* The daemon hands the ciphertext to the child's adapter, on this machine or over the relay.
Push == "record" \in cipher /\ "adapter" \notin cipher /\ ~pushed /\ alive
        /\ cipher' = cipher \cup {"adapter"}
        /\ pushed' = TRUE
        /\ UNCHANGED <<sealedTo, plain, revoked, expired, told, alive, read, requestExpired, declined>>

\* The adapter opens the ciphertext with the key the request made, writes the plaintext to
\* its file, and drops the key. A process that has ended opens nothing, so this needs `alive`. Nothing here reads `revoked` or `told`: the adapter writes
\* what it was handed, however late it arrives.
WriteFile == "adapter" \in cipher /\ alive
             /\ cipher' = cipher \ {"adapter"}
             /\ plain' = plain \cup {"childFile"}
             /\ UNCHANGED <<sealedTo, revoked, expired, told, pushed, alive, read, requestExpired, declined>>

\* The person revokes the grant on the card. The inbox records it, and the parent's ledger
\* drops the ciphertext with the request (secrets.ts, revokeGrant). The child has not heard.
RevokeByPerson ==
  /\ ~revoked
  /\ ("record" \in cipher \/ "adapter" \in cipher \/ "childFile" \in plain)
  /\ revoked' = TRUE
  /\ cipher' = cipher \ {"record"}
  /\ UNCHANGED <<sealedTo, plain, expired, told, pushed, alive, read, requestExpired, declined>>

\* The revocation crosses to the child's machine, and the adapter deletes the file it holds
\* (drop, keyed by the request). A value the adapter never wrote is not in its table, so
\* there is nothing to delete and nothing happens, which is what the code does.
CrossRevoke ==
  /\ revoked /\ ~told /\ RelayUp /\ alive
  /\ told' = TRUE
  /\ plain' = plain \ {"childFile"}
  /\ UNCHANGED <<sealedTo, cipher, revoked, expired, pushed, alive, read, requestExpired, declined>>

\* A command of the child runs with the file in place. This is the read the brief asks about.
Command == "childFile" \in plain /\ alive
           /\ plain' = plain \cup {"command"}
           /\ read' = (IF expired THEN "afterExpiry" ELSE (IF revoked THEN "afterRevoke" ELSE "before"))
           /\ UNCHANGED <<sealedTo, cipher, revoked, expired, told, pushed, alive, requestExpired, declined>>

\* A command prints what it read. Bellwether does not mask command output, so the value
\* enters the child's conversation, where the harness records it.
Print == "childFile" \in plain /\ ~MaskOutput /\ "transcript" \notin plain /\ alive
         /\ plain' = plain \cup {"transcript"}
         /\ UNCHANGED <<sealedTo, cipher, revoked, expired, told, pushed, alive, read, requestExpired, declined>>

\* The timer the adapter set at the ceiling fires and deletes the file (hold, and the
\* setTimeout in the adapter's delivery). It needs the process that set it.
Ceiling == "childFile" \in plain /\ ~expired /\ alive
           /\ expired' = TRUE
           /\ plain' = plain \ {"childFile"}
           /\ UNCHANGED <<sealedTo, cipher, revoked, told, pushed, alive, read, requestExpired, declined>>

\* The ceiling passes with no adapter to run the timer. The file stays.
CeilingMissed == "childFile" \in plain /\ ~expired /\ ~alive
                 /\ expired' = TRUE
                 /\ UNCHANGED <<sealedTo, cipher, plain, revoked, told, pushed, alive, read, requestExpired, declined>>

\* The child's harness ends and its adapter goes with it.
AdapterDies == ~AdapterStays /\ alive /\ alive' = FALSE
               /\ UNCHANGED <<sealedTo, cipher, plain, revoked, expired, told, pushed, read, requestExpired, declined>>

\* A later adapter of the same child deletes what an earlier process left, at its start
\* (clearEarlierFiles): "nothing is left to delete the file at its ceiling".
AdapterReturns == ~AdapterStays /\ ~alive /\ alive' = TRUE
                  /\ plain' = plain \ {"childFile"}
                  /\ UNCHANGED <<sealedTo, cipher, revoked, expired, told, pushed, read, requestExpired, declined>>

GrantNext == Request \/ RequestExpires \/ Decline \/ DeclineLost \/ DeclineAgain \/ SealAfterExpiry \/ Print \/ PersonGrants \/ Deliver \/ ParentOpens \/ ForwardSealed \/ ForwardPlain
        \/ Push \/ WriteFile \/ RevokeByPerson \/ CrossRevoke \/ Command
        \/ Ceiling \/ CeilingMissed \/ AdapterDies \/ AdapterReturns

\* ---- The sealed storage of a hosted inbox ----

\* The first client makes K and keeps it. Every later client receives it from one that has it.
MakeKey == Store /\ keyIn = {} /\ keyIn' = {"client"}
           /\ UNCHANGED <<sealedInbox, stored, memPlain, pending, answeredEarly, diverged, openedAtOpen, workDue, tells>>

\* A write on an inbox that is not sealed is stored as it came, as your own inbox stores it.
WritePlain == Store /\ ~sealedInbox /\ stored' = stored \cup {"plain"}
              /\ UNCHANGED <<sealedInbox, keyIn, memPlain, pending, answeredEarly, diverged, openedAtOpen, workDue, tells>>

\* POST /v1/key: the owner's client sends K. In one turn every plain row is stored sealed, its
\* plain copy deleted and the check stored, and K stays in the object's memory only.
Seal == Store /\ ~sealedInbox /\ "client" \in keyIn
        /\ sealedInbox' = TRUE
        /\ keyIn' = keyIn \cup {"memory"} \cup (IF StoreBug = "keyStored" THEN {"storage"} ELSE {})
        /\ stored' = (IF "plain" \in stored THEN (stored \ {"plain"}) \cup {"cipher"} ELSE stored)
        /\ UNCHANGED <<memPlain, pending, answeredEarly, diverged, openedAtOpen, workDue, tells>>

\* A write on an open inbox: `put` seals the row and stores it in the same call, then keeps the
\* opened row in memory. "answerEarly" keeps it in memory and stores it later.
WriteOpen == Store /\ sealedInbox /\ "memory" \in keyIn /\ ~pending
             /\ memPlain' = TRUE
             /\ pending' = (StoreBug = "answerEarly")
             /\ stored' = (IF StoreBug = "answerEarly" THEN stored
                           ELSE stored \cup {IF StoreBug = "plainWrite" THEN "plain" ELSE "cipher"})
             /\ UNCHANGED <<sealedInbox, keyIn, answeredEarly, diverged, openedAtOpen, workDue, tells>>

\* The late store of "answerEarly".
StoreLate == Store /\ pending /\ "memory" \in keyIn
             /\ stored' = stored \cup {"cipher"} /\ pending' = FALSE
             /\ UNCHANGED <<sealedInbox, keyIn, memPlain, answeredEarly, diverged, openedAtOpen, workDue, tells>>

\* The object answers the request, or sends a frame about the write.
Answer == Store /\ sealedInbox /\ "memory" \in keyIn
          /\ answeredEarly' = (answeredEarly \/ pending)
          /\ UNCHANGED <<sealedInbox, keyIn, stored, memPlain, pending, diverged, openedAtOpen, workDue, tells>>

\* A write that storage refuses. `put` stores first, so memory is left as storage has it, and the
\* request fails. "keepOnFail" changes memory first.
WriteFails == Store /\ sealedInbox /\ "memory" \in keyIn /\ ~pending
              /\ memPlain' = (memPlain \/ StoreBug = "keepOnFail")
              /\ diverged' = (diverged \/ StoreBug = "keepOnFail")
              /\ UNCHANGED <<sealedInbox, keyIn, stored, pending, answeredEarly, openedAtOpen, workDue, tells>>

\* A request reads a row: the object opens it and keeps it in memory.
Read == Store /\ sealedInbox /\ "memory" \in keyIn /\ "cipher" \in stored
        /\ memPlain' = TRUE
        /\ UNCHANGED <<sealedInbox, keyIn, stored, pending, answeredEarly, diverged, openedAtOpen, workDue, tells>>

\* The platform evicts an idle object: K and every opened row go with its memory.
Sleep == Store /\ "memory" \in keyIn /\ ~pending
         /\ keyIn' = keyIn \ {"memory"} /\ memPlain' = FALSE
         /\ UNCHANGED <<sealedInbox, stored, pending, answeredEarly, diverged, openedAtOpen, workDue, tells>>

\* POST /v1/key/open: a client sends K, and the object derives the keys and compares the check. It
\* closes what came due while it was locked, and opens no row for that unless a card's clock passed.
Open == Store /\ sealedInbox /\ "client" \in keyIn /\ "memory" \notin keyIn
        /\ keyIn' = keyIn \cup {"memory"}
        /\ memPlain' = (StoreBug = "openAll" /\ "cipher" \in stored)
        /\ openedAtOpen' = (StoreBug = "openAll" /\ "cipher" \in stored)
        /\ workDue' = FALSE /\ tells' = 0
        /\ UNCHANGED <<sealedInbox, stored, pending, answeredEarly, diverged>>

\* While the object is locked, a clock comes due for work that needs content.
WorkComesDue == Store /\ sealedInbox /\ "memory" \notin keyIn /\ ~workDue
                /\ workDue' = TRUE
                /\ UNCHANGED <<sealedInbox, keyIn, stored, memPlain, pending, answeredEarly, diverged, openedAtOpen, tells>>

\* The locked alarm tells the sockets once, and records that it did in readable storage.
LockedTell == Store /\ sealedInbox /\ "memory" \notin keyIn /\ workDue
              /\ (tells = 0 \/ StoreBug = "tellAgain") /\ tells < 2
              /\ tells' = tells + 1
              /\ UNCHANGED <<sealedInbox, keyIn, stored, memPlain, pending, answeredEarly, diverged, openedAtOpen, workDue>>

\* The locked alarm purges by the readable times.
LockedPurge == Store /\ sealedInbox /\ "memory" \notin keyIn /\ "cipher" \in stored
               /\ stored' = stored \ {"cipher"}
               /\ UNCHANGED <<sealedInbox, keyIn, memPlain, pending, answeredEarly, diverged, openedAtOpen, workDue, tells>>

StoreNext == MakeKey \/ WritePlain \/ Seal \/ WriteOpen \/ StoreLate \/ Answer \/ WriteFails \/ Read \/ Sleep \/ Open \/ WorkComesDue \/ LockedTell \/ LockedPurge

Next == (GrantNext /\ UNCHANGED storeVars) \/ (StoreNext /\ UNCHANGED grantVars)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* 1. A value the person granted for a child's request is held in plain only by that child,
\* its source and the command it runs: never by the parent's session, the ledger or the inbox.
OnlyGranteeHolds ==
  ForChild => plain \cap {"parentSession", "record", "inbox"} = {}

\* 1 (the record). Neither the ledger nor the inbox ever holds the value itself.
RecordCarriesNoValue == "record" \notin plain /\ "inbox" \notin plain

\* 2 (the revoke). No command reads the value after the person revoked the grant.
RevokeStopsRead == read /= "afterRevoke"

\* 2 (the delete). Once the adapter ran its delete, no file is left for a later command, so a
\* grant handed over after the delete cannot write one.
RevokeStopsNextRead == told => "childFile" \notin plain

\* The request's expiry. A request past its own clock takes no grant.
ExpiryTakesNoGrant == sealedTo /= "late"

\* The decline. A child hears that its parent refused, even when the first push is lost.
DeclineReachesChild == declined /= "lost"

\* The conversation. The value stays out of the child's transcript as well as out of every file
\* and record.
ValueOutOfTranscript == "transcript" \notin plain

\* 2 (the ceiling). The plaintext is off the disk when the grant ends, so nothing of the
\* same user, and no later session, can read it afterwards.
ExpiryEndsAvailability == expired => "childFile" \notin plain

\* ---- Invariants of the sealed storage ----

\* No reachable state of a sealed inbox has K or a plain content value in storage.
StoreHoldsNoPlain == (sealedInbox => "plain" \notin stored) /\ "storage" \notin keyIn

\* K never reaches storage, sealed or not.
KeyNeverStored == "storage" \notin keyIn

\* An object without K holds no plaintext row.
KeyGoneMeansPlainGone == "memory" \notin keyIn => ~memPlain

\* After a failed write, memory and storage agree: memory holds no write that storage lacks.
MemoryAgreesWithStorage == ~diverged

\* The object answers a write only once storage holds it sealed (DP32).
AnswerOnlyStored == ~answeredEarly

\* An open derives the keys and opens no row, so it costs the same however large the inbox is.
OpenOpensNoRow == ~openedAtOpen

\* A locked inbox sends the locked frame at most once between two opens.
TellOncePerLock == tells <= 1
====
