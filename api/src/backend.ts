/**
 * The backend boundary.
 *
 * THIS INTERFACE IS THE WHOLE POINT OF THE INDEXER. The frontend talks to one
 * client; behind it sits either the local dev chain or a real MAGI node. The
 * simulator deliberately does NOT imitate MAGI's GraphQL — keeping a partial
 * imitation in sync would be a second, subtly-wrong API, and the day it drifted
 * the frontend would break on deploy. The adapter lives here instead, where it
 * is typed and testable.
 */
import type {
  AccountView, ChainInfo, Content, GovernanceMember, LiquidityQuote, MintQuote,
  CommentMeta, PostMeta, PostVote, PostView, PublishResult, ResourceCredits, SwapDirection,
  SwapQuote, TxResult, TxStatus,
} from "./types.js";

/** A signer produces authorised transactions. */
export interface Signer {
  /** The account these transactions come from, e.g. "hive:lasseehlers". */
  readonly account: string;
  /**
   * Submit a call. On the dev chain this is unsigned; against MAGI it is
   * signed through Aioha and broadcast.
   */
  submit(entrypoint: string, args: string, opts?: SubmitOptions): Promise<TxResult>;
  /**
   * Move HBD between Hive L1 and MAGI. Optional, because only a real wallet
   * can: the simulator has no Hive side to bridge to.
   */
  depositHbd?(amount: number, asset?: "HBD" | "HIVE"): Promise<TxResult>;
  withdrawHbd?(amount: number, to?: string, asset?: "HBD" | "HIVE"): Promise<TxResult>;
  /** Withdraw mapped BTC to a real Bitcoin address, in satoshis. */
  withdrawBtc?(sats: bigint, to: string): Promise<TxResult>;
  /** Send HBD/HIVE or mapped BTC to another MAGI account. */
  sendNative?(to: string, amount: number, asset: "HBD" | "HIVE", memo?: string): Promise<TxResult>;
  sendBtc?(to: string, sats: bigint): Promise<TxResult>;
  /**
   * A swap on one of MAGI's own pools. Optional: it is a call to a FOREIGN
   * contract, so only a real wallet can make it.
   */
  magiSwap?(input: {
    router: string; payload: string; intents: unknown[]; rcLimit: number;
    /** Spending a MAPPED asset needs its mapping contract's allowance for
     *  the router — sent as an increaseAllowance op in the same transaction. */
    approve?: { contractId: string; payload: string; rcLimit: number };
  }): Promise<TxResult>;
  /**
   * Content-layer writes. Present on wallet signers only: the simulator keeps
   * its own content store, so the dev signer has no Hive to write to. A
   * backend that needs these and finds them absent must refuse, never skip —
   * registering a post whose body does not exist opens a payout window over
   * nothing.
   */
  publishToHive?(input: {
    permlink: string; title: string; body: string; tags: string[];
    summary?: string; image?: string | null;
  }): Promise<void>;
  publishCommentToHive?(input: {
    permlink: string; body: string; parentAuthor: string; parentPermlink: string;
  }): Promise<void>;
  /**
   * EDIT an article already on the content layer.
   *
   * On Hive an edit is the same `comment` operation with the same author and
   * permlink — there is no separate edit op — so this is `publishToHive` with
   * two differences that matter:
   *
   *  - It takes the post's existing `category` and sends it back unchanged.
   *    Hive refuses an operation that moves a comment to another parent, and a
   *    category cannot be changed after creation.
   *  - It is the WHOLE edit. Nothing on the chain is touched: window, payout
   *    mode and rshares froze when the post was registered, and re-registering
   *    would be refused anyway. An edit changes the text, never the money.
   */
  editOnHive?(input: {
    permlink: string; title: string; body: string; tags: string[];
    summary?: string; image?: string | null; category?: string;
    /** The post's existing `json_metadata`, MERGED into rather than replaced —
     *  another app's post keeps the fields it is paid on. */
    metadata?: Record<string, unknown>;
  }): Promise<void>;
  /**
   * EDIT a reply already on Hive: the same `comment` operation, same parent,
   * same permlink, new body. Like `editOnHive`, nothing on the chain is
   * touched. `metadata` is the reply's existing json_metadata and goes back
   * UNCHANGED — an edit fixes words, it claims nothing new.
   */
  editCommentOnHive?(input: {
    permlink: string; body: string; parentAuthor: string; parentPermlink: string;
    metadata?: Record<string, unknown>;
  }): Promise<void>;
  /**
   * Preferred when available: content write AND contract registration in one
   * signed Hive transaction — one wallet confirm, and atomic.
   */
  publishAndRegister?(input: {
    permlink: string; title: string; body: string; tags: string[];
    summary?: string; image?: string | null; window: number; payoutMode: number;
    /** Pending payouts riding along, as on a vote (see SubmitOptions.sideCalls). */
    sideCalls?: { entrypoint: string; args: string }[];
  }): Promise<TxResult>;
  commentAndRegister?(input: {
    permlink: string; body: string; parentAuthor: string; parentPermlink: string; payoutMode: number;
    sideCalls?: { entrypoint: string; args: string }[];
  }): Promise<TxResult>;
  /**
   * "Claim All" — several calls to the SAME entrypoint (one `<id>` arg each)
   * in one signed transaction, e.g. every pool tranche's claim_pool, or
   * every matured mint's claim_mint. Optional: bundling several calls into
   * one signature is a wallet-signer thing; the dev chain has no signature
   * to save, so client.ts falls back to looping individual calls there.
   */
  claimAllOf?(entrypoint: string, ids: number[]): Promise<TxResult>;
}

/** Per-call overrides a caller may pass when it knows more than the table. */
export interface SubmitOptions {
  /**
   * rc_limit for this call. MAGI freezes the FULL limit for five days, so a
   * caller that knows a cheaper path applies (a liquid-only or already
   * matured migration claim) should pass the smaller measured figure rather
   * than the worst case the table must assume.
   */
  rcLimit?: number;
  /**
   * Extra contract calls to ride along in the SAME signed transaction — one
   * wallet confirm. This is how payouts settle without a cron job or a bot:
   * every signed action the site sends carries up to `MaxSideCalls` pending
   * `payout`s for posts whose window has closed, chosen by the client from the
   * feed it already holds. Bounded, like `PiggybackDrain` for curation, so a
   * vote never becomes a gas bomb. Each rides with its own rc_limit.
   */
  sideCalls?: { entrypoint: string; args: string }[];
  /**
   * Calls to run BEFORE the user's call in the same signed transaction —
   * `advance` slices that close an accrual gap so the user's mint/claim is
   * not refused for lag. Each is its own MAGI transaction, so the progress
   * they make persists even if the user's own call is then refused. Planned
   * by `LasseCashClient.catchUp()` from `acc_day` and the pending expiry
   * counts; measured on the devnet 2026-08-22.
   */
  preCalls?: { entrypoint: string; args: string }[];
}

/** Upper bound on side calls per transaction. A product constant, not a tunable. */
export const MaxSideCalls = 2;

/**
 * Hive's own ceiling: an account may put at most FIVE custom_json operations
 * into one block ("Account X already submitted N custom json operation(s)
 * this block"). Every contract call is a custom_json, so no bundle the site
 * signs may carry more than this many calls — found live 2026-09-09 when
 * "Claim all" on seven tranches was refused by Hive before MAGI ever saw it.
 * A vote's companion Hive `vote` op is not a custom_json and does not count.
 */
export const HiveCustomJsonPerBlock = 5;

/**
 * How many wallet signatures a "claim all" of `n` positions will ask for.
 *
 * Hive refuses more than HiveCustomJsonPerBlock custom_json ops from one
 * account per block, so the batch goes out in chunks of that size — one
 * signature each. A user who is not told this in advance reads the second
 * Keychain popup as a fault or a double charge (Lasse, 2026-09-16).
 */
export function signaturesFor(n: number): number {
  return n <= 0 ? 0 : Math.ceil(n / HiveCustomJsonPerBlock);
}

/** One pool-moving contract call, exactly as the chain recorded it. */
/**
 * Every contract call one account has made, counted by action.
 *
 * The unit of the stats page: who has actually USED the chain, as opposed to
 * who merely holds a balance. Built by walking the contract's transactions and
 * attributing each call to its signer, because the contract itself cannot
 * enumerate accounts and keeps no per-account activity log — nor should it,
 * since that would be state written on every call for nobody's benefit.
 */
export interface AccountActivity {
  /** Fully qualified, `hive:alice`. */
  account: string;
  /** action name -> how many CONFIRMED calls. */
  actions: Record<string, number>;
  /** Total confirmed calls. */
  calls: number;
  /** ISO 8601 of the most recent confirmed call. */
  lastSeen: string;
}

/**
 * A pool call together with what the contract RETURNED for it. The return
 * value is the settled figure — `swapped for <out> HBD`, `added <lc> LASSECASH and
 * <hbd> HBD` (older entries say `LC`) — so a reader with no engine can still know exactly what each
 * call moved. `ok:false` entries moved nothing (a refused call's `ret` is
 * empty) and are kept so a consumer can count them.
 */
export interface PoolLedgerEntry extends PoolOp {
  /** The Hive transaction id, the trade's permanent public identifier. */
  txId: string;
  ok: boolean;
  ret: string;
}

export interface PoolOp {
  /** ISO 8601, UTC — when the transaction was anchored. */
  time: string;
  /** The Hive height this was anchored at. Needed to price an L-Share at the
   *  moment of the trade: the share rate is a function of height, not of time. */
  height: number;
  /** History carries the pre-rename swap names forever; see `canonicalAction`. */
  action: "add_liquidity" | "remove_liquidity" | "swap_lassecash_hbd" | "swap_hbd_lassecash" | "swap_lc_hbd" | "swap_hbd_lc";
  /** The pipe-delimited argument string, untouched. */
  payload: string;
  /**
   * Who signed it, fully qualified (`hive:alice`), or "" if the node gave no
   * signer. Swaps and liquidity calls move value, so they are ACTIVE-key ops
   * and name their signer in `required_auths` — but read both lists anyway:
   * assuming one of them is how discovery went blind to every real post and
   * vote on 2026-08-22.
   */
  signer: string;
}

/** One contract call this account signed, as the chain recorded it. */
export interface AccountOp {
  id: string;
  time: string;
  action: string;
  payload: string;
  status: "confirmed" | "failed" | "pending";
  /** The contract's return value, for calls that pay something out. */
  ret?: string;
  /** The contract the call was sent to, when the node says (it does for every call). */
  contract?: string;
}

/** Read access to chain state. */
export interface Backend {
  readonly name: string;
  chain(): Promise<ChainInfo>;
  account(name: string): Promise<AccountView>;
  state(keys: string[]): Promise<Record<string, string>>;
  /** Verdict on a broadcast transaction; the simulator answers CONFIRMED. */
  txStatus(txId: string): Promise<TxStatus>;
  /**
   * Pool-moving calls, oldest first: the raw material for a price chart.
   *
   * RAW, deliberately. This returns what the chain recorded — a time, an
   * action and its payload — and computes nothing. Turning that into
   * reserves and a price is a replay of the AMM, which belongs to the engine
   * (see `LasseCashClient.poolTrades`), never to an indexer writing the
   * constant-product formula a second time in TypeScript.
   */
  poolOps(limit?: number): Promise<PoolOp[]>;
  /**
   * Pool calls joined to their contract outputs, oldest first. Optional: only
   * a real node keeps outputs; the simulator's market data is the engine
   * replay in the browser.
   */
  poolLedger?(limit?: number): Promise<PoolLedgerEntry[]>;
  /**
   * What each `payout` call paid the author, keyed `author|permlink`, read
   * from the call's own return value. Absent for posts older than the walk
   * window — the UI must say "unknown", never "zero".
   */
  payoutLedger?(limit?: number): Promise<Map<string, { units: string; height: number; txId: string }>>;
  /** Confirmed contract calls grouped by signer. Optional: the simulator keeps
   *  no transaction log, so it cannot answer this. */
  activity?(limit?: number): Promise<AccountActivity[]>;
  /**
   * Liquid LASSECASH in base units: the token's balanceOf plus any legacy
   * `bal_` row not yet swept. Optional — the simulator has no token.
   */
  liquidBalance?(account: string): Promise<string>;
  /** One account's calls of these kinds, with the contract's return value. */
  accountCalls?(account: string, actions: string[]): Promise<import("./position-history.js").AccountCall[]>;
  /** This account's recent contract calls, newest first. Optional: the
   *  simulator keeps no transaction log. */
  accountOps?(account: string, limit?: number): Promise<AccountOp[]>;
  posts(limit?: number): Promise<PostView[]>;
  /**
   * The same list, CONTENT ONLY — no payout figures, and therefore no engine.
   *
   * Server rendering runs in an edge worker where the engine WASM is not
   * loaded, and it has no business showing money anyway: HTML is cached, and a
   * pending payout moves every block. This is the half of `posts()` that is
   * both cacheable and computable anywhere.
   */
  postsMeta(limit?: number): Promise<PostMeta[]>;
  /**
   * ONE post's registration by a direct key read, or null when it is not a
   * registered article (or is a reply). Optional: a backend without it makes
   * callers fall back to scanning `postsMeta()`, which is correct but slow —
   * on the live chain the scan made a cold post page take 1-8 s, and X's card
   * crawler gives up after a few seconds.
   */
  postMeta?(author: string, permlink: string): Promise<PostMeta | null>;
  /**
   * The REGISTERED replies under a post, content only, for the server-rendered
   * page (crawlers). Optional and cheap by contract: one Hive call for the
   * thread plus one state read. Hive-only replies are left out on purpose —
   * whether one shows depends on the threshold, which needs the engine, and
   * the engine does not run server-side.
   */
  commentsMeta?(author: string, permlink: string): Promise<CommentMeta[]>;
  /**
   * Who voted on a post, and with what weight.
   *
   * The contract cannot enumerate its own vote records — unbounded iteration
   * does not fit in the gas budget — so the two backends reach the same rows by
   * different routes: the simulator scans its keyspace, and MAGI rediscovers
   * the voters from transaction history before reading each record. Votes whose
   * curator has already been paid have no record left and are simply absent.
   */
  postVotes(author: string, permlink: string): Promise<PostVote[]>;
  content(author: string, permlink: string): Promise<Content | null>;
  /**
   * Publish an article and register it on-chain.
   *
   * Two steps behind one call: the body goes to the content layer (Hive in
   * production), then the contract is told a payout window has opened. A real
   * implementation signs both through Aioha.
   */
  publish(input: {
    title: string; body: string; summary: string; tags: string[];
    window: number; payoutMode: number; signer?: Signer;
    /** The author's chosen short link; empty derives one from the title. */
    permlink?: string;
    sideCalls?: { entrypoint: string; args: string }[];
  }): Promise<PublishResult>;
  /**
   * Edit an article's TEXT. The chain is not touched — see `Signer.editOnHive`.
   *
   * Takes the permlink rather than deriving one: the post already has an
   * address, and that address is the contract's key for it. Changing it would
   * orphan the rewards, so it is passed in and never recomputed.
   */
  editPost(input: {
    permlink: string; title: string; body: string; summary: string;
    tags: string[]; category?: string; metadata?: Record<string, unknown>;
    signer?: Signer;
  }): Promise<PublishResult>;
  /**
   * ONE registered post's money view, straight from its record — what a post
   * page needs, without assembling the whole feed. Null when no record exists
   * (unregistered, or a parentless vote-registered reply): the caller falls
   * back to `posts()`, which also knows tagged-but-unregistered posts.
   */
  postView?(author: string, permlink: string): Promise<PostView | null>;
  /**
   * Edit one of your own REPLIES — the text only. Hive op, no contract call,
   * no credits; window, payout mode and rshares stay frozen.
   */
  editComment(input: {
    permlink: string; body: string; parentAuthor: string; parentPermlink: string;
    metadata?: Record<string, unknown>; signer?: Signer; sender?: string;
  }): Promise<PublishResult>;
  /**
   * The registered REPLIES to one post.
   *
   * A comment is an ordinary post record with a parent (`comment` entrypoint),
   * so the money side is identical — the only reason this is not just a filter
   * over `posts()` is that neither backend can enumerate contract state. The
   * simulator scans its keyspace for records whose parent matches; MAGI
   * rediscovers `comment` calls from transaction history, exactly as it
   * rediscovers posts.
   *
   * Root posts are EXCLUDED from `posts()` and comments appear only here, so a
   * reply can never turn up in the feed or the sitemap as an article.
   */
  comments(author: string, permlink: string): Promise<PostView[]>;
  /**
   * Publish a reply and register it on-chain.
   *
   * Same two-step shape as `publish()` and for the same reason: the body goes
   * to the content layer first, the contract second. `permlink` is supplied by
   * the caller rather than derived here — it is the contract's KEY for the
   * reply, and both the content write and the registration must use the same
   * string or the reward attaches to nothing.
   */
  publishComment(input: {
    permlink: string; body: string;
    parentAuthor: string; parentPermlink: string; payoutMode: number; signer?: Signer;
    sideCalls?: { entrypoint: string; args: string }[];
  }): Promise<PublishResult>;
  /**
   * The `gov_board` accounts, their L-Shares, and their standing preferences.
   *
   * RAW ROWS, not a decision. What is IN FORCE for a parameter is the lower
   * median of the top ten's clamped preferences, and that is computed by
   * `engine.effectiveValue` from exactly these rows — the same code path the
   * contract runs in `EffectiveParam`, and the same reads a foreign dApp
   * contract makes against the frozen public ABI. A backend that returned "the
   * value" would be a second implementation of the median.
   *
   * Returns the WHOLE board, up to 20 candidates, not a pre-selected ten:
   * `shares` is what decides who holds a seat, and selecting outside the
   * engine would mean re-implementing its tie-break.
   */
  governance(paramKeys: string[]): Promise<GovernanceMember[]>;
  quoteSwap(direction: SwapDirection, amountUnits: string): Promise<SwapQuote>;
  quoteMint(amountUnits: string, days: number): Promise<MintQuote>;
  quoteLiquidity(amountUnits: string): Promise<LiquidityQuote>;
  /**
   * An account's resource credits, or null if the backend has no RC model.
   *
   * Null means UNKNOWN, not unlimited — callers that spend RC on a user's
   * behalf should treat it as "cannot verify" and stay conservative.
   */
  resourceCredits?(account: string): Promise<ResourceCredits | null>;
  /** The same meter on HIVE L1. Both must be alive for a post or a vote. */
  hiveResourceCredits?(account: string): Promise<ResourceCredits | null>;
  /** HIVE L1 balances — what a deposit to MAGI actually spends. */
  hiveBalances?(account: string): Promise<{ hbd: string; hive: string } | null>;
  /** Live reserves of one of MAGI's own pools (not ours). */
  magiPoolReserves?(contractId: string): Promise<{ r0: bigint; r1: bigint } | null>;
  /** A mapped-asset balance (BTC) in its own base units. */
  mappedBalance?(contractId: string, account: string): Promise<bigint | null>;

  /** Dev chains can move their own clock. Real nodes cannot; returns null. */
  advanceDays?(days: number): Promise<number | null>;
}

/** Thrown when a backend request fails. Carries the status for retry logic. */
export class BackendError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "BackendError";
  }
}
