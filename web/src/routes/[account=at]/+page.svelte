<script lang="ts">
  /**
   * An account's public profile — `/@lasseehlers`.
   *
   * TWO HALVES, on purpose.
   *
   *  - The PUBLISHED WORK is server-rendered (`+page.server.ts`), so a profile
   *    is a real, indexable page rather than an empty shell. Titles, dates and
   *    summaries are in the HTML before JavaScript runs.
   *  - The FIGURES — L-Shares, balance, open mints, the consensus seat — load
   *    in the browser from the chain, because they are money and they move
   *    every block. Nothing on this page is derived in TypeScript; the chain
   *    computed all of it.
   *
   * L-Shares are the hero figure because they are the thing that matters about
   * an account: voting weight, a claim on the yield pool, and what puts it in
   * the governing top 10. The balance is just cash.
   */
  import { chain, client } from "$lib/chain.svelte.js";
  import { displayName, lc, shortDate, durationWords } from "$lib/format.js";
  import Seo from "$lib/Seo.svelte";
  import { SITE_NAME, SITE_OG_IMAGE, SITE_URL, metaDescription, profileUrl } from "$lib/site.js";
  import Hbd from "$lib/Hbd.svelte";
  import { lcToHbd, reservesAt, toBaseUnitArg, type AccountView, type Amount, type PoolTrade, type PostView } from "$api/index.js";
  import { postPath } from "$lib/site.js";
  import { coverImages, excerpt } from "$lib/markdown.js";
  import { SvelteSet } from "svelte/reactivity";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();

  /** The chain's qualified address, resolved on the server. */
  const account = $derived(data.account);

  let view = $state<AccountView | null>(null);
  let money = $state<PostView[]>([]);
  let loading = $state(true);
  let error = $state<string | null>(null);

  async function load(name: string) {
    loading = true;
    try {
      // The post LIST came from the server; this fetch is only for the reward
      // figures beside each one, plus the account's own totals.
      const [a, all] = await Promise.all([client.accountOf(name), client.posts(200)]);
      view = a;
      money = all.filter((p) => p.author === name);
      error = null;
      void loadPaid();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      loading = false;
    }
  }

  /**
   * WHAT A PAID-OUT POST EARNED. "paid out" alone hides the one figure the
   * author wants. The author's share comes from the payout call's own return
   * value (payoutLedger), and its HBD value at the pool price of THAT moment —
   * the same rule as the mint and pool cards. Loaded after the list, so a slow
   * history read never holds up the page.
   */
  let paid = $state(new Map<string, { lc: Amount; hbd: Amount | null }>());

  /**
   * The list shown. The server's, normally; the browser's own read when the
   * server answered before its list was ready (`data.partial`, a cold worker).
   */
  const shown = $derived(
    data.posts.length || !data.partial
      ? data.posts
      : money.map((p) => ({
          permlink: p.permlink,
          title: p.title || p.permlink,
          summary: p.summary || excerpt(p.body_excerpt ?? "", 200),
          covers: coverImages(p.body_excerpt ?? "").slice(0, 3),
          created: p.created_time,
          window: p.window,
          path: postPath(p.author, p.permlink),
        })),
  );
  /** Thumbnails that failed to load here; a post falls through to its next. */
  const deadCovers = new SvelteSet<string>();
  function thumb(p: { covers?: string[] }) {
    return (p.covers ?? []).find((u) => !deadCovers.has(u)) ?? null;
  }
  /** Hive's image proxy shrinks a cover to thumbnail size (2x for sharp screens). */
  const small = (u: string) => `https://images.hive.blog/192x128/${u}`;
  async function loadPaid() {
    const settled = money.filter((p) => p.paid_out);
    if (!settled.length) return;
    // HBD values need the engine; on a fresh load wait for it rather than
    // silently showing LASSECASH only.
    for (let i = 0; i < 100 && !chain.ready; i++) await new Promise((r) => setTimeout(r, 100));
    try {
      const [hits, pool] = await Promise.all([
        Promise.all(settled.map((p) => client.postPayout(p.author, p.permlink).catch(() => null))),
        client.poolTrades().catch(() => ({ trades: [] as PoolTrade[] })),
      ]);
      const next = new Map<string, { lc: Amount; hbd: Amount | null }>();
      settled.forEach((p, i) => {
        const h = hits[i];
        if (!h) return;
        const r = reservesAt(pool.trades, h.height);
        let v: Amount | null = null;
        try { v = r ? lcToHbd(toBaseUnitArg(h.author), toBaseUnitArg(r.lc), toBaseUnitArg(r.hbd)) : null; } catch { v = null; }
        next.set(p.permlink, { lc: h.author, hbd: v });
      });
      paid = next;
    } catch { /* the pill still says paid out */ }
  }

  // Covers the first load AND every later one: clicking a voter's name from
  // another profile changes only the parameter, so a mount-only fetch would
  // leave the previous account's figures on screen.
  $effect(() => { void load(account); });

  const height = $derived(chain.info?.height ?? 0);
  const rewards = $derived(new Map(money.map((p) => [p.permlink, p])));

  /**
   * Whether this account currently holds one of the ten governing seats.
   *
   * Read from the chain's own `consensus_group`, which the engine derives — the
   * page does no ranking of its own. Seats move as shares move, so this is a
   * statement about right now and nothing more.
   */
  const onCouncil = $derived(chain.info?.consensus_group.includes(account) ?? false);
  const isMe = $derived(chain.account === account);
  /** Positions: what is still running first, newest first within each, 7 shown. */
  const SHOW = 7;
  let allMints = $state(false);
  // Tabs (Lasse, 2026-12-13): Posts by default, Mints shows only positions.
  // The hash keeps a tab linkable (#mints) and survives a reload; more tabs
  // can join this list later.
  type Tab = "posts" | "mints";
  let tab = $state<Tab>("posts");
  function pick(t: Tab) {
    tab = t;
    history.replaceState(history.state, "", t === "posts" ? location.pathname + location.search : "#mints");
  }
  $effect(() => {
    const read = () => { tab = location.hash === "#mints" || location.hash === "#positions" ? "mints" : "posts"; };
    read();
    addEventListener("hashchange", read);
    return () => removeEventListener("hashchange", read);
  });
  let allLps = $state(false);
  const SHOW_POSTS = 20;
  let allPosts = $state(false);
  const mintList = $derived([...(view?.mints ?? [])].sort((a, b) =>
    Number(a.ended) - Number(b.ended) || b.id - a.id));
  const lpList = $derived([...(view?.tranches ?? [])].sort((a, b) =>
    Number(a.closed) - Number(b.closed) || b.id - a.id));
  const openMints = $derived((view?.mints ?? []).filter((m) => !m.ended).length);

  const description = $derived(
    metaDescription(
      data.postCount > 0
        ? `@${data.handle} publishes on ${SITE_NAME} — ${data.postCount} post` +
          `${data.postCount === 1 ? "" : "s"}. Earning LASSECASH from Proof-of-Brain rewards.`
        : `@${data.handle} on ${SITE_NAME} — LASSECASH balance, L-Shares and published work.`,
    ),
  );

  /** `ProfilePage` wrapping a `Person`. Content only; no figures. */
  const schema = $derived({
    "@context": "https://schema.org",
    "@type": "ProfilePage",
    url: profileUrl(account),
    mainEntity: {
      "@type": "Person",
      name: `@${data.handle}`,
      alternateName: displayName(account),
      identifier: account,
      url: profileUrl(account),
    },
    ...(data.posts.length
      ? {
          hasPart: data.posts.map((p) => ({
            "@type": "Article",
            headline: p.title,
            url: SITE_URL + p.path,
            datePublished: p.created,
          })),
        }
      : {}),
    isPartOf: { "@type": "WebSite", name: SITE_NAME, url: SITE_URL },
  });
</script>

<Seo
  title={`@${data.handle}`}
  {description}
  canonical={profileUrl(account)}
  type="profile"
  image={SITE_OG_IMAGE}
  {schema}
/>

<div class="grid">
  <section class="panel head">
    <div class="who">
      <h1 class="mono">{displayName(account)}</h1>
      <div class="badges">
        {#if onCouncil}
          <span class="pill warn">consensus seat</span>
        {/if}
        {#if isMe}<span class="pill info">you</span>{/if}
      </div>
      <nav class="tabs" aria-label="Profile sections">
        <button class="tab" class:on={tab === "posts"} aria-pressed={tab === "posts"} onclick={() => pick("posts")}>Posts</button>
        <button class="tab" class:on={tab === "mints"} aria-pressed={tab === "mints"} onclick={() => pick("mints")}>Mints</button>
      </nav>
    </div>

    <div class="hero">
      <!-- The full figure, no k-abbreviation: there is room, and the exact
           number IS the point of a hero (Lasse, 2026-09-03). The duplicate
           small line underneath went with it. -->
      <div class="value gold">{view ? lc(view.shares) : "—"}</div>
      <div class="cap">L-Shares</div>
    </div>
  </section>

  {#if error}
    <p class="empty"><strong>Could not read this account.</strong>{error}</p>
  {:else if loading && !view}
    <p class="empty">Loading…</p>
  {:else if view}
    <section class="stats">
      <div class="panel stat">
        <div class="label">Liquid</div>
        <div class="value">{lc(view.balance)}</div>
        <div class="sub">LASSECASH</div>
      </div>
      <div class="panel stat">
        <div class="label">Open mints</div>
        <div class="value">{openMints}</div>
        <div class="sub">time-locked position{openMints === 1 ? "" : "s"}</div>
      </div>
      <div class="panel stat">
        <div class="label">Thresholds</div>
        <div class="value {onCouncil ? 'green' : 'dim'}">{onCouncil ? "Seated" : "—"}</div>
        <div class="sub">
          {onCouncil
            ? "one of the ten standing preferences"
            : "L-Shares buy a seat, not extra weight in one"}
        </div>
      </div>
    </section>

  {/if}

  <!-- Every mint and pool position, each linking to its own card. Finished
       ones stay listed: a settled result is part of the account's record. -->
  {#if tab === "mints" && view && !(view.mints.length || view.tranches.length)}
    <section class="panel"><h2>Positions</h2><p class="dim">No mints or pool positions yet.</p></section>
  {/if}
  {#if tab === "mints" && view && (view.mints.length || view.tranches.length)}
    <section class="panel positions" id="positions">
      <h2>Positions</h2>
      <ul>
        {#each (allMints ? mintList : mintList.slice(0, SHOW)) as m (m.id)}
          <li>
            <a href="/@{data.handle}/mint/{m.id}">Mint #{m.id}</a>
            <span class="mono">{lc(m.principal, 2)}</span>
            <span class="dim">{m.days} days · {m.ended ? "finished" : m.claimable ? "ready to claim" : m.mature ? "matured" : "locked"}</span>
          </li>
        {/each}
        {#each (allLps ? lpList : lpList.slice(0, SHOW)) as t (t.id)}
          <li>
            <a href="/@{data.handle}/pool/{t.id}">Pool position #{t.id}</a>
            <span class="dim">{t.closed ? "withdrawn" : `open · day ${t.age_days}`}</span>
          </li>
        {/each}
      </ul>
      {#if mintList.length > SHOW || lpList.length > SHOW}
        <p class="more">
          {#if mintList.length > SHOW}<button class="link" onclick={() => (allMints = !allMints)}>{allMints ? "Fewer mints" : `Show all ${mintList.length} mints`}</button>{/if}
          {#if lpList.length > SHOW}<button class="link" onclick={() => (allLps = !allLps)}>{allLps ? "Fewer pool positions" : `Show all ${lpList.length} pool positions`}</button>{/if}
        </p>
      {/if}
    </section>
  {/if}

  {#if tab === "posts"}
  <section class="panel" id="posts">
    <h2>Posts</h2>
    <!-- Discovery walks the whole contract history since launch (2026-10-03:
         the old 31-day horizon dropped launch-week posts). The list is
         complete until history outgrows the page cap; the indexer takes over
         before that. -->
    {#if shown.length === 0 && data.partial && loading}
      <p class="empty dim">Reading the chain…</p>
    {:else if shown.length === 0}
      <p class="empty">
        <strong>No posts registered on LasseCash yet.</strong>
      </p>
    {:else}
      <ul class="posts">
        {#each (allPosts ? shown : shown.slice(0, SHOW_POSTS)) as p (p.permlink)}
          {@const m = rewards.get(p.permlink)}
          {@const img = thumb(p)}
          <li class:hasthumb={!!img}>
            {#if img}
              <a class="pthumb" href={p.path} tabindex="-1" aria-hidden="true">
                <img src={small(img)} alt="" loading="lazy" onerror={() => deadCovers.add(img)} />
              </a>
            {/if}
            <div class="pbody">
            <a href={p.path}>
              <span class="pill {p.window === 'deep' ? 'info' : 'warn'}">{p.window}</span>
              <span class="title">{p.title}</span>
            </a>
            <div class="line dim">
              <span>{shortDate(p.created)}</span>
              {#if m && !m.registered}
                <!-- Tagged on Hive, no contract record yet. It has no votes,
                     no window and no payout — showing zeroes for all three
                     would read as facts about the chain. -->
                <span class="dim">earns from the first vote</span>
              {:else if m}
                <span class="mono">{m.votes} vote{m.votes === 1 ? "" : "s"}</span>
                {#if m.paid_out}
                  <span class="pill ok">paid out</span>
                  {#if paid.get(p.permlink)}
                    {@const pd = paid.get(p.permlink)!}
                    <span class="mono gold">{lc(pd.lc, 2)} LASSECASH to the author</span>
                    {#if pd.hbd}<span class="mono">≈ {lc(pd.hbd, 3)} HBD when paid</span>{/if}
                  {/if}
                {:else}
                  <span class="mono gold">{lc(m.pending_payout)} LASSECASH</span>
                  <Hbd amount={m.pending_payout} />
                  <span>
                    {m.payable ? "window closed" : `pays in ${durationWords(m.payout_height - height)}`}
                  </span>
                {/if}
              {/if}
            </div>
            {#if p.summary}
              <p class="blurb">{p.summary}</p>
            {/if}
            </div>
          </li>
        {/each}
      </ul>
      {#if shown.length > SHOW_POSTS}
        <p class="more">
          <button class="link" onclick={() => (allPosts = !allPosts)}>{allPosts ? "Fewer posts" : `Show all ${shown.length} posts`}</button>
        </p>
      {/if}
    {/if}
  </section>
  {/if}
</div>

<style>

  .head { display: flex; align-items: center; gap: 1.4rem; flex-wrap: wrap; }
  .who { flex: 1 1 auto; min-width: 0; }
  h1 { margin: 0; font-size: var(--t-xl); letter-spacing: 0.02em; word-break: break-all; }
  .badges { display: flex; gap: 0.4rem; flex-wrap: wrap; margin-top: 0.45rem; }

  .hero { text-align: right; flex: 0 0 auto; }
  /* HERO NUMBER — the only glow on this page. */
  .hero .value {
    font-family: var(--mono); font-size: var(--t-hero); font-weight: 800;
    font-variant-numeric: tabular-nums; line-height: 1.15;
    text-shadow: var(--glow-gold);
  }
  .hero .cap {
    color: var(--dim); font-size: var(--t-micro); letter-spacing: 0.13em;
    text-transform: uppercase; font-weight: 700; font-family: var(--mono);
  }

  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 1rem; }
  @media (max-width: 720px) {
    .stats { grid-template-columns: 1fr 1fr; gap: 0.6rem; }
    .hero { text-align: left; }
  }
  .stat .value.dim { text-shadow: none; }

  .posts { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.9rem; }
  .posts li { border-bottom: 1px solid var(--line-soft); padding-bottom: 0.8rem; }
  .posts li:last-child { border-bottom: 0; padding-bottom: 0; }
  .posts a { display: flex; align-items: baseline; gap: 0.5rem; flex-wrap: wrap; }
  .posts a:hover .title { color: var(--gold); }
  .posts li.hasthumb { display: flex; gap: 0.9rem; align-items: flex-start; }
  .pbody { flex: 1 1 auto; min-width: 0; }
  .pthumb {
    flex: 0 0 96px; height: 64px; border-radius: 4px; overflow: hidden;
    background: #05070a; border: 1px solid var(--line-soft);
  }
  .pthumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
  @media (max-width: 560px) { .pthumb { flex-basis: 72px; height: 48px; } }
  .tabs { display: flex; gap: 0.6rem; margin-top: 0.9rem; }
  .tab {
    font-family: var(--mono); font-size: var(--t-sm); font-weight: 700; letter-spacing: 0.08em;
    text-transform: uppercase; color: var(--dim); background: transparent; cursor: pointer;
    border: 1px solid var(--line); border-radius: var(--r-sm); padding: 0.55rem 1.4rem;
  }
  .tab:hover { color: var(--cyan); border-color: var(--cyan); background: rgba(46, 230, 214, 0.06); }
  .tab.on { color: var(--gold); border-color: var(--gold); background: rgba(212, 175, 55, 0.08); }
  #positions, #posts { scroll-margin-top: 90px; }
  .title { font-weight: 700; font-size: var(--t-lg); line-height: 1.35; }
  .line {
    display: flex; gap: 0.7rem; flex-wrap: wrap; align-items: center;
    font-size: var(--t-tiny); margin-top: 0.3rem;
  }
  .blurb { margin: 0.35rem 0 0; color: var(--dim); font-size: var(--t-sm); line-height: 1.55; }
  .empty { padding: 1.2rem 1rem; }
  .positions ul { list-style: none; margin: 0; padding: 0; display: grid; gap: .35rem; }
  .positions li { display: flex; gap: .8rem; align-items: baseline; flex-wrap: wrap; font-size: .9rem; }
  .positions a { text-decoration: underline; text-underline-offset: 2px; min-width: 9rem; }
  .positions .mono { font-variant-numeric: tabular-nums; }
  .positions .more { margin: .7rem 0 0; display: flex; gap: 1.2rem; font-size: .85rem; }
  .positions .link { background: none; border: 0; padding: 0; font: inherit; color: var(--gold); text-decoration: underline; cursor: pointer; }
</style>
