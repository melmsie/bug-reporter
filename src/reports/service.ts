import {
  type Client,
  DiscordAPIError,
  HTTPError,
  type Message,
  RESTJSONErrorCodes,
  ThreadAutoArchiveDuration,
} from 'discord.js';
import { db } from '../db.ts';
import type { Prisma } from '../generated/prisma/client.ts';
import { logger } from '../logger.ts';
import { Problem } from '../problem.ts';
import { cardChannel, isPublic, isReady } from '../style.ts';
import { message } from '../ui/components.ts';
import { type FullReport, reportCard } from './card.ts';
import { download, fileLimit, filesOn, type Upload } from './files.ts';
import { FINISHED, OPEN } from './status.ts';

const include = { guild: true, files: true, questions: true } satisfies Prisma.ReportInclude;

export const findReport = (id: number): Promise<FullReport | null> => db.report.findUnique({ where: { id }, include });

export async function createReport(
  guildID: string,
  data: Pick<Prisma.ReportUncheckedCreateInput, 'userID' | 'username' | 'description' | 'steps' | 'frequency'>,
): Promise<FullReport> {
  const { id } = await db.$transaction(async tx => {
    // The update locks the server's row, so two reports can't get the same number.
    const { nextNumber } = await tx.guild.update({ where: { id: guildID }, data: { nextNumber: { increment: 1 } } });
    return tx.report.create({ data: { ...data, guildID, number: nextNumber - 1 } });
  });
  return (await findReport(id))!;
}

/** Changes a report unless it was already finished, so two people pressing buttons can't undo each other. */
export async function updateReport(id: number, data: Prisma.ReportUncheckedUpdateManyInput): Promise<FullReport> {
  const { count } = await db.report.updateMany({ where: { id, status: { notIn: FINISHED } }, data });
  if (!count) {
    throw new Problem('Someone already closed this report.');
  }
  return (await findReport(id))!;
}

export async function sendableChannel(client: Client, id: string | null) {
  const channel = id ? await client.channels.fetch(id).catch(() => null) : null;
  return channel?.isSendable() && !channel.isDMBased() ? channel : null;
}

async function fetchCard(client: Client, { channelID, messageID }: FullReport): Promise<Message | null> {
  const channel = messageID ? await sendableChannel(client, channelID) : null;
  try {
    // Discord's file links expire after about a day, so a cached message would lose the files.
    return (await channel?.messages.fetch({ message: messageID!, force: true })) ?? null;
  } catch (error) {
    if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMessage) {
      return null;
    }
    throw error;
  }
}

const cardMessage = (report: FullReport, uploads: Upload[], ping?: string[]) => ({
  ...message(reportCard({ ...report, files: uploads }), { ping }),
  files: uploads.flatMap(({ name, data }) => (data ? [{ name, attachment: data }] : [])),
});

async function saveCard({ id }: FullReport, channelID: string, messageID: string, files: Upload[]) {
  await db.report.update({
    where: { id },
    data: {
      channelID,
      messageID,
      files: { deleteMany: {}, create: files.map(({ name, kind }) => ({ name, kind })) },
    },
  });
  return (await findReport(id))!;
}

/**
 * Posts the card in a channel, brings its files along, then deletes the old card. Used for new reports,
 * finished reports, and replies, which move a card to the bottom of the channel so staff see it. A card
 * everyone can see also gets a thread.
 */
export async function moveCard(
  client: Client,
  report: FullReport,
  channelID: string | null,
  { uploads = [], ping }: { uploads?: Upload[]; ping?: string[] } = {},
): Promise<FullReport> {
  const channel = await sendableChannel(client, channelID);
  if (!channel) {
    throw new Problem('I can’t post in the channel this report belongs in. Check it in `/bugsettings`.');
  }

  const old = await fetchCard(client, report);
  const kinds = new Map(report.files.map(({ name, kind }) => [name, kind]));
  const attached = old ? filesOn(old).map(source => ({ ...source, kind: kinds.get(source.name) })) : [];
  const kept = await download(attached, fileLimit(channel.guild.premiumTier));
  // Files the report had that can't be brought along, such as when someone deleted the card by hand.
  const lost = report.files
    .filter(({ name }) => !kept.some(entry => entry.name === name))
    .map(({ name }): Upload => ({ name, kind: 'SKIPPED' }));
  let files = [...kept, ...lost, ...uploads];

  const sent = await channel.send(cardMessage(report, files, ping)).catch(error => {
    const status = error instanceof DiscordAPIError || error instanceof HTTPError ? error.status : 0;
    if (status !== 413) {
      throw error;
    }
    // Too big for Discord after all. The words matter more than the files.
    files = files.map(({ name }) => ({ name, kind: 'SKIPPED' }));
    return channel.send(cardMessage(report, files, ping));
  });

  const moved = await saveCard(report, channel.id, sent.id, files);
  if (isPublic(report.guild)) {
    await sent
      .startThread({ name: `Bug #${report.number}`, autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek })
      .catch(error => logger.warn({ err: error, report: report.id }, 'Could not start a thread'));
  }
  await old?.delete().catch(error => logger.warn({ err: error, report: report.id }, 'Could not delete the old card'));
  return moved;
}

/**
 * Deletes a post everyone can see, along with its thread. The report stays in the database. Returns false if
 * the thread is still there, which means the bot can't manage threads.
 */
export async function takeDown(client: Client, report: FullReport): Promise<boolean> {
  let threadGone = true;
  if (report.messageID) {
    try {
      // A thread started from a message has the same ID as the message.
      const thread = await client.channels.fetch(report.messageID);
      if (thread?.isThread()) {
        await thread.delete();
      }
    } catch (error) {
      threadGone = error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownChannel;
      if (!threadGone) {
        logger.warn({ err: error, report: report.id }, 'Could not delete a thread');
      }
    }
  }
  await (await fetchCard(client, report))?.delete();
  await db.report.update({ where: { id: report.id }, data: { channelID: null, messageID: null } });
  return threadGone;
}

/** What to change on a card that stays where it is. Cards from the old bot are rebuilt with their screenshot. */
export async function cardEdit(report: FullReport, current: Message) {
  if (!current.embeds.length) {
    return message(reportCard(report));
  }
  const files = await download(filesOn(current), fileLimit(current.guild?.premiumTier ?? 0));
  const saved = await saveCard(report, current.channelId, current.id, files);
  return { ...cardMessage(saved, files), content: null, embeds: [] };
}

const MONTH = 30 * 24 * 60 * 60 * 1000;

/**
 * Posts open reports that have no card, such as ones saved while Discord was down. Ones over a month old are
 * closed without a post or a DM, so old reports can't flood the channel.
 */
export async function postMissingCards(client: Client, guildID: string): Promise<number> {
  const guild = await db.guild.findUnique({ where: { id: guildID } });
  if (!guild || !isReady(guild)) {
    return 0;
  }
  const missing = { guildID, status: { in: OPEN }, messageID: null } satisfies Prisma.ReportWhereInput;
  const { count: closed } = await db.report.updateMany({
    where: { ...missing, createdAt: { lt: new Date(Date.now() - MONTH) } },
    data: { status: 'EXPIRED', closedAt: new Date() },
  });
  if (closed) {
    logger.info({ guild: guildID, closed }, 'Closed old reports that had no card');
  }
  const reports = await db.report.findMany({
    where: missing,
    include,
    orderBy: { number: 'asc' },
  });
  let posted = 0;
  for (const report of reports) {
    try {
      await moveCard(client, report, cardChannel(guild));
      posted++;
    } catch (error) {
      logger.error({ err: error, report: report.id }, 'Could not post a saved report');
    }
  }
  return posted;
}
