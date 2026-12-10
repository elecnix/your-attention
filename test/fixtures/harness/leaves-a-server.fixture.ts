// A file that uses the harness and leaves a server listening, which would keep its process alive on its own.
import http from 'node:http';
import { it } from 'node:test';
import '../../integration/harness.ts';

it('opens a server and forgets it', async () => {
  const server = http.createServer();
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
});
