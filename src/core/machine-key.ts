// This machine's name in the protocol is a key, not a hostname (a Bonjour
// name that macOS changes after a collision broke spawner matching). The id is
// the hex fingerprint of an ed25519 public key the machine makes once, and
// src/node/machine-key.ts mints and keeps it. A value that is not one of these
// is no machine id, and the match falls back to the host.

/** The id a machine key stands for: 32 lowercase hex characters. */
export const MACHINE_ID = /^[0-9a-f]{32}$/;

/** A machine and the id it answers to, as a pairing approves them. */
export interface MachineId {
  /** The short host name the machine's cards carry, for display. */
  host: string;
  /** The id its key gives it. */
  id: string;
}
