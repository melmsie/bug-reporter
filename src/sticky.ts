import { type Client, DiscordAPIError, type Message, RESTJSONErrorCodes } from 'discord.js';
import { db } from './db.ts';
import { logger } from './logger.ts';
import { ReportForm } from './reports/form.ts';
import { sendableChannel } from './reports/service.ts';
import { isReady } from './style.ts';
import { message } from './ui/components.ts';

/** Each server's report button channel, so messages in other channels don't need a database lookup. */
const channels = new Map<string, string>();
const queues = new Map<string, Promise<void>>();

async function removeOld(client: Client, channelID: string, messageID: string) {
  try {
    const channel = await client.channels.fetch(channelID);
    if (channel?.isTextBased()) {
      await channel.messages.delete(messageID);
    }
  } catch (error) {
    const gone: unknown[] = [RESTJSONErrorCodes.UnknownMessage, RESTJSONErrorCodes.UnknownChannel];
    if (!(error instanceof DiscordAPIError && gone.includes(error.code))) {
      logger.warn({ err: error, channel: channelID }, 'Could not delete the old sticky message');
    }
  }
}

async function place(client: Client, guildID: string, edit: boolean) {
  const guild = await db.guild.findUnique({ where: { id: guildID } });
  if (!guild) {
    return;
  }
  const { stickyChannelID, stickyMessageID } = guild;
  // The button can't do anything until reports have somewhere to go.
  const target = isReady(guild) ? guild.buttonChannelID : null;
  let sent: Message | null = null;

  if (target) {
    channels.set(guildID, target);
    const channel = await sendableChannel(client, target);
    if (!channel) {
      logger.warn({ guild: guildID, channel: target }, 'Can’t post the sticky message in the report button channel');
      return;
    }
    const content = message(ReportForm.render({ mode: 'sticky', style: guild.style }));
    const last = (await channel.messages.fetch({ limit: 1 })).first();
    if (last && last.id === stickyMessageID) {
      if (edit) {
        await last.edit(content);
      }
      return;
    }
    sent = await channel.send(content);
  } else {
    channels.delete(guildID);
  }

  await db.guild.update({
    where: { id: guildID },
    data: { stickyChannelID: sent?.channelId ?? null, stickyMessageID: sent?.id ?? null },
  });
  // Deleted last, so a failed post leaves the previous button in place.
  if (stickyChannelID && stickyMessageID) {
    await removeOld(client, stickyChannelID, stickyMessageID);
  }
}

/**
 * Makes the sticky message match the settings and puts it at the bottom of its channel. Runs one at a
 * time per server, so several messages at once can't leave two stickies. `edit` also updates its wording.
 */
export function refreshSticky(client: Client, guildID: string, { edit = false } = {}): Promise<void> {
  const next = (queues.get(guildID) ?? Promise.resolve())
    .then(() => place(client, guildID, edit))
    .catch(error => logger.error({ err: error, guild: guildID }, 'Could not update the sticky message'));
  queues.set(guildID, next);
  return next;
}

/**
 * Other bots are ignored so two bots with sticky messages can't keep pushing each other down. This bot's own
 * messages count, since some servers have the reports in the same channel.
 */
export async function keepStickyLast({ author, channelId, client, guildId }: Message): Promise<void> {
  if (guildId && (!author.bot || author.id === client.user.id) && channels.get(guildId) === channelId) {
    await refreshSticky(client, guildId);
  }
}
