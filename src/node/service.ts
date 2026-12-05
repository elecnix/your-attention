// Runs the inbox or an extension as a service that starts at login and
// restarts after a crash: a launchd agent on macOS, a systemd user unit on Linux.
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';

// The files are for macOS and Linux, so their paths use slashes on every platform that writes them.
const path = nodePath.posix;

export interface ServiceFile {
  path: string;
  content: string;
  start: string;
  /** Stops the service until the next login. Exiting is not enough: the service manager would restart it. */
  stop: string;
  /** Exits 0 while the service manager has the service loaded and running. */
  running: string;
}

/** The node a unit names, and whether that path names one version of node, so the unit breaks when it changes. */
export interface UnitNode {
  path: string;
  versioned: boolean;
}

/** The node to name in a unit. Node reports its own path with every link resolved, so a Homebrew node reads as
 * `<prefix>/Cellar/<formula>/<version>/bin/node`, which `brew upgrade` deletes. Homebrew keeps `<prefix>/opt/<formula>`
 * pointing at the installed version, so the unit names that link when it exists. A version manager's node, such as
 * nvm's, has no such link, and the unit names its versioned path and says so. */
export function stableNode(execPath: string, exists: (p: string) => boolean = fs.existsSync): UnitNode {
  const brew = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath);
  if (brew) {
    const opt = `${brew[1]}/opt/${brew[2]}/bin/node`;
    return exists(opt) ? { path: opt, versioned: false } : { path: execPath, versioned: true };
  }
  return { path: execPath, versioned: /\/(\.nvm|\.volta|\.fnm|\.asdf|\.local\/share\/mise)\//.test(execPath) || /\/v?\d+\.\d+\.\d+\//.test(execPath) };
}

/** One line for the unit that says why it names this node. */
function nodeNote(node: UnitNode, name: string): string {
  return node.versioned
    ? `This path names one node version: after you change node, run \`your-attention service ${name} --write\` again.`
    : 'This unit names node by a link that follows upgrades, such as Homebrew\'s opt link, because a brew upgrade deletes a versioned path.';
}

/** The home a serve unit runs its inbox on, read back from the unit the service manager keeps.
 *
 * `stop` stops a login service only for the home that service runs, so it has to know which home a unit names. The
 * unit records it in the environment of the shell that wrote it, and the inbox then reads it as `YOUR_ATTENTION_HOME`.
 * A shell that set no home wrote none, and the inbox ran on the default home. A relative path resolves where the
 * service manager starts the unit: launchd starts an agent in `/`, and systemd starts a user unit in the home. */
export function serviceHome(content: string, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  const recorded = platform === 'darwin' ? plistHome(content) : platform === 'linux' ? unitHome(content) : undefined;
  if (recorded === undefined) return path.join(home, '.your-attention');
  return path.resolve(platform === 'darwin' ? '/' : home, recorded);
}

/** The words of a systemd `Environment=` line, with the quoting and the escapes systemd accepts undone. */
function systemdWords(line: string): string[] {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (c === '\\' && i + 1 < line.length) { i += 1; word += line[i]; inWord = true; continue; }
    if (c === '"') { quoted = !quoted; inWord = true; continue; }
    if (!quoted && (c === ' ' || c === '\t')) { if (inWord) { words.push(word); word = ''; inWord = false; } continue; }
    word += c;
    inWord = true;
  }
  if (inWord) words.push(word);
  return words;
}

/** The home a systemd unit names, from its `Environment=` lines. A later assignment wins, as it does in systemd. */
function unitHome(content: string): string | undefined {
  let found: string | undefined;
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('#') || !line.startsWith('Environment=')) continue;
    for (const word of systemdWords(line.slice('Environment='.length))) {
      const eq = word.indexOf('=');
      if (eq < 1) continue;
      // systemd expands `%` in the unit, so a literal `%` is written doubled. It expands no `$` here: `$$` is the
      // ExecStart syntax for one `$`, and a value in `Environment=` keeps what the writer put in it.
      const value = word.slice(eq + 1).replace(/%%/g, '%');
      if (word.slice(0, eq) === 'YOUR_ATTENTION_HOME') found = value;
    }
  }
  return found;
}

const PLIST_ENTITIES: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&amp;': '&' };

/** The home a launchd plist names, from the `EnvironmentVariables` dict. */
function plistHome(content: string): string | undefined {
  const dict = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(content);
  if (!dict) return undefined;
  const value = /<key>YOUR_ATTENTION_HOME<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(dict[1] ?? '');
  if (!value) return undefined;
  return (value[1] ?? '').replace(/&(lt|gt|quot|apos|amp);/g, (m) => PLIST_ENTITIES[m] ?? m);
}

export function serviceFile(name: string, args: string[], platform: NodeJS.Platform = process.platform, bin = process.argv[1] ?? 'your-attention', node: UnitNode = stableNode(process.execPath), env: NodeJS.ProcessEnv = process.env): ServiceFile {
  const label = `dev.your-attention.${name}`;
  const home = os.homedir();
  const log = path.join(home, '.your-attention', `${name}.log`);
  const exec = [node.path, '--disable-warning=ExperimentalWarning', bin, ...args];
  const note = nodeNote(node, name);
  // A service manager gives its unit a PATH of its own: launchd's is /usr/bin:/bin:/usr/sbin:/sbin, which finds
  // neither herdr nor the tools a secret source runs. The unit carries the PATH and the home of the shell that
  // wrote it, so the inbox under the service manager behaves as it does in that shell. The Bellwether variables come
  // with it: the watcher finds the daemon and the command from them, since it takes no home of its own.
  const carried = ['PATH', 'YOUR_ATTENTION_HOME', 'HERDR_BIN_PATH', 'BELLWETHER', 'BELLWETHER_HOME', 'BELLWETHER_DAEMON_SOCKET'].flatMap((key) => {
    const value = env[key];
    return value ? [[key, value] as const] : [];
  });
  if (platform === 'darwin') {
    const file = path.join(home, 'Library', 'LaunchAgents', `${label}.plist`);
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const environment = carried.length === 0 ? '' : `  <key>EnvironmentVariables</key>
  <dict>
${carried.map(([key, value]) => `    <key>${esc(key)}</key><string>${esc(value)}</string>`).join('\n')}
  </dict>
`;
    return {
      path: file,
      start: `launchctl bootstrap gui/$(id -u) ${file}`,
      stop: `launchctl bootout gui/$(id -u)/${label}`,
      running: `launchctl print gui/$(id -u)/${label}`,
      content: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<!-- ${esc(note).replace(/--/g, '- -')} -->
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${exec.map((a) => `    <string>${esc(a)}</string>`).join('\n')}
  </array>
${environment}  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${esc(log)}</string>
  <key>StandardErrorPath</key><string>${esc(log)}</string>
</dict>
</plist>
`,
    };
  }
  if (platform !== 'linux') throw new Error(`your-attention writes services for macOS (launchd) and Linux (systemd), not for ${platform}`);
  const file = path.join(home, '.config', 'systemd', 'user', `your-attention-${name}.service`);
  // systemd expands %-specifiers and $VARIABLES in ExecStart, even inside quotes, so both are doubled.
  const quote = (s: string) => {
    const lit = s.replace(/%/g, '%%').replace(/\$/g, '$$$$');
    return /[\s"\\]/.test(lit) ? `"${lit.replace(/(["\\])/g, '\\$1')}"` : lit;
  };
  // systemd expands %-specifiers in Environment= too, so a % is doubled there as well.
  const environment = carried
    .map(([key, value]) => `Environment="${key}=${value.replace(/%/g, '%%').replace(/(["\\])/g, '\\$1')}"`)
    .join('\n');
  return {
    path: file,
    start: `systemctl --user daemon-reload && systemctl --user enable --now your-attention-${name}`,
    stop: `systemctl --user stop your-attention-${name}`,
    running: `systemctl --user is-active --quiet your-attention-${name}`,
    content: `# ${note}
[Unit]
Description=your-attention ${name}

[Service]
ExecStart=${exec.map(quote).join(' ')}
${environment === '' ? '' : `${environment}\n`}Restart=always
RestartSec=2

[Install]
WantedBy=default.target
`,
  };
}
