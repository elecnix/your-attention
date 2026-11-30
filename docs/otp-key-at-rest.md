# The opening secret a hosted inbox seals its keys under

The hosted inbox stores each one-time code key as AES-256-GCM ciphertext under one opening secret, with the checksum beside it, and it never stores that secret. Each paired client stores its own copy and sends it for one mint. Inside that request the Worker opens the key's bytes and checks the checksum, then computes one code, and it forgets the secret and the key before it answers. A restart or a deploy ends nothing, because the Worker dropped them after the code.

Approving the card and supplying the secret are the same act. A person approves a publish on the page, the page keeps the opening secret, and it sends that secret with the redemption its approval mints. The client's presence is the approval itself, so nothing extra waits behind it.

An agent cannot mint without a card, because an agent cannot supply the secret. The route that takes the secret answers 403 to an agent or extension token, and it accepts an owner client alone, so a publish always passes through the person.

Deploy rights defeat this design: an operator who runs code in the Worker reads its memory during a mint. Storage does not defeat it. A client that stores its copy of the secret in a file yields that copy to any process running as the person, so the inbox cannot read a key while the person's own machine can.
