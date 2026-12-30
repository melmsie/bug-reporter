import type { Frequency, RemoveReason, Status } from '../generated/prisma/client.ts';

type StatusDetails = { label: string; color?: number; icon?: string };

const emoji = (id: string) => `https://cdn.discordapp.com/emojis/${id}.webp?size=96`;

export const STATUSES: Record<Status, StatusDetails> = {
  NEW: { label: 'New' },
  TESTING: { label: 'Needs testing', color: 0xf3cf63, icon: emoji('955847572059193344') },
  NEEDS_INFO: { label: 'Waiting for a reply', color: 0xdfccba, icon: emoji('958138188235411548') },
  ANSWERED: { label: 'Reporter replied', color: 0x5865f2, icon: emoji('958138188235411548') },
  WITH_DEVS: { label: 'Passed to devs', color: 0x3264cd, icon: emoji('605899743645794306') },
  ON_NOTION: { label: 'Added to Notion', color: 0x4acc85, icon: emoji('575412409737543694') },
  AWAITING_DEPLOY: {
    label: 'Fixed, waiting to be deployed',
    color: 0x4acc85,
    icon: emoji('575412409737543694'),
  },
  FIXED: { label: 'Fixed', color: 0x4acc85, icon: emoji('575412409737543694') },
  REMOVED: { label: 'Removed', color: 0xed4245 },
  EXPIRED: { label: 'Closed for age' },
};

/** These reports are closed, so nothing but the reward can change. */
export const FINISHED: Status[] = ['FIXED', 'REMOVED'];
/** These need a card for staff to work from. */
export const OPEN: Status[] = ['NEW', 'TESTING', 'NEEDS_INFO', 'ANSWERED', 'WITH_DEVS', 'ON_NOTION', 'AWAITING_DEPLOY'];

export const FREQUENCIES: Record<Frequency, string> = {
  ALWAYS: 'Every time',
  SOMETIMES: 'Sometimes',
  ONCE: 'Only once',
  UNSURE: 'Not sure',
};

/** `message` is what the reporter reads. Spam has none because spammers are never told. */
export const REMOVE_REASONS: Record<RemoveReason, { label: string; message?: string }> = {
  DUPLICATE: {
    label: 'Already reported',
    message: 'Someone already reported this bug, so we closed this copy. The bug itself is still on our list.',
  },
  NOT_A_BUG: {
    label: 'Not a bug',
    message: 'This is working the way it’s meant to, so we closed the report.',
  },
  CANT_REPRODUCE: {
    label: 'Can’t reproduce',
    message:
      'We tried, but we couldn’t make this happen ourselves. If you see it again, send a new report with a screenshot or video.',
  },
  NOT_ENOUGH_DETAIL: {
    label: 'Not enough detail',
    message:
      'We couldn’t work out what went wrong from this report. If you see it again, send a new one and tell us what you were doing right before it happened.',
  },
  SPAM: { label: 'Spam or joke' },
};
