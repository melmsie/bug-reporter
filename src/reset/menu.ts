import { type ChatInputCommandInteraction, escapeMarkdown, type Interaction } from 'discord.js';
import { button, container, divider, text, ui } from 'disui';
import { logger } from '../logger.ts';
import { Problem } from '../problem.ts';
import { clip, header, info, message } from '../ui/components.ts';
import { menu } from '../ui/menu.ts';
import { ALPHA, makePlan, type Plan } from './plan.ts';
import { runReset } from './run.ts';

/** How long the confirmation can be used for. After that, too much could have changed. */
const EXPIRES = 10 * 60_000;
let running = false;

function ownServer({ guild, user }: Pick<Interaction, 'guild' | 'user'>) {
  if (guild?.id !== ALPHA.guildID || user.id !== guild.ownerId) {
    throw new Problem('Only the owner of the alpha testing server can use this, and only there.');
  }
  return guild;
}

const count = (amount: number, one: string, many = `${one}s`) => `**${amount} ${amount === 1 ? one : many}**`;
const names = (members: Plan['kick']) =>
  clip(members.map(({ user }) => escapeMarkdown(user.username)).join(', '), 1200);

export const ResetMenu = menu<Plan>('reset')
  .on('go', async (interaction, shownAt) => {
    const server = ownServer(interaction);
    if (Date.now() - Number(shownAt) > EXPIRES) {
      throw new Problem('This confirmation is too old. Run `/resettesting` again.');
    }
    if (running) {
      throw new Problem('A reset is already running.');
    }
    running = true;
    try {
      const working = info(
        `Resetting the server. This can take a few minutes. I’ll post the results in <#${ALPHA.logChannelID}>.`,
      );
      await interaction.update(message(working));
      await runReset(await makePlan(server), interaction.user.id);
    } finally {
      running = false;
    }
    // This fails if it was run in a channel that's gone now, or took over 15 minutes. The log channel has it all.
    await interaction
      .editReply(message(info(`The reset is done. See <#${ALPHA.logChannelID}>.`)))
      .catch(error => logger.info({ err: error }, 'Could not update the reset confirmation'));
  })
  .ui(({ state: plan, run }) => {
    const { feedback, questions, openBugs, remake, changelog, archiveName, archive, keepRoles, kick, cannotKick } =
      plan;
    return ui(
      container(
        header('Reset the testing server?', 'You can’t undo this.'),
        text(
          `- Delete ${count(feedback.posts.length, 'post')} in <#${feedback.forum.id}> and ${count(questions.posts.length, 'post')} in <#${questions.forum.id}>, pinned ones included`,
          `- Remove ${count(openBugs.length, 'open bug')} without DMs`,
          `- Delete and remake ${remake.map(({ id }) => `<#${id}>`).join(', ')}. Their messages, invite links and webhooks go too`,
          archiveName
            ? `- Move <#${changelog.id}> to **${archive.name}** as **${archiveName}**, hide it, and make a new one`
            : `- Leave <#${changelog.id}> alone, since nothing was posted in it`,
          `- Kick ${count(kick.length, 'person', 'people')} with a DM. ${plan.staying} stay: bots, you, and anyone with ${keepRoles.map(({ id }) => `<@&${id}>`).join(' or ')}`,
          `- Post who took part in <#${ALPHA.logChannelID}> before any of this`,
        ),
        kick.length ? divider() : null,
        kick.length ? text(text('Getting kicked').bold(), names(kick)) : null,
        cannotKick.length
          ? text(text('I can’t kick these people, because their role isn’t below mine').bold(), names(cannotKick))
          : null,
        plan.found < plan.expected
          ? text(
              `I found ${plan.found} of about ${plan.expected} members, bots included. If I missed anyone, they’ll stay in the server.`,
            )
          : null,
        divider(),
        button('Reset everything', run('go', Date.now())).style('danger'),
      ),
    ).ephemeral();
  });

export async function openReset(interaction: ChatInputCommandInteraction) {
  const server = ownServer(interaction);
  await interaction.deferReply({ flags: 'Ephemeral' });
  await interaction.editReply(message(ResetMenu.render(await makePlan(server))));
}
