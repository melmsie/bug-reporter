import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { ButtonStyle, ComponentType, PermissionFlagsBits } from 'discord.js';
import { db } from '../src/db.ts';
import type { Style } from '../src/generated/prisma/client.ts';
import { createReport, postMissingCards } from '../src/reports/service.ts';
import { refreshSticky } from '../src/sticky.ts';
import { buttonsOf, snowflake, startDiscord, textOf, walk } from './fake-discord.ts';

const role = snowflake();
const discord = await startDiscord([role]);
const { guildID, channels, state } = discord;
const staff = { id: snowflake(), username: 'moderator', roles: [role] };
const admin = { id: snowflake(), username: 'admin', permissions: PermissionFlagsBits.ManageGuild };
const answers = { description: 'The shop is empty', steps: 'I ran /shop view', frequency: 'ALWAYS' };
let reporter = { id: snowflake(), username: 'player' };

before(async () => {
  await db.guild.create({
    data: { id: guildID, reportsChannelID: channels.reports, logsChannelID: channels.logs, staffRoleIDs: [role] },
  });
});
beforeEach(async () => {
  reporter = { id: snowflake(), username: 'player' };
  discord.messages.clear();
  discord.closedDMs.clear();
  discord.threads.clear();
  state.failSends.clear();
  state.lockThreads = false;
  state.replies.length = 0;
  await db.guild.update({
    where: { id: guildID },
    data: {
      style: 'SUPPORT',
      buttonChannelID: null,
      reportsChannelID: channels.reports,
      logsChannelID: channels.logs,
      stickyChannelID: null,
      stickyMessageID: null,
      staffUserIDs: [],
    },
  });
});
after(async () => {
  await db.guild.delete({ where: { id: guildID } });
  await db.$disconnect();
  await discord.stop();
});

const card = () => discord.in(channels.reports).at(-1);
const latest = () =>
  db.report.findFirstOrThrow({
    where: { guildID },
    orderBy: { number: 'desc' },
    include: { files: true, questions: true },
  });
const media = (message: unknown) =>
  walk((message as { components: unknown }).components)
    .map(entry => entry.media?.url ?? entry.file?.url)
    .filter(url => url?.includes('/attachments/'));

async function report(extra: Parameters<typeof discord.submit>[1] = {}) {
  await discord.command(reporter, 'bugreport');
  await discord.submit(reporter, { ...answers, ...extra });
}

test('/bugreport posts a card and tells the reporter privately', async () => {
  await report();
  const { number } = await latest();
  assert.match(textOf(card()), new RegExp(`### Bug #${number}\n`));
  assert.match(textOf(card()), /The shop is empty/);
  assert.match(textOf(card()), /I ran \/shop view/);
  assert.match(textOf(card()), /Every time/);
  assert.deepEqual(buttonsOf(card()), ['Test', 'Info', 'Devs', 'Put on Notion', 'Remove']);
  assert.deepEqual(card().allowed_mentions, { users: [] });
  assert.match(discord.lastReply(), /Your bug was reported/);
  assert.equal(discord.in(channels.help).length, 0);
});

test('images, videos and logs are copied onto the card and follow it to the logs', async () => {
  await report({
    files: [
      { name: 'my shot.png', content: 'one', contentType: 'image/png' },
      { name: 'my_shot.png', content: 'two', contentType: 'image/png' },
      { name: 'clip.mov', content: 'three', contentType: 'video/quicktime' },
      { name: 'photo.heic', content: 'four', contentType: 'image/heic' },
      { name: 'game.log', content: 'five', contentType: 'text/plain' },
    ],
  });
  const gallery = walk(card().components).find(({ type }) => type === ComponentType.MediaGallery);
  assert.equal(gallery.items.length, 3);
  assert.equal(walk(card().components).filter(({ type }) => type === ComponentType.File).length, 2);

  await discord.click(staff, card(), 'Devs');
  assert.equal(media(card()).length, 5);
  await discord.click(staff, card(), 'Put on Notion');
  await discord.click(staff, card(), 'Fixed');
  const [logged] = discord.in(channels.logs);
  const contents = media(logged).map(url =>
    discord.uploads.get(decodeURIComponent(new URL(url).pathname))!.data.toString(),
  );
  assert.deepEqual(contents.sort(), ['five', 'four', 'one', 'three', 'two']);
  assert.equal(discord.in(channels.reports).length, 0);
});

test('files that can’t be kept never lose the report', async () => {
  await report({
    files: [
      { name: 'huge.mp4', size: 20 * 1024 ** 2 + 1, contentType: 'video/mp4' },
      { name: 'big.mp4', size: 20 * 1024 ** 2, contentType: 'video/mp4' },
      { name: 'virus.exe', contentType: 'application/octet-stream' },
      { name: 'ok.png', contentType: 'image/png' },
    ],
  });
  assert.equal(media(card()).length, 2);
  assert.match(textOf(card()), /couldn’t be saved: `huge.mp4`, `virus.exe`/);
  assert.match(discord.lastReply(), /didn’t go through: `huge.mp4`, `virus.exe`.*up to 20 MB/);
});

test('a report that can’t be posted is saved and posted later', async () => {
  state.failSends.set(channels.reports, 500);
  await report();
  assert.equal((await latest()).messageID, null);
  assert.match(discord.lastReply(), /Your bug was reported/);

  state.failSends.clear();
  assert.equal(await postMissingCards(discord.client, guildID), 1);
  assert.equal((await latest()).messageID, card().id);
  assert.equal(await postMissingCards(discord.client, guildID), 0);
});

test('old reports without a post are closed quietly, and never posted', async () => {
  const days = (count: number) => new Date(Date.now() - count * 24 * 60 * 60 * 1000);
  for (const style of ['SUPPORT', 'TESTING'] as const) {
    if (style === 'TESTING') {
      await usePublicStyle('TESTING');
    }
    const channel = style === 'SUPPORT' ? channels.reports : channels.lobby;
    const ids: number[] = [];
    for (const createdAt of [days(70), days(31), days(29)]) {
      const { id } = await createReport(guildID, { userID: reporter.id, description: 'Old bug', steps: '' });
      await db.report.update({ where: { id }, data: { createdAt } });
      ids.push(id);
    }
    const before = discord.in(channel).length;
    assert.equal(await postMissingCards(discord.client, guildID), 1);
    assert.equal(discord.in(channel).length, before + 1);
    assert.equal(discord.in(channels.logs).length, 0);
    assert.equal(discord.dmsTo(reporter.id).length, 0);
    const saved = await db.report.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } });
    assert.deepEqual(
      saved.map(({ status, messageID, closedAt }) => [status, !!messageID, !!closedAt]),
      [
        ['EXPIRED', false, true],
        ['EXPIRED', false, true],
        ['NEW', true, false],
      ],
    );
    assert.equal(await postMissingCards(discord.client, guildID), 0);
  }
});

test('the one-time button goes away after a report, and the kept one stays', async () => {
  for (const keep of [false, true]) {
    await discord.command(staff, 'reportbutton', { keep });
    const post = discord.in(channels.help).at(-1);
    await discord.click(reporter, post, 'Report a bug');
    assert.equal(discord.in(channels.help).length, 1, 'opening the form keeps the button');
    await discord.submit(reporter, answers);
    assert.match(discord.lastReply(), /Your bug was reported/);
    assert.equal(discord.in(channels.help).length, keep ? 1 : 0);
  }
});

test('only staff can post the button or work on reports', async () => {
  await discord.command(reporter, 'reportbutton');
  assert.match(discord.lastReply(), /Only staff/);
  assert.equal(discord.in(channels.help).length, 0);

  await report();
  for (const label of ['Test', 'Info', 'Remove']) {
    await discord.click(reporter, card(), label);
    assert.match(discord.lastReply(), /Only staff/);
  }
  assert.equal((await latest()).status, 'NEW');
});

test('status buttons update the card in place', async () => {
  await report();
  const { id } = card();
  await discord.click(staff, card(), 'Test');
  assert.match(textOf(card()), new RegExp(`\\*\\*Needs testing\\*\\* by <@${staff.id}>`));
  await discord.click(staff, card(), 'Devs');
  assert.match(textOf(card()), /Passed to devs/);
  await discord.click(staff, card(), 'Put on Notion');
  assert.match(textOf(card()), /Added to Notion/);
  assert.deepEqual(buttonsOf(card()), ['Fixed', 'Undo', 'Remove']);
  await discord.click(staff, card(), 'Undo');
  assert.equal((await latest()).status, 'NEW');
  assert.equal(card().id, id);
});

test('fixed reports move to the logs, DM the reporter, and can be rewarded', async () => {
  await report();
  await discord.click(staff, card(), 'Put on Notion');
  await discord.click(staff, card(), 'Fixed');
  assert.equal(discord.in(channels.reports).length, 0);
  assert.match(discord.lastReply(), /marked as fixed. The reporter got a DM/);
  assert.match(textOf(discord.dmsTo(reporter.id)[0]), /Your bug is fixed[\s\S]*in Test Server[\s\S]*The shop is empty/);

  await discord.click(staff, discord.in(channels.logs)[0], 'Reward');
  assert.equal((await latest()).rewarded, true);
  const reward = walk(discord.in(channels.logs)[0].components).find(({ label }) => label === 'Rewarded');
  assert.deepEqual([reward.disabled, reward.style], [true, ButtonStyle.Success]);
});

test('removing asks for a reason and DMs it, unless staff choose not to or it’s spam', async () => {
  const cases: { form: Record<string, string | boolean>; dms: number; notice: RegExp }[] = [
    { form: { reason: 'NOT_A_BUG', note: 'Shops restock hourly' }, dms: 1, notice: /got a DM/ },
    { form: { reason: 'DUPLICATE', quiet: true }, dms: 0, notice: /wasn’t notified/ },
    { form: { reason: 'SPAM' }, dms: 0, notice: /wasn’t notified/ },
  ];
  for (const { form, dms, notice } of cases) {
    discord.messages.clear();
    await report();
    await discord.click(staff, card(), 'Remove');
    assert.equal((await latest()).status, 'NEW', 'nothing happens until the form is sent');
    await discord.submit(staff, { ...form });
    const saved = await latest();
    assert.deepEqual([saved.status, saved.removeReason], ['REMOVED', form.reason]);
    assert.equal(discord.in(channels.logs).length, 1);
    assert.equal(discord.dmsTo(reporter.id).length, dms);
    assert.match(discord.lastReply(), notice);
  }
  discord.messages.clear();
  await report();
  await discord.click(staff, card(), 'Remove');
  await discord.submit(staff, { reason: 'NOT_A_BUG', note: 'Shops restock hourly' });
  assert.match(textOf(discord.dmsTo(reporter.id)[0]), /the way it’s meant to[\s\S]*Shops restock hourly/);
  assert.match(textOf(discord.in(channels.logs)[0]), /Removed: Not a bug[\s\S]*Shops restock hourly/);
});

test('staff can ask for info, and the reply brings the card back to staff', async () => {
  await report({ files: [{ name: 'a.png', contentType: 'image/png' }] });
  const first = card().id;
  await discord.click(staff, card(), 'Info');
  await discord.submit(staff, { question: 'Which item were you buying?' });
  assert.match(textOf(card()), /Waiting for a reply[\s\S]*Which item were you buying\?[\s\S]*No reply yet/);
  const [dm] = discord.dmsTo(reporter.id);
  assert.match(textOf(dm), /Which item were you buying\?/);

  await discord.click(reporter, dm, 'Reply');
  await discord.submit(reporter, { answer: 'A fishing pole', files: [{ name: 'a.png', contentType: 'image/png' }] });
  assert.equal(discord.in(channels.reports).length, 1);
  assert.notEqual(card().id, first);
  assert.match(textOf(card()), /Reporter replied[\s\S]*> A fishing pole/);
  assert.equal(media(card()).length, 2);
  assert.deepEqual(card().allowed_mentions, { users: [staff.id] });
  assert.match(textOf(discord.dmsTo(reporter.id)[0]), /A fishing pole/);
  assert.deepEqual(buttonsOf(discord.dmsTo(reporter.id)[0]), []);

  await discord.click(reporter, dm, 'Reply');
  assert.match(discord.lastReply(), /already answered/);
});

test('staff are told when the reporter’s DMs are closed', async () => {
  await report();
  discord.closedDMs.add(reporter.id);
  await discord.click(staff, card(), 'Info');
  await discord.submit(staff, { question: 'Hello?' });
  assert.match(discord.lastReply(), /couldn’t DM/);
  assert.equal((await latest()).status, 'NEW');
  assert.equal((await latest()).questions.length, 0);

  await discord.click(staff, card(), 'Put on Notion');
  await discord.click(staff, card(), 'Fixed');
  assert.match(discord.lastReply(), /couldn’t DM the reporter/);
  assert.equal((await latest()).status, 'FIXED');
});

test('two people closing the same report only closes it once', async () => {
  await report();
  const stale = structuredClone(card());
  await discord.click(staff, card(), 'Remove');
  const form = state.modal;
  await discord.submit(staff, { reason: 'DUPLICATE' }, form);
  await discord.submit(admin, { reason: 'SPAM' }, form);
  assert.match(discord.lastReply(), /already closed/);
  await discord.click(admin, stale, 'Devs');
  assert.match(discord.lastReply(), /already closed/);
  assert.equal((await latest()).removeReason, 'DUPLICATE');
  assert.equal(discord.in(channels.logs).length, 1);
});

test('a report stays open when the logs channel can’t be used', async () => {
  await report();
  await discord.click(staff, card(), 'Put on Notion');
  state.failSends.set(channels.logs, 403);
  await discord.click(staff, card(), 'Fixed');
  assert.match(discord.lastReply(), /missing a channel permission/);
  assert.equal((await latest()).status, 'ON_NOTION');
  assert.equal(discord.in(channels.reports).length, 1);
  assert.equal(discord.dmsTo(reporter.id).length, 0);
});

test('the longest possible report still fits Discord’s limits', async () => {
  await report({
    description: 'd'.repeat(1500),
    steps: 's'.repeat(1000),
    files: Array.from({ length: 10 }, (_, index) => ({ name: `${'n'.repeat(90)}${index}.txt` })),
  });
  for (let round = 0; round < 3; round++) {
    await discord.click(staff, card(), 'Info');
    await discord.submit(staff, { question: 'q'.repeat(500) });
    await discord.click(reporter, discord.dmsTo(reporter.id).at(-1), 'Reply');
    await discord.submit(reporter, { answer: `${round}`.repeat(1000) });
  }
  assert.match(textOf(card()), /222/);
  await discord.click(staff, card(), 'All replies');
  assert.match(discord.lastReply(), /222[\s\S]*/);
  await discord.click(staff, card(), 'Remove');
  await discord.submit(staff, { reason: 'NOT_ENOUGH_DETAIL', note: 'n'.repeat(500) });
  assert.equal(discord.in(channels.logs).length, 1);
});

test('each server counts its own reports, even when they arrive together', async () => {
  const other = snowflake();
  await db.guild.create({ data: { id: other } });
  try {
    const data = { userID: '1', username: 'x', description: 'd', steps: 's' };
    const made = await Promise.all(Array.from({ length: 8 }, () => createReport(other, data)));
    assert.deepEqual(made.map(({ number }) => number).sort(), [1, 2, 3, 4, 5, 6, 7, 8]);
  } finally {
    await db.guild.delete({ where: { id: other } });
  }
});

test('the old bot’s messages still work and turn into cards', async () => {
  const { id, number } = await createReport(guildID, {
    ...answers,
    frequency: null,
    userID: reporter.id,
    username: null,
  });
  const url = `${discord.client.options.rest?.api?.replace('/api', '')}/attachments/ephemeral/1/old.png`;
  discord.uploads.set('/attachments/ephemeral/1/old.png', { name: 'old.png', data: Buffer.from('old') });
  const old = {
    id: snowflake(),
    channel_id: channels.reports,
    author: { id: discord.botID },
    embeds: [{ type: 'rich', title: `Bug Report #${number}`, image: { url, proxy_url: url } }],
    attachments: [],
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 2, label: 'Devs', custom_id: `admin-devs-${number}` },
          { type: 2, style: 4, label: 'Remove', custom_id: `admin-removed-${number}` },
        ],
      },
    ],
  };
  discord.messages.set(old.id, old);
  await db.report.update({ where: { id }, data: { channelID: channels.reports, messageID: old.id } });

  await discord.click(reporter, old, 'Devs');
  assert.match(discord.lastReply(), /Only staff/);
  await discord.click(staff, old, 'Devs');
  assert.equal(card().id, old.id);
  assert.deepEqual(card().embeds, []);
  assert.match(textOf(card()), /Passed to devs/);
  assert.equal(media(card()).length, 1);
  await discord.click(staff, card(), 'Test');
  assert.equal(media(card()).length, 1);

  await discord.click(staff, old, 'Remove');
  await discord.submit(staff, { reason: 'DUPLICATE' });
  assert.equal(media(discord.in(channels.logs)[0]).length, 1);
});

test('/bugsettings opens reports once both channels are picked', async () => {
  await db.guild.update({ where: { id: guildID }, data: { reportsChannelID: null, logsChannelID: null } });
  await discord.command(reporter, 'bugreport');
  assert.match(discord.lastReply(), /aren’t set up here yet/);

  await discord.command(admin, 'bugsettings');
  assert.match(discord.lastReply(), /Pick the staff reports and staff logs channels/);
  const panel = discord.store(channels.help, state.replies.at(-1), []);
  await discord.choose(reporter, panel, 'settings:channel:reports', ComponentType.ChannelSelect, [channels.reports]);
  assert.match(discord.lastReply(), /Manage Server/);
  await discord.choose(admin, panel, 'settings:channel:reports', ComponentType.ChannelSelect, [channels.reports]);
  await discord.choose(admin, panel, 'settings:channel:logs', ComponentType.ChannelSelect, [channels.logs]);
  assert.match(textOf(discord.messages.get(panel.id)), /Reports are open/);
  await discord.choose(admin, panel, 'settings:staff:people', ComponentType.UserSelect, [reporter.id]);
  assert.deepEqual((await db.guild.findUniqueOrThrow({ where: { id: guildID } })).staffUserIDs, [reporter.id]);

  await report();
  await discord.click(reporter, card(), 'Test');
  assert.equal((await latest()).status, 'TESTING');
});

const isSticky = (message: unknown) => buttonsOf(message).includes('Report a bug');
const stickies = (channelID: string) => discord.in(channelID).filter(isSticky);

async function startSticky() {
  await db.guild.update({ where: { id: guildID }, data: { buttonChannelID: channels.lobby } });
  await refreshSticky(discord.client, guildID, { edit: true });
  return discord.in(channels.lobby).at(-1);
}

test('the sticky button takes reports from everyone and stays', async () => {
  const sticky = await startSticky();
  assert.match(textOf(sticky), /Found a bug\?/);
  for (const _ of [1, 2]) {
    await discord.click(reporter, sticky, 'Report a bug');
    await discord.submit(reporter, answers);
    assert.match(discord.lastReply(), /Your bug was reported/);
  }
  assert.equal(discord.in(channels.reports).length, 2);
  assert.deepEqual(
    discord.in(channels.lobby).map(({ id }) => id),
    [sticky.id],
  );
});

test('the sticky moves below new messages, and there is only ever one', async () => {
  const first = await startSticky();
  await discord.type(channels.lobby, [staff, admin, reporter]);
  assert.equal(discord.in(channels.lobby).length, 4);
  assert.equal(stickies(channels.lobby).length, 1);
  const moved = discord.in(channels.lobby).at(-1);
  assert.ok(isSticky(moved));
  assert.notEqual(moved.id, first.id);

  await discord.type(channels.lobby, [{ id: snowflake(), username: 'another bot', bot: true }]);
  await discord.type(channels.help, [staff]);
  assert.equal(stickies(channels.lobby)[0].id, moved.id, 'bots and other channels don’t move it');
  assert.equal(stickies(channels.help).length, 0);
});

test('a restart keeps the sticky, and brings it back if it was buried or deleted', async () => {
  const first = await startSticky();
  assert.equal((await startSticky()).id, first.id);

  discord.messages.delete(first.id);
  const second = await startSticky();
  assert.notEqual(second.id, first.id);
  assert.equal(stickies(channels.lobby).length, 1);
});

test('a sticky that can’t be replaced stays where it is', async () => {
  const first = await startSticky();
  state.failSends.set(channels.lobby, 500);
  await discord.type(channels.lobby, [staff]);
  assert.deepEqual(
    stickies(channels.lobby).map(({ id }) => id),
    [first.id],
  );

  state.failSends.clear();
  const moved = await startSticky();
  assert.notEqual(moved.id, first.id);
  assert.equal(stickies(channels.lobby).length, 1);
});

test('/bugsettings posts, moves and removes the sticky', async () => {
  await db.guild.update({ where: { id: guildID }, data: { logsChannelID: null } });
  await discord.command(admin, 'bugsettings');
  const panel = discord.store(channels.reports, state.replies.at(-1), []);
  const pick = (which: string, ...ids: string[]) =>
    discord.choose(admin, panel, `settings:channel:${which}`, ComponentType.ChannelSelect, ids);

  await pick('button', channels.lobby);
  assert.equal(stickies(channels.lobby).length, 0, 'the button waits until reports can be sent');
  assert.match(textOf(discord.messages.get(panel.id)), /People can still type in/);
  await pick('logs', channels.logs);
  assert.equal(stickies(channels.lobby).length, 1);

  await pick('button', channels.help);
  assert.equal(stickies(channels.lobby).length, 0);
  assert.equal(stickies(channels.help).length, 1);

  await pick('button');
  assert.equal(stickies(channels.help).length, 0);
  assert.doesNotMatch(textOf(discord.messages.get(panel.id)), /People can still type in/);
  await discord.type(channels.help, [staff]);
  assert.equal(stickies(channels.help).length, 0);
});

/** Puts the sticky and the reports in one public channel, and opens the form from the sticky. */
async function usePublicStyle(style: Style) {
  await db.guild.update({
    where: { id: guildID },
    data: { style, reportsChannelID: null, logsChannelID: null },
  });
  return startSticky();
}
const bug = () => discord.in(channels.lobby).findLast(message => !isSticky(message));
const pressPrivately = async (person: typeof reporter, label: string) =>
  discord.click(person, discord.store(channels.help, state.replies.at(-1), []), label);

for (const style of ['TESTING', 'ALPHA'] as const) {
  test(`${style}: bugs are posted above the sticky with a thread and a link`, async () => {
    const sticky = await usePublicStyle(style);
    assert.match(textOf(sticky), /Check the bugs above first/);
    await discord.click(reporter, sticky, 'Report a bug');
    assert.match(textOf(state.modal), /Everyone here can see your report/);
    await discord.submit(reporter, {
      ...answers,
      files: [
        { name: 'shot.png', contentType: 'image/png' },
        { name: 'game.log', contentType: 'text/plain' },
      ],
    });
    await discord.settle();

    const { number, messageID } = await latest();
    assert.deepEqual(
      discord.in(channels.lobby).map(message => (isSticky(message) ? 'sticky' : message.id)),
      [messageID, 'sticky'],
    );
    assert.equal(media(bug()).length, 2);
    assert.deepEqual(buttonsOf(bug()), style === 'ALPHA' ? ['Remove bug'] : ['Bug Fixed', 'Remove']);
    assert.deepEqual([...discord.threads], [[messageID, `Bug #${number}`]]);
    assert.ok(discord.lastReply().includes(`https://discord.com/channels/${guildID}/${channels.lobby}/${messageID}`));
    assert.equal(/Keep DMs/.test(discord.lastReply()), style === 'ALPHA', 'only alpha sends DMs');
    assert.equal(/Remove bug/.test(discord.lastReply()), style === 'ALPHA', 'only alpha reporters can remove it');
  });
}

test('SUPPORT: the reporter gets no link, thread or public warning', async () => {
  const sticky = await startSticky();
  assert.doesNotMatch(textOf(sticky), /Check the bugs above/);
  await report();
  assert.doesNotMatch(textOf(state.modal), /Everyone here/);
  assert.doesNotMatch(discord.lastReply(), /discord\.com/);
  assert.match(discord.lastReply(), /Keep DMs/);
  assert.equal(discord.threads.size, 0);
  assert.equal(stickies(channels.lobby).length, 1);
  assert.equal(discord.in(channels.lobby).length, 1);
});

test('TESTING: fixed bugs wait to be deployed, and a regression reopens them', async () => {
  await usePublicStyle('TESTING');
  await report({ files: [{ name: 'shot.png', contentType: 'image/png' }] });
  await assert.doesNotReject(discord.click(reporter, bug(), 'Bug Fixed'));
  assert.match(discord.lastReply(), /Only staff/);
  assert.equal((await latest()).status, 'NEW');

  await discord.click(staff, bug(), 'Bug Fixed');
  assert.match(textOf(bug()), /Fixed, waiting to be deployed/);
  assert.doesNotMatch(textOf(bug()), new RegExp(staff.id));
  assert.deepEqual(buttonsOf(bug()), ['Deployed', 'Regression']);
  await discord.click(staff, bug(), 'Regression');
  assert.equal((await latest()).status, 'NEW');
  assert.deepEqual(buttonsOf(bug()), ['Bug Fixed', 'Remove']);

  await discord.click(staff, bug(), 'Bug Fixed');
  assert.equal(media(bug()).length, 1);
  await discord.click(staff, bug(), 'Deployed');
  assert.equal(bug(), undefined);
  assert.equal(discord.threads.size, 0);
  const saved = await latest();
  assert.deepEqual([saved.status, saved.staffID, saved.messageID], ['FIXED', staff.id, null]);
  assert.equal(saved.description, answers.description, 'the report stays in the database');
  assert.equal(discord.dmsTo(reporter.id).length, 0);
  assert.equal(await postMissingCards(discord.client, guildID), 0);
});

test('TESTING: staff confirm before removing a bug', async () => {
  await usePublicStyle('TESTING');
  await report();
  await discord.click(staff, bug(), 'Remove');
  assert.match(discord.lastReply(), /This deletes the post and its thread/);
  assert.equal((await latest()).status, 'NEW');
  await pressPrivately(staff, 'Remove bug');
  assert.equal((await latest()).status, 'REMOVED');
  assert.equal(bug(), undefined);
  assert.equal(discord.threads.size, 0);
  assert.equal(discord.dmsTo(reporter.id).length, 0);
});

test('ALPHA: testers can remove their own bugs but nobody else’s', async () => {
  await usePublicStyle('ALPHA');
  await report();
  const stranger = { id: snowflake(), username: 'stranger' };
  await discord.click(stranger, bug(), 'Remove bug');
  assert.match(discord.lastReply(), /Only developers and the person who reported/);

  await discord.click(reporter, bug(), 'Remove bug');
  await pressPrivately(stranger, 'Remove bug');
  assert.match(discord.lastReply(), /Only developers and the person who reported/);
  assert.equal((await latest()).status, 'NEW');

  await discord.click(reporter, bug(), 'Remove bug');
  await pressPrivately(reporter, 'Remove bug');
  const saved = await latest();
  assert.deepEqual([saved.status, saved.staffID], ['REMOVED', reporter.id]);
  assert.equal(bug(), undefined);
  assert.equal(discord.threads.size, 0);
  assert.equal(discord.dmsTo(reporter.id).length, 0);
});

test('ALPHA: developers say why, and the tester gets a DM', async () => {
  await usePublicStyle('ALPHA');
  for (const [reason, status, dm] of [
    ['FIXED', 'FIXED', /Your bug is fixed[\s\S]*Try the next build/],
    ['NOT_A_BUG', 'REMOVED', /working the way it’s meant to[\s\S]*Try the next build/],
  ] as const) {
    await report();
    await discord.click(staff, bug(), 'Remove bug');
    await discord.submit(staff, { reason, note: 'Try the next build' });
    assert.equal((await latest()).status, status);
    assert.equal((await latest()).removeNote, 'Try the next build');
    assert.match(textOf(discord.dmsTo(reporter.id).at(-1)), dm);
    assert.match(discord.lastReply(), /The reporter got a DM/);
    assert.equal(bug(), undefined);
  }

  const sent = discord.dmsTo(reporter.id).length;
  await report();
  await discord.click(staff, bug(), 'Remove bug');
  await discord.submit(staff, { reason: 'FIXED', quiet: true });
  assert.equal(discord.dmsTo(reporter.id).length, sent);
});

test('staff hear about it when the bot can’t delete a thread', async () => {
  await usePublicStyle('ALPHA');
  await report();
  state.lockThreads = true;
  await discord.click(staff, bug(), 'Remove bug');
  await discord.submit(staff, { reason: 'FIXED' });
  assert.match(discord.lastReply(), /couldn’t delete its thread. I need Manage Threads/);
  assert.equal(bug(), undefined);
  assert.equal((await latest()).status, 'FIXED');
});

test('/bugsettings switches style, and never posts staff cards in public by itself', async () => {
  await report();
  const staffCard = card().id;
  await discord.command(admin, 'bugsettings');
  const panel = discord.store(channels.help, state.replies.at(-1), []);
  const shown = () => textOf(discord.messages.get(panel.id));
  assert.match(shown(), /Staff reports[\s\S]*Staff logs/);

  await discord.choose(admin, panel, 'settings:style', ComponentType.StringSelect, ['ALPHA']);
  assert.match(shown(), /Pick a bug channel to start/);
  assert.match(shown(), /Developers/);
  assert.doesNotMatch(shown(), /Staff logs/);
  await discord.command(reporter, 'bugreport');
  assert.match(discord.lastReply(), /aren’t set up here yet/);

  await discord.choose(admin, panel, 'settings:channel:button', ComponentType.ChannelSelect, [channels.lobby]);
  assert.match(shown(), /Create Public Threads, Manage Threads/);
  await discord.settle();
  assert.equal(stickies(channels.lobby).length, 1);
  assert.equal(discord.in(channels.lobby).length, 1);
  assert.equal(card().id, staffCard);
});
