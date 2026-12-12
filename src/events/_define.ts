import type { BotContext } from '../context.js';

export interface BotEvent {
  /** A discord.js Events.* value, e.g. Events.ClientReady. */
  name: string;
  once?: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execute(ctx: BotContext, ...args: any[]): Promise<void> | void;
}

/** Files in src/events/ (except "_*" and *.test.ts) are auto-loaded and must `export default defineEvent({...})`. */
export function defineEvent(event: BotEvent): BotEvent {
  return event;
}
