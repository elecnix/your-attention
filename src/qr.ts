// A one-time sign-in link as a terminal draws it: the QR code a phone camera scans, and the line that says when the
// link stops working. Nothing here touches a document: the tests decode the matrix itself.
import qrcode from 'qrcode-generator';

export type QrStyle = 'half' | 'blocks' | 'ascii';

/** The styles, in the order the option's help names them. */
export const QR_STYLES: readonly QrStyle[] = ['half', 'blocks', 'ascii'];

/** The style a --style value names, or undefined when it names none. */
export function parseQrStyle(text: string): QrStyle | undefined {
  return QR_STYLES.find((s) => s === text);
}

/** Modules of quiet space around the code, which a camera needs to find its edges. */
const QUIET = 4;

/** The modules of the code, dark or light, with that quiet border around them. The matrix is pure, so a test decodes it. */
export function qrMatrix(text: string): boolean[][] {
  const code = qrcode(0, 'M');
  code.addData(text);
  code.make();
  const count = code.getModuleCount();
  const side = count + QUIET * 2;
  const rows: boolean[][] = [];
  for (let y = 0; y < side; y++) {
    const row: boolean[] = [];
    for (let x = 0; x < side; x++) {
      const inside = y >= QUIET && y < QUIET + count && x >= QUIET && x < QUIET + count;
      row.push(inside && code.isDark(y - QUIET, x - QUIET));
    }
    rows.push(row);
  }
  return rows;
}

const REVERSE = '\x1b[7m';
const RESET = '\x1b[0m';

/** The lines to print for a code, in one style.
 *
 * `half` puts two module rows on each terminal line, `blocks` one module row of two characters, and `ascii` draws the
 * same cells with `##`, for a font that spaces half blocks badly. `half` and `blocks` wrap each line in reverse video:
 * a phone camera reads a code reliably only dark on light, and a dark terminal theme would paint plain blocks light on
 * dark. That is also why NO_COLOR does not turn the inversion off: colors are the person's choice, while a code that
 * scans is not.
 */
export function qrLines(text: string, style: QrStyle): string[] {
  const rows = qrMatrix(text);
  if (style !== 'half') {
    const [dark, light] = style === 'ascii' ? ['##', '  '] : ['██', '  '];
    return rows.map((row) => {
      const line = row.map((module) => (module ? dark : light)).join('');
      return style === 'ascii' ? line : `${REVERSE}${line}${RESET}`;
    });
  }
  const lines: string[] = [];
  for (let y = 0; y < rows.length; y += 2) {
    let line = '';
    const top = rows[y] ?? [];
    const bottom = rows[y + 1];
    for (const [x, upper] of top.entries()) {
      const lower = bottom?.[x] ?? false;
      line += upper && lower ? '█' : upper ? '▀' : lower ? '▄' : ' ';
    }
    lines.push(`${REVERSE}${line}${RESET}`);
  }
  return lines;
}

export interface QrPrint {
  /** What goes to stdout. */
  out: string;
  /** Why stdout gets the link instead of the code, for stderr, when stdout is not a terminal. */
  note?: string;
}

/** What `--qr` and `your-attention qr` print. A QR code is a credential that signs a browser in for five minutes, so it
 * belongs on a terminal alone: a pipe reaches a log or a file, and gets the link, which the person can paste. Nothing
 * reusable follows the code in either case. */
export function qrPrint(link: string, style: QrStyle, terminal: boolean): QrPrint {
  if (!terminal) return { out: link, note: 'A QR code is a credential, so it prints to a terminal only. This stdout is not a terminal, so the link follows instead.' };
  return { out: qrLines(link, style).join('\n') };
}

/** When the link stops working, in the clock of the terminal that prints it. */
export function expiryLine(expiresAt: number): string {
  const at = new Date(expiresAt);
  const clock = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  return `This link works once, and stops working at ${clock}.`;
}
