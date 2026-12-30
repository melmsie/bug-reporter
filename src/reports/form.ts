import type { ChatInputCommandInteraction, MessageComponentInteraction } from 'discord.js';
import { button, container, divider, input, label, radioGroup, resolveDisUIModal, text, ui } from 'disui';
import { db } from '../db.ts';
import type { Frequency, Style } from '../generated/prisma/client.ts';
import { logger } from '../logger.ts';
import { Problem } from '../problem.ts';
import { cardChannel, isPublic, isReady } from '../style.ts';
import { fileUpload, header, message } from '../ui/components.ts';
import { menu } from '../ui/menu.ts';
import { postLink } from './card.ts';
import { download, FILE_TYPES, type FileView, fileLimit, MAX_FILES } from './files.ts';
import { createReport, moveCard } from './service.ts';
import { FREQUENCIES } from './status.ts';

/**
 * A `once` button deletes itself after someone sends a report. A `keep` button stays for everyone, and so does
 * the `sticky` one in the report button channel, which also explains how reporting works.
 */
type ButtonMode = 'once' | 'keep' | 'sticky';

/** When the bot will DM the reporter, if it does in this server. */
const DM_PROMISES: Record<Style, string | null> = {
  SUPPORT: 'I’ll message you if staff have a question or when it’s fixed.',
  TESTING: null,
  ALPHA: 'I’ll message you if a developer closes your bug.',
};

async function readyGuild(guildID: string | null) {
  const guild = guildID ? await db.guild.findUnique({ where: { id: guildID } }) : null;
  if (!guild || !isReady(guild)) {
    throw new Problem(
      'Bug reports aren’t set up here yet. Someone with the Manage Server permission can do it with `/bugsettings`.',
    );
  }
  return guild;
}

export async function openReportForm(
  interaction: ChatInputCommandInteraction | MessageComponentInteraction,
  mode?: ButtonMode,
) {
  // Checked first so nobody fills in a form that can't be sent.
  const guild = await readyGuild(interaction.guildId);
  const { data } = resolveDisUIModal(
    ['bug', 'open', mode].filter(Boolean).join(':'),
    'Report a bug',
    isPublic(guild)
      ? text('Everyone here can see your report and the files you add, so leave out anything private.')
      : null,
    label('What went wrong?', input('description').style('paragraph').required().max(1500)).description(
      'Tell us what you saw, and what you expected instead.',
    ),
    label(
      'What were you doing right before it happened?',
      input('steps').style('paragraph').required().max(1000),
    ).description('Include any commands or buttons you used, like /fish.'),
    label(
      'How often does it happen?',
      radioGroup('frequency')
        .addOptions(Object.entries(FREQUENCIES).map(([value, name]) => ({ value, label: name })))
        .required(),
    ),
    label(
      'Screenshots, videos or log files',
      fileUpload('files', { min_values: 0, max_values: MAX_FILES, required: false, file_types: FILE_TYPES }),
    ).description('Optional, but a picture helps a lot. You can add up to 10.'),
  );
  await interaction.showModal(data);
}

export const ReportForm = menu<{ mode: ButtonMode; style: Style }>('bug')
  .on('open', (interaction, mode) => openReportForm(interaction, mode as ButtonMode))
  .form('open', async (interaction, mode) => {
    await interaction.deferReply({ flags: 'Ephemeral' });
    const guild = await readyGuild(interaction.guildId);
    const description = interaction.fields.getTextInputValue('description').trim();
    const steps = interaction.fields.getTextInputValue('steps').trim();
    if (!description || !steps) {
      throw new Problem('Answer the first two questions so staff know what to look for.');
    }

    // Saved before anything else, so a Discord hiccup can't lose what they wrote.
    let report = await createReport(guild.id, {
      userID: interaction.user.id,
      username: interaction.user.username,
      description,
      steps,
      frequency: interaction.fields.getRadioGroup('frequency', true) as Frequency,
    });

    const limit = fileLimit(interaction.guild?.premiumTier ?? 0);
    const attached = [...(interaction.fields.getUploadedFiles('files')?.values() ?? [])].slice(0, MAX_FILES);
    const uploads = await download(attached, limit);
    let files: FileView[] = uploads;
    try {
      report = await moveCard(interaction.client, report, cardChannel(guild), { uploads });
      ({ files } = report);
    } catch (error) {
      logger.error({ err: error, report: report.id }, 'Saved a report but could not post it');
    }

    if (mode === 'once' && interaction.isFromMessage()) {
      await interaction.message.delete().catch(error => logger.warn({ err: error }, 'Could not delete the button'));
    }

    const link = postLink(report);
    const dms = DM_PROMISES[guild.style];
    const skipped = files.filter(({ kind }) => kind === 'SKIPPED').map(({ name }) => `\`${name}\``);
    await interaction.editReply(
      message(
        ui(
          container(
            header('Your bug was reported', `Bug #${report.number}. Thanks for letting us know!`),
            link ? text(`[See your report](${link}). Others can add to it in the thread.`) : null,
            guild.style === 'ALPHA' ? text('To take it down, press **Remove bug** on it.') : null,
            dms ? text(`${dms} Keep DMs from this server turned on.`) : null,
            skipped.length
              ? text(
                  `These files didn’t go through: ${skipped.join(', ')}. Images, videos, .txt and .log files work, up to ${limit / 1024 ** 2} MB each.`,
                ).size('sub')
              : null,
          ),
        ),
      ),
    );
  })
  .ui(({ state, run }) =>
    ui(
      container(
        text('Found a bug?').size('h2'),
        text('Press the button and answer a few quick questions. Screenshots and videos help a lot.'),
        divider(),
        state.mode === 'sticky'
          ? text(
              ...(isPublic(state)
                ? ['- Check the bugs above first. If yours is already there, add what you know in its thread.']
                : []),
              '- Send one report for each bug.',
              '- Say what you were doing right before it happened, including any commands you used.',
              ...(DM_PROMISES[state.style] ? [`- Keep DMs from this server on. ${DM_PROMISES[state.style]}`] : []),
            )
          : null,
        button('Report a bug', run('open', state.mode)).style('primary'),
      ),
    ),
  );
