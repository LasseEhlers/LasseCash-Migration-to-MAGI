/**
 * Backend for a real MAGI node.
 *
 * STATUS: reads are wired; writes are not, and cannot be until a contract id
 * exists and Aioha signing is in place. It is written now so the boundary is
 * exercised by the type checker rather than discovered on deploy day.
 *
 * Verified MAGI facts this relies on (see CLAUDE.md):
 *   - GraphQL at https://api.vsc.eco/api/v1/graphql
 *   - `getStateByKeys` reads contract state by key
 *   - `simulateContractCalls` returns rc_used / gas_used / ret — this is how
 *     quotes are produced without broadcasting
 *   - `localNodeInfo.last_processed_block` is the Hive height (3s per unit)
 */
import { NATIVE_ROUTER_ID } from "./native-pool.js";
import { MAPPED_BALANCE_PREFIX } from "./magi-pools.js";
import { magiFetch } from "./magi-nodes.js";
import type { IndexedOutput, IndexedTx } from "./indexer.js";
import type { AccountCall } from "./position-history.js";
import { BackendError, type AccountActivity, type AccountOp, type PoolOp, type PoolLedgerEntry, type Backend, type Signer } from "./backend.js";
import * as engine from "./engine.js";
import { toUnits } from "./amount.js";
import type { TxStatus } from "./types.js";
import { joinShared } from "./shared-promise.js";

/** Public Hive API nodes, in order of preference. api.hive.blog stopped
 *  answering Cloudflare's servers on 2026-11-11; it stays in the list for
 *  browsers, after nodes that answered from both. */
const HIVE_NODES = [
  "https://api.deathwing.me",
  "https://api.openhive.network",
  "https://api.hive.blog",
  "https://techcoderx.com",
];
const HIVE_NODE_TIMEOUT_MS = 5_000;

type HiveContent = {
  author?: string; title?: string; body?: string; json_metadata?: string;
  category?: string; parent_permlink?: string; created?: string;
};

/** A `condenser_api.get_content` answer as our Content; null when no such post. */
function toContent(post: HiveContent | null | undefined): Content | null {
  if (!post?.author) return null;
  let tags: string[] = [];
  let summary = "";
  let metadata: Record<string, unknown> | undefined;
  try {
    const meta = JSON.parse(post.json_metadata || "{}");
    if (meta && typeof meta === "object" && !Array.isArray(meta)) {
      metadata = meta as Record<string, unknown>;
    }
    if (Array.isArray(meta.tags)) tags = meta.tags.slice(0, 21);
    if (typeof meta.description === "string") summary = meta.description;
  } catch {
    // malformed author metadata is the author's problem, not a crash
  }
  // `category` and `parent_permlink` are the same string on a root post;
  // taking either is what lets an edit send the parent back unchanged.
  const category = post.category || post.parent_permlink || "";
  return {
    title: post.title ?? "", body: post.body ?? "", tags, summary,
    ...(category ? { category } : {}),
    ...(post.created ? { created: isoUtc(post.created) } : {}),
    ...(metadata ? { metadata } : {}),
  };
}
import type {
  AccountView, ChainInfo, Content, GovernanceMember, LiquidityQuote, MintQuote,
  CommentMeta, PostMeta, PostVote, PostView, PublishResult, ResourceCredits, SwapDirection,
  SwapQuote,
} from "./types.js";

export interface MagiBackendOptions {
  /** Node GraphQL endpoint. */
  url?: string;
  /** The deployed LasseCash contract id. Required for any contract read. */
  contractId: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  /**
   * The site's transaction index (`/api/index/txs`). When set, history-based
   * lists read it first and fall back to walking the node if it is absent,
   * unconfigured or incomplete — so the index can only make lists faster or
   * longer, never break them.
   */
  indexUrl?: string;
}

export class MagiBackend implements Backend {
  readonly name = "magi";
  readonly #url: string | undefined;
  readonly #contractId: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #timeoutMs: number;
  readonly #indexUrl: string | undefined;

  constructor(opts: MagiBackendOptions) {
    // Undefined = the public nodes with failover (see magi-nodes.ts).
    this.#url = opts.url;
    this.#contractId = opts.contractId;
    this.#fetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.#timeoutMs = opts.timeoutMs ?? 15_000;
    this.#indexUrl = opts.indexUrl;
  }

  /**
   * One page of the contract's transaction log, newest first, with the id and
   * anchor height the index keys on. The server's indexer calls this; nothing
   * in the browser needs it.
   */
  async fetchTxPage(offset: number, limit = 100): Promise<IndexedTx[]> {
    const data = await this.query<{ findTransaction: IndexedTx[] | null }>(
      `query($c: String!, $o: Int!, $l: Int!) { findTransaction(filterOptions: {byContract: $c, offset: $o, limit: $l}) {
        id anchr_height anchr_ts status required_auths required_posting_auths ops { type data } } }`,
      { c: this.#contractId, o: offset, l: limit },
    );
    return data.findTransaction ?? [];
  }

  /** One page of the contract's OUTPUTS, newest first — the index's second log. */
  async fetchOutputPage(offset: number, limit = 100): Promise<IndexedOutput[]> {
    const data = await this.query<{ findContractOutput: IndexedOutput[] | null }>(
      `query($c: String!, $o: Int!, $l: Int!) { findContractOutput(filterOptions: {byContract: $c, offset: $o, limit: $l}) {
        id block_height inputs results { ok ret } } }`,
      { c: this.#contractId, o: offset, l: limit },
    );
    return data.findContractOutput ?? [];
  }

  /**
   * The whole history from the index, or null when it cannot vouch for the
   * whole history (not configured, unreachable, or still backfilling).
   */
  async #fromIndex(actions: string[] = []): Promise<DiscoverTx[] | null> {
    if (!this.#indexUrl) return null;
    try {
      const q = actions.length ? `?actions=${actions.join(",")}` : "";
      const res = await this.#fetch(this.#indexUrl + q);
      if (!res.ok) return null;
      const body = (await res.json()) as { complete?: boolean; txs?: DiscoverTx[] };
      return body.complete && Array.isArray(body.txs) ? body.txs : null;
    } catch {
      return null;
    }
  }

  /** Every contract output from the index, or null unless it vouches for all of them. */
  async #fromIndexOutputs(): Promise<IndexedOutput[] | null> {
    if (!this.#indexUrl) return null;
    try {
      const res = await this.#fetch(this.#indexUrl.replace(/\/txs$/, "/outputs"));
      if (!res.ok) return null;
      const body = (await res.json()) as { complete?: boolean; outputs?: IndexedOutput[] };
      return body.complete && Array.isArray(body.outputs) ? body.outputs : null;
    } catch {
      return null;
    }
  }

  async query<T>(query: string, variables: Record<string, unknown> = {}, patient = false): Promise<T> {
    let res: Response;
    try {
      res = await magiFetch(JSON.stringify({ query, variables }), {
        url: this.#url, fetch: this.#fetch, timeoutMs: this.#timeoutMs,
        // PATIENT reads (deep history pages) wait up to 15 s before failing over:
        // a healthy node takes 5-10 s for them, and the short server failover
        // made every attempt give up, which emptied the feed and the chart.
        ...(patient ? { failoverMs: 15_000 } : {}),
      });
    } catch (cause) {
      // The message names every node tried and WHY each failed — a timeout, a
      // dropped link and a CORS refusal must not all read the same.
      throw new BackendError((cause as Error).message, undefined, cause);
    }

    const body = (await res.json()) as { data?: T; errors?: { message: string }[] };
    if (body.errors?.length) {
      throw new BackendError(`MAGI GraphQL: ${body.errors.map((e) => e.message).join("; ")}`,
        res.status, body.errors);
    }
    if (!body.data) throw new BackendError("MAGI returned no data", res.status, body);
    return body.data;
  }

  /** Raw contract state by key — the primitive every read is built on. */
  /**
   * MAGI's `getStateByKeys` refuses a request outside 1..100 keys — found
   * live 2026-08-25 once a real board grew past 14 members (16 candidates *
   * 6 governable parameters + shares + gov_board comfortably clears 100).
   * Batching here fixes every caller at once, since `state()` is the one
   * chokepoint every read in this file goes through.
   */
  async state(keys: string[]): Promise<Record<string, string>> {
    if (keys.length === 0) return {};
    const MAX_KEYS = 100;
    const batches: string[][] = [];
    for (let i = 0; i < keys.length; i += MAX_KEYS) {
      batches.push(keys.slice(i, i + MAX_KEYS));
    }
    const results = await Promise.all(
      batches.map((batch) =>
        this.query<{ getStateByKeys: Record<string, string> | null }>(
          `query($id: String!, $keys: [String!]!) { getStateByKeys(contractId: $id, keys: $keys) }`,
          { id: this.#contractId, keys: batch },
        ),
      ),
    );
    return Object.assign({}, ...results.map((r) => r.getStateByKeys ?? {}));
  }

  /**
   * An account's LASSECASH when the ledger lives in a standard magi_token.
   *
   * ⚠️ IT HAS TO BE A SIMULATED `balanceOf`, NOT A STATE READ. The token
   * stores balances as big-endian unsigned bytes, and the node's GraphQL
   * replaces every byte that is not valid UTF-8 with U+FFFD — 50,000,000,000
   * comes back as "\u000b\ufffd;t\u0000" and the number is gone. Measured
   * 2026-09-06; not our bug and not fixable from here. The CONTRACT reads the
   * same key byte-exactly (ContractStateGet does a plain string(bytes)), so
   * only outside readers are affected.
   *
   * Simulations cost no RC, so this is a round trip, not money.
   */
  /**
   * One account's calls of the given kinds, each with what the contract
   * RETURNED for it. History names the call; the output carries the settled
   * figure ("claimed <n>"). Results are matched to calls BY INDEX among the
   * transaction's call ops, as in poolLedger — never by action name.
   * Outputs are fetched only for transactions that carry a wanted call.
   */
  async accountCalls(account: string, actions: string[]): Promise<AccountCall[]> {
    const acct = account.includes(":") ? account : "hive:" + account;
    type Row = { id: string; anchr_height: number; anchr_ts: string; status: string;
                 output: { id: string }[] | null;
                 ops: { type: string; data: { action?: string; payload?: string } | null }[] };
    const rows: Row[] = [];
    for (let p = 0; p < 20; p++) {
      const data = await this.query<{ findTransaction: Row[] | null }>(
        `query($c: String!, $a: String!, $o: Int!) { findTransaction(filterOptions: {byContract: $c, byAccount: $a, offset: $o, limit: 100}) {
          id anchr_height anchr_ts status output { id } ops { type data } } }`,
        { c: this.#contractId, a: acct, o: p * 100 },
      );
      const page = data.findTransaction ?? [];
      rows.push(...page);
      if (page.length < 100) break;
    }
    const want = new Set(actions);
    const relevant = rows.filter((r) => r.status === "CONFIRMED"
      && r.ops.some((o) => o.type === "call" && want.has(o.data?.action ?? "")));
    const out: AccountCall[] = [];
    for (let i = 0; i < relevant.length; i += 4) {
      await Promise.all(relevant.slice(i, i + 4).map(async (tx) => {
        // ONE OUTPUT PER CONTRACT: a transaction that also calls the token
        // has two outputs; read each by its own id, keep ours, and map its
        // results by operation (see resultsByOp). Found 2026-10-03.
        const outputs: { inputs: string[]; results: { ok: boolean; ret: string | null }[] }[] = [];
        try {
          for (const { id } of tx.output ?? []) {
            const o = await this.query<{ findContractOutput: { contract_id: string; inputs: string[]; results: { ok: boolean; ret: string | null }[] }[] | null }>(
              `query($i: String!) { findContractOutput(filterOptions: {byId: $i, limit: 1}) { contract_id inputs results { ok ret } } }`,
              { i: id },
            );
            outputs.push(...(o.findContractOutput ?? []).filter((x) => x.contract_id === this.#contractId));
          }
        } catch { /* figures stay unknown; the call is still listed */ }
        const map = resultsByOp(outputs);
        let callIdx = 0;
        tx.ops.forEach((op, opIdx) => {
          if (op.type !== "call") return;
          const ci = callIdx++;
          const action = op.data?.action ?? "";
          if (!want.has(action)) return;
          const r = resultFor(map, tx.id, opIdx, ci);
          out.push({
            txId: tx.id, height: tx.anchr_height, time: tx.anchr_ts,
            action, payload: op.data?.payload ?? "",
            ok: r?.ok ?? false, ret: r?.ret ?? "",
          });
        });
      }));
    }
    return out.sort((a, b) => a.height - b.height);
  }

  /** See Backend.liquidBalance. Same sum the account view makes. */
  async liquidBalance(account: string): Promise<string> {
    const acct = account.includes(":") ? account : "hive:" + account;
    const st = await this.state(["cfg_token", "bal_" + acct]);
    const legacy = BigInt(st["bal_" + acct] || "0");
    const tokenId = st["cfg_token"];
    if (!tokenId) return legacy.toString();
    return (BigInt(await this.tokenBalance(tokenId, acct)) + legacy).toString();
  }

  async tokenBalance(tokenId: string, account: string): Promise<string> {
    const acct = account.includes(":") ? account : "hive:" + account;
    const data = await this.query<{
      simulateContractCalls: { success: boolean; ret?: string | null }[] | null;
    }>(
      `query($i: SimulateContractCallsInput!) {
         simulateContractCalls(input: $i) { success err_msg ret }
       }`,
      {
        i: {
          tx_id: "balanceOf",
          required_auths: acct,
          calls: [{
            contract_id: tokenId,
            action: "balanceOf",
            payload: JSON.stringify({ account: acct }),
            rc_limit: 10_000,
            intents: [],
          }],
        },
      },
    );
    const row = data.simulateContractCalls?.[0];
    if (!row?.success || !row.ret) return "0";
    try {
      return (JSON.parse(row.ret) as { balance?: string }).balance ?? "0";
    } catch {
      return "0";
    }
  }

  /**
   * The chain's verdict on a broadcast call.
   *
   * `findTransaction` reports PENDING until a MAGI block includes the call;
   * then CONFIRMED or FAILED. Contract outputs carry only `{ok, ret}` — the
   * error text lives in the raw output DAG (`errMsg`), so a FAILED verdict
   * fetches it from there. Found the hard way 2026-08-22: a mint the contract
   * refused showed NOTHING on the page, because Keychain only reports that
   * Hive accepted the transaction.
   */
  async txStatus(txId: string): Promise<TxStatus> {
    const data = await this.query<{
      findTransaction: { status: string; output?: { id: string }[] | null }[] | null;
    }>(
      `query($id: String!) { findTransaction(filterOptions: {byId: $id}) { status output { id } } }`,
      { id: txId },
    );
    const tx = data.findTransaction?.[0];
    if (!tx) return { status: "UNKNOWN" };
    if (tx.status === "CONFIRMED") return { status: "CONFIRMED" };
    if (tx.status !== "FAILED") return { status: "PENDING" };
    const cid = tx.output?.[0]?.id;
    if (!cid) return { status: "FAILED" };
    try {
      const dag = await this.query<{ getDagByCID: string }>(
        `query($c: String!) { getDagByCID(cidString: $c) }`,
        { c: cid },
      );
      const parsed = JSON.parse(dag.getDagByCID) as { results?: { errMsg?: string; err?: string }[] };
      const r = parsed.results?.[0];
      return { status: "FAILED", error: r?.errMsg || r?.err || undefined };
    } catch {
      return { status: "FAILED" };
    }
  }

  /** Current Hive height, which is MAGI's height space (3 seconds per unit). */
  async height(): Promise<number> {
    const data = await this.query<{ localNodeInfo: { last_processed_block: number } }>(
      `{ localNodeInfo { last_processed_block } }`,
    );
    return data.localNodeInfo.last_processed_block;
  }

  /**
   * An account's resource credits. Wired, because the RC guard depends on it.
   *
   * RC regenerates from staked balance and is what every transaction actually
   * costs — MAGI has no fees.
   */
  async resourceCredits(account: string): Promise<ResourceCredits | null> {
    // ⚠️ QUALIFY THE NAME. `getAccountRC` answers 0/0 — not null, not an
    // error — for an address it does not recognise, and a bare "lasseehlers"
    // is one of those: MAGI addresses are "hive:lasseehlers". A zero that
    // looks like a real reading is the worst possible failure here, because
    // every caller correctly concludes the account cannot afford anything.
    const data = await this.query<{
      getAccountRC: { amount: number; max_rcs: number } | null;
    }>(
      `query($a: String!) { getAccountRC(account: $a) { amount max_rcs } }`,
      { a: qualified(account) },
    );
    const rc = data.getAccountRC;
    if (!rc) return null;
    // A meter with no ceiling is not a meter: report "unknown" instead of a
    // zero the caller would act on.
    if (!rc.max_rcs) return null;
    return { amount: rc.amount, max: rc.max_rcs };
  }

  /**
   * The values in force for governable parameters, read from raw state.
   *
   * Governance is a standing MEDIAN, not a stored number: there is no key
   * holding "the" volume threshold. What state holds is `gov_board` (up to 20
   * candidate accounts), each account's `shr_<account>` L-Shares, and each
   * member's `gov_<param>_<account>` preference row — the same reads a foreign
   * dApp contract makes against the frozen public ABI, and the same ones
   * `contract/state/governance.go EffectiveParam` makes internally.
   *
   * Those rows go straight to `engine.effectiveValue`, which ranks the board
   * into the top 10, clamps every preference into the parameter's hardcoded
   * bounds and takes the lower median. NONE of that happens here — the median
   * and the bounds are exactly the sort of formula that must never exist twice.
   * A member who has never voted has no row; the engine skips them rather than
   * counting a zero, and with no votes at all the registered default stands.
   *
   * Batched deliberately: one read for the board, one for every share and
   * preference row across all the parameters asked for. Returns BASE-UNIT
   * strings, ready to hand back to the engine.
   */
  async governance(paramKeys: string[]): Promise<GovernanceMember[]> {
    const boardRaw = await this.state(["gov_board"]);
    const board = (boardRaw["gov_board"] ?? "").split("|").filter(Boolean);

    const keys = board.flatMap((a) =>
      ["shr_" + a, ...paramKeys.map((p) => `gov_${p}_${a}`)]);
    const rows = keys.length ? await this.state(keys) : {};

    return board.map((account) => {
      const preferences: Record<string, string | null> = {};
      for (const p of paramKeys) {
        // A MISSING KEY ON MAGI READS AS AN EMPTY STRING, not as absent — and
        // "" must become null, not 0. A member who has never voted is skipped
        // by the engine; one counted at zero would drag every median to the
        // floor.
        preferences[p] = rows[`gov_${p}_${account}`] || null;
      }
      return { account, shares: rows["shr_" + account] || "0", preferences };
    });
  }

  async #governed(paramKeys: string[]): Promise<Record<string, string>> {
    const members = await this.governance(paramKeys);

    const out: Record<string, string> = {};
    for (const p of paramKeys) {
      // An empty board is not a special case: the engine returns the
      // registered default for an empty member list, which is what a chain
      // with no consensus group is actually running.
      const r = engine.effectiveValue(p, members.map((m) => ({
        account: m.account,
        shares: m.shares,
        preference: m.preferences[p] ?? null,
      })));
      if (!r.ok) {
        throw new BackendError(`${p} is not a governable parameter`);
      }
      out[p] = toUnits(r.value).toString();
    }
    return out;
  }

  /**
   * Chain overview, assembled from raw state keys.
   *
   * AGGREGATION ONLY — every figure here is read, none is derived. The one
   * derived list, the consensus group, goes through engine.ConsensusGroup via
   * the same board+shares reads a foreign dApp contract would use (see the
   * frozen public ABI in CLAUDE.md).
   */
  async chain(): Promise<ChainInfo> {
    const [st, height] = await Promise.all([
      this.state([
        // Burned = the null account's balance: burning credits hive:null
        // (provably unspendable), so the burn total is visible forever.
        // The old sup_burned counter is retired.
        "cfg_genesis", "cfg_settled", "sup_migrated", "sup_emitted",
        "cfg_migtotal", "cfg_migburn",
        "bal_hive:null", "shares_total", "pool_lshare", "pool_viral",
        "pool_deep", "rsh_viral", "rsh_deep",
        "pool_liq", "amm_lc", "amm_hbd", "amm_shares", "amm_weight",
        "gov_board", "cfg_token",
      ]),
      this.height(),
    ]);
    /**
     * ⚠️ THE BURN TOTAL LIVES IN THE TOKEN NOW, not in `bal_hive:null`.
     *
     * Burning credits hive:null — provably unspendable, visible forever — but
     * since the token ledger went live (2026-09-08) that balance is a row in
     * the magi_token contract, and the legacy `bal_` key it used to occupy is
     * empty. Reading the old key made the Chain page's BURNED tile show 0.00
     * while null actually held 18.69M (Lasse, 2026-09-11). Same shape as the
     * /api/supply break three days earlier: the ledger moved, a reader did
     * not. Any other place that reads a `bal_` row for a figure people see
     * must be checked against this.
     */
    // The burn balance and the board's shares depend only on the first read,
    // not on each other, so they go out together: two round trips to the
    // node instead of three on every page that shows live figures.
    const board = (st["gov_board"] ?? "").split("|").filter(Boolean);
    const [nullBalance, shr] = await Promise.all([
      st["cfg_token"] ? this.tokenBalance(st["cfg_token"], "hive:null") : Promise.resolve(null),
      board.length ? this.state(board.map((a) => "shr_" + a)) : Promise.resolve({} as Record<string, string>),
    ]);
    const burnedUnits = nullBalance !== null
      ? (BigInt(nullBalance) + BigInt(st["bal_hive:null"] || "0")).toString()
      : st["bal_hive:null"];
    const group = engine.consensusGroup(
      board.map((a) => ({ account: a, shares: shr["shr_" + a] ?? "0" })),
    ).map((m) => m.account);
    return {
      height,
      timestamp: new Date().toISOString(),
      epoch: 0, // the contract derives epochs from block timestamps it alone sees
      genesis_height: num(st["cfg_genesis"]),
      token_contract: st["cfg_token"] ?? "",
      settled_height: num(st["cfg_settled"]),
      migrated_supply: units(st["sup_migrated"]),
      snapshot_total: units(String(
        BigInt(st["cfg_migtotal"] || "0") + BigInt(st["cfg_migburn"] || "0"))),
      snapshot_burned: units(st["cfg_migburn"] || "0"),
      total_emitted: units(st["sup_emitted"]),
      total_burned: units(burnedUnits),
      total_shares: units(st["shares_total"]),
      pool_lshare: units(st["pool_lshare"]),
      pool_viral: units(st["pool_viral"]),
      pool_deep: units(st["pool_deep"]),
      rsh_viral: units(st["rsh_viral"]),
      rsh_deep: units(st["rsh_deep"]),
      pool_liquidity: units(st["pool_liq"]),
      amm_lc: units(st["amm_lc"]),
      amm_hbd: units(st["amm_hbd"]),
      amm_shares: units(st["amm_shares"]),
      amm_weight: units(st["amm_weight"]),
      consensus_group: group,
    };
  }

  /**
   * One account, with every displayed figure computed by the ENGINE.
   *
   * The mint records are decoded here (decoding is aggregation; the field
   * order is the frozen append-only layout in contract/state/codec.go), but
   * every derived number — pending yield, claim-now value, bleed fraction —
   * comes from the engine WASM. If a figure is needed that the bridge does not
   * expose, extend the bridge; never compute it here.
   */
  async account(name: string): Promise<AccountView> {
    const acct = name.includes(":") ? name : "hive:" + name;
    const base = await this.state([
      "bal_" + acct, "shr_" + acct, "pend_" + acct, "mseq_" + acct,
      // Where LASSECASH lives. Empty until the ledger moves into a standard
      // magi_token; set afterwards, and then `bal_` is the legacy row that has
      // not migrated yet rather than the whole balance.
      "cfg_token",
      "set_" + acct + "_days", "acc_per", "acc_day", "cfg_genesis",
      "gov_board",
      // vote meters (absent = never voted = FULL; the contract's
      // NewVotePower starts at 100%)
      "vp_" + acct + "_0", "vp_" + acct + "_1",
      // liquidity tranches and the pool figures their views need
      "lpseq_" + acct, "amm_lc", "amm_hbd", "amm_shares",
      "pool_liq", "amm_accseen", "amm_accheld", "amm_acc", "amm_weight",
    ]);
    const height = await this.height();
    /**
     * The balance, from wherever it actually is.
     *
     * With a token ledger it is the token's balance PLUS any `bal_` row not
     * yet swept — both are the account's money, and during the migration an
     * account can briefly hold one of each, exactly as `state.Balance` does
     * on-chain. It has to come from `balanceOf`, not a state read: the node's
     * GraphQL destroys the token's raw bytes (see tokenBalance).
     */
    const tokenId = base["cfg_token"];
    const liquid = tokenId
      ? (
          BigInt(await this.tokenBalance(tokenId, acct)) +
          BigInt(base["bal_" + acct] || "0")
        ).toString()
      : base["bal_" + acct];
    const seq = num(base["mseq_" + acct]);

    const mintKeys: string[] = [];
    for (let id = 1; id <= seq; id++) mintKeys.push(`mint_${acct}_${id}`);
    const lseq = num(base["lpseq_" + acct]);
    for (let id = 1; id <= lseq; id++) mintKeys.push(`lp_${acct}_${id}`);
    const recs = mintKeys.length ? await this.state(mintKeys) : {};

    const genesis = num(base["cfg_genesis"]);
    // The day length comes from the ENGINE, never a literal: the TESTWINDOWS
    // build runs 120-height days (6 minutes), production 28,800. A hardcoded
    // 28_800 made maturity math 240x wrong against the test contract.
    const hpd = Number(engine.constants().heightsPerDay);
    const accPer = base["acc_per"] || "0";
    const accDay = num(base["acc_day"]);

    const mints = [];
    const accAtWanted = new Set<string>();
    const parsed: { id: number; f: string[] }[] = [];
    for (let id = 1; id <= seq; id++) {
      const raw = recs[`mint_${acct}_${id}`];
      if (!raw) continue;
      const f = raw.split("|");
      if (f.length < 6) continue;
      parsed.push({ id, f });
      const matDay = Math.floor(
        (num(f[2]) + Number(f[3]) * hpd - genesis) / hpd);
      if (accDay > matDay) accAtWanted.add("accAt_" + matDay);
    }
    const accAt = accAtWanted.size ? await this.state([...accAtWanted]) : {};

    for (const { id, f } of parsed) {
      const [principal, shares, startHeight, days, ga, ended] = f;
      const accStart = f[6] ?? "0";
      const start = num(startHeight);
      const nDays = Number(days);
      const maturity = start + nDays * hpd;
      const matDay = Math.floor((maturity - genesis) / hpd);
      const mature = height >= maturity;
      // The chain refuses a claim until the maturity DAY has closed BY HEIGHT.
      // Not "until the accrual walk has crossed it": the claim call performs
      // that walk itself, so once the day boundary has passed the claim goes
      // through even while acc_day still lags. The first version compared
      // against accDay and showed "claimable in 22 hours" for a mint the
      // chain accepted at that moment (Lasse, 2026-09-08 22:44).
      const today = Math.floor((height - genesis) / hpd);
      const claimable = mature && today > matDay;
      // accEnd, the accumulator reading this mint stops earning at:
      //  - not mature: the live accumulator (still earning)
      //  - mature and the day's checkpoint is written: that checkpoint (exact)
      //  - mature, checkpoint not yet written: the live accumulator as a FLOOR.
      //    It has accrued through the previous day and the checkpoint can only
      //    be higher, so the claim pays at least this. Measured 2026-09-08:
      //    preview 2.13, chain paid 2.39. On the maturity day itself the chain
      //    still refuses the claim until the day closes (mint.go, 2026-08-23);
      //    `claimable` says so and the pages label the figure accordingly.
      //    Showing zero that day (2026-08-24) read as a mint that earned
      //    nothing — Lasse, on a 7-day mint, 2026-11-04.
      const accEnd = mature && accDay > matDay
        ? (accAt["accAt_" + matDay] || "0")
        : accPer;
      const accrued = engine.entitlement(shares ?? "0", accStart, accEnd);
      const view = engine.previewMintClose(
        {
          principal: units(principal), shares: units(shares),
          start_height: start, days: nDays, good_accounting: ga === "1",
        },
        height, toUnits(accrued).toString(),
      );
      mints.push({
        id,
        principal: units(principal),
        shares: units(shares),
        start_height: start,
        days: nDays,
        maturity_height: maturity,
        maturity_time: new Date(
          Date.now() + (maturity - height) * 3_000).toISOString(),
        mature,
        claimable,
        good_accounting: ga === "1",
        // From the ENGINE, never a formula here: this line used to carry the
        // superseded "7 days before maturity" rule while the engine had moved
        // to "during the grace after maturity" — caught live 2026-08-22.
        can_arm_good_accounting: view.canArmGoodAccounting && ended !== "1",
        ended: ended === "1",
        pending_yield: ended === "1" ? "0.00000000" : accrued,
        if_claimed_now: view.toOwner,
        slashed_if_claimed_now: view.toRewardPool,
        bleed_remaining_pct: view.bleedRemaining,
      });
    }

    const board = (base["gov_board"] ?? "").split("|").filter(Boolean);
    // MAGI HBD balance: the node keeps milli-HBD; the view uses 1e8 base units.
    let hbdBalance = 0;
    let hiveBalance = 0;
    try {
      const bal = await this.query<{ getAccountBalance: { hbd: number; hive: number } | null }>(
        `query($a: String!) { getAccountBalance(account: $a) { hbd hive } }`, { a: acct });
      hbdBalance = (bal.getAccountBalance?.hbd ?? 0) * 100_000;
      hiveBalance = (bal.getAccountBalance?.hive ?? 0) * 100_000;
    } catch { /* an account with no ledger record simply has none */ }

    // Vote meters: the engine regenerates the stored reading to `height`.
    const votePowerOf = (w: 0 | 1): string => {
      const raw = base[`vp_${acct}_${w}`];
      if (!raw) return units(engine.constants().multScale);
      const [power = "0", last = "0"] = raw.split("|");
      return engine.votePower(power, num(last), height, w);
    };

    // Liquidity tranches, newest first, through the same engine function the
    // contract uses (trancheView → engine.PoolRewardsOwed / WithdrawAmounts).
    const tranches = [];
    for (let id = lseq; id >= 1; id--) {
      const raw = recs[`lp_${acct}_${id}`];
      if (!raw) continue;
      // Frozen field order (contract/state/pool.go encodeTranche):
      // shares|startHeight|weight|closed|accStart|lastTouch
      const f = raw.split("|");
      if (f.length < 4) continue;
      // A tranche encoded before LastTouch was appended has no field 5;
      // decodeTranche's own fallback is the deposit height (field 1).
      const lastTouch = f[5] ?? f[1];
      const tv = engine.trancheView({
        shares: f[0] ?? "0", startHeight: num(f[1]), weight: f[2] ?? "0", accStart: f[4] ?? "0",
        height,
        totalShares: base["amm_shares"] || "0", lcReserve: base["amm_lc"] || "0",
        hbdReserve: base["amm_hbd"] || "0", poolLiq: base["pool_liq"] || "0",
        accSeen: base["amm_accseen"] || "0", accHeld: base["amm_accheld"] || "0",
        acc: base["amm_acc"] || "0", totalWeight: base["amm_weight"] || "0",
      });
      tranches.push({
        id,
        shares: units(f[0]),
        start_height: num(f[1]),
        age_days: tv.age_days,
        loyalty_multiplier: tv.loyalty,
        weight: units(f[2]),
        closed: f[3] === "1",
        value_lc: tv.value_lc,
        value_hbd: tv.value_hbd,
        pending_reward: tv.pending_reward,
        last_touch: num(lastTouch),
      });
    }

    return {
      account: acct,
      balance: units(liquid),
      shares: units(base["shr_" + acct]),
      pending: units((base["pend_" + acct] ?? "0").split("|")[0]),
      pending_curation: 0, // informational only; needs the queue cursors
      pending_epoch: num((base["pend_" + acct] ?? "0|0").split("|")[1]),
      // An account that never called set_duration gets the contract's default,
      // which is the migration-mint length (DefaultDurationDays in
      // contract/state/mint.go). Only true once the 2026-09 code update is
      // live on this contract — the pre-update code defaulted to 1,095.
      mint_duration_days:
        num(base["set_" + acct + "_days"]) || engine.constants().migrationMintDays,
      // The caller's liquid HBD on MAGI from `getAccountBalance` (the ledger,
      // not contract state), in the engine's 1e8 base units like every other
      // amount in this view. The node keeps milli-HBD.
      hbd: hbdBalance,
      hive: hiveBalance,
      vote_power: { viral: votePowerOf(0), deep: votePowerOf(1) },
      mints,
      tranches,
      is_consensus_member: board.includes(acct),
    };
  }
  /**
   * The feed, built from transaction history.
   *
   * The contract cannot enumerate posts (no unbounded iteration on-chain), so
   * DISCOVERY comes from `findTransaction byContract` — every `post` call ever
   * made names its author and permlink. The MONEY data then comes from the
   * post's state record, which is authoritative; history only tells us where
   * to look. A post register whose transaction failed simply has no record and
   * is dropped.
   */
  /**
   * Which posts exist, from transaction history.
   *
   * The contract cannot enumerate its own posts — unbounded iteration does not
   * fit in the gas budget — so DISCOVERY is history: every `post` call ever
   * made names its author and permlink. What is TRUE about each one still comes
   * from its state record; history only says where to look.
   */
  async #discover(
    limit: number,
    action: "post" | "comment" = "post",
    accept?: (payload: string) => boolean,
  ): Promise<{ author: string; permlink: string; payload: string }[]> {
    // ⚠️ ONE PAGE IS NOT A FEED. The node caps a page at 100 transactions,
    // and by 2026-09-03 — three days after launch — the newest 100 reached
    // back only to Sep 1 midday: every post registered on launch day had
    // silently dropped out of the feed unless a recent vote re-surfaced it.
    // So discovery PAGES (the node supports offset).
    //
    // NO TIME HORIZON — removed 2026-10-03. It used to stop at the deep payout
    // window (31 days), which a month after launch began dropping launch-week
    // posts off the feed and off their author's profile, while the whole
    // contract history was 318 transactions: four requests. Reading all of it
    // costs the same as reading the window did. The page cap is the only
    // bound, a rate-limit courtesy; when the chain outgrows 2,000 calls the
    // fix is the indexer, not a bigger cap.
    // Posts are discovered from `post` calls AND first votes (see discoveredCalls).
    const indexed = await this.#fromIndex(action === "post" ? ["post", "vote"] : [action]);
    if (indexed) return discoveredCalls(indexed, limit, action, accept);

    const MAX_PAGES = 20;
    const txs: DiscoverTx[] = [];
    // PAGES ARE FETCHED IN PARALLEL, four at a time (18 Oct 2026). The history
    // is five pages now and the node answers a deep page in 5-10 s, so reading
    // them one after another took ~20 s and made the feed, the sitemap and every
    // cold post page slow. Order is kept (results are appended by page number),
    // and four at a time keeps the request count the same as before.
    const BATCH = 4;
    const fetchPage = async (page: number): Promise<DiscoverTx[]> => {
      const data = await this.query<{ findTransaction: DiscoverTx[] }>(
        // MAGI rejects limit outside 1..100 — the node enforces the cap.
        // BOTH auth lists: a posting-key call (post, comment, vote — i.e.
        // every content call a real user makes) names its signer ONLY in
        // required_posting_auths. Found 2026-08-22 when the first real post
        // registered fine and the feed stayed empty.
        `query($c: String!, $o: Int!) { findTransaction(filterOptions: {byContract: $c, limit: 100, offset: $o}) {
          anchr_ts status required_auths required_posting_auths ops { type data } } }`,
        { c: this.#contractId, o: page * 100 },
        true,
      );
      return data.findTransaction ?? [];
    };
    for (let start = 0; start < MAX_PAGES; start += BATCH) {
      const batch = await Promise.all(
        Array.from({ length: Math.min(BATCH, MAX_PAGES - start) }, (_, i) => fetchPage(start + i)),
      );
      let exhausted = false;
      for (const rows of batch) {
        txs.push(...rows);
        if (rows.length < 100) { exhausted = true; break; } // history exhausted
      }
      if (exhausted) break;
    }
    return discoveredCalls(txs, limit, action, accept);
  }

  /**
   * Post metadata with NO money in it, and — the point — no ENGINE either.
   *
   * `posts()` asks the engine for each post's pending payout, which means it
   * needs the WASM loaded. That is fine in a browser and impossible in an edge
   * worker, where the site is server-rendered. Everything a crawler, a sitemap
   * or an RSS feed needs is content: who wrote it, when, and which window it
   * is in. All three are in the record or derivable from block height.
   *
   * So this exists to keep server rendering free of the engine WITHOUT growing
   * a second implementation of anything — there is no arithmetic here beyond
   * turning a height difference into a timestamp, which is what the chain's own
   * 3-second block time means.
   */
  async postsMeta(limit = 50): Promise<PostMeta[]> {
    const found = await this.#discover(limit);
    if (found.length === 0) return this.#tagged(found);

    const [records, height] = await Promise.all([
      this.state(found.map((p) => `post_${p.author}_${p.permlink}`)),
      this.height(),
    ]);

    const out: PostMeta[] = [];
    for (const { author, permlink } of found) {
      const raw = records[`post_${author}_${permlink}`];
      if (!raw) continue; // registered call failed, or record swept
      const f = raw.split("|");
      if (f.length < 6) continue;
      // A REPLY IS NOT AN ARTICLE, whichever call created it.
      //
      // Discovery reads `vote` targets as well as `post` calls, because a
      // first vote registers a post nobody published through us. It also
      // registers a COMMENT that way — the record keeps its parent (fields
      // 10-11), so the chain knows perfectly well what it is; the feed simply
      // never asked. @tibfox's "nice!" turned up as a top-level article
      // titled with its own permlink, 2026-09-01, minutes after Hive replies
      // became votable here.
      if (f[9]) continue;
      const created = Number(f[1] ?? 0) || 0;
      out.push({
        author,
        permlink,
        window: f[0] === "1" ? "deep" : "viral",
        created_height: created,
        created_time: new Date(Date.now() - (height - created) * 3_000).toISOString(),
        // Presentation fields live on the CONTENT layer (Hive). Never invented
        // here — the caller fetches them with content().
        title: "",
        summary: "",
        body_excerpt: "",
        tags: null,
        registered: true,
      });
    }
    // Registered posts first, then the tagged-but-unregistered ones. The feed
    // orders the list itself; this only guarantees both kinds are IN it.
    return [...await this.#hydrate(out), ...await this.#tagged(found)];
  }

  async postMeta(author: string, permlink: string): Promise<PostMeta | null> {
    const key = `post_${author}_${permlink}`;
    const [records, height] = await Promise.all([this.state([key]), this.height()]);
    const raw = records[key];
    if (!raw) return null;
    const f = raw.split("|");
    // Same two rules postsMeta() applies: a short record is not one of ours,
    // and a reply (field 9 is its parent) is not an article.
    if (f.length < 6 || f[9]) return null;
    const created = Number(f[1] ?? 0) || 0;
    return {
      author,
      permlink,
      window: f[0] === "1" ? "deep" : "viral",
      created_height: created,
      created_time: new Date(Date.now() - (height - created) * 3_000).toISOString(),
      // Presentation fields come from the content layer, as in postsMeta().
      title: "",
      summary: "",
      body_excerpt: "",
      tags: null,
      registered: true,
    };
  }

  /**
   * The registered replies under a post, content only — for the server-
   * rendered page, so crawlers read the conversation (Lasse 2026-12-04: a
   * comment that Google never sees helps nobody find LasseCash).
   *
   * CHEAP BY DESIGN, because a Worker page view may make only 50 outgoing
   * requests: ONE `bridge.get_discussion` returns the whole Hive thread, ONE
   * state read says which of those replies are registered with the contract.
   * No history walk, no engine. Hive-only replies are not included: whether
   * one shows depends on the comment threshold, which needs the engine, and
   * the engine never runs server-side. Registration already passed that gate.
   */
  async commentsMeta(author: string, permlink: string): Promise<CommentMeta[]> {
    type Row = {
      author: string; permlink: string; body: string; created: string;
      parent_author: string; parent_permlink: string; depth: number;
    };
    const thread = await this.#hiveRpc<Record<string, Row>>(
      "bridge.get_discussion", { author: author.replace(/^hive:/, ""), permlink });
    const replies = Object.values(thread ?? {}).filter((r) => r.depth > 0).slice(0, 200);
    if (replies.length === 0) return [];
    const keyOf = (r: Row) => `post_${qualified(r.author)}_${r.permlink}`;
    const records = await this.state(replies.map(keyOf));
    return replies
      // A registered REPLY: a record exists and field 9 names its parent.
      .filter((r) => { const f = (records[keyOf(r)] ?? "").split("|"); return f.length >= 6 && !!f[9]; })
      .map((r) => ({
        author: qualified(r.author), permlink: r.permlink,
        parent_author: qualified(r.parent_author), parent_permlink: r.parent_permlink,
        created: r.created ? `${r.created}Z` : "", body: r.body ?? "",
      }))
      .sort((a, b) => a.created.localeCompare(b.created));
  }

  async posts(limit = 50): Promise<PostView[]> {
    const found = await this.#discover(limit);
    const [views, tagged] = await Promise.all([
      this.#viewsFor(found).then((v) => this.#hydrate(v)),
      this.#tagged(found),
    ]);
    // A REPLY IS NOT AN ARTICLE — the same rule postsMeta() applies, and it
    // has to be applied HERE too or the feed disagrees with itself: the
    // server renders without the reply, the browser hydrates it back in.
    // @tibfox's "nice!" survived the first fix exactly that way.
    //
    // NOT inside #viewsFor, which is deliberate: comments() builds its list
    // from the same helper, so filtering there would empty every comment
    // section instead of tidying the feed.
    return [...views.filter((v) => !v.parent_author), ...tagged];
  }

  /**
   * Posts that are on Hive under the `lassecash` tag but not on the chain.
   *
   * THE RULE, and it is deliberately narrow: a root post tagged `lassecash`
   * whose AUTHOR holds at least the viral posting threshold in L-Shares is
   * SHOWN on LasseCash before anybody registers it. It earns nothing until the
   * first vote, which is what registers it — the contract's `vote` entrypoint
   * calls `registerForAuthor` when it does not recognise author|permlink, so a
   * vote is the registration and no separate step exists. The tag decides
   * NOTHING ELSE: not the window (always viral), not the split, not the payout.
   *
   * Eligibility is the ENGINE's call, not this file's: `engine.canPost` is the
   * same `engine.CanPost` the contract runs before it will accept a post, so a
   * post shown here is one the chain would register. The threshold comes from
   * `#governed`, i.e. the live median of the top ten — never a constant.
   *
   * EVERY failure is swallowed to an empty list, and there are two real ones:
   *
   *   - api.hive.blog is slow or down. Registered posts are chain truth and
   *     must still render; a tag is a discovery hint, not a dependency.
   *   - THE ENGINE IS NOT LOADED. `postsMeta()` runs in a Cloudflare worker,
   *     which has no WASM engine by design — and eligibility is the engine's
   *     call, so server rendering simply does not include tagged posts. They
   *     arrive a few hundred milliseconds later when the browser calls
   *     `posts()` with the engine loaded, which is the same deal money already
   *     gets. Guessing at eligibility here instead would be the second
   *     implementation the golden rule forbids.
   */
  async #tagged(registered: { author: string; permlink: string }[]): Promise<PostView[]> {
    try {
      const rows = await this.#taggedCached();
      if (rows.length === 0) return [];

      // One state read for every candidate author, one governance read for
      // the threshold. Both are needed before a single row can be judged, so
      // they go out together.
      const authors = [...new Set(rows.map((r) => qualified(r.author)))];
      const c = engine.constants();
      const [shares, governed] = await Promise.all([
        this.state(authors.map((a) => `shr_${a}`)),
        this.#governed([c.paramPostThresholdViral]),
      ]);
      const byAuthor: Record<string, string> = {};
      for (const a of authors) byAuthor[a] = shares[`shr_${a}`] || "0";

      const windowMs = Number(c.viralPayoutDays) * Number(c.heightsPerDay) * 3_000;
      const [genesisRow, height] = await Promise.all([this.state(["cfg_genesis"]), this.height()]);
      const genesisMs = Date.now() - (height - num(genesisRow["cfg_genesis"])) * 3_000;
      const notBefore = Math.max(Date.now() - windowMs, genesisMs);
      return mergeTagged(registered, rows, byAuthor,
        governed[c.paramPostThresholdViral] ?? "0", notBefore);
    } catch {
      return [];
    }
  }

  /**
   * The tagged-post fetch, cached for a minute.
   *
   * A feed render, a profile render and a post page all ask for the same list
   * within the same second; Hive's public API is shared infrastructure every
   * post on the network depends on, and hammering it for a list that changes
   * every few minutes would be rude and slow in equal measure.
   */
  #taggedAt = 0;
  #taggedList: Promise<HiveTaggedPost[]> | undefined;

  #taggedCached(): Promise<HiveTaggedPost[]> {
    const now = Date.now();
    const start = () => {
      this.#taggedAt = Date.now();
      return (this.#taggedList = this.#fetchTagged().catch(() => []));
    };
    if (!this.#taggedList || now - this.#taggedAt >= TAGGED_CACHE_MS) return start();
    return joinShared(this.#taggedList, start);
  }

  /** The newest posts carrying the `lassecash` tag, straight from Hive. */
  async #fetchTagged(limit = 50): Promise<HiveTaggedPost[]> {
    // Hive's tag listings SILENTLY DROP "grayed" authors (reputation below
    // zero). Found 2026-08-22 with Lasse's own account (−12.6 from the old
    // downvote war): his tagged post existed, `get_post` returned it, and no
    // tag query would ever list it. That is exactly the censorship LasseCash
    // does not do, so the tag listing is only the first source. The second is
    // a per-author sweep of the governance board — `get_account_posts` does
    // include grayed posts — which covers precisely the whales a downvote mob
    // targets. Any other grayed author's post still works by direct URL, and
    // joins the feed the moment anyone votes on it (first vote registers).
    const [ranked, board] = await Promise.all([
      this.#hiveRpc<HiveTaggedPost[]>("bridge.get_ranked_posts",
        // "created" is newest-first. Trending on Hive is Hive's own ranking of
        // Hive's own rewards, which has nothing to do with what a post earns
        // here — LasseCash ranks by ITS pending payout, so all this needs is a
        // recent window to look in.
        { sort: "created", tag: LASSECASH_TAG, limit }),
      this.#boardPosts(),
    ]);
    const seen = new Set<string>();
    const out: HiveTaggedPost[] = [];
    for (const p of [...(ranked ?? []), ...board]) {
      const k = `${p.author}/${p.permlink}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(p);
    }
    return out;
  }

  /**
   * Recent `lassecash`-tagged blog posts of every `gov_board` account.
   *
   * Per-member results are kept as a last-good cache: this fires up to 20
   * parallel calls at api.hive.blog, and when one is dropped or rate-limited
   * the old behaviour was an empty list for that member — their posts
   * flickered out of the feed for a render and came back on the next.
   * Observed 2026-09-03: three members' posts vanished from one build and
   * were present in the next three. Stale-for-a-render beats gone.
   */
  #boardCache = new Map<string, HiveTaggedPost[]>();

  async #boardPosts(): Promise<HiveTaggedPost[]> {
    const st = await this.state(["gov_board"]);
    const members = (st["gov_board"] || "").split("|").filter(Boolean).slice(0, 20);
    // ONE batch request for every member, not one each (2026-11-11): the
    // per-member calls were up to 20 of a Worker's 50 subrequests per page
    // view, and with the history walk they pushed the feed past the cap.
    const all = await this.#hiveBatch<HiveTaggedPost[]>("bridge.get_account_posts",
      members.map((acct) => ({ sort: "posts", account: acct.replace(/^hive:/, ""), limit: 10 })))
      .catch(() => members.map(() => null));
    const lists = members.map((acct, i) => {
      const rows = all[i];
      if (rows === null) return this.#boardCache.get(acct) ?? [];
      const tagged = (rows ?? []).filter((p) => {
        const meta = p.json_metadata;
        const tags = typeof meta === "string"
          ? (() => { try { return (JSON.parse(meta) as { tags?: string[] }).tags ?? []; } catch { return []; } })()
          : ((meta as { tags?: string[] } | null | undefined)?.tags ?? []);
        return Array.isArray(tags) && tags.includes(LASSECASH_TAG);
      });
      this.#boardCache.set(acct, tagged);
      return tagged;
    });
    return lists.flat();
  }

  /**
   * A mapped-asset balance — BTC today — in that asset's own base units.
   *
   * Mapped assets are NOT in `getAccountBalance`, which reports only
   * hbd/hive/hbd_savings/hive_consensus. They live in the mapping contract's
   * own state under `a-<account>`, as raw bytes: see vsc-eco/utxo-mapping.
   */
  async mappedBalance(contractId: string, account: string): Promise<bigint | null> {
    try {
      const key = `${MAPPED_BALANCE_PREFIX}${qualified(account)}`;
      const data = await this.query<{ getStateByKeys: Record<string, string | null> }>(
        `query($c: String!, $k: [String!]!) { getStateByKeys(contractId: $c, keys: $k, encoding: "hex") }`,
        { c: contractId, k: [key] },
      );
      const hex = data.getStateByKeys?.[key];
      // An absent key is a real zero here: the contract writes a balance only
      // once an account has one.
      if (hex === null || hex === undefined) return 0n;
      if (hex === "") return 0n;
      return BigInt("0x" + hex);
    } catch {
      return null;
    }
  }

  /**
   * Live reserves of one of MAGI's own pools.
   *
   * `r0`/`r1` are read with HEX encoding — that is how the pool stores them
   * and how Altera reads them; asking for the default encoding returns null
   * and would look exactly like an empty pool. Verified against Altera's own
   * Pools tab, to the unit, 2026-09-01.
   */
  async magiPoolReserves(contractId: string): Promise<{ r0: bigint; r1: bigint } | null> {
    try {
      const data = await this.query<{ getStateByKeys: Record<string, string | null> }>(
        `query($c: String!) { getStateByKeys(contractId: $c, keys: ["r0","r1"], encoding: "hex") }`,
        { c: contractId },
      );
      const r0 = data.getStateByKeys?.["r0"];
      const r1 = data.getStateByKeys?.["r1"];
      if (!r0 || !r1) return null;
      const a = BigInt("0x" + r0);
      const b = BigInt("0x" + r1);
      // A pool with an empty side cannot be quoted; say nothing rather than
      // divide by it.
      if (a <= 0n || b <= 0n) return null;
      return { r0: a, r1: b };
    } catch {
      return null;
    }
  }

  /**
   * What this account holds on HIVE L1 — the other side of the bridge.
   *
   * A DEPOSIT SPENDS THIS, not the MAGI balance, and the two are easy to
   * confuse because they are the same asset in two places. Found the hard way
   * 2026-09-01: the wallet showed 74 HBD on MAGI, offered a Deposit button,
   * and the wallet refused with "insufficient HBD" — correctly, because the
   * Hive side was empty. A page that shows one balance and spends another is
   * the page's bug, not the user's.
   */
  async hiveBalances(account: string): Promise<{ hbd: string; hive: string } | null> {
    const bare = account.replace(/^hive:/, "");
    try {
      const r = await this.#hiveRpc<{ hbd_balance: string; balance: string }[]>(
        "condenser_api.get_accounts", [[bare]]);
      const a = r?.[0];
      if (!a) return null;
      // "1.234 HBD" -> "1.234"
      return { hbd: (a.hbd_balance ?? "0").split(" ")[0] ?? "0", hive: (a.balance ?? "0").split(" ")[0] ?? "0" };
    } catch {
      return null;
    }
  }

  /**
   * The account's RC on HIVE L1 — a different meter from MAGI's, and both
   * have to be alive for LasseCash to work.
   *
   * A post here is a Hive `comment` AND a MAGI contract call in ONE signed
   * transaction, so an empty Hive meter and an empty MAGI meter fail the same
   * action for completely different reasons and with completely different
   * fixes: Hive RC regenerates from staked HIVE POWER over about five days
   * and cannot be bought, while MAGI RC is HBD held on MAGI and is fixed the
   * moment that HBD arrives. Showing one without the other tells half a story.
   *
   * `rc_manabar.current_mana` is a snapshot from `last_update_time`, not a
   * live figure: Hive regenerates the whole bar over 5 days, so the reading
   * is aged forward here rather than reported stale. Null on any failure —
   * a missing meter is honest, a wrong one is not.
   */
  async hiveResourceCredits(account: string): Promise<ResourceCredits | null> {
    const bare = account.replace(/^hive:/, "");
    try {
      const r = await this.#hiveRpc<{
        rc_accounts: { max_rc: string; rc_manabar: { current_mana: string; last_update_time: number } }[];
      }>("rc_api.find_rc_accounts", { accounts: [bare] });
      const row = r?.rc_accounts?.[0];
      if (!row) return null;
      const max = Number(row.max_rc);
      const stamp = Number(row.rc_manabar.last_update_time);
      const elapsed = Math.max(0, Math.floor(Date.now() / 1000) - stamp);
      // Hive regenerates a full bar in 5 days; cap at max.
      const REGEN_SECONDS = 5 * 24 * 60 * 60;
      const grown = Number(row.rc_manabar.current_mana) + (max * elapsed) / REGEN_SECONDS;
      const amount = Math.min(max, grown);
      if (!Number.isFinite(amount) || !Number.isFinite(max) || max <= 0) return null;
      return { amount, max };
    } catch {
      return null;
    }
  }

  /**
   * One Hive API call, tried node by node.
   *
   * ONE HIVE NODE IS NOT A NETWORK EITHER (2026-11-11). api.hive.blog kept
   * answering browsers but stopped answering Cloudflare's servers, so every
   * server-rendered post page read "never published" and lost its body, cover
   * and og:image, while the same feed in a browser looked fine. A node that
   * refuses, errors or takes longer than HIVE_NODE_TIMEOUT_MS hands over to the
   * next. A JSON answer with `result: null` is an ANSWER (no such post) and is
   * returned, not retried.
   */
  async #hiveRpc<T>(method: string, params: unknown): Promise<T | null> {
    let last: unknown;
    for (const node of HIVE_NODES) {
      try {
        const res = await this.#fetch(node, {
          method: "POST",
          headers: { "Content-Type": "application/json", "User-Agent": "lassecash.com" },
          body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
          signal: AbortSignal.timeout(HIVE_NODE_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`${node} HTTP ${res.status}`);
        const body = (await res.json()) as { result?: T; error?: { message?: string } };
        if (body.error && body.result === undefined) throw new Error(`${node} ${body.error.message ?? "error"}`);
        return body.result ?? null;
      } catch (e) {
        last = e;
      }
    }
    throw last instanceof Error ? last : new Error("no Hive node answered");
  }

  /**
   * Many calls of ONE method in a single JSON-RPC batch, with the same node
   * failover as `#hiveRpc`. Answers come back in input order; an item the
   * node answered with an error (Hive's reply for a post that does not exist)
   * is null.
   *
   * WHY A BATCH (2026-11-11). The feed filled 50 posts with 50 separate Hive
   * requests on top of the chain history walk, and a Cloudflare Worker on the
   * free plan may make only 50 outgoing requests per page view. Past the cap
   * every Hive read was refused, and the feed lost all its titles and covers.
   */
  async #hiveBatch<T>(method: string, paramsList: unknown[]): Promise<(T | null)[]> {
    if (!paramsList.length) return [];
    let last: unknown;
    for (const node of HIVE_NODES) {
      try {
        const res = await this.#fetch(node, {
          method: "POST",
          headers: { "Content-Type": "application/json", "User-Agent": "lassecash.com" },
          body: JSON.stringify(paramsList.map((params, id) => ({ jsonrpc: "2.0", method, params, id }))),
          signal: AbortSignal.timeout(HIVE_NODE_TIMEOUT_MS * 2),
        });
        if (!res.ok) throw new Error(`${node} HTTP ${res.status}`);
        const rows = (await res.json()) as { id?: number; result?: T }[];
        if (!Array.isArray(rows)) throw new Error(`${node} answered a batch with a single reply`);
        const out: (T | null)[] = paramsList.map(() => null);
        for (const r of rows) if (typeof r.id === "number" && r.id < out.length) out[r.id] = r.result ?? null;
        return out;
      } catch (e) {
        last = e;
      }
    }
    throw last instanceof Error ? last : new Error("no Hive node answered");
  }

  /**
   * This account's recent contract calls, newest first.
   *
   * The answer to "did that go through?", which is otherwise a GraphQL query
   * nobody should have to write. Status comes from the chain, and a FAILED
   * row is kept rather than hidden: a refusal is the most useful row on the
   * list, because it is the one the user is looking for.
   */
  async accountOps(account: string, limit = 30): Promise<AccountOp[]> {
    const addr = qualified(account);
    const data = await this.query<{
      findTransaction: {
        id: string; anchr_ts: string; status: string;
        required_auths: string[]; required_posting_auths: string[];
        output: { id: string }[] | null;
        ops: { type: string; data: { action?: string; payload?: string; contract_id?: string; from?: string; to?: string; amount?: string; asset?: string } }[];
      }[];
    }>(
      `query($a: String!, $l: Int!) { findTransaction(filterOptions: {byAccount: $a, limit: $l}) {
        id anchr_ts status required_auths required_posting_auths output { id } ops { type data } } }`,
      { a: addr, l: Math.min(100, limit) },
    );

    // WHAT CAME BACK. A row that says "Closed mint #1" without the amount
    // paid hides the one figure the owner wants (Lasse, 2026-10-04, on his
    // 7,063,213 claim). Calls that pay out carry the settled amount in their
    // RETURN VALUE; fetch it for those transactions only, four at a time.
    const PAYS = new Set(["claim_mint", "claim_pool", "claim_curation", "claim_migration",
      "remove_liquidity", "swap_lassecash_hbd", "swap_hbd_lassecash", "swap_lc_hbd", "swap_hbd_lc",
      "payout", "sweep_mint", "sweep_tranche",
      // The DAO router's swap answers with the amount it paid out; without this
      // the wallet showed a router swap with no "received" (18 Oct 2026).
      "execute"]);
    const txs = data.findTransaction ?? [];
    const rets = new Map<string, ReturnType<typeof resultsByOp>>();
    const routerRets = new Map<string, string>();
    const wanted = txs.filter((t) => t.status === "CONFIRMED"
      && (t.ops ?? []).some((o) => o.type === "call" && PAYS.has(o.data?.action ?? "")));
    for (let i = 0; i < wanted.length; i += 4) {
      await Promise.all(wanted.slice(i, i + 4).map(async (tx) => {
        const outputs: { inputs: string[]; results: { ok: boolean; ret: string | null }[] }[] = [];
        try {
          for (const { id } of tx.output ?? []) {
            const o = await this.query<{ findContractOutput: { contract_id: string; inputs: string[]; results: { ok: boolean; ret: string | null }[] }[] | null }>(
              `query($i: String!) { findContractOutput(filterOptions: {byId: $i, limit: 1}) { contract_id inputs results { ok ret } } }`,
              { i: id },
            );
            outputs.push(...(o.findContractOutput ?? []).filter((x) => x.contract_id === this.#contractId));
            // The ROUTER answers a native-pool swap, in an output of its own
            // keyed by the bare transaction id (one result, whatever the op
            // index), so it is kept apart: mixed into `outputs` it would land
            // on op 0 and collide with the allowance a sell carries in front.
            for (const x of o.findContractOutput ?? []) {
              if (x.contract_id !== NATIVE_ROUTER_ID) continue;
              const r = x.results?.[0];
              if (r?.ok && r.ret) routerRets.set(tx.id, r.ret);
            }
          }
        } catch { /* the row still shows; only the amount is missing */ }
        rets.set(tx.id, resultsByOp(outputs));
      }));
    }

    const out: AccountOp[] = [];
    for (const tx of txs) {
      let callIdx = 0;
      for (const [opIdx, op] of (tx.ops ?? []).entries()) {
        if (op.type !== "call" || !op.data?.action) continue;
        const ci = callIdx++;
        const map = rets.get(tx.id);
        const r = map ? resultFor(map, tx.id, opIdx, ci) : undefined;
        out.push({
          id: tx.id,
          time: tx.anchr_ts,
          action: op.data.action,
          payload: op.data.payload ?? "",
          ...(op.data.contract_id ? { contract: op.data.contract_id } : {}),
          status: tx.status === "CONFIRMED" ? "confirmed" : tx.status === "FAILED" ? "failed" : "pending",
          ...(op.data.action === "execute" && routerRets.has(tx.id)
            ? { ret: routerRets.get(tx.id)! }
            : r?.ok && r.ret ? { ret: r.ret } : {}),
        });
      }
    }

    // MONEY ARRIVING IS NOT SOMETHING YOU SIGNED.
    //
    // `byAccount` returns transactions this account signed, so a LASSECASH
    // transfer INTO it — signed by the sender — appears nowhere: the balance
    // simply changes with no row to explain it. Found 2026-09-01, when 1 LC
    // landed correctly and looked lost.
    //
    // So the contract's recent calls are scanned for transfers naming this
    // account. Incoming rows are marked with a leading "+" on the action, which
    // is all the UI needs to tell the two apart.
    const me = qualified(account);
    try {
      const incoming = await this.query<{ findTransaction: { id: string; anchr_ts: string; status: string;
        required_auths: string[]; required_posting_auths: string[];
        ops: { type: string; data: { action?: string; payload?: string } }[] }[] }>(
        `query($c: String!) { findTransaction(filterOptions: {byContract: $c, limit: 100}) {
          id anchr_ts status required_auths required_posting_auths ops { type data } } }`,
        { c: this.#contractId },
      );

      for (const tx of incoming.findTransaction ?? []) {
        if (tx.status !== "CONFIRMED") continue;
        for (const op of tx.ops ?? []) {
          if (op.type !== "call" || op.data?.action !== "transfer") continue;
          const payload = op.data.payload ?? "";
          if (!payload.startsWith(`${me}|`)) continue;      // not to us
          if (out.some((o) => o.id === tx.id)) continue;     // our own send
          // WHO SENT IT. The payload names only the recipient — the sender is
          // the transaction's signer — so "1.000 LC from someone" was all the
          // row could say without this. A receipt that cannot name the other
          // party is barely a receipt.
          const sender = (tx.required_auths ?? [])[0] ?? (tx.required_posting_auths ?? [])[0] ?? "";
          out.push({
            id: tx.id, time: tx.anchr_ts, action: "+transfer",
            payload: `${payload}|${sender}`, status: "confirmed",
          });
        }
      }
    } catch { /* the account's own calls are still worth showing */ }

    // HBD AND HIVE MOVES. `byAccount` already returns them, sent AND received.
    // They used to come from a `byLedgerToFrom` filter, which the nodes no
    // longer define: the query was refused and, sharing a try with the scan
    // above, took the incoming LASSECASH rows down with it (found 2026-11-03).
    for (const tx of txs) {
      for (const op of tx.ops ?? []) {
        if (op.type !== "transfer") continue;
        out.push({
          id: tx.id, time: tx.anchr_ts,
          action: op.data?.to === me ? "+ledger" : "ledger",
          payload: `${op.data?.from ?? ""}|${op.data?.to ?? ""}|${op.data?.amount ?? ""}|${op.data?.asset ?? ""}`,
          status: tx.status === "CONFIRMED" ? "confirmed" : tx.status === "FAILED" ? "failed" : "pending",
        });
      }
    }

    // Newest first, and de-duplicated. The payload is part of the key: several
    // calls of one kind can share a transaction (a claim-all), and keying on the
    // action alone showed only the first of them.
    const seen = new Set<string>();
    return out
      .filter((o) => { const k = `${o.id}:${o.action}:${o.payload}`; if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => b.time.localeCompare(a.time))
      .slice(0, limit);
  }

  /**
   * Pool-moving calls, oldest first.
   *
   * Paged with `offset` because the node caps a page at 100 and the whole
   * point is that no trade is ever out of reach — the chain keeps every one
   * of them, so a chart can always be complete back to the first deposit
   * rather than to whatever fits in one response.
   *
   * FAILED transactions are dropped: a refused swap moved nothing, and
   * charting it would draw a price that never existed.
   */
  async poolOps(limit = POOL_WALK_LIMIT): Promise<PoolOp[]> {
    // Both swap spellings: the 2026-09 rename left the old ones in history.
    const wanted = new Set(["add_liquidity", "remove_liquidity", "swap_lassecash_hbd", "swap_hbd_lassecash", "swap_lc_hbd", "swap_hbd_lc"]);
    // The index first: the whole history in one request (2026-11-24).
    const indexed = await this.#fromIndex([...wanted]);
    if (indexed) {
      return buildCallLedger(indexed as IndexedTx[], [], wanted)
        .map(({ time, height, action, payload, signer }) => ({ time, height, action, payload, signer }));
    }
    const out: PoolOp[] = [];
    const PAGE = 100;
    for (let offset = 0; offset < limit; offset += PAGE) {
      const data = await this.query<{
        findTransaction: {
          anchr_ts: string; anchr_height: number; status: string;
          required_auths: string[]; required_posting_auths: string[];
          ops: { type: string; data: { action?: string; payload?: string } }[];
        }[];
      }>(
        `query($c: String!, $o: Int!, $l: Int!) { findTransaction(filterOptions: {byContract: $c, offset: $o, limit: $l}) {
          anchr_ts anchr_height status required_auths required_posting_auths ops { type data } } }`,
        { c: this.#contractId, o: offset, l: PAGE },
      );
      const page = data.findTransaction ?? [];
      for (const tx of page) {
        if (tx.status !== "CONFIRMED") continue;
        for (const op of tx.ops ?? []) {
          const action = op.data?.action;
          if (op.type !== "call" || !action || !wanted.has(action)) continue;
          out.push({
            time: tx.anchr_ts,
            height: Number(tx.anchr_height) || 0,
            action: action as PoolOp["action"],
            payload: op.data?.payload ?? "",
            signer: (tx.required_auths ?? [])[0] ?? (tx.required_posting_auths ?? [])[0] ?? "",
          });
        }
      }
      if (page.length < PAGE) break; // reached the beginning of history
    }
    // The node answers newest-first; a replay needs the opposite.
    return out.reverse();
  }

  /**
   * Pool calls joined to their contract OUTPUTS, oldest first — what each call
   * actually settled, in the contract's own words (`swapped for <out> HBD`).
   *
   * Two paged walks, one join. `findTransaction` gives the calls and their
   * signers; `findContractOutput` gives, per output, the transaction ids it
   * covers (`inputs`) and one `{ok, ret}` per contract call, in call order.
   * An output usually covers one transaction, but a transaction can carry
   * several calls (a settle riding beside a vote), so results are matched to
   * calls BY INDEX among that transaction's `call` ops — never by action name.
   * A multi-input output concatenates its inputs' results in input order; it
   * is only split when every input is a transaction this walk fetched, since
   * the split needs each one's call count. Anything unmatched surfaces as
   * `ok:false, ret:""` rather than a guess.
   */
  async poolLedger(limit = POOL_WALK_LIMIT): Promise<PoolLedgerEntry[]> {
    return this.#callLedger(new Set(["add_liquidity", "remove_liquidity", "swap_lassecash_hbd", "swap_hbd_lassecash", "swap_lc_hbd", "swap_hbd_lc"]), limit);
  }

  /**
   * What every `payout` call actually paid, keyed `author|permlink`.
   *
   * The contract keeps no record of the sum it paid: it credits the author,
   * parks the curator pot on the post, and moves on. The one exact source is
   * the call's own return value, `paid author <units>` — so this reads the
   * chain's own account of what it did, exactly as the pool ledger does for
   * swaps. Posts older than the walk window simply have no entry, which the
   * UI must render as "unknown", never as zero.
   */
  async payoutLedger(limit = 500): Promise<Map<string, { units: string; height: number; txId: string }>> {
    const out = new Map<string, { units: string; height: number; txId: string }>();
    for (const e of await this.#callLedger(new Set(["payout"]), limit)) {
      if (!e.ok) continue;
      const m = /paid author\s+(\d+)/.exec(e.ret);
      const [author = "", permlink = ""] = e.payload.split("|");
      if (!m || !author || !permlink) continue;
      out.set(`${author}|${permlink}`, { units: m[1]!, height: e.height, txId: e.txId });
    }
    return out;
  }

  #ledgerMemo = new Map<string, { at: number; rows: Promise<PoolLedgerEntry[]> }>();

  /** The same walk is asked for by the Pool page, the Chart and the market API
   *  within seconds of each other; share one answer for a minute. A failed walk
   *  is not remembered. */
  async #callLedger(wanted: Set<string>, limit: number): Promise<PoolLedgerEntry[]> {
    const key = [...wanted].sort().join(",") + "|" + limit;
    const hit = this.#ledgerMemo.get(key);
    const start = () => {
      const rows = this.#callLedgerWalk(wanted, limit);
      this.#ledgerMemo.set(key, { at: Date.now(), rows });
      rows.catch(() => { if (this.#ledgerMemo.get(key)?.rows === rows) this.#ledgerMemo.delete(key); });
      return rows;
    };
    if (hit && Date.now() - hit.at < 60_000) return joinShared(hit.rows, start);
    return start();
  }

  async #callLedgerWalk(wanted: Set<string>, limit: number): Promise<PoolLedgerEntry[]> {
    // THE INDEX FIRST (2026-11-24). It holds the whole transaction log AND every
    // contract output, so the join needs no node walk at all — the Chart, the
    // Pool history and the market API stopped waiting 5-20 s on deep pages.
    // `limit` only bounded the cost of walking the node; the index has the
    // whole history, and a replay wants all of it (the 501st-transaction bug).
    const [itx, iout] = await Promise.all([this.#fromIndex(), this.#fromIndexOutputs()]);
    if (itx && iout) return buildCallLedger(itx as IndexedTx[], iout, wanted);

    const PAGE = 100;

    type Tx = {
      id: string; anchr_ts: string; anchr_height: number; status: string;
      required_auths: string[]; required_posting_auths: string[];
      ops: { type: string; data: { action?: string; payload?: string } }[];
    };
    // PAGES FOUR AT A TIME (18 Oct 2026). The node answers a deep page in 5-10 s,
    // and this walk used to be two sequential loops, so the Chart and Pool pages
    // sat on "Replaying the pool's history…" for 20+ seconds. Order is kept.
    const BATCH = 4;
    const txs: Tx[] = [];
    for (let start = 0; start * PAGE < limit; start += BATCH) {
      const offsets = Array.from({ length: BATCH }, (_, i) => (start + i) * PAGE).filter((o) => o < limit);
      const pages = await Promise.all(offsets.map(async (offset) => {
        const data = await this.query<{ findTransaction: Tx[] | null }>(
          `query($c: String!, $o: Int!, $l: Int!) { findTransaction(filterOptions: {byContract: $c, offset: $o, limit: $l}) {
            id anchr_ts anchr_height status required_auths required_posting_auths ops { type data } } }`,
          { c: this.#contractId, o: offset, l: PAGE },
          true,
        );
        return data.findTransaction ?? [];
      }));
      let done = false;
      for (const page of pages) { txs.push(...page); if (page.length < PAGE) { done = true; break; } }
      if (done) break;
    }
    if (txs.length === 0) return [];

    const oldestHeight = Math.min(...txs.map((t) => Number(t.anchr_height) || 0));

    // Outputs land a beat after their transactions, so walk until the page is
    // older than the oldest transaction fetched (or history ends).
    const outputs: { block_height: number; inputs: string[]; results: { ok: boolean; ret: string | null }[] }[] = [];
    const maxPages = Math.ceil(limit / PAGE) + 2;
    for (let start = 0; start < maxPages; start += BATCH) {
      const idx = Array.from({ length: Math.min(BATCH, maxPages - start) }, (_, i) => start + i);
      const pages = await Promise.all(idx.map(async (p) => {
        const data = await this.query<{
          findContractOutput: { block_height: number; inputs: string[]; results: { ok: boolean; ret: string | null }[] }[] | null;
        }>(
          `query($c: String!, $o: Int!, $l: Int!) { findContractOutput(filterOptions: {byContract: $c, offset: $o, limit: $l}) {
            block_height inputs results { ok ret } } }`,
          { c: this.#contractId, o: p * PAGE, l: PAGE },
          true,
        );
        return data.findContractOutput ?? [];
      }));
      let stop = false;
      for (const page of pages) {
        outputs.push(...page);
        if (page.length < PAGE || page.some((out) => Number(out.block_height) < oldestHeight)) { stop = true; break; }
      }
      if (stop) break;
    }

    return buildCallLedger(txs, outputs, wanted);
  }


  /**
   * Confirmed contract calls grouped by signer.
   *
   * Same walk as `poolOps` with nothing filtered out: the contract cannot
   * enumerate accounts and keeps no activity log, so the only record of who
   * used the chain is the transaction list itself.
   *
   * FAILED transactions are dropped. A refused call is not an action — it
   * moved nothing and changed nothing, and counting it would credit someone
   * for a mint that never happened.
   *
   * Posting-key calls (post, vote, comment, the sweeps) name their signer in
   * `required_posting_auths`, NOT `required_auths` — the trap that made
   * discovery blind to every real post on throwaway #4.
   */
  async activity(limit = 2000): Promise<AccountActivity[]> {
    const by = new Map<string, { actions: Record<string, number>; calls: number; lastSeen: string }>();
    const indexed = await this.#fromIndex();
    const consume = (page: DiscoverTx[]) => {
      for (const tx of page) {
        if (tx.status !== "CONFIRMED") continue;
        const signer = (tx.required_auths ?? [])[0] ?? (tx.required_posting_auths ?? [])[0] ?? "";
        if (!signer) continue;
        for (const op of tx.ops ?? []) {
          const action = op.data?.action;
          if (op.type !== "call" || !action) continue;
          const ts = tx.anchr_ts ?? "";
          const row = by.get(signer) ?? { actions: {}, calls: 0, lastSeen: ts };
          row.actions[action] = (row.actions[action] ?? 0) + 1;
          row.calls += 1;
          // The node answers newest-first, so the FIRST time we see an account
          // is its most recent call.
          if (row.lastSeen < ts) row.lastSeen = ts;
          by.set(signer, row);
        }
      }
    };
    if (indexed) {
      consume(indexed.slice(0, limit));
    } else {
      const PAGE = 50;
      for (let offset = 0; offset < limit; offset += PAGE) {
        const data = await this.query<{ findTransaction: DiscoverTx[] | null }>(
          `query($c: String!, $o: Int!, $l: Int!) { findTransaction(filterOptions: {byContract: $c, offset: $o, limit: $l}) {
            anchr_ts status required_auths required_posting_auths ops { type data } } }`,
          { c: this.#contractId, o: offset, l: PAGE },
        );
        const page = data.findTransaction ?? [];
        consume(page);
        if (page.length < PAGE) break;
      }
    }
    return [...by.entries()]
      .map(([account, r]) => ({ account, ...r }))
      .sort((a, b) => b.calls - a.calls);
  }

  /**
   * The registered REPLIES to one post.
   *
   * Discovery is the same trick as `posts()` with a different action: every
   * `comment` call carries `<permlink>|<parentAuthor>|<parentPermlink>`, so the
   * payload itself names the parent and the filter is exact. State, as always,
   * is what is TRUE about each reply — history only says where to look.
   *
   * Root posts come from `post` calls and comments from `comment` calls, so the
   * two lists are disjoint by construction: a reply can never surface in the
   * feed or the sitemap as an article.
   */
  async postView(author: string, permlink: string): Promise<PostView | null> {
    const [v] = await this.#hydrate(await this.#viewsFor([{ author: qualified(author), permlink }]));
    return v && !v.parent_author ? v : null;
  }

  async comments(author: string, permlink: string): Promise<PostView[]> {
    // FAST PATH (5 Dec 2026): ONE Hive request for the whole thread, bodies
    // included, then ONE state read to see which replies are registered. The
    // old path walked the contract's entire transaction history to find
    // `comment` calls (several 5–10 s pages) and then Hive's reply tree one
    // request at a time — a cold post page waited on both before its
    // comments appeared. Registration is still decided by the chain: a reply
    // counts only if its `post_` record exists and names a parent.
    // Any failure falls back to the history walk below, unchanged.
    try {
      return await this.#commentsFromThread(author, permlink);
    } catch {
      return this.#commentsFromHistory(author, permlink);
    }
  }

  async #commentsFromThread(author: string, permlink: string): Promise<PostView[]> {
    type Row = {
      author: string; permlink: string; body: string; created: string; title?: string;
      parent_author: string; parent_permlink: string; depth: number; category?: string;
      json_metadata?: unknown;
    };
    const thread = await this.#hiveRpc<Record<string, Row>>(
      "bridge.get_discussion", { author: author.replace(/^hive:/, ""), permlink });
    if (!thread || typeof thread !== "object") throw new Error("no thread");
    const rows = Object.values(thread).filter((r) => r.depth > 0).slice(0, 500);
    // Seed the content cache from the thread so nothing re-reads a body.
    for (const r of rows) {
      const c = toContent({
        ...r,
        json_metadata: typeof r.json_metadata === "string"
          ? r.json_metadata : JSON.stringify(r.json_metadata ?? {}),
      } as unknown as HiveContent);
      if (c) this.#contentCache.set(`${qualified(r.author)}/${r.permlink}`, Promise.resolve(c));
    }
    const found = rows.map((r) => ({ author: qualified(r.author), permlink: r.permlink }));
    // A reply registered by a first vote has a PARENTLESS record (the tibfox
    // "nice!" case); it was never a `comment` call, so the history walk never
    // listed it either. Same rule here: a registered reply names its parent.
    const registered = (await this.#hydrate(await this.#viewsFor(found)))
      .filter((v) => !!v.parent_author);
    const known = new Set(registered.map((v) => `${v.author}/${v.permlink}`));
    const fresh = rows.filter((r) => !known.has(`${qualified(r.author)}/${r.permlink}`));
    const hive = await this.#judgeHiveReplies(fresh);
    for (const v of registered) {
      const r = thread[`${v.author.replace(/^hive:/, "")}/${v.permlink}`];
      if (r) v.body = r.body ?? "";
    }
    return [...registered, ...visibleHiveReplies(registered, hive)];
  }

  async #commentsFromHistory(author: string, permlink: string): Promise<PostView[]> {
    // THE WHOLE SUBTREE, not just direct children. A reply to a registered
    // comment is itself a registered comment — the contract only checks that
    // the parent record exists (verified by simulation against production,
    // 2026-09-03) — so a conversation nests. `comment` takes
    // <permlink>|<parentAuthor>|<parentPermlink>[|mode]; every discovered
    // comment carries its parent in the payload, and the tree is grown from
    // the post by fixpoint: a comment is included exactly when its parent
    // chain reaches this post. Matching on the split fields, never a
    // substring, so a permlink that merely CONTAINS this post's name cannot
    // be mistaken for a reply to it.
    const all = await this.#discover(200, "comment");
    const parentOf = new Map<string, string>();
    for (const e of all) {
      const f = e.payload.split("|");
      parentOf.set(`${e.author}/${e.permlink}`, `${f[1]}/${f[2]}`);
    }
    const root = `${author}/${permlink}`;
    const inTree = new Set<string>();
    for (let grew = true; grew; ) {
      grew = false;
      for (const [key, parent] of parentOf) {
        if (inTree.has(key) || (parent !== root && !inTree.has(parent))) continue;
        inTree.add(key);
        grew = true;
      }
    }
    const found = all.filter((e) => inTree.has(`${e.author}/${e.permlink}`));
    const registered = await this.#hydrate(await this.#viewsFor(found));
    const hive = await this.#hiveReplies(author, permlink, registered);

    return [...registered, ...visibleHiveReplies(registered, hive)];
  }

  /**
   * Replies written on Hive that LasseCash shows but does not pay.
   *
   * THE DECIDED RULE (CLAUDE.md, 2026-08-22): a comment written from any other
   * Hive frontend appears here if its author holds the comment threshold in
   * L-Shares. It earns nothing — only a registered comment does — but it is
   * part of the conversation and hiding it would make LasseCash a worse
   * reader of its own posts than PeakD is.
   *
   * The threshold is what keeps this from becoming a tip-bot wall: it is the
   * same `engine.canPost` comparison the contract makes, never a `>=` written
   * here. Below-threshold replies still exist on Hive — nobody is censored —
   * they are simply not part of LasseCash.
   *
   * Failure is silent and returns nothing: Hive being slow must never stop a
   * post's own registered comments from rendering.
   */
  async #hiveReplies(
    author: string, permlink: string, registered: PostView[],
  ): Promise<{ view: PostView; qualifies: boolean }[]> {
    try {
      // BFS over the thread, because Hive conversations nest: the post,
      // every registered comment, and every accepted Hive-only reply gets
      // its own children fetched. Bounded — a runaway thread stops being
      // fetched deeper, it can never loop (a reply is always younger than
      // its parent).
      type HiveReply = {
        author: string; permlink: string; body: string; created: string;
        parent_author: string; parent_permlink: string;
      };
      const MAX_FETCHES = 30;
      const known = new Set(registered.map((c) => `${c.author}/${c.permlink}`));
      const queue: { author: string; permlink: string }[] = [
        { author, permlink },
        ...registered.map((c) => ({ author: c.author, permlink: c.permlink })),
      ];
      const queued = new Set(queue.map((n) => `${n.author}/${n.permlink}`));
      const fresh: HiveReply[] = [];
      let fetches = 0;
      while (queue.length > 0 && fetches < MAX_FETCHES) {
        const node = queue.shift()!;
        fetches++;
        const rows = await this.#hiveRpc<HiveReply[]>(
          "condenser_api.get_content_replies",
          [node.author.replace(/^hive:/, ""), node.permlink]);
        for (const r of rows ?? []) {
          const key = `${qualified(r.author)}/${r.permlink}`;
          if (queued.has(key)) continue;
          queued.add(key);
          if (!known.has(key)) fresh.push(r);
          queue.push({ author: qualified(r.author), permlink: r.permlink });
        }
      }
      return await this.#judgeHiveReplies(fresh);
    } catch {
      return [];
    }
  }

  /** Threshold-judge Hive-only replies (one state read for every author).
   *  The tree rule — show a below-threshold reply only if something visible
   *  hangs under it — is applied afterwards by `visibleHiveReplies`. */
  async #judgeHiveReplies(fresh: {
    author: string; permlink: string; body: string; created: string;
    parent_author: string; parent_permlink: string;
  }[]): Promise<{ view: PostView; qualifies: boolean }[]> {
    try {
      if (fresh.length === 0) return [];

      const authors = [...new Set(fresh.map((r) => qualified(r.author)))];
      const c = engine.constants();
      const [shares, governed] = await Promise.all([
        this.state(authors.map((a) => `shr_${a}`)),
        this.#governed([c.paramPostThresholdComment]),
      ]);
      const threshold = governed[c.paramPostThresholdComment] ?? "0";

      const out: { view: PostView; qualifies: boolean }[] = [];
      for (const r of fresh) {
        const a = qualified(r.author);
        // NO EXCLUSION HERE. Whether a below-threshold author's reply is
        // shown depends on whether anyone qualified engaged with it — a
        // judgement about the TREE, made in comments(), not about the row.
        const qualifies = engine.canPost(shares[`shr_${a}`] || "0", threshold);
        out.push({ qualifies, view: {
          author: a, permlink: r.permlink, title: "", body: r.body ?? "",
          summary: "", image: null, tags: [],
          created: r.created ? `${r.created}Z` : "",
          created_time: r.created ? `${r.created}Z` : "",
          payout_time: "", body_excerpt: (r.body ?? "").slice(0, 220),
          curation_expires_at: 0,
          created_height: 0, payout_height: 0, window: "viral",
          payout_mode: 0, rshares: "0", votes: 0,
          pending_payout: "0.00000000", curator_pot: "0.00000000",
          paid_out: false, payable: false, promoted: "0.00000000",
          // The reply's REAL parent, so the UI nests it where it belongs —
          // the old code pinned every Hive reply to the post itself.
          parent_author: qualified(r.parent_author), parent_permlink: r.parent_permlink,
          registered: false,
        } as PostView });
      }
      return out;
    } catch {
      return [];
    }
  }

  /**
   * Turn a discovered author/permlink list into full views.
   *
   * Shared by `posts()` and `comments()` because a comment IS a post record
   * with a parent — same encoding, same window arithmetic, same payout
   * estimate. A second copy of this decoder is exactly how the two would drift
   * once the frozen field order gained a field.
   */
  async #viewsFor(
    found: { author: string; permlink: string }[],
  ): Promise<PostView[]> {
    if (found.length === 0) return [];

    const [records, height] = await Promise.all([
      this.state(found.map((p) => `post_${p.author}_${p.permlink}`)),
      this.height(),
    ]);
    const pools = await this.state(["pool_viral", "pool_deep", "rsh_viral", "rsh_deep"]);
    const c = engine.constants();

    const views: PostView[] = [];
    for (const { author, permlink } of found) {
      const raw = records[`post_${author}_${permlink}`];
      if (!raw) continue; // registered call failed, or record swept
      // Frozen field order (contract/state/pob.go encodePost):
      // window|createdHeight|rshares|paidOut|curatorPot|curatorRshares|votes|mode|paidHeight
      const f = raw.split("|");
      if (f.length < 6) continue;
      const window = f[0] === "1" ? "deep" : "viral";
      const created = num(f[1]);
      const days = window === "deep" ? c.deepPayoutDays : c.viralPayoutDays;
      const payoutHeight = created + days * Number(c.heightsPerDay);
      const paidOut = f[3] === "1";
      const poolKey = window === "deep" ? "pool_deep" : "pool_viral";
      const rshKey = window === "deep" ? "rsh_deep" : "rsh_viral";
      views.push({
        author,
        permlink,
        window,
        created_height: created,
        created_time: new Date(Date.now() - (height - created) * 3_000).toISOString(),
        payout_height: payoutHeight,
        payout_time: new Date(Date.now() + (payoutHeight - height) * 3_000).toISOString(),
        rshares: f[2] ?? "0",
        payout_mode: num(f[7]),
        // Fields 10–12 (append-only): comment parent and promoted burn.
        parent_author: f[9] ?? "",
        parent_permlink: f[10] ?? "",
        promoted: units(f[11] ?? "0"),
        // Presentation fields live on the CONTENT layer (Hive); the feed
        // fetches them per post via content(). Empty here, never invented.
        title: permlink,
        summary: "",
        body_excerpt: "",
        tags: null,
        votes: num(f[6]),
        paid_out: paidOut,
        payable: !paidOut && height >= payoutHeight,
        pending_payout: paidOut
          ? "0.00000000"
          : engine.estimateRewardShare(
              pools[poolKey] || "0", f[2] || "0", pools[rshKey] || "0"),
        curator_pot: units(f[4]),
        // paidHeight + one year; 0 until paid, exactly like the record.
        curation_expires_at:
          num(f[8]) > 0 ? num(f[8]) + 365 * Number(c.heightsPerDay) : 0,
        // A record exists, so by definition this one is registered.
        registered: true,
      });
    }
    return views;
  }

  /**
   * Who voted on a post, and with what weight.
   *
   * Same two-step shape as `posts()`, and for the same reason: the contract
   * cannot enumerate its own keys, so HISTORY says where to look and STATE says
   * what is true. `findTransaction byContract` yields every `vote` call ever
   * made; the ones whose payload names this post give us a candidate voter
   * list, and each candidate's `pv_` record supplies the authoritative rshares.
   *
   * A candidate with no record is DROPPED, not defaulted to zero. That covers a
   * vote whose transaction failed, one that was later re-cast (the contract
   * rewrites the same key, so the last value stands), and — the common case
   * after settlement — one whose curator has already been paid, which deletes
   * the record. Inventing a row for any of those would put a voter on screen
   * whose weight the chain no longer recognises.
   */
  async postVotes(author: string, permlink: string): Promise<PostVote[]> {
    // PAGINATED, because a single page silently truncates the voter list.
    //
    // This read `limit: 100` with no offset, so it only ever saw the newest 100
    // transactions on the contract. On 2026-09-02 the genesis post showed ONE
    // of its three voters: @zaxan and @angeloextreme had voted the day before
    // and had since fallen off the end of that window. The page then compared
    // its short list against the record's vote COUNT and told the reader the
    // missing two had been paid out — a wrong guess presented as fact, on a
    // post that had not paid out at all.
    //
    // It also got worse every day: each new transaction pushed another old vote
    // out of range, so posts would show fewer voters the longer they existed.
    //
    // The node caps a page at 100, so pages are walked until one comes back
    // short. Same shape as poolOps and activity, which were already paginated.
    const PAGE = 100;
    const MAX = 3000;
    const prefix = `${author}|${permlink}|`;
    const voters: string[] = [];
    const seen = new Set<string>();
    for (let offset = 0; offset < MAX; offset += PAGE) {
      const data = await this.query<{
        findTransaction: {
          required_auths: string[];
          required_posting_auths: string[];
          ops: { type: string; data: { action?: string; payload?: string } }[];
        }[];
      }>(
        `query($c: String!, $o: Int!, $l: Int!) { findTransaction(filterOptions: {byContract: $c, offset: $o, limit: $l}) {
          required_auths required_posting_auths ops { type data } } }`,
        { c: this.#contractId, o: offset, l: PAGE },
      );
      const page = data.findTransaction ?? [];
      for (const tx of page) {
        for (const op of tx.ops ?? []) {
          if (op.type !== "call" || op.data?.action !== "vote") continue;
          // `vote` takes <author>|<permlink>|<weight>, so the prefix identifies
          // the post exactly. Matching the prefix rather than splitting keeps a
          // permlink containing a pipe from ever reading as a different post.
          if (!(op.data.payload ?? "").startsWith(prefix)) continue;
          const voter = tx.required_auths?.[0] ?? tx.required_posting_auths?.[0];
          if (!voter || seen.has(voter)) continue;
          seen.add(voter);
          voters.push(voter);
        }
      }
      if (page.length < PAGE) break; // reached the beginning of history
    }
    if (voters.length === 0) return [];

    const records = await this.state(
      voters.map((v) => `pv_${author}_${permlink}_${v}`));

    const out: PostVote[] = [];
    for (const voter of voters) {
      const raw = records[`pv_${author}_${permlink}_${voter}`];
      // A MISSING KEY ON MAGI READS AS AN EMPTY STRING, not as absent.
      if (!raw) continue;
      out.push({ voter, rshares: raw });
    }
    // Heaviest first, then by name — the same order the dev chain returns, so
    // the two backends are interchangeable behind the UI.
    out.sort((a, b) => {
      const x = BigInt(a.rshares), y = BigInt(b.rshares);
      if (x !== y) return x > y ? -1 : 1;
      return a.voter < b.voter ? -1 : a.voter > b.voter ? 1 : 0;
    });
    return out;
  }

  /**
   * Article content, from Hive — where it actually lives. The contract stores
   * only the money; `author + permlink` is the same key the old tribe used.
   */
  /**
   * Content is immutable once paid out and rarely edited before, so one fetch
   * per post per page lifetime is plenty. Keyed by the qualified author.
   */
  readonly #contentCache = new Map<string, Promise<Content | null>>();

  #contentCached(author: string, permlink: string): Promise<Content | null> {
    const key = `${author}/${permlink}`;
    const p = this.#contentCache.get(key);
    if (p) {
      return joinShared(p, () => {
        if (this.#contentCache.get(key) === p) this.#contentCache.delete(key);
        return this.#contentCached(author, permlink);
      });
    }
    return this.#contentStart(key, author, permlink);
  }

  #contentStart(key: string, author: string, permlink: string): Promise<Content | null> {
    // A FAILED read is not remembered (2026-11-11). It used to be cached as
    // null, and a server isolate lives for hours, so one Hive outage left
    // every feed card titleless and imageless long after Hive was back.
    // Only a real answer — including "no such post" — is kept.
    const p = this.content(author, permlink).catch(() => {
      this.#contentCache.delete(key);
      return null;
    });
    this.#contentCache.set(key, p);
    return p;
  }

  /** Put every not-yet-cached post into the content cache with ONE batch
   *  request, chunked at 50. If the batch fails, nothing is cached and
   *  `#contentCached` falls back to reading posts one by one. */
  async #prefetchContent(views: { author: string; permlink: string }[]): Promise<void> {
    const todo = views.filter((v) => !this.#contentCache.has(`${v.author}/${v.permlink}`));
    for (let i = 0; i < todo.length; i += 50) {
      const chunk = todo.slice(i, i + 50);
      try {
        const rows = await this.#hiveBatch<HiveContent>("condenser_api.get_content",
          chunk.map((v) => [v.author.replace(/^hive:/, ""), v.permlink]));
        chunk.forEach((v, j) => {
          const c = toContent(rows[j]);
          // An empty answer is not cached: it may be a node's hiccup on one item.
          if (c) this.#contentCache.set(`${v.author}/${v.permlink}`, Promise.resolve(c));
        });
      } catch {
        return;
      }
    }
  }

  /**
   * Fill the presentation fields of freshly assembled views from Hive, in
   * parallel. The chain says WHICH posts exist and what they earn; Hive says
   * what they SAY. Found 2026-08-22: the first real post registered fine and
   * rendered as a bare permlink, because nothing ever called content().
   */
  async #hydrate<T extends { author: string; permlink: string; title: string; summary: string; body_excerpt: string; tags: string[] | null }>(views: T[]): Promise<T[]> {
    await this.#prefetchContent(views);
    await Promise.all(views.map(async (v) => {
      const c = await this.#contentCached(v.author, v.permlink);
      if (!c) return;
      v.title = c.title || v.permlink;
      v.summary = c.summary;
      v.body_excerpt = c.body.slice(0, 2_000);
      v.tags = c.tags;
    }));
    return views;
  }

  async content(author: string, permlink: string): Promise<Content | null> {
    const hiveUser = author.replace(/^hive:/, "");
    return toContent(await this.#hiveRpc<HiveContent>("condenser_api.get_content", [hiveUser, permlink]));
  }

  /**
   * Publish an article: Hive FIRST, contract SECOND.
   *
   * Both writes are signed by the wallet behind the signer. The Hive write goes
   * through `publishToHive()` — the one place that attaches `canonical_url`
   * and `app` to the post's `json_metadata`, the claim that makes lassecash.com
   * the original copy of the article on peakd, ecency and every other Hive
   * frontend. Order is fixed: an unregistered article is recoverable; a payout
   * window over content that does not exist is not.
   *
   * The permlink is derived EXACTLY as the simulator derives it (`permlinkFor`
   * mirrors `sim.Permlink`, pinned by a test), so a post written against the
   * dev chain and against MAGI get the same key.
   */
  async publish(input: {
    title: string; body: string; summary: string; tags: string[];
    window: number; payoutMode: number; signer?: Signer; permlink?: string;
    sideCalls?: { entrypoint: string; args: string }[];
  }): Promise<PublishResult> {
    const signer = input.signer;
    if (!signer?.publishToHive) {
      throw new BackendError("publishing needs a wallet that can write to Hive");
    }
    // The author's short link wins; the title is the fallback. Both go through
    // the same normaliser the simulator uses.
    const permlink = permlinkFor(input.permlink ?? "") || permlinkFor(input.title);
    if (!permlink) {
      return { ok: false, msg: "title must contain letters or numbers", height: 0, permlink: "" };
    }
    if (signer.publishAndRegister) {
      // One confirm, one transaction, atomic (see AiohaWallet.broadcastWithCall).
      const res = await signer.publishAndRegister({
        permlink, title: input.title, body: input.body, tags: input.tags,
        summary: input.summary, image: firstImage(input.body),
        window: input.window, payoutMode: input.payoutMode,
        sideCalls: input.sideCalls ?? [],
      });
      return { ...res, permlink };
    }
    await signer.publishToHive({
      permlink,
      title: input.title,
      body: input.body,
      tags: input.tags,
      summary: input.summary,
      image: firstImage(input.body),
    });
    const res = await signer.submit("post", `${permlink}|${input.window}|${input.payoutMode}`);
    return { ...res, permlink };
  }

  /**
   * Edit an article — HIVE ONLY, and that is the whole point.
   *
   * The contract is not called. A post's window, payout mode and accumulated
   * rshares were frozen the moment it was registered, so there is nothing an
   * edit could legitimately change on chain, and `post` on an existing
   * permlink would be refused anyway. Fixing a typo must never be able to
   * touch anyone's reward — not the author's, and not a curator's.
   *
   * Costs no RC and no credits: it is a Hive operation, not a MAGI call.
   */
  async editPost(input: {
    permlink: string; title: string; body: string; summary: string;
    tags: string[]; category?: string; metadata?: Record<string, unknown>;
    signer?: Signer;
  }): Promise<PublishResult> {
    const signer = input.signer;
    if (!signer?.editOnHive) {
      throw new BackendError("editing needs a wallet that can write to Hive");
    }
    if (!input.permlink) {
      return { ok: false, msg: "no post to edit", height: 0, permlink: "" };
    }
    await signer.editOnHive({
      permlink: input.permlink,
      title: input.title,
      body: input.body,
      tags: input.tags,
      summary: input.summary,
      image: firstImage(input.body),
      ...(input.category ? { category: input.category } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    });
    return { ok: true, msg: "updated", height: 0, permlink: input.permlink };
  }

  /** Edit a reply — Hive only, exactly like `editPost`. */
  async editComment(input: {
    permlink: string; body: string; parentAuthor: string; parentPermlink: string;
    metadata?: Record<string, unknown>; signer?: Signer;
  }): Promise<PublishResult> {
    const signer = input.signer;
    if (!signer?.editCommentOnHive) {
      throw new BackendError("editing needs a wallet that can write to Hive");
    }
    if (!input.permlink || !input.parentAuthor || !input.parentPermlink) {
      return { ok: false, msg: "no comment to edit", height: 0, permlink: "" };
    }
    await signer.editCommentOnHive({
      permlink: input.permlink,
      body: input.body,
      parentAuthor: input.parentAuthor.replace(/^hive:/, "").replace(/^@/, ""),
      parentPermlink: input.parentPermlink,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    });
    const bare = signer.account.replace(/^hive:/, "");
    this.#contentCache.delete(`${bare}/${input.permlink}`);
    this.#contentCache.delete(`hive:${bare}/${input.permlink}`);
    return { ok: true, msg: "updated", height: 0, permlink: input.permlink };
  }

  /**
   * Publish a reply: Hive `comment` with a parent, then the contract's
   * `comment` entrypoint — same order, same reason, same canonical claim via
   * `publishCommentToHive()`. The caller supplies the permlink because both
   * writes must use the identical string or the reward attaches to nothing.
   */
  async publishComment(input: {
    permlink: string; body: string;
    parentAuthor: string; parentPermlink: string; payoutMode: number; signer?: Signer;
      sideCalls?: { entrypoint: string; args: string }[];
  }): Promise<PublishResult> {
    const signer = input.signer;
    if (!signer?.publishCommentToHive) {
      throw new BackendError("commenting needs a wallet that can write to Hive");
    }
    const parentAuthor = input.parentAuthor.replace(/^@/, "");
    if (signer.commentAndRegister) {
      const res = await signer.commentAndRegister({
        permlink: input.permlink, body: input.body, parentAuthor,
        parentPermlink: input.parentPermlink, payoutMode: input.payoutMode,
        sideCalls: input.sideCalls ?? [],
      });
      return { ...res, permlink: input.permlink };
    }
    await signer.publishCommentToHive({
      permlink: input.permlink,
      body: input.body,
      parentAuthor,
      parentPermlink: input.parentPermlink,
    });
    // The contract keys posts by the FULLY QUALIFIED author (`hive:alice`),
    // exactly as the SDK renders a sender.
    const qualified = parentAuthor.startsWith("hive:") ? parentAuthor : `hive:${parentAuthor}`;
    const res = await signer.submit(
      "comment",
      `${input.permlink}|${qualified}|${input.parentPermlink}|${input.payoutMode}`,
    );
    return { ...res, permlink: input.permlink };
  }

  /**
   * Swap preview. **ESTIMATE** — reserves move between this read and
   * broadcast, exactly like the dev chain's `/quote/swap` (node/sim/chain.go
   * `QuoteSwap`), which this mirrors field-for-field. `engine.estimateSwap`
   * does the whole calculation; this method only orients the reserves by
   * direction and converts base units to display units.
   */
  async quoteSwap(direction: SwapDirection, amountUnits: string): Promise<SwapQuote> {
    const st = await this.state(["amm_lc", "amm_hbd"]);
    const lcRes = st["amm_lc"] ?? "0";
    const hbdRes = st["amm_hbd"] ?? "0";
    const [reserveInUnits, reserveOutUnits] =
      direction === "hbd_lc" ? [hbdRes, lcRes] : [lcRes, hbdRes];

    const est = engine.estimateSwap(reserveInUnits, reserveOutUnits, amountUnits);
    return {
      amount_in: units(amountUnits),
      amount_out: est.amountOut,
      rate: est.rate,
      price_impact_pct: est.priceImpactPct,
      reserve_in: units(reserveInUnits),
      reserve_out: units(reserveOutUnits),
      ok: est.ok,
      msg: est.ok ? "" : "swap not possible at this size",
    };
  }

  /**
   * Mint preview. The share formula and both multipliers are EXACT — every
   * input either comes from chain state (share rate) or the caller (amount,
   * days) — computed by `engine.mintQuote`, mirroring the dev chain's
   * `/quote/mint` (node/sim/chain.go `QuoteMint`).
   *
   * The Bigger-Pays-Better volume thresholds are GOVERNABLE, so they are READ,
   * never assumed: `#governed` pulls `gov_board`, the members' L-Shares and
   * their standing preference rows out of state and the engine turns them into
   * the median in force. A quote therefore tracks the top 10 the moment they
   * move a threshold, instead of quietly quoting the registry default the
   * chain has stopped using. The parameter keys come from the engine too — a
   * key typed as a literal here could drift from the registry that owns it.
   */
  async quoteMint(amountUnits: string, days: number): Promise<MintQuote> {
    const c = engine.constants();
    const [st, height, gov] = await Promise.all([
      this.state(["cfg_genesis"]),
      this.height(),
      this.#governed([c.paramVolumeStart, c.paramVolumeEnd]),
    ]);
    const genesis = num(st["cfg_genesis"]);
    const rate = engine.shareRate(genesis, height);

    const q = engine.mintQuote(
      amountUnits, days, toUnits(rate).toString(),
      gov[c.paramVolumeStart]!, gov[c.paramVolumeEnd]!);
    const maturityHeight = height + days * Number(c.heightsPerDay);

    return {
      principal: units(amountUnits),
      days,
      shares: q.shares,
      share_rate: rate,
      duration_multiplier: q.durationMultiplier,
      volume_multiplier: q.volumeMultiplier,
      combined_multiplier: q.combinedMultiplier,
      maturity_height: maturityHeight,
      maturity_time: new Date(Date.now() + (maturityHeight - height) * 3_000).toISOString(),
      ok: q.ok,
      msg: q.ok ? "" : "mint not valid: check amount and duration (1..1095 days)",
    };
  }

  /**
   * Liquidity-deposit preview. **ESTIMATE** — reserves move between this
   * read and broadcast. `engine.estimateLiquidity` computes `hbdNeeded` and
   * `shares`; mirrors the dev chain's `/quote/liquidity`
   * (node/sim/chain.go `QuoteLiquidity`).
   *
   * The bridge's `liquidityQuote` does not return a pool-share percentage
   * (`api/engine-wasm/main.go` only returns `hbdNeeded`/`shares`), so rather
   * than compute the ratio in TypeScript — banned by the golden rule even
   * though BigInt makes it numerically safe — this reuses
   * `engine.estimateRewardShare`, whose formula
   * (`pool * userShares / totalShares`, floored) is IDENTICAL to the ratio
   * the dev chain computes server-side for this same field
   * (`engine.MulDiv(shares, 100*Unit, newTotal)`). Passing a pool of
   * "100.00000000" makes the result exactly the percentage, still computed
   * entirely inside the engine.
   */
  async quoteLiquidity(amountUnits: string): Promise<LiquidityQuote> {
    const st = await this.state(["amm_lc", "amm_hbd", "amm_shares"]);
    const lcRes = st["amm_lc"] ?? "0";
    const hbdRes = st["amm_hbd"] ?? "0";
    const totalShares = st["amm_shares"] ?? "0";

    const est = engine.estimateLiquidity(amountUnits, lcRes, hbdRes, totalShares);

    let poolSharePct = "0.00000000";
    if (est.ok) {
      const newShares = toUnits(est.shares);
      const newTotal = BigInt(totalShares || "0") + newShares;
      if (newTotal > 0n) {
        const hundredPct = (100n * BigInt(engine.constants().unit)).toString();
        poolSharePct = engine.estimateRewardShare(
          hundredPct, newShares.toString(), newTotal.toString());
      }
    }

    return {
      lc_in: units(amountUnits),
      hbd_needed: est.hbdNeeded,
      shares: est.shares,
      pool_share_pct: poolSharePct,
      is_first_deposit: est.isFirstDeposit,
      ok: est.ok,
      msg: est.ok ? "" : "liquidity deposit not valid: check amount and pool reserves",
    };
  }
}

/**
 * The Hive tag that puts a post in front of LasseCash readers.
 *
 * It is a DISCOVERY hint and nothing more. It does not decide the window, the
 * split, the threshold or the payout — the chain decides all four, and the tag
 * cannot make an ineligible author eligible.
 */
export const LASSECASH_TAG = "lassecash";

/** How long a tagged-post listing is reused before Hive is asked again. */
const TAGGED_CACHE_MS = 60_000;

/**
 * One row of `bridge.get_ranked_posts`, narrowed to the fields we read.
 *
 * `author` is a BARE Hive name — the chain's addresses are qualified
 * (`hive:alice`), so every comparison against state goes through `qualified()`.
 */
export interface HiveTaggedPost {
  author: string;
  permlink: string;
  title?: string;
  body?: string;
  /** Hive's own timestamp, UTC with no zone suffix: `2026-08-22T09:14:12`. */
  created?: string;
  /**
   * 0 for a root post, 1+ for a reply. VERIFIED against api.hive.blog
   * 2026-08-22: `bridge.get_ranked_posts` returns `depth` and does NOT return
   * `parent_author` at all, so a reply that slipped into the listing would
   * pass a `parent_author`-only check. Both are read; `depth` is the one that
   * is actually there.
   */
  depth?: number;
  parent_author?: string;
  /**
   * ⚠️ AN OBJECT, not a string. `condenser_api.get_content` hands back
   * `json_metadata` as raw JSON text; the `bridge.*` API parses it first.
   * Verified 2026-08-22 — read as a string it silently loses every tag and
   * every description, which is the sort of bug that looks like "the author
   * did not fill it in".
   */
  json_metadata?: unknown;
}

/** A bare Hive name as the chain addresses it. Anything namespaced is left alone. */
function qualified(author: string): string {
  const a = author.replace(/^@/, "");
  return a.includes(":") ? a : `hive:${a}`;
}

/**
 * Fold Hive's tagged posts into the registered list — the pure half of the
 * rule, extracted so it can be tested without a network or a chain.
 *
 * WHAT IT DECIDES, in order:
 *   1. Root posts only. A reply on Hive is not an article here; registered
 *      replies come from the `comment` entrypoint and nowhere else.
 *   2. Never something the chain already knows about. A registered post's
 *      record is the truth about it, including its window and its payout; a
 *      duplicate built from Hive metadata would compete with that record in the
 *      feed and show a zero beside a post that is earning.
 *   3. The author must clear the viral posting threshold, per `engine.canPost`
 *      — the identical comparison the contract makes. Not re-implemented here:
 *      a `>=` written in TypeScript is exactly the second implementation the
 *      golden rule forbids.
 *
 * EVERY ECONOMIC FIELD IS A ZERO, not an estimate. There is no record to read,
 * so there is nothing to estimate FROM; `registered: false` is the flag that
 * tells the UI to print "earns from the first vote" instead of a payout.
 *
 * @param registered  what the chain already has, for deduplication
 * @param hiveRows    `bridge.get_ranked_posts` output
 * @param sharesByAuthor  `shr_<qualified author>` -> base-unit L-Shares
 * @param threshold   the viral posting threshold in force, in base units
 */
export function mergeTagged(
  registered: { author: string; permlink: string }[],
  hiveRows: HiveTaggedPost[],
  sharesByAuthor: Record<string, string>,
  threshold: string,
  /** Posts created before this instant are too old to open a window (ms since epoch). */
  notBefore = 0,
): PostView[] {
  const known = new Set(registered.map((p) => `${p.author}/${p.permlink}`));
  const out: PostView[] = [];

  for (const row of hiveRows) {
    if (!row?.author || !row.permlink) continue;
    // A reply, not an article. Replies are registered through the `comment`
    // entrypoint and are shown under their parent; one surfacing in the feed
    // would offer a registration the tag can never deliver.
    if ((row.depth ?? 0) > 0 || row.parent_author) continue;
    const author = qualified(row.author);
    const key = `${author}/${row.permlink}`;
    if (known.has(key)) continue;                  // already on the chain, or a dupe
    // A first vote opens a FRESH 7-day window from the vote's height, so a
    // post older than the viral window (or from before genesis) must not be
    // offered: it would pay week-old content as if it were new. Found on the
    // fast-clock throwaway 2026-08-22 — pre-genesis posts were listed.
    if (notBefore > 0 && Date.parse(isoUtc(row.created)) < notBefore) continue;
    known.add(key);
    if (!engine.canPost(sharesByAuthor[author] || "0", threshold)) continue;

    const body = row.body ?? "";
    const meta = hiveMeta(row.json_metadata);
    out.push({
      author,
      permlink: row.permlink,
      // Registration through a vote always opens the VIRAL window — the
      // contract's `registerForAuthor` takes no window argument, and there is
      // no way for a tag to ask for a different one.
      window: "viral",
      // No record, so no registration height. Ordering falls back to
      // created_time, which is the only date that exists for this post.
      created_height: 0,
      created_time: isoUtc(row.created),
      payout_height: 0,
      payout_time: "",
      rshares: "0",
      payout_mode: 0,
      parent_author: "",
      parent_permlink: "",
      promoted: "0.00000000",
      title: row.title || row.permlink,
      summary: meta.summary,
      body_excerpt: body.slice(0, 2_000),
      tags: meta.tags,
      votes: 0,
      paid_out: false,
      payable: false,
      pending_payout: "0.00000000",
      curator_pot: "0.00000000",
      curation_expires_at: 0,
      registered: false,
    });
  }
  return out;
}

/**
 * `description` and `tags` out of a post's author metadata — the SAME two
 * fields `content()` reads, and read the same way, because a post that arrives
 * by tag must not describe itself differently from one that arrives by
 * registration.
 *
 * Takes EITHER form: `bridge.get_ranked_posts` returns `json_metadata` already
 * parsed, `condenser_api.get_content` returns it as text. Malformed metadata
 * is the author's problem, not a crash.
 */
function hiveMeta(json: unknown): { summary: string; tags: string[] | null } {
  let meta: Record<string, unknown> = {};
  try {
    if (typeof json === "string") meta = JSON.parse(json || "{}");
    else if (json && typeof json === "object") meta = json as Record<string, unknown>;
  } catch {
    return { summary: "", tags: null };
  }
  const tags = meta["tags"];
  return {
    summary: typeof meta["description"] === "string" ? meta["description"] : "",
    tags: Array.isArray(tags) ? tags.slice(0, 21) : null,
  };
}

/**
 * Hive stamps its timestamps UTC with no zone suffix, so `new Date()` would
 * read them as LOCAL time — an hour or ten out, and enough to reorder a feed.
 * Say Z explicitly.
 */
function isoUtc(created: string | undefined): string {
  if (!created) return new Date(0).toISOString();
  const t = Date.parse(created.endsWith("Z") ? created : created + "Z");
  return Number.isNaN(t) ? new Date(0).toISOString() : new Date(t).toISOString();
}

/** Raw base-unit string (or missing key) -> 8dp decimal Amount string. */
function units(raw: string | undefined): string {
  const v = BigInt(raw || "0");
  const neg = v < 0n ? "-" : "";
  const abs = v < 0n ? -v : v;
  return `${neg}${abs / 100_000_000n}.${(abs % 100_000_000n).toString().padStart(8, "0")}`;
}

function num(raw: string | undefined): number {
  return Number(raw || "0");
}

/**
 * How many of the contract's transactions a pool-history walk reads, newest first.
 *
 * It was 500, and the contract passed 508 on 31 Oct 2026: the oldest eight —
 * including the launch deposit — fell off the end, the replayed reserves came
 * out 10,000 LASSECASH and 5.21 HBD short of the chain, and the market API
 * rightly reported `reconciled: false`. A walk that drops its OLDEST events
 * cannot be right about reserves, which are the sum of everything.
 *
 * 2,000 matches the documented page cap and stays inside a Worker's subrequest
 * budget (about 20 transaction pages + 22 output pages). Past that the real fix
 * is the dormant D1 transaction index (docs/INDEXER.md), not a bigger number.
 */
const POOL_WALK_LIMIT = 2_000;

function notWired(what: string): string {
  return `MagiBackend.${what} is not wired yet. ` +
    `Reads need the deployed contract id; quotes must go through ` +
    `simulateContractCalls so the ENGINE computes them, never this layer.`;
}

/**
 * The post slug, derived EXACTLY as the simulator's `sim.Permlink` derives it:
 * lowercase, `[a-z0-9]` kept, runs of space/dash/underscore collapsed to one
 * dash, everything else dropped, trimmed, cut at 80. Same title ⇒ same key on
 * both chains; `permlink.test.ts` pins the parity.
 */
export function permlinkFor(title: string): string {
  let out = "";
  let lastDash = true; // trims a leading dash
  for (const ch of title.toLowerCase()) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) {
      out += ch;
      lastDash = false;
    } else if (ch === " " || ch === "-" || ch === "_") {
      if (!lastDash) { out += "-"; lastDash = true; }
    }
  }
  out = out.replace(/^-+|-+$/g, "");
  if (out.length > 80) out = out.slice(0, 80).replace(/^-+|-+$/g, "");
  return out;
}

/** The first image in a markdown body — the cover for og:image and the feed. */
function firstImage(body: string): string | null {
  // The destination may carry markdown escapes (`\(`, `\_`) — Waivio writes
  // them — so it is matched escapes-included and unescaped afterwards, the
  // same rule as web/src/lib/markdown.ts coverImage(). A pattern stopping at
  // the first `)` truncated `…%20\(1\).JPG` to `…%20\(1\` (2026-09-06).
  const md = /!\[[^\]]*\]\(((?:\\.|[^)\s])+)\)/i.exec(body);
  const unescape = (d: string) => d.replace(/\\([!-\/:-@\[-`{-~])/g, "$1");
  if (md?.[1]) return unescape(md[1]);
  const bare = /^(https?:\/\/\S+\.(?:png|jpe?g|gif|webp))\s*$/im.exec(body);
  return bare?.[1] ? unescape(bare[1]) : null;
}

/** One contract transaction as discovery reads it, status included. */
/** A contract call's result as an output reports it. */
export interface OpResult { ok: boolean; ret: string }

/**
 * Calls joined to their contract outputs, oldest first — the pure half of the
 * pool and payout ledgers. `txs` newest first, as the node and the index both
 * answer. FAILED transactions are dropped; a call with no matching output
 * surfaces as `ok:false, ret:""` rather than a guess.
 */
export function buildCallLedger(
  txs: {
    id: string; anchr_ts?: string | null; anchr_height?: number | null; status?: string | null;
    required_auths?: string[] | null; required_posting_auths?: string[] | null;
    ops?: { type: string; data?: { action?: string; payload?: string } | null }[] | null;
  }[],
  outputs: { inputs?: string[] | null; results?: { ok: boolean; ret: string | null }[] | null }[],
  wanted: Set<string>,
): PoolLedgerEntry[] {
  const callCount = new Map<string, number>();
  for (const tx of txs) callCount.set(tx.id, (tx.ops ?? []).filter((o) => o.type === "call").length);
  const byOp = resultsByOp(outputs, callCount);
  const out: PoolLedgerEntry[] = [];
  for (const tx of txs) {
    if (tx.status !== "CONFIRMED") continue;
    let callIdx = 0;
    for (const [opIdx, op] of (tx.ops ?? []).entries()) {
      if (op.type !== "call") continue;
      const i = callIdx++;
      const action = op.data?.action;
      if (!action || !wanted.has(action)) continue;
      const r = resultFor(byOp, tx.id, opIdx, i);
      out.push({
        time: tx.anchr_ts ?? "",
        height: Number(tx.anchr_height) || 0,
        action: action as PoolOp["action"],
        payload: op.data?.payload ?? "",
        signer: (tx.required_auths ?? [])[0] ?? (tx.required_posting_auths ?? [])[0] ?? "",
        txId: tx.id,
        ok: r?.ok ?? false,
        ret: r?.ret ?? "",
      });
    }
  }
  return out.reverse();
}

/**
 * Which result belongs to which operation, across every output shape MAGI
 * produces.
 *
 * ⚠️ ONE OUTPUT PER CONTRACT, KEYED BY OPERATION. Since the token ledger,
 * a transaction can call two contracts (the token's increaseAllowance beside
 * a mint or a swap). Each contract gets its own output, and that output's
 * `inputs` name the OPERATIONS it covers — `txid` for operation 0, `txid-1`
 * for operation 1 — with `results` aligned one-to-one with `inputs`. Keying
 * by the bare transaction id lost every such call: on 2026-10-03 the market
 * API read reconciled:false with last price, bid and ask all zero.
 *
 * Older single-contract outputs are handled too: one bare `txid` input with
 * one result per CALL op (byCall), or one output covering several
 * transactions, sliced by each transaction's call count.
 */
export function resultsByOp(
  outputs: { inputs?: string[] | null; results?: { ok: boolean; ret: string | null }[] | null }[],
  callCount: Map<string, number> = new Map(),
): Map<string, { byOp: Map<number, OpResult>; byCall: OpResult[] }> {
  const out = new Map<string, { byOp: Map<number, OpResult>; byCall: OpResult[] }>();
  const slot = (tx: string) => {
    let e = out.get(tx);
    if (!e) { e = { byOp: new Map(), byCall: [] }; out.set(tx, e); }
    return e;
  };
  for (const o of outputs) {
    const inputs = o.inputs ?? [];
    const results = (o.results ?? []).map((r) => ({ ok: !!r.ok, ret: r.ret ?? "" }));
    const suffixed = inputs.some((i) => /-\d+$/.test(i));
    if (inputs.length > 0 && inputs.length === results.length && (suffixed || inputs.length === 1 || new Set(inputs.map((i) => i.replace(/-\d+$/, ""))).size === 1)) {
      inputs.forEach((input, k) => {
        const m = /^(.*)-(\d+)$/.exec(input);
        const tx = m ? m[1]! : input;
        slot(tx).byOp.set(m ? Number(m[2]) : 0, results[k]!);
      });
    } else if (inputs.length === 1) {
      slot(inputs[0]!).byCall = results;
    } else if (inputs.every((id) => callCount.has(id))) {
      let at = 0;
      for (const id of inputs) {
        const n = callCount.get(id)!;
        slot(id).byCall = results.slice(at, at + n);
        at += n;
      }
    }
  }
  return out;
}

/** The result for one operation of a transaction, whichever shape reported it. */
export function resultFor(
  map: ReturnType<typeof resultsByOp>, txId: string, opIndex: number, callIndex: number,
): OpResult | undefined {
  const e = map.get(txId);
  return e?.byOp.get(opIndex) ?? e?.byCall[callIndex];
}

export interface DiscoverTx {
  anchr_ts?: string | null;
  status?: string | null;
  required_auths?: string[] | null;
  required_posting_auths?: string[] | null;
  ops?: { type: string; data?: { action?: string; payload?: string } | null }[] | null;
}

/**
 * The pure half of `#discover`, split out to be testable like `mergeTagged`.
 *
 * ⚠️ A FAILED transaction registers NOTHING and must discover nothing. This
 * is not a tidy-up: a failed vote's target used to enter this list, where
 * `mergeTagged` then excluded it as "already on the chain" while the
 * registered path dropped it for having no record — so the post vanished
 * from the feed entirely, for everyone, until the failed transaction
 * scrolled out of the 100-transaction window. Found 2026-09-03: three
 * refused votes (rc too small) ghosted both of @silvertop's actifit posts
 * and one of @elizabethbit's.
 *
 * Pending transactions stay discoverable: a vote confirms within a MAGI
 * block or two, and the state read downstream still decides what renders.
 */
export function discoveredCalls(
  txs: DiscoverTx[],
  limit: number,
  action: "post" | "comment",
  accept?: (payload: string) => boolean,
): { author: string; permlink: string; payload: string }[] {
  // Newest-first discovery, deduped: re-registering a permlink is refused by
  // the contract, so the first sighting is the real one. The raw payload
  // rides along because a comment's parent lives in it — comments() builds
  // the reply tree from exactly those fields.
  const seen = new Set<string>();
  const found: { author: string; permlink: string; payload: string }[] = [];
  for (const tx of txs) {
    if (tx.status === "FAILED") continue;
    for (const op of tx.ops ?? []) {
      if (op.type !== "call") continue;
      const payload = op.data?.payload ?? "";
      let author: string | undefined;
      let permlink: string | undefined;
      if (op.data?.action === action) {
        if (accept && !accept(payload)) continue;
        author = tx.required_auths?.[0] ?? tx.required_posting_auths?.[0];
        permlink = payload.split("|")[0];
      } else if (action === "post" && op.data?.action === "vote") {
        // A post registered BY ITS FIRST VOTE never had a `post` call; the
        // vote's target is a registered post by construction (the contract
        // refuses a vote on anything else). Found 2026-08-22 on mainnet:
        // the registration landed and the feed still showed "earns from
        // the first vote". The state read downstream is still what decides —
        // a refused vote leaves no record and is dropped there.
        const f = payload.split("|");
        author = f[0];
        permlink = f[1];
      } else {
        continue;
      }
      if (!author || !permlink) continue;
      const key = author + "/" + permlink;
      if (!seen.has(key)) {
        seen.add(key);
        found.push({ author, permlink, payload });
      }
    }
    if (found.length >= limit) break;
  }
  return found;
}

/**
 * A REPLY IMPORTS ITS PARENT — decided 2026-09-03, amending the Aug 22
 * display rule. A Hive-only comment shows if its author holds the comment
 * threshold NOW, or if anything visible hangs below it: a qualified reply is
 * an endorsement that keeps the conversation readable in full, forever
 * (registered replies never expire). A below-threshold thread nobody
 * qualified engaged with stays invisible, all of it. Computed fresh per read
 * from live shares — mint later and your past debates surface retroactively.
 *
 * Pure and exported, like mergeTagged and discoveredCalls: the rule that
 * decides who is heard must be testable with no network under it.
 */
export function visibleHiveReplies(
  registered: PostView[],
  hiveAll: { view: PostView; qualifies: boolean }[],
): PostView[] {
  // TIP-BOT COMMANDS ARE NOT CONVERSATION (Lasse, 2026-10-15). A Hive-only
  // reply made of nothing but `!BEER !PIZZA !LOLZ` triggers Hive-Engine tip
  // tokens elsewhere and means nothing here; worse, a staked author's command
  // reply used to pull the bot comments above it in as "context". Such a
  // reply never qualifies and never imports a parent; it is returned flagged,
  // and the page hides it behind a toggle. Display only — Hive is untouched.
  // The FULL body where present: the excerpt stops at 220 characters, and a
  // reply whose real sentence comes after a run of commands must not be caught.
  const text = (v: PostView) => (v as PostView & { body?: string }).body ?? v.body_excerpt;
  const bots = hiveAll.filter((h) => isBotCommandsOnly(text(h.view)));
  const hive = hiveAll.filter((h) => !isBotCommandsOnly(text(h.view)));
  const visible = new Set(registered.map((c) => `${c.author}/${c.permlink}`));
  for (const h of hive) {
    if (h.qualifies) visible.add(`${h.view.author}/${h.view.permlink}`);
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const h of hive) {
      const key = `${h.view.author}/${h.view.permlink}`;
      if (visible.has(key)) continue;
      const hasVisibleChild =
        registered.some((c) => `${c.parent_author}/${c.parent_permlink}` === key) ||
        hive.some((o) => visible.has(`${o.view.author}/${o.view.permlink}`) &&
          `${o.view.parent_author}/${o.view.parent_permlink}` === key);
      if (hasVisibleChild) { visible.add(key); grew = true; }
    }
  }
  return [
    ...hive
      .filter((h) => visible.has(`${h.view.author}/${h.view.permlink}`))
      .map((h) => (h.qualifies ? h.view : { ...h.view, shown_for_context: true })),
    // Only bot replies that hang off something visible are worth a "hidden"
    // count; the rest of a bot-only thread stays out entirely.
    ...bots
      .filter((h) => visible.has(`${h.view.parent_author}/${h.view.parent_permlink}`))
      .map((h) => ({ ...h.view, bot_commands: true })),
  ];
}

/**
 * True when every line is a tip-bot command (`!BEER`, `!PIZZA 2`), a
 * "Posted using …" footer, or a bare image/link, and there is at least one
 * command. A reply with
 * any real sentence in it is NOT caught.
 */
export function isBotCommandsOnly(text: string | undefined | null): boolean {
  if (!text) return false;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let commands = 0;
  for (const l of lines) {
    if (/^(?:!\w+(?:\s+\S+)?\s*)+$/.test(l)) { commands++; continue; }
    if (/^posted using\b/i.test(l)) continue;
    // A line that is ONLY an image or ONLY a link adds no words: @andy4475's
    // "!HEARTBEAT" + a screenshot slipped through on 2026-10-15. Neutral, like
    // the footer — a picture or link with no command is still never caught.
    if (/^!\[[^\]]*\]\([^)]*\)$/.test(l) || /^https?:\/\/\S+$/.test(l)) continue;
    return false;
  }
  return commands > 0;
}
