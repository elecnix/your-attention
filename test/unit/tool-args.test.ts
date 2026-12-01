// A tool call whose JSON the caller mangled: one argument arrives as the text of a list, with the rest of the call
// swallowed into it. The inbox is right to refuse such a call; the tool layer says what it sees, so the caller can fix
// it in one read instead of posting the same broken call again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { cardTools } from '../../src/integrations/tools.ts';
import { argProblem } from '../../src/integrations/tool-args.ts';

/** The call that was refused six times with `400 title is required`: its name and address are masked, and its options
 * string is the one that arrived, character for character. */
const mangled = JSON.parse(fs.readFileSync(new URL('../fixtures/card-post-mangled.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const post = cardTools.find((t) => t.name === 'card_post')!;
const guidance = cardTools.find((t) => t.name === 'card_guidance')!;

/** The combined shape that posts: a widget body, six options, tags, and the card it follows. */
const combined = (): Record<string, unknown> => ({
  title: 'Request review on the dashboard?',
  text: 'The dashboard is ready.',
  body: 'root = Card([req])\nreq = widget review-request {"message": "Adds a dashboard."}',
  options: [
    { label: 'Request review', description: 'This agent asks for a review.', recommended: true },
    { label: 'Already asked', description: 'This agent keeps watching.' },
    { label: 'Merged', description: 'This agent withdraws the card.' },
    { label: 'Merged with a reservation', description: 'The comment records it.' },
    { label: 'Needs work', description: 'The comment names the change.' },
    { label: 'Waiting', description: 'The card stays open.' },
  ],
  tags: { repo: 'acme/api', priority: 'P3' },
  follows: '0123456789abcdef',
});

describe('a tool call the caller mangled', () => {
  it('names the string that should have been a list, and what the string swallowed', () => {
    const problem = argProblem(post, mangled);
    assert.match(problem ?? '', /options must be a list of objects, and it arrived as a string of 1072 characters/);
    assert.match(problem ?? '', /continues into what look like other arguments of this tool, priority and tags/);
    assert.match(problem ?? '', /stops after the name tags, with no value/);
    assert.match(problem ?? '', /Nothing was posted/);
  });

  it('names the title that did not arrive, and the keys that did', () => {
    assert.match(argProblem(post, mangled) ?? '', /title is missing, and the call carried body, follows, from and options/);
  });

  it('names every key a call carries when the required ones are all absent', () => {
    assert.match(argProblem(post, {}) ?? '', /title is missing, and the call carried no arguments/);
  });

  it('says nothing about the combined shape that works', () => {
    assert.equal(argProblem(post, combined()), undefined);
  });

  it('accepts what the handler converts without losing it: a number as digits, a number where text goes', () => {
    assert.equal(argProblem(post, { title: 'Rate it', rating: '3', expires_in_minutes: '5' }), undefined);
    assert.equal(argProblem(post, { title: 42, text: 'A card.' }), undefined);
    assert.equal(argProblem(post, { title: 'Pick', multiple: true, options: ['Yes', 'No'] }), undefined);
    assert.equal(argProblem(cardTools.find((t) => t.name === 'card_patch')!, { card_id: 'c1', pullRequests: [{ owner: 'acme', repo: 'api', number: 1 }] }), undefined);
  });

  it('refuses a boolean that arrived as text, which the handler would read as absent', () => {
    assert.match(argProblem(post, { title: 'Pick', multiple: 'true' }) ?? '', /multiple must be true or false, and it arrived as a string of 4 characters/);
  });

  it('says a string that is JSON for the list it should have been is sent as the value itself', () => {
    const options = JSON.stringify([{ label: 'Yes' }, { label: 'No' }]);
    assert.match(argProblem(post, { title: 'Pick', options }) ?? '', /options must be a list of objects, and it arrived as a string of \d+ characters\. The string is JSON for that list: send it as the list itself, not as text inside a string\./);
  });

  it('says a string that is not JSON at all does not parse', () => {
    assert.match(argProblem(post, { title: 'Pick', options: 'Yes, No' }) ?? '', /options must be a list of objects, and it arrived as a string of 7 characters\. It does not parse as JSON: it begins "Yes, No"\./);
  });

  it('takes one pull request object, and a date the handler reads, as the schemas declare them', () => {
    const patch = cardTools.find((t) => t.name === 'card_patch')!;
    assert.equal(argProblem(patch, { card_id: 'c1', pullRequests: { owner: 'acme', repo: 'api', number: 1 } }), undefined);
    const search = cardTools.find((t) => t.name === 'card_search')!;
    assert.equal(argProblem(search, { since: '2026-01-01', before: 1767225600000 }), undefined);
  });

  it('calls a closed list whose content JSON refuses closed, not unclosed', () => {
    for (const options of ['[1,2,]', '[1 2]']) {
      const said = argProblem(post, { title: 'Pick', options }) ?? '';
      assert.match(said, /The list is closed, and it does not parse as JSON/);
      assert.doesNotMatch(said, /not complete JSON/);
    }
  });

  it('says the brackets do not pair when the closer is the wrong one', () => {
    const said = argProblem(post, { title: 'Pick', options: '[1}' }) ?? '';
    assert.match(said, /Its brackets do not pair: a \} closes the list that a \[ opened\./);
    assert.doesNotMatch(said, /is closed/);
  });

  it('still calls a list that never closes unclosed', () => {
    assert.match(argProblem(post, { title: 'Pick', options: '[{"a": 1}' }) ?? '', /It is not complete JSON: it stops before the list is closed\./);
  });

  it('does not call a bracketed run that JSON refuses a JSON list', () => {
    assert.match(argProblem(post, { title: 'Pick', options: '[{label: Yes}], "priority": "P3"' }) ?? '', /It begins with a list that does not parse as JSON, and then goes on past it\./);
  });

  it('reports a required argument that arrived as null, which the inbox would refuse alone', () => {
    assert.match(argProblem(post, { title: null, text: 'A card.' }) ?? '', /title must be a string, and it arrived as null/);
    // An optional field sent as null is the caller saying it has none, as pullRequests declares for itself.
    assert.equal(argProblem(post, { title: 'Pick', text: null, pullRequests: null }), undefined);
  });

  it('reports a name the object inherits, which is not an argument of the tool', () => {
    assert.match(argProblem(post, { title: 'Pick', constructor: 5 }) ?? '', /card_post does not take constructor\./);
    assert.match(argProblem(post, { title: 'Pick', toString: 5 }) ?? '', /card_post does not take toString\./);
  });

  it('keeps the sentence for an argument the tool does not take', () => {
    assert.match(argProblem(guidance, { text: 'x' }) ?? '', /card_guidance does not take text\. It takes edits, replace_all_with, propose, message\./);
  });

  it('names an argument that is not a list at all, and one list that should be an object', () => {
    assert.match(argProblem(post, { title: 'Pick', options: { label: 'Yes' } }) ?? '', /options must be a list of objects, and it arrived as an object/);
    assert.match(argProblem(post, { title: 'Pick', tags: ['repo=acme/api'] }) ?? '', /tags must be an object, and it arrived as a list of 1 item/);
  });
});
