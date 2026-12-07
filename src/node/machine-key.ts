// This machine's own name in the protocol: a key, not a hostname. The agent's
// client generates one ed25519 keypair at first use and keeps it under the
// your-attention home, and the machine's id is the hex fingerprint of the
// public half. A Bonjour name that macOS changes after a collision never
// enters the match, and the id works the same on Linux and macOS. Rotating it
// is deliberate: remove the file.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The environment a key path is read from. */
export type Env = Record<string, string | undefined>;

/** The directory this machine's your-attention files live in: YOUR_ATTENTION_HOME, or ~/.your-attention. */
export function attentionHome(env: Env = process.env): string {
  return env['YOUR_ATTENTION_HOME'] || path.join(os.homedir(), '.your-attention');
}

/** The file that holds this machine's key, mode 0600. */
export function machineKeyPath(env: Env = process.env): string {
  return path.join(attentionHome(env), 'machine-key');
}

/** The id of a public key: SHA-256 of its DER form, hex, first 16 bytes. */
export function machineIdOf(publicKey: crypto.KeyObject): string {
  return crypto.createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 32);
}

/**
 * This machine's id, making the keypair the first time. A file that exists but
 * does not parse throws rather than quietly minting a new identity, because a
 * machine that changes its id breaks every card posted under the old one.
 */
export function machineId(env: Env = process.env): string {
  const file = machineKeyPath(env);
  // Between another client's `wx` create and its PEM landing, the file exists
  // and reads empty, which is not corruption: wait for the bytes before
  // deciding, because the message for a corrupt key tells a person to remove
  // the very key the other client's card already names.
  for (let attempt = 0; ; attempt += 1) {
    try {
      const privateKey = crypto.createPrivateKey(fs.readFileSync(file, 'utf8'));
      return machineIdOf(crypto.createPublicKey(privateKey));
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') break;
      if (attempt >= 50) throw new Error(`the machine key at ${file} cannot be read: ${(error as Error).message}. Remove it to mint a new identity, which no existing card names.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(file), 0o700);
  try {
    // `wx` makes the mint atomic: two clients posting at once on a fresh
    // machine would otherwise each write a key, and the card of the process
    // that lost the race would name an id no file holds.
    fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
    fs.chmodSync(file, 0o600);
    return machineIdOf(publicKey);
  } catch (error) {
    if ((error as { code?: string }).code !== 'EEXIST') throw error;
    // The winner created the file at open and writes the PEM just after, so a
    // read right now can see zero bytes. Give it a moment to land.
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        return machineIdOf(crypto.createPublicKey(crypto.createPrivateKey(fs.readFileSync(file, 'utf8'))));
      } catch (retry) {
        if ((retry as { code?: string }).code === 'ENOENT') throw retry;
      }
      // Synchronous by necessity: origins are built in module scope, so this
      // rare race path waits in place rather than turning every caller async.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    throw new Error(`the machine key at ${file} was created by another client and never became readable; try again`);
  }
}

/** The origin field that carries this machine's id, spread into a card's origin. */
export function machineOrigin(env: Env = process.env): { machine: string } {
  return { machine: machineId(env) };
}

/**
 * The origin field that carries this machine's id, or nothing when the key
 * cannot be read or made. A client that posts through a home it cannot write
 * keeps working on the host match instead of losing its channel to a throw at
 * load time.
 */
export function machineOriginOrNone(env: Env = process.env): { machine?: string } {
  try {
    return machineOrigin(env);
  } catch {
    return {};
  }
}
