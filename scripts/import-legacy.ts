import { parseArgs } from 'node:util';
import { type APIMessage, REST, Routes } from 'discord.js';
import pg from 'pg';
import { loadConfig } from '../src/config.ts';
import { db } from '../src/db.ts';
import type { Style } from '../src/generated/prisma/client.ts';
import { type Card, convert, type OldPost } from '../src/import.ts';
import { STYLES } from '../src/style.ts';

const { values } = parseArgs({
  options: {
    from: { type: 'string' },
    guild: { type: 'string' },
    reports: { type: 'string' },
    logs: { type: 'string' },
    style: { type: 'string', default: 'support' },
    button: { type: 'string' },
    staff: { type: 'string', default: '' },
    months: { type: 'string', default: '6' },
    'dry-run': { type: 'boolean', default: false },
  },
});
const { from, guild, reports, logs } = values;
const style = values.style.toUpperCase() as Style;
if (!from || !guild || !reports || !Object.hasOwn(STYLES, style) || (style === 'SUPPORT' && !logs)) {
  console.error(
    'Usage: npm run import -- --from <old database URL> --guild <server ID> --reports <old reports channel ID>\n' +
      '         [--style support|testing|alpha] [--logs <channel ID>] [--button <channel ID>]\n' +
      '         [--staff <user ID>,<user ID>] [--months 6] [--dry-run]\n\n' +
      'The support style needs --logs. The others keep everything in the --reports channel.\n' +
      'Stop the old bot first. This only reads from the old database and Discord. Use --dry-run to see the totals.',
  );
  process.exit(1);
}

const cutoff = new Date();
cutoff.setMonth(cutoff.getMonth() - Number(values.months));

const old = new pg.Client({ connectionString: from });
await old.connect();
// The old column has no time zone, but the values are UTC. `to_jsonb` copes with the columns only one bot has.
const { rows } = await old.query<{ post: Omit<OldPost, 'timestamp'>; timestamp: Date }>(
  `SELECT to_jsonb(p) AS post, p."timestamp" AT TIME ZONE 'UTC' AS timestamp FROM "Post" p WHERE p.type = 'BUG' ORDER BY id`,
);
await old.end();
const posts: OldPost[] = rows.map(({ post, timestamp }) => ({ ...post, timestamp }));
console.log(`Read ${posts.length} reports. Reading their messages from Discord...`);

// The old bot only recorded Test, Info and Devs on the message, not in its database.
const rest = new REST().setToken(loadConfig().token);
const { id: me } = (await rest.get(Routes.user())) as { id: string };
const cards = new Map<string, Card>();
for (let before: string | undefined; ; ) {
  const query = new URLSearchParams({ limit: '100', ...(before && { before }) });
  const page = (await rest.get(Routes.channelMessages(reports), { query })) as APIMessage[];
  for (const { id, author, embeds } of page) {
    cards.set(id, { mine: author.id === me, tag: embeds[0]?.author?.name ?? null });
  }
  before = page.at(-1)?.id;
  if (page.length < 100) {
    break;
  }
}

const data = posts.map(post => ({ guildID: guild, ...convert(post, cards, reports, cutoff, style) }));
const totals = Object.entries(Object.groupBy(data, ({ status }) => status)).map(([status, all]) => [
  status,
  all.length,
]);
console.table(Object.fromEntries(totals));
const unposted = data.filter(
  ({ status, messageID }) => !messageID && !['FIXED', 'REMOVED', 'EXPIRED'].includes(status),
);
console.log(
  `${unposted.length} open reports have no card from this bot. When it starts, it posts the ones from the last month and closes the rest.`,
);

if (values['dry-run']) {
  console.log('Dry run, so nothing was saved.');
} else {
  const staffUserIDs = values.staff.split(',').filter(Boolean);
  const nextNumber = Math.max(0, ...data.map(({ number }) => number)) + 1;
  await db.$transaction(
    async tx => {
      if (await tx.report.count({ where: { guildID: guild } })) {
        throw new Error('This server already has reports in the new database, so nothing was imported.');
      }
      const settings = {
        style,
        buttonChannelID: style === 'SUPPORT' ? values.button : reports,
        reportsChannelID: style === 'SUPPORT' ? reports : null,
        logsChannelID: style === 'SUPPORT' ? logs : null,
        staffUserIDs,
        nextNumber,
      };
      await tx.guild.upsert({ where: { id: guild }, create: { id: guild, ...settings }, update: settings });
      for (let start = 0; start < data.length; start += 1000) {
        await tx.report.createMany({ data: data.slice(start, start + 1000) });
      }
    },
    { timeout: 60_000 },
  );
  console.log(`Imported ${data.length} reports. The next one will be #${nextNumber}.`);
}
await db.$disconnect();
