import { Client, Events, GatewayIntentBits } from 'discord.js';
import { loadConfig } from './config.ts';
import { db } from './db.ts';
import { logger } from './logger.ts';
import { postMissingCards } from './reports/service.ts';
import { handleInteraction } from './router.ts';
import { keepStickyLast, refreshSticky } from './sticky.ts';

const { token, guildIds } = loadConfig();
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
  // The default of 15 seconds could cut off a report with large videos.
  rest: { timeout: 120_000 },
});

client.once(Events.ClientReady, async ({ user, guilds }) => {
  logger.info(`Logged in as ${user.tag}`);
  for (const id of guildIds) {
    if (!guilds.cache.has(id)) {
      logger.warn({ guild: id }, 'The bot isn’t in this server');
      continue;
    }
    try {
      const posted = await postMissingCards(client, id);
      if (posted) {
        logger.info({ guild: id, posted }, 'Posted reports that had no card');
      }
    } catch (error) {
      logger.error({ err: error, guild: id }, 'Could not check for reports without a card');
    }
    await refreshSticky(client, id, { edit: true });
  }
});
client.on(Events.InteractionCreate, interaction => handleInteraction(interaction, guildIds));
client.on(Events.MessageCreate, keepStickyLast);
client.on(Events.Error, error => logger.error({ err: error }, 'Discord client error'));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await client.destroy();
    await db.$disconnect();
    process.exit(0);
  });
}

// Fail now if the database is unreachable, instead of when someone sends a report.
await db.guild.count();
await client.login(token);
