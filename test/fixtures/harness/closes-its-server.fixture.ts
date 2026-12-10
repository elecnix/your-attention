// A file that uses the harness and closes the server it opened, in its own after hook.
import http from 'node:http';
import { after, it } from 'node:test';
import '../../integration/harness.ts';

const server = http.createServer();
after(async () => { await new Promise<void>((closed) => server.close(() => closed())); });

it('opens a server that its after hook closes', async () => {
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
});
