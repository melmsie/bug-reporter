import { readFileSync } from 'node:fs';

export interface Config {
  token: string;
  /** The servers this bot serves. It ignores every other server it was added to. */
  guildIds: string[];
}

export function loadConfig(path = 'config.json'): Config {
  const { token, guildIds } = JSON.parse(readFileSync(path, 'utf8')) as Partial<Config>;
  if (!token) {
    throw new Error(`Set "token" in ${path}.`);
  }
  if (!Array.isArray(guildIds) || !guildIds.length || !guildIds.every(id => /^\d{17,20}$/.test(id))) {
    throw new Error(`Set "guildIds" in ${path} to a list of server IDs, like ["470337009886429194"].`);
  }
  return { token, guildIds };
}
