/** A post counts as a merge only when [merged] is its first word (as `check` and the team rules read tags). */
const MERGED_RE = /^\s*\[merged\]/i;
const CLEANED_RE = /^\s*\[cleaned\]/i;

/**
 * Says whether a thread's work is over: an agent posted `[merged]`, and after the latest one every
 * agent still holding a brief on the thread posted `[cleaned]`. `wt done` deletes an unverified
 * brief but keeps a verified one, so the `[cleaned]` posts, not the brief rows, mark who is done.
 * @param posts - every post of the thread (id, author, body)
 * @param briefs - the thread's remaining briefs
 * @returns true when the thread can be marked done
 */
export function threadFinished(
  posts: Array<{ id: number; author_id: string; body: string }>,
  briefs: Array<{ agent_id: string }>
): boolean {
  const merged = posts.filter((p) => p.author_id !== "human" && MERGED_RE.test(p.body)).at(-1);
  if (!merged) return false;
  const cleanedBy = new Set(
    posts.filter((p) => p.id > merged.id && CLEANED_RE.test(p.body)).map((p) => p.author_id)
  );
  if (cleanedBy.size === 0) return false;
  return briefs.every((b) => cleanedBy.has(b.agent_id));
}
