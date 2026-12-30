import { type BaseInteraction, PermissionFlagsBits } from 'discord.js';
import type { Guild } from './generated/prisma/client.ts';

export function isStaff(interaction: BaseInteraction, guild: Guild | null): boolean {
  if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    return true;
  }
  if (!guild || !interaction.inCachedGuild()) {
    return false;
  }
  return (
    guild.staffUserIDs.includes(interaction.user.id) ||
    guild.staffRoleIDs.some(id => interaction.member.roles.cache.has(id))
  );
}
