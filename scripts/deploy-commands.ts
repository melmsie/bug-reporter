import { type APIApplication, REST, Routes } from 'discord.js';
import { commands } from '../src/commands.ts';
import { loadConfig } from '../src/config.ts';

const { token, guildIds } = loadConfig();
const rest = new REST().setToken(token);
const { id } = (await rest.get(Routes.currentApplication())) as APIApplication;

// Registered per server, not globally, because the live bot is also in servers it doesn't serve.
// Commands that keep their name keep their ID, so posts that link to /bugreport still work.
for (const guild of guildIds) {
  const body = [...commands.values()]
    .filter(({ onlyIn }) => !onlyIn || onlyIn === guild)
    .map(({ data }) => data.toJSON());
  await rest.put(Routes.applicationGuildCommands(id, guild), { body });
  console.log(`Registered ${body.map(({ name }) => `/${name}`).join(', ')} in ${guild}`);
}
