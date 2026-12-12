import { readdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import type { Command } from './commands/_define.js';
import type { BotEvent } from './events/_define.js';
import type { BotContext } from './context.js';

async function importDefaults<T>(dirUrl: URL): Promise<T[]> {
  const dir = fileURLToPath(dirUrl);
  const files = (await readdir(dir))
    .filter((f) => /\.(ts|js)$/.test(f) && !f.endsWith('.d.ts') && !f.endsWith('.test.ts') && !f.endsWith('.test.js'))
    .filter((f) => !f.startsWith('_') && f !== 'index.ts' && f !== 'index.js')
    .sort();
  const out: T[] = [];
  for (const file of files) {
    const mod = (await import(pathToFileURL(path.join(dir, file)).href)) as { default?: T };
    if (!mod.default) throw new Error(`${path.join(dir, file)} has no default export`);
    out.push(mod.default);
  }
  return out;
}

export async function loadCommands(): Promise<Map<string, Command>> {
  const commands = await importDefaults<Command>(new URL('./commands/', import.meta.url));
  const map = new Map<string, Command>();
  for (const c of commands) {
    if (map.has(c.data.name)) throw new Error(`Duplicate command name: ${c.data.name}`);
    map.set(c.data.name, c);
  }
  return map;
}

export async function registerEvents(ctx: BotContext): Promise<number> {
  const events = await importDefaults<BotEvent>(new URL('./events/', import.meta.url));
  for (const e of events) {
    const handler = (...args: unknown[]) =>
      Promise.resolve(e.execute(ctx, ...args)).catch((err) => console.error(`[event:${e.name}] failed`, err));
    if (e.once) ctx.client.once(e.name, handler);
    else ctx.client.on(e.name, handler);
  }
  return events.length;
}
