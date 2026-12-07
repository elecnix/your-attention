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

/** The id a PEM private key names. */
function idOfPem(text: string): string {
  return machineIdOf(crypto.createPublicKey(crypto.createPrivateKey(text)));
}

/**
 * Whether this client took the heal lock an empty machine-key is replaced
 * under. A holder that died leaves the lock behind, and five seconds is far
 * longer than a heal takes, so an older lock is cleared and the next client
 * tries again.
 */
function claimHealLock(lock: string): boolean {
  try {
    fs.closeSync(fs.openSync(lock, 'wx', 0o600));
    return true;
  } catch (error) {
    if ((error as { code?: string }).code !== 'EEXIST') throw error;
  }
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.unlinkSync(lock);
  } catch {
    // Another client cleared it first, or it vanished with the heal.
  }
  return false;
}

/**
 * This machine's id, making the keypair the first time. A file that exists but
 * does not parse throws rather than quietly minting a new identity, because a
 * machine that changes its id breaks every card posted under the old one. A
 * zero-byte file is the one exception: an interrupted mint leaves an empty file
 * that names no key, so it is replaced the same way a missing one is.
 */
export function machineId(env: Env = process.env): string {
  const file = machineKeyPath(env);
  // Between another client's write and its rename, the visible file never
  // changes; a write that lands in place can still be seen empty for a moment,
  // so wait for the bytes before deciding, because the message for a corrupt
  // key tells a person to remove the very key the other client's card names.
  for (let attempt = 0; ; attempt += 1) {
    let text: string | undefined;
    try {
      text = fs.readFileSync(file, 'utf8');
      return idOfPem(text);
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') break;
      // An interrupted mint leaves zero bytes and no key to keep. Give a writer
      // that lands its bytes in place a moment, as the old code did, and then
      // replace the empty file; anything else unreadable stays refused.
      if (attempt >= 50) {
        if (text === '') break;
        throw new Error(`the machine key at ${file} cannot be read: ${(error as Error).message}. Remove it to mint a new identity, which no existing card names.`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(file), 0o700);
  // The mint writes a temporary file beside the key and links it into place.
  // link, unlike rename, never replaces a key another client just landed: the
  // loser of a concurrent mint reads the winner's key and answers its id, so
  // every client agrees on one identity, and a reader never sees a partial
  // key because the name appears only once its bytes are complete.
  const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
    fs.chmodSync(temp, 0o600);
    for (let attempt = 0; ; attempt += 1) {
      if (attempt >= 400) throw new Error(`the machine key at ${file} was created by another client and never became readable; try again`);
      try {
        fs.linkSync(temp, file);
        return machineIdOf(publicKey);
      } catch (error) {
        if ((error as { code?: string }).code !== 'EEXIST') throw error;
      }
      // Another client's key is already in place, or a legacy writer left an
      // empty file it is about to fill. Read it, and give that writer the same
      // wait the read path gives.
      let text: string | undefined;
      try {
        text = fs.readFileSync(file, 'utf8');
        return machineIdOf(crypto.createPublicKey(crypto.createPrivateKey(text)));
      } catch (retry) {
        const code = (retry as { code?: string }).code;
        if (code === 'ENOENT') continue;
        if (text !== '') throw retry;
      }
      if (attempt < 50) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        continue;
      }
      // An empty file names no key, and only the holder of the heal lock may
      // replace it: two clients that both read '' would otherwise each replace
      // it, and the second would discard the key the first just linked.
      const lock = `${file}.heal-lock`;
      if (!claimHealLock(lock)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        continue;
      }
      try {
        // The key may have landed while this client waited for the lock.
        let now: string | undefined;
        try {
          now = fs.readFileSync(file, 'utf8');
          return idOfPem(now);
        } catch (retry) {
          const code = (retry as { code?: string }).code;
          if (code === 'ENOENT') continue;
          if (now !== '') throw retry;
        }
        // The empty file is moved aside rather than removed. An unlink would
        // delete a key another client landed in the moment this one read the
        // file, while bytes moved aside can be read back and answered. A
        // rename that finds no file, or that this platform refuses while
        // another client holds the file open, is tried again.
        const aside = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.empty`;
        try {
          fs.renameSync(file, aside);
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code === 'ENOENT') continue;
          if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
            continue;
          }
          throw error;
        }
        try {
          if (fs.readFileSync(aside, 'utf8') !== '') {
            // A key landed between the read and the move. It goes back while
            // the name is still free, and this client answers it. When another
            // client has linked one into that gap, its key keeps the name and
            // this one cannot: one file name holds one key.
            try {
              fs.linkSync(aside, file);
            } catch (error) {
              if ((error as { code?: string }).code !== 'EEXIST') throw error;
            }
            return idOfPem(fs.readFileSync(file, 'utf8'));
          }
          try {
            fs.linkSync(temp, file);
            return machineIdOf(publicKey);
          } catch (error) {
            if ((error as { code?: string }).code !== 'EEXIST') throw error;
            // A linker that does not take the lock landed first; its key wins.
            return idOfPem(fs.readFileSync(file, 'utf8'));
          }
        } finally {
          try {
            fs.unlinkSync(aside);
          } catch {
            // The move never happened, or this client put the bytes back.
          }
        }
      } finally {
        try {
          fs.unlinkSync(lock);
        } catch {
          // Released once.
        }
      }
    }
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {
      // The temp file never landed, or an earlier step removed it.
    }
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
