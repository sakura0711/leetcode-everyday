import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import type { BotContext } from '../context.js';
import ready from './ready.js';

describe('ready event', () => {
  it('starts the daily schedule even when command registration fails', async () => {
    const logged = mock.method(console, 'error', () => {});
    mock.method(console, 'log', () => {});
    let started = 0;
    const ctx = {
      commands: new Map(),
      config: { devGuildId: undefined },
      daily: { start: () => void started++ },
    } as unknown as BotContext;
    const client = {
      user: { tag: 'bot#0000' },
      application: { commands: { set: async () => Promise.reject(new Error('boom')) } },
    };

    await ready.execute(ctx, client);

    assert.equal(started, 1);
    assert.equal(logged.mock.callCount(), 1);
    mock.restoreAll();
  });
});
