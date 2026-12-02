// The QR code of a one-time sign-in link, as a terminal draws it: the tests read the drawing back the way a phone
// camera does, and check the address it encodes.
import assert from 'node:assert/strict';
import os from 'node:os';
import { describe, it } from 'node:test';
import jsQR from 'jsqr';
import { expiryLine, qrLines, qrMatrix, qrPrint, parseQrStyle, type QrStyle } from '../../src/qr.ts';
import { lanAddress, networkAddresses, reachableAddress } from '../../src/node/addresses.ts';

// jsQR is a CommonJS package; its function is the default export, once or twice wrapped depending on the loader.
type Decode = (data: Uint8ClampedArray, width: number, height: number, options?: { inversionAttempts?: string }) => { data: string } | null;
const jsqr = jsQR as unknown as { default?: Decode };
const jsQr: Decode = typeof jsqr === 'function' ? (jsqr as unknown as Decode) : jsqr.default!;

const LINK = 'http://my-computer.local:4815/#signin=0123456789abcdef0123456789abcdef';

/** The code with the reverse video that keeps the modules dark on a light background taken off. */
const plain = (lines: string[]): string[] => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ''));

/** The module rows a drawing prints, as a camera reads the cells: a half block is one of the two rows of its line. */
function modulesOf(lines: string[], style: QrStyle): boolean[][] {
  const text = plain(lines);
  if (style === 'half') {
    const rows: boolean[][] = [];
    for (const line of text) {
      const top: boolean[] = [];
      const bottom: boolean[] = [];
      for (const ch of line) {
        top.push(ch === '▀' || ch === '█');
        bottom.push(ch === '▄' || ch === '█');
      }
      rows.push(top, bottom);
    }
    return rows;
  }
  const dark = style === 'ascii' ? '##' : '██';
  return text.map((line) => {
    const row: boolean[] = [];
    for (let i = 0; i < line.length; i += 2) row.push(line.startsWith(dark, i));
    return row;
  });
}

/** Decode the drawing as a phone camera reads the screen: every module becomes a square of pixels. */
function scan(lines: string[], style: QrStyle): string | undefined {
  const rows = modulesOf(lines, style);
  const scale = 4;
  const width = (rows[0]?.length ?? 0) * scale;
  const height = rows.length * scale;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < rows.length; y++) {
    for (let x = 0; x < (rows[y]?.length ?? 0); x++) {
      const v = rows[y]?.[x] ? 0 : 255;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const i = ((y * scale + dy) * width + x * scale + dx) * 4;
          data[i] = v;
          data[i + 1] = v;
          data[i + 2] = v;
          data[i + 3] = 255;
        }
      }
    }
  }
  return jsQr(data, width, height, { inversionAttempts: 'dontInvert' })?.data;
}

describe('the QR code a terminal draws', () => {
  it('decodes back to the link in each style', () => {
    for (const style of ['half', 'blocks', 'ascii'] as const) {
      assert.equal(scan(qrLines(LINK, style), style), LINK, style);
    }
  });

  it('keeps a quiet border of four modules on each side', () => {
    const m = qrMatrix(LINK);
    const n = m.length;
    const blank = (row: boolean[]): boolean => row.every((dark) => !dark);
    for (let i = 0; i < 4; i++) {
      assert.ok(blank(m[i]!), `row ${i} is quiet`);
      assert.ok(blank(m[n - 1 - i]!), `row ${n - 1 - i} is quiet`);
      assert.ok(m.every((row) => !row[i] && !row[n - 1 - i]), `column ${i} and ${n - 1 - i} are quiet`);
    }
    // The fifth line and column from the edge is where the code starts, and a code has dark modules there.
    assert.ok(!blank(m[4]!), 'the fifth row carries the code');
    assert.ok(!blank(m[n - 5]!), 'the fifth row from the far side carries the code');
  });

  it('draws half a line per module row in half, and one line per module row in blocks', () => {
    const half = qrLines(LINK, 'half');
    const blocks = qrLines(LINK, 'blocks');
    assert.ok(half.length < blocks.length / 2 + 1, `${half.length} lines of half, for ${blocks.length} rows`);
    assert.ok(Math.abs(half.length * 2 - blocks.length) <= 1, `${half.length} half lines, ${blocks.length} block lines`);
    // A module is one character wide in half, and two in blocks, so half's line is half a block line.
    assert.equal(plain(half)[0]?.length, (plain(blocks)[0]?.length ?? 0) / 2);
    assert.equal(plain(blocks)[0]?.length, qrMatrix(LINK).length * 2);
  });

  it('draws dark on light in half and blocks, and no escape at all in ascii', () => {
    assert.match(qrLines(LINK, 'half')[0]!, /^\x1b\[7m.*\x1b\[0m$/);
    assert.match(qrLines(LINK, 'blocks')[0]!, /^\x1b\[7m.*\x1b\[0m$/);
    assert.doesNotMatch(qrLines(LINK, 'ascii')[0]!, /\x1b\[/);
  });

  it('prints the link instead of the code when stdout is not a terminal, and says why on stderr', () => {
    const piped = qrPrint(LINK, 'half', false);
    assert.equal(piped.out, LINK);
    assert.match(piped.note ?? '', /terminal/);
    assert.match(piped.note ?? '', /credential/);
    assert.doesNotMatch(piped.out, /[▀▄█]/, 'no block glyph in a pipe');
    assert.doesNotMatch(piped.out, /\x1b\[/, 'no escape in a pipe');
    // A terminal gets the code alone, with nothing after it that could be reused.
    const drawn = qrPrint(LINK, 'half', true);
    assert.equal(drawn.note, undefined);
    assert.equal(drawn.out, qrLines(LINK, 'half').join('\n'));
    assert.doesNotMatch(drawn.out, /#signin=/, 'a drawn code carries no link of its own');
  });

  it('reads a style name, and refuses one it cannot draw', () => {
    assert.equal(parseQrStyle('half'), 'half');
    assert.equal(parseQrStyle('blocks'), 'blocks');
    assert.equal(parseQrStyle('ascii'), 'ascii');
    assert.equal(parseQrStyle('braille'), undefined);
  });

  it('names the moment the link stops working, from the expiry the inbox gave', () => {
    const at = new Date(2026, 0, 2, 15, 4, 30).getTime();
    assert.match(expiryLine(at), /stops working at 15:04\b/);
    assert.notEqual(expiryLine(at), expiryLine(at + 3_600_000), 'the line follows the expiry it is given');
  });
});

describe('the address a QR code encodes', () => {
  const network = ['http://my-computer.local:4815', 'http://192.168.1.20:4815'];

  it('replaces an address that names this computer with the first network address', () => {
    for (const host of ['localhost', '127.0.0.1', '127.1.2.3', '[::1]', '0.0.0.0']) {
      assert.equal(reachableAddress(`http://${host}:4815/#signin=abc`, network), 'http://my-computer.local:4815/#signin=abc', host);
    }
    // A hosted inbox, and a paired one, keep their own address.
    assert.equal(reachableAddress('https://inbox.example/i/abc/#signin=x', network), 'https://inbox.example/i/abc/#signin=x');
    // An address of this machine is still this computer, so a phone gets the `.local` name that survives a change.
    assert.equal(reachableAddress('http://192.168.1.20:4815/#signin=abc', network), 'http://my-computer.local:4815/#signin=abc');
    // An inbox that listens on this computer alone has no network address to offer.
    assert.equal(reachableAddress('http://127.0.0.1:4815/#signin=x', []), 'http://127.0.0.1:4815/#signin=x');
  });

  it('offers no address at all from an inbox that listens on this computer alone', () => {
    assert.deepEqual(networkAddresses('127.0.0.1', 4815), []);
    assert.deepEqual(networkAddresses('localhost', 4815), []);
    assert.deepEqual(networkAddresses('::', 0), []);
    // On every interface, the .local name comes first, so a code the terminal draws names the phone's way in.
    const lan = networkAddresses('0.0.0.0', 4815);
    if (lan.length) assert.equal(lan[0], `http://${os.hostname().replace(/\.local$/i, '')}.local:4815`);
  });

  it('never encodes a name that a phone on the network cannot reach', () => {
    const url = reachableAddress('http://127.0.0.1:4815/#signin=abc', network);
    for (const style of ['half', 'blocks', 'ascii'] as const) {
      const scanned = scan(qrLines(url, style), style) ?? '';
      assert.equal(scanned, 'http://my-computer.local:4815/#signin=abc', style);
      assert.doesNotMatch(scanned, /^(localhost|127\.|\[::1\]|0\.0\.0\.0)/, style);
    }
  });
});

describe('the address another machine opens', () => {
  /** An interface, as the operating system reports one. */
  const iface = (address: string, internal = false): os.NetworkInterfaceInfo => ({ address, netmask: '255.255.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal, cidr: `${address}/16` }) as os.NetworkInterfaceInfo;

  it('passes over the address an interface gives itself when no DHCP server answered', () => {
    const real = os.networkInterfaces;
    // The link-local interface comes first, so a filter that keeps it would win the race.
    os.networkInterfaces = () => ({ lo: [iface('127.0.0.1', true)], eth0: [iface('169.254.7.9')], eth1: [iface('192.168.1.20')] });
    try {
      assert.equal(lanAddress('0.0.0.0', 4815), 'http://192.168.1.20:4815');
    } finally {
      os.networkInterfaces = real;
    }
  });
});
