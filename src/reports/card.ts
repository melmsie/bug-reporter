import { button, container, divider, file, gallery, image, row, section, text, ui } from 'disui';
import type { File, Guild, Question, Report } from '../generated/prisma/client.ts';
import { isPublic } from '../style.ts';
import { clip, field, quote } from '../ui/components.ts';
import { FINISHED, FREQUENCIES, REMOVE_REASONS, STATUSES } from './status.ts';

export type FullReport = Report & { guild: Guild; files: Pick<File, 'name' | 'kind'>[]; questions: Question[] };

export type CardAction =
  'testing' | 'info' | 'devs' | 'notion' | 'solved' | 'undo' | 'fixed' | 'remove' | 'delete' | 'reward' | 'replies';

/** Discord allows 4,000 characters of text per message. The rest covers headings and names. */
const TEXT_BUDGET = 3500;

const timestamp = (date: Date) => `<t:${Math.floor(date.getTime() / 1000)}:R>`;

function exchange({ staffID, question, answer, answeredAt }: Question): string {
  const reply = answer ? quote(answer) : '-# No reply yet';
  return `**<@${staffID}> asked:** ${question}\n${reply}${answeredAt ? `\n-# ${timestamp(answeredAt)}` : ''}`;
}

/** The newest questions that fit, oldest first, and whether any had to be shortened or left out. */
export function fitExchanges(questions: Question[], budget: number) {
  const shown: string[] = [];
  let left = budget;
  for (const entry of questions.toSorted((a, b) => b.id - a.id)) {
    const content = exchange(entry);
    if (content.length > left) {
      if (!shown.length) {
        shown.push(clip(content, Math.max(left, 100)));
      }
      return { shown, shortened: true };
    }
    shown.unshift(content);
    left -= content.length;
  }
  return { shown, shortened: false };
}

function statusLine({ guild, status, staffID, removeReason, closedAt }: FullReport): string | null {
  const { label } = STATUSES[status];
  if (status === 'NEW') {
    return null;
  }
  if (isPublic(guild)) {
    return `**${label}**`;
  }
  if (status === 'NEEDS_INFO' || status === 'ANSWERED') {
    return `**${label}**${staffID ? `, asked by <@${staffID}>` : ''}`;
  }
  const reason = removeReason ? `: ${REMOVE_REASONS[removeReason].label}` : '';
  return `**${label}${reason}**${staffID ? ` by <@${staffID}>` : ''}${closedAt ? ` ${timestamp(closedAt)}` : ''}`;
}

function controls({ guild: { style }, id, status, rewarded }: FullReport, shortened: boolean) {
  const run = (action: CardAction) => `report:${action}:${id}`;
  if (style === 'ALPHA') {
    return [row(button('Remove bug', run('remove')).style('danger'))];
  }
  if (style === 'TESTING') {
    return [
      status === 'AWAITING_DEPLOY'
        ? row(button('Deployed', run('fixed')).style('success'), button('Regression', run('undo')).style('danger'))
        : row(button('Bug Fixed', run('solved')).style('success'), button('Remove', run('remove')).style('danger')),
    ];
  }

  const replies = shortened ? button('All replies', run('replies')).style('secondary') : null;

  if (FINISHED.includes(status)) {
    const reward = button(rewarded ? 'Rewarded' : 'Reward', run('reward'))
      .style('success')
      .disabled(rewarded);
    return [row(reward, replies)];
  }
  if (status === 'ON_NOTION') {
    return [
      row(
        button('Fixed', run('fixed')).style('success'),
        button('Undo', run('undo')).style('secondary'),
        button('Remove', run('remove')).style('danger'),
        replies,
      ),
    ];
  }
  return [
    row(
      button('Test', run('testing')).style('secondary'),
      button('Info', run('info')).style('secondary'),
      button('Devs', run('devs')).style('secondary'),
      replies,
    ),
    row(button('Put on Notion', run('notion')).style('primary'), button('Remove', run('remove')).style('danger')),
  ];
}

/** Only for reports everyone can see. In the other servers, the card is in a private staff channel. */
export const postLink = ({ guild, channelID, messageID }: FullReport): string | null =>
  isPublic(guild) && messageID ? `https://discord.com/channels/${guild.id}/${channelID}/${messageID}` : null;

/**
 * The post for a report. In a SUPPORT server it's what staff work from, and it moves to the logs channel once
 * the report is finished. In the others everyone sees it, so staff names and DMs with the reporter are left out.
 */
export function reportCard(report: FullReport) {
  const { status, files, removeNote } = report;
  const { color, icon, label } = STATUSES[status];
  const description = clip(report.description, 1500);
  const steps = clip(report.steps, 1000);
  const named = (kind: File['kind']) => files.filter(entry => entry.kind === kind).map(entry => entry.name);
  const [media, documents, skipped] = [named('MEDIA'), named('DOCUMENT'), named('SKIPPED')];
  const { shown, shortened } = fitExchanges(
    isPublic(report.guild) ? [] : report.questions,
    TEXT_BUDGET - description.length - steps.length - (removeNote?.length ?? 0),
  );
  const reporter = `<@${report.userID}>${report.username ? ` (${report.username})` : ''}`;

  return ui(
    container(
      section(
        [
          text(`Bug #${report.number}`).size('h3'),
          text(`Reported by ${reporter} ${timestamp(report.createdAt)}`).size('sub'),
          text(statusLine(report)),
        ],
        icon ? image(icon).alt(label) : null,
      ),
      removeNote ? text(quote(removeNote)) : null,
      divider(),
      field('What went wrong', description),
      steps ? field('What they were doing', steps) : null,
      report.frequency ? field('How often it happens', FREQUENCIES[report.frequency]) : null,
      media.length ? gallery(...media.map(name => image(`attachment://${name}`))) : null,
      ...documents.map(name => file(`attachment://${name}`)),
      skipped.length
        ? text(`Files that couldn’t be saved: ${skipped.map(name => `\`${name}\``).join(', ')}`).size('sub')
        : null,
      shown.length ? divider() : null,
      ...shown.map(content => text(content)),
      divider(),
      ...controls(report, shortened),
    ).color(color),
  );
}
