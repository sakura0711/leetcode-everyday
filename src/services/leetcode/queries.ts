/**
 * LeetCode GraphQL queries used by the bot, VERIFIED LIVE against https://leetcode.com/graphql on 2026-12-11.
 * Everything below was checked with real read-only requests (about 60 in total, 1 s apart).
 *
 * Transport
 *   POST ${baseUrl}/graphql, JSON body {query, variables}. Headers sent: Content-Type: application/json,
 *   a desktop-Chrome User-Agent, Referer: ${baseUrl}/. No cookies, no credentials, no CSRF token needed.
 *   Responses: HTTP 200 JSON for normal results AND for "not found" results; HTTP 400 JSON {errors:[{message}]}
 *   for schema/variable validation errors. Cloudflare blocks (403 "error code: 1010", 429/"1015") were not
 *   triggered live; they are handled defensively (HTML or plain-text bodies -> LeetCodeApiError with status).
 *
 * 1. Problem list  (listProblems)
 *      query problemsetQuestionList($categorySlug: String, $limit: Int, $skip: Int, $filters: QuestionListFilterInput) {
 *        problemsetQuestionList: questionList(categorySlug: $categorySlug, limit: $limit, skip: $skip, filters: $filters) {
 *          total: totalNum
 *          questions: data { frontendQuestionId: questionFrontendId title titleSlug difficulty
 *                            paidOnly: isPaidOnly topicTags { name slug } }
 *        }
 *      }
 *    variables: { categorySlug: "", skip: 0, limit: 100, filters: { difficulty: "EASY" | "MEDIUM" | "HARD" } }
 *    - IMPORTANT: there is NO root field named `problemsetQuestionList` any more ("Cannot query field ... Did you
 *      mean problemsetQuestionListV2"). The old name only works as an ALIAS of `questionList`, as above.
 *      (`problemsetQuestionListV2` exists too; not used.)
 *    - `filters.difficulty` is the enum DifficultyEnum: UPPER-CASE only ("easy" -> HTTP 400 "Expected type DifficultyEnum").
 *    - MAX PAGE SIZE = 100. Larger `limit` values (500, 5000) are accepted but silently capped to 100 rows.
 *    - `skip` beyond `total` -> HTTP 200 with questions: [] (no error). Paging by skip += rows.length is stable.
 *    - Counts on 2026-12-11: no filter 4138, EASY 979, MEDIUM 2160, HARD 999; HARD had 199 paid-only
 *      (paidOnly is a real boolean, so it has to be filtered client-side). All slugs unique within a difficulty.
 *    - Row `difficulty` is capitalised ("Easy"/"Medium"/"Hard"); `frontendQuestionId` is a string ("1").
 *
 * 2. Single problem  (getProblem)
 *      query questionData($titleSlug: String!) {
 *        question(titleSlug: $titleSlug) { questionFrontendId title titleSlug difficulty isPaidOnly topicTags { name slug } }
 *      }
 *    - Unknown or empty slug -> HTTP 200 {"data":{"question":null}} (no `errors`). Paid-only problems still return metadata.
 *
 * 3. Recent accepted submissions  (getRecentAc)
 *      query recentAcSubmissions($username: String!, $limit: Int!) {
 *        recentAcSubmissionList(username: $username, limit: $limit) { id title titleSlug timestamp }
 *      }
 *    - `id` and `timestamp` are STRINGS ("2210886503", "1796572804" = Unix seconds). Newest first.
 *    - MAX = 20 rows. limit 50 -> 20 rows; limit 0 or -1 -> 20 rows (treated as "default"); the bot clamps to 1..20.
 *    - Usernames are case-insensitive ("LEE215" works).
 *    - An UNKNOWN user does NOT error: HTTP 200 {"data":{"recentAcSubmissionList":[]}}. The same empty list is returned for
 *      existing users whose recent submissions are not visible (verified: "leetcode", "neetcode" exist and return []).
 *      Therefore an empty list is verified with query 4 to tell "no such user" from "exists but nothing visible".
 *    - A private profile cannot be told apart from "no recent AC" (no account to test with): both return [] and the user
 *      exists. Consumers MUST treat an empty array as "unknown", never as "not solved".
 *
 * 4. User existence  (only used when the list in 3 is empty)
 *      query userPublicProfile($username: String!) { matchedUser(username: $username) { username profile { ranking } } }
 *    - Existing user: {"data":{"matchedUser":{"username":"LeetCode",...}}} (canonical capitalisation).
 *    - Unknown user: HTTP 200 {"errors":[{"message":"That user does not exist.", "path":["matchedUser"]}],"data":{"matchedUser":null}}
 *      -> the GraphQL `errors` array is present although the request is "fine"; the client treats data.matchedUser === null
 *      as LeetCodeUserNotFoundError before looking at errors.
 *
 * Error shapes
 *    - validation: HTTP 400 {"errors":[{"message":"Variable \"$username\" of required type \"String!\" was not provided.",...}]}
 *    - unknown field: HTTP 400 {"errors":[{"message":"Cannot query field \"x\" on type \"Query\"...}]}
 *    The client turns these into LeetCodeApiError(message, httpStatus).
 *
 * The daily-challenge query (activeDailyCodingChallengeQuestion) is intentionally not used: the bot picks its own problem.
 */

export const GRAPHQL_PATH = '/graphql';

/** Largest page the server returns for problemsetQuestionList (larger limits are silently capped). */
export const MAX_PAGE_SIZE = 100;
/** Largest number of rows recentAcSubmissionList returns. */
export const MAX_RECENT_AC = 20;

export const PROBLEM_LIST_QUERY = /* GraphQL */ `
  query problemsetQuestionList($categorySlug: String, $limit: Int, $skip: Int, $filters: QuestionListFilterInput) {
    problemsetQuestionList: questionList(categorySlug: $categorySlug, limit: $limit, skip: $skip, filters: $filters) {
      total: totalNum
      questions: data {
        frontendQuestionId: questionFrontendId
        title
        titleSlug
        difficulty
        paidOnly: isPaidOnly
        topicTags { name slug }
      }
    }
  }
`;

export const QUESTION_QUERY = /* GraphQL */ `
  query questionData($titleSlug: String!) {
    question(titleSlug: $titleSlug) {
      questionFrontendId
      title
      titleSlug
      difficulty
      isPaidOnly
      topicTags { name slug }
    }
  }
`;

export const RECENT_AC_QUERY = /* GraphQL */ `
  query recentAcSubmissions($username: String!, $limit: Int!) {
    recentAcSubmissionList(username: $username, limit: $limit) {
      id
      title
      titleSlug
      timestamp
    }
  }
`;

export const USER_EXISTS_QUERY = /* GraphQL */ `
  query userPublicProfile($username: String!) {
    matchedUser(username: $username) {
      username
      profile { ranking }
    }
  }
`;

// ---- raw response shapes (only the fields we read) ----

export interface RawTag {
  name?: string;
  slug?: string;
}

export interface RawListQuestion {
  frontendQuestionId?: string | number;
  title?: string;
  titleSlug?: string;
  difficulty?: string;
  paidOnly?: boolean;
  topicTags?: RawTag[] | null;
}

export interface ProblemListData {
  problemsetQuestionList?: { total?: number; questions?: RawListQuestion[] | null } | null;
}

export interface QuestionData {
  question?: {
    questionFrontendId?: string | number;
    title?: string;
    titleSlug?: string;
    difficulty?: string;
    isPaidOnly?: boolean;
    topicTags?: RawTag[] | null;
  } | null;
}

export interface RecentAcData {
  recentAcSubmissionList?: Array<{
    id?: string | number;
    title?: string;
    titleSlug?: string;
    timestamp?: string | number;
  }> | null;
}

export interface UserExistsData {
  matchedUser?: { username?: string } | null;
}
