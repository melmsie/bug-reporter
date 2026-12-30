import type { Status, Style } from './generated/prisma/client.ts';

/** A row from the old bot's `Post` table. */
export interface OldPost {
  id: number;
  userID: string;
  description: string;
  steps: string | null;
  messageID: string | null;
  removed: boolean;
  solved: boolean;
  /** Only the support server's database has this. */
  reward?: boolean;
  timestamp: Date;
}

/** What the old bot left on Discord for a report. */
export interface Card {
  /** Whether this bot posted it, so it can still edit it. */
  mine: boolean;
  tag: string | null;
}

const TAGS: [string, Status][] = [
  ['NEEDS TESTED', 'TESTING'],
  ['SENT A DM', 'NEEDS_INFO'],
  ['PASSED TO DEVS', 'WITH_DEVS'],
  ['Reported on notion', 'ON_NOTION'],
];

export function convert(post: OldPost, cards: Map<string, Card>, channelID: string, cutoff: Date, style: Style) {
  const posted = !!post.messageID && post.messageID !== 'n/a';
  const card = posted ? cards.get(post.messageID as string) : undefined;

  let status: Status;
  if (post.removed) {
    status = post.solved ? 'FIXED' : 'REMOVED';
  } else if (posted && !card) {
    // Someone deleted the card by hand, which was another way to remove a report.
    status = 'REMOVED';
  } else if (post.solved) {
    // Both bots saved this the same way, but it meant something different in each server.
    status = style === 'TESTING' ? 'AWAITING_DEPLOY' : 'ON_NOTION';
  } else {
    status = TAGS.find(([tag]) => card?.tag?.startsWith(tag))?.[1] ?? 'NEW';
    if (status === 'NEW' && post.timestamp < cutoff) {
      status = 'EXPIRED';
    }
  }

  return {
    number: post.id,
    userID: post.userID,
    description: post.description,
    steps: post.steps ?? '',
    status,
    rewarded: post.reward ?? false,
    createdAt: post.timestamp,
    // Cards by the other bot account can't be edited, so this bot posts its own.
    channelID: card?.mine ? channelID : null,
    messageID: card?.mine ? post.messageID : null,
  };
}
