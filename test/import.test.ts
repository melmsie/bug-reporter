import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Style } from '../src/generated/prisma/client.ts';
import { type Card, convert, type OldPost } from '../src/import.ts';

const cutoff = new Date('2026-06-30');
const recent = new Date('2026-12-01');
const stale = new Date('2025-01-01');
const post = (changes: Partial<OldPost>): OldPost => ({
  id: 12,
  userID: '1',
  description: 'd',
  steps: null,
  messageID: 'm',
  removed: false,
  solved: false,
  timestamp: recent,
  ...changes,
});
const mine = (tag: string | null = null) => new Map<string, Card>([['m', { mine: true, tag }]]);
const run = (changes: Partial<OldPost>, cards = mine(), style: Style = 'SUPPORT') =>
  convert(post(changes), cards, 'channel', cutoff, style);

test('keeps the number, reward and card', () => {
  const { number, rewarded, channelID, messageID, steps } = run({ reward: true });
  assert.deepEqual([number, rewarded, channelID, messageID, steps], [12, true, 'channel', 'm', '']);
});

test('works out the status from the database and the message', () => {
  assert.equal(run({}).status, 'NEW');
  assert.equal(run({ solved: true, removed: true }).status, 'FIXED');
  assert.equal(run({ removed: true }).status, 'REMOVED');
  assert.equal(run({ solved: true, timestamp: stale }).status, 'ON_NOTION');
  assert.equal(run({ solved: true, timestamp: stale }, mine(), 'TESTING').status, 'AWAITING_DEPLOY');
  assert.equal(run({}, mine('PASSED TO DEVS someone')).status, 'WITH_DEVS');
  assert.equal(run({}, mine('SENT A DM someone')).status, 'NEEDS_INFO');
  assert.equal(run({}, mine('NEEDS TESTED someone')).status, 'TESTING');
});

test('only closes old reports that staff never touched', () => {
  assert.equal(run({ timestamp: stale }).status, 'EXPIRED');
  assert.equal(run({ timestamp: stale }, mine('PASSED TO DEVS someone')).status, 'WITH_DEVS');
});

test('reports without a usable card', () => {
  assert.equal(run({}, new Map()).status, 'REMOVED', 'the card was deleted by hand');
  const neverPosted = run({ messageID: 'n/a' }, new Map());
  assert.deepEqual([neverPosted.status, neverPosted.messageID], ['NEW', null]);
  const otherBot = run({}, new Map([['m', { mine: false, tag: null }]]));
  assert.deepEqual([otherBot.status, otherBot.messageID], ['NEW', null]);
});
