import { type Client, DiscordAPIError, RESTJSONErrorCodes } from 'discord.js';
import { button, container, type DisUIComponent, divider, text, ui } from 'disui';
import type { Question } from '../generated/prisma/client.ts';
import { logger } from '../logger.ts';
import { clip, field, header, message, quote } from '../ui/components.ts';
import type { FullReport } from './card.ts';
import { REMOVE_REASONS, STATUSES } from './status.ts';

/** Returns false when the person can't be reached, usually because their DMs are closed. */
export async function sendDM(client: Client, userID: string, component: DisUIComponent): Promise<boolean> {
  try {
    await client.users.send(userID, message(component));
    return true;
  } catch (error) {
    if (!(error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.CannotSendMessagesToThisUser)) {
      logger.warn({ error, userID }, 'Could not send a DM');
    }
    return false;
  }
}

const about = (report: FullReport, server: string) => `Bug #${report.number} in ${server}`;
const reminder = (report: FullReport) => text(quote(clip(report.description, 300)));

export function fixedDM(report: FullReport, server: string) {
  return ui(
    container(
      header('Your bug is fixed', about(report, server)),
      reminder(report),
      report.removeNote ? field('Note from staff', report.removeNote) : null,
      text('Thanks for taking the time to report it.'),
    ).color(STATUSES.FIXED.color),
  );
}

export function removedDM(report: FullReport, server: string) {
  const reason = report.removeReason ? REMOVE_REASONS[report.removeReason].message : undefined;
  return ui(
    container(
      header('Your bug report was closed', about(report, server)),
      reminder(report),
      reason ? text(reason) : null,
      report.removeNote ? divider() : null,
      report.removeNote ? field('Note from staff', report.removeNote) : null,
    ),
  );
}

/** Shown until they answer, then again with their answer and no button. */
export function questionDM(
  report: FullReport,
  server: string,
  { question, answer }: Pick<Question, 'question' | 'answer'>,
  replyID?: string,
) {
  return ui(
    container(
      header('We have a question about your bug report', about(report, server)),
      reminder(report),
      divider(),
      field('Question', question),
      answer ? field('Your answer', clip(answer, 1000)) : null,
      answer ? text('Thanks, staff can see your answer now.').size('sub') : null,
      replyID ? button('Reply', replyID).style('primary') : null,
    ).color(STATUSES.NEEDS_INFO.color),
  );
}
