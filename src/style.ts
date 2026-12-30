import type { Guild, Style } from './generated/prisma/client.ts';

/** How reports work in a server. The names and descriptions are for the `/bugsettings` menu. */
export const STYLES: Record<Style, { label: string; description: string }> = {
  SUPPORT: {
    label: 'Support',
    description: 'Private staff channel with every button, and a logs channel',
  },
  TESTING: {
    label: 'Testing',
    description: 'Public bugs with threads. Staff mark them fixed, then deployed',
  },
  ALPHA: {
    label: 'Alpha testing',
    description: 'Public bugs with threads and just a Remove bug button',
  },
};

/** In these servers, everyone sees the reports in the same channel as the report button, with a thread on each. */
export const isPublic = ({ style }: Pick<Guild, 'style'>) => style !== 'SUPPORT';

/** Where open reports are posted. */
export const cardChannel = (guild: Guild) => (isPublic(guild) ? guild.buttonChannelID : guild.reportsChannelID);

/** Whether the channels this server's style needs are picked. */
export const isReady = (guild: Guild) => !!cardChannel(guild) && (isPublic(guild) || !!guild.logsChannelID);
