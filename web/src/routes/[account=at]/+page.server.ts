/**
 * Server load for a profile page: `/@name`.
 *
 * Renders the author's PUBLISHED WORK on the server — titles, dates and
 * summaries — so a profile is a real page to a crawler rather than an empty
 * container. The account's own figures (L-Shares, balance, seat) are not
 * touched here: they are money, they move every block, and they hydrate in the
 * browser out of the chain exactly as before.
 *
 * ⚠️ THERE IS NO AUTHOR INDEX. The contract cannot enumerate its own posts, so
 * this filters the newest 200 the indexer can discover — a prolific author will
 * look quieter than they are once their work falls off that list. The fix is an
 * indexer-side author index, not a bigger limit.
 */
import type { PageServerLoad } from "./$types";
import { listPosts, getContent, CONTENT_CACHE } from "$lib/server/content.js";
import { bareName, postPath } from "$lib/site.js";
import { coverImages, excerpt } from "$lib/markdown.js";

/**
 * ⚠️ THE SAME TIME LIMIT AS THE FEED (found 2026-11-09). Lasse's own profile
 * took 43 s to answer on a cold worker: this load waited for the whole post
 * list, the exact hang the feed was cured of on 2026-10-18. The browser reads
 * the same list itself (`money` in the page) and shows it when the server had
 * none, so a navigation answers within LIMIT_MS and a document within
 * DOC_LIMIT_MS. A short answer is not cached, so the next request tries again.
 */
const LIMIT_MS = 1500;      // client navigation
const DOC_LIMIT_MS = 7000;  // full document: wait longer for crawlers, but never hang

export const load: PageServerLoad = async (event) => {
  const raw = decodeURIComponent(event.params.account).replace(/^@/, "");
  const account = raw.includes(":") ? raw : `hive:${raw}`;
  // ⚠️ A profile must never be a 500 (2026-11-17: every profile with posts
  // answered "Internal Error" on Cloudflare while the same build worked
  // locally). The browser fills the list in itself, so a failure here degrades
  // to the same empty-and-partial answer as a slow list. The header names the
  // cause for diagnosis; it carries no money and no private data.
  try {
    return await profileLoad(event, account);
  } catch (e) {
    event.setHeaders({ "cache-control": "no-store", "x-profile-error": String((e as Error)?.message ?? e).slice(0, 200).replace(/[^\x20-\x7e]/g, "?") });
    return { account, handle: bareName(account), posts: [], postCount: 0, partial: true };
  }
};

async function profileLoad(
  { setHeaders, isDataRequest }: Parameters<PageServerLoad>[0],
  account: string,
) {

  const late = Symbol("late");
  const r = await Promise.race([
    listPosts(200),
    new Promise<typeof late>((res) => setTimeout(() => res(late), isDataRequest ? LIMIT_MS : DOC_LIMIT_MS)),
  ]);
  if (r === late) {
    setHeaders({ "cache-control": "no-store" });
    return { account, handle: bareName(account), posts: [], postCount: 0, partial: true };
  }
  const mine = r.filter((p) => p.author === account);

  // Every post is listed (the page shows 20 and a "Show all" button), but
  // bodies are fetched only for the newest handful: against MAGI each one is a
  // separate Hive call, and a Worker page view has 50 subrequests in all.
  const withBodies = await Promise.all(
    mine.map(async (p, i) => {
      const c = p.summary || i >= 20 ? null : await getContent(p.author, p.permlink);
      return {
        permlink: p.permlink,
        title: c?.title || p.title || p.permlink,
        summary: p.summary || excerpt(c?.body ?? p.body_excerpt ?? "", 200),
        /** Small thumbnail candidates, best first; the page skips dead ones. */
        covers: coverImages(p.body_excerpt || c?.body || "").slice(0, 3),
        created: p.created_time,
        window: p.window,
        path: postPath(p.author, p.permlink),
      };
    }),
  );

  setHeaders({ "cache-control": CONTENT_CACHE });
  return {
    account,
    handle: bareName(account),
    posts: withBodies,
    /** How many the indexer found in total, before the body cap above. */
    postCount: mine.length,
    /** True when the list was not ready in time; the browser fills it in. */
    partial: false,
  };
}
