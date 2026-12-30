import type { BaseInteraction } from 'discord.js';
import { input, label, resolveDisUIModal, text } from 'disui';
import { db } from '../db.ts';
import { logger } from '../logger.ts';
import { Problem } from '../problem.ts';
import { isPublic } from '../style.ts';
import { clip, fileUpload, message, quote } from '../ui/components.ts';
import { menu } from '../ui/menu.ts';
import { questionDM } from './direct-messages.ts';
import { download, FILE_TYPES, fileLimit, MAX_FILES } from './files.ts';
import { findReport, moveCard, updateReport } from './service.ts';
import { FINISHED } from './status.ts';

async function load(interaction: BaseInteraction, id: string) {
  const question = await db.question.findUnique({ where: { id: Number(id) } });
  const report = question && (await findReport(question.reportID));
  if (!report || report.userID !== interaction.user.id) {
    throw new Problem('I couldn’t find that question.');
  }
  if (question.answer) {
    throw new Problem('You already answered this one. Thanks!');
  }
  if (FINISHED.includes(report.status)) {
    throw new Problem('This report is already closed, so staff don’t need an answer anymore. Thanks!');
  }
  return { question, report, room: MAX_FILES - report.files.filter(({ kind }) => kind !== 'SKIPPED').length };
}

/** The Reply button on a question the bot sent by DM. */
export const ReplyMenu = menu('dm')
  .on('reply', async (interaction, id) => {
    const { question, report, room } = await load(interaction, id!);
    const { data } = resolveDisUIModal(
      `dm:reply:${id}`,
      `Reply about bug #${report.number}`,
      text(quote(question.question)),
      label('Your answer', input('answer').style('paragraph').required().max(1000)),
      room > 0
        ? label(
            'Screenshots, videos or log files',
            fileUpload('files', { min_values: 0, max_values: room, required: false, file_types: FILE_TYPES }),
          ).description('Optional')
        : null,
    );
    await interaction.showModal(data);
  })
  .form('reply', async (interaction, id) => {
    if (!interaction.isFromMessage()) {
      return;
    }
    await interaction.deferUpdate();
    const { question, report, room } = await load(interaction, id!);
    const answer = interaction.fields.getTextInputValue('answer').trim();
    if (!answer) {
      throw new Problem('Type an answer first.');
    }

    // Only the first answer counts if they send the form twice.
    const { count } = await db.question.updateMany({
      where: { id: question.id, answer: null },
      data: { answer, answeredAt: new Date() },
    });
    if (!count) {
      return;
    }

    const server = interaction.client.guilds.cache.get(report.guildID);
    try {
      const attached = room > 0 ? interaction.fields.getUploadedFiles('files') : null;
      const uploads = await download(
        [...(attached?.values() ?? [])].slice(0, room),
        fileLimit(server?.premiumTier ?? 0),
        report.files.map(({ name }) => name),
      );
      const status = report.status === 'NEEDS_INFO' ? 'ANSWERED' : report.status;
      const updated = await updateReport(report.id, { status });
      // Only support asks questions, but the server's style may have changed since.
      if (!isPublic(report.guild)) {
        await moveCard(interaction.client, updated, report.guild.reportsChannelID, {
          uploads,
          ping: [question.staffID],
        });
      }
    } catch (error) {
      // The answer is saved, and the card will show it the next time staff open or change the report.
      logger.error({ err: error, report: report.id }, 'Could not add a reply to the card');
    }
    await interaction.editReply(
      message(questionDM(report, server?.name ?? 'the server', { ...question, answer: clip(answer, 1000) })),
    );
  });
