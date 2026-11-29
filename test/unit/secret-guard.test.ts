// A command that reads a name this session asked the person for, while no live grant holds it, must fail with the card
// rather than run with an empty variable: an empty NPM_TOKEN makes npm answer with a browser-auth challenge, and a
// person reading that debugs the wrong thing for an hour.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sealedFields, sealValue } from '../../src/core/sealed.ts';
import { SecretRequests } from '../../src/integrations/secrets.ts';
import type { Answer, Card } from '../../src/core/types.ts';

const AGENT = 'pi:s1';
const NOW = 1_800_000_000_000;

/** The key the card places, which an answer to it seals to. */
function keyOf(body: string): JsonWebKey {
  const line = body.split('\n').find((l) => l.includes('widget secret') || l.includes('widget otp'))!;
  return JSON.parse(String((JSON.parse(line.slice(line.indexOf('{'))) as { publicKey: string }).publicKey)) as JsonWebKey;
}

/** A session that posted the card asking for `name`, and what an answer to it seals to. */
async function asked(secrets: SecretRequests, name: string, purpose?: string, id = `card-${name}`) {
  const body = `key = widget secret ${JSON.stringify({ name, ...(purpose === undefined ? {} : { purpose }) })}`;
  const sealing = await secrets.prepare(body);
  const card = { id, title: `Need ${name}`, agent: AGENT, secrets: [name], body: sealing.body } as unknown as Card;
  sealing.keep(card.id);
  return { card, publicKey: keyOf(sealing.body!) };
}

describe('a command that reads a secret the session asked for', () => {
  it('stops with the card and the purpose it waits on, before the person answers', async () => {
    const secrets = new SecretRequests(() => NOW);
    const { card } = await asked(secrets, 'DEPLOY_TOKEN', 'the release deploy');
    const why = secrets.missingIn('deploy --token "$DEPLOY_TOKEN"', AGENT);
    assert.match(why ?? '', new RegExp(card.id));
    assert.match(why ?? '', /the release deploy/);
    assert.match(why ?? '', /waiting/);
  });

  it('leaves a command alone while the grant lives, and names the ended grant once it does not', async () => {
    let now = NOW;
    const secrets = new SecretRequests(() => now);
    const { card, publicKey } = await asked(secrets, 'DEPLOY_TOKEN', 'the release deploy');
    const answer = { card: card.id, version: 1, comment: '', savedAt: now, values: { DEPLOY_TOKEN: await sealValue(publicKey, 'a-deploy-token-not-real') } } as unknown as Answer;
    const line = (await secrets.receiveDetail(card, answer)).text;
    assert.match(line, /The card asked for it for the release deploy, so give it to the one command that does that\./);
    assert.equal(secrets.missingIn('deploy --token "$DEPLOY_TOKEN"', AGENT), undefined);
    // A deploy that outlives its ceiling must not run with the variable empty.
    now += 2 * 60 * 60_000;
    assert.match(secrets.missingIn('deploy --token "$DEPLOY_TOKEN"', AGENT) ?? '', /ended/);
  });

  it('covers an otp widget, so a command that reads the code before the approval stops with the card', async () => {
    const secrets = new SecretRequests(() => NOW);
    const sealing = await secrets.prepare('code = widget otp {"name": "practice_otp", "key": "practice", "purpose": "a practice run"}');
    sealing.keep('card-otp');
    assert.match(secrets.missingIn('printf %s "$practice_otp"', AGENT) ?? '', /practice_otp, waiting on card card-otp for a practice run/);
    assert.equal(secrets.missingIn('printf %s "$OTHER_TOKEN"', AGENT), undefined);
  });

  it('holds a redeemed code as a grant, and calls the next command after its step an ended grant', async () => {
    let now = NOW;
    const secrets = new SecretRequests(() => now);
    const sealing = await secrets.prepare('code = widget otp {"name": "practice_otp", "key": "practice", "purpose": "a practice run"}');
    sealing.keep('card-otp');
    const sealed = await sealValue(keyOf(sealing.body!), '123456');
    const until = now + 30_000;
    assert.match((await secrets.holdCode('card-otp', AGENT, 'practice_otp', sealed, until)) ?? '', /\$practice_otp holds a fresh one-time code/);
    assert.equal(secrets.env(AGENT)['practice_otp'], '123456', 'the command that spends the code reads it');
    assert.equal(secrets.missingIn('printf %s "$practice_otp"', AGENT), undefined, 'a live code is not refused');
    now = until + 1;
    assert.match(secrets.missingIn('printf %s "$practice_otp"', AGENT) ?? '', /practice_otp, whose grant on card card-otp ended/);
  });

  it('drops an otp name once the person declines it, as it drops a secret a decline answers', async () => {
    const secrets = new SecretRequests(() => NOW);
    const sealing = await secrets.prepare('code = widget otp {"name": "practice_otp", "key": "practice", "purpose": "a practice run"}');
    const card = { id: 'card-otp', title: 'Practice?', agent: AGENT, otp: ['practice_otp'], body: sealing.body } as unknown as Card;
    sealing.keep(card.id);
    assert.match(secrets.missingIn('printf %s "$practice_otp"', AGENT) ?? '', /waiting on card card-otp/);
    const answer = { card: card.id, version: 1, comment: '', savedAt: NOW, values: { practice_otp: { decline: true } } } as unknown as Answer;
    await secrets.receive(card, answer);
    assert.equal(secrets.missingIn('printf %s "$practice_otp"', AGENT), undefined, 'the person decided, so nothing waits on the card');
  });

  it('covers a candidate a secret_access field offers, on the same terms', async () => {
    const secrets = new SecretRequests(() => NOW);
    const sealing = await secrets.prepare('root = Form("DB", b, [f])\nb = Buttons([])\nf = widget secret_access {"name": "DATABASE_URL", "purpose": "the release deploy", "candidates": []}');
    sealing.keep('card-db');
    assert.match(secrets.missingIn('psql "$DATABASE_URL"', AGENT) ?? '', /DATABASE_URL, waiting on card card-db for the release deploy/);
  });

  it('refuses a name a nested shell expands from a single-quoted script, and not one quoted as text', async () => {
    const secrets = new SecretRequests(() => NOW);
    await asked(secrets, 'DEPLOY_TOKEN');
    assert.match(secrets.missingIn('bash -c \'printf %s "$DEPLOY_TOKEN"\'', AGENT) ?? '', /waiting on card card-DEPLOY_TOKEN/);
    assert.match(secrets.missingIn('bash -lc \'printf %s "$DEPLOY_TOKEN"\'', AGENT) ?? '', /waiting on card card-DEPLOY_TOKEN/);
    assert.match(secrets.missingIn("echo 'printf %s \"$DEPLOY_TOKEN\"' | sh", AGENT) ?? '', /waiting on card card-DEPLOY_TOKEN/);
    assert.match(secrets.missingIn('eval "printf %s \\"$DEPLOY_TOKEN\\""', AGENT) ?? '', /waiting on card card-DEPLOY_TOKEN/);
    assert.equal(secrets.missingIn("printf '%s' '$DEPLOY_TOKEN'", AGENT), undefined);
    // A filename that ends in sh names no shell, so its single-quoted arguments stay text.
    assert.equal(secrets.missingIn("deploy.sh --token '$DEPLOY_TOKEN'", AGENT), undefined);
    assert.match(secrets.missingIn("deploy.sh --token '$DEPLOY_TOKEN' | sh", AGENT) ?? '', /waiting on card/);
    // Every shell a command can hand a script to expands its single-quoted text again.
    for (const shell of ['ash', 'mksh', 'csh', 'tcsh', 'yash', 'fish', 'busybox sh', '/usr/bin/fish']) {
      assert.match(secrets.missingIn(`${shell} -c 'printf %s "$DEPLOY_TOKEN"'`, AGENT) ?? '', /waiting on card/, shell);
    }
  });

  it('reads a reference that a single quote inside double quotes leaves to the shell', async () => {
    const secrets = new SecretRequests(() => NOW);
    await asked(secrets, 'DEPLOY_TOKEN');
    // Inside double quotes a single quote is a plain character, so the reference between two of them expands.
    assert.match(secrets.missingIn(`printf "it's %s, and it's set" "$DEPLOY_TOKEN"`, AGENT) ?? '', /waiting on card/);
    assert.match(secrets.missingIn(`deploy --note "don't wait $DEPLOY_TOKEN don't"`, AGENT) ?? '', /waiting on card/);
    // In a shell `\\` reads as one backslash, so the dollar after it expands; only a single backslash escapes a dollar.
    assert.match(secrets.missingIn(`printf "a\\\\$DEPLOY_TOKEN"`, AGENT) ?? '', /waiting on card/);
    assert.match(secrets.missingIn('printf a\\\\$DEPLOY_TOKEN', AGENT) ?? '', /waiting on card/);
    // A real single-quoted span outside double quotes stays text, and so does a dollar escaped inside double quotes.
    assert.equal(secrets.missingIn(`printf "%s\n" 'it is $DEPLOY_TOKEN'`, AGENT), undefined);
    assert.equal(secrets.missingIn(`printf "a \\$DEPLOY_TOKEN b"`, AGENT), undefined);
  });

  it('drops a request whose name a revision of the card removed', async () => {
    const secrets = new SecretRequests(() => NOW);
    const { card } = await asked(secrets, 'DEPLOY_TOKEN', 'the release deploy');
    assert.match(secrets.missingIn('printf %s "$DEPLOY_TOKEN"', AGENT) ?? '', /waiting on card/);
    secrets.keepOnly(card.id, []);
    assert.equal(secrets.missingIn('printf %s "$DEPLOY_TOKEN"', AGENT), undefined);
  });

  it('keeps a request whose card still carries the field, and an older secret card\'s one field', async () => {
    const secrets = new SecretRequests(() => NOW);
    const { card } = await asked(secrets, 'DEPLOY_TOKEN', 'the release deploy');
    // A revision that keeps the field keeps the guard, and a card stored before the field list keeps its one field.
    secrets.keepOnly(card.id, ['DEPLOY_TOKEN']);
    assert.match(secrets.missingIn('printf %s "$DEPLOY_TOKEN"', AGENT) ?? '', /waiting on card/);
    assert.deepEqual(sealedFields({ kind: 'secret' }), ['sealed']);
  });

  it('drops a request whose card the agent closed', async () => {
    const secrets = new SecretRequests(() => NOW);
    const { card } = await asked(secrets, 'DEPLOY_TOKEN', 'the release deploy');
    assert.match(secrets.missingIn('printf %s "$DEPLOY_TOKEN"', AGENT) ?? '', /waiting on card/);
    secrets.forgetCard(card.id);
    assert.equal(secrets.missingIn('printf %s "$DEPLOY_TOKEN"', AGENT), undefined);
  });

  it('keeps whichever card still waits on a name when the other one is declined', async () => {
    const decline = (secrets: SecretRequests, card: Card) => secrets.receiveDetail(card, { card: card.id, version: 1, comment: '', savedAt: NOW, values: { DEPLOY_TOKEN: { decline: true } } } as unknown as Answer);
    // A card that asked first, and one that asked later: a decline on either leaves the other one waiting.
    const first = new SecretRequests(() => NOW);
    const older = await asked(first, 'DEPLOY_TOKEN', 'the release deploy', 'card-older');
    const newer = await asked(first, 'DEPLOY_TOKEN', 'the nightly deploy', 'card-newer');
    await decline(first, older.card);
    assert.match(first.missingIn('printf %s "$DEPLOY_TOKEN"', AGENT) ?? '', /waiting on card card-newer for the nightly deploy/);
    const second = new SecretRequests(() => NOW);
    const older2 = await asked(second, 'DEPLOY_TOKEN', 'the release deploy', 'card-older');
    const newer2 = await asked(second, 'DEPLOY_TOKEN', 'the nightly deploy', 'card-newer');
    await decline(second, newer2.card);
    assert.match(second.missingIn('printf %s "$DEPLOY_TOKEN"', AGENT) ?? '', /waiting on card card-older for the release deploy/);
    // With both decided, the name waits on nothing.
    await decline(second, older2.card);
    assert.equal(second.missingIn('printf %s "$DEPLOY_TOKEN"', AGENT), undefined);
  });

  it('reports a later card as waiting after an earlier card\'s grant of the name ended', async () => {
    let now = NOW;
    const secrets = new SecretRequests(() => now);
    const first = await asked(secrets, 'DEPLOY_TOKEN', 'the release deploy', 'card-first');
    await secrets.receiveDetail(first.card, { card: 'card-first', version: 1, comment: '', savedAt: NOW, values: { DEPLOY_TOKEN: await sealValue(first.publicKey, 'a-deploy-token-not-real') } } as unknown as Answer);
    now += 2 * 60 * 60_000;
    assert.match(secrets.missingIn('printf %s "$DEPLOY_TOKEN"', AGENT) ?? '', /whose grant on card card-first ended/);
    // A new card asks for the same name; the ended grant is the older card's, so this one waits.
    const later = await asked(secrets, 'DEPLOY_TOKEN', 'the nightly deploy', 'card-later');
    assert.match(secrets.missingIn('printf %s "$DEPLOY_TOKEN"', AGENT) ?? '', /waiting on card card-later for the nightly deploy/);
    // The purpose in the grant's line is the answered card's own, even with a newer card waiting on the name.
    now = NOW;
    const line = (await secrets.receiveDetail(later.card, { card: 'card-later', version: 1, comment: '', savedAt: now, values: { DEPLOY_TOKEN: await sealValue(later.publicKey, 'another-deploy-token-not-real') } } as unknown as Answer)).text;
    assert.match(line, /The card asked for it for the nightly deploy/);
  });

  it('reports nothing waiting once an answer sends no value for the field', async () => {
    const secrets = new SecretRequests(() => NOW);
    const { card } = await asked(secrets, 'DEPLOY_TOKEN', 'the release deploy');
    await secrets.receiveDetail(card, { card: card.id, version: 1, comment: '', savedAt: NOW, values: {} } as unknown as Answer);
    assert.equal(secrets.missingIn('printf %s "$DEPLOY_TOKEN"', AGENT), undefined);
  });

  it('reports nothing waiting once the person declines the card', async () => {
    const secrets = new SecretRequests(() => NOW);
    const { card } = await asked(secrets, 'DEPLOY_TOKEN', 'the release deploy');
    await secrets.receiveDetail(card, { card: card.id, version: 1, comment: '', savedAt: NOW, values: { DEPLOY_TOKEN: { decline: true } } } as unknown as Answer);
    assert.equal(secrets.missingIn('deploy --token "$DEPLOY_TOKEN"', AGENT), undefined);
  });

  it('reads a reference the shell expands, and leaves text and names nobody asked for alone', async () => {
    const secrets = new SecretRequests(() => NOW);
    await asked(secrets, 'DEPLOY_TOKEN');
    assert.equal(secrets.missingIn("echo 'deploy --token \"$DEPLOY_TOKEN\"'", AGENT), undefined);
    assert.equal(secrets.missingIn('printf %s \\$DEPLOY_TOKEN', AGENT), undefined);
    assert.equal(secrets.missingIn('deploy --token "$OTHER_TOKEN"', AGENT), undefined);
    assert.equal(secrets.missingIn('deploy --token "$DEPLOY_TOKEN"', AGENT) === undefined, false);
    assert.equal(secrets.missingIn('deploy --token "${DEPLOY_TOKEN:?no token}"', AGENT) === undefined, false);
  });
});
