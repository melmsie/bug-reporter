import { type FileUploadType, GuildPremiumTier, type Message } from 'discord.js';
import type { FileKind } from '../generated/prisma/client.ts';
import { logger } from '../logger.ts';

export type FileView = { name: string; kind: FileKind };
export type Upload = FileView & { data?: Buffer };
/** `kind` is set for files the bot already accepted, since a link alone doesn't say what they are. */
export type Source = { name: string; url: string; size?: number; contentType?: string | null; kind?: FileKind };

export const MAX_FILES = 10;
export const FILE_TYPES: FileUploadType[] = ['image', 'video', '.txt', '.log'];

const MEGABYTE = 1024 ** 2;
/** Files pass through the bot's memory, so this caps one report however big the server's limit is. */
const TOTAL_LIMIT = 100 * MEGABYTE;

/** Largest single file the bot can post in a server, which depends on its boosts. */
export function fileLimit(tier: GuildPremiumTier): number {
  if (tier === GuildPremiumTier.Tier3) {
    return 100 * MEGABYTE;
  }
  return (tier === GuildPremiumTier.Tier2 ? 50 : 20) * MEGABYTE;
}

/** Formats Discord can't preview, like HEIC photos, are kept as downloads. */
export function fileKind(name: string, contentType?: string | null): FileKind {
  if (/\.(png|jpe?g|gif|webp|avif|mp4|mov|webm)$/i.test(name)) {
    return 'MEDIA';
  }
  return /^(image|video)\//.test(contentType ?? '') || /\.(txt|log)$/i.test(name) ? 'DOCUMENT' : 'SKIPPED';
}

/** Discord rewrites unusual file names, which would break the card's `attachment://` links. */
export function safeName(name: string, taken: Set<string>): string {
  const cleaned = name.replace(/[^\w.-]+/g, '_').replace(/^[._-]+/, '');
  const dot = cleaned.lastIndexOf('.');
  const extension = dot > 0 ? cleaned.slice(dot) : '';
  const base = (dot > 0 ? cleaned.slice(0, dot) : cleaned).slice(0, 60) || 'file';
  let output = base + extension;
  for (let copy = 2; taken.has(output.toLowerCase()); copy++) {
    output = `${base}-${copy}${extension}`;
  }
  taken.add(output.toLowerCase());
  return output;
}

/** Never throws. A file that can't be kept comes back as SKIPPED so the card can still name it. */
export async function download(sources: Source[], limit: number, existing: string[] = []): Promise<Upload[]> {
  const taken = new Set(existing.map(name => name.toLowerCase()));
  let remaining = TOTAL_LIMIT;

  return Promise.all(
    sources.map(async (source): Promise<Upload> => {
      const name = safeName(source.name, taken);
      const kind = source.kind ?? fileKind(source.name, source.contentType);
      const size = source.size ?? 0;
      if (kind === 'SKIPPED' || size > limit || size > remaining) {
        return { name, kind: 'SKIPPED' };
      }
      remaining -= size;

      try {
        const response = await fetch(source.url, { signal: AbortSignal.timeout(60_000) });
        if (!response.ok) {
          throw new Error(`Discord returned ${response.status}.`);
        }
        return { name, kind, data: Buffer.from(await response.arrayBuffer()) };
      } catch (error) {
        logger.warn({ error, name }, 'Could not download a file');
        return { name, kind: 'SKIPPED' };
      }
    }),
  );
}

/**
 * Finds the files on a card. Discord leaves `attachments` empty on Components V2 messages, so their links
 * are only in the components. The old bot's cards have one screenshot in an embed instead.
 */
export function filesOn(message: Message): Source[] {
  const sources: Source[] = [];
  const add = (url: string) =>
    sources.push({ url, name: decodeURIComponent(new URL(url).pathname.split('/').at(-1)!) });

  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (value && typeof value === 'object') {
      const { media, file, components, items } = value as Record<string, unknown>;
      for (const link of [media, file] as ({ url?: string } | undefined)[]) {
        // Only the bot's own uploads. Status icons are links to Discord's emoji images.
        if (link?.url?.includes('/attachments/')) {
          add(link.url);
        }
      }
      walk(components);
      walk(items);
    }
  };
  walk(message.components.map(component => component.toJSON()));

  const screenshot = message.embeds[0]?.image?.url;
  if (screenshot) {
    add(screenshot);
  }
  return sources;
}
