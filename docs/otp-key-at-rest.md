# The opening secret, supplied per mint or held in the isolate

The hosted inbox stores each one-time code key as AES-256-GCM ciphertext under one opening secret, with the checksum beside it. Paired clients keep a copy of that secret, and the Worker reads it in memory to compute one code, writing neither. The variants differ in how long the Worker keeps it.

| | Supplied per mint | Held while the isolate lives |
| --- | --- | --- |
| When the inbox needs an owner client | Every code, because the secret arrives with that request | Once per isolate, after a deploy and after the isolate recycles |
| What a memory dump yields | The opening secret and one key, during that request | The opening secret, and so every key it opens, while the isolate holds it |
| How long the exposure lasts | One mint request, milliseconds | From the supply until Cloudflare recycles the isolate, which no inbox-side bound can set: minutes or hours, and a deploy ends it at once |
| What a restart does | Nothing, since the request ends with nothing held | A mint refuses, naming the missing client, until a client supplies the secret again |

Only the held variant serves a publish with nobody present, and its price is every key at once from one dump during the window.

Either variant falls to deploy rights, and to a client whose copy sits in a file another process can read. Neither changes the storage claim. Cloudflare's storage, without a client, opens nothing.
