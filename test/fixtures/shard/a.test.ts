// One file of the directory a shard expands, so a runner test can shard a folder without running the whole tier.
import assert from 'node:assert/strict';
import { it } from 'node:test';

it('runs the first file of the shard folder', () => { assert.equal(1, 1); });
