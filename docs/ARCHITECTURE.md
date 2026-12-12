# LeetCode Daily Bot: Architecture

A discord.js v14 bot (TypeScript, ESM, Node >= 22) that posts one LeetCode problem per day per guild, shows who solved it, and lets admins tune the difficulty pool and the rotation hour. Patterns follow hmes98318/Music-Disc: a command/event template, `.env` for secrets, zod-validated config, better-sqlite3 for persistence.

## Commands

```
npm run dev        # tsx watch
npm run typecheck  # tsc --noEmit
npm test           # node --test over src/**/*.test.ts
npm run build && npm start
```

## Layout

```
src/index.ts                 boot: config -> db -> client -> context -> events
src/config.ts                zod-validated env (foundation)
src/context.ts               BotContext passed to every command/event (foundation)
src/types.ts                 shared contracts (foundation, FROZEN for feature sessions)
src/db/database.ts           sqlite schema + repos (foundation, FROZEN for feature sessions)
src/utils/time.ts            Taipei rotation-window math (foundation, FROZEN)
src/loader.ts                auto-loads src/commands/*.ts and src/events/*.ts (foundation)
src/commands/_define.ts      defineCommand helper; each command file `export default defineCommand({...})`
src/events/_define.ts        defineEvent helper
src/events/ready.ts          registers slash commands, calls ctx.daily.start()
src/events/interactionCreate.ts  dispatches commands/autocomplete, central error reply
src/services/leetcode/       LeetCodeClient implementation       -> session `leetcode-api`
src/services/daily/          DailyService (scheduler, picking)   -> session `daily-rotation`
src/services/solve/          solve checking                      -> session `solve-status`
src/commands/<name>.ts       one file per top-level slash command
```

Files and folders starting with `_`, `*.test.ts`, and `index.ts` inside `commands/` or `events/` are skipped by the loader. There is no central command list, so feature sessions add files without editing shared ones.

## Time model

All instants are Unix seconds. Taipei is fixed UTC+8. A guild's "day" is the window `[start, start + 86400)` where `start` is Taipei wall-clock `rotateHour:00` (default 8, which equals LeetCode's own UTC 00:00 daily reset). `getRotationWindow(now, rotateHour)` returns `{ dayKey, start, end }`. `dayKey` (YYYY-MM-DD, Taipei date of the window start) is the primary key of a day's problem and of its solve records. Always use `utils/time.ts`; never hand-roll date math.

## Data flow

1. `DailyService` (timer per enabled guild) fires at each window end, picks an unused free problem from the guild's `difficultyPool` through `ctx.leetcode.listProblems`, saves it with `ctx.db.daily.save`, posts it to `settings.channelId`.
2. `/link` stores `UserLink` rows. `/status` asks the solve checker, which for each linked user calls `ctx.leetcode.getRecentAc`, keeps submissions with `windowStart <= timestamp < windowEnd` and `titleSlug === today.titleSlug`, and writes `solves` rows (idempotent).
3. Settings commands write `ctx.db.settings.update(...)`, then call `ctx.daily.reschedule(guildId)`.

## Ownership (no two sessions touch the same file)

| Session | Owns | Features |
| --- | --- | --- |
| foundation (parent) | everything not listed below | skeleton, contracts |
| `leetcode-api` | `src/services/leetcode/**`, `scripts/leetcode-smoke.ts` | data source for 1, 2 |
| `daily-rotation` | `src/services/daily/**`, `src/commands/daily.ts` | 1 daily auto update, 4 rotation timing |
| `solve-status` | `src/services/solve/**`, `src/commands/link.ts`, `unlink.ts`, `status.ts` | 2 who solved today |
| `guild-settings` | `src/commands/settings.ts` (one command with subcommands) | 3 difficulty pool, 4 rotation hour UI, channel, enable |

## Rules for feature sessions

- Do not edit foundation files or another session's files. If a contract has to change, say so in your final report; the parent applies it.
- Do not add dependencies. Available: discord.js, better-sqlite3, zod, node-cron, dotenv, tsx, typescript. Use the built-in `fetch`.
- Other sessions are editing the same folder, so `npm run typecheck` may show errors in files you do not own. Make sure none of the errors are in your files. Run your own tests with `node --import tsx --test <your test files>`.
- Write tests next to the code (`*.test.ts`, node:test) using fakes for `LeetCodeClient`, Discord, and the clock. No test may hit the network or need a Discord token.
- User-visible Discord text is Traditional Chinese (zh-TW). Keep strings as constants at the top of the file.
- Slash commands are guild-only (`setDMPermission(false)`); admin commands use `setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)` and also check at runtime.
- Never read or print `.env` or a real token.

## Open design points decided by the owning session (document the decision in a header comment)

- `daily-rotation`: behavior when `rotateHour` changes mid-day. Invariant: a guild is never announced twice for the same `dayKey`, and a restart or a missed timer catches up with at most one announcement.
- `solve-status`: when the oldest returned AC submission is newer than `windowStart`, the result for a user without a match is "unknown", not "not solved".
