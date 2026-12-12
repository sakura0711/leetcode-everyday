/** LeetCode usernames: letters, digits, "_" and "-", 1-40 chars. */
export const USERNAME_MAX_LENGTH = 40;
const USERNAME_RE = /^[A-Za-z0-9_-]{1,40}$/;

export function isValidLeetCodeUsername(name: string): boolean {
  return USERNAME_RE.test(name);
}
