/**
 * A contract call, in words.
 *
 * PRESENTATION ONLY. This reads the pipe-delimited payload the chain already
 * recorded and formats it — it derives no value, checks no rule and decides
 * nothing. `Result.Msg` and raw payloads carry BASE UNITS by design (see
 * CLAUDE.md: formatting on-chain would cost binary size and gas), which is
 * exactly why the frontend must not show them verbatim: "15000000000" is a
 * number nobody can read and half the people who try will read it wrong.
 *
 * UNKNOWN CALLS FALL BACK TO THE RAW PAYLOAD rather than to a guess. A wrong
 * description of what someone signed is worse than an unfriendly one.
 */
import { ASSET_SCALE, fromUnits, unitsToDecimal } from "$api/index.js";
import { displayName, lc } from "./format.js";

/** Base-unit string -> "1,234.567". Empty for anything unparseable. */
function amt(raw: string | undefined, dp = 3): string {
  if (!raw) return "";
  try { return lc(fromUnits(BigInt(raw)), dp); } catch { return raw ?? ""; }
}

/**
 * One of MAGI's own amounts, formatted at that asset's scale.
 *
 * Their pools speak base units per asset: HBD and HIVE in milli, BTC in
 * satoshis. Ours speak 1e8. The two must never be formatted by the same
 * helper, which is why this one exists beside `amt` rather than replacing it.
 */
function magiAmount(raw: string | undefined, asset: string): string {
  if (!raw) return "";
  // LASSECASH is a magi_token with EIGHT decimals. It was missing from
  // ASSET_SCALE, so it fell through to the milli default and a 6,668 LASSECASH
  // floor printed as 666,862,083 (found on Lasse's wallet, 18 Oct 2026).
  if (asset.toUpperCase() === "LASSECASH") return amt(raw, 2);
  try {
    const scale = ASSET_SCALE[asset] ?? 1_000n;
    return unitsToDecimal(BigInt(raw), scale);
  } catch {
    return raw;
  }
}

/** `hive:alice` -> `@alice`, and a bare name is left alone. */
function who(raw: string | undefined): string {
  return raw ? displayName(raw) : "";
}

/** `author|permlink` -> `@author/permlink`, shortened for a table cell. */
function post(author?: string, permlink?: string): string {
  if (!author) return "";
  return permlink ? `${who(author)}/${permlink}` : who(author);
}

const WINDOW = ["viral", "deep"];
const MODE = ["split 20/80", "all minted", "burned"];

/**
 * The governed parameters, for reading a `set_param` row back in words.
 *
 * A `set_param` is a top-ten seat's standing VOTE — the value in force is the
 * median of all ten — so the row reads as "voted: <what> <value>", not as if
 * the caller changed the rule single-handed. Values are 1e8 base units like
 * every amount; each entry names its unit. An unknown key falls back to the
 * raw payload — the frozen contract can never gain one, so that path only
 * fires on a call the chain refused anyway.
 */
const PARAMS: Record<string, { what: string; unit: string }> = {
  "mint.volume_start":      { what: "the mint-size bonus should start rising at",     unit: "LASSECASH" },
  "mint.volume_end":        { what: "the full 1.50x mint-size bonus should start at", unit: "LASSECASH" },
  "post.threshold_viral":   { what: "the viral posting threshold should be",          unit: "L-Shares" },
  "post.threshold_deep":    { what: "the deep posting threshold should be",           unit: "L-Shares" },
  "post.threshold_comment": { what: "the comment threshold should be",                unit: "L-Shares" },
  "promote.min_burn":       { what: "promoting a post should cost at least",          unit: "LASSECASH" },
};

/** The BTC mapping contract (see api/src/magi-pools.ts). Any other contract's
 *  allowance is LASSECASH, which has 8 decimals; this one's is sats. */
const BTC_MAPPING = "vsc1BdrQ6EtbQ64rq2PkPd21x4MaLnVRcJj85d";

/** LocalLasseCash, the person-to-person cash market (locallassecash.com). Its
 *  entrypoint names are its own, so they are read only for calls to it. */
const LOCALLASSECASH = "vsc1BVaGkM5cbqVxLQUnP144KmhGVtnejeEU1o";

/** The site appends the meeting area's rough coordinates as " @lat,lng"; they
 *  are for its map, and here they would render as a fake @account link. */
const COORDS = /\s*@-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?\s*$/;

/** A LocalLasseCash call in words, or "" for one this does not know. */
function describeLocal(action: string, f: string[]): string {
  switch (action) {
    case "open_offer": {
      // <amount>|<min>|<max>|<payHours>|<price>|<currency>|<method>
      const [amount, min, max, hours, price, currency, method] = f;
      const range = min === max && max === amount ? "" : ` · trades of ${amt(min, 2)}–${amt(max, 2)}`;
      const place = (method ?? "").replace(COORDS, "");
      // A whole offer is priced "<n> total"; a splittable one per LASSECASH.
      const tot = /^(\S+) total$/.exec(price ?? "");
      const cost = tot ? `${tot[1]} ${currency}` : `${price} ${currency} per LASSECASH`;
      return `Opened a LocalLasseCash offer: ${amt(amount, 2)} LASSECASH for ${cost}`
        + `${range}${place ? ` · ${place}` : ""} · ${hours} h to pay`;
    }
    case "close_offer": return `Closed LocalLasseCash offer #${f[0]}`;
    case "take": {
      let dep = "";
      try { dep = f[2] ? ` · deposit at most ${unitsToDecimal(BigInt(f[2]), 1_000n)} HBD` : ""; } catch { /* raw */ }
      return `Took LocalLasseCash offer #${f[0]}: ${amt(f[1], 2)} LASSECASH${dep}`;
    }
    case "paid":    return `LocalLasseCash trade #${f[0]}: marked the cash as paid`;
    case "release": return `LocalLasseCash trade #${f[0]}: cash received, LASSECASH released`;
    case "cancel":  return `Cancelled LocalLasseCash trade #${f[0]}`;
    case "destroy": return `Destroyed stuck LocalLasseCash trade #${f[0]}`;
    case "rate":    return `Rated LocalLasseCash trade #${f[0]}: ${f[1]} of 7 stars`;
    case "set_fee": return `LocalLasseCash fee set to ${Number(f[0]) / 100}%`;
    case "flush_fees": return "Handed LocalLasseCash fees to the reward pools";
  }
  return "";
}

export function describeCall(action: string, payload: string, contract?: string): string {
  const f = payload.split("|");

  // Rows the account did NOT sign — money arriving. Marked with a leading "+"
  // by the backend, because "you received" and "you sent" are the same call
  // seen from opposite ends and the list is useless if it cannot tell them
  // apart.
  // The backend appends the SENDER as the LAST field: `to|amount[|memo]|sender`.
  // Until 2026-11-18 this read field 2 as the sender, so a send carrying a
  // memo (field 2) named the memo as the sender — "from Thanks for settling…"
  // on @andy4475's first gift. The memo is everything between amount and
  // sender (ours strips `|`, another client's might not).
  if (action === "+transfer") {
    const sender = f.length >= 3 ? f[f.length - 1] : "";
    const memo = f.length >= 4 ? f.slice(2, -1).join("|") : "";
    return `${amt(f[1])} LASSECASH from ${who(sender) || "another account"}`
      + (memo ? ` — "${memo}"` : "");
  }
  if (action === "+ledger" || action === "ledger") {
    const [from, to, amount, asset] = f;
    const unit = (asset ?? "").toUpperCase();
    return action === "+ledger"
      ? `${amount} ${unit} from ${who(from)}`
      : `${amount} ${unit} to ${who(to)}`;
  }

  // MAPPED-ASSET calls (the BTC mapping contract) carry JSON, not our pipe
  // format — a raw {"amount":"1690","to":…} rendered as "LASSECASH to {…}"
  // until 2026-09-03. Sats, not 1e8: BTC is the only mapped asset today.
  if (payload.startsWith("{")) {
    try {
      const j = JSON.parse(payload) as Record<string, string>;
      if (action === "transfer" && j.to && j.amount) {
        return `Sent ${unitsToDecimal(BigInt(j.amount), 100_000_000n)} BTC to ${who(j.to)}`;
      }
      if (action === "increaseAllowance" && j.spender && j.amount) {
        // The spender is a contract id; naming it reads as noise. Which ASSET
        // it covers is decided by the contract the call went to: the BTC
        // mapping contract (sats) or the LASSECASH token (8 decimals). It used
        // to say BTC for both, so a LASSECASH sale's allowance read "draw
        // 4000 BTC" (found on Lasse's wallet, 18 Oct 2026). Unknown: say
        // nothing about the asset rather than guess.
        const amount = unitsToDecimal(BigInt(j.amount), 100_000_000n);
        const isBtc = contract === BTC_MAPPING || contract === undefined;
        const spenderIsCore = j.spender.replace(/^contract:/, "").startsWith("vsc1Be4TTjU");
        return isBtc && contract !== undefined
          ? `Allowed MAGI's swap contract to draw ${amount} BTC`
          : `Allowed ${spenderIsCore ? "the LASSECASH pool"
              : j.spender.replace(/^contract:/, "") === LOCALLASSECASH ? "LocalLasseCash"
              : "MAGI's swap contract"} to draw ${lc(amount, 2)} LASSECASH`;
      }
    } catch { /* not JSON after all: fall through to the cases below */ }
  }

  if (contract === LOCALLASSECASH) {
    const d = describeLocal(action, f);
    if (d) return d;
  }

  switch (action) {
    // Field 2 is the memo — ignored by the contract, permanent in the payload.
    case "transfer":     return `${amt(f[1])} LASSECASH to ${who(f[0])}`
                                + (f[2] ? ` — "${f[2]}"` : "");
    case "burn":         return `${amt(f[0])} LASSECASH burned`;
    case "mint":         return `${amt(f[0])} LASSECASH locked for ${f[1]} days`;
    case "claim_mint":   return `Closed mint #${f[0]}`;
    case "sweep_mint":   return `Swept ${who(f[0])}'s dead mint #${f[1]}`;
    case "good_accounting": return `Armed Good Accounting on mint #${f[0]}`;
    case "set_duration": return `Monthly Proof-of-Brain mint set to ${f[0]} days`;

    // Both sides quote a MINIMUM out: the floor you accepted, not the fill.
    // Old spellings stay: they are in every swap on chain before the 2026-09 rename.
    case "swap_lassecash_hbd":
    case "swap_lc_hbd":  return `Sold ${amt(f[0])} LASSECASH · at least ${amt(f[1], 6)} HBD · core pool`;
    case "swap_hbd_lassecash":
    case "swap_hbd_lc":  return `Bought with ${amt(f[0], 6)} HBD · at least ${amt(f[1])} LASSECASH · core pool`;
    case "add_liquidity":    return `Added ${amt(f[0])} LASSECASH + ${amt(f[1], 6)} HBD`;
    case "remove_liquidity": return `Withdrew tranche #${f[0]}`;
    case "claim_pool": {
      // groupPoolClaims joins a claim-all's tranche ids with commas.
      const ids = (f[0] ?? "").split(",");
      return `Claimed rewards on tranche${ids.length > 1 ? "s" : ""} ${ids.map((i) => `#${i}`).join(", ")}`;
    }
    case "sweep_tranche":    return `Evicted ${who(f[0])}'s dormant tranche #${f[1]}`;

    case "post":    return `${f[0]} · ${WINDOW[Number(f[1])] ?? "?"} · ${MODE[Number(f[2])] ?? "?"}`;
    case "comment": return `Replied to ${post(f[1], f[2])}`;
    // Weight 0 is the unvote — "voted 0%" would read as a vote that counts.
    // Post or comment: the payload does not say, but every reply permlink
    // this site (and every Hive frontend) generates starts with "re-".
    case "vote": {
      const kind = (f[1] ?? "").startsWith("re-") ? "comment" : "post";
      return f[2] === "0"
        ? `Removed vote on ${kind}: ${post(f[0], f[1])}`
        : `Voted ${f[2]}% on ${kind}: ${post(f[0], f[1])}`;
    }
    case "payout":  return `Settled ${post(f[0], f[1])}`;
    case "promote_post": return `${amt(f[2])} LASSECASH burned to promote ${post(f[0], f[1])}`;
    case "claim_curation": return `Claimed curation on ${post(f[0], f[1])}`;
    case "sweep_curation": return `Swept expired curation on ${post(f[0], f[1])}`;

    case "claim_migration": return `Claimed ${amt(f[0])} LASSECASH liquid + ${amt(f[1])} as a mint`;
    case "record_burn":     return `Recorded ${who(f[0])}'s burn`;
    case "settle":          return "Settled this account";
    case "settle_pending":  return "Settled pending rewards";
    case "advance":         return f[0] ? `Advanced the accrual by ${f[0]} days` : "Advanced the accrual";
    case "promote":         return `Offered ${who(f[0])} a board seat`;
    case "set_param": {
      const p = PARAMS[f[0] ?? ""];
      return p
        ? `Voted: ${p.what} ${amt(f[1], 0)} ${p.unit}`
        : `${f[0]} preference set to ${f[1]}`;
    }
  }

  // MAGI's own operations (its native pools, its bridge) are JSON, not our
  // pipe format. Summarise the shape we can recognise; never invent one.
  if (payload.startsWith("{")) {
    try {
      const j = JSON.parse(payload) as Record<string, string>;
      if (j.type === "swap" && j.asset_in && j.asset_out) {
        // MAGI's amounts are BASE UNITS in each asset's own scale — HBD and
        // HIVE in milli, BTC in satoshis — so "1000" is one HBD, not a
        // thousand. Printing it raw read as a 1000x overstatement of what the
        // user had just signed.
        const inAmt = magiAmount(j.amount_in, j.asset_in);
        const floor = magiAmount(j.min_amount_out, j.asset_out);
        const tail = floor ? ` · at least ${floor} ${j.asset_out}` : ` for ${j.asset_out}`;
        // WHICH POOL: the only router pool with LASSECASH in it is the native
        // (DEX) pool, as opposed to the core pool the swap_lassecash_* calls use.
        const pool = [j.asset_in, j.asset_out].some((a) => a.toUpperCase() === "LASSECASH") ? " · native pool" : "";
        return `Swapped ${inAmt} ${j.asset_in}${tail}${pool}`;
      }
      if (j.type === "deposit" && j.asset0 && j.asset1) {
        return `Added ${magiAmount(j.amount0, j.asset0)} ${j.asset0} + ${magiAmount(j.amount1, j.asset1)} ${j.asset1}`;
      }
      if (j.type) return String(j.type);
    } catch { /* not JSON after all: fall through */ }
  }
  return payload;
}

/**
 * What a call PAID, from the contract's own return value, in words — or "".
 * The amounts are base units (1e8, HBD included on our side), formatted here
 * and never derived: the chain already settled them.
 */
export function describeResult(action: string, ret: string | undefined, payload?: string): string {
  if (!ret) return "";
  let m: RegExpExecArray | null;
  // A ROUTER swap answers {"amount_out":"<base units>","pool_state":{...}}; the
  // asset it paid out is named in the call's own payload, in that asset's scale.
  if (ret.startsWith("{") && payload?.startsWith("{")) {
    try {
      const r = JSON.parse(ret) as { amount_out?: string };
      const p = JSON.parse(payload) as { type?: string; asset_out?: string };
      if (p.type === "swap" && r.amount_out && p.asset_out)
        return `received ${magiAmount(r.amount_out, p.asset_out)} ${p.asset_out}`;
    } catch { /* not a swap answer: fall through */ }
  }
  if ((m = /^claimed (\d+) liquid/.exec(ret))) return `received ${amt(m[1], 2)} LASSECASH liquid`;
  if ((m = /^claimed (\d+)/.exec(ret))) return `received ${amt(m[1], 2)} LASSECASH`;
  if ((m = /^withdrew (\d+) (?:LASSECASH|LC) and (\d+) HBD/.exec(ret)))
    return `received ${amt(m[1], 2)} LASSECASH + ${amt(m[2], 3)} HBD`;
  if ((m = /^swapped for (\d+) (HBD|LASSECASH|LC)/.exec(ret)))
    return `received ${amt(m[1], m[2] === "HBD" ? 3 : 2)} ${m[2] === "HBD" ? "HBD" : "LASSECASH"}`;
  if ((m = /^paid author (\d+)/.exec(ret))) return `author paid ${amt(m[1], 2)} LASSECASH`;
  return "";
}
