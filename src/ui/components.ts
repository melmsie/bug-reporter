import {
  type APIFileUploadComponent,
  type APIMessageTopLevelComponent,
  ComponentType,
  type MessageFlags,
} from 'discord.js';
import {
  type ButtonComponent,
  container,
  type DisUIComponent,
  DisUISymbol,
  divider,
  fragment,
  type ImageComponent,
  type LabelChildComponent,
  resolveDisUI,
  section,
  type TextComponent,
  text,
  ui,
} from 'disui';

export function header(
  title: string,
  description: string | TextComponent,
  accessory: ImageComponent | ButtonComponent | null = null,
) {
  const details = typeof description === 'string' ? text(...description.split('\n')).size('sub') : description;
  return fragment(section([text(title).size('h3'), details], accessory), divider());
}

/** A short private message. */
export function info(information: string) {
  return ui(container(text(information))).ephemeral();
}

/** A bold question or label with the answer under it. */
export function field(name: string, value: string) {
  return text(text(name).bold(), value);
}

/** DisUI has no file upload component yet, so this adds one that fits inside its `label()`. */
export function fileUpload(id: string, options: Omit<APIFileUploadComponent, 'type' | 'custom_id'>) {
  return {
    [DisUISymbol]: {
      type: ComponentType.FileUpload,
      render: () => ({ custom_id: id, ...options }),
    },
  } as unknown as LabelChildComponent;
}

/**
 * Turns a DisUI component into message options for discord.js. DisUI's empty `attachments` list is left out
 * because Discord would delete the files on a message being edited. Nobody is pinged unless `ping` names them.
 */
export function message(component: DisUIComponent, { ping = [] }: { ping?: string[] } = {}) {
  const { data } = resolveDisUI(component);
  return {
    components: data.components as APIMessageTopLevelComponent[],
    // Ephemeral is only ever set on interaction replies, which is where discord.js allows it.
    flags: data.flags as MessageFlags.IsComponentsV2,
    allowedMentions: { users: ping },
  };
}

export function clip(value: string, max: number): string {
  return value.length <= max
    ? value
    : `${value
        .slice(0, max - 1)
        .trimEnd()
        .toWellFormed()}…`;
}

export function quote(value: string): string {
  return value
    .split('\n')
    .map(line => `> ${line}`)
    .join('\n');
}
