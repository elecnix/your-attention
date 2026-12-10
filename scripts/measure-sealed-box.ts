// The hand-off of #534's socket checks. The socket job makes an RSA key pair in its own memory and publishes only the
// public half. The measure job seals the address, the owner token and the inbox key of a staging inbox to that key, and
// publishes only the ciphertext. The key to the box leaves its process nowhere: it is never written to a file, an
// artifact, a job output or a log line. The wrap is RSA-OAEP with SHA-256 around a fresh AES-256-GCM key, so the box
// can hold more than one RSA block.
import { constants, createCipheriv, createDecipheriv, createPublicKey, generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes, type KeyObject } from 'node:crypto';

export interface Box { url: string; token: string; key: string }
export interface Sealed { v: 1; wrapped: string; iv: string; tag: string; data: string }

/** A fresh pair. The private half stays a KeyObject, and nothing here exports it. */
export function newPair(): { publicPem: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
  return { publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey };
}

/** The public key of the socket job, read from what an artifact delivered. A missing or odd file is a hard failure with a sentence. */
export function readPublicKey(text: string | undefined): KeyObject {
  if (!text || !text.trim()) throw new Error('the socket job published no public key, so nothing can be sealed for it');
  let key: KeyObject;
  try { key = createPublicKey(text); } catch { throw new Error('the socket job published a public key that does not parse, so nothing can be sealed for it'); }
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error('the socket job published a public key that is not an RSA key of 2048 bits or more');
  return key;
}

export function seal(publicKey: KeyObject, box: Box): Sealed {
  for (const [k, v] of Object.entries(box)) if (typeof v !== 'string' || !v) throw new Error(`the box has no ${k}`);
  const aes = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', aes, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(box), 'utf8'), cipher.final()]);
  const wrapped = publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, aes);
  return { v: 1, wrapped: wrapped.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

/** Opens the box the measure job made, and refuses anything that is not an address of a staging inbox. */
export function open(privateKey: KeyObject, text: string | undefined): Box {
  if (!text || !text.trim()) throw new Error('the measure job published no ciphertext, so the socket checks have no inbox to run against');
  let s: Sealed;
  try { s = JSON.parse(text); } catch { throw new Error('the ciphertext of the measure job does not parse'); }
  if (!s || s.v !== 1 || ![s.wrapped, s.iv, s.tag, s.data].every((x) => typeof x === 'string' && x)) throw new Error('the ciphertext of the measure job has the wrong shape');
  let box: Box;
  try {
    const aes = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(s.wrapped, 'base64'));
    const decipher = createDecipheriv('aes-256-gcm', aes, Buffer.from(s.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(s.tag, 'base64'));
    box = JSON.parse(Buffer.concat([decipher.update(Buffer.from(s.data, 'base64')), decipher.final()]).toString('utf8'));
  } catch { throw new Error('the ciphertext of the measure job does not open with this job\'s key'); }
  if (!box || typeof box.url !== 'string' || typeof box.token !== 'string' || typeof box.key !== 'string' || !box.token || !box.key) throw new Error('the box of the measure job is missing a field');
  if (!/^https:\/\/your-attention-measure-[a-z0-9]+\.[a-z0-9-]+\.workers\.dev\/i\/[0-9a-f]{32}$/.test(box.url)) throw new Error('the box of the measure job names an address that is no staging inbox');
  return box;
}
