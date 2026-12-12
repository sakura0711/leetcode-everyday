// Live smoke test for the LeetCode client. Read-only, polite (requests are spaced by the client).
// Usage: npx tsx scripts/leetcode-smoke.ts [username]
import { createLeetCodeClient } from '../src/services/leetcode/index.js';
import { ALL_DIFFICULTIES, LeetCodeApiError, LeetCodeUserNotFoundError } from '../src/types.js';
import type { Config } from '../src/config.js';

const config: Config = {
  discordToken: 'not-used',
  devGuildId: undefined,
  databasePath: ':memory:',
  defaultRotateHour: 8,
  defaultDifficultyPool: [...ALL_DIFFICULTIES],
  leetcodeBaseUrl: (process.env.LEETCODE_BASE_URL ?? 'https://leetcode.com').replace(/\/+$/, ''),
};

const client = createLeetCodeClient(config);
const username = process.argv[2];
let failed = false;

try {
  const started = Date.now();
  let sample;
  for (const difficulty of ALL_DIFFICULTIES) {
    const problems = await client.listProblems(difficulty);
    console.log(`${difficulty.padEnd(6)} free problems: ${problems.length}`);
    sample ??= problems[Math.floor(problems.length / 2)];
  }
  console.log(`(list loading took ${((Date.now() - started) / 1000).toFixed(1)}s)`);
  console.log('sample problem:', JSON.stringify(sample, null, 2));

  const two = await client.getProblem('two-sum');
  console.log('getProblem(two-sum):', two ? `${two.frontendId}. ${two.title} [${two.difficulty}] ${two.url}` : null);
  console.log('getProblem(no-such-problem-xyz):', await client.getProblem('no-such-problem-xyz'));

  if (username) {
    try {
      const subs = await client.getRecentAc(username);
      console.log(`recent AC for ${username}: ${subs.length} submission(s)`);
      for (const s of subs) {
        console.log(`  ${new Date(s.timestamp * 1000).toISOString()}  ${s.titleSlug}  (id ${s.id})`);
      }
      if (subs.length === 0) console.log('  (empty: the user exists but nothing is visible; treat as "unknown")');
    } catch (err) {
      if (err instanceof LeetCodeUserNotFoundError) console.log(`user not found: ${username}`);
      else throw err;
    }
  }
} catch (err) {
  failed = true;
  if (err instanceof LeetCodeApiError) console.error(`LeetCodeApiError (status ${err.status ?? 'n/a'}): ${err.message}`);
  else console.error(err);
}
process.exitCode = failed ? 1 : 0;
