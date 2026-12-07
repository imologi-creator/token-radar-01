// Token radar: fitted value model over the sealed DefiLlama snapshot.
//
// The board ranks pre-token protocols by implied launch value. Nothing here
// names a protocol in advance: every number below is fitted from the snapshot
// itself at run time, from the 128 live-token peers that carry a market cap.
//
//   size curve  log(mcap) ~ 1 + log(TVL) + growth + log(age) + category
//               ridge regression (lambda 3), fitted on the peers.
//   launch odds P(has token | log TVL, growth, log age), logistic regression
//               fitted on all 758 protocols, then stepped down for long
//               unlaunched age (a protocol that has not launched in years is
//               less likely to launch next).
//   implied     exp(size curve) x odds, rounded to whole dollars.
//
// Validation is computed at run time too and shipped in data.js, so the
// dashboard states its own limits: held-out splits twice, a walk-forward
// split by listing date, and the odds model's AUC/Brier. No clock, no
// network, no unseeded randomness: the bootstrap uses a fixed-seed generator,
// iteration order is sorted, and two runs write identical bytes.

/** One protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** One farm step: the action, what it costs, and how long it takes. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** One row of board.json: the ranked board's row. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  model: {
    fitted_value_usd: number;
    odds: number;
    staleness: number;
    growth_pct: number;
    age_days: number | null;
    rank_lo: number;
    rank_hi: number;
    verdict: 'FARM' | 'WAIT';
    expected_value_usd: number;
    net_value_usd: number;
    net_per_hour_usd: number;
  };
  farm_steps: string[];
}

/** The dashboard's compact view of one row. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  implied_value_usd: number;
  fitted_value_usd: number;
  odds: number;
  rank_lo: number;
  rank_hi: number;
  verdict: 'FARM' | 'WAIT';
  net_per_hour_usd: number;
  expected_value_usd: number;
  farm_steps: string[];
}

/** A live-token protocol: it already trades, so the board shows the market's own value. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** A quarantined giant: named, with its TVL and the reason it is not ranked. */
export interface QuarantinedRow {
  slug: string;
  name: string;
  tvl_usd: number;
  reason: string;
}

/** Held-out validation figures for one split. */
export interface SplitScore {
  n_train: number;
  n_test: number;
  median_mult_miss: number;
  median_abs_log_err: number;
  r2: number;
}

/** Everything the dashboard renders, from the snapshot. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  model: {
    lambda: number;
    features: string[];
    coefficients: number[];
    peers: number;
    odds_weights: number[];
    odds_bias: number;
  };
  validation: {
    heldout_a: SplitScore;
    heldout_b: SplitScore;
    walk_forward: SplitScore;
    starter_median_mult_miss: number;
    odds_auc: number;
    odds_brier: number;
  };
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  quarantined: QuarantinedRow[];
  coverage: { total: number; ranked: number; live: number; quarantined: number; below_cut: number };
  assumptions: string[];
  rows: RadarRow[];
  live: LiveRow[];
  /** The live-token peers the size curve was fitted on, for the detail view's scatter. */
  peers: { tvl_usd: number; mcap_usd: number; category: string | null }[];
}

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

export const MODEL_VERSION = 'radar-2-fitted';
/** How many pre-token protocols below the watchlist floor the early radar carries. */
export const EARLY_ROWS = 158;
/** How many live-token protocols the Live token view carries, by market cap. */
export const LIVE_ROWS = 24;
/** Ridge penalty for the size curve. */
const RIDGE_LAMBDA = 3.0;
/** Bootstrap resamples for rank ranges. */
const BOOTSTRAP_B = 200;
/** Fixed seed: the bootstrap is deterministic, two runs agree byte for byte. */
const BOOTSTRAP_SEED = 20261114;
/** Quarantine floor: a pre-token protocol this big that is a CEX, wrapped, staked or bridged product is not a launch candidate. */
const GIANT_FLOOR_USD = 1_000_000_000;

const DAY_MS = 86_400_000;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** FNV-1a hash of a string: deterministic splits with no dependency on object order. */
export function hashSlug(slug: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < slug.length; i++) {
    h ^= slug.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32: a small deterministic generator for the bootstrap. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** 7-day growth clipped to the model's window, in fractions (0.12 is +12%). */
function growthFrac(p: SnapshotProtocol): number {
  const raw = finite(p.change_7d, 0);
  return Math.min(120, Math.max(-60, raw)) / 100;
}

/** Log age in days, floored at 30 days; unknown listing dates count as 365 days. */
function logAge(p: SnapshotProtocol, asOf: string): number {
  const age = ageDays(asOf, p.listed_at);
  return Math.log(Math.max(30, age ?? 365));
}

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Whole-word wrapped / staked / staking in a name. */
const WRAPPED_STAKED = /\b(wrapped|staked|staking)\b/i;

/** Names that begin with an exchange's name are that exchange's product, not a launch candidate. */
const EXCHANGE_PREFIX = /^(binance|coinbase|bybit|kraken|bitget|okx|bitfinex|gemini)\b/i;

/** Categories that mark a wrapped, staked, bridged or exchange product. */
const EXCLUDED_CATEGORIES = new Set(['CEX', 'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC']);

/** Whether a protocol is a wrapped / staked / bridged / exchange product rather than a launch candidate. */
export function isExcludedProduct(p: SnapshotProtocol): boolean {
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return true;
  if (WRAPPED_STAKED.test(p.name)) return true;
  if (EXCHANGE_PREFIX.test(p.name)) return true;
  if (VERSIONED.test(p.name)) return true;
  return false;
}

/** Whether a protocol is one the board may rank: pre-token, not an exchange product, not a versioned pool. */
export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && !isExcludedProduct(p);
}

/** Whether a protocol is quarantined: huge, pre-token, and an exchange/wrapped/staked/bridged product. Named, never silently dropped. */
export function isQuarantined(p: SnapshotProtocol): boolean {
  return isPreToken(p) && p.tvl_usd >= GIANT_FLOOR_USD && isExcludedProduct(p);
}

/** Why a protocol is quarantined, in one clause. */
function quarantineReason(p: SnapshotProtocol): string {
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return `category ${p.category}`;
  if (WRAPPED_STAKED.test(p.name)) return 'wrapped / staked product';
  if (EXCHANGE_PREFIX.test(p.name)) return 'exchange product';
  return 'versioned pool';
}

/** Solve a dense linear system by Gaussian elimination with partial pivoting. */
function solveLinear(matrix: number[][], vector: number[]): number[] {
  const n = vector.length;
  const m = matrix.map((row, i) => [...row, vector[i]!]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r]![col]!) > Math.abs(m[piv]![col]!)) piv = r;
    const tmp = m[col]!;
    m[col] = m[piv]!;
    m[piv] = tmp;
    const div = m[col]![col]!;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = m[r]![col]! / div;
      for (let c = col; c <= n; c++) m[r]![c]! -= f * m[col]![c]!;
    }
  }
  return m.map((row, i) => row[n]! / row[i]!);
}

/** Ridge regression: returns coefficients for rows of features. The penalty applies to every coefficient except the intercept. */
function ridgeFit(rows: number[][], ys: number[], lambda: number): number[] {
  const k = rows[0]!.length;
  const ata: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const aty: number[] = new Array<number>(k).fill(0);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    for (let a = 0; a < k; a++) {
      aty[a]! += row[a]! * ys[i]!;
      for (let b = 0; b < k; b++) ata[a]![b]! += row[a]! * row[b]!;
    }
  }
  for (let a = 1; a < k; a++) ata[a]![a]! += lambda;
  return solveLinear(ata, aty);
}

/** The size-curve feature names, from the peer set: base features plus the largest peer categories. */
export function sizeFeatures(snapshot: Snapshot): string[] {
  const counts = new Map<string, number>();
  for (const p of snapshot.protocols) {
    if (!isPreToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && p.category !== null) {
      counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
    }
  }
  const kept = [...counts.entries()]
    .filter(([, n]) => n >= 5)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 9)
    .map(([c]) => c);
  return ['intercept', 'log_tvl', 'growth', 'log_age', ...kept.map((c) => `cat:${c}`)];
}

/** One peer's feature row under the given feature names. */
function sizeRow(p: SnapshotProtocol, asOf: string, features: string[]): number[] {
  const row: number[] = [1, Math.log(p.tvl_usd), growthFrac(p), logAge(p, asOf)];
  for (let i = 4; i < features.length; i++) row.push(p.category === features[i]!.slice(4) ? 1 : 0);
  return row;
}

/** Fit the size curve on a peer list; returns coefficients aligned with `features`. */
function fitSizeCurve(peers: SnapshotProtocol[], asOf: string, features: string[]): number[] {
  return ridgeFit(
    peers.map((p) => sizeRow(p, asOf, features)),
    peers.map((p) => Math.log(p.mcap_usd!)),
    RIDGE_LAMBDA,
  );
}

/** The size curve's fitted log market cap for one protocol. */
function fittedLogMcap(p: SnapshotProtocol, asOf: string, features: string[], coef: number[]): number {
  const row = sizeRow(p, asOf, features);
  return row.reduce((sum, x, i) => sum + x * coef[i]!, 0);
}

/** Sigmoid, clamped so extreme logits cannot overflow. */
function sigmoid(z: number): number {
  const c = Math.max(-30, Math.min(30, z));
  return 1 / (1 + Math.exp(-c));
}

/** One protocol's launch-odds features: centred log TVL, clipped growth, centred log age. */
function oddsRow(p: SnapshotProtocol, asOf: string): number[] {
  return [Math.log(p.tvl_usd) - 20, growthFrac(p), logAge(p, asOf) - 7];
}

/** Fit the launch-odds logistic by plain gradient descent. Deterministic: fixed steps, no randomness. */
function fitOdds(items: SnapshotProtocol[], asOf: string): { weights: number[]; bias: number } {
  const rows = items.map((p) => oddsRow(p, asOf));
  const ys = items.map((p) => (isPreToken(p) ? 0 : 1));
  const weights = [0, 0, 0];
  let bias = 0;
  const n = items.length;
  for (let step = 0; step < 2000; step++) {
    const grad = [0, 0, 0];
    let gradBias = 0;
    for (let i = 0; i < n; i++) {
      const row = rows[i]!;
      const pred = sigmoid(row[0]! * weights[0]! + row[1]! * weights[1]! + row[2]! * weights[2]! + bias);
      const d = pred - ys[i]!;
      for (let j = 0; j < 3; j++) grad[j]! += d * row[j]!;
      gradBias += d;
    }
    for (let j = 0; j < 3; j++) weights[j]! -= 0.5 * (grad[j]! / n + 0.01 * weights[j]!);
    bias -= 0.5 * (gradBias / n);
  }
  return { weights, bias };
}

/** The fitted probability that a protocol with these features has a token. */
function oddsRaw(p: SnapshotProtocol, asOf: string, weights: number[], bias: number): number {
  const row = oddsRow(p, asOf);
  return sigmoid(row[0]! * weights[0]! + row[1]! * weights[1]! + row[2]! * weights[2]! + bias);
}

/** Staleness step-down: a protocol that has run for years with no token is less likely to launch next. */
export function stalenessFor(age: number | null): number {
  if (age === null) return 1;
  if (age > 1460) return 0.7;
  if (age >= 730) return 0.85;
  return 1;
}

/** Launch odds for one protocol: the fitted probability, stepped down for long-unlaunched age, capped at 0.95. */
function launchOdds(p: SnapshotProtocol, asOf: string, weights: number[], bias: number): { odds: number; staleness: number } {
  const age = ageDays(asOf, p.listed_at);
  const staleness = stalenessFor(age);
  const odds = Math.min(0.95, Math.max(0.01, oddsRaw(p, asOf, weights, bias) * staleness));
  return { odds, staleness };
}

/** The median of a list of numbers. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Score one size-curve fit on a test set: median multiplicative miss, median log error, R squared. */
function scoreSizeCurve(coef: number[], features: string[], asOf: string, test: SnapshotProtocol[]): SplitScore {
  const errs: number[] = [];
  const ys: number[] = [];
  for (const p of test) {
    const pred = fittedLogMcap(p, asOf, features, coef);
    errs.push(Math.log(p.mcap_usd!) - pred);
    ys.push(Math.log(p.mcap_usd!));
  }
  const mean = ys.reduce((a, b) => a + b, 0) / ys.length;
  const ssTot = ys.reduce((a, y) => a + (y - mean) * (y - mean), 0);
  const ssRes = errs.reduce((a, e) => a + e * e, 0);
  return {
    n_train: 0,
    n_test: test.length,
    median_mult_miss: Math.round(median(errs.map((e) => Math.abs(Math.exp(e) - 1))) * 1000) / 1000,
    median_abs_log_err: Math.round(median(errs.map((e) => Math.abs(e))) * 1000) / 1000,
    r2: Math.round((1 - ssRes / ssTot) * 1000) / 1000,
  };
}

/** The starter rule's median multiplicative miss on the peers, for the dashboard's comparison line. */
function starterMiss(peers: SnapshotProtocol[]): number {
  const errs = peers.map((p) => Math.log(p.mcap_usd!) - Math.log(Math.max(1, p.tvl_usd * 0.25 * 0.8)));
  return Math.round(median(errs.map((e) => Math.abs(Math.exp(e) - 1))) * 1000) / 1000;
}

/** AUC by rank and Brier score for the odds model on a test set. */
function scoreOdds(weights: number[], bias: number, asOf: string, test: SnapshotProtocol[]): { auc: number; brier: number } {
  const scored = test
    .map((p) => ({ pred: oddsRaw(p, asOf, weights, bias), y: isPreToken(p) ? 0 : 1 }))
    .sort((a, b) => a.pred - b.pred);
  let pos = 0;
  let rankSum = 0;
  for (let i = 0; i < scored.length; i++) {
    if (scored[i]!.y === 1) {
      pos++;
      rankSum += i + 1;
    }
  }
  const neg = scored.length - pos;
  const auc = pos > 0 && neg > 0 ? (rankSum - (pos * (pos + 1)) / 2) / (pos * neg) : 0.5;
  const brier = scored.reduce((a, s) => a + (s.pred - s.y) * (s.pred - s.y), 0) / scored.length;
  return { auc: Math.round(auc * 1000) / 1000, brier: Math.round(brier * 10000) / 10000 };
}

/** How much capital one farm position needs, from the protocol's own TVL. */
function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

/** How long to hold, from the protocol's age: younger protocols get a longer qualifying window. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

/** The first chain a protocol names, or a neutral phrase. */
function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** The category's one action, in words a farmer can follow. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Lend $${capital} of USDC on ${name} (${chain}) and leave the loan open.`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm')) return `Add $${capital} of liquidity to the main pool of ${name} on ${chain} and leave it in place.`;
  if (c.includes('bridge')) return `Bridge $${capital} of USDC to ${chain} through ${name} and put the bridged funds to work in its app.`;
  if (c.includes('staking') || c.includes('restak')) return `Stake $${capital} through ${name} and keep the staking receipt in the same wallet.`;
  if (c.includes('perpetual') || c.includes('derivative')) return `Post $${capital} of USDC as margin on ${name} and open one small hedged position.`;
  if (c.includes('prediction')) return `Back one market with $${capital} on ${name} and let the position settle.`;
  if (c.includes('curator') || c.includes('allocator')) return `Deposit $${capital} into a ${name} vault on ${chain} and hold the shares.`;
  if (c.includes('stable')) return `Mint or hold $${capital} of the stable asset through ${name} on ${chain}.`;
  if (c.includes('rwa')) return `Mint $${capital} of the yield asset ${name} issues on ${chain} and hold it.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy active.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and leave the position open.`;
}

/** Farm economics for one row: expected value, net value and net per hour under the stated assumptions. */
export function farmEconomics(p: SnapshotProtocol, implied: number, asOf: string): {
  capital: number;
  holdDays: number;
  expected: number;
  net: number;
  netPerHour: number;
} {
  const capital = capitalFor(p);
  const hold = holdDaysFor(ageDays(asOf, p.listed_at));
  const weeks = Math.ceil(hold / 7);
  const gas = (capital >= 150 ? 8 : 4) + 2 * weeks;
  const pool = 0.001 * p.tvl_usd;
  const expected = 0.05 * implied * (capital / (capital + pool));
  const net = expected - gas;
  const hours = 0.5 + (10 / 60) * weeks;
  const netPerHour = net / hours;
  return { capital, holdDays: hold, expected, net, netPerHour };
}

/** The verdict: farm only when the plan pays in money and per hour and the launch is likely enough to happen. */
export function verdictFor(econ: { net: number; netPerHour: number }, odds: number): 'FARM' | 'WAIT' {
  return econ.net > 25 && econ.netPerHour > 15 && odds >= 0.45 ? 'FARM' : 'WAIT';
}

/** A step as one string: its action, then its cost and time, within the gate's 20..600 characters. */
export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Keep the position open and check the protocol's own page.`;
  return s;
}

/** A protocol's farm plan: six steps, each an action with a cost and a time. */
export function farmSteps(p: SnapshotProtocol, implied: number, asOf: string, verdict: 'FARM' | 'WAIT'): FarmStep[] {
  const chain = chainOf(p);
  const econ = farmEconomics(p, implied, asOf);
  const action = actionFor(p, econ.capital, chain);
  const exitRule =
    verdict === 'FARM'
      ? `Unwind after the snapshot if no points accrue for two weeks.`
      : `Do not deploy yet; revisit if TVL rises 20% in 30 days or a token is announced.`;
  return [
    {
      text: `Open a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.`,
      cost: 'under $3 of gas for the first transaction',
      time: '5 minutes',
    },
    {
      text: action,
      cost: `$${econ.capital} of capital and about $${econ.capital >= 150 ? 8 : 4} of gas`,
      time: '15 minutes to set up',
    },
    {
      text: `Do one qualifying action each week, such as a deposit, a borrow, a swap or a vote.`,
      cost: 'about $2 of gas a week',
      time: '10 minutes a week',
    },
    {
      text: `Hold the position for at least ${econ.holdDays} days so the activity is counted in more than one snapshot.`,
      cost: `the $${econ.capital} stays in the position`,
      time: `${econ.holdDays} days`,
    },
    {
      text: `Before you withdraw, open the protocol's own points or rewards page from its own site and claim only from the link it publishes.`,
      cost: 'no fee to check, and never pay to claim',
      time: '10 minutes',
    },
    {
      text: `Write the wallet, the dates and every transaction in a farm log. ${exitRule}`,
      cost: 'nothing but the log',
      time: '5 minutes',
    },
  ];
}

/** The live-token protocols, by market cap, for the dashboard's Live token view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}

/** The protocols the board ranks, strongest first, with ranks 1..n, plus the dashboard data. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const asOf = snapshot.as_of;
  const peers = snapshot.protocols.filter((p) => !isPreToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0);
  const features = sizeFeatures(snapshot);
  const coef = fitSizeCurve(peers, asOf, features);
  const odds = fitOdds(snapshot.protocols, asOf);

  /** Fitted value and launch odds for one protocol under the full fit. */
  const score = (p: SnapshotProtocol): { fitted: number; odds: number; staleness: number; implied: number } => {
    const fitted = Math.exp(fittedLogMcap(p, asOf, features, coef));
    const { odds: o, staleness } = launchOdds(p, asOf, odds.weights, odds.bias);
    const implied = Math.max(1, Math.round(fitted * o));
    return { fitted, odds: o, staleness, implied };
  };

  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const quarantined: QuarantinedRow[] = snapshot.protocols
    .filter(isQuarantined)
    .sort((a, b) => b.tvl_usd - a.tvl_usd)
    .map((p) => ({ slug: p.slug, name: p.name, tvl_usd: p.tvl_usd, reason: quarantineReason(p) }));

  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = bySlug.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p) && p.tvl_usd < snapshot.floor_usd)
    .map((p) => ({ p, implied: score(p).implied }))
    .sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : 1))
    .slice(0, EARLY_ROWS);
  for (const e of early) chosen.set(e.p.slug, e.p);

  const scored = [...chosen.values()]
    .map((p) => ({ p, ...score(p) }))
    .sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : 1));

  // Bootstrap rank ranges: refit the size curve on resampled peers 200 times
  // with a fixed seed, and take the 10th / 90th percentile rank of each row.
  const rankSamples = new Map<string, number[]>();
  for (const s of scored) rankSamples.set(s.p.slug, []);
  const rng = mulberry32(BOOTSTRAP_SEED);
  for (let b = 0; b < BOOTSTRAP_B; b++) {
    const resampled: SnapshotProtocol[] = [];
    for (let i = 0; i < peers.length; i++) resampled.push(peers[Math.floor(rng() * peers.length)]!);
    const bootCoef = fitSizeCurve(resampled, asOf, features);
    const boot = scored
      .map((s) => {
        const fitted = Math.exp(fittedLogMcap(s.p, asOf, features, bootCoef));
        return { slug: s.p.slug, implied: Math.max(1, Math.round(fitted * s.odds)) };
      })
      .sort((a, b2) => b2.implied - a.implied || (a.slug < b2.slug ? -1 : 1));
    boot.forEach((row, i) => rankSamples.get(row.slug)!.push(i + 1));
  }
  const rankRange = (slug: string): { lo: number; hi: number } => {
    const ranks = [...rankSamples.get(slug)!].sort((a, b) => a - b);
    return { lo: ranks[Math.floor(0.1 * (ranks.length - 1))]!, hi: ranks[Math.floor(0.9 * (ranks.length - 1))]! };
  };

  const board: BoardRow[] = scored.map((s, i) => {
    const econ = farmEconomics(s.p, s.implied, asOf);
    const verdict = verdictFor(econ, s.odds);
    const range = rankRange(s.p.slug);
    const age = ageDays(asOf, s.p.listed_at);
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      mcap_usd: s.p.mcap_usd,
      listed_at: s.p.listed_at,
      gecko_id: s.p.gecko_id,
      symbol: s.p.symbol,
      token_status: 'pre-token',
      age_days: age,
      implied_value_usd: s.implied,
      model: {
        fitted_value_usd: Math.max(1, Math.round(s.fitted)),
        odds: Math.round(s.odds * 1000) / 1000,
        staleness: s.staleness,
        growth_pct: Math.min(120, Math.max(-60, finite(s.p.change_7d, 0))),
        age_days: age,
        rank_lo: range.lo,
        rank_hi: range.hi,
        verdict,
        expected_value_usd: Math.round(econ.expected * 100) / 100,
        net_value_usd: Math.round(econ.net * 100) / 100,
        net_per_hour_usd: Math.round(econ.netPerHour * 100) / 100,
      },
      farm_steps: farmSteps(s.p, s.implied, asOf, verdict).map(stepText),
    };
  });

  // Validation, computed from the same snapshot at run time.
  const even = peers.filter((p) => hashSlug(p.slug) % 2 === 0);
  const odd = peers.filter((p) => hashSlug(p.slug) % 2 === 1);
  const heldoutA = scoreSizeCurve(fitSizeCurve(even, asOf, features), features, asOf, odd);
  heldoutA.n_train = even.length;
  const heldoutB = scoreSizeCurve(fitSizeCurve(odd, asOf, features), features, asOf, even);
  heldoutB.n_train = odd.length;
  const dated = peers.filter((p) => p.listed_at !== null);
  const wfTrain = dated.filter((p) => p.listed_at! < '2024-01-01');
  const wfTest = dated.filter((p) => p.listed_at! >= '2024-01-01');
  const walkForward = scoreSizeCurve(fitSizeCurve(wfTrain, asOf, features), features, asOf, wfTest);
  walkForward.n_train = wfTrain.length;
  // The odds model is scored on all protocols (pre-token and live), not on the
  // peers alone: the peers all carry a token, so they cannot score a classifier.
  const oddsTest = snapshot.protocols.filter((p) => hashSlug(p.slug) % 2 === 1);
  const oddsScore = scoreOdds(odds.weights, odds.bias, asOf, oddsTest);

  const preCount = snapshot.protocols.filter(isPreToken).length;
  const liveCount = snapshot.protocols.length - preCount;
  const earlyCount = board.filter((r) => !snapshot.watchlist.includes(r.slug)).length;

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    model: {
      lambda: RIDGE_LAMBDA,
      features,
      coefficients: coef.map((c) => Math.round(c * 10000) / 10000),
      peers: peers.length,
      odds_weights: odds.weights.map((w) => Math.round(w * 10000) / 10000),
      odds_bias: Math.round(odds.bias * 10000) / 10000,
    },
    validation: {
      heldout_a: heldoutA,
      heldout_b: heldoutB,
      walk_forward: walkForward,
      starter_median_mult_miss: starterMiss(peers),
      odds_auc: oddsScore.auc,
      odds_brier: oddsScore.brier,
    },
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: earlyCount,
    live_size: liveRows(snapshot).length,
    quarantined,
    coverage: {
      total: snapshot.protocols.length,
      ranked: board.length,
      live: liveCount,
      quarantined: quarantined.length,
      below_cut: preCount - board.length - quarantined.length,
    },
    assumptions: [
      'Farmers receive 5% of a launch\u2019s implied value, shared pro-rata over a farmer pool equal to 0.1% of the protocol\u2019s TVL.',
      'Gas is $4 to set up a position under $150 of capital ($8 above), plus $2 a week; setup takes 30 minutes and each weekly action 10 minutes.',
      'Launch odds are the fitted probability a protocol with this size and growth has a token, stepped down 15% after 2 unlaunched years and 30% after 4.',
      'Walk-forward validation fails (R\u00B2 near zero): the size curve describes the peers, it does not forecast which protocol launches next.',
    ],
    rows: board.map((r) => ({
      rank: r.rank,
      slug: r.slug,
      name: r.name,
      category: r.category,
      chains: r.chains,
      tvl_usd: r.tvl_usd,
      change_7d: r.change_7d,
      age_days: r.age_days,
      implied_value_usd: r.implied_value_usd,
      fitted_value_usd: r.model.fitted_value_usd,
      odds: r.model.odds,
      rank_lo: r.model.rank_lo,
      rank_hi: r.model.rank_hi,
      verdict: r.model.verdict,
      net_per_hour_usd: r.model.net_per_hour_usd,
      expected_value_usd: r.model.expected_value_usd,
      farm_steps: r.farm_steps,
    })),
    live: liveRows(snapshot),
    peers: peers.map((p) => ({ tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd!, category: p.category })),
  };
  return { board, radar };
}
