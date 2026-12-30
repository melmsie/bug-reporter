import { randomInt } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, ClientUser, ComponentType, Events, type Interaction, MessageFlags } from 'discord.js';
import { handleInteraction } from '../src/router.ts';
import { keepStickyLast } from '../src/sticky.ts';

// biome-ignore lint/suspicious/noExplicitAny: raw Discord payloads
type Raw = any;
type FileInput = { name: string; content?: string; contentType?: string; size?: number };
type Person = { id: string; username: string; roles?: string[]; permissions?: bigint };

export const snowflake = () => `14${String(randomInt(1e8, 1e9))}${String(randomInt(1e6, 1e7))}`;

/** Every component in a payload, however it is nested. */
export function walk(value: Raw): Raw[] {
  if (Array.isArray(value)) {
    return value.flatMap(walk);
  }
  if (!value || typeof value !== 'object') {
    return [];
  }
  return [value, ...walk(value.components), ...walk(value.accessory), ...walk(value.component), ...walk(value.items)];
}

export const textOf = (payload: Raw): string =>
  walk(payload.components)
    .filter(({ type }) => type === ComponentType.TextDisplay)
    .map(({ content }) => content)
    .join('\n');

export const buttonsOf = (payload: Raw): string[] =>
  walk(payload.components)
    .filter(({ type }) => type === ComponentType.Button)
    .map(({ label }) => label);

function reject(message: string): never {
  throw new Error(`Discord would reject this: ${message}`);
}

function checkMessage(payload: Raw, files: string[]) {
  if (!(payload.flags & MessageFlags.IsComponentsV2)) {
    reject('missing the Components V2 flag');
  }
  if (payload.content || payload.embeds?.length) {
    reject('content or embeds next to Components V2');
  }
  const all = walk(payload.components).filter(({ type }) => type);
  if (all.length > 40) {
    reject(`${all.length} components`);
  }
  if (textOf(payload).length > 4000) {
    reject(`${textOf(payload).length} characters of text`);
  }
  const ids = all.map(({ custom_id }) => custom_id).filter(Boolean);
  if (new Set(ids).size !== ids.length) {
    reject(`repeated custom IDs in ${ids}`);
  }
  for (const component of all) {
    if (component.type === ComponentType.TextDisplay && !component.content) {
      reject('empty text');
    }
    if (component.type === ComponentType.Section && !(component.components.length >= 1 && component.accessory)) {
      reject('a section without text or an accessory');
    }
    if (component.type === ComponentType.ActionRow && !component.components.length) {
      reject('an empty row');
    }
    if (component.type === ComponentType.Button && !(component.label?.length <= 80 && component.custom_id)) {
      reject('a button without a label or ID');
    }
  }
  for (const entry of walk(payload.components)) {
    const url: string | undefined = entry.media?.url ?? entry.file?.url;
    if (url?.startsWith('attachment://') && !files.includes(url.slice(13))) {
      reject(`${url} was not uploaded`);
    }
  }
}

function checkModal({ title, custom_id, components }: Raw) {
  if (!title || title.length > 45 || !custom_id || custom_id.length > 100) {
    reject(`modal title or ID: ${title} ${custom_id}`);
  }
  if (components.length < 1 || components.length > 5) {
    reject(`${components.length} modal components`);
  }
  for (const { type, label, description, component } of components) {
    if (type === ComponentType.TextDisplay) {
      continue;
    }
    if (type !== ComponentType.Label || !label || label.length > 45 || description?.length > 100) {
      reject(`modal label: ${label} / ${description}`);
    }
    if (component.type === ComponentType.TextInput && 'label' in component) {
      reject('a labelled input inside a label');
    }
    if (
      component.type === ComponentType.RadioGroup &&
      !(component.options.length >= 2 && component.options.length <= 10)
    ) {
      reject('a radio group needs 2 to 10 options');
    }
    if (component.type === ComponentType.FileUpload && !(component.max_values >= 1 && component.max_values <= 10)) {
      reject('file upload limits');
    }
  }
}

async function readBody(request: IncomingMessage): Promise<{ payload: Raw; files: { name: string; data: Buffer }[] }> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  const type = request.headers['content-type'] ?? '';
  if (!type.startsWith('multipart/')) {
    return { payload: body.length ? JSON.parse(body.toString()) : {}, files: [] };
  }
  const form = await new Response(body, { headers: { 'content-type': type } }).formData();
  const files = [];
  for (const [key, value] of form) {
    if (key !== 'payload_json') {
      const file = value as File;
      files.push({ name: file.name, data: Buffer.from(await file.arrayBuffer()) });
    }
  }
  return { payload: JSON.parse(String(form.get('payload_json'))), files };
}

/**
 * A stand-in for Discord's API with the real discord.js client in front of it. It enforces Discord's payload
 * limits and copies how Discord returns files on Components V2 messages, so tests can press the bot's own
 * buttons and fill in its own forms.
 */
export async function startDiscord(
  roles: string[],
  /** Answers requests this doesn't cover. Return nothing to use the default answer. */
  custom?: (method: string, url: URL, payload: Raw) => [number, Raw?] | undefined,
) {
  const guildID = snowflake();
  const [reports, logs, help, lobby] = [snowflake(), snowflake(), snowflake(), snowflake()];
  const botID = snowflake();
  const messages = new Map<string, Raw>();
  const uploads = new Map<string, { data: Buffer; name: string }>();
  const closedDMs = new Set<string>();
  /** Thread names by ID, which is the ID of the message they started from. */
  const threads = new Map<string, string>();
  const state = {
    modal: undefined as Raw,
    /** Private messages shown to whoever clicked. */
    replies: [] as Raw[],
    /** Make posting in a channel fail with this status. */
    failSends: new Map<string, number>(),
    /** The bot isn't allowed to delete threads. */
    lockThreads: false,
  };
  const sources = new Map<string, Raw>();
  let base = '';

  const upload = (channelID: string, name: string, data: Buffer) => {
    const path = `/attachments/${channelID}/${snowflake()}/${name}`;
    uploads.set(path, { data, name });
    return `${base}${path}?ex=1`;
  };

  /** Swaps `attachment://` links for real ones, and hides `attachments` the way Discord does. */
  const store = (channelID: string, payload: Raw, files: { name: string; data: Buffer }[], previous?: Raw) => {
    const links = new Map<string, string>(previous?.links ?? []);
    for (const { name, data } of files) {
      links.set(name, upload(channelID, name, data));
    }
    checkMessage({ ...previous, ...payload }, [...links.keys()]);
    const components = structuredClone(payload.components);
    for (const entry of walk(components)) {
      for (const media of [entry.media, entry.file]) {
        if (media?.url?.startsWith('attachment://')) {
          media.url = links.get(media.url.slice(13));
        }
      }
    }
    const id = previous?.id ?? snowflake();
    const stored = {
      type: 0,
      timestamp: new Date().toISOString(),
      edited_timestamp: null,
      tts: false,
      pinned: false,
      mention_everyone: false,
      mentions: [],
      mention_roles: [],
      ...previous,
      ...payload,
      id,
      channel_id: channelID,
      author: { id: botID, username: 'bugs', discriminator: '0', avatar: null, bot: true },
      content: payload.content ?? '',
      embeds: payload.embeds ?? previous?.embeds ?? [],
      attachments: [],
      components,
      links,
    };
    messages.set(id, stored);
    return stored;
  };

  const channel = (id: string) => ({
    id,
    type: 0,
    guild_id: guildID,
    name: 'channel',
    position: 0,
    permission_overwrites: [],
  });

  async function respond(method: string, path: string, request: IncomingMessage): Promise<[number, Raw?]> {
    const { payload, files } = await readBody(request);
    const parts = path.split('/').slice(1);
    const [kind, first = '', second = '', third = '', fourth = ''] = parts;
    const answer = custom?.(method, new URL(request.url!.replace('/api/v10', ''), 'http://x'), payload);
    if (answer) {
      return answer;
    }

    if (kind === 'users') {
      return [
        200,
        { id: `9${payload.recipient_id}`, type: 1, recipients: [{ id: payload.recipient_id, username: 'x' }] },
      ];
    }
    if (kind === 'channels' && !second && method === 'DELETE') {
      if (state.lockThreads) {
        return [403, { code: 50013, message: 'Missing Permissions' }];
      }
      return threads.delete(first) ? [204] : [404, { code: 10003, message: 'Unknown Channel' }];
    }
    if (kind === 'channels' && !second && messages.has(first) && !threads.has(first)) {
      return [404, { code: 10003, message: 'Unknown Channel' }];
    }
    if (kind === 'channels' && !second) {
      return [200, channel(first)];
    }
    if (kind === 'channels' && fourth === 'threads') {
      if (!messages.has(third) || !payload.name || payload.name.length > 100) {
        reject(`a thread named "${payload.name}" on message ${third}`);
      }
      threads.set(third, payload.name);
      return [201, { id: third, type: 11, guild_id: guildID, parent_id: first, name: payload.name, owner_id: botID }];
    }
    if (kind === 'channels' && method === 'POST') {
      const failure = state.failSends.get(first);
      if (failure) {
        return [failure, { code: failure === 403 ? 50013 : 40005, message: 'nope' }];
      }
      if (closedDMs.has(first.slice(1))) {
        return [403, { code: 50007, message: 'Cannot send messages to this user' }];
      }
      const sent = store(first, payload, files);
      if (client.channels.cache.has(first)) {
        internals.actions.MessageCreate.handle({ ...sent, guild_id: guildID });
      }
      return [200, sent];
    }
    if (kind === 'channels' && !third) {
      const all = [...messages.values()].filter(({ channel_id }) => channel_id === first);
      return [200, all.slice(-Number(new URL(request.url!, 'http://x').searchParams.get('limit'))).reverse()];
    }
    if (kind === 'channels') {
      const found = messages.get(third);
      if (!found || found.channel_id !== first) {
        return [404, { code: 10008, message: 'Unknown Message' }];
      }
      if (method === 'DELETE') {
        messages.delete(third);
        return [204];
      }
      return [200, method === 'PATCH' ? store(first, payload, files, found) : found];
    }
    if (kind === 'interactions') {
      const source = sources.get(second);
      if (payload.type === 9) {
        checkModal(payload.data);
        state.modal = { ...payload.data, message: source };
      } else if (payload.type === 4) {
        checkMessage(payload.data, []);
        state.replies.push(payload.data);
      } else if (payload.type === 7) {
        store(source.channel_id, payload.data, files, source);
      }
      return [204];
    }
    if (kind === 'webhooks') {
      const source = sources.get(second);
      if (method === 'POST') {
        checkMessage(payload, []);
        state.replies.push(payload);
        return [
          200,
          { ...payload, id: snowflake(), channel_id: help, author: { id: botID }, embeds: [], attachments: [] },
        ];
      }
      if (source?.deferred === 'reply') {
        checkMessage(payload, []);
        state.replies.push(payload);
        return [
          200,
          { ...payload, id: snowflake(), channel_id: help, author: { id: botID }, embeds: [], attachments: [] },
        ];
      }
      return [200, store(source.channel_id, payload, files, messages.get(source.id) ?? source)];
    }
    return [404, { code: 0, message: `No fake for ${method} ${path}` }];
  }

  const problems: Error[] = [];
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url!, 'http://x');
    const file = uploads.get(decodeURIComponent(pathname));
    if (file) {
      response.end(file.data);
      return;
    }
    try {
      const [status, body] = pathname.startsWith('/api/v10')
        ? await respond(request.method!, pathname.slice(8), request)
        : [404];
      response.writeHead(status, body && { 'content-type': 'application/json' });
      response.end(body && JSON.stringify(body, (key, value) => (key === 'links' ? undefined : value)));
    } catch (error) {
      problems.push(error as Error);
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ code: 50035, message: String(error) }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const client = new Client({ intents: ['Guilds'], rest: { api: `${base}/api`, retries: 0 } });
  client.token = 'fake';
  client.rest.setToken('fake');
  const internals = client as Raw;
  internals.user = Reflect.construct(ClientUser as Raw, [client, { id: botID, username: 'bugs', bot: true }]);
  const role = (id: string, permissions: bigint) => ({
    id,
    name: 'role',
    permissions: String(permissions),
    position: 0,
  });
  internals.guilds._add({
    id: guildID,
    name: 'Test Server',
    owner_id: snowflake(),
    premium_tier: 0,
    channels: [reports, logs, help, lobby].map(channel),
    // View Channel, Send Messages, Attach Files, Read Message History
    roles: [role(guildID, 1024n | 2048n | 32768n | 65536n), ...roles.map(id => role(id, 0n))],
    members: [{ user: { id: botID, username: 'bugs', bot: true }, roles: [], joined_at: new Date().toISOString() }],
    emojis: [],
    stickers: [],
  });

  let running: Promise<void> = Promise.resolve();
  client.on(Events.InteractionCreate, (interaction: Interaction) => {
    running = handleInteraction(interaction, [guildID]);
  });
  let typed: Promise<unknown> = Promise.resolve();
  client.on(Events.MessageCreate, message => {
    typed = Promise.all([typed, keepStickyLast(message)]);
  });

  async function dispatch(type: number, person: Person, data: Raw, message?: Raw, deferred?: 'reply') {
    const token = snowflake();
    const dm = message && message.channel_id === `9${person.id}`;
    const user = { id: person.id, username: person.username, discriminator: '0', avatar: null };
    sources.set(token, message && deferred !== 'reply' ? message : { deferred: 'reply' });
    const member = {
      user,
      roles: person.roles ?? [],
      permissions: String(person.permissions ?? 0n),
      joined_at: new Date().toISOString(),
      flags: 0,
    };
    const channelID = message?.channel_id ?? help;
    internals.actions.InteractionCreate.handle({
      id: snowflake(),
      application_id: botID,
      type,
      token,
      version: 1,
      data,
      channel_id: channelID,
      channel: dm ? { id: channelID, type: 1 } : channel(channelID),
      ...(dm ? { user } : { guild_id: guildID, guild: { id: guildID, features: [], locale: 'en-US' }, member }),
      ...(message && { message: { ...message, links: undefined } }),
      locale: 'en-US',
      app_permissions: '0',
      entitlements: [],
      authorizing_integration_owners: {},
      context: dm ? 1 : 0,
      attachment_size_limit: 10485760,
    });
    await running;
    if (problems.length) {
      throw problems.splice(0)[0];
    }
  }

  return {
    client,
    guildID,
    channels: { reports, logs, help, lobby },
    threads,
    botID,
    messages,
    uploads,
    closedDMs,
    state,
    store,
    /** Messages in a channel, oldest first. */
    in: (channelID: string) => [...messages.values()].filter(({ channel_id }) => channel_id === channelID),
    dmsTo: (userID: string) => [...messages.values()].filter(({ channel_id }) => channel_id === `9${userID}`),
    lastReply: () => textOf(state.replies.at(-1) ?? { components: [] }),
    /** Someone types in a channel. Several at once arrive before the bot has reacted to any of them. */
    async type(channelID: string, people: (Person & { bot?: boolean })[]) {
      for (const { id: authorID, username, bot = false } of people) {
        const id = snowflake();
        const author = { id: authorID, username, discriminator: '0', avatar: null, bot };
        const typedMessage = { id, type: 0, channel_id: channelID, author, content: 'hi', embeds: [], attachments: [] };
        messages.set(id, { ...typedMessage, components: [] });
        internals.actions.MessageCreate.handle({ ...typedMessage, guild_id: guildID, components: [] });
      }
      await this.settle();
    },
    /** Waits until the bot is done reacting to messages, including the ones it posts while reacting. */
    async settle() {
      for (let seen: unknown; seen !== typed; ) {
        seen = typed;
        await seen;
      }
    },
    command: (person: Person, name: string, options: Record<string, boolean> = {}) =>
      dispatch(2, person, {
        id: snowflake(),
        name,
        type: 1,
        options: Object.entries(options).map(([key, value]) => ({ name: key, type: 5, value })),
      }),
    /** Presses a button on a message by its label. */
    async click(person: Person, message: Raw, label: string) {
      const button = walk(message.components).find(
        entry => entry.type === ComponentType.Button && entry.label === label,
      );
      if (!button || button.disabled) {
        throw new Error(`No "${label}" button to press. Found: ${buttonsOf(message).join(', ')}`);
      }
      await dispatch(3, person, { custom_id: button.custom_id, component_type: 2, id: 1 }, message);
    },
    choose: (person: Person, message: Raw, customID: string, type: number, values: string[]) =>
      dispatch(
        3,
        person,
        {
          custom_id: customID,
          component_type: type,
          values,
          resolved: { channels: Object.fromEntries(values.map(id => [id, channel(id)])) },
        },
        message,
      ),
    /** Fills in the form the bot last showed. Fails if a required answer is missing, like Discord does. */
    async submit(person: Person, answers: Record<string, string | boolean | FileInput[]>, modal: Raw = state.modal) {
      const attachments: Record<string, Raw> = {};
      const components = modal.components.map((entry: Raw) => {
        if (entry.type === ComponentType.TextDisplay) {
          return { type: entry.type, id: 1 };
        }
        const { custom_id, type, required = true, max_length, options } = entry.component;
        const answer = answers[custom_id];
        if (required && type !== ComponentType.Checkbox && (answer === undefined || answer === '')) {
          throw new Error(`"${entry.label}" is required.`);
        }
        if (typeof answer === 'string' && answer.length > (max_length ?? 4000)) {
          throw new Error(`"${entry.label}" is too long.`);
        }
        if (type === ComponentType.RadioGroup && answer && !options.some((option: Raw) => option.value === answer)) {
          throw new Error(`"${answer}" isn't an option for "${entry.label}".`);
        }
        if (type === ComponentType.FileUpload) {
          const values = ((answer as FileInput[]) ?? []).map(({ name, content = 'data', contentType, size }) => {
            const id = snowflake();
            const url = upload('ephemeral', name, Buffer.from(content));
            attachments[id] = {
              id,
              filename: name,
              size: size ?? content.length,
              url,
              proxy_url: url,
              content_type: contentType,
            };
            return id;
          });
          return { type: 18, id: 1, component: { type, custom_id, id: 2, values } };
        }
        const value =
          answer ?? (type === ComponentType.Checkbox ? false : type === ComponentType.RadioGroup ? null : '');
        return { type: 18, id: 1, component: { type, custom_id, id: 2, value } };
      });
      const reply = modal.custom_id.startsWith('bug:') ? 'reply' : undefined;
      await dispatch(
        5,
        person,
        { custom_id: modal.custom_id, components, resolved: { attachments } },
        modal.message,
        reply,
      );
    },
    async stop() {
      server.close();
      await client.destroy();
    },
  };
}
