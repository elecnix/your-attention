---- MODULE Relay ----
\* A card for another person: an invite, its acceptance, the two peer tokens, the card that crosses,
\* the answer that comes back, and the removal that stops both.
\*
\* The code (src/core/inbox.ts, "another person's inbox"):
\* `createInvite` keeps the SHA-256 of a one-use code and its expiry, a day after it was made.
\* `takeInvite` refuses a code it spent and a code past its expiry, mints a token of the `peer` role
\* bound to the new contact, and stores the address the other inbox gave with the token it minted
\* there. `acceptInvite` mints this side's token and calls that route with the code in the body.
\* `peerContact` reads the contact from the token alone, so a call names one contact and no other.
\* `relayPost` posts the card only when the contact may receive, and `relayAnswer` takes an answer
\* only for a card the poster sent that contact. `removeContact` deletes the token this inbox
\* minted, and the next relay from either side answers 401 or 403, which `calledRelay` reads as
\* final and records on the card.
\*
\* Each constant is one guard the code has, and each configuration removes one to price it:
\* `Expires` is the invite's day, `SpendsOnce` the write that marks it used, `ChecksOwner` the
\* owner's role, `RevokeStops` the token `removeContact` deletes, `PeerRoutes` the router branch
\* that keeps a peer token on the relay routes, `CarriesSecret` a relay that copies a secret
\* widget onto the card, and `AnswersAnywhere` a peer token that answers any card.
EXTENDS Naturals

CONSTANTS Expires,         \* TRUE: a code past its day is refused, as takeInvite compares expiresAt with the clock
          SpendsOnce,      \* TRUE: accepting writes the invite used, as takeInvite does in one synchronous step
          ChecksOwner,     \* TRUE: only the owner makes an invite, as createInvite does
          RevokeStops,     \* TRUE: removal deletes the peer token, and the next relay is refused
          PeerRoutes,      \* TRUE: a peer token reaches the relay routes and nothing else
          CarriesSecret,   \* FALSE in every configuration that holds: TRUE copies a secret widget onto the card, which relayCarried refuses
          AnswersAnywhere  \* FALSE in every configuration that holds: TRUE lets a peer token answer any card, not only the one its contact was sent

Inboxes == {"a", "b"}   \* a: the inbox that invites and sends. b: the person who accepts.

TTL == 2                \* the invite's life, in steps
MAX == 6                \* the clock stops here, so the state space is finite
NONE == 99              \* `made` before an invite exists

VARIABLES
  now,        \* the clock
  made,       \* "none" until an invite is made, then its moment
  askedBy,    \* who made it: "owner", "agent", or "none"
  invite,     \* "none", "live", "spent" or "expired", on a
  redemptions, \* how many times a code filled a book
  contacts,   \* per inbox, the inboxes in its address book
  card,       \* where the card is: "none", "stored" on a, "crossed" to b, "answered" at b, "back" at a
  answerFrom, \* the inbox the answer came from: "none", "b" or "stranger"
  secretOnCard, \* whether the card that crossed carries a secret
  revoked,    \* whether b removed a
  crossedAfterRevoke, \* whether a card crossed after b removed a
  peerActs    \* what a peer token did outside the relay routes

vars == <<now, made, askedBy, invite, redemptions, contacts, card, answerFrom, secretOnCard, revoked, crossedAfterRevoke, peerActs>>

Init == /\ now = 0
        /\ made = NONE
        /\ askedBy = "none"
        /\ invite = "none"
        /\ redemptions = 0
        /\ contacts = [i \in Inboxes |-> {}]
        /\ card = "none"
        /\ answerFrom = "none"
        /\ secretOnCard = FALSE
        /\ revoked = FALSE
        /\ crossedAfterRevoke = FALSE
        /\ peerActs = [i \in Inboxes |-> {}]

\* The person makes an invite link.
Make(who) == /\ invite = "none"
             /\ (ChecksOwner => who = "owner")
             /\ made' = now
             /\ askedBy' = who
             /\ invite' = "live"
             /\ UNCHANGED <<now, redemptions, contacts, card, answerFrom, secretOnCard, revoked, crossedAfterRevoke, peerActs>>

\* The other inbox accepts it: the redemption fills both books, and writes the invite used.
Accept == /\ invite = "live"
          /\ (Expires => made + TTL > now)
          /\ invite' = "spent"
          /\ redemptions' = redemptions + 1
          /\ contacts' = [contacts EXCEPT !["a"] = @ \cup {"b"}, !["b"] = @ \cup {"a"}]
          /\ UNCHANGED <<now, made, askedBy, card, answerFrom, secretOnCard, revoked, crossedAfterRevoke, peerActs>>

\* An acceptance that fills the books without spending the code, which is the write a crash between the
\* two stores would leave. Only a build without SpendsOnce takes it.
AcceptLoose == /\ ~SpendsOnce
               /\ invite = "live"
               /\ (Expires => made + TTL > now)
               /\ redemptions' = redemptions + 1
               /\ contacts' = [contacts EXCEPT !["a"] = @ \cup {"b"}, !["b"] = @ \cup {"a"}]
               /\ UNCHANGED <<now, made, askedBy, invite, card, answerFrom, secretOnCard, revoked, crossedAfterRevoke, peerActs>>

\* A second redemption of one code, which only the write that marks it used keeps out.
AcceptAgain == /\ ~SpendsOnce
               /\ invite = "spent"
               /\ redemptions < 3
               /\ redemptions' = redemptions + 1
               /\ contacts' = [contacts EXCEPT !["a"] = @ \cup {"b"}, !["b"] = @ \cup {"a"}]
               /\ UNCHANGED <<now, made, askedBy, invite, card, answerFrom, secretOnCard, revoked, crossedAfterRevoke, peerActs>>

\* The day passes.
Tick == /\ now < MAX
        /\ now' = now + 1
        /\ invite' = IF Expires /\ invite = "live" /\ made + TTL <= now + 1 THEN "expired" ELSE invite
        /\ UNCHANGED <<made, askedBy, redemptions, contacts, card, answerFrom, secretOnCard, revoked, crossedAfterRevoke, peerActs>>

\* The owner's agent posts the card for the person.
Post == /\ card = "none"
        /\ askedBy # "none"
        /\ card' = "stored"
        /\ secretOnCard' = CarriesSecret
        /\ UNCHANGED <<now, made, askedBy, invite, redemptions, contacts, answerFrom, revoked, crossedAfterRevoke, peerActs>>

\* The card crosses, which needs the contact in a's book: the removal in Revoke is the one guard, and a card that
\* crosses after a removal it never made is what RemovalStopsRelay catches.
Cross == /\ card = "stored"
         /\ "b" \in contacts["a"]
         /\ card' = "crossed"
         /\ crossedAfterRevoke' = revoked
         /\ UNCHANGED <<now, made, askedBy, invite, redemptions, contacts, answerFrom, secretOnCard, revoked, peerActs>>

\* The person answers, on their own inbox, which is the only inbox there.
Answer == /\ card = "crossed"
          /\ card' = "answered"
          /\ answerFrom' = "b"
          /\ UNCHANGED <<now, made, askedBy, invite, redemptions, contacts, secretOnCard, revoked, crossedAfterRevoke, peerActs>>

\* The answer comes back.
Back == /\ card = "answered"
        /\ card' = "back"
        /\ UNCHANGED <<now, made, askedBy, invite, redemptions, contacts, answerFrom, secretOnCard, revoked, crossedAfterRevoke, peerActs>>

\* A peer token of another inbox answers the card, which AnswersAnywhere prices.
WrongAnswer == /\ AnswersAnywhere
              /\ card = "answered"
              /\ card' = "back"
              /\ answerFrom' = "stranger"
              /\ UNCHANGED <<now, made, askedBy, invite, redemptions, contacts, secretOnCard, revoked, crossedAfterRevoke, peerActs>>

\* The person removes the sender.
Revoke == /\ card # "none"
          /\ "b" \in contacts["a"]
          /\ ~revoked
          /\ revoked' = TRUE
          \* The code takes the token back when the person removes a contact, and the book loses the entry with it.
          /\ contacts' = IF RevokeStops THEN [contacts EXCEPT !["a"] = @ \ {"b"}] ELSE contacts
          /\ UNCHANGED <<now, made, askedBy, invite, redemptions, card, answerFrom, secretOnCard, crossedAfterRevoke, peerActs>>

\* A peer token reaches a route that is not one of the four relay routes.
PeerAct(i, r) == /\ ~PeerRoutes
                 /\ peerActs' = [peerActs EXCEPT ![i] = @ \cup {r}]
                 /\ UNCHANGED <<now, made, askedBy, invite, redemptions, contacts, card, answerFrom, secretOnCard, revoked, crossedAfterRevoke>>

Next == \/ \E who \in {"owner", "agent"} : Make(who)
        \/ Accept \/ AcceptLoose \/ AcceptAgain \/ Tick \/ Post \/ Cross \/ Answer \/ Back \/ WrongAnswer \/ Revoke
        \/ \E i \in Inboxes, r \in {"state", "cards", "answer", "contacts"} : PeerAct(i, r)

Spec == Init /\ [][Next]_vars

\* ---- invariants ----

\* A card reaches b only through an invite b accepted.
OnlyAcceptedReceives == card \in {"crossed", "answered", "back"} => (invite = "spent" /\ made # NONE)

\* One code fills one book once.
SpendsOnceInv == redemptions <= 1

\* A code past its day does not redeem.
ExpiresAtAll == (made + TTL <= now) => invite # "live"

\* Only the owner makes an invite.
OwnerMakesInvite == askedBy \in {"none", "owner"}

\* Nothing is answered by anyone but the person the card went to.
AnswerOnlyFromContact == card = "back" => answerFrom = "b"

\* A card for another person carries no secret.
NoSecretCrosses == card \in {"crossed", "answered", "back"} => ~secretOnCard

\* A peer token does no owner action.
PeerReachesRelayOnly == \A i \in Inboxes : peerActs[i] = {}

\* Removing the person stops the next card.
RemovalStopsRelay == ~crossedAfterRevoke

====
