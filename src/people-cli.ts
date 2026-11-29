// `your-attention invite` and `your-attention contact`: the links that put another person in this address book, and the
// people an agent may send a card to. SPEC.md#cards-to-another-person holds the contract.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, ownerConfig } from './client.ts';
import { parseCommand, usageError } from './cli-usage.ts';
import { homeDir } from './node/home.ts';
import type { ContactInfo } from './core/types.ts';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** The inbox the commands change: the one this machine runs first, then the one it paired with as owner. */
function client(): Client {
  const config = ownerConfig() ?? fail('No inbox runs on this machine, and it is not paired with one as owner. Pair it as owner with `your-attention pair <url> --role owner`, or start an inbox with `your-attention start`.');
  return new Client(config);
}

/** The address of this machine's own inbox, when it runs one: where an invite link points, and where an accept comes from. */
export function ownInboxUrl(): string | undefined {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(homeDir(), 'server.json'), 'utf8')) as { url?: unknown } | null;
    return typeof info?.url === 'string' && info.url ? info.url : undefined;
  } catch {
    return undefined;
  }
}

const when = (at: number): string => new Date(at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

/** The person's own name, as the other person will read it: the account name, which `--from` overrides. */
function ownTitle(): string {
  try {
    const name = os.userInfo().username;
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : 'the person who runs this inbox';
  } catch {
    return 'the person who runs this inbox';
  }
}

async function invite(args: string[]): Promise<void> {
  const { values, positionals } = parseCommand('invite', {
    args,
    allowPositionals: true,
    options: { from: { type: 'string' }, url: { type: 'string' }, as: { type: 'string' } },
  });
  const [sub, link] = positionals;
  const inbox = client();
  if (sub === 'list' || (sub === undefined && positionals.length === 0)) {
    const { invites } = await inbox.invites();
    if (!invites.length) { console.log('No invite has gone out from this inbox. Make one with `your-attention invite <name>`, where the name is how an agent will address the person, such as alice.'); return; }
    console.log(`${invites.length === 1 ? 'One invite' : `${invites.length} invites`}, newest first:\n`);
    console.log(`  ${'ID'.padEnd(16)} ${'NAME'.padEnd(16)} ${'FROM'.padEnd(16)} STATE`);
    for (const i of invites) {
      const state = i.usedAt !== undefined ? `accepted ${when(i.usedAt)}` : i.expiresAt <= Date.now() ? `expired ${when(i.expiresAt)}` : `works until ${when(i.expiresAt)}`;
      console.log(`  ${i.id.padEnd(16)} ${i.name.padEnd(16)} ${i.title.padEnd(16)} ${state}`);
    }
    console.log('\nA code is shown once, when the invite is made, and never again. `invite revoke <id>` drops one nobody accepted.');
    return;
  }
  if (sub === 'revoke') {
    const id = positionals[1];
    if (!id) usageError('invite', 'invite revoke needs the id `invite list` shows');
    await inbox.revokeInvite(id);
    console.log(`Dropped the invite ${id}.`);
    return;
  }
  if (sub === 'accept') {
    if (!link) usageError('invite', 'invite accept needs the whole link, including its #invite= code');
    const url = String(values.url || ownInboxUrl() || fail('This machine does not know the address of its own inbox. Add --url <the address this inbox answers on>, such as the address you pair this machine with.'));
    const title = String(values.as || ownTitle());
    const contact = await inbox.acceptInvite({ link, url, title });
    console.log(`Accepted. ${contact.title} at ${contact.url} may now send cards to this inbox, and its cards arrive here.\nThe person is in this address book as a sender: agents here answer their cards, and do not send cards back through this entry.`);
    return;
  }
  // Anything else is the name for a fresh invite.
  const name = sub;
  if (!name) usageError('invite', 'invite needs a name for the person, such as alice');
  if (positionals.length > 1) usageError('invite', `unexpected argument ${positionals[1]}`);
  const url = String(values.url || ownInboxUrl() || fail('This machine does not know the address of its own inbox. Add --url <the address this inbox answers on>, such as the address you pair this machine with.'));
  const title = String(values.from || ownTitle());
  const made = await inbox.createInvite({ name, title, url });
  console.log(`Invite for ${name}, who will see you as ${JSON.stringify(title)}. It works once, until ${when(made.invite.expiresAt)}:\n\n  ${made.link}\n\nSend that link to ${name}. They run \`your-attention invite accept <link>\` on their own inbox, and their inbox answers with its token. Nothing happens to this inbox until they accept.`);
}

async function contact(args: string[]): Promise<void> {
  const { positionals } = parseCommand('contact', { args, allowPositionals: true });
  const [sub, who] = positionals;
  const inbox = client();
  if (sub !== undefined && sub !== 'list' && sub !== 'remove') usageError('contact', `contact takes list or remove, not ${sub}`);
  if (sub === 'remove') {
    if (!who) usageError('contact', 'contact remove needs the name an agent addresses, or the id `contact list` shows');
    await inbox.removeContact(who);
    console.log(`Removed ${who}. The token this inbox minted there stops working, and a card still waiting on them closes.`);
    return;
  }
  const { contacts } = await inbox.contacts();
  if (!contacts.length) { console.log('The address book is empty. Add a person with `your-attention invite <name>`, and send them the link it prints.'); return; }
  console.log(`${contacts.length === 1 ? 'One person' : `${contacts.length} people`} in the address book:\n`);
  console.log(`  ${'ID'.padEnd(16)} ${'NAME'.padEnd(16)} ${'FROM'.padEnd(16)} ${'URL'.padEnd(32)} HOW IT WORKS`);
  for (const c of contacts) console.log(`  ${c.id.padEnd(16)} ${c.name.padEnd(16)} ${c.title.padEnd(16)} ${c.url.padEnd(32)} ${use(c)}`);
  console.log('\nAn agent names one of these in card_post\'s `to`. A person reaches this book only by accepting an invite.');
}

function use(c: ContactInfo): string {
  const parts: string[] = [];
  if (c.canSend) parts.push(`send them cards as "${c.name}"`);
  if (c.canReceive) parts.push('their cards arrive here');
  if (c.lastError) parts.push(`last relay failed: ${c.lastError.reason}`);
  return parts.join(', ');
}

export async function peopleCommand(command: 'invite' | 'contact', args: string[]): Promise<void> {
  if (command === 'invite') await invite(args);
  else await contact(args);
}
