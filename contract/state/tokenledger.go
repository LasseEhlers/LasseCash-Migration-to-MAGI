package state

import "github.com/lassecash/engine"

// LASSECASH's ledger, when it lives in a standard MAGI `magi_token`.
//
// WHY: a balance in our own format is invisible to every tool MAGI has —
// their indexer, their wallets, their DEX. In their standard format all three
// see it for free, and BTC -> LASSECASH becomes possible inside Altera.
// TibFox's point, 2026-09-06, and he was right. See docs/TOKEN-LEDGER-PLAN.md.
//
// WHAT DOES NOT CHANGE: everything else. Mints, L-Shares, Proof-of-Brain, the
// pool with its 0% fee and loyalty curve, thresholds, the claim tree. Only
// where the number is stored moves.
//
// THE INJECTION POINT IS THE STORE, deliberately. `credit`/`debit` are called
// from deep inside accrual and payout paths that have no business knowing
// about token contracts, and threading a parameter through all of them would
// touch code the economics live in. A Store that ALSO speaks Tokens carries
// it instead — so the call sites are unchanged, `MemStore` keeps exercising
// the legacy path, and `MemTokenStore` exercises the new one.
//
// state/ still never imports sdk: the real implementation is injected from
// app/, exactly like Assets does for HBD.

// Tokens is the external magi_token that holds LASSECASH.
//
// The CORE owns this token, so it is the only thing that can mint, and after
// the key burn no human can. Its `maxSupply` is the 51M hardcap, which makes
// the cap enforced twice and independently: by our emission code, and by the
// token refusing to exceed it even if we asked.
type Tokens interface {
	// TokenBalance reads an account's balance straight out of the token's
	// state. Measured at 17 RC on the devnet — CHEAPER than a local write
	// (97), because a read is not weighted 19x the way a write is.
	TokenBalance(account string) engine.Amount
	// TokenMint creates tokens into the CORE's own balance. The standard
	// credits the owner, never an address, so paying a user is mint-to-self
	// (in bulk, rarely) plus a transfer.
	TokenMint(amount engine.Amount) bool
	// TokenTransfer sends from the core to an account. ~301 RC.
	TokenTransfer(to string, amount engine.Amount) bool
	// TokenTransferFrom pulls from an account into the core, spending the
	// allowance the user granted in the same signed transaction.
	TokenTransferFrom(from string, amount engine.Amount) bool
	// TokenSupply is the token's total issuance, read straight from its
	// state. The invariant `TokenSupply() == sup_migrated + sup_emitted` is
	// the one ReconcileFloat exists to restore, and the one a reconciliation
	// should check against the live chain before anything is frozen.
	TokenSupply() engine.Amount
	// TokenSelf is the core's own address as the token sees it,
	// `contract:vsc1...`.
	TokenSelf() string
}

// TokenStore is a Store whose LASSECASH lives in a magi_token.
//
// A plain Store keeps the legacy `bal_` ledger. That is not a permanent
// fallback — it is what makes the migration safe, because both shapes are
// live at once while the rows move across.
type TokenStore interface {
	Store
	Tokens
}

// tokensOf returns the token ledger if this Store has one.
func tokensOf(s Store) (Tokens, bool) {
	t, has := s.(TokenStore)
	return t, has
}

// DecodeTokenAmount reads a magi_token balance: big-endian unsigned bytes,
// exactly as the standard writes them (`bigIntToBytes` -> `big.Int.Bytes()`).
//
// Refuses anything that would not fit an engine.Amount rather than wrapping:
// the 51M cap is 5.1e15 base units against int64's 9.2e18, so a value too
// large to fit is corruption or a token we should not be reading, and
// silently truncating it would invent money.
func DecodeTokenAmount(raw string) (engine.Amount, bool) {
	if raw == "" {
		return 0, true // absent reads as zero, the empty-vs-nil rule
	}
	if len(raw) > 8 {
		return 0, false
	}
	var n int64
	for i := 0; i < len(raw); i++ {
		if n > (1<<62)/256 {
			return 0, false
		}
		n = n<<8 | int64(raw[i])
	}
	if n < 0 {
		return 0, false
	}
	return engine.Amount(n), true
}

// EncodeTokenAmount writes the standard's big-endian unsigned form. Zero is a
// single zero byte, matching `bigIntToBytes`.
func EncodeTokenAmount(a engine.Amount) string {
	if a <= 0 {
		return "\x00"
	}
	var buf [8]byte
	n := uint64(a)
	i := 8
	for n > 0 {
		i--
		buf[i] = byte(n)
		n >>= 8
	}
	return string(buf[i:])
}

// --- the migration --------------------------------------------------------

// ensureMigrated moves one account's legacy `bal_` row into the token, once.
//
// SELF-MARKING, and that is the whole safety of the migration: a deleted key
// reads as empty, i.e. absent, so "has a non-zero bal_" MEANS "not yet
// migrated". There is no flag to get wrong and no double-count possible. An
// account that transacts while the owner's sweep is still running migrates
// itself first, then the action proceeds against the token.
//
// Runs at the top of every credit and debit. After the sweep finishes it is
// one cheap read that finds nothing.
func ensureMigrated(s Store, t Tokens, account string) bool {
	legacy := getAmount(s, balKey(account))
	if legacy <= 0 {
		return true
	}
	// MINT ONLY WHAT IS NOT ALREADY BACKED (fixed 2026-12). The row's value
	// is part of the books (sup_migrated + sup_emitted); if the token's supply
	// already covers the books — as it has since reconcile_float on 4 Oct
	// 2026 — the backing sits in the core's float and is simply handed over.
	// Minting it again (the old behaviour) put the same value into supply
	// twice: 12 legacy rows, 225,158 LASSECASH, found by the hourly audit on
	// 9 Oct. Before the float was reconciled the shortfall covers the row and
	// this mints exactly as before. Never mints more than the books lack, so
	// it can never push supply above the books.
	books, okAdd := getAmount(s, keyMigrated).Add(getAmount(s, keyEmitted))
	if !okAdd {
		return false
	}
	if supply := t.TokenSupply(); supply < books {
		mint := books - supply
		if mint > legacy {
			mint = legacy
		}
		// The standard's mint credits the owner (the core) only.
		if !t.TokenMint(mint) {
			return false
		}
	}
	if !t.TokenTransfer(account, legacy) {
		return false
	}
	s.Delete(balKey(account))
	return true
}

// MigrateLedger moves a batch of accounts' balances into the token.
//
// Owner-only at the entrypoint. ATOMIC per batch and IDEMPOTENT: an account
// already migrated has no `bal_` row and is skipped, so a resend after a
// crash is safe — the same discipline `CreditMigrationBatch` was rehearsed
// with in August, and for the same reason: an operator's progress file must
// never be the last line of defence.
func MigrateLedger(s Store, accounts []string) Result {
	t, has := tokensOf(s)
	if !has {
		return fail("no token ledger configured")
	}
	moved := 0
	for _, a := range accounts {
		if a == "" {
			continue
		}
		if getAmount(s, balKey(a)) <= 0 {
			continue
		}
		if !ensureMigrated(s, t, a) {
			return fail("migration failed for " + a)
		}
		moved++
	}
	return ok("migrated " + encU64(uint64(moved)))
}

// --- supply ---------------------------------------------------------------

// mintSupply raises a supply counter AND mints the same amount into the core.
//
// THE INVARIANT THIS EXISTS FOR: the token's totalSupply must always equal
// `sup_migrated + sup_emitted`. Every place supply grows goes through here, so
// the two can never drift — not by a rounding error, not by a missed call
// site. The token's own `maxSupply` (51M) is the backstop underneath it, which
// makes the hardcap enforced twice and independently.
//
// The core mints to ITSELF. `credit` then hands tokens out of that float; it
// never mints, so a credit can only ever move money that already exists.
func mintSupply(s Store, key string, delta engine.Amount) bool {
	if delta < 0 {
		return false
	}
	if delta == 0 {
		return true
	}
	cur := getAmount(s, key)
	next, okAdd := cur.Add(delta)
	if !okAdd {
		return false
	}
	if t, has := tokensOf(s); has {
		if !t.TokenMint(delta) {
			return false
		}
	}
	setAmount(s, key, next)
	return true
}

// --- test double ----------------------------------------------------------

// MemTokenStore is a MemStore whose LASSECASH lives in an in-memory token.
//
// Deliberately as awkward as the real thing: mint credits the CORE, transfers
// move between real balances, and transferFrom refuses an overdraw. A test
// double kinder than production is a way of not finding out.
type MemTokenStore struct {
	*MemStore
	Bal  map[string]engine.Amount
	Sup  engine.Amount
	Self string
	Fail bool
}

func NewMemTokenStore() *MemTokenStore {
	return &MemTokenStore{
		MemStore: NewMemStore(),
		Bal:      map[string]engine.Amount{},
		Self:     "contract:vsc1test",
	}
}

func (m *MemTokenStore) TokenSelf() string { return m.Self }

func (m *MemTokenStore) TokenBalance(account string) engine.Amount { return m.Bal[account] }

func (m *MemTokenStore) TokenSupply() engine.Amount { return m.Sup }

func (m *MemTokenStore) TokenMint(amount engine.Amount) bool {
	if m.Fail || amount <= 0 {
		return false
	}
	m.Bal[m.Self] += amount
	m.Sup += amount
	return true
}

func (m *MemTokenStore) TokenTransfer(to string, amount engine.Amount) bool {
	if m.Fail || amount <= 0 || to == "" || m.Bal[m.Self] < amount {
		return false
	}
	m.Bal[m.Self] -= amount
	m.Bal[to] += amount
	return true
}

func (m *MemTokenStore) TokenTransferFrom(from string, amount engine.Amount) bool {
	if m.Fail || amount <= 0 || from == "" || m.Bal[from] < amount {
		return false
	}
	m.Bal[from] -= amount
	m.Bal[m.Self] += amount
	return true
}

// --- reconciliation -------------------------------------------------------

// ReconcileFloat mints the backing the token ledger never received.
//
// ⚠️ WHY THIS EXISTS, AND WHY IT IS A ONE-OFF. When the token ledger was
// adopted on 8 September 2026, `MigrateLedger` moved every account's legacy
// `bal_` row across. Everything the CONTRACT held had no `bal_` row — mint
// principals live in mint records, pool balances in `pool_*`, the AMM's
// LASSECASH in `amm_lc` — so nothing minted their backing. The counters were
// already correct; only the tokens were missing.
//
// Found on 2 October, the first morning a day-30 migration mint could be
// claimed: the books owed 9,189,552 and the token held 166,665, so `credit`
// refused — correctly, loudly, three weeks after the leak was created.
//
// WHAT IT DOES: brings the token's supply up to what the books already say,
// into the core's own float, where `credit` hands it out. Nothing else. The
// supply counters are NOT touched, because they were never wrong.
//
// WHY IT CANNOT INVENT MONEY:
//   - It mints the DIFFERENCE and never a figure anyone passes in.
//   - If the token is already at or above the books it mints nothing, so
//     running it twice is a no-op. Idempotent by arithmetic, not by a flag.
//   - The token's own `maxSupply` is the 51M hardcap and refuses to be
//     exceeded even if this asked, which is the second, independent check.
//
// Owner-only at the entrypoint: it mints, so it must never be permissionless.
func ReconcileFloat(s Store) Result {
	t, has := tokensOf(s)
	if !has {
		return fail("no token ledger configured")
	}
	books, okAdd := getAmount(s, keyMigrated).Add(getAmount(s, keyEmitted))
	if !okAdd {
		return fail("supply counters overflow")
	}
	supply := t.TokenSupply()
	if supply >= books {
		return ok("already backed")
	}
	need := books - supply
	if !t.TokenMint(need) {
		return fail("mint failed")
	}
	return ok("minted " + encU64(uint64(need)) + " of backing")
}
