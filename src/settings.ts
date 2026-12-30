import {
  ChannelType,
  type Guild as DiscordGuild,
  type MessageComponentInteraction,
  PermissionFlagsBits,
  PermissionsBitField,
} from 'discord.js';
import { channelSelect, container, divider, roleSelect, select, text, ui, userSelect } from 'disui';
import { db } from './db.ts';
import type { Guild, Prisma, Style } from './generated/prisma/client.ts';
import { logger } from './logger.ts';
import { Problem } from './problem.ts';
import { postMissingCards } from './reports/service.ts';
import { refreshSticky } from './sticky.ts';
import { isPublic, isReady, STYLES } from './style.ts';
import { header, message } from './ui/components.ts';
import { menu } from './ui/menu.ts';

const NEEDED: [bigint, string][] = [
  [PermissionFlagsBits.ViewChannel, 'View Channel'],
  [PermissionFlagsBits.SendMessages, 'Send Messages'],
  [PermissionFlagsBits.ReadMessageHistory, 'Read Message History'],
];
const NEEDED_FOR_CARDS: typeof NEEDED = [...NEEDED, [PermissionFlagsBits.AttachFiles, 'Attach Files']];
const NEEDED_FOR_THREADS: typeof NEEDED = [
  ...NEEDED_FOR_CARDS,
  [PermissionFlagsBits.CreatePublicThreads, 'Create Public Threads'],
  // Only for deleting the thread of a closed report.
  [PermissionFlagsBits.ManageThreads, 'Manage Threads'],
];

/** What people see each channel as in the menu, and the column it's saved in. */
const CHANNELS = {
  button: 'buttonChannelID',
  reports: 'reportsChannelID',
  logs: 'logsChannelID',
} as const;
type ChannelKey = keyof typeof CHANNELS;

function channelProblem(server: DiscordGuild, id: string | null, needed: typeof NEEDED): string | null {
  if (!id) {
    return null;
  }
  const permissions = server.channels.cache.get(id)?.permissionsFor(server.members.me ?? server.client.user);
  if (!permissions) {
    return `I can’t see <#${id}>.`;
  }
  const missing = needed.filter(([flag]) => !new PermissionsBitField(permissions).has(flag)).map(([, name]) => name);
  return missing.length ? `In <#${id}>, I still need: ${missing.join(', ')}.` : null;
}

/** Points out when people can type in the button's channel, or can't talk in the threads there. */
function accessNotes(server: DiscordGuild, guild: Guild): string[] {
  const id = guild.buttonChannelID;
  const everyone = id ? server.channels.cache.get(id)?.permissionsFor(server.roles.everyone) : null;
  if (!everyone?.has(PermissionFlagsBits.ViewChannel)) {
    return [];
  }
  const notes: string[] = [];
  if (everyone.has(PermissionFlagsBits.SendMessages)) {
    notes.push(`People can still type in <#${id}>. To stop that, turn off Send Messages for @everyone there.`);
  }
  if (isPublic(guild) && !everyone.has(PermissionFlagsBits.SendMessagesInThreads)) {
    notes.push(`People can’t talk in the threads in <#${id}>. Turn on Send Messages in Threads for @everyone there.`);
  }
  return notes;
}

const setting = (name: string, description: string) => text(text(name).bold(), text(description).size('sub'));

async function save(interaction: { guildId: string | null }, data: Prisma.GuildUpdateInput): Promise<Guild> {
  const id = interaction.guildId!;
  await db.guild.upsert({ where: { id }, create: { id }, update: {} });
  return db.guild.update({ where: { id }, data });
}

/** Shows the new settings, then posts whatever they allow. */
async function apply(interaction: MessageComponentInteraction, server: DiscordGuild, guild: Guild) {
  await interaction.update(message(SettingsMenu.render({ guild, server })));
  const posted = await postMissingCards(interaction.client, guild.id);
  if (posted) {
    logger.info({ guild: guild.id, posted }, 'Posted reports that had no card');
  }
  await refreshSticky(interaction.client, guild.id, { edit: true });
}

export const SettingsMenu = menu<{ guild: Guild; server: DiscordGuild }>('settings')
  .on('style', async interaction => {
    if (!interaction.isStringSelectMenu() || !interaction.guild) {
      return;
    }
    const style = interaction.values[0] as Style;
    await apply(interaction, interaction.guild, await save(interaction, { style }));
  })
  .on('channel', async (interaction, which) => {
    if (!interaction.isChannelSelectMenu() || !interaction.guild) {
      return;
    }
    const id = interaction.values[0] ?? null;
    await apply(interaction, interaction.guild, await save(interaction, { [CHANNELS[which as ChannelKey]]: id }));
  })
  .on('staff', async interaction => {
    if (!interaction.isAnySelectMenu() || !interaction.guild) {
      return;
    }
    const { values } = interaction;
    const guild = await save(
      interaction,
      interaction.isRoleSelectMenu() ? { staffRoleIDs: values } : { staffUserIDs: values },
    );
    await interaction.update(message(SettingsMenu.render({ guild, server: interaction.guild })));
  })
  .ui(({ state: { guild, server }, run }) => {
    const open = isPublic(guild);
    const problems = [
      ...new Set([
        channelProblem(server, guild.buttonChannelID, open ? NEEDED_FOR_THREADS : NEEDED),
        open ? null : channelProblem(server, guild.reportsChannelID, NEEDED_FOR_CARDS),
        open ? null : channelProblem(server, guild.logsChannelID, NEEDED_FOR_CARDS),
      ]),
    ].filter(problem => problem !== null);
    const summary = problems.length
      ? 'Fix the permissions below, then run /bugsettings again.'
      : isReady(guild)
        ? 'Reports are open. Anyone here can use /bugreport.'
        : `Pick ${open ? 'a bug channel' : 'the staff reports and staff logs channels'} to start taking reports.`;
    const notes = [...problems, ...accessNotes(server, guild)];
    const channel = (key: ChannelKey) => {
      const id = guild[CHANNELS[key]];
      const picker = channelSelect(run('channel', key)).types([ChannelType.GuildText]).placeholder('Pick a channel');
      return id ? picker.default(id) : picker;
    };

    return ui(
      container(
        header('Bug report settings', summary),
        setting('Style', 'How reports work in this server.'),
        select(run('style')).addOptions(
          Object.entries(STYLES).map(([value, { label, description }]) => ({
            value,
            label,
            description,
            default: value === guild.style,
          })),
        ),
        ...(open
          ? [setting('Bug channel', 'The report button and every bug are posted here.'), channel('button')]
          : [
              setting('Report button', 'Optional. I’ll keep a message here with the button that opens the form.'),
              channel('button').min(0),
              setting('Staff reports', 'New reports show up here for staff to work through.'),
              channel('reports'),
              setting('Staff logs', 'Fixed and removed reports move here.'),
              channel('logs'),
            ]),
        guild.style === 'ALPHA'
          ? setting('Developers', 'Who can remove anyone’s bug. Anyone with Manage Server always can.')
          : setting('Staff', 'Who can work on reports. Anyone with Manage Server always can.'),
        roleSelect(run('staff', 'roles'))
          .placeholder('Pick roles')
          .min(0)
          .max(25)
          .default(...guild.staffRoleIDs),
        userSelect(run('staff', 'people'))
          .placeholder('Pick people')
          .min(0)
          .max(25)
          .default(...guild.staffUserIDs),
        notes.length ? divider() : null,
        ...notes.map(note => text(note)),
      ),
    ).ephemeral();
  });

export async function openSettings(interaction: {
  guild: DiscordGuild | null;
  guildId: string | null;
}): Promise<ReturnType<typeof message>> {
  if (!interaction.guild) {
    throw new Problem('Use this in a server.');
  }
  return message(SettingsMenu.render({ guild: await save(interaction, {}), server: interaction.guild }));
}
