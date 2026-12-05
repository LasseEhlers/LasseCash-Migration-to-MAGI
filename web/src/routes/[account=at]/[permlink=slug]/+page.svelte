<script lang="ts">
  /** Tags beyond the first 10 collapse — they reach other outposts without wallpapering the page. */
  let allTags = $state(false);
  /**
   * A single post — the CANONICAL URL, `/@author/permlink`.
   *
   * Two sources, because that is genuinely how it works: the body comes from
   * the CONTENT layer (Hive in production) and the reward figures come from the
   * CHAIN. What changed with SSR is only WHEN each arrives.
   *
   *  - The article is rendered on the SERVER and is present in the raw HTML.
   *    That is what makes the post readable by search engines and AI crawlers,
   *    which is the thing every Hive frontend gets wrong.
   *  - The money — pending payout, the vote slider, the voter list — still
   *    loads in the BROWSER, from the chain, exactly as before. It is per-user
   *    and it moves every block, so it must never be baked into cached HTML.
   *
   * "Registered on-chain but never published" stays a real state that renders,
   * not an error: publishing writes the article first and registers it second.
   */
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { chain, client } from "$lib/chain.svelte.js";
  import { displayName, durationWords, lc, shortDate } from "$lib/format.js";
  import { brokenImages, renderMarkdown } from "$lib/markdown.js";
  import Seo from "$lib/Seo.svelte";
  import Comments from "$lib/Comments.svelte";
  import Hbd from "$lib/Hbd.svelte";
  import PromoteForm from "$lib/PromoteForm.svelte";
  import PromotedBadge from "$lib/PromotedBadge.svelte";
  import VoteSlider from "$lib/VoteSlider.svelte";
  import VoterList from "$lib/VoterList.svelte";
  import { SITE_NAME, SITE_OG_IMAGE, SITE_URL, absolute, metaDescription, profileUrl, beforeMigration } from "$lib/site.js";
  import { PayoutMode, constants, type PostView } from "$api/index.js";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
  const a = $derived(data.article);
  /** Written before the move to MAGI: shown with a label, never in the lists. */
  const legacy = $derived(beforeMigration(a?.created));

  /** The chain half: fetched in the browser, never server-rendered. */
  let post = $state<PostView | null>(null);
  let loadingMoney = $state(true);
  let error = $state<string | null>(null);

  async function load() {
    try {
      // One record read, not the whole feed (5 Dec 2026). The client falls
      // back to the feed only for a post that is not registered yet.
      post = await client.postView(a.author, a.permlink);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      loadingMoney = false;
    }
  }
  /** False on the server and the first client render, so the crawler copy
   *  of the comments hydrates cleanly and then gives way to the live list. */
  let mounted = $state(false);
  onMount(() => { mounted = true; });
  onMount(load);

  const height = $derived(chain.info?.height ?? 0);
  /**
   * Has the chain's very first day closed?
   *
   * Emission is settled per whole closed day, so until then every pool is
   * empty and every pending figure is honestly zero. The day length comes
   * from the engine (a TESTWINDOWS build has 6-minute days), never from a
   * literal here — a hardcoded 28,800 would be wrong on the fast clock and
   * would silently outlive the one week this line is for.
   */
  const firstDayOpen = $derived.by(() => {
    const info = chain.info;
    if (!chain.ready || !info) return false;
    const perDay = Number(constants().heightsPerDay);
    if (!perDay) return false;
    return info.height - info.genesis_height < perDay;
  });
  /**
   * STRAIGHT AFTER AN EDIT, READ THE POST FROM HIVE RATHER THAN THE CACHE.
   *
   * This page is server-rendered with `max-age=60, stale-while-revalidate=600`
   * — which is right for readers (an article does not change, and the money is
   * never in the HTML) and wrong for exactly one person: the author who just
   * edited it. They would be served the cached copy, see their old text for
   * as much as ten minutes, conclude the edit failed, and sign it again.
   *
   * So the Save button returns here with `?edited`, and that one case fetches
   * the body from Hive in the browser and renders that instead. Nobody else's
   * caching changes, and the flag is dropped from the URL afterwards so the
   * canonical address is what gets shared and bookmarked.
   */
  let freshTitle = $state<string | null>(null);
  let freshBody = $state<string | null>(null);

  $effect(() => {
    if (!page.url.searchParams.has("edited")) return;
    void (async () => {
      try {
        const c = await client.content(a.author, a.permlink);
        if (c) { freshTitle = c.title; freshBody = c.body; }
      } catch {
        // The cached copy is still a copy of the post — showing it beats an error.
      }
      const clean = new URL(page.url);
      clean.searchParams.delete("edited");
      history.replaceState(history.state, "", clean.pathname + clean.search);
    })();
  });

  const rendered = $derived.by(() => {
    const body = freshBody ?? a.body;
    return body ? renderMarkdown(body) : "";
  });
  /** Signed in as this post's author — the only person Hive will let edit it. */
  const isAuthor = $derived(
    !!chain.account && chain.account.replace(/^hive:/, "") === a.handle,
  );
  const description = $derived(
    metaDescription(a.summary || `${a.title} — by @${a.handle} on ${SITE_NAME}.`),
  );
  // Falls back to the site's default share card when the author gave the
  // post no cover — a post with no thumbnail unfurled as a bare text box,
  // which reads as broken next to every other page's branded card.
  const cover = $derived(a.cover ? absolute(a.cover) : SITE_OG_IMAGE);

  /**
   * `Article` structured data.
   *
   * Built from CONTENT fields only. A crawler is being told who wrote this,
   * when, and which URL is the original — nothing about rewards, which would be
   * stale the moment it was serialised.
   */
  const schema = $derived({
    "@context": "https://schema.org",
    "@type": "Article",
    headline: a.title,
    description,
    author: {
      "@type": "Person",
      name: `@${a.handle}`,
      url: profileUrl(a.author),
    },
    ...(a.created ? { datePublished: a.created } : {}),
    image: [cover],
    url: a.canonical,
    mainEntityOfPage: { "@type": "WebPage", "@id": a.canonical },
    publisher: {
      "@type": "Organization",
      name: SITE_NAME,
      url: SITE_URL,
    },
    ...(a.tags.length ? { keywords: a.tags.join(", ") } : {}),
  });

  /** Set when Settle payout found the post already paid — usually by a side
   *  call riding on someone's vote. Nothing was signed; say so beside the
   *  button's old place instead of a red refusal further down the page. */
  let alreadySettled = $state(false);
  async function payout() {
    if (!post) return;
    const r = await chain.submit(() => client.payout(post!.author, post!.permlink));
    if (r && /already paid out/i.test(r)) { alreadySettled = true; error = null; }
    else error = r;
    await load();
  }

  /**
   * What this post paid its author, from the chain's own return value. Only
   * for paid-out posts, and only once — the walk is a few queries and the
   * figure never changes after payout.
   */
  let paidAuthor = $state<string | null>(null);
  $effect(() => {
    const p = post;
    if (!p?.paid_out || paidAuthor) return;
    client.postPayout(p.author, p.permlink)
      .then((r) => { if (r) paidAuthor = r.author; })
      .catch(() => {});
  });
</script>

<Seo
  title={a.title}
  {description}
  canonical={a.canonical}
  image={cover}
  type="article"
  {schema}
  published={a.created}
  author={`@${a.handle}`}
  tags={a.tags}
/>

<div class="grid">
  <a class="back" href="/">← Feed</a>

  {#if !a.registered && !a.published}
    <p class="empty"><strong>Not found.</strong> This post is not registered on-chain.</p>
  {:else}
    {#if legacy}
      <p class="legacy">
        <strong>Written before LasseCash moved to MAGI</strong> on 31 August 2026.
        There are no rewards on this page.
        <a href="https://hive.blog/@{a.handle}/{a.permlink}" target="_blank" rel="noopener">Read the original on Hive ↗</a>
      </p>
    {/if}
    <div class="row layout">
      <article class="panel article">
        <div class="meta">
          {#if a.window}
            <span class="pill {a.window === 'deep' ? 'info' : 'warn'}">{a.window}</span>
          {/if}
          <a class="author" href="/@{a.handle}">{displayName(a.author)}</a>
          {#if a.created}<span class="dim">{shortDate(a.created)}</span>{/if}
          {#if post?.payout_mode === PayoutMode.Burn}
            <!-- Amber, not red: a burn is the author's own deliberate,
                 permanent choice, already made — not value the reader is
                 actively losing right now. Same color PromotedBadge uses
                 for its own burn, for the same reason. -->
            <span class="pill warn">burns rewards</span>
          {:else if post?.payout_mode === PayoutMode.PowerUp}
            <span class="pill ok">100% minted</span>
          {/if}
          <PromotedBadge promoted={post?.promoted} />
          <!-- EDIT, for the author only. An edit is a Hive write and nothing
               else — the window, the payout mode and every vote already cast
               are frozen on chain — so it is offered next to the byline rather
               than among the reward controls, and it never appears on someone
               else's post. Hive would refuse anyone else in any case; this is
               only the affordance. -->
          {#if isAuthor}
            <a class="edit" href="/compose?edit=@{a.handle}/{a.permlink}">Edit</a>
          {/if}
        </div>

        <h1>{freshTitle ?? a.title}</h1>

        {#if a.published}
          <!-- renderMarkdown escapes before emitting any tag. Same renderer on
               the server and in the browser, so what a crawler reads is byte
               for byte what a reader sees. -->
          <div class="rendered" use:brokenImages>{@html rendered}</div>
        {:else}
          <p class="unpublished">
            Registered on-chain, but the body was never published to the content
            layer. The payout window is still open.
          </p>
        {/if}

        {#if a.tags.length}
          <div class="tags">
            {#each (allTags ? a.tags : a.tags.slice(0, 10)) as t (t)}<span class="tag">{t}</span>{/each}
            {#if a.tags.length > 10 && !allTags}
              <button class="tag more" onclick={() => (allTags = true)}>+{a.tags.length - 10} more</button>
            {/if}
          </div>
        {/if}

        <p class="raw">
          <a href="{a.path}.md" rel="alternate" type="text/markdown">read as markdown</a>
        </p>
      </article>

      <aside class="side">
        <div class="panel">
          <h2>Rewards</h2>
          {#if loadingMoney}
            <p class="auto dim">Reading the chain…</p>
          {:else if !post}
            <p class="auto dim">Not registered on-chain — nothing to pay out.</p>
          {:else if !post.registered}
            <!-- On Hive under the `lassecash` tag, by an author who clears the
                 viral threshold — so it is shown here. It has no contract
                 record yet, so there is no pending payout to show and no
                 window running. The vote below is what opens both. -->
            <p class="auto dim">
              <strong>Not registered yet</strong> — the first vote opens the
              7-day window.
            </p>
          {:else}
            <!-- The vote count opens the voter list in place. It sits above the
                 figures rather than inside the <dl>, because expanding it would
                 otherwise push a definition list open mid-row. -->
            <div class="voters"><VoterList {post} /></div>

            <dl>
              {#if post.paid_out}
                <dt>Status</dt><dd><span class="pill ok">paid out</span></dd>
                <!-- WHAT IT PAID. The contract keeps no total — it credits the
                     author, parks the curator pot and moves on — so the author
                     figure is read from the payout call's own return value and
                     is null for payouts older than the walk window. Whole
                     LASSECASH: at this size the decimals are noise, and the
                     exact figures are on chain for anyone who wants them. -->
                {#if paidAuthor}
                  <dt>{post.payout_mode === 2 ? "Burned to @null" : "To the author"}</dt>
                  <dd class="mono">
                    {lc(paidAuthor, 0)}
                    {#if post.payout_mode === 1}<small class="dim">— all of it into the monthly mint</small>
                    {:else if post.payout_mode === 2}<small class="dim">— the author took nothing</small>
                    {:else}<small class="dim">— 20% liquid, 80% into the monthly mint</small>{/if}
                  </dd>
                {/if}
                {#if Number(post.curator_pot) > 0}
                  <dt>To curators</dt>
                  <dd class="mono">{lc(post.curator_pot, 0)} <small class="dim">— owed to the curators, paid with their next vote or post</small></dd>
                {/if}
              {:else}
                <dt>Pending</dt>
                <dd class="mono gold">
                  {lc(post.pending_payout)}
                  <Hbd amount={post.pending_payout} block />
                </dd>
                {#if firstDayOpen && Number(post.pending_payout) === 0 && post.votes > 0}
                  <!-- Launch week only. Emission is settled as whole closed
                       DAYS, so before the chain's first day closes there is
                       nothing in the pool to divide and a voted post honestly
                       reads zero. Without this line that zero looks broken —
                       it is the first thing anyone checks after voting. -->
                  <dd class="hint">
                    Zero because the chain's first day has not closed yet — the
                    reward pools fill as each day settles, and this post's share
                    is already recorded in its votes.
                  </dd>
                {/if}
                <dt>Pays</dt>
                <dd class="mono">
                  {post.payable ? "window closed" : durationWords(post.payout_height - height)}
                </dd>
              {/if}
            </dl>
          {/if}
          <small class="dim">
            {#if post?.payout_mode === PayoutMode.Burn}
              The author's 75% is <b>burned to @null</b> — the author chose to
              take nothing. Curators still split 25% by vote weight.
            {:else if post?.payout_mode === PayoutMode.PowerUp}
              The author's 75% goes entirely into their monthly mint — nothing
              liquid now. Curators split 25% by vote weight.
            {:else}
              75% to the author, 25% split among curators by vote weight.
            {/if}
          </small>
        </div>

        {#if post}
          <div class="panel">
            <h2>{post.paid_out ? "Curation" : "Vote"}</h2>
            {#if !post.registered}
              <!-- Voting IS the registration — the contract registers an
                   author|permlink it does not recognise on the first vote. -->
              <VoteSlider {post} onvoted={load} />
            {:else if post.paid_out}
              <p class="auto">
                <strong class="green">Settled.</strong>
                {#if alreadySettled}<span class="dim">Another transaction paid it out first, so there was nothing to sign and nothing was spent.</span>{/if}
                The chain remembers what each curator is owed, so nobody has to
                claim anything: each share is paid with that curator's next vote,
                post or comment, or when they next visit in a new month. Anything
                still owed a year after payout returns to the reward pool.
              </p>
            {:else if post.payable}
              <button onclick={payout} disabled={chain.busy}>Settle payout</button>
              <small class="dim">
                Permissionless — an absent author must never strand their curators.
              </small>
            {:else}
              <VoteSlider {post} onvoted={load} />
            {/if}
          </div>
        {/if}

        <!-- Promotion burns LASSECASH against a post RECORD and a running
             window. Neither exists yet on an unregistered post, so the
             contract would refuse the call — the panel stays away until the
             first vote has opened the window. -->
        {#if post && post.registered && !post.parent_permlink}
          <div class="panel">
            <h2>Promote</h2>
            <p class="auto">
              Burn LASSECASH to buy this post a clearly labelled slot in
              Trending — every fifth row, ordered by burn, <strong>never above
              the voted posts</strong>. Money and votes are not mixed.
            </p>
            <div class="promote-slot">
              <PromoteForm {post} onpromoted={load} />
            </div>
          </div>
        {/if}

        {#if error}<div class="panel err">{error}</div>{/if}
      </aside>
    </div>

    <!-- Comments hang off the CHAIN half, not the server-rendered article: a
         reply's pending reward moves every block and must never be baked into
         cached HTML. A registered post with no replies still renders the box. -->
    {#if !mounted && data.comments?.length}
      <!-- FOR CRAWLERS: the registered replies, content only, in the HTML.
           Replaced by the live <Comments> the moment the page mounts, so a
           reader never sees both; no money figures, so the 60 s cache is
           safe (see +page.server.ts). -->
      <section class="panel ssr-comments">
        <h2>Comments</h2>
        {#each data.comments as c (c.author + "/" + c.permlink)}
          <article>
            <p class="dim"><a href={`/${displayName(c.author)}`}>{displayName(c.author)}</a>
              {#if c.parent_author !== a.author}→ {displayName(c.parent_author)}{/if}
              · <time datetime={c.created}>{shortDate(c.created)}</time></p>
            <div class="rendered">{@html renderMarkdown(c.body)}</div>
          </article>
        {/each}
      </section>
    {/if}
    {#if post && post.registered && !post.parent_permlink}
      <Comments {post} />
    {:else if post && !post.registered && !post.parent_permlink}
      <!-- The contract refuses a reply to an unregistered parent, so there
           is no box to offer — but a silently missing section reads as a
           bug (asked about the same day it shipped). Say why, and what
           opens it. -->
      <section class="panel">
        <p class="dim" style="margin:0">
          Comments open when the post is registered — the first vote registers
          it and starts its 7-day window.
        </p>
      </section>
    {/if}
  {/if}
</div>

<style>
  /* Quiet by default: an author sees their own post far more often than they
     edit it, so this sits at the weight of the date beside it until hovered. */
  .edit {
    font-size: 0.8rem;
    color: var(--dim);
    text-decoration: none;
    border: 1px solid var(--line);
    border-radius: 3px;
    padding: 0.05rem 0.4rem;
  }
  .edit:hover, .edit:focus-visible { color: var(--gold); border-color: var(--gold); }

  .legacy { margin: 0 0 1rem; padding: .6rem .9rem; border: 1px solid var(--gold-dim); border-radius: 4px;
            font-size: var(--t-sm); color: var(--dim); }
  .legacy strong { color: var(--gold); }
  .legacy a { text-decoration: underline; text-underline-offset: 2px; }
  .back { color: var(--cyan); font-family: var(--mono); font-size: var(--t-sm); }
  .layout { align-items: flex-start; }
  .article { flex: 1 1 600px; }
  .side { flex: 1 1 300px; display: flex; flex-direction: column; gap: 1rem; }
  .side button { width: 100%; margin-bottom: 0.5rem; }
  .auto { margin: 0; font-size: var(--t-sm); color: var(--dim); line-height: 1.6; }

  .meta { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; font-size: var(--t-sm); }
  .meta .author { font-weight: 700; color: var(--gold); font-family: var(--mono); }
  .meta .author:hover { text-decoration: underline; }

  .voters { margin-bottom: 0.7rem; }
  .promote-slot { margin-top: 0.6rem; }

  h1 { margin: 0.6rem 0 1rem; font-size: 1.65rem; line-height: 1.3; }

  .unpublished {
    color: var(--dim); font-size: var(--t-sm); background: var(--panel-2);
    border: 1px solid var(--line); border-radius: var(--r-sm); padding: 0.8rem;
  }

  .tags { display: flex; gap: 0.3rem; flex-wrap: wrap; margin-top: 1.2rem; }
  .tag {
    font-size: var(--t-micro); color: var(--dimmer); font-family: var(--mono);
    border: 1px solid var(--line-soft); padding: 0.1rem 0.42rem; border-radius: var(--r-sm);
  }
  .raw { margin: 1.2rem 0 0; font-size: var(--t-micro); font-family: var(--mono); }
  .raw a { color: var(--dimmer); }
  .raw a:hover { color: var(--cyan); }

  dl { display: grid; grid-template-columns: 1fr auto; gap: 0.4rem 1rem; margin: 0 0 0.6rem; }
  dt { color: var(--dim); font-size: var(--t-sm); }
  dd { margin: 0; text-align: right; }
  .err { color: var(--red); font-size: var(--t-sm); }

  .rendered { line-height: 1.75; font-size: 1rem; }
  .rendered :global(h1) { font-size: 1.35rem; margin: 1.4rem 0 0.55rem; }
  .rendered :global(h2) { font-size: 1.16rem; margin: 1.25rem 0 0.5rem; }
  .rendered :global(h3) { font-size: 1.02rem; margin: 1.1rem 0 0.45rem; }
  .rendered :global(a) { color: var(--cyan); text-decoration: underline; }
  .rendered :global(img) {
    max-width: 100%; height: auto; border-radius: var(--r-sm);
    display: block; margin: 1.1rem 0;
  }
  .rendered :global(blockquote) {
    margin: 1rem 0; padding: 0.4rem 0 0.4rem 0.9rem;
    border-left: 3px solid var(--gold-dim); color: var(--dim);
  }
  .rendered :global(pre) {
    background: #05070a; border: 1px solid var(--line); border-radius: var(--r-sm);
    padding: 0.75rem; overflow-x: auto; font-size: var(--t-sm);
  }
  .rendered :global(.embed) {
    position: relative; padding-bottom: 56.25%; height: 0;
    margin: 1.1rem 0; border-radius: var(--r-sm); overflow: hidden;
  }
  .rendered :global(.embed iframe) { position: absolute; inset: 0; width: 100%; height: 100%; }
</style>
