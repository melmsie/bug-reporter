import {
  DiscordAPIError,
  type Interaction,
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
} from 'discord.js';
import { commands } from './commands.ts';
import { db } from './db.ts';
import { logger } from './logger.ts';
import { Problem } from './problem.ts';
import { ReportForm } from './reports/form.ts';
import { ReportMenu } from './reports/menu.ts';
import { ReplyMenu } from './reports/reply.ts';
import { ResetMenu } from './reset/menu.ts';
import { SettingsMenu } from './settings.ts';
import { info, message } from './ui/components.ts';

const menus = new Map([ReportMenu, ReportForm, ReplyMenu, SettingsMenu, ResetMenu].map(menu => [menu.id, menu]));

/** The old bot's buttons, which are still on every report it posted. */
const OLD_ACTIONS: Record<string, string> = {
  test: 'testing',
  info: 'info',
  devs: 'devs',
  fixed: 'notion',
  regressed: 'undo',
  deployed: 'fixed',
  removed: 'remove',
  reward: 'reward',
};

async function currentID(interaction: MessageComponentInteraction | ModalSubmitInteraction): Promise<string[]> {
  const old = /^admin-(\w+)-(\d+)$/.exec(interaction.customId);
  if (!old || !interaction.guildId) {
    return interaction.customId.split(':');
  }
  const report = await db.report.findUnique({
    where: { guildID_number: { guildID: interaction.guildId, number: Number(old[2]) } },
    select: { id: true },
  });
  return ['report', OLD_ACTIONS[old[1]!] ?? '', String(report?.id ?? 0)];
}

async function dispatch(interaction: Interaction): Promise<void> {
  if (interaction.isChatInputCommand()) {
    await commands.get(interaction.commandName)?.execute(interaction);
    return;
  }
  if (!interaction.isMessageComponent() && !interaction.isModalSubmit()) {
    return;
  }

  const [menuID = '', key = '', ...args] = await currentID(interaction);
  if (menuID === SettingsMenu.id && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    throw new Problem('You need the Manage Server permission to change these.');
  }
  if (!(await menus.get(menuID)?.handle(interaction, key, args))) {
    throw new Problem('That button doesn’t work anymore.');
  }
}

function explain(error: unknown): string | null {
  if (error instanceof Problem) {
    return error.message;
  }
  const missing: (string | number)[] = [RESTJSONErrorCodes.MissingAccess, RESTJSONErrorCodes.MissingPermissions];
  if (error instanceof DiscordAPIError && missing.includes(error.code)) {
    return 'I’m missing a channel permission. `/bugsettings` shows which one.';
  }
  return null;
}

export async function handleInteraction(interaction: Interaction, guildIds: string[]): Promise<void> {
  // DMs have no server. Those are replies to questions the bot asked.
  if (interaction.guildId && !guildIds.includes(interaction.guildId)) {
    return;
  }
  try {
    await dispatch(interaction);
  } catch (error) {
    const explanation = explain(error);
    if (!(error instanceof Problem)) {
      const name = interaction.isCommand()
        ? interaction.commandName
        : 'customId' in interaction && interaction.customId;
      logger.error({ err: error, interaction: name, user: interaction.user.id }, 'An interaction failed');
    }
    if (!interaction.isRepliable()) {
      return;
    }
    const reply = message(info(explanation ?? 'Something went wrong on our side. Try again in a minute.'));
    try {
      await (interaction.deferred || interaction.replied ? interaction.followUp(reply) : interaction.reply(reply));
    } catch (replyError) {
      logger.warn({ err: replyError }, 'Could not explain an error');
    }
  }
}
