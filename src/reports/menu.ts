import type {
  MessageComponentInteraction,
  ModalMessageModalSubmitInteraction,
  ModalSubmitInteraction,
} from 'discord.js';
import {
  button,
  checkbox,
  container,
  type DisUIComponent,
  input,
  label,
  radioGroup,
  resolveDisUIModal,
  text,
  ui,
} from 'disui';
import { isStaff } from '../access.ts';
import { db } from '../db.ts';
import type { Prisma, RemoveReason, Status } from '../generated/prisma/client.ts';
import { Problem } from '../problem.ts';
import { isPublic } from '../style.ts';
import { info, message } from '../ui/components.ts';
import { menu } from '../ui/menu.ts';
import { type FullReport, fitExchanges } from './card.ts';
import { fixedDM, questionDM, removedDM, sendDM } from './direct-messages.ts';
import { ReplyMenu } from './reply.ts';
import { cardEdit, findReport, moveCard, takeDown, updateReport } from './service.ts';
import { FINISHED, REMOVE_REASONS } from './status.ts';

type CardInteraction = MessageComponentInteraction | ModalMessageModalSubmitInteraction;

const isOwnAlphaBug = ({ guild, userID }: FullReport, person: string) => guild.style === 'ALPHA' && userID === person;

/** Loads the report and makes sure the person is allowed to work on it. `owner` also lets alpha testers in on their own. */
function staff<T extends MessageComponentInteraction | ModalSubmitInteraction>(
  handler: (
    interaction: T extends ModalSubmitInteraction ? ModalMessageModalSubmitInteraction : T,
    report: FullReport,
  ) => Promise<unknown>,
  { owner = false } = {},
) {
  return async (interaction: T, id: string) => {
    const report = await findReport(Number(id));
    if (!report || report.guildID !== interaction.guildId) {
      throw new Problem('I couldn’t find that report.');
    }
    if (!isStaff(interaction, report.guild) && !(owner && isOwnAlphaBug(report, interaction.user.id))) {
      throw new Problem(
        report.guild.style === 'ALPHA'
          ? 'Only developers and the person who reported this bug can remove it.'
          : 'Only staff can use these buttons.',
      );
    }
    await handler(interaction as never, report);
  };
}

const serverName = (interaction: CardInteraction) => interaction.guild?.name ?? 'this server';

async function redraw(interaction: CardInteraction, report: FullReport) {
  await interaction.editReply(await cardEdit(report, interaction.message));
}

const setStatus = (status: Status) =>
  staff<MessageComponentInteraction>(async (interaction, report) => {
    await interaction.deferUpdate();
    await redraw(interaction, await updateReport(report.id, { status, staffID: interaction.user.id, closedAt: null }));
  });

type Changes = Pick<Prisma.ReportUncheckedUpdateManyInput, 'removeReason' | 'removeNote'> & { status: Status };

/** Closes the report, then moves its card to the logs channel, or deletes it in servers without one. */
async function close(interaction: CardInteraction, report: FullReport, changes: Changes) {
  const { guild } = report;
  if (!isPublic(guild) && !guild.logsChannelID) {
    throw new Problem('Pick a staff logs channel in `/bugsettings` first.');
  }
  const closed = await updateReport(report.id, { ...changes, staffID: interaction.user.id, closedAt: new Date() });
  try {
    if (!isPublic(guild)) {
      await moveCard(interaction.client, closed, guild.logsChannelID);
      return { closed, notice: null };
    }
    const threadGone = await takeDown(interaction.client, closed);
    return { closed, notice: threadGone ? null : 'I couldn’t delete its thread. I need Manage Threads for that.' };
  } catch (error) {
    const { status, staffID, closedAt, removeReason, removeNote } = report;
    await db.report.update({ where: { id: report.id }, data: { status, staffID, closedAt, removeReason, removeNote } });
    throw error;
  }
}

/** Closes the report and DMs the reporter if there's something to send. */
async function finish(
  interaction: CardInteraction,
  report: FullReport,
  changes: Changes,
  dm: ((report: FullReport, server: string) => DisUIComponent) | null,
) {
  await interaction.deferUpdate();
  const { closed, notice } = await close(interaction, report, changes);
  const outcome = `Bug #${report.number} was ${changes.status === 'FIXED' ? 'marked as fixed' : 'removed'}.`;
  // Nobody expects a DM in testing servers, so there's nothing to say about it.
  if (report.guild.style === 'TESTING') {
    await interaction.followUp(message(info([outcome, notice].filter(Boolean).join(' '))));
    return;
  }

  const told = dm && (await sendDM(interaction.client, report.userID, dm(closed, serverName(interaction))));
  const delivery = !dm
    ? 'The reporter wasn’t notified.'
    : told
      ? 'The reporter got a DM.'
      : 'I couldn’t DM the reporter. Their DMs are probably closed.';
  await interaction.followUp(message(info([outcome, delivery, notice].filter(Boolean).join(' '))));
}

export const ReportMenu = menu('report')
  .on('testing', setStatus('TESTING'))
  .on('devs', setStatus('WITH_DEVS'))
  .on('notion', setStatus('ON_NOTION'))
  .on('solved', setStatus('AWAITING_DEPLOY'))
  .on('undo', setStatus('NEW'))
  .on(
    'info',
    staff<MessageComponentInteraction>(async (interaction, report) => {
      const { data } = resolveDisUIModal(
        `report:info:${report.id}`,
        `Ask about bug #${report.number}`,
        label('What do you need to know?', input('question').style('paragraph').required().max(500)).description(
          'I’ll DM this to the reporter. Their answer will show up on the report.',
        ),
      );
      await interaction.showModal(data);
    }),
  )
  .form(
    'info',
    staff<ModalSubmitInteraction>(async (interaction, report) => {
      await interaction.deferUpdate();
      if (FINISHED.includes(report.status)) {
        throw new Problem('Someone already closed this report.');
      }
      const question = interaction.fields.getTextInputValue('question').trim();
      if (!question) {
        throw new Problem('Type a question for the reporter.');
      }

      const staffID = interaction.user.id;
      const entry = await db.question.create({ data: { reportID: report.id, staffID, question } });
      const dm = questionDM(report, serverName(interaction), entry, ReplyMenu.run('reply', entry.id));
      if (!(await sendDM(interaction.client, report.userID, dm))) {
        await db.question.delete({ where: { id: entry.id } });
        throw new Problem(
          `I couldn’t DM <@${report.userID}>. Their DMs are probably closed, so you’ll need to ask them.`,
        );
      }
      await redraw(interaction, await updateReport(report.id, { status: 'NEEDS_INFO', staffID, closedAt: null }));
    }),
  )
  .on(
    'fixed',
    staff<MessageComponentInteraction>((interaction, report) =>
      finish(interaction, report, { status: 'FIXED' }, fixedDM),
    ),
  )
  .on(
    'remove',
    staff<MessageComponentInteraction>(
      async (interaction, report) => {
        const { style } = report.guild;
        if (FINISHED.includes(report.status)) {
          throw new Problem('Someone already closed this report.');
        }
        if (style === 'TESTING' || isOwnAlphaBug(report, interaction.user.id)) {
          await interaction.reply(
            message(
              ui(
                container(
                  text(`Remove bug #${report.number}? This deletes the post and its thread.`),
                  button('Remove bug', `report:delete:${report.id}`).style('danger'),
                ),
              ).ephemeral(),
            ),
          );
          return;
        }

        const reasons = Object.entries(REMOVE_REASONS).map(([value, reason]) => ({ value, label: reason.label }));
        const { data } = resolveDisUIModal(
          `report:remove:${report.id}`,
          `Remove bug #${report.number}`,
          label(
            'Why are you removing it?',
            radioGroup('reason')
              // The other servers have a button for this.
              .addOptions(style === 'ALPHA' ? [{ value: 'FIXED', label: 'It’s fixed' }, ...reasons] : reasons)
              .required(),
          ),
          label('Add a note', input('note').style('paragraph').required(false).max(500)).description(
            'Optional. The reporter sees it in their DM, and it’s saved with the report.',
          ),
          label('Don’t notify', checkbox('quiet')).description(
            'Remove it without sending the reporter a DM. Spam never sends one.',
          ),
        );
        await interaction.showModal(data);
      },
      { owner: true },
    ),
  )
  .form(
    'remove',
    staff<ModalSubmitInteraction>(async (interaction, report) => {
      const reason = interaction.fields.getRadioGroup('reason', true) as RemoveReason | 'FIXED';
      const removeNote = interaction.fields.getTextInputValue('note').trim() || null;
      const quiet = interaction.fields.getCheckbox('quiet');
      if (reason === 'FIXED') {
        await finish(interaction, report, { status: 'FIXED', removeNote }, quiet ? null : fixedDM);
        return;
      }
      const silent = quiet || !REMOVE_REASONS[reason].message;
      await finish(
        interaction,
        report,
        { status: 'REMOVED', removeReason: reason, removeNote },
        silent ? null : removedDM,
      );
    }),
  )
  // The confirmation from `remove`. Its message is private, so it's updated instead of the card.
  .on(
    'delete',
    staff<MessageComponentInteraction>(
      async (interaction, report) => {
        await interaction.deferUpdate();
        const { notice } = await close(interaction, report, { status: 'REMOVED' });
        const outcome = `Bug #${report.number} was removed.`;
        await interaction.editReply(message(ui(container(text([outcome, notice].filter(Boolean).join(' '))))));
      },
      { owner: true },
    ),
  )
  .on(
    'reward',
    staff<MessageComponentInteraction>(async (interaction, report) => {
      await interaction.deferUpdate();
      await db.report.update({ where: { id: report.id }, data: { rewarded: true } });
      await redraw(interaction, { ...report, rewarded: true });
    }),
  )
  .on(
    'replies',
    staff<MessageComponentInteraction>(async (interaction, report) => {
      await interaction.reply(message(info(fitExchanges(report.questions, 3800).shown.join('\n\n'))));
    }),
  );
