import {
  type ChatInputCommandInteraction,
  InteractionContextType,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { isStaff } from './access.ts';
import { db } from './db.ts';
import { Problem } from './problem.ts';
import { openReportForm, ReportForm } from './reports/form.ts';
import { openReset } from './reset/menu.ts';
import { ALPHA } from './reset/plan.ts';
import { openSettings } from './settings.ts';
import { refreshSticky } from './sticky.ts';
import { isReady } from './style.ts';
import { info, message } from './ui/components.ts';

interface Command {
  data: Pick<SlashCommandBuilder, 'name' | 'toJSON'>;
  execute(interaction: ChatInputCommandInteraction): Promise<unknown>;
  /** The one server this is registered in, for commands made for a single server. */
  onlyIn?: string;
}

const command = (name: string, description: string) =>
  new SlashCommandBuilder().setName(name).setDescription(description).setContexts(InteractionContextType.Guild);

const list: Command[] = [
  {
    data: command('bugreport', 'Tell us about a bug you found'),
    execute: interaction => openReportForm(interaction),
  },
  {
    data: command('reportbutton', 'Post a button here that opens the bug report form')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
      .addBooleanOption(option =>
        option
          .setName('keep')
          .setDescription('Leave the button up for everyone. Without this, it goes away after one report.'),
      ),
    async execute(interaction) {
      const guild = await db.guild.findUnique({ where: { id: interaction.guildId! } });
      const allowed = interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages);
      if (!allowed && !isStaff(interaction, guild)) {
        throw new Problem('Only staff can post the report button.');
      }
      if (!guild || !isReady(guild)) {
        throw new Problem('Pick this server’s channels in `/bugsettings` first.');
      }

      const channel = await interaction.client.channels.fetch(interaction.channelId).catch(() => null);
      if (!channel?.isSendable()) {
        throw new Problem('I can’t post in this channel. Check that I have View Channel and Send Messages here.');
      }
      const keep = interaction.options.getBoolean('keep') ?? false;
      await channel.send(message(ReportForm.render({ mode: keep ? 'keep' : 'once', style: guild.style })));
      await interaction.reply(
        message(
          info(keep ? 'Posted. The button will stay here.' : 'Posted. It’ll go away once someone sends a report.'),
        ),
      );
    },
  },
  {
    data: command('bugsettings', 'Pick where bug reports go and who can work on them').setDefaultMemberPermissions(
      PermissionFlagsBits.ManageGuild,
    ),
    async execute(interaction) {
      await interaction.reply(await openSettings(interaction));
      // Posts the sticky message if it was waiting on a permission.
      await refreshSticky(interaction.client, interaction.guildId!);
    },
  },
  {
    // No permissions by default hides it from everyone but admins. It checks for the owner itself.
    data: command('resettesting', 'End the testing period and clean up the server').setDefaultMemberPermissions(0),
    execute: openReset,
    onlyIn: ALPHA.guildID,
  },
];

export const commands = new Map(list.map(entry => [entry.data.name, entry]));
