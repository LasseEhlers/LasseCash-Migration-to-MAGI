/**
 * The shapes the frontend consumes.
 *
 * Every field here was computed on-chain. If you find yourself wanting to add a
 * field the backend does not already provide, the fix is a backend quote
 * endpoint — not a calculation in TypeScript. See CLAUDE.md, golden rule.
 */
import type { Amount } from "./amount.js";

/** Content windows. Viral pays in 7 days, Deep in 30. */
export const Window = { Viral: 0, Deep: 1 } as const;

/**
 * The two swap entrypoints were RENAMED in the 2026-09 contract update, with
 * no alias kept (Lasse's call: one name on the frozen contract, not two).
 * Every transaction already on chain still carries the old name forever, so
 * every READER of history accepts both, and every SENDER uses the new. This
 * is the one place the old spelling is allowed to exist in this codebase.
 */
export const LegacyEntrypoint: Record<string, string> = {
  swap_lc_hbd: "swap_lassecash_hbd",
  swap_hbd_lc: "swap_hbd_lassecash",
};

/** An action name as the current contract spells it, old history included. */
export function canonicalAction(action: string): string {
  return LegacyEntrypoint[action] ?? action;
}
export type Window = (typeof Window)[keyof typeof Window];

/** Global chain position. */
export interface ChainInfo {
  height: number;
  timestamp: string;
  epoch: number;
  genesis_height: number;
  /**
   * The magi_token the core spends and credits — read from the core's own
   * `cfg_token`, never typed anywhere. This is THE canonical LASSECASH token
   * address: a throwaway's token initialised with the same symbol sits in
   * MAGI's public index beside it, so "which one is real" must be answered
   * by the frozen contract, not by a page someone maintains. Empty until the
   * ledger switch (2026-09-08) or on a chain without a token.
   */
  token_contract: string;
  settled_height: number;
  migrated_supply: Amount;
  /** Burned + claimable as committed at genesis; the hardcap figure. */
  snapshot_total: Amount;
  /** The burn half of the snapshot, fixed at genesis. NOT the same as
   *  total_burned, which also carries every burn since. */
  snapshot_burned: Amount;
  total_emitted: Amount;
  total_burned: Amount;
  total_shares: Amount;
  pool_lshare: Amount;
  pool_viral: Amount;
  pool_deep: Amount;
  /** The windows' live rshares totals — the denominator a vote's pool share divides against. */
  rsh_viral: Amount;
  rsh_deep: Amount;
  pool_liquidity: Amount;
  amm_lc: Amount;
  amm_hbd: Amount;
  amm_shares: Amount;
  /** Total loyalty-weighted shares across all open tranches. */
  amm_weight: Amount;
  consensus_group: string[];
}

/** One time-lock position, with every displayed figure precomputed. */
export interface MintView {
  id: number;
  principal: Amount;
  shares: Amount;
  start_height: number;
  days: number;
  maturity_height: number;
  maturity_time: string;
  mature: boolean;
  /**
   * Mature AND the maturity day has CLOSED, which is what the chain actually
   * requires. `mature` alone is height >= maturity, and on the maturity day
   * itself `claim_mint` is refused: "the day has not closed yet". The refusal
   * is deliberate (contract/state/mint.go, 2026-08-23) — claiming before the
   * day's checkpoint is written would hand one mint the whole day's emission.
   *
   * Show "ready to claim" and enable the button from THIS, never from
   * `mature`. Found 2026-09-07 on production, where mint #2 displayed "ready
   * to claim" and the chain refused it. It matters most on day 30, when every
   * migration mint matures together and the whole community presses at once.
   */
  claimable: boolean;
  good_accounting: boolean;
  can_arm_good_accounting: boolean;
  ended: boolean;
  pending_yield: Amount;
  /** What the owner receives if they claim right now. Engine-computed. */
  if_claimed_now: Amount;
  /** What would be slashed or bled away if they claimed right now. */
  slashed_if_claimed_now: Amount;
  /** Fraction of value surviving the post-maturity bleed, 1.0 = untouched. */
  bleed_remaining_pct: Amount;
}

/** One liquidity position. */
export interface TrancheView {
  id: number;
  shares: Amount;
  start_height: number;
  age_days: number;
  /** 1.00 fresh, rising to 1.90 at 90 days. */
  loyalty_multiplier: Amount;
  weight: Amount;
  closed: boolean;
  value_lc: Amount;
  value_hbd: Amount;
  /** What "Claim rewards" would pay right now. Engine-computed. */
  pending_reward: Amount;
  /**
   * Height of the last proof of life (deposit, or the last claim/withdraw
   * that touched this tranche) — the anti-zombie clock's zero point. Feed
   * this straight into `engine.trancheHealth(shares, last_touch, height)`;
   * it is a pure function of these two heights, so the frontend computes it
   * itself rather than waiting on a re-fetch.
   */
  last_touch: number;
}

/** Everything shown for one account. */
export interface AccountView {
  account: string;
  balance: Amount;
  shares: Amount;
  pending: Amount;
  /**
   * Curation claims queued for automatic settlement on the 1st.
   * Informational — the user never has to act on it.
   */
  pending_curation: number;
  /**
   * The epoch (calendar month) the pending balance is anchored to: it mints
   * once the chain's epoch is later than this. 0 = never anchored. Read from
   * the second field of the contract's `pend_` record.
   */
  pending_epoch?: number;
  mint_duration_days: number;
  hbd: number;
  /**
   * HIVE held on MAGI, in the same 1e8 base units as `hbd`.
   *
   * MAGI's balance record carries hbd, hive, hbd_savings and hive_consensus —
   * and NOTHING ELSE. Mapped assets like BTC are held by their own mapping
   * contracts and are not reported here, which is why the wallet shows a dash
   * for BTC rather than a zero: we do not know it, and a zero would be a
   * claim we cannot support.
   */
  hive: number;
  vote_power: { viral: Amount; deep: Amount };
  mints: MintView[];
  tranches: TrancheView[];
  is_consensus_member: boolean;
}

/** One post, with its payout position already worked out on the backend. */
export interface PostView {
  author: string;
  permlink: string;
  window: "viral" | "deep";
  created_height: number;
  created_time: string;
  payout_height: number;
  payout_time: string;
  rshares: string;
  /** 0 = 20/80 split, 1 = 100% to the monthly mint, 2 = burned. Author only. */
  payout_mode: number;
  /** Set when this is a COMMENT (a registered reply); empty for a root post. */
  parent_author: string;
  parent_permlink: string;
  /** Total LASSECASH burned to promote this post — buys a labelled slot. */
  promoted: Amount;
  title: string;
  summary: string;
  /** The opening of the article — enough for a cover image and a preview. */
  body_excerpt: string;
  /** The FULL body, when the backend already has it (a comment thread read
   *  in one request). Absent means "fetch it from the content layer". */
  body?: string;
  tags: string[] | null;
  votes: number;
  paid_out: boolean;
  /** True once the window has closed and anyone may trigger the payout. */
  payable: boolean;
  /** What the post would earn if it paid out right now. Engine-computed. */
  pending_payout: Amount;
  curator_pot: Amount;
  /** Height at which an unclaimed curator pot may be recycled. 0 until paid out. */
  curation_expires_at: number;
  /**
   * False for a post that exists on Hive under the `lassecash` tag but that
   * nobody has voted on yet.
   *
   * A tagged post whose AUTHOR clears the viral posting threshold is SHOWN here
   * before anyone registers it — that is the whole point of the tag — but it
   * has no contract record, so every economic field above is a zero rather than
   * a reading. The FIRST VOTE registers it (the contract's `vote` entrypoint
   * calls `registerForAuthor` on an unknown author|permlink), and from that
   * moment it is an ordinary viral post. Until then it earns nothing, and the
   * UI must say so instead of showing a 0.00000000 payout as if it were a
   * fact about the chain.
   */
  registered: boolean;
  /**
   * A Hive-only comment whose author is BELOW the comment threshold, shown
   * anyway because someone qualified replied to it — the reply is an
   * endorsement that imports its parent as context, so a conversation
   * LasseCash's rules let happen stays readable in full (decided 2026-09-03).
   * Absent everywhere else.
   */
  shown_for_context?: boolean;
  /** A Hive-only reply made of nothing but tip-bot commands (`!BEER !PIZZA`).
   *  Hidden behind a toggle on LasseCash; never counts toward visibility. */
  bot_commands?: boolean;
}

/**
 * A post's CONTENT metadata — everything except the money.
 *
 * Exists so that server rendering (canonical pages, the sitemap, RSS,
 * /llms.txt) can list posts without loading the economic engine. `PostView` is
 * the full picture and needs the engine for its payout figures; this is the
 * half that is safe to compute anywhere and safe to cache, because none of it
 * changes after the post is written.
 */
/**
 * A registered reply as a crawler sees it: CONTENT ONLY, no money. Rendered
 * into the post page's HTML so search engines and AI read the conversation;
 * rewards, votes and the reply box still hydrate in the browser.
 */
export interface CommentMeta {
  author: string;          // qualified, hive:alice
  permlink: string;
  parent_author: string;   // qualified
  parent_permlink: string;
  created: string;         // ISO, from Hive
  body: string;            // markdown, attacker-controlled: render escape-first
}

export interface PostMeta {
  author: string;
  permlink: string;
  window: "viral" | "deep";
  created_height: number;
  created_time: string;
  /** From the content layer; empty when only the registration is known. */
  title: string;
  summary: string;
  /** The opening of the article — enough to derive a cover image. */
  body_excerpt: string;
  tags: string[] | null;
  /** False for a Hive post under the `lassecash` tag with no contract record. */
  registered: boolean;
}

/**
 * One voter's recorded weight on a post.
 *
 * `rshares` is the raw 1e8-scaled vote weight the contract stored — a STRING,
 * because a popular post's total leaves JavaScript's safe integer range. It is
 * NOT a LASSECASH amount and must never be rendered as one.
 *
 * ⚠️ The record is DELETED when its curator is paid, so a settled post lists
 * fewer voters than its `votes` counter. That is the chain's own bookkeeping,
 * not a gap in this list — say so in the UI rather than papering over it.
 */
export interface PostVote {
  voter: string;
  /**
   * RAW BASE UNITS, exactly as the `pv_` record holds them — NOT a decimal
   * Amount like almost every other string in this file.
   *
   * The unlabelled `string` cost an hour on 2026-09-02: a caller ran it
   * through `toBaseUnitArg` a second time, multiplied it by 1e8, and the
   * derived weight silently fell outside 1..100 and read as "never voted".
   */
  rshares: string;
}

/** Result of submitting a transaction. */
export interface TxResult {
  ok: boolean;
  /** Diagnostic. Contains RAW BASE UNITS — never render this to a user. */
  msg: string;
  height: number;
  /**
   * Set by wallet signers: the Hive L1 transaction id. On MAGI, `ok` only
   * means Hive ACCEPTED the custom_json — the contract runs it 30–90 s later
   * and may refuse. `Backend.txStatus(txId)` reads the real verdict.
   */
  txId?: string | undefined;
}

/** The chain's verdict on a broadcast transaction. */
export interface TxStatus {
  status: "PENDING" | "CONFIRMED" | "FAILED" | "UNKNOWN";
  /** Error text for FAILED, when the node exposes it. */
  error?: string | undefined;
}

export interface SwapQuote {
  amount_in: Amount;
  amount_out: Amount;
  rate: Amount;
  price_impact_pct: Amount;
  reserve_in: Amount;
  reserve_out: Amount;
  ok: boolean;
  msg: string;
}

export interface MintQuote {
  principal: Amount;
  days: number;
  shares: Amount;
  share_rate: Amount;
  duration_multiplier: Amount;
  volume_multiplier: Amount;
  combined_multiplier: Amount;
  maturity_height: number;
  maturity_time: string;
  ok: boolean;
  msg: string;
}

export interface LiquidityQuote {
  lc_in: Amount;
  hbd_needed: Amount;
  shares: Amount;
  pool_share_pct: Amount;
  is_first_deposit: boolean;
  ok: boolean;
  msg: string;
}

/**
 * How an author's own reward is delivered. Set at publication, frozen with the
 * post, and applying to the AUTHOR only — curators always take the standard
 * split, because one person's choice must not dictate another's pay.
 */
export const PayoutMode = {
  /** 20% liquid now, 80% into the monthly mint. */
  Split: 0,
  /** 100% into the monthly mint. */
  PowerUp: 1,
  /** Destroyed. Recorded against total burned. */
  Burn: 2,
} as const;
export type PayoutMode = (typeof PayoutMode)[keyof typeof PayoutMode];

/** An article body. Lives off-chain — on Hive in production. */
export interface Content {
  title: string;
  body: string;
  summary: string;
  tags: string[] | null;
  /**
   * The Hive CATEGORY the post was created in — its `parent_permlink`.
   *
   * Needed only to EDIT a post, and load-bearing there: Hive refuses a comment
   * operation whose parent changed ("The parent of a comment cannot change"),
   * and a category is immutable from creation. So an edit must send back the
   * category the post already has, which for a post written on another
   * frontend is whatever ITS first tag was, not ours.
   *
   * Absent on the simulator, which has no categories.
   */
  category?: string;
  /**
   * When Hive recorded the post, ISO UTC. The only date an UNREGISTERED post
   * has: the contract's record supplies one for registered posts, a post that
   * never reached the contract has just this. Absent on the simulator.
   */
  created?: string;
  /**
   * The post's `json_metadata`, parsed — carried so an EDIT can merge into it
   * instead of replacing it. See `editMetadata`: another app's post keeps its
   * own identity fields, because those are what it gets paid on.
   */
  metadata?: Record<string, unknown>;
}

/** What publishing returns. */
export interface PublishResult {
  ok: boolean;
  msg: string;
  height: number;
  /** The slug the post was registered under — the contract's key for it. */
  permlink: string;
  /** Wallet signers: the L1 tx id of the contract registration (see TxResult). */
  txId?: string | undefined;
}

/**
 * An account's resource credits.
 *
 * RC is what a transaction actually costs on MAGI — there are no fees. Spending
 * it all leaves a user unable to post, vote or transfer, so any background work
 * the app does on their behalf has to leave them plenty.
 */
export interface ResourceCredits {
  /** Currently available. */
  amount: number;
  /** Ceiling, from staked balance. */
  max: number;
}

/**
 * One `gov_board` account as RAW STATE, ready to hand to the engine.
 *
 * ⚠️ THESE ARE BASE-UNIT STRINGS, not the decimal `Amount`s everything else in
 * this file carries. That is deliberate: they exist to be passed straight into
 * `engine.effectiveValue` and `engine.consensusGroup`, which is where the
 * median, the clamping and the top-10 ranking happen. Formatting them on the
 * way through would mean converting back before the engine could use them, and
 * every conversion is a chance to lose a base unit.
 *
 * `preferences[key]` is null when that member has never voted on that
 * parameter. Absent is NOT zero — the engine skips a non-voter rather than
 * counting them at the floor.
 */
export interface GovernanceMember {
  /** Fully qualified, e.g. `hive:lasseehlers` — never a bare name. */
  account: string;
  /** `shr_<account>`: HELD L-Shares, which is what decides who holds a seat. */
  shares: string;
  preferences: Record<string, string | null>;
}

/** Swap direction. */
export type SwapDirection = "lc_hbd" | "hbd_lc";

/** Contract entrypoints, exactly as the WASM exports them. */
export const Entrypoint = {
  Transfer: "transfer",
  Burn: "burn",
  /** fund <target>|<amount> — feed a reward pool from the caller's balance (target: pob|viral|deep|liquidity|lshare|all). */
  Fund: "fund",
  Settle: "settle",
  Mint: "mint",
  ClaimMint: "claim_mint",
  GoodAccounting: "good_accounting",
  SetDuration: "set_duration",
  SettlePending: "settle_pending",
  Promote: "promote",
  SetParam: "set_param",
  Post: "post",
  Comment: "comment",
  PromotePost: "promote_post",
  Vote: "vote",
  Payout: "payout",
  ClaimCuration: "claim_curation",
  AddLiquidity: "add_liquidity",
  RemoveLiquidity: "remove_liquidity",
  ClaimPool: "claim_pool",
  SwapLassecashHbd: "swap_lassecash_hbd",
  SwapHbdLassecash: "swap_hbd_lassecash",
  ClaimMigration: "claim_migration",
  RecordBurn: "record_burn",
} as const;
export type Entrypoint = (typeof Entrypoint)[keyof typeof Entrypoint];

/**
 * An account's permanent migration receipt — the `mig_<account>` key.
 *
 * Written once and never rewritten: by a claim, by `record_burn`, or by the
 * old push-model batches. Its PRESENCE is the one-credit guard, so a non-null
 * result means "this account is done, whatever it holds now".
 */
export interface MigrationRecord {
  /** True when the account did not qualify and its holdings went to @null. */
  burned: boolean;
  /** What it held on Hive-Engine at the snapshot. */
  liquid: Amount;
  staked: Amount;
}

/** Governable parameter keys, with their hardcoded bounds enforced on-chain. */
export const Param = {
  VolumeStart: "mint.volume_start",
  VolumeEnd: "mint.volume_end",
  PostThresholdViral: "post.threshold_viral",
  PostThresholdDeep: "post.threshold_deep",
  PostThresholdComment: "post.threshold_comment",
  PromoteMinBurn: "promote.min_burn",
  // No swap-fee key: the LASSECASH:HBD fee is hardcoded to zero, not governed.
} as const;
export type Param = (typeof Param)[keyof typeof Param];

/**
 * One event in the pool's history, with the price it left behind.
 *
 * Built by replaying the chain's own calls through the engine — see
 * `LasseCashClient.poolTrades` for why it is a replay and not a reading.
 */
export interface PoolTrade {
  /** ISO 8601, UTC. */
  time: string;
  /** Hive height, so an L-Share can be priced at the moment of the trade. */
  height: number;
  /**
   * What ONE L-Share cost in HBD at this point — the exact share rate at this
   * height, converted at the reserves this trade left behind. Null before the
   * pool has both sides.
   */
  shareHbd: Amount | null;
  /**
   * `open` is the deposit that set the price. `deposit` and `withdraw` move
   * DEPTH only — they never move the price, which is why they are named apart
   * from the two that do. Both used to be one value, `liquidity`, and the
   * table could not tell money going in from money coming out.
   */
  side: "open" | "deposit" | "withdraw" | "sell" | "buy";
  amountIn: Amount;
  amountOut: Amount;
  lcReserve: Amount;
  hbdReserve: Amount;
  /** HBD per LASSECASH, after this event. */
  price: Amount;
  /** Who signed the trade, fully qualified. Public on-chain data. */
  trader: string;
}
