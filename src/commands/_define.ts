import type {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import type { BotContext } from '../context.js';

export interface Command {
  /** A discord.js SlashCommandBuilder (or anything with name + toJSON). */
  data: { name: string; toJSON(): RESTPostAPIChatInputApplicationCommandsJSONBody };
  execute(ctx: BotContext, interaction: ChatInputCommandInteraction): Promise<void>;
  autocomplete?(ctx: BotContext, interaction: AutocompleteInteraction): Promise<void>;
}

/**
 * Every file in src/commands/ (except names starting with "_" and *.test.ts) is auto-loaded and must
 * `export default defineCommand({...})`. No central list to edit, so feature sessions never collide.
 */
export function defineCommand(command: Command): Command {
  return command;
}
