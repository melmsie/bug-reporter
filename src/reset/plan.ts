import {
  type AnyThreadChannel,
  type CategoryChannel,
  ChannelType,
  type ForumChannel,
  type GuildBasedChannel,
  type GuildMember,
  type NewsChannel,
  PermissionFlagsBits,
  type Role,
  type Guild as Server,
  type TextChannel,
} from 'discord.js';
import { db } from '../db.ts';
import { Problem } from '../problem.ts';
import { OPEN } from '../reports/status.ts';

/** The only server `/resettesting` works in. The other channels are found by name, since resetting remakes them. */
export const ALPHA = {
  guildID: '1344467550427418624',
  feedbackForumID: '1531646074727563324',
  questionForumID: '1404903212502224987',
  logChannelID: '1587947375761035409',
  /** Milliseconds between kicks, so Discord doesn't take the DMs for spam. */
  pause: 1000,
};
const TEST_CHANNELS = 5;

export interface Participation {
  id: string;
  username: string;
  bugs: number;
  feedback: number;
  questions: number;
}

/** Everything a reset will do, worked out before anything changes. */
export interface Plan {
  server: Server;
  log: TextChannel;
  feedback: { forum: ForumChannel; posts: AnyThreadChannel[] };
  questions: { forum: ForumChannel; posts: AnyThreadChannel[] };
  openBugs: number[];
  /** #general and the test channels. */
  remake: TextChannel[];
  changelog: TextChannel | NewsChannel;
  /** What the old changelog gets renamed to. Null when nothing was posted, so it stays as it is. */
  archiveName: string | null;
  archive: CategoryChannel;
  keepRoles: Role[];
  kick: GuildMember[];
  /** People who should be kicked, but whose highest role isn't below the bot's. */
  cannotKick: GuildMember[];
  staying: number;
  /** How many people and bots were found, and how many Discord says there are. */
  found: number;
  expected: number;
  participation: Participation[];
}

/** Ignores emoji, spaces and capitals, so "💬・General Chat" is `general-chat`. */
const plain = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** Every character a username can have. */
const USERNAME = [...'abcdefghijklmnopqrstuvwxyz0123456789_.'];
const SEARCH_LIMIT = 1000;

/**
 * Finds everyone by searching for each first letter. Listing members directly needs the Server Members Intent,
 * which Discord reviews for apps with over 10,000 users. This takes about 30 seconds because of rate limits.
 */
async function allMembers(server: Server, prefix = ''): Promise<Map<string, GuildMember>> {
  const members = new Map<string, GuildMember>();
  for (const character of USERNAME) {
    const query = prefix + character;
    const page = await server.members.search({ query, limit: SEARCH_LIMIT, cache: false });
    const found = page.size < SEARCH_LIMIT ? page : [...page, ...(await allMembers(server, query))];
    for (const [id, member] of found) {
      members.set(id, member);
    }
  }
  return members;
}

/** Open and archived posts, including pinned ones. */
async function allPosts(forum: ForumChannel): Promise<AnyThreadChannel[]> {
  const posts = new Map<string, AnyThreadChannel>((await forum.threads.fetchActive(false)).threads);
  for (let before: Date | undefined; ; ) {
    const { threads, hasMore } = await forum.threads.fetchArchived({ limit: 100, before }, false);
    for (const [id, thread] of threads) {
      posts.set(id, thread);
    }
    before = threads.last()?.archivedAt ?? undefined;
    if (!hasMore || !before) {
      return [...posts.values()];
    }
  }
}

function countBy(ids: (string | null)[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const id of ids) {
    if (id) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return counts;
}

/** Everyone in the server except bots, plus anyone who posted and has left. Most active first. */
async function participationOf(
  server: Server,
  members: GuildMember[],
  feedback: AnyThreadChannel[],
  questions: AnyThreadChannel[],
): Promise<Participation[]> {
  const settings = await db.guild.findUnique({ where: { id: server.id } });
  const reports = await db.report.findMany({
    where: { guildID: server.id, createdAt: { gt: settings?.lastResetAt ?? new Date(0) } },
    select: { userID: true },
  });
  const bugs = countBy(reports.map(({ userID }) => userID));
  const feedbackBy = countBy(feedback.map(({ ownerId }) => ownerId));
  const questionsBy = countBy(questions.map(({ ownerId }) => ownerId));

  const people = new Map(members.map(({ user }) => [user.id, { username: user.username, bot: user.bot }]));
  for (const id of [...bugs.keys(), ...feedbackBy.keys(), ...questionsBy.keys()]) {
    if (!people.has(id)) {
      const user = await server.client.users.fetch(id).catch(() => null);
      people.set(id, { username: user?.username ?? 'unknown user', bot: user?.bot ?? false });
    }
  }
  const total = (entry: Participation) => entry.bugs + entry.feedback + entry.questions;
  return [...people]
    .filter(([, { bot }]) => !bot)
    .map(([id, { username }]) => ({
      id,
      username,
      bugs: bugs.get(id) ?? 0,
      feedback: feedbackBy.get(id) ?? 0,
      questions: questionsBy.get(id) ?? 0,
    }))
    .sort((a, b) => total(b) - total(a) || a.username.localeCompare(b.username));
}

/** Only reads. Throws a list of what's wrong if anything a reset needs is missing or could be mistaken. */
export async function makePlan(server: Server): Promise<Plan> {
  // Loaded first, since the permission check below uses them. Bots' own roles can't be given to people.
  const roles = [...(await server.roles.fetch()).values()].filter(({ managed }) => !managed);
  const me = await server.members.fetchMe({ force: true });
  if (!me.permissions.has(PermissionFlagsBits.Administrator)) {
    throw new Problem(
      'I need the Administrator permission to do this. Without it, I could get stuck halfway through copying channel permissions.',
    );
  }

  const channels = [...(await server.channels.fetch()).values()].filter(channel => channel !== null);
  const problems: string[] = [];

  function only<T extends { name: string }>(items: T[], pattern: RegExp, what: string): T {
    const found = items.filter(({ name }) => pattern.test(plain(name)));
    if (found.length !== 1) {
      problems.push(
        found.length ? `There are ${found.length} of ${what}, so I can’t tell which to use.` : `I can’t find ${what}.`,
      );
    }
    return found[0] as T;
  }
  function known<T extends GuildBasedChannel>(id: string, type: T['type'], what: string): T {
    const found = channels.find(channel => channel.id === id && channel.type === type);
    if (!found) {
      problems.push(`I can’t find ${what} (${id}).`);
    }
    return found as unknown as T;
  }

  const archive = only(
    channels.filter(channel => channel.type === ChannelType.GuildCategory),
    /^archived?s?$/,
    'the archive category',
  );
  // Old changelogs and anything else already archived is left alone.
  const current = channels.filter(channel => !archive || channel.parentId !== archive.id);
  const textChannels = current.filter(channel => channel.type === ChannelType.GuildText);
  const remake = [
    only(textChannels, /^general(-chat)?$/, '#general'),
    ...Array.from({ length: TEST_CHANNELS }, (_, index) =>
      only(textChannels, new RegExp(`^test-?${index + 1}$`), `#test-${index + 1}`),
    ),
  ];
  const changelog = only(
    current.filter(channel => channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement),
    /^changelogs?$/,
    '#changelog',
  );
  const feedbackForum = known<ForumChannel>(ALPHA.feedbackForumID, ChannelType.GuildForum, 'the feedback forum');
  const questionForum = known<ForumChannel>(ALPHA.questionForumID, ChannelType.GuildForum, 'the question forum');
  const log = known<TextChannel>(ALPHA.logChannelID, ChannelType.GuildText, 'the log channel');
  // Without these, everyone would be kicked.
  const keepRoles = [
    only(roles, /^dank$/, 'the `dank` role'),
    only(roles, /^long-term-testers?$/, 'the `long term tester` role'),
  ];
  if (problems.length) {
    throw new Problem(`Nothing was changed, because something isn’t the way I expect:\n- ${problems.join('\n- ')}`);
  }

  const members = [...(await allMembers(server)).values()];
  const { approximateMemberCount } = await server.fetch();
  const leaving = members.filter(
    member =>
      !member.user.bot && member.id !== server.ownerId && !keepRoles.some(({ id }) => member.roles.cache.has(id)),
  );
  const [feedbackPosts, questionPosts] = [await allPosts(feedbackForum), await allPosts(questionForum)];
  const openBugs = await db.report.findMany({
    where: { guildID: server.id, status: { in: OPEN } },
    select: { id: true },
  });
  const lastPost = (await changelog.messages.fetch({ limit: 1 })).first()?.createdAt;

  return {
    server,
    log,
    feedback: { forum: feedbackForum, posts: feedbackPosts },
    questions: { forum: questionForum, posts: questionPosts },
    openBugs: openBugs.map(({ id }) => id),
    remake,
    changelog,
    archiveName: lastPost
      ? `${lastPost.getUTCMonth() + 1}-${String(lastPost.getUTCFullYear()).slice(-2)}-changelog`
      : null,
    archive,
    keepRoles,
    kick: leaving.filter(({ kickable }) => kickable),
    cannotKick: leaving.filter(({ kickable }) => !kickable),
    staying: members.length - leaving.length,
    found: members.length,
    expected: approximateMemberCount ?? members.length,
    participation: await participationOf(server, members, feedbackPosts, questionPosts),
  };
}
