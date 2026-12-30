import type { MessageComponentInteraction, ModalSubmitInteraction } from 'discord.js';
import type { DisUIComponent } from 'disui';

type Handler<Interaction> = (interaction: Interaction, ...args: string[]) => Promise<unknown>;
type UIContext<State, Key extends string> = {
  state: State;
  run: (key: Key, ...args: (string | number)[]) => string;
};

/**
 * A smaller take on Dank Memer's `menu()`. The state lives in the database, so custom IDs only carry
 * `menu:key:args` and old messages keep working after a restart.
 */
export interface Menu<State, Key extends string = never> {
  id: string;
  /** Handle a button or select. */
  on<K extends string>(key: K, handler: Handler<MessageComponentInteraction>): Menu<State, Key | K>;
  /** Handle a submitted form. A button can share its key with the form it opens. */
  form<K extends string>(key: K, handler: Handler<ModalSubmitInteraction>): Menu<State, Key | K>;
  ui(callback: (context: UIContext<State, Key>) => DisUIComponent): Menu<State, Key>;
  render(state: State): DisUIComponent;
  run: UIContext<State, Key>['run'];
  /** Returns false when the menu has no such key, such as a button from an older version. */
  handle(
    interaction: MessageComponentInteraction | ModalSubmitInteraction,
    key: string,
    args: string[],
  ): Promise<boolean>;
}

export function menu<State = void>(id: string): Menu<State> {
  const components = new Map<string, Handler<MessageComponentInteraction>>();
  const forms = new Map<string, Handler<ModalSubmitInteraction>>();
  let ui: ((context: UIContext<State, never>) => DisUIComponent) | undefined;

  const output: Menu<State> = {
    id,
    on(key, handler) {
      components.set(key, handler);
      return output as never;
    },
    form(key, handler) {
      forms.set(key, handler);
      return output as never;
    },
    ui(callback) {
      ui = callback;
      return output;
    },
    render(state) {
      if (!ui) {
        throw new Error(`The ${id} menu has no UI.`);
      }
      return ui({ state, run: output.run });
    },
    run: (key, ...args) => [id, key, ...args].join(':'),
    async handle(interaction, key, args) {
      if (interaction.isModalSubmit()) {
        const handler = forms.get(key);
        await handler?.(interaction, ...args);
        return !!handler;
      }
      const handler = components.get(key);
      await handler?.(interaction, ...args);
      return !!handler;
    },
  };

  return output;
}
