/**
 * Hive wallet signing, via Aioha.
 *
 * Aioha is a thin adapter over the wallets users already have — Keychain,
 * HiveAuth, PeakVault, HiveSigner. **No key ever reaches us.** The user's
 * wallet holds it, shows them what they are signing, and returns a signature.
 * There is nothing for LasseCash to store or protect.
 *
 * It covers BOTH chains we need, which is why there is no second signing path:
 *   - `vscCallContract` signs a MAGI contract call
 *   - `comment` publishes an article to Hive
 *   - `signMessage` produces the signature Hive's image server requires
 *
 * KEY TYPES MATTER. Posting authority covers content and image upload; it
 * cannot move funds. Anything touching value uses ACTIVE authority, so a site
 * compromise cannot drain an account that only ever granted posting.
 */
import { Aioha, Asset as HiveAsset, KeyTypes, Providers } from "@aioha/aioha";
import { BackendError, HiveCustomJsonPerBlock, MaxSideCalls, type Signer, type SubmitOptions } from "./backend.js";
import { commentMetadata, editMetadata, postMetadata } from "./hive-metadata.js";
import type { TxResult } from "./types.js";
import { magiFetch } from "./magi-nodes.js";

export { KeyTypes, Providers };

/** Which wallets to offer. */
export interface AiohaOptions {
  /** The deployed LasseCash contract id on MAGI. */
  contractId: string;
  /** MAGI node GraphQL endpoint, for free pre-flight simulation. */
  chainUrl?: string;
  /** MAGI network id. Omit for mainnet. */
  netId?: string;
  /**
   * RC ceiling for a contract call.
   *
   * MAGI has no fees — RC is the entire cost — so this is the user's spending
   * limit for one call, not a gas price. Too low and legitimate calls fail;
   * too high and a buggy call can eat an account's whole meter.
   */
  rcLimit?: number;
  keychain?: boolean;
  /** HiveAuth needs app metadata to show the user who is asking. */
  hiveAuth?: { name: string; description?: string; icon?: string } | false;
  /**
   * The canonical origin, e.g. `https://lassecash.com`.
   *
   * Written into every published post's `canonical_url` so that peakd, ecency
   * and every other Hive frontend point their canonical tag back here. The
   * indexer must not hardcode the site's address, so the frontend passes it in.
   */
  siteUrl?: string;
  peakVault?: boolean;
  hiveSigner?: { app: string; callbackURL: string; scope: string[] };
}

/** A wallet the user can pick. */
export interface WalletOption {
  id: Providers;
  label: string;
  /** False when the wallet is not installed or otherwise unavailable. */
  available: boolean;
}

/**
 * MAGI addresses are qualified (`hive:alice`, `did:pkh:…`); Aioha hands us a
 * bare Hive name. Every node query that names an account must qualify it —
 * the node either refuses a bare name outright (simulateContractCalls) or
 * answers a wrong-but-plausible zero for it (getAccountRC).
 */
export function qualifyAuth(account: string): string {
  return account.includes(":") ? account : `hive:${account}`;
}

/**
 * Creates and holds one Aioha instance.
 *
 * One per app: Aioha keeps session state, and a second instance would silently
 * disagree with the first about who is logged in.
 */
/** Milli-HBD as the "1.234" string a `transfer.allow` intent must carry. */
function milliLimitStr(milli: bigint): string {
  return `${milli / 1000n}.${(milli % 1000n).toString().padStart(3, "0")}`;
}

export class AiohaWallet {
  readonly aioha: Aioha;
  readonly #contractId: string;
  readonly #rcLimit: number;
  /** Canonical origin written into every published post. */
  readonly siteUrl: string;

  readonly #netId: string;
  readonly #chainUrl: string | undefined;
  #tokenContractId: string | undefined;
  #tokenChecked = false;

  constructor(opts: AiohaOptions) {
    this.aioha = new Aioha();
    this.#contractId = opts.contractId;
    this.siteUrl = (opts.siteUrl ?? "https://lassecash.com").replace(/\/+$/, "");
    // ⚠️ The limit itself is FROZEN for MAGI's 5-day RC thaw, not just what
    // the call uses. A generous default here would quietly lock users out of
    // the chain for days after a handful of transactions.
    this.#rcLimit = opts.rcLimit ?? 1_500;

    if (opts.keychain !== false) this.aioha.registerKeychain();
    if (opts.hiveAuth !== false) {
      // The name is shown in the user's authenticator, so it must identify us.
      this.aioha.registerHiveAuth(
        opts.hiveAuth ?? { name: "LasseCash", description: "AnCap society tools" },
      );
    }
    if (opts.peakVault !== false) this.aioha.registerPeakVault();
    if (opts.hiveSigner) this.aioha.registerHiveSigner(opts.hiveSigner);
    this.#netId = opts.netId ?? "vsc-mainnet";
    // Undefined = the public nodes with failover (see magi-nodes.ts).
    this.#chainUrl = opts.chainUrl;
    if (opts.netId) this.aioha.vscSetNetId(opts.netId);
  }

  /**
   * Wallets available right now.
   *
   * Availability is checked rather than assumed: offering Keychain to someone
   * without the extension is a dead end they cannot diagnose.
   */
  wallets(): WalletOption[] {
    const labels: Partial<Record<Providers, string>> = {
      [Providers.Keychain]: "Hive Keychain",
      [Providers.PeakVault]: "PeakVault",
      [Providers.HiveAuth]: "HiveAuth",
      [Providers.HiveSigner]: "HiveSigner",
    };
    return (Object.keys(labels) as Providers[]).map((id) => ({
      id,
      label: labels[id] ?? id,
      available: this.aioha.isProviderRegistered(id) && this.aioha.isProviderEnabled(id),
    }));
  }

  /** Restore a session saved by a previous visit. */
  restore(): string | null {
    this.aioha.loadAuth();
    return this.aioha.isLoggedIn() ? (this.aioha.getCurrentUser() ?? null) : null;
  }

  get user(): string | null {
    return this.aioha.isLoggedIn() ? (this.aioha.getCurrentUser() ?? null) : null;
  }

  /**
   * Log in with a wallet.
   *
   * Requests POSTING authority: it is enough to publish and to upload images,
   * and it cannot move funds. Value operations request active authority per
   * call, so the user is asked at the moment it matters rather than handing
   * over spending power at the door.
   */
  async login(provider: Providers, username: string): Promise<string> {
    const res = await this.aioha.login(provider, username, {
      msg: `Sign in to LasseCash as @${username}`,
      keyType: KeyTypes.Posting,
      loginTitle: "LasseCash",
    });
    if (!res.success) {
      throw new BackendError(res.error || "login failed", res.errorCode);
    }
    const user = this.aioha.getCurrentUser();
    if (!user) throw new BackendError("logged in but no user returned");
    return user;
  }

  logout(): Promise<unknown> {
    return this.aioha.logout();
  }

  /**
   * Move HBD from Hive L1 onto MAGI.
   *
   * An ordinary Hive transfer to the gateway, with the memo that says whose
   * MAGI balance to credit. ACTIVE authority, because it moves real money on
   * Hive — the wallet asks at the moment it matters.
   */
  async depositHbd(amount: number, asset: "HBD" | "HIVE" = "HBD"): Promise<TxResult> {
    const user = this.aioha.getCurrentUser();
    if (!user) throw new BackendError("not signed in");
    // Same gateway, same memo, either asset — the gateway credits whatever it
    // is sent. BTC is NOT here: a mapped asset is deposited to an address the
    // network issues, not by a Hive transfer, and we do not guess at that.
    const res = await this.aioha.transfer(
      AiohaWallet.HBD_GATEWAY, amount,
      asset === "HIVE" ? HiveAsset.HIVE : HiveAsset.HBD, `to=${user}`,
    );
    return {
      ok: !!res.success,
      msg: res.success ? "submitted" : AiohaWallet.hiveReason(res.error),
      height: 0,
      txId: res.success && typeof res.result === "string" ? res.result : undefined,
    };
  }

  /**
   * Move HBD from MAGI back to Hive L1.
   *
   * `vscWithdraw` is Aioha's own supported call for this, so there is no
   * gateway memo to get wrong on the way out — the destination is a
   * parameter, not a string a user has to format.
   */
  async withdrawHbd(amount: number, to?: string, asset: "HBD" | "HIVE" = "HBD"): Promise<TxResult> {
    const user = this.aioha.getCurrentUser();
    if (!user) throw new BackendError("not signed in");
    const res = await this.aioha.vscWithdraw(
      to || user, amount, asset === "HIVE" ? HiveAsset.HIVE : HiveAsset.HBD,
    );
    return {
      ok: !!res.success,
      msg: res.success ? "submitted" : AiohaWallet.hiveReason(res.error),
      height: 0,
      txId: res.success && typeof res.result === "string" ? res.result : undefined,
    };
  }

  /**
   * Withdraw mapped BTC to a real Bitcoin address.
   *
   * `unmap` on the mapping contract, whose interface is public in
   * vsc-eco/utxo-mapping: {amount, to, deduct_fee?, max_fee?} with the amount
   * in satoshis. The caller's DID goes in the json — that is the shape the
   * contract expects, and it is why this call builds its own op rather than
   * reusing the generic one.
   *
   * `deduct_fee` is sent ALWAYS. The Bitcoin miner fee has to come from
   * somewhere, and taking it out of the amount is the only version a user can
   * reason about: they get slightly less than they asked for, rather than a
   * call that fails because their balance was exactly what they typed.
   */
  async withdrawBtc(sats: bigint, toAddress: string): Promise<TxResult> {
    const user = this.aioha.getCurrentUser();
    if (!user) throw new BackendError("not signed in");
    const payload = { amount: sats.toString(), to: toAddress, deduct_fee: true };

    // MEASURED, NOT FIXED. A Bitcoin withdrawal is heavy for MAGI's bridge:
    // 2.64B gas = ~26,400 credits on 2026-10-08. It used to go out at a fixed
    // rc_limit of 10,000 and therefore failed every time ("cost limit
    // exceeded"), using up the sender's credits. Now: dry-run it, size the
    // limit from the measured gas with a small margin, and refuse in words
    // BEFORE the wallet opens if the account cannot cover it.
    let rcLimit = 30_000;
    try {
      const res = await magiFetch(JSON.stringify({
        query: `query($i: SimulateContractCallsInput!) {
          simulateContractCalls(input: $i) { success err_msg gas_used } }`,
        variables: { i: { tx_id: "sim", required_auths: `hive:${user}`, calls: [{
          contract_id: AiohaWallet.BTC_MAPPING_CONTRACT, action: "unmap",
          payload: JSON.stringify(payload), rc_limit: 100_000, intents: [],
        }] } },
      }), { url: this.#chainUrl });
      const row = ((await res.json()) as { data?: { simulateContractCalls?: { success: boolean; err_msg?: string | null; gas_used: number }[] } })
        .data?.simulateContractCalls?.[0];
      if (row && !row.success) return { ok: false, height: 0, msg: row.err_msg ?? "MAGI refused the withdrawal" };
      if (row) rcLimit = Math.min(100_000, Math.ceil((row.gas_used / 100_000) * 1.08));
    } catch { /* keep the safe default */ }
    const avail = await this.availableRc(`hive:${user}`);
    if (avail !== null && avail < rcLimit) {
      const gap = ((rcLimit - avail) / 1000).toFixed(2);
      return {
        ok: false, height: 0,
        msg: `A Bitcoin withdrawal needs about ${rcLimit.toLocaleString()} credits and you have `
          + `${Math.trunc(avail).toLocaleString()}. Hold about ${gap} more HBD on MAGI (each HBD is `
          + `1,000 credits, available at once), then try again. Nothing was sent.`,
      };
    }

    const json = JSON.stringify({
      net_id: this.#netId,
      caller: `hive:${user}`,
      contract_id: AiohaWallet.BTC_MAPPING_CONTRACT,
      action: "unmap",
      payload,
      rc_limit: rcLimit,
    });
    return this.#broadcast(
      [["custom_json", {
        required_auths: [user],
        required_posting_auths: [],
        id: "vsc.call",
        json,
      }]],
      KeyTypes.Active,
    );
  }

  /**
   * Send HBD or HIVE to another MAGI account.
   *
   * Aioha's own `vscTransfer` — MAGI's native asset move, not our contract's.
   * Nothing crosses to Hive here: this is MAGI-side, like handing someone a
   * note in the same room.
   */
  async sendNative(to: string, amount: number, asset: "HBD" | "HIVE", memo = ""): Promise<TxResult> {
    if (!this.aioha.getCurrentUser()) throw new BackendError("not signed in");
    const res = await this.aioha.vscTransfer(
      to, amount, asset === "HIVE" ? HiveAsset.HIVE : HiveAsset.HBD, memo,
    );
    return {
      ok: !!res.success,
      msg: res.success ? "submitted" : AiohaWallet.hiveReason(res.error),
      height: 0,
      txId: res.success && typeof res.result === "string" ? res.result : undefined,
    };
  }

  /**
   * Send mapped BTC to another MAGI account.
   *
   * The mapping contract's own `transfer` — {amount, to} in satoshis, to a
   * MAGI address. NOT `unmap`: this stays on MAGI, where `unmap` leaves for
   * Bitcoin. Sending to a Bitcoin address here would simply fail, which is
   * the safe direction for that mistake.
   */
  async sendBtc(toDid: string, sats: bigint): Promise<TxResult> {
    const user = this.aioha.getCurrentUser();
    if (!user) throw new BackendError("not signed in");
    const json = JSON.stringify({
      net_id: this.#netId,
      caller: `hive:${user}`,
      contract_id: AiohaWallet.BTC_MAPPING_CONTRACT,
      action: "transfer",
      payload: { amount: sats.toString(), to: toDid },
      rc_limit: 2_000,
    });
    return this.#broadcast(
      [["custom_json", { required_auths: [user], required_posting_auths: [], id: "vsc.call", json }]],
      KeyTypes.Active,
    );
  }

  /**
   * Publish an article to Hive.
   *
   * Content lives on Hive; the LasseCash contract only tracks the money. So
   * publishing is this call, THEN a contract call to open the payout window —
   * in that order, because a registered post with no body is recoverable and
   * the reverse is not.
   */
  async publishToHive(input: {
    permlink: string;
    title: string;
    body: string;
    tags: string[];
    summary?: string;
    /** Cover image, if the body has one. */
    image?: string | null;
  }): Promise<void> {
    return this.#writeArticle(input);
  }

  /**
   * EDIT an article: the same Hive `comment` operation, same permlink.
   *
   * Hive has no edit operation — re-sending `comment` for an author+permlink
   * that already exists replaces the title, body and json_metadata, and that
   * is all an edit has ever been on any Hive frontend.
   *
   * ⚠️ THE CATEGORY MUST COME BACK UNCHANGED. A root post's category is its
   * `parent_permlink`, fixed at creation and refused thereafter ("The parent
   * of a comment cannot change"). Our own posts are always in `lassecash`,
   * but a post written on peakd and registered here by its first vote sits in
   * whatever ITS first tag was — so the caller reads the live category and
   * hands it back, rather than this assuming ours.
   *
   * Nothing on MAGI is called. The window, the payout mode and the rshares
   * were frozen when the post was registered; an edit is text only, and
   * re-registering the same permlink would be refused in any case.
   */
  async editOnHive(input: {
    permlink: string;
    title: string;
    body: string;
    tags: string[];
    summary?: string;
    image?: string | null;
    category?: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    return this.#writeArticle(input, input.category, input.metadata ?? {});
  }

  /**
   * EDIT a reply: the same Hive `comment` op with the same parent and
   * permlink. The existing json_metadata goes back UNCHANGED (the caller read
   * it from Hive) — an edit fixes words; it must not add or drop a claim.
   * Nothing on MAGI is called.
   */
  async editCommentOnHive(input: {
    permlink: string; body: string; parentAuthor: string; parentPermlink: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    const author = this.aioha.getCurrentUser();
    if (!author) throw new BackendError("not signed in");
    const parentAuthor = input.parentAuthor.replace(/^hive:/, "").replace(/^@/, "");
    const res = await this.aioha.comment(
      parentAuthor, input.parentPermlink, input.permlink, "", input.body,
      JSON.stringify(input.metadata ?? {}),
    );
    if (!res.success) {
      throw new BackendError(res.error || "edit on Hive failed", res.errorCode);
    }
  }

  /** @param base  present ONLY on an edit: the post's existing json_metadata,
   *               which is merged into rather than overwritten. */
  async #writeArticle(input: {
    permlink: string;
    title: string;
    body: string;
    tags: string[];
    summary?: string;
    image?: string | null;
  }, category?: string, base?: Record<string, unknown>): Promise<void> {
    const author = this.aioha.getCurrentUser();
    if (!author) throw new BackendError("not signed in");

    // The first tag is the Hive community/category, and `lassecash` is what
    // makes a post visible to the tribe at all.
    const tags = ["lassecash", ...input.tags.filter((t) => t !== "lassecash")].slice(0, 21);

    // CANONICAL OWNERSHIP. `canonical_url` is what makes lassecash.com the
    // original copy of this article on every other Hive frontend — see
    // hive-metadata.ts for why that matters and who honours it.
    const fields = {
      author,
      permlink: input.permlink,
      tags,
      summary: input.summary ?? "",
      image: input.image ?? null,
      siteUrl: this.siteUrl,
    };
    const meta = base === undefined ? postMetadata(fields) : editMetadata(base, fields);

    const res = await this.aioha.comment(
      null,
      category || tags[0] || "lassecash",
      input.permlink,
      input.title,
      input.body,
      meta,
    );
    if (!res.success) {
      throw new BackendError(res.error || "publish to Hive failed", res.errorCode);
    }
  }

  /**
   * Publish a REPLY to Hive.
   *
   * The same `comment` operation an article uses, with `parent_author` and
   * `parent_permlink` set and no title — that is all a Hive reply is. It goes
   * out with `commentMetadata()` so it carries the same `app` and
   * `canonical_url` claim an article does: a reply rendered on four frontends
   * with no canonical is the same duplicate-content problem, and comment
   * threads are exactly the long-tail text that gets indexed against somebody
   * else's domain by default.
   *
   * The permlink is supplied by the caller (the client derives it once) because
   * the contract's `comment` registration must use the identical string, or the
   * reward attaches to nothing.
   */
  async publishCommentToHive(input: {
    permlink: string;
    body: string;
    /** May be qualified (`hive:alice`) or bare — normalised here. */
    parentAuthor: string;
    parentPermlink: string;
    tags?: string[];
  }): Promise<void> {
    const author = this.aioha.getCurrentUser();
    if (!author) throw new BackendError("not signed in");

    const parentAuthor = input.parentAuthor.replace(/^hive:/, "").replace(/^@/, "");
    const tags = input.tags?.length ? input.tags.slice(0, 10) : ["lassecash"];

    const meta = commentMetadata({
      author,
      permlink: input.permlink,
      tags,
      siteUrl: this.siteUrl,
      parentAuthor,
      parentPermlink: input.parentPermlink,
    });

    // A Hive reply is a comment whose parent is a post rather than a category,
    // and whose title is empty. Everything else is identical to publishing.
    const res = await this.aioha.comment(
      parentAuthor,
      input.parentPermlink,
      input.permlink,
      "",
      input.body,
      meta,
    );
    if (!res.success) {
      throw new BackendError(res.error || "publish comment to Hive failed", res.errorCode);
    }
  }


  /**
   * Dry-run a call on the node — free, no wallet, no broadcast. Returns the
   * gas it would use, or the contract's refusal.
   *
   * Two things ride on this. (1) RC sizing: a static per-entrypoint limit
   * cannot know how far the accrual walk lags at the moment of the call, and
   * mainnet weighs state writes 19x in gas — a real mint and a real vote both
   * hit `cost limit exceeded` under table limits on 2026-08-22. (2) Refusals
   * before the wallet: a call the chain would refuse ("insufficient balance")
   * is reported here, and no Keychain popup is ever shown for it.
   */
  async simulate(
    account: string, action: string, payload: string, intents: unknown[], probeRcLimit = 100_000,
    /**
     * A call that will be broadcast IMMEDIATELY BEFORE this one, in the same
     * transaction, against a possibly different contract.
     *
     * Without this the dry run is a lie for anything that spends a token
     * allowance: `mint` on its own has no allowance to spend, so it simulates
     * as "Insufficient allowance" and the signer refuses to open the wallet
     * for a call that would have succeeded. Found on throwaway #10,
     * 2026-09-06, the first time a real mint was attempted on a token ledger.
     */
    precall?: { contractId: string; action: string; payload: string },
  ): Promise<
    { ok: true; gas: number } | { ok: false; msg: string; gasLimitHit: boolean }
  > {
    // ⚠️ QUALIFY THE NAME, exactly as availableRc below must. Aioha hands us
    // a bare Hive name, and the node REFUSES a bare `required_auths` ("must
    // start with hive: or did:") — as a GraphQL error, which this method
    // surfaces as a throw, which sizeRc catches by falling back to the table.
    // So a bare name here doesn't fail loudly: it silently turns EVERY dry
    // run off, and every call goes out at its table value. That is how three
    // registering votes (real cost ~4,800 RC) died at the vote table's 4,000
    // on 2026-09-02 — and how their targets then vanished from the feed.
    //
    // ⚠️ probeRcLimit POISONS THE HBD-DRAW CHECK IF LEFT AT THE DEFAULT. Traced
    // in the real node source (execution-context.go PullBalance, 2026-09-04):
    // an HBD-drawing call reserves `exclusion = requestedRcLimit -
    // freeRcRemaining` ON TOP OF the draw, before checking the balance covers
    // it — so probing at 100,000 (no real HBD-drawing call ever needs that
    // much) manufactures a huge phantom reservation with nothing to do with
    // the real call. Proved on-chain: the SAME 5.302 HBD swap failed
    // "insufficient balance" probed at 100,000 and succeeded cleanly probed
    // at 3,000. sizeRc passes a small probeRcLimit for HBD_DRAW_OPS; every
    // other caller keeps the generous default, which genuinely-expensive
    // calls (a big mint, a long accrual walk) still need to avoid a false
    // gasLimitHit.
    const addr = qualifyAuth(account);
    const res = await magiFetch(JSON.stringify({
        query: `query($i: SimulateContractCallsInput!) {
          simulateContractCalls(input: $i) { success err_msg gas_used } }`,
        variables: { i: {
          tx_id: "sim", required_auths: addr,
          calls: [
            ...(precall
              ? [{
                  contract_id: precall.contractId, action: precall.action,
                  payload: precall.payload, rc_limit: probeRcLimit, intents: [],
                }]
              : []),
            { contract_id: this.#contractId, action, payload, rc_limit: probeRcLimit, intents },
          ],
        } },
      }), { url: this.#chainUrl });
    const body = (await res.json()) as {
      data?: { simulateContractCalls?: { success: boolean; err_msg?: string | null; gas_used: number }[] };
    };
    const rows = body.data?.simulateContractCalls ?? [];
    // The USER'S call is the last one; anything before it is the allowance we
    // prepended. A failed call aborts the rest of the batch, so a short result
    // list means the precall itself was refused — report that, not silence.
    const first = rows[0];
    if (precall && first && !first.success) {
      const m = first.err_msg ?? "the allowance call was refused";
      return { ok: false, msg: m, gasLimitHit: /gas_limit|cost limit/i.test(m) };
    }
    const r = rows[rows.length - 1];
    if (!r) throw new BackendError("simulation returned nothing");
    if (r.success) return { ok: true, gas: r.gas_used };
    const msg = r.err_msg ?? "refused";
    return { ok: false, msg, gasLimitHit: /gas_limit|cost limit/i.test(msg) };
  }

  /**
   * The account's RC right now. `getAccountRC` errors for an account the node
   * has no record for — that is a FRESH account, which holds exactly the free
   * allowance, so report that rather than nothing.
   */
  async availableRc(account: string): Promise<number | null> {
    // ONE READ PER CLICK, NOT THREE.
    //
    // Sizing a transaction asks for the meter several times: the HBD probe
    // wants it before the dry run, the final clamp wants it after, and a
    // transaction carrying catch-up slices or settlements sizes each of those
    // too. Every one of those used to be its own round trip to a public node,
    // in series, between the press and the wallet opening.
    //
    // The PROMISE is cached, not just the answer, so calls that overlap share
    // one request instead of racing. Within a single click this is exactly
    // correct: nothing has been broadcast yet, so the meter cannot have moved.
    // Across clicks, `forgetRc()` clears it the moment anything is signed, and
    // the TTL is shorter than a block.
    const cached = this.#rc;
    if (cached && cached.account === account && Date.now() - cached.at < AiohaWallet.RC_CACHE_MS) {
      return cached.p;
    }
    const p = this.#readRc(account);
    this.#rc = { account, p, at: Date.now() };
    return p;
  }

  /** Forget the meter. Called wherever anything is broadcast — the whole
   *  point of the cache is that it never outlives a transaction. */
  forgetRc(): void {
    this.#rc = null;
  }

  async #readRc(account: string): Promise<number | null> {
    // MAGI addresses are qualified; Aioha hands us a bare Hive name.
    const addr = qualifyAuth(account);
    try {
      const res = await magiFetch(JSON.stringify({
          query: `query($a: String!) { getAccountRC(account: $a) { amount max_rcs } }`,
          variables: { a: addr },
        }), { url: this.#chainUrl });
      const body = (await res.json()) as {
        data?: { getAccountRC?: { amount: number; max_rcs: number } | null };
      };
      const rc = body.data?.getAccountRC;
      // A 0/0 answer means the node did not recognise the address, NOT that
      // the account is broke — see MagiBackend.resourceCredits. Treating it
      // as a real reading would make the preflight refuse every call the
      // account ever tries.
      if (rc && typeof rc.amount === "number" && rc.max_rcs) {
        this.#lastMaxRc = rc.max_rcs;
        return rc.amount;
      }
      // NO RECORD IS NOT A FULL METER. This used to assume the free 10,000,
      // but an account that never held HBD on MAGI has no record AND may have
      // spent its free credits. @cinqowy, 2026-10-08: assumed 10,000, mint
      // sent at rc_limit 10,000, failed "cost limit exceeded" — a fourth time,
      // and the confirm-before-sending dialog never appeared because the
      // meter looked readable. Unknown is null; the signer then asks.
      return null;
    } catch {
      return null;
    }
  }
  /**
   * The Hive account that bridges HBD between Hive L1 and MAGI.
   *
   * VERIFIED against its own history, 2026-09-01: deposits are ordinary Hive
   * transfers to this account carrying the memo `to=<hive username>`, and
   * withdrawals come back out of it. Not guessed — read from real transfers
   * by real accounts, including the 12 HBD that funded @lassecashmagi.
   *
   * ⚠️ THE MEMO IS THE ADDRESS. A deposit without it, or with the wrong name
   * in it, is a transfer to a stranger — there is no refund path and no
   * support desk. Every caller here builds the memo from the signed-in
   * account rather than from anything a user typed.
   */
  static readonly HBD_GATEWAY = "vsc.gateway";

  /** The contract that holds mapped BTC (vsc-eco/utxo-mapping). */
  static readonly BTC_MAPPING_CONTRACT = "vsc1BdrQ6EtbQ64rq2PkPd21x4MaLnVRcJj85d";

  /**
   * Bitcoin's dust threshold, from the contract's own constant. An output
   * below this cannot be spent, so the contract refuses it — better to say so
   * before the wallet opens than to let the chain say it afterwards.
   */
  static readonly BTC_DUST_SATS = 546n;

  /** RC every hive: account has without staking anything on MAGI (rc-system/). */
  static readonly FREE_RC = 10_000;

  /** How long one reading of the meter may be reused — under a block, so it
   *  can never describe a chain that has moved on. Cleared on any broadcast. */
  static readonly RC_CACHE_MS = 2_500;

  /**
   * The account's CAPACITY from the latest reading: HBD on MAGI in milli plus
   * the 10,000 free allowance. A call that needs more than this can never
   * succeed by waiting — spent credits thaw back toward the capacity, not past
   * it — so the refusal message must say "add HBD", not "wait".
   */
  #lastMaxRc: number | null = null;
  maxRc(): number | null { return this.#lastMaxRc; }

  /** The in-flight or recent meter reading (see availableRc). */
  #rc: { account: string; p: Promise<number | null>; at: number } | null = null;

  /**
   * ONE confirm for publishing: the Hive `comment` and the contract's
   * `vsc.call` registration travel in the SAME Hive transaction, signed once
   * with the posting key. Lasse 2026-08-22: Hive-Engine never asked twice.
   * Beyond the UX, this makes the two-step atomic — there is no longer a way
   * to end up with an article on Hive and no payout window, or the reverse.
   * The custom_json is byte-for-byte what Aioha's own `vscCallContract`
   * broadcasts, so MAGI sees an ordinary contract call.
   */
  async broadcastWithCall(
    hiveOps: unknown[],
    call: { action: string; payload: string; rcLimit: number; intents: unknown[] },
    contractId: string,
    /** Settlements riding along after the user's own call (posting key, like it). */
    extra: { action: string; payload: string; rcLimit: number; intents: unknown[] }[] = [],
  ): Promise<TxResult> {
    return this.#broadcast(
      [...hiveOps, this.#vscOp(call, contractId, KeyTypes.Posting), ...extra.map((c) => this.#vscOp(c, contractId, KeyTypes.Posting))],
      KeyTypes.Posting);
  }

  /**
   * One call to ANY contract, signed with the ACTIVE key, no dry run, no
   * allowance bundling — the operator's raw tool. Exists because some calls
   * must be signed by an account the command-line tools cannot sign for:
   * the native DEX pool's `init` is owner-only and the pool's owner is
   * @lasseehlers, whose key lives only in Keychain (2026-09-09). Simulate
   * the call first (free) — this sends exactly what it is given.
   */
  async rawCall(contractId: string, action: string, payload: string, rcLimit: number): Promise<TxResult> {
    return this.broadcastCalls([{ action, payload, rcLimit, intents: [], contractId }], contractId, KeyTypes.Active);
  }

  /**
   * Deposit into the NATIVE LASSECASH/HBD pool (vsc-eco `dex` contract, see
   * docs/NATIVE-POOL-PLAN.md) in ONE signed transaction: the token allowance
   * for the pool, then `add_liquidity` with an HBD intent sized to the milli.
   * The pool draws both sides from the CALLER (its `DrawAssetFrom` refuses
   * anyone else), so the depositor is the signer and the LP goes to them.
   * `asset0` is HBD in milli, `asset1` LASSECASH in 1e8 units — the pool
   * normalises its pair alphabetically. Simulated end to end before the first
   * real deposit (2026-09-09: allowance 404 RC, add_liquidity 1,197 RC).
   */
  async seedNativePool(poolId: string, lcBaseUnits: string, hbdMilli: number): Promise<TxResult> {
    const tokenContractId = await this.tokenContract();
    if (!tokenContractId) return { ok: false, height: 0, msg: "token contract unknown" };
    const user = this.aioha.isLoggedIn() ? this.aioha.getCurrentUser() : null;
    if (!user) return { ok: false, height: 0, msg: "not signed in" };
    if (!/^\d+$/.test(lcBaseUnits) || lcBaseUnits === "0" || !(hbdMilli > 0)) {
      return { ok: false, height: 0, msg: "amounts must be positive" };
    }
    const limit = `${Math.floor(hbdMilli / 1000)}.${String(hbdMilli % 1000).padStart(3, "0")}`;
    return this.broadcastCalls([
      {
        action: "increaseAllowance",
        payload: JSON.stringify({ spender: `contract:${poolId}`, amount: lcBaseUnits }),
        rcLimit: 1_500, intents: [], contractId: tokenContractId,
      },
      {
        action: "add_liquidity",
        payload: JSON.stringify({
          amount0: String(hbdMilli), amount1: lcBaseUnits, recipient: `hive:${user}`, min_lp_out: "0",
        }),
        rcLimit: 4_000,
        intents: [{ type: "transfer.allow", args: { token: "hbd", limit } }],
        contractId: poolId,
      },
    ], poolId, KeyTypes.Active);
  }

  /**
   * Swap on the NATIVE pool (MAGI's own DEX contract — see native-pool.ts).
   *
   * ONE signed transaction. Selling LASSECASH carries the token allowance the
   * pool spends through `transferFrom`; buying it carries the `transfer.allow`
   * intent for the HBD the pool draws. `min_amount_out` is the user's floor,
   * in the OUTPUT asset's own unit — milli for HBD, 1e8 for LASSECASH — and
   * the chain rejects the swap rather than paying less.
   *
   * rc_limit stays at 4,000 on the HBD side on purpose: an HBD-drawing call
   * reserves its requested limit out of the HBD balance before the draw is
   * checked, so a bigger number would starve the swap it is paying for.
   */
  async swapNativePool(
    poolId: string,
    direction: "lc_hbd" | "hbd_lc",
    amountIn: bigint,
    minOut: bigint,
  ): Promise<TxResult> {
    const user = this.aioha.isLoggedIn() ? this.aioha.getCurrentUser() : null;
    if (!user) return { ok: false, height: 0, msg: "not signed in" };
    if (amountIn <= 0n) return { ok: false, height: 0, msg: "amount must be positive" };
    const to = `hive:${user}`;
    // THROUGH THE ROUTER, NOT THE POOL. Since the whitelist landed (18 Oct
    // 2026) the pool answers a direct `swap` with "from address [] invalid";
    // the router's `execute` is the path that works, and it is what Altera
    // sends. The pool (`poolId`) is still the contract whose reserves we read.
    const ROUTER = "vsc1Brvi4YZHLkocYNAFd7Gf1JpsPjzNnv4i45";
    const swap = {
      action: "execute",
      payload: JSON.stringify({
        type: "swap", version: "1.0.0",
        asset_in: direction === "lc_hbd" ? "LASSECASH" : "HBD",
        asset_out: direction === "lc_hbd" ? "HBD" : "LASSECASH",
        amount_in: amountIn.toString(),
        min_amount_out: minOut.toString(),
        recipient: to,
      }),
      rcLimit: 4_000,
      intents:
        direction === "hbd_lc"
          ? [{ type: "transfer.allow", args: { token: "hbd", limit: milliLimitStr(amountIn) } }]
          : [],
      contractId: ROUTER,
    };
    if (direction === "hbd_lc") return this.broadcastCalls([swap], ROUTER, KeyTypes.Active);

    const tokenContractId = await this.tokenContract();
    if (!tokenContractId) return { ok: false, height: 0, msg: "token contract unknown" };
    return this.broadcastCalls([
      {
        action: "increaseAllowance",
        payload: JSON.stringify({ spender: `contract:${ROUTER}`, amount: amountIn.toString() }),
        rcLimit: 1_500, intents: [], contractId: tokenContractId,
      },
      swap,
    ], ROUTER, KeyTypes.Active);
  }

  /** Several contract calls in one signed transaction (a user's call + side calls). */
  async broadcastCalls(
    calls: { action: string; payload: string; rcLimit: number; intents: unknown[]; contractId?: string }[],
    contractId: string,
    keyType: KeyTypes,
    hiveOps: unknown[] = [],
  ): Promise<TxResult> {
    // A call may name its own contract — one signature can then carry, e.g.,
    // a mapping contract's increaseAllowance beside the router's swap.
    return this.#broadcast(
      [...hiveOps, ...calls.map((c) => this.#vscOp(c, c.contractId ?? contractId, keyType))], keyType);
  }

  #vscOp(
    call: { action: string; payload: string; rcLimit: number; intents: unknown[] },
    contractId: string,
    keyType: KeyTypes,
  ): unknown {
    const user = this.aioha.getCurrentUser();
    if (!user) throw new BackendError("not signed in");
    return ["custom_json", {
      required_auths: keyType === KeyTypes.Active ? [user] : [],
      required_posting_auths: keyType === KeyTypes.Posting ? [user] : [],
      id: "vsc.call",
      json: JSON.stringify({
        net_id: this.#netId,
        contract_id: contractId,
        action: call.action,
        payload: call.payload,
        rc_limit: call.rcLimit,
        intents: call.intents,
      }),
    }];
  }

  async #broadcast(ops: unknown[], keyType: KeyTypes): Promise<TxResult> {
    // Anything signed spends credits, so the cached meter is now a lie —
    // including when the broadcast fails, since we cannot tell from here.
    this.forgetRc();
    // Aioha types operations loosely; the shapes above are Hive's own.
    const res = await this.aioha.signAndBroadcastTx(
      ops as Parameters<Aioha["signAndBroadcastTx"]>[0],
      keyType,
    );
    return {
      ok: !!res.success,
      msg: res.success ? "submitted" : AiohaWallet.hiveReason(res.error),
      height: 0,
      txId: res.success && typeof res.result === "string" ? res.result : undefined,
    };
  }

  /**
   * Hive's rejection, in words a user can act on.
   *
   * A LasseCash vote carries the Hive vote in the SAME transaction, so when
   * Hive refuses, the contract call dies with it — nothing registers here.
   * Hive's own text arrives wrapped in assert markup ("Your transaction
   * returned an error <br/><br/>Error: ...") and names conditions in
   * consensus terms, which reads as a site bug rather than as a thing the
   * user can fix.
   *
   * Translated only where the fix is unambiguous; anything else is passed
   * through, because a wrong explanation is worse than a raw one.
   */
  static hiveReason(raw: string | undefined): string {
    const err = (raw ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (!err) return "rejected";
    // The single most common one: the first attempt's Hive half succeeded
    // while its MAGI half failed (RC), so the retry is an identical re-vote.
    // Hive refuses those, and the refusal kills the bundled contract call —
    // which is precisely the vote the user is trying to land. Changing the
    // weight is the whole fix. Seen in production 2026-09-01.
    if (/identical to this vote|vote is the same/i.test(err)) {
      return "you have already voted on this at that weight on Hive — move the slider to a different weight and cast again. A vote is replaced by re-voting, never removed.";
    }
    if (/only.*vote.*once|cannot vote again|vote_regeneration/i.test(err)) {
      return "Hive is rate-limiting your votes — wait a few seconds and cast again.";
    }
    if (/exceeded.*bandwidth|resource credits|insufficient rc/i.test(err)) {
      return "your Hive account is out of resource credits for now. Hive RC refills on its own over the next hours.";
    }
    if (/comment.*same as before|Comment already exists/i.test(err)) {
      return "this text is identical to what you already published — change something and try again.";
    }
    if (/missing required (posting|active) authority/i.test(err)) {
      return "your wallet did not grant the authority this needs. Sign in again, or unlock the wallet and retry.";
    }
    return err;
  }

  /** The Hive `comment` operation for an article, with our metadata. */
  articleOp(input: {
    permlink: string; title: string; body: string; tags: string[];
    summary?: string; image?: string | null;
  }): unknown {
    const author = this.aioha.getCurrentUser();
    if (!author) throw new BackendError("not signed in");
    const tags = ["lassecash", ...input.tags.filter((t) => t !== "lassecash")].slice(0, 21);
    const meta = postMetadata({
      author, permlink: input.permlink, tags,
      summary: input.summary ?? "", image: input.image ?? null, siteUrl: this.siteUrl,
    });
    return ["comment", {
      parent_author: "", parent_permlink: tags[0] ?? "lassecash",
      author, permlink: input.permlink, title: input.title, body: input.body,
      json_metadata: typeof meta === "string" ? meta : JSON.stringify(meta),
    }];
  }

  /** The Hive `comment` operation for a reply, with our metadata. */
  replyOp(input: {
    permlink: string; body: string; parentAuthor: string; parentPermlink: string;
  }): unknown {
    const author = this.aioha.getCurrentUser();
    if (!author) throw new BackendError("not signed in");
    const parentAuthor = input.parentAuthor.replace(/^hive:/, "").replace(/^@/, "");
    const meta = commentMetadata({
      author, permlink: input.permlink, tags: ["lassecash"], siteUrl: this.siteUrl,
      parentAuthor, parentPermlink: input.parentPermlink,
    });
    return ["comment", {
      parent_author: parentAuthor, parent_permlink: input.parentPermlink,
      author, permlink: input.permlink, title: "", body: input.body,
      json_metadata: typeof meta === "string" ? meta : JSON.stringify(meta),
    }];
  }

  /**
   * Upload an image to Hive's own image server.
   *
   * `POST https://images.hive.blog/:username/:signature`, where the signature
   * is over sha256("ImageSigningChallenge" + imageData) with the POSTING key.
   * We use Hive's host rather than our own because every existing Hive post
   * depends on it staying up, so it is maintained far beyond anything we could
   * justify running.
   *
   * VERIFIED AGAINST KEYCHAIN 2026-08-22 — and the first attempt was wrong.
   * Keychain's `signBuffer` HASHES whatever message it is handed and signs
   * that hash. hive.blog therefore hands it the raw bytes of the challenge,
   * serialised the way Node prints a Buffer: `{"type":"Buffer","data":[...]}`
   * — Keychain recognises that shape, rebuilds the bytes, and signs
   * sha256(bytes), which is exactly what the image server verifies. Passing a
   * hex digest instead (the first version) made Keychain sign sha256(hex
   * text) and the server refused the upload. Same shape every provider
   * following Keychain's API accepts.
   */
  async uploadImage(file: Blob, username: string): Promise<string> {
    const bytes = new Uint8Array(await file.arrayBuffer());

    const challenge = new TextEncoder().encode("ImageSigningChallenge");
    const payload = new Uint8Array(challenge.length + bytes.length);
    payload.set(challenge, 0);
    payload.set(bytes, challenge.length);

    const message = JSON.stringify({ type: "Buffer", data: Array.from(payload) });
    const signed = await this.aioha.signMessage(message, KeyTypes.Posting);
    if (!signed.success) {
      throw new BackendError(signed.error || "image signing failed", signed.errorCode);
    }

    const form = new FormData();
    form.append("file", file);
    const res = await fetch(`https://images.hive.blog/${username}/${signed.result}`, {
      method: "POST",
      body: form,
    });
    if (!res.ok) {
      throw new BackendError(`image upload failed (${res.status})`, res.status);
    }
    const body = (await res.json()) as { url?: string };
    if (!body.url) throw new BackendError("image server returned no url");
    return body.url;
  }

  /**
   * The magi_token holding LASSECASH, or undefined while the ledger is still
   * `bal_` rows in our own contract.
   *
   * Read from the chain ONCE and cached for the page's life: `cfg_token` is
   * written a single time, by the owner, and can never change afterwards —
   * there is no path in the frozen contract to move it. Undefined until the
   * switch, which is what makes every allowance path inert today.
   *
   * A failed lookup caches `undefined` rather than retrying forever: the
   * worst case is that a call goes out without an allowance and the chain
   * refuses it, which is visible, rather than the page hanging.
   */
  async tokenContract(): Promise<string | undefined> {
    if (this.#tokenChecked) return this.#tokenContractId;
    this.#tokenChecked = true;
    try {
      const res = await magiFetch(JSON.stringify({
          query: `query($id: String!) { getStateByKeys(contractId: $id, keys: ["cfg_token"]) }`,
          variables: { id: this.#contractId },
        }), { url: this.#chainUrl });
      const body = (await res.json()) as {
        data?: { getStateByKeys?: Record<string, string> | null };
      };
      const id = body.data?.getStateByKeys?.["cfg_token"];
      this.#tokenContractId = id && id !== "" ? id : undefined;
    } catch {
      this.#tokenContractId = undefined;
    }
    return this.#tokenContractId;
  }

  /** A Signer bound to this wallet, for contract calls. */
  signer(): Signer {
    const user = this.user;
    if (!user) throw new BackendError("not logged in");
    return new AiohaSigner(this, user, this.#contractId, this.#rcLimit);
  }
}

/**
 * Signs LasseCash contract calls through the user's wallet.
 *
 * Entrypoint names and pipe-delimited arguments are IDENTICAL to the dev
 * chain's, so nothing above this layer changes when moving from the simulator
 * to MAGI. That was the point of keeping the two in step.
 */
export class AiohaSigner implements Signer {
  constructor(
    private readonly wallet: AiohaWallet,
    readonly account: string,
    private readonly contractId: string,
    private readonly rcLimit: number,
  ) {}

  /**
   * Operations that move value require ACTIVE authority.
   *
   * Posting authority is what a user grants to a website; if a compromised
   * frontend could mint or transfer with it, signing in would mean handing
   * over the account. Voting and publishing stay on posting.
   */
  static readonly ACTIVE_OPS = new Set([
    "transfer", "burn", "mint", "claim_mint", "good_accounting",
    // fund moves the caller's LASSECASH into a reward pool — value leaves
    // the account, so it is ACTIVE like burn.
    "fund",
    // promote_post BURNS the caller's LASSECASH. Posting authority must never
    // be able to destroy money — see CLAUDE.md, the key-type split.
    "promote_post",
    "add_liquidity", "remove_liquidity", "claim_pool",
    "swap_lassecash_hbd", "swap_hbd_lassecash", "migrate", "migrate_batch",
    // claim_migration credits the caller's snapshot balance and creates their
    // migration mint — it moves value TO them, which is still value, and
    // posting authority must never be able to touch it.
    "claim_migration",
    // The four permissionless housekeeping calls — sweep_mint, sweep_curation,
    // claim_curation and sweep_tranche — are deliberately NOT here. None can
    // move the CALLER's money: each pays its subject, never the person who
    // triggered it, and each refuses unless the position is already dead.
    // Demanding an active key would add friction to exactly the altruistic
    // action the protocol wants people taking. Decided 2026-08-22, after
    // sweep_tranche was briefly added here and left the four inconsistent —
    // and this list is frozen at the key burn.
    //
    // record_burn is deliberately NOT here: it moves nothing (null was
    // credited when the root was committed) and writing someone's receipt is
    // a public good anyone should be able to do cheaply.
  ]);

  /**
   * Entrypoints that DRAW REAL HBD from the caller, and where in their
   * pipe-delimited args the maximum draw sits (in 8dp base units).
   *
   * These calls need a `transfer.allow` intent or the chain rejects them with
   * "no caller intent for: hbd" — verified against the deployed contract via
   * simulateContractCalls, 2026-08-21. LASSECASH itself never needs an intent
   * (it is contract-managed); only the HBD side does.
   */
  /**
   * rc_limit PER ENTRYPOINT, RE-MEASURED ON MAINNET 2026-09-01 via
   * simulateContractCalls (100,000 gas = 1 RC), carrying ~2.5x headroom.
   *
   * ⚠️ THE FIRST VERSION OF THIS TABLE WAS MEASURED ON THE LOCAL DEVNET AND
   * WAS WRONG BY ~3x. A transfer costs 285 RC there and 872 here, so the old
   * 600 could not pay for one: @tibfox's transfer died with "cost limit
   * exceeded" on 2026-09-01 and he reported it. The devnet does not weigh
   * state writes the way settlement does, so ANY number taken from it is a
   * floor, not an estimate. Re-measure here, against this contract.
   *
   * These values are the FALLBACK: `sizeRc` normally dry-runs the exact call
   * and takes max(table, 3x simulated), so the table only decides when the
   * simulation cannot be reached. That is precisely when being wrong is
   * least recoverable, which is why it now errs high — a refused call
   * freezes its rc_limit for the same five days a successful one does, so
   * under-sizing costs exactly as much as over-sizing and buys nothing.
   *
   * Two failure modes bracket this table, and both are silent in production:
   *   - too LOW and the call dies with gas_limit_hit (a mint at the old
   *     flat 1,500 default would have failed: it costs 2,401 RC);
   *   - too HIGH and MAGI freezes the whole limit for 5 days — six calls at
   *     100,000 locked the deployer out for days.
   * Unmeasured entrypoints get a conservative middle value; measure and
   * tighten on the devnet before launch.
   *
   * A mint also runs the accrual walk for any days nobody has touched; on a
   * live chain that is one day or zero. After a long silence the contract
   * refuses with "call advance" rather than ambushing the minter, so the
   * limit here never needs to cover a catch-up walk.
   */
  static readonly RC_LIMITS: Record<string, number> = {
    transfer: 2_500,      // mainnet 872. The devnet said 285 and 600 was not enough: @tibfox, 2026-09-01.
    burn: 600,            // mainnet 167
    fund: 1_500,          // simulated 21.2M gas on production 2026-09-08 (~212 RC) + the allowance
    // MEASURED 1,271 gas-RC on mainnet 2026-09-02 with a VALID payload — the
    // earlier "38" came from a probe that refused before doing the accrual
    // walk, which is the same mistake that left set_param unable to succeed.
    settle: 2_000,
    advance: 10_000,      // FLOOR only: a full MaxRetirePerWalk slice measured 20,903 RC on the devnet (2026-08-22); sizeRc raises it from a dry run for accounts that can afford it, never above what they hold
    mint: 7_000,          // measured 2,401 on the devnet, 3,142 simulated on mainnet — and a REAL mint hit gas_limit_hit at 4,000 when a day-step landed inside it (2026-08-22). Mainnet weighs writes 19x; keep ~2x headroom.
    claim_mint: 7_000,
    sweep_mint: 7_000,
    good_accounting: 800,
    set_duration: 400,
    settle_pending: 6_000, // drains up to MaxCurationDrain queue entries
    // MEASURED FAILING ON MAINNET 2026-09-02: set_param at 800 died with
    // gas_limit_hit on a real threshold change. Simulation says ~2 RC, which is
    // why the floor matters more than the dry run here — settlement weighs a
    // state write 19x and the simulator does not. Both of these read gov_board
    // and every member's shares before writing, so they cost more than the
    // transfer they were sized against (2,500, measured 872).
    promote: 3_000,
    set_param: 3_000,
    post: 3_000,          // mainnet 1,098
    // A reply is the same write set as a post plus the queue append, and it
    // measures HIGHER than a post on mainnet: 1,974 against 1,098.
    comment: 5_000,      // mainnet 1,974
    // Debit, burn to null, rewrite the post record. Unmeasured on a real
    // deploy — measure with simulateContractCalls before launch.
    promote_post: 2_500,  // mainnet 833
    // An ordinary vote is 904 on mainnet — but a FIRST vote on an outside
    // tagged post also REGISTERS it (record write, author-stake check,
    // curation-queue seed): 4,818 RC simulated against production 2026-09-03.
    // Three of those died at the old 4,000 on 2026-09-02 (the silvertop
    // incident), and their targets vanished from the feed. The dry run sizes
    // the real case; this floor must survive it when the dry run cannot.
    vote: 7_000,
    payout: 4_000,
    claim_curation: 1_200,
    sweep_curation: 1_200,
    add_liquidity: 4_000,
    remove_liquidity: 4_000,
    claim_pool: 4_000,    // mainnet 463
    // Same shape as claim_pool (settles the owner's rewards first) plus the
    // bleed's share/weight rewrite — unmeasured, modeled on remove_liquidity.
    sweep_tranche: 4_000,
    swap_lassecash_hbd: 3_000,   // mainnet 206 (measured as swap_lc_hbd, same code)
    swap_hbd_lassecash: 3_000,
    // A claim is a mint-sized write set (balance, mint record, share board,
    // accrual) plus ~14 Merkle hashes to walk the proof to the root.
    claim_migration: 9_500,  // measured worst case 5,892 (staked claim that takes a board seat); liquid-only 1,042, matured 1,327 — the claim page passes 2,500 for those
    // A receipt is one state write and the same proof walk, nothing else.
    record_burn: 1_000,      // measured 590
  };

  static readonly HBD_DRAW_OPS: Record<string, number> = {
    add_liquidity: 1, // <lcAmount>|<maxHbd>
    swap_hbd_lassecash: 0, // <hbdIn>|<minOut>
  };

  /**
   * Operations that DEBIT the caller's LASSECASH, and the argument holding
   * the amount — the mirror of HBD_DRAW_OPS, for the other side of the pot.
   *
   * With a standard magi_token ledger the contract cannot simply write a
   * smaller number into a row: it has to call `transferFrom` on the token,
   * which spends an allowance the holder granted. So each of these needs an
   * `increaseAllowance` in the SAME signed transaction, sized to exactly the
   * call's own argument and never broader — the same discipline the HBD
   * intents follow, and for the same reason: the allowance is what the user's
   * wallet shows them.
   *
   * Ops that only CREDIT are deliberately absent (claim_mint, claim_pool,
   * claim_migration, remove_liquidity, good_accounting), as is swap_hbd_lassecash,
   * which spends HBD rather than LASSECASH.
   */
  static readonly TOKEN_DEBIT_OPS: Record<string, number> = {
    transfer: 1, //      <to>|<amount>
    burn: 0, //          <amount>
    fund: 1, //          <target>|<amount>
    mint: 0, //          <amount>|<days>
    promote_post: 2, //  <author>|<permlink>|<amount>
    add_liquidity: 0, // <lcAmount>|<maxHbd>
    swap_lassecash_hbd: 0, // <amountIn>|<minOut>
  };

  /** Measured on the devnet 2026-09-06: a cross-contract token call is ~301 RC. */
  static readonly ALLOWANCE_RC = 1_000;

  /**
   * A swap on one of MAGI's own pools.
   *
   * Same machinery as our own calls — a `vsc.call` custom_json with an
   * ACTIVE key — pointed at a DIFFERENT contract. That is the whole
   * difference, and it is why this is a frontend feature rather than a new
   * trust assumption: the transaction is identical to the one Altera sends,
   * and if MAGI ever changes the interface the call is REFUSED rather than
   * mis-executed.
   */
  async magiSwap(input: {
    router: string; payload: string; intents: unknown[]; rcLimit: number;
    approve?: { contractId: string; payload: string; rcLimit: number };
  }): Promise<TxResult> {
    const user = this.wallet.aioha.getCurrentUser();
    if (!user) throw new BackendError("not signed in");
    const calls: { action: string; payload: string; rcLimit: number; intents: unknown[]; contractId?: string }[] = [];
    if (input.approve) {
      calls.push({
        action: "increaseAllowance", payload: input.approve.payload,
        rcLimit: input.approve.rcLimit, intents: [], contractId: input.approve.contractId,
      });
    }
    calls.push({ action: "execute", payload: input.payload, rcLimit: input.rcLimit, intents: input.intents });
    return this.wallet.broadcastCalls(calls, input.router, KeyTypes.Active);
  }

  /** Bridging HBD is the wallet's job; the signer just exposes it. */
  depositHbd(amount: number, asset?: "HBD" | "HIVE"): Promise<TxResult> { return this.wallet.depositHbd(amount, asset); }
  withdrawBtc(sats: bigint, to: string): Promise<TxResult> { return this.wallet.withdrawBtc(sats, to); }
  sendNative(to: string, amount: number, asset: "HBD" | "HIVE", memo?: string): Promise<TxResult> { return this.wallet.sendNative(to, amount, asset, memo); }
  sendBtc(to: string, sats: bigint): Promise<TxResult> { return this.wallet.sendBtc(to, sats); }
  withdrawHbd(amount: number, to?: string, asset?: "HBD" | "HIVE"): Promise<TxResult> { return this.wallet.withdrawHbd(amount, to, asset); }

  /** 8dp base units -> the "1.234" HBD string an intent limit wants (3dp). */
  static hbdLimit(baseUnits: string): string {
    const n = BigInt(baseUnits);
    // Round UP to the next milli-HBD: an intent is a ceiling, and a floor here
    // could deny the draw by a rounding hair.
    const milli = (n + 99_999n) / 100_000n;
    const whole = milli / 1000n;
    const frac = (milli % 1000n).toString().padStart(3, "0");
    return `${whole}.${frac}`;
  }

  /** Article + registration in ONE signed transaction (see broadcastWithCall). */
  async publishAndRegister(input: {
    permlink: string; title: string; body: string; tags: string[];
    summary?: string; image?: string | null; window: number; payoutMode: number;
    sideCalls?: { entrypoint: string; args: string }[];
  }): Promise<TxResult> {
    const payload = `${input.permlink}|${input.window}|${input.payoutMode}`;
    const rcLimit = await this.sizeRc("post", payload, [], AiohaSigner.RC_LIMITS["post"] ?? this.rcLimit);
    if (typeof rcLimit !== "number") return rcLimit;
    return this.wallet.broadcastWithCall(
      [this.wallet.articleOp(input)],
      { action: "post", payload, rcLimit, intents: [] },
      this.contractId,
      await this.sizedSideCalls(input.sideCalls, rcLimit),
    );
  }

  /**
   * Pending payouts that ride along with a post or a comment, exactly as they
   * ride along with a vote (2026-09-09: until now only votes carried them, so
   * a feed full of posts and comments could leave closed windows unsettled).
   * Each is sized from its own dry run and dropped if it would be refused —
   * it was never the user's call, so it must never block theirs. Capped by
   * MaxSideCalls and by Hive's per-block custom_json ceiling (the Hive
   * comment op itself is not a custom_json).
   */
  private async sizedSideCalls(
    sideCalls: { entrypoint: string; args: string }[] | undefined,
    mainRcLimit: number,
  ): Promise<{ action: string; payload: string; rcLimit: number; intents: unknown[] }[]> {
    const out: { action: string; payload: string; rcLimit: number; intents: unknown[] }[] = [];
    const room = Math.min(MaxSideCalls, HiveCustomJsonPerBlock - 1);
    for (const sc of (sideCalls ?? []).slice(0, room)) {
      const lim = await this.sizeRc(sc.entrypoint, sc.args, [], AiohaSigner.RC_LIMITS[sc.entrypoint] ?? this.rcLimit);
      if (typeof lim === "number") out.push({ action: sc.entrypoint, payload: sc.args, rcLimit: lim, intents: [] });
    }
    return AiohaSigner.fitSideCalls(out, mainRcLimit, await this.wallet.availableRc(this.account));
  }

  /**
   * Keep only the settlements the meter can still pay for AFTER everything
   * ahead of them in the same transaction.
   *
   * ⚠️ FOUND LIVE 2026-12-03 (@andy4475, tx c7f65117…): every call is sized
   * against the WHOLE meter on its own, so a vote and two riding payouts each
   * asked for 5,390 — his entire meter. The vote spent part of it, the first
   * payout died "cost limit exceeded", and the failure took the USER'S OWN
   * VOTE down with it. A settlement was never the user's call and must never
   * block theirs, so it rides only where the remaining meter covers its full
   * limit; otherwise it waits for a later press. An unreadable meter keeps
   * the old behaviour (nothing to budget against).
   */
  static fitSideCalls<T extends { rcLimit: number }>(side: T[], usedAhead: number, avail: number | null): T[] {
    if (avail === null) return side;
    let left = Math.trunc(avail) - usedAhead;
    const kept: T[] = [];
    for (const sc of side) {
      if (sc.rcLimit > left) break; // keep order: a later one never jumps an earlier one
      kept.push(sc);
      left -= sc.rcLimit;
    }
    return kept;
  }
  /** Reply + registration in ONE signed transaction. */
  async commentAndRegister(input: {
    permlink: string; body: string; parentAuthor: string; parentPermlink: string; payoutMode: number;
    sideCalls?: { entrypoint: string; args: string }[];
  }): Promise<TxResult> {
    const parent = input.parentAuthor.replace(/^@/, "");
    const qualified = parent.startsWith("hive:") ? parent : `hive:${parent}`;
    const payload = `${input.permlink}|${qualified}|${input.parentPermlink}|${input.payoutMode}`;
    const rcLimit = await this.sizeRc("comment", payload, [], AiohaSigner.RC_LIMITS["comment"] ?? this.rcLimit);
    if (typeof rcLimit !== "number") return rcLimit;
    return this.wallet.broadcastWithCall(
      [this.wallet.replyOp(input)],
      { action: "comment", payload, rcLimit, intents: [] },
      this.contractId,
      await this.sizedSideCalls(input.sideCalls, rcLimit),
    );
  }

  /** Content-layer writes, forwarded to the wallet (posting authority). */
  publishToHive(input: {
    permlink: string; title: string; body: string; tags: string[];
    summary?: string; image?: string | null;
  }): Promise<void> {
    return this.wallet.publishToHive(input);
  }
  publishCommentToHive(input: {
    permlink: string; body: string; parentAuthor: string; parentPermlink: string;
  }): Promise<void> {
    return this.wallet.publishCommentToHive(input);
  }
  /** ⚠️ EVERY WALLET CONTENT METHOD NEEDS ITS LINE HERE. The backend is handed
   *  a Signer, not the wallet, and it refuses rather than skips when a method
   *  is missing — so forgetting one makes the feature report "needs a wallet
   *  that can write to Hive" to a user whose wallet is connected and working.
   *  That is what shipped on 1 Oct: `editOnHive` existed on the wallet and
   *  nowhere else, and every Save was refused. */
  editOnHive(input: {
    permlink: string; title: string; body: string; tags: string[];
    summary?: string; image?: string | null; category?: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    return this.wallet.editOnHive(input);
  }

  editCommentOnHive(input: {
    permlink: string; body: string; parentAuthor: string; parentPermlink: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    return this.wallet.editCommentOnHive(input);
  }

  /** Gas → RC on MAGI: 100,000 cycles per RC (node source, rc-system/). */
  static readonly GAS_PER_RC = 100_000;
  /**
   * Headroom over the simulated figure. The simulator does not weigh state
   * writes the way settlement does (19x), so a walk-heavy call lands well
   * above its simulated gas; 3x has covered every case observed so far. The
   * limit is FROZEN for the 5-day thaw, not spent, so headroom is cheap.
   */
  static readonly RC_HEADROOM = 3;
  /** Never freeze more than this for one call, whatever the simulation says. */
  static readonly RC_CEILING = 30_000;
  /** Slack left between an HBD-draw probe and the balance it is checked against. */
  static readonly PROBE_MARGIN_MILLI = 1_000;

  /**
   * Milli-HBD this call will draw, read from the same argument the intent is
   * sized from. Null when it cannot be determined — the caller then keeps the
   * conservative ceiling rather than guessing.
   */
  static drawMilli(entrypoint: string, args: string): number | null {
    const idx = AiohaSigner.HBD_DRAW_OPS[entrypoint];
    if (idx === undefined) return null;
    const raw = (args.split("|")[idx] ?? "").trim();
    if (!/^\d+$/.test(raw)) return null;
    return Number((BigInt(raw) + 99_999n) / 100_000n);
  }

  /**
   * Size the RC limit from a dry run of the exact call: max(table, 3x simulated),
   * capped. Returns a refusal TxResult instead when the chain would refuse the
   * call outright, so the caller never opens the wallet for it. If the node
   * cannot simulate (network hiccup), fall back to the table.
   */
  async sizeRc(entrypoint: string, args: string, intents: unknown[], tableLimit: number): Promise<number | TxResult> {
    let sim: Awaited<ReturnType<AiohaWallet["simulate"]>>;
    // HBD-drawing calls: probe at RC_CEILING (30,000), not the 100,000 default.
    // No real rc_limit is ever sized above RC_CEILING, and probing higher than
    // that only manufactures a bigger phantom exclusion against the HBD draw
    // for no benefit — see the warning on AiohaWallet.simulate.
    //
    // ⚠️ AND NOT EVEN RC_CEILING WHEN THE BALANCE IS MODEST. The node reserves
    // `rc_limit - freeRcRemaining` out of the HBD balance BEFORE it checks the
    // draw, so the probe's own limit decides whether the call looks
    // affordable. Found live 2026-09-16: a 6.952 HBD deposit against a 35.375
    // HBD balance was refused "Not enough RC" because the 30,000 probe
    // reserved ~28.8 HBD on top of the draw — the chain would have taken the
    // same call at a sane limit. So cap the probe at what the account could
    // actually reserve beside its own draw, with the table value as the floor
    // so a genuinely unaffordable call still fails honestly.
    //
    // THE METER READ STARTS NOW, BESIDE THE DRY RUN. Both are independent
    // reads of the same node, and waiting for one before beginning the other
    // doubled the time between the press and the wallet for every signed
    // action on the site. The result is cached per click (AiohaWallet.
    // availableRc), so the clamp at the bottom and any sibling call reuse this
    // one request rather than making their own.
    //
    // HBD-drawing calls are the exception: the probe's own rc_limit decides
    // what the chain will let them draw, so there the meter genuinely has to
    // arrive first.
    const rcRead = this.wallet.availableRc(this.account);

    let probeRcLimit: number | undefined;
    if (entrypoint in AiohaSigner.HBD_DRAW_OPS) {
      probeRcLimit = AiohaSigner.RC_CEILING;
      const drawMilli = AiohaSigner.drawMilli(entrypoint, args);
      const avail = await rcRead;
      if (avail !== null && drawMilli !== null) {
        // A milli of margin, so the probe never sits exactly on the boundary:
        // the reservation is checked against a meter that moves between the
        // dry run and the broadcast.
        const room = Math.max(0, Math.trunc(avail) - drawMilli - AiohaSigner.PROBE_MARGIN_MILLI);
        probeRcLimit = Math.max(tableLimit, Math.min(AiohaSigner.RC_CEILING, room));
      } else {
        // ⚠️ AN UNREADABLE METER MUST NOT BECOME A REFUSAL. Seen live
        // 2026-09-17: MAGI's main node was down, `availableRc` came back
        // null, the probe stayed at RC_CEILING and a 20,000 LASSECASH
        // deposit (10.402 HBD against 35.4 HBD, simulated fine at 4,000)
        // was refused "Not enough RC" on a meter that was 80% full. With no
        // reading there is nothing to size against, so probe at the TABLE
        // value: it is measured real cost, it reserves the least, and a call
        // the balance genuinely cannot cover still fails on the chain's own
        // check rather than on ours.
        probeRcLimit = tableLimit;
      }
    }
    // The allowance rides with the real call, so it must ride with the dry run
    // too — otherwise `transferFrom` has nothing to spend and a perfectly good
    // call simulates as "Insufficient allowance".
    const precall = await this.allowanceCall(entrypoint, args);
    try {
      sim = await this.wallet.simulate(
        this.account, entrypoint, args, intents, probeRcLimit,
        precall && { contractId: precall.contractId, action: precall.action, payload: precall.payload },
      );
    } catch {
      // The node could not simulate, so the table is the only estimate — but
      // admission still checks rc_limit against AVAILABLE RC, so a broadcast
      // the account cannot cover is known doomed even without a dry run.
      const avail = await rcRead;
      if (avail !== null && avail < tableLimit) return AiohaSigner.rcRefusal(tableLimit, avail, this.wallet.maxRc?.());
      return tableLimit;
    }
    if (!sim.ok) {
      // ⚠️ A STALE TAB AFTER AN ENTRYPOINT RENAME. The 2026-09-22 update
      // renamed both swaps with no alias kept, so a browser still running the
      // previous build sends a name the contract no longer exports and the
      // node answers "wasm function not found". Nothing is spent — the dry run
      // catches it — but the raw message means nothing to a reader, and the
      // cure is one keystroke. SvelteKit only reloads on navigation, so a tab
      // left open for hours hits exactly this.
      if (/wasm function not found/i.test(sim.msg)) {
        return {
          ok: false, height: 0,
          msg: "This page is out of date — reload it (Ctrl+Shift+R, or Cmd+Shift+R on a Mac) and try again.",
        };
      }
      if (sim.gasLimitHit) {
        return { ok: false, msg: "this call would exceed the per-call gas ceiling — call advance first to close the accrual gap", height: 0 };
      }
      // THE NODE SAYS "insufficient balance" WHEN IT MEANS THE METER. On an
      // HBD-drawing call, admission needs available RC >= draw + rc_limit —
      // the @daneamanda wall — so a drained meter refuses a draw the balance
      // easily covers, and the raw message reads as a lie ("insufficient
      // balance when it's not", Lasse, 2026-09-03, on a 1 HBD buy against an
      // 18 HBD balance). Translate it where it can only mean the meter.
      // ⚠️ `Insufficient balance` WITH A CAPITAL I IS THE TOKEN, NOT US. Our
      // own contract says it lowercase; the capitalised one comes from the
      // magi_token refusing to move LASSECASH the core does not hold. That is
      // the float shortfall (docs/FLOAT-SHORTFALL.md) — the books owe more
      // than the ledger holds, because the 8 September handover moved account
      // balances and not the amounts the contract itself holds.
      //
      // Shown raw it reads `msg: Insufficient balance file: :65460:65460`,
      // which tells a holder nothing and looks like their money is gone. It
      // is not: the position is on chain and nothing expires. Say that.
      if (/Insufficient balance/.test(sim.msg)) {
        return {
          ok: false, height: 0,
          // Since reconcile_float (4 Oct 2026, tx abcab9d8…) books and token
          // agree to the base unit, so reaching this means the fault is back.
          msg: "The contract could not pay this out: its token reported too "
            + "little backing. That should not happen since the 4 October fix — "
            + "please report it on the LasseCash Discord. Your position is safe "
            + "and recorded on chain, and nothing has been spent.",
        };
      }
      if (entrypoint in AiohaSigner.HBD_DRAW_OPS && /insufficient balance/i.test(sim.msg)) {
        return {
          ok: false, height: 0,
          msg: "Not enough RC — hold more HBD on MAGI, it's free RC.",
        };
      }
      return { ok: false, msg: sim.msg, height: 0 };
    }
    const need = Math.ceil(sim.gas / AiohaSigner.GAS_PER_RC);
    const sized = Math.min(AiohaSigner.RC_CEILING, Math.max(tableLimit, need * AiohaSigner.RC_HEADROOM));
    // Never ask for more than the account has: the limit is admission-checked
    // against AVAILABLE RC ("minimum RC requirement is not met"), so a fresh
    // account's 10,000 must be able to carry a claim. Headroom gives way
    // first — but only down to a floor the call can actually survive.
    //
    // The floor CANNOT come from the simulation alone: settlement weighs
    // state writes 19x and the simulator does not, so a write-heavy call
    // simulates at a small fraction of its real cost. The first production
    // casualty (2026-09-01): a comment simulated ~80 RC, squeaked past the
    // old 1.3x-of-simulated floor with 82 RC available, broadcast at
    // rc_limit 82, and died with "cost limit exceeded" — after publishing
    // its Hive half, leaving an orphan. The TABLE is measured real cost
    // plus ~60% headroom, so refusing below ~60% of it refuses only calls
    // that measurement says cannot fit. `advance` is exempt: it is sized
    // to affordable slices by design ("never above what they hold").
    const tableFloor = entrypoint === "advance" ? 0 : Math.ceil(tableLimit * 0.6);
    const avail = await rcRead;
    // AN HBD DRAW SHARES THE POT WITH ITS OWN LIMIT. Admission reserves the
    // rc_limit (beyond the free tier) out of the HBD balance BEFORE the draw
    // is checked, so for HBD_DRAW_OPS the usable ceiling is available − draw −
    // margin, not available. The probe already respected this; the FINAL
    // limit did not, and @barski's two add_liquidity calls (0.354 and 0.862
    // HBD, rc_limit 5,850/6,354) failed "insufficient balance" on 2026-10-15.
    if (avail !== null && entrypoint in AiohaSigner.HBD_DRAW_OPS) {
      const drawMilli = AiohaSigner.drawMilli(entrypoint, args);
      if (drawMilli !== null) {
        const room = Math.trunc(avail) - drawMilli - AiohaSigner.PROBE_MARGIN_MILLI;
        const floor = Math.max(Math.ceil(need * 1.3), tableFloor);
        if (room < floor) return AiohaSigner.rcRefusal(floor + drawMilli + AiohaSigner.PROBE_MARGIN_MILLI, Math.trunc(avail), this.wallet.maxRc?.(), drawMilli);
        return Math.min(sized, room);
      }
    }
    if (avail !== null && sized > avail) {
      const floor = Math.max(Math.ceil(need * 1.3), tableFloor);
      if (avail < floor) return AiohaSigner.rcRefusal(floor, avail, this.wallet.maxRc?.());
      return avail;
    }
    // AN UNREADABLE METER: ASK, DON'T GUESS. Refusing blind once blocked an
    // affordable deposit (2026-09-17), so an unreadable meter never refuses —
    // but sending blind cost @cinqowy three failed mints on 2026-10-07: MAGI
    // answers "internal system error" for an account that has never held HBD
    // on MAGI, the mint needed ~7,400 he no longer had, and each failure ate
    // what credits he had left. So the person decides, told what it needs.
    if (avail === null && AiohaSigner.confirmUnreadableRc) {
      const needs = Math.max(Math.ceil(need * 1.3), tableFloor);
      if (!(await AiohaSigner.confirmUnreadableRc(needs))) {
        return { ok: false, height: 0, msg: "Cancelled — nothing was sent, no credits used." };
      }
    }
    return sized;
  }

  /**
   * Set by the page: asked when the RC meter cannot be read, with the credits
   * the call needs. Resolve true to send anyway. Unset (tests, scripts) keeps
   * the old behaviour: send.
   */
  static confirmUnreadableRc?: ((needs: number) => Promise<boolean>) | undefined;

  /** The one wording for "you are out of RC", so every path explains the meter. */
  static rcRefusal(needed: number, avail: number, max?: number | null, drawMilli = 0): TxResult {
    // 1 RC == 1 milli-HBD in capacity terms (capacity = HBD milli + 10,000
    // free), so the gap converts to an exact HBD figure — telling someone
    // "you need ~10,468" means nothing if they have never touched HBD;
    // "deposit about 0.47 more HBD" is something they can actually go do.
    const gapHbd = (Math.ceil((needed - avail) / 10) / 100).toFixed(2);
    // AN HBD-PAYING CALL: MOST OF "NEEDED" IS THE HBD ITSELF. On 2026-11-20 a
    // 10 HBD buy read "Needs ~12,800 credits" and looked like a 12,800-credit
    // swap; the swap costs ~500, the other 10,000 is the HBD leaving the meter.
    const paid = drawMilli > 0
      ? ` (${Number((drawMilli / 1000).toFixed(3)).toLocaleString()} HBD of it is what you pay; on MAGI, HBD is credits)`
      : "";
    const head = `Needs ~${needed.toLocaleString()} credits${paid}, you have ${avail.toLocaleString()}. `;
    // WAITING ONLY HELPS IF THE CALL FITS THE ACCOUNT'S CAPACITY. Credits thaw
    // back toward the capacity (HBD + 10,000), never past it, so an account with
    // little HBD that needs more than it can ever hold would wait forever.
    if (max != null && needed > max) {
      const forever = (Math.ceil((needed - max) / 10) / 100).toFixed(2);
      return {
        ok: false, height: 0,
        msg: head + `That is more than your meter can hold (${max.toLocaleString()}), so waiting `
          + `will not help. Add ~${forever} HBD on MAGI.`,
      };
    }
    return {
      ok: false, height: 0,
      msg: head + `Add ~${gapHbd} HBD on MAGI, or wait for credits to refill.`,
    };
  }

  /**
   * Claim several of the SAME entrypoint (one `<id>` argument each) in one
   * signed transaction — "Claim All" for pool tranches or matured mints.
   * Each id is dry-run and sized on its own, same discipline as preCalls: an
   * id that would be refused stops the batch there rather than aborting
   * everything already confirmed affordable, so a partial claim is honest
   * about exactly how far it got. Capped at MaxClaimAllBatch, a sanity bound
   * — nobody has hundreds of tranches or mints today, and if that changes
   * this can loop calls rather than needing raising blindly.
   *
   * Hive accepts at most HiveCustomJsonPerBlock calls from one account per
   * block, so the batch goes out in chunks of that size — one signed
   * transaction (one wallet confirm) per chunk, the next chunk after the
   * block turns. Seven tranches were refused by Hive in one transaction
   * before this (2026-09-09).
   *
   * SAFETY: the caller is responsible for `ids` containing ONLY positions
   * that are actually safe to close right now (e.g. `mature === true` for
   * mints) — this function has no opinion on that, and claim_mint on a mint
   * that has not matured is an EARLY END, not a claim: it slashes principal
   * and forfeits yield. Never pass an id here on the caller's behalf without
   * that filter already applied.
   */
  static readonly MaxClaimAllBatch = 12;

  async claimAllOf(entrypoint: string, ids: number[]): Promise<TxResult> {
    const keyType = AiohaSigner.ACTIVE_OPS.has(entrypoint) ? KeyTypes.Active : KeyTypes.Posting;
    const tableLimit = AiohaSigner.RC_LIMITS[entrypoint] ?? this.rcLimit;
    const batch = ids.slice(0, AiohaSigner.MaxClaimAllBatch);

    const calls: { action: string; payload: string; rcLimit: number; intents: unknown[] }[] = [];
    let firstRefusal: TxResult | null = null;
    for (const id of batch) {
      const payload = String(id);
      const lim = await this.sizeRc(entrypoint, payload, [], tableLimit);
      if (typeof lim !== "number") {
        if (calls.length === 0) firstRefusal = lim; // nothing affordable at all
        break; // stop here: send what is confirmed affordable, claim the rest later
      }
      calls.push({ action: entrypoint, payload, rcLimit: lim, intents: [] });
    }

    if (calls.length === 0) {
      return firstRefusal ?? { ok: false, height: 0, msg: "nothing to claim" };
    }
    let res: TxResult = { ok: false, height: 0, msg: "nothing to claim" };
    let sent = 0;
    for (let i = 0; i < calls.length; i += HiveCustomJsonPerBlock) {
      if (i > 0) await new Promise((r) => setTimeout(r, 3500)); // next Hive block
      const chunk = calls.slice(i, i + HiveCustomJsonPerBlock);
      res = await this.wallet.broadcastCalls(chunk, this.contractId, keyType);
      if (!res.ok) {
        return sent > 0
          ? { ...res, msg: `claimed ${sent} of ${ids.length}, then: ${res.msg}` }
          : res;
      }
      sent += chunk.length;
    }
    const skipped = ids.length - sent;
    if (skipped > 0) {
      return { ...res, msg: `claimed ${sent} of ${ids.length} — the rest ` +
        `refused for RC and can be claimed once it recovers, or after depositing more HBD` };
    }
    return res;
  }

  /**
   * The `increaseAllowance` that must accompany any call debiting the caller's
   * LASSECASH, or undefined when the ledger is still `bal_` rows.
   *
   * ONE builder, used by both the dry run and the broadcast. They diverged
   * once — the broadcast carried the allowance and the simulation did not —
   * and the result was a refusal for a call that would have worked.
   */
  private async allowanceCall(
    entrypoint: string, args: string,
  ): Promise<{ action: string; payload: string; rcLimit: number; intents: unknown[]; contractId: string } | undefined> {
    const debitArg = AiohaSigner.TOKEN_DEBIT_OPS[entrypoint];
    if (debitArg === undefined) return undefined;
    const tokenContractId = await this.wallet.tokenContract();
    if (!tokenContractId) return undefined;
    const amount = (args.split("|")[debitArg] ?? "0").trim();
    if (!/^\d+$/.test(amount) || amount === "0") return undefined;
    return {
      action: "increaseAllowance",
      payload: JSON.stringify({ spender: `contract:${this.contractId}`, amount }),
      rcLimit: AiohaSigner.ALLOWANCE_RC,
      intents: [],
      contractId: tokenContractId,
    };
  }

  async submit(entrypoint: string, args: string, opts?: SubmitOptions): Promise<TxResult> {
    const keyType = AiohaSigner.ACTIVE_OPS.has(entrypoint)
      ? KeyTypes.Active
      : KeyTypes.Posting;

    // Attach an HBD allowance exactly as large as the call can draw. The
    // intent is what the user's wallet shows and signs, so it must never be
    // broader than the entrypoint's own argument.
    const drawArg = AiohaSigner.HBD_DRAW_OPS[entrypoint];
    const intents =
      drawArg === undefined
        ? []
        : [
            {
              type: "transfer.allow",
              args: {
                token: "hbd",
                limit: AiohaSigner.hbdLimit(args.split("|")[drawArg] ?? "0"),
              },
            },
          ];

    // Accrual catch-up slices go FIRST, each its own MAGI transaction.
    const pre: {
      action: string; payload: string; rcLimit: number; intents: unknown[];
      contractId?: string;
    }[] = [];

    // The LASSECASH allowance, when the ledger is a token. Goes ahead of
    // everything else and against the TOKEN, not our contract — one signed
    // transaction either way, so the user still sees a single confirm.
    const allowance = await this.allowanceCall(entrypoint, args);
    if (allowance) pre.push(allowance);

    // Per-entrypoint limit from measurement; the constructor's value is only
    // the fallback for an entrypoint this table does not know.
    const tableLimit = opts?.rcLimit ?? AiohaSigner.RC_LIMITS[entrypoint] ?? this.rcLimit;

    // EVERY DRY RUN AT ONCE, NOT ONE AFTER ANOTHER.
    //
    // A mint carrying catch-up slices used to walk the node call by call —
    // size slice 1, wait, size slice 2, wait, size the mint, wait — and all of
    // that happened before the wallet even opened. The simulations are
    // independent (contract state never carries from one simulation to the
    // next, so sizing them in series never meant sizing them against each
    // other's effects) and they cost the node the same number of requests
    // either way. Only the waiting was serial.
    //
    // The ORDER of the results is still applied in series below, so the rules
    // are unchanged: slices stop at the first one that cannot be afforded, and
    // the user's own call still decides whether anything is sent at all.
    const preSlots = Math.max(0, HiveCustomJsonPerBlock - 1 - pre.length);
    const preWanted = (opts?.preCalls ?? []).slice(0, preSlots);
    // Sized against the room left if EVERY slice is accepted. One that is
    // refused leaves a slot unused rather than promoting a settlement into it
    // — a settlement was never the user's call, and the next press carries it.
    const sideRoom = Math.max(0, preSlots - preWanted.length);
    const sideWanted = (opts?.sideCalls ?? []).slice(0, Math.min(MaxSideCalls, sideRoom));

    const [preLimits, rcLimit, sideLimits] = await Promise.all([
      Promise.all(preWanted.map((pc) =>
        this.sizeRc(pc.entrypoint, pc.args, [], AiohaSigner.RC_LIMITS[pc.entrypoint] ?? this.rcLimit))),
      this.sizeRc(entrypoint, args, intents, tableLimit),
      Promise.all(sideWanted.map((sc) =>
        this.sizeRc(sc.entrypoint, sc.args, [], AiohaSigner.RC_LIMITS[sc.entrypoint] ?? this.rcLimit))),
    ]);

    for (const [i, pc] of preWanted.entries()) {
      const lim = preLimits[i];
      if (typeof lim !== "number") break; // cannot afford more slices: send what we can
      pre.push({ action: pc.entrypoint, payload: pc.args, rcLimit: lim, intents: [] });
    }

    if (typeof rcLimit !== "number") {
      // The chain would refuse the user's call. If that is because accrual is
      // behind and we have slices to send, send ONLY the slices: the user's
      // click still pushes the chain forward, and the next click will go
      // through. Otherwise say so, no popup.
      //
      // ⚠️ MATCH EVERY WAY THE CONTRACT ASKS FOR `advance`, not just one.
      // Most paths say "accrual is behind; call advance then X again", but
      // claiming a mint on its maturity day says "mint matured today; the day
      // has not closed yet — call advance, then claim again". That one phrase
      // was missed, so on 2 Oct — the morning every migration mint became
      // claimable — the client threw away the advance calls it had already
      // prepared and left a dead end on a card reading READY TO CLAIM. It
      // would have done that to all 35 holders. "call advance" is the part
      // the contract always says, so match on that too.
      if (pre.length > 0 && /accrual is behind|call advance/i.test(rcLimit.msg)) {
        const r = await this.wallet.broadcastCalls(pre, this.contractId, keyType);
        return r.ok
          ? { ...r, ok: false, msg: `the chain is catching up on matured mints — this transaction advanced it ${pre.length} step${pre.length > 1 ? "s" : ""}; press again` }
          : r;
      }
      return rcLimit;
    }

    // Side calls (settlements riding along) go in the same transaction, sized
    // above with everything else; one that would be refused is dropped — it
    // was never the user's call, so it must never block theirs.
    const sized: { action: string; payload: string; rcLimit: number; intents: unknown[] }[] = [];
    for (const [i, sc] of sideWanted.entries()) {
      const lim = sideLimits[i];
      if (typeof lim === "number") sized.push({ action: sc.entrypoint, payload: sc.args, rcLimit: lim, intents: [] });
    }
    // Budgeted against what the slices and the user's own call leave of the
    // meter (see fitSideCalls) — the reading is the one cached for this click.
    const usedAhead = rcLimit + pre.reduce((n, c) => n + c.rcLimit, 0);
    const side = sized.length === 0 ? sized
      : AiohaSigner.fitSideCalls(sized, usedAhead, await this.wallet.availableRc(this.account));
    // A LasseCash vote is ALSO a Hive vote at the same weight, in the same
    // transaction — Lasse 2026-08-22: "for consistency", this is how the
    // Hive-Engine tribe behaved (the Hive vote WAS the vote; Scot read it).
    // One confirm. Both land or neither does: Hive refuses an identical
    // re-vote ("already voted in a similar way"), in which case the contract
    // call is not broadcast either — the page reports Hive's reason.
    const hiveOps: unknown[] = [];
    if (entrypoint === "vote") {
      const [author = "", permlink = "", weightPct = "0"] = args.split("|");
      hiveOps.push(["vote", {
        voter: this.account.replace(/^hive:/, ""),
        author: author.replace(/^hive:/, ""),
        permlink,
        weight: Math.max(0, Math.min(100, Number(weightPct))) * 100, // Hive: basis points; 0 withdraws
      }]);
    }

    if (pre.length > 0 || side.length > 0 || hiveOps.length > 0) {
      return this.wallet.broadcastCalls(
        [...pre, { action: entrypoint, payload: args, rcLimit, intents }, ...side],
        this.contractId,
        keyType,
        hiveOps,
      );
    }

    // A lone call does not go through `#broadcast`, so it must forget the
    // meter itself — otherwise the next click within the cache window would
    // size itself against credits this one has already spent.
    this.wallet.forgetRc();
    const res = await this.wallet.aioha.vscCallContract(
      this.contractId,
      entrypoint,
      args,
      rcLimit,
      intents,
      keyType,
    );

    // A rejected transaction is a result the UI must show, not an exception to
    // swallow — the user needs to know the chain refused and why.
    return {
      ok: !!res.success,
      msg: res.success ? (res.result ?? "submitted") : AiohaWallet.hiveReason(res.error),
      height: 0, // the node assigns this; read it back on the next refresh
      txId: res.success && typeof res.result === "string" ? res.result : undefined,
    };
  }
}
