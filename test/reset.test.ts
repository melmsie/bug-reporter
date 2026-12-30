import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { ChannelType, PermissionFlagsBits, SnowflakeUtil } from 'discord.js';
import { db } from '../src/db.ts';
import { ALPHA } from '../src/reset/plan.ts';
import { pages } from '../src/reset/run.ts';
import { snowflake, startDiscord, textOf } from './fake-discord.ts';

// biome-ignore lint/suspicious/noExplicitAny: raw Discord payloads
type Raw = any;

const { GuildText, GuildCategory, GuildForum, GuildAnnouncement, PublicThread } = ChannelType;
const ids = Object.fromEntries(
  ['chat', 'archive', 'general', 'changelog', 'feedback', 'questions', 'log', 'dank', 'longTerm', 'admin', 'high'].map(
    name => [name, snowflake()],
  ),
) as Record<string, string>;

const channels = new Map<string, Raw>();
const threads = new Map<string, Raw>();
const members = new Map<string, Raw>();
let roles: Raw[] = [];
/** Every change, in order. */
let changes: string[] = [];
/** What Discord says the member count is, if it isn't right. */
let claimed: number | undefined;
const refuse = new Set<string>();
/** The channels Discord uses for its own notices. It won't delete a channel while it's one of these. */
let notices: Record<string, string> = {};

const discord = await startDiscord([], (method, url, payload) => {
  const [, kind, id = '', what, extra, scope] = url.pathname.split('/');
  const query = url.searchParams;
  if (kind === 'users' && method === 'POST') {
    const { recipient_id } = payload;
    return [200, { id: `9${recipient_id}`, type: 1, recipients: [members.get(recipient_id).user] }];
  }
  if (kind === 'users') {
    return [200, { id, username: `left-${id.slice(-3)}`, discriminator: '0', avatar: null }];
  }
  if (kind === 'channels' && what === 'threads' && extra === 'archived' && scope === 'public') {
    const old = [...threads.values()]
      .filter(thread => thread.parent_id === id && thread.thread_metadata.archived)
      .sort((a, b) => b.thread_metadata.archive_timestamp.localeCompare(a.thread_metadata.archive_timestamp))
      .filter(thread => !query.get('before') || thread.thread_metadata.archive_timestamp < query.get('before')!);
    // Discord's pages are 100 long. Two is enough to need more than one.
    return [200, { threads: old.slice(0, 2), members: [], has_more: old.length > 2 }];
  }
  if (kind === 'channels' && !what) {
    const store = threads.has(id) ? threads : channels;
    const found = store.get(id);
    if (!found) {
      return undefined;
    }
    if (method !== 'GET' && refuse.has(id)) {
      return [403, { code: 50013, message: 'Missing Permissions' }];
    }
    if (method === 'DELETE' && Object.values(notices).includes(id)) {
      return [400, { code: 50074, message: 'Cannot delete a channel required for Community guilds' }];
    }
    if (method === 'DELETE') {
      changes.push(`delete ${found.name}`);
      store.delete(id);
    } else if (method === 'PATCH') {
      changes.push(`edit ${found.name}`);
      Object.assign(found, payload);
    }
    return [200, found];
  }
  if (kind !== 'guilds') {
    return undefined;
  }
  if (!what && method === 'GET') {
    return [200, { id, name: 'Test Server', approximate_member_count: claimed ?? members.size }];
  }
  if (!what) {
    changes.push('change the notice channels');
    // discord.js also sends the audit log reason here.
    const { reason, ...settings } = payload;
    Object.assign(notices, settings);
    return [200, { id, name: 'Test Server', ...payload }];
  }
  if (what === 'channels' && method === 'POST') {
    const made = { id: snowflake(), guild_id: id, ...payload };
    channels.set(made.id, made);
    changes.push(`create ${made.name}`);
    return [201, made];
  }
  if (what === 'channels') {
    return [200, [...channels.values()]];
  }
  if (what === 'roles') {
    return [200, roles];
  }
  if (what === 'threads') {
    return [200, { threads: [...threads.values()].filter(thread => !thread.thread_metadata.archived), members: [] }];
  }
  if (what === 'members' && extra === 'search') {
    const matches = [...members.values()].filter(({ user }) => user.username.startsWith(query.get('query')));
    return [200, matches.slice(0, Number(query.get('limit')))];
  }
  if (what === 'members' && extra && method === 'DELETE') {
    if (refuse.has(extra)) {
      return [403, { code: 50013, message: 'Missing Permissions' }];
    }
    changes.push(`kick ${members.get(extra).user.username}`);
    members.delete(extra);
    return [204];
  }
  if (what === 'members' && extra) {
    return [200, members.get(extra)];
  }
  if (what === 'members') {
    // Listing everyone needs an intent the bot doesn't have.
    return [403, { code: 50001, message: 'Missing Access' }];
  }
  return undefined;
});
const { guildID, state, botID } = discord;
const server = discord.client.guilds.cache.get(guildID)!;
const owner = { id: server.ownerId, username: 'owner', permissions: PermissionFlagsBits.Administrator };
Object.assign(ALPHA, {
  guildID,
  feedbackForumID: ids.feedback,
  questionForumID: ids.questions,
  logChannelID: ids.log,
  pause: 0,
});

const secret = [
  { id: guildID, type: 0, allow: '0', deny: '1024' },
  { id: ids.dank!, type: 0, allow: '3072', deny: '0' },
];
function addChannel(id: string, name: string, type: number, parent: string | null, position: number, extra: Raw = {}) {
  channels.set(id, {
    id,
    guild_id: guildID,
    name,
    type,
    parent_id: parent,
    position,
    permission_overwrites: [],
    ...extra,
  });
}
function addMember(username: string, memberRoles: string[] = [], { id = snowflake(), bot = false } = {}) {
  const user = { id, username, discriminator: '0', avatar: null, bot };
  members.set(id, { user, roles: memberRoles, joined_at: new Date().toISOString(), flags: 0 });
  return id;
}
function addPost(forum: string, ownerID: string, archivedAt?: string) {
  const id = snowflake();
  threads.set(id, {
    id,
    guild_id: guildID,
    parent_id: forum,
    owner_id: ownerID,
    name: `post ${threads.size + 1}`,
    type: PublicThread,
    thread_metadata: {
      archived: !!archivedAt,
      archive_timestamp: archivedAt ?? new Date().toISOString(),
      auto_archive_duration: 1440,
      locked: false,
    },
  });
}
const addBug = (userID: string, number: number, data: Raw = {}) =>
  db.report.create({ data: { guildID, userID, number, description: 'd', steps: 's', ...data } });

const person: Record<string, string> = {};
beforeEach(async () => {
  for (const store of [channels, threads, members, discord.messages, refuse, discord.closedDMs, state.failSends]) {
    store.clear();
  }
  server.channels.cache.clear();
  notices = { public_updates_channel_id: ids.general!, safety_alerts_channel_id: ids.general! };
  server.publicUpdatesChannelId = ids.general!;
  server.safetyAlertsChannelId = ids.general!;
  changes = [];
  state.replies.length = 0;
  claimed = undefined;

  addChannel(ids.chat!, 'Chat', GuildCategory, null, 0);
  addChannel(ids.general!, '💬・general-chat', GuildText, ids.chat!, 3, {
    topic: 'Say hi',
    rate_limit_per_user: 5,
    permission_overwrites: secret,
  });
  addChannel(ids.changelog!, 'changelog', GuildAnnouncement, null, 1, { permission_overwrites: secret });
  for (let index = 1; index <= 5; index++) {
    addChannel(snowflake(), `test-${index}`, GuildText, ids.chat!, 10 + index);
  }
  addChannel(ids.feedback!, 'feedback', GuildForum, ids.chat!, 20);
  addChannel(ids.questions!, 'questions', GuildForum, ids.chat!, 21);
  addChannel(ids.log!, 'alpha-test-logs', GuildText, ids.archive!, 3);
  addChannel(ids.archive!, 'Archive', GuildCategory, null, 9);
  addChannel(snowflake(), '1-26-changelog', GuildText, ids.archive!, 1);
  addChannel(snowflake(), 'general', GuildText, ids.archive!, 2);

  const role = (id: string, name: string, position: number, permissions = 0n) => ({
    id,
    name,
    position,
    permissions: String(permissions),
  });
  roles = [
    role(guildID, '@everyone', 0),
    role(ids.dank!, 'dank', 2),
    role(ids.longTerm!, 'Long Term Tester', 1),
    role(ids.admin!, 'bot', 5, PermissionFlagsBits.Administrator),
    role(ids.high!, 'boss', 9),
  ];
  addMember('bugs', [ids.admin!], { id: botID, bot: true });
  addMember('owner', [], { id: owner.id });
  person.dev = addMember('dev', [ids.dank!]);
  person.veteran = addMember('veteran', [ids.longTerm!]);
  person.busy = addMember('busy_tester');
  person.quiet = addMember('quiet');
  person.app = addMember('some app', [], { bot: true });
  person.left = snowflake();

  addPost(ids.feedback!, person.busy);
  for (const month of [1, 2, 3, 4, 5]) {
    addPost(ids.feedback!, person.left, `2026-0${month}-01T00:00:00.000Z`);
  }
  addPost(ids.questions!, person.busy);
  addPost(ids.questions!, person.dev);
  const posted = discord.store(
    ids.changelog!,
    { flags: 32768, components: [{ type: 10, content: 'Fixed things' }] },
    [],
  );
  // discord.js reads a message's date from its ID.
  const id = String(SnowflakeUtil.generate({ timestamp: new Date('2026-06-28T12:00:00Z') }));
  discord.messages.delete(posted.id);
  discord.messages.set(id, { ...posted, id });

  await db.guild.deleteMany({ where: { id: guildID } });
  await db.guild.create({ data: { id: guildID, style: 'ALPHA', lastResetAt: new Date('2026-03-01') } });
  await addBug(person.busy, 1, { createdAt: new Date('2026-02-01'), status: 'REMOVED' });
  await addBug(person.busy, 2, { status: 'FIXED' });
  await addBug(person.busy, 3);
});
after(async () => {
  await db.guild.deleteMany({ where: { id: guildID } });
  await db.$disconnect();
  await discord.stop();
});

const logged = () => discord.in(ids.log!).map(textOf);
const confirmation = () => discord.store(discord.channels.help, state.replies.at(-1), []);
async function reset() {
  await discord.command(owner, 'resettesting');
  await discord.click(owner, confirmation(), 'Reset everything');
}
const named = (name: string) => [...channels.values()].filter(channel => channel.name === name);

test('the confirmation says what will happen and changes nothing', async () => {
  await discord.command(owner, 'resettesting');
  const shown = discord.lastReply();
  assert.match(shown, /\*\*6 posts\*\* in .* and \*\*2 posts\*\*/);
  assert.match(shown, /\*\*1 open bug\*\*/);
  assert.match(shown, /\*\*Archive\*\* as \*\*6-26-changelog\*\*/);
  assert.match(shown, /\*\*2 people\*\* with a DM. 5 stay/);
  assert.match(shown, /busy\\_tester, quiet/);
  assert.deepEqual(changes, []);
  assert.deepEqual(logged(), []);
});

test('only the owner can use it, even with someone else’s confirmation', async () => {
  const admin = { id: person.dev!, username: 'dev', permissions: PermissionFlagsBits.Administrator };
  await discord.command(admin, 'resettesting');
  assert.match(discord.lastReply(), /Only the owner/);
  await discord.command(owner, 'resettesting');
  await discord.click(admin, confirmation(), 'Reset everything');
  assert.match(discord.lastReply(), /Only the owner/);
  assert.deepEqual(changes, []);

  const real = ALPHA.guildID;
  ALPHA.guildID = '1';
  await discord.command(owner, 'resettesting');
  ALPHA.guildID = real;
  assert.match(discord.lastReply(), /and only there/);
});

test('a reset cleans up everything it should and nothing else', async () => {
  const before = new Map([...channels].map(([id, channel]) => [id, structuredClone(channel)]));
  await reset();

  // Channels come back with the same settings in the same place.
  for (const name of ['💬・general-chat', 'test-1', 'test-2', 'test-3', 'test-4', 'test-5', 'changelog']) {
    const old = [...before.values()].find(channel => channel.name === name);
    const [fresh, ...others] = named(name);
    assert.equal(others.length, 0, name);
    assert.notEqual(fresh.id, old.id, name);
    for (const key of ['type', 'parent_id', 'position', 'permission_overwrites']) {
      assert.deepEqual(fresh[key], old[key], `${name} ${key}`);
    }
  }
  assert.equal(named('💬・general-chat')[0].topic, 'Say hi');
  assert.equal(named('💬・general-chat')[0].rate_limit_per_user, 5);

  const archived = channels.get(ids.changelog!);
  assert.equal(archived.name, '6-26-changelog');
  assert.equal(archived.parent_id, ids.archive);
  assert.deepEqual(
    archived.permission_overwrites.map(({ id, allow, deny }: Raw) => [id, String(allow), String(deny)]),
    [[guildID, '0', '1024']],
  );
  assert.equal(named('general').length, 1, 'what’s already in the archive is left alone');
  assert.equal(channels.size, before.size + 1);

  assert.equal(threads.size, 0);
  assert.deepEqual([...members.values()].map(({ user }) => user.username).sort(), [
    'bugs',
    'dev',
    'owner',
    'some app',
    'veteran',
  ]);
  for (const id of [person.busy!, person.quiet!]) {
    assert.match(textOf(discord.dmsTo(id)[0]), /^The testing period is over and you have been removed/);
  }
  assert.equal(discord.dmsTo(person.dev!).length, 0);

  const reports = await db.report.findMany({ where: { guildID }, orderBy: { number: 'asc' } });
  assert.deepEqual(
    reports.map(({ status }) => status),
    ['REMOVED', 'FIXED', 'REMOVED'],
    'reports stay in the database',
  );
});

test('the log counts what everyone did, before anything is deleted', async () => {
  await reset();
  const [people, summary, ...rest] = logged();
  assert.equal(rest.length, 0);
  assert.deepEqual(people!.split('\n').slice(1), [
    `left-${person.left!.slice(-3)} (${person.left}) - bug reports: 0 - feedback posts: 5 - question posts: 0`,
    `busy\\_tester (${person.busy}) - bug reports: 2 - feedback posts: 1 - question posts: 1`,
    `dev (${person.dev}) - bug reports: 0 - feedback posts: 0 - question posts: 1`,
    `owner (${owner.id}) - bug reports: 0 - feedback posts: 0 - question posts: 0`,
    `quiet (${person.quiet}) - bug reports: 0 - feedback posts: 0 - question posts: 0`,
    `veteran (${person.veteran}) - bug reports: 0 - feedback posts: 0 - question posts: 0`,
  ]);
  assert.match(summary!, /Reset finished\n[\s\S]*Deleted 8 forum posts and 1 open bugs\n- Remade 6 channels/);
  assert.match(summary!, /Kicked 2 people/);

  // Next time, only what's new counts.
  addPost(ids.questions!, person.dev!);
  discord.messages.clear();
  await reset();
  assert.match(logged()[0]!, /dev \(\d+\) - bug reports: 0 - feedback posts: 0 - question posts: 1/);
  assert.doesNotMatch(logged()[0]!, /bug reports: [1-9]/);
  assert.equal(named('6-26-changelog').length, 1, 'an empty changelog isn’t archived');
});

for (const [problem, breakIt, expected] of [
  ['a role is missing', () => (roles = roles.filter(({ id }) => id !== ids.dank)), /can’t find the `dank` role/],
  ['two roles match', () => roles.push({ ...roles[2], id: snowflake() }), /2 of the `long term tester` role/],
  ['a test channel is missing', () => channels.delete(named('test-4')[0].id), /can’t find #test-4/],
  ['the archive is missing', () => channels.delete(ids.archive!), /can’t find the archive category/],
  ['a forum is missing', () => channels.delete(ids.feedback!), /can’t find the feedback forum/],
  ['the bot isn’t an admin', () => (members.get(botID).roles = []), /Administrator/],
  ['the log can’t be posted', () => state.failSends.set(ids.log!, 403), /stopped before changing anything/],
] as [string, () => unknown, RegExp][]) {
  test(`nothing changes if ${problem}`, async () => {
    // Broken after the confirmation is shown, so it has to be checked again.
    await discord.command(owner, 'resettesting');
    const shown = confirmation();
    breakIt();
    await discord.click(owner, shown, 'Reset everything');
    assert.match(discord.lastReply(), expected);
    assert.deepEqual(changes, []);
    assert.equal(discord.dmsTo(person.quiet!).length, 0);
    assert.equal(await db.report.count({ where: { guildID, status: 'NEW' } }), 1);
  });
}

test('one failure doesn’t stop the rest, and the log says what went wrong', async () => {
  const boss = addMember('boss', [ids.high!]);
  discord.closedDMs.add(person.quiet!);
  refuse.add(person.busy!);
  refuse.add(named('test-2')[0].id);
  await discord.command(owner, 'resettesting');
  assert.match(discord.lastReply(), /can’t kick these people[\s\S]*boss/);
  await discord.click(owner, confirmation(), 'Reset everything');

  const summary = logged().at(-1)!;
  assert.match(summary, /finished with problems/);
  assert.match(summary, /Remade 5 channels/);
  assert.match(summary, /Kicked 1 people. 1 of them had DMs closed/);
  assert.match(summary, /Couldn’t remake #test-2/);
  assert.match(summary, /Couldn’t kick busy\\_tester/);
  assert.match(summary, /Couldn’t kick boss/);
  assert.ok(members.has(boss));
  assert.ok(!members.has(person.quiet!));
  assert.equal(named('test-2').length, 1, 'the copy is cleaned up');
});

test('an old confirmation doesn’t work', async t => {
  await discord.command(owner, 'resettesting');
  const shown = confirmation();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
  await discord.click(owner, shown, 'Reset everything');
  assert.match(discord.lastReply(), /too old/);
  assert.deepEqual(changes, []);
});

test('Discord’s own notices and join messages move to the new #general', async () => {
  server.systemChannelId = ids.general!;
  await reset();
  server.systemChannelId = null;
  const [fresh] = named('💬・general-chat');
  assert.deepEqual(notices, {
    public_updates_channel_id: fresh.id,
    safety_alerts_channel_id: fresh.id,
    system_channel_id: fresh.id,
  });
  assert.match(logged().at(-1)!, /Reset finished\n[\s\S]*Remade 6 channels/);
});

test('the confirmation says if someone might have been missed', async () => {
  await discord.command(owner, 'resettesting');
  assert.doesNotMatch(discord.lastReply(), /I found/);
  claimed = members.size + 2;
  await discord.command(owner, 'resettesting');
  assert.match(discord.lastReply(), /I found 7 of about 9 members/);
});

test('a big server still fits Discord’s limits', async () => {
  for (let index = 0; index < 1500; index++) {
    addMember(`someone_with_a_long_name_${index}`);
  }
  await discord.command(owner, 'resettesting');
  assert.match(discord.lastReply(), /\*\*1502 people\*\*/);
  const long = Array.from({ length: 300 }, (_, index) => `${index} ${'x'.repeat(100)}`);
  assert.deepEqual(pages(long).join('\n').split('\n'), long);
  assert.ok(pages(long).every(page => page.length <= 3800));
});
