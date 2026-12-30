import { setTimeout as wait } from 'node:timers/promises';
import { escapeMarkdown, type NewsChannel, PermissionFlagsBits, type TextChannel } from 'discord.js';
import { container, text, ui } from 'disui';
import { db } from '../db.ts';
import { logger } from '../logger.ts';
import { Problem } from '../problem.ts';
import { sendDM } from '../reports/direct-messages.ts';
import { takeDown, updateReport } from '../reports/service.ts';
import { header, message } from '../ui/components.ts';
import { ALPHA, type Participation, type Plan } from './plan.ts';

const GOODBYE =
  'The testing period is over and you have been removed from the testing server. Thank you for your help!';
const REASON = 'The testing period is over';

const line = ({ id, username, bugs, feedback, questions }: Participation) =>
  `${escapeMarkdown(username)} (${id}) - bug reports: ${bugs} - feedback posts: ${feedback} - question posts: ${questions}`;

/** Splits lines into messages that fit Discord's 4,000 characters, with room for a heading. */
export function pages(lines: string[], max = 3800): string[] {
  const output: string[] = [];
  for (const entry of lines) {
    const last = output.at(-1);
    if (last !== undefined && last.length + entry.length < max) {
      output[output.length - 1] = `${last}\n${entry}`;
    } else {
      output.push(entry);
    }
  }
  return output;
}

async function postParticipation({ log, participation }: Plan) {
  const all = pages(participation.map(line));
  for (const [index, page] of all.entries()) {
    const title = all.length > 1 ? `Who took part (${index + 1} of ${all.length})` : 'Who took part';
    await log.send(message(ui(container(text(title).size('h3'), text(page)))));
  }
}

/** A copy with the same settings, permissions and place in the list. */
async function copy(channel: TextChannel | NewsChannel) {
  const { guild } = channel;
  const fresh = await guild.channels.create({
    name: channel.name,
    type: channel.type,
    topic: channel.topic ?? undefined,
    nsfw: channel.nsfw,
    parent: channel.parentId,
    permissionOverwrites: channel.permissionOverwrites.cache,
    position: channel.rawPosition,
    rateLimitPerUser: channel.rateLimitPerUser ?? undefined,
    defaultAutoArchiveDuration: channel.defaultAutoArchiveDuration ?? undefined,
    defaultThreadRateLimitPerUser: channel.defaultThreadRateLimitPerUser ?? undefined,
    reason: REASON,
  });
  if (fresh.rawPosition !== channel.rawPosition) {
    await guild.channels.setPositions([{ channel: fresh.id, position: channel.rawPosition }]);
  }
  // Join messages and Discord's own notices would stop, and Discord won't delete a channel it still needs.
  const uses = {
    ...(guild.systemChannelId === channel.id && { systemChannel: fresh.id }),
    ...(guild.rulesChannelId === channel.id && { rulesChannel: fresh.id }),
    ...(guild.publicUpdatesChannelId === channel.id && { publicUpdatesChannel: fresh.id }),
    ...(guild.safetyAlertsChannelId === channel.id && { safetyAlertsChannel: fresh.id }),
  };
  if (Object.keys(uses).length) {
    await guild.edit({ ...uses, reason: REASON });
  }
  return fresh;
}

/** Copies a channel before the old one goes, so a failure can't leave the server without it or with two. */
async function replace(channel: TextChannel | NewsChannel, retire: () => Promise<unknown>) {
  const fresh = await copy(channel);
  try {
    await retire();
  } catch (error) {
    await fresh.delete(REASON);
    throw error;
  }
}

/** Carries out a plan. One failed step doesn't stop the rest, and the log channel gets a list of what went wrong. */
export async function runReset(plan: Plan, startedBy: string): Promise<void> {
  const { server, log, changelog, archive, archiveName } = plan;
  try {
    await postParticipation(plan);
  } catch (error) {
    logger.error({ err: error }, 'Could not post who took part');
    throw new Problem(`I couldn’t post in <#${log.id}>, so I stopped before changing anything.`);
  }
  const now = new Date();
  await db.guild.upsert({
    where: { id: server.id },
    create: { id: server.id, lastResetAt: now },
    update: { lastResetAt: now },
  });

  const failures: string[] = [];
  /** Returns how many worked. */
  async function each<T>(items: T[], what: (item: T) => string, action: (item: T) => Promise<unknown>) {
    let done = 0;
    for (const item of items) {
      try {
        await action(item);
        done++;
      } catch (error) {
        logger.error({ err: error }, `Reset: could not ${what(item)}`);
        failures.push(`Couldn’t ${what(item)}`);
      }
    }
    return done;
  }

  const posts = await each(
    [...plan.feedback.posts, ...plan.questions.posts],
    post => `delete the post “${escapeMarkdown(post.name)}”`,
    post => post.delete(REASON),
  );
  const bugs = await each(
    plan.openBugs,
    id => `remove the bug report with ID ${id}`,
    async id => {
      const closed = await updateReport(id, {
        status: 'REMOVED',
        removeNote: 'The testing period ended.',
        staffID: startedBy,
        closedAt: now,
      });
      await takeDown(server.client, closed);
    },
  );
  const remade = await each(
    plan.remake,
    ({ name }) => `remake #${name}`,
    async channel => {
      await replace(channel, () => channel.delete(REASON));
    },
  );
  const archived = await each(
    archiveName ? [archiveName] : [],
    () => `archive #${changelog.name}`,
    async name => {
      await replace(changelog, () =>
        changelog.edit({
          name,
          parent: archive.id,
          lockPermissions: false,
          permissionOverwrites: [{ id: server.id, deny: [PermissionFlagsBits.ViewChannel] }],
          reason: REASON,
        }),
      );
    },
  );

  let untold = 0;
  const kicked = await each(
    plan.kick,
    ({ user }) => `kick ${escapeMarkdown(user.username)} (${user.id})`,
    async member => {
      // They can't get a DM from the bot once they've left.
      if (!(await sendDM(server.client, member.id, ui(container(text(GOODBYE)))))) {
        untold++;
      }
      await member.kick(REASON);
      await wait(ALPHA.pause);
    },
  );
  failures.push(
    ...plan.cannotKick.map(
      ({ user }) => `Couldn’t kick ${escapeMarkdown(user.username)} (${user.id}), because their role isn’t below mine`,
    ),
  );

  const summary = [
    `- Deleted ${posts} forum posts and ${bugs} open bugs`,
    `- Remade ${remade} channels`,
    archived ? `- Archived the changelog as <#${changelog.id}>` : null,
    `- Kicked ${kicked} people${untold ? `. ${untold} of them had DMs closed, so they didn’t get the message` : ''}`,
  ];
  const [first = '', ...more] = pages(
    failures.map(failure => `- ${failure}`),
    3000,
  );
  await log.send(
    message(
      ui(
        container(
          header(failures.length ? 'Reset finished with problems' : 'Reset finished', `Started by <@${startedBy}>`),
          text(...summary),
          first ? text(text('What went wrong').bold(), first) : null,
        ),
      ),
    ),
  );
  for (const page of more) {
    await log.send(message(ui(container(text(page)))));
  }
}
