// A diagnostic for the slow Windows unit shard of #561. In its own process, beside the tests, it times five primitives
// every five seconds and prints one CSV line each time: a lookup of `localhost`, a connection to a local server by that
// name and by 127.0.0.1, 20 small files made and removed, a child `node` started, and a fixed loop of arithmetic. A
// runner that is slow in every primitive while its tests are slow is a property of the machine. A probe that stays quick
// while the tests are slow puts the wait inside the test process. It reads and writes only its own temp folder.
import { spawnSync } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ms = (since: number): string => (performance.now() - since).toFixed(1);

const server = net.createServer((socket) => socket.end());
await new Promise<void>((resolve) => server.listen(0, resolve));
const port = (server.address() as net.AddressInfo).port;

const connect = (host: string): Promise<string> => new Promise((resolve) => {
  const started = performance.now();
  const socket = net.connect({ host, port }, () => { socket.destroy(); resolve(ms(started)); });
  socket.on('error', () => { socket.destroy(); resolve(`error ${ms(started)}`); });
});

console.log('time,lookup_localhost_ms,addresses,connect_localhost_ms,connect_127_ms,files_ms,spawn_node_ms,arithmetic_ms');
for (;;) {
  const row: string[] = [new Date().toISOString().slice(11, 19)];
  let started = performance.now();
  const found = await dns.lookup('localhost', { all: true }).catch(() => []);
  row.push(ms(started), found.map((a) => a.address).join('|'));
  row.push(await connect('localhost'), await connect('127.0.0.1'));
  started = performance.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-probe-'));
  for (let i = 0; i < 20; i += 1) fs.writeFileSync(path.join(dir, `f${i}`), 'x');
  fs.rmSync(dir, { recursive: true, force: true });
  row.push(ms(started));
  started = performance.now();
  spawnSync(process.execPath, ['-e', '0']);
  row.push(ms(started));
  started = performance.now();
  let sum = 0;
  for (let i = 0; i < 2e7; i += 1) sum += i % 7;
  row.push(sum > 0 ? ms(started) : '');
  console.log(row.join(','));
  await new Promise((resolve) => setTimeout(resolve, 5000));
}
