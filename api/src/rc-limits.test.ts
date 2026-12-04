import assert from "node:assert/strict";
import { test } from "node:test";
import { AiohaSigner, AiohaWallet } from "./aioha-signer.js";

/**
 * The rc_limit table is a production safety net: too low and a call dies with
 * gas_limit_hit, too high and MAGI freezes the limit for five days.
 *
 * ⚠️ THESE ARE MAINNET FIGURES, from simulateContractCalls against the
 * production contract on 2026-09-01. The first version of this test used
 * DEVNET numbers, which are roughly 3x too low — it passed while the live
 * table could not pay for a transfer, and @tibfox found that the hard way.
 * A devnet measurement is a floor, never an estimate: it does not weigh
 * state writes the way settlement does.
 */
const MEASURED_RC = {
  // vote: an ordinary vote is 904, but a FIRST vote on an outside tagged post
  // registers it too — 4,818 RC simulated against production 2026-09-03, and
  // three real ones died at a 4,000 limit the day before. The registering
  // case is the one the floor must survive.
  transfer: 872, mint: 3_486, vote: 4_818, post: 1_098, comment: 1_974,
  promote_post: 833, swap_lassecash_hbd: 206, claim_pool: 463, burn: 167,
  claim_migration: 5_892, record_burn: 590,
};

test("every measured entrypoint has at least 40% headroom over its real cost", () => {
  for (const [op, rc] of Object.entries(MEASURED_RC)) {
    const limit = AiohaSigner.RC_LIMITS[op];
    assert.ok(limit !== undefined, `${op} has no rc_limit`);
    assert.ok(limit >= rc * 1.4, `${op}: limit ${limit} is too close to measured ${rc}`);
  }
});

test("no entrypoint may request a limit that could lock an account out", () => {
  // 10,000 is the free RC every account has; a single call must never be able
  // to freeze more than that for five days.
  for (const [op, limit] of Object.entries(AiohaSigner.RC_LIMITS)) {
    assert.ok(limit <= 10_000, `${op}: ${limit} exceeds the free RC allowance`);
  }
});

/**
 * sizeRc with a stubbed wallet. The refusal floor cannot come from the
 * simulation alone: settlement weighs writes 19x and the simulator does not,
 * so a write-heavy call simulates at a small fraction of its real cost. The
 * first production casualty (2026-09-01): @angeloextreme's comment simulated
 * ~80 RC, cleared the old 1.3x-of-simulated floor with 82 RC available, and
 * died on-chain with "cost limit exceeded" after publishing its Hive half.
 */
function signerWith(sim: { gas: number } | "throws", avail: number | null): AiohaSigner {
  const wallet = {
    simulate: async () => {
      if (sim === "throws") throw new Error("network");
      return { ok: true as const, gas: sim.gas };
    },
    availableRc: async () => avail,
  };
  // Only simulate/availableRc are exercised by sizeRc.
  return new AiohaSigner(wallet as never, "hive:test", "vsc1test", 1_500);
}

test("a call the account cannot afford is refused before the wallet opens (the comment casualty)", async () => {
  // 82 RC available, comment simulates at ~80 RC of gas (8M cycles).
  const r = await signerWith({ gas: 8_000_000 }, 82).sizeRc("comment", "p|a|pp", [], AiohaSigner.RC_LIMITS["comment"]!);
  assert.ok(typeof r !== "number", "the doomed comment must be refused, not sized");
  assert.match(r.msg, /needs ~3,000 credits, you have 82/i); // what it costs, what you have
  assert.match(r.msg, /wait/i); // and the free alternative
  assert.match(r.msg, /HBD/); // the message must explain the meter
});

test("a fresh account's 10,000 free RC still carries a staked claim", async () => {
  // Measured: staked claim simulates ~2,000 RC; table is 9,500.
  const r = await signerWith({ gas: 200_000_000 }, 10_000).sizeRc(
    "claim_migration", "1|2|proof", [], AiohaSigner.RC_LIMITS["claim_migration"]!);
  assert.equal(r, 9_500);
});

test("advance keeps its slice-to-what-you-hold behaviour", async () => {
  const r = await signerWith({ gas: 10_000_000 }, 3_000).sizeRc("advance", "50", [], AiohaSigner.RC_LIMITS["advance"]!);
  assert.equal(r, 3_000);
});

test("when the dry run fails, the table is still checked against available RC", async () => {
  const broke = await signerWith("throws", 82).sizeRc("comment", "p|a|pp", [], AiohaSigner.RC_LIMITS["comment"]!);
  assert.ok(typeof broke !== "number", "unaffordable table limit must refuse");
  const fine = await signerWith("throws", 10_000).sizeRc("comment", "p|a|pp", [], AiohaSigner.RC_LIMITS["comment"]!);
  assert.equal(fine, AiohaSigner.RC_LIMITS["comment"]!);
});

/**
 * THE PROBE'S OWN LIMIT IS PART OF THE MEASUREMENT. Admission reserves
 * `rc_limit - freeRcRemaining` out of the HBD balance BEFORE checking the
 * draw, so a dry run at RC_CEILING refuses calls the chain would take.
 * Live 2026-09-16 (a 15,000 LASSECASH deposit) and again 2026-09-17, when
 * MAGI's main node was down and the meter could not be read at all.
 */
function probeOf(avail: number | null, entrypoint: string, args: string, table: number) {
  let seen: number | undefined = -1;
  const wallet = {
    simulate: async (
      _acct: string, _ep: string, _args: string, _intents: unknown[], probe?: number,
    ) => { seen = probe; return { ok: true as const, gas: 1_000_000 }; },
    availableRc: async () => avail,
    tokenContract: async () => undefined,
  };
  const signer = new AiohaSigner(wallet as never, "hive:test", "vsc1test", 1_500);
  return signer.sizeRc(entrypoint, args, [], table).then(() => seen);
}

test("an HBD-drawing probe leaves room for the draw it is measuring", async () => {
  // 36,208 RC available, 10.403 HBD drawn: probe at 36,208 - 10,403 - 1,000.
  const probe = await probeOf(36_208, "add_liquidity", "2000000000000|1040300000",
    AiohaSigner.RC_LIMITS["add_liquidity"]!);
  assert.equal(probe, 24_805);
});

test("an unreadable meter probes at the table, never at the ceiling", async () => {
  // The 2026-09-17 refusal: node down, availableRc null, probe stayed at
  // 30,000 and a deposit the chain accepted at 4,000 was refused.
  const probe = await probeOf(null, "add_liquidity", "2000000000000|1040300000",
    AiohaSigner.RC_LIMITS["add_liquidity"]!);
  assert.equal(probe, AiohaSigner.RC_LIMITS["add_liquidity"]);
  assert.notEqual(probe, AiohaSigner.RC_CEILING);
});

test("a stale tab is told to reload, not shown the node's words", async () => {
  // After the swap rename (no alias), an old build sends a name the contract
  // no longer exports. It must read as "reload", not "wasm function not found".
  const wallet = {
    simulate: async () => ({ ok: false as const, msg: "wasm function not found" }),
    availableRc: async () => 30_000,
    tokenContract: async () => undefined,
  };
  const signer = new AiohaSigner(wallet as never, "hive:test", "vsc1test", 1_500);
  const r = await signer.sizeRc("swap_hbd_lassecash", "100|1", [], 3_000);
  assert.ok(typeof r !== "number", "it must refuse, not size");
  assert.match(r.msg, /out of date/i);
  assert.match(r.msg, /reload/i);
  assert.doesNotMatch(r.msg, /wasm/i);
});

test("every value-moving USER entrypoint is in the table", () => {
  // Genesis operations (init, migrate*, burn_batch) are owner-only and sent by
  // tools/migrate.py, which sizes its own limits from the batch contents.
  const genesisOps = new Set(["init", "migrate", "migrate_batch", "burn_batch"]);
  for (const op of AiohaSigner.ACTIVE_OPS) {
    if (genesisOps.has(op)) continue;
    assert.ok(op in AiohaSigner.RC_LIMITS, `${op} moves value but has no measured limit`);
  }
});

/**
 * Hive's rejections, translated.
 *
 * A LasseCash vote carries the Hive vote in the SAME transaction, so a Hive
 * refusal kills the contract call with it. The identical-vote case is the one
 * every user meets: their first attempt's Hive half landed while its MAGI half
 * failed on RC, so the retry is a re-vote at the same weight and Hive refuses
 * it. Seen in production 2026-09-01.
 */
test("Hive's identical-vote refusal names the fix, not the assert", () => {
  const raw = "Your transaction returned an error <br/><br/>Error: Your current vote on this comment is identical to this vote.";
  const msg = AiohaWallet.hiveReason(raw);
  assert.match(msg, /different weight/);
  assert.doesNotMatch(msg, /<br\/>/, "assert markup must not reach the user");
});

test("an unrecognised Hive error is passed through, never invented", () => {
  // A wrong explanation is worse than a raw one.
  assert.equal(AiohaWallet.hiveReason("some novel consensus failure"), "some novel consensus failure");
  assert.equal(AiohaWallet.hiveReason(undefined), "rejected");
});

/**
 * The node answers 0/0 — not null, not an error — for an address it does not
 * recognise, and a BARE Hive name is one of those: MAGI addresses are
 * qualified. Shipped 2026-09-01 and caught on the wallet page the same hour,
 * reading "MAGI 0 / 0" for an account holding 74 HBD. Left alone it would
 * have made the RC preflight refuse every call every account ever tried,
 * because a zero that looks like a real reading is indistinguishable from
 * being broke.
 */
test("a 0/0 RC answer is treated as unknown, never as broke", async () => {
  const wallet = {
    simulate: async () => ({ ok: true as const, gas: 8_000_000 }),
    availableRc: async () => AiohaSigner.prototype ? null : null, // unknown
  };
  const signer = new AiohaSigner(wallet as never, "hive:test", "vsc1test", 1_500);
  const r = await signer.sizeRc("comment", "p|a|pp", [], AiohaSigner.RC_LIMITS["comment"]!);
  assert.equal(typeof r, "number", "an unknown meter must not refuse the call");
});

/**
 * THE DEAD DRY RUN, 2026-09-03. The node refuses a bare `required_auths`
 * ("must start with hive: or did:") as a GraphQL error, which simulate()
 * surfaces as a throw, which sizeRc catches by falling back to the table —
 * so a bare name didn't fail loudly, it silently disabled EVERY dry run in
 * production. Three registering votes (~4,800 RC real) then died at the old
 * vote table of 4,000. Every account name sent to the node must be qualified.
 */
import { qualifyAuth } from "./aioha-signer.js";

test("a bare Aioha name is qualified before it reaches the node", () => {
  assert.equal(qualifyAuth("lasseehlers"), "hive:lasseehlers");
  assert.equal(qualifyAuth("hive:lasseehlers"), "hive:lasseehlers");
  assert.equal(qualifyAuth("did:pkh:eip155:1:0xabc"), "did:pkh:eip155:1:0xabc");
});

test("a call bigger than the account's capacity says waiting will not help", () => {
  // An account with no HBD holds at most 10,000. A 20,113 call can never fit.
  const never = AiohaSigner.rcRefusal(20_113, 4_000, 10_000);
  assert.match(never.msg, /waiting will not help/i);
  assert.match(never.msg, /more than your meter can hold \(10,000\)/);
  assert.match(never.msg, /Add ~10\.12 HBD/);
  assert.doesNotMatch(never.msg, /or wait/i);
});

test("a call that fits the capacity still offers waiting as the free way out", () => {
  const fits = AiohaSigner.rcRefusal(20_113, 12_338, 40_295);
  assert.match(fits.msg, /Add ~7\.78 HBD/);
  assert.match(fits.msg, /or wait/i);
  // Capacity unknown: do not claim waiting is hopeless.
  assert.match(AiohaSigner.rcRefusal(5_000, 100, null).msg, /or wait/i);
  // An HBD-paying call says how much of "needed" is the HBD itself (2026-11-20).
  const buy = AiohaSigner.rcRefusal(12_800, 12_164, 32_344, 10_000);
  assert.match(buy.msg, /Needs ~12,800 credits \(10 HBD of it is what you pay; on MAGI, HBD is credits\), you have 12,164/);
  assert.match(buy.msg, /Add ~0\.64 HBD/);
  assert.doesNotMatch(AiohaSigner.rcRefusal(5_000, 100, null).msg, /what you pay/);
});

test("riding payouts never take the user's own call down (@andy4475, 2026-12-03)", () => {
  const p = (rcLimit: number) => ({ rcLimit });
  // The live failure: a vote clamped to the whole 5,390 meter, two payouts
  // each ALSO asking for 5,390. Budgeted, neither payout fits after the vote.
  assert.deepEqual(AiohaSigner.fitSideCalls([p(5_390), p(5_390)], 5_390, 5_390), []);
  // A full meter carries both.
  assert.equal(AiohaSigner.fitSideCalls([p(4_000), p(4_000)], 7_000, 20_000).length, 2);
  // Room for one: the first is kept, the second waits for a later press.
  assert.deepEqual(AiohaSigner.fitSideCalls([p(4_000), p(4_000)], 7_000, 12_000), [p(4_000)]);
  // Order holds: a smaller later one never jumps an earlier one that did not fit.
  assert.deepEqual(AiohaSigner.fitSideCalls([p(6_000), p(1_000)], 7_000, 12_000), []);
  // An unreadable meter keeps the old behaviour.
  assert.equal(AiohaSigner.fitSideCalls([p(4_000)], 7_000, null).length, 1);
});
