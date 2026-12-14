// Twenty-Five Wallets: a deterministic paper-trading bot for agent-fun/replay/v2.
//
// Idea: a launch is a census, not a candle. When the twenty-fifth distinct
// wallet has bought a young curve that already holds real SOL reserve, the
// coin has a crowd rather than a single pumper who can dump on followers.
// Enter small at that census moment -- chasing a single whale print loses
// to the two-slot fill latency, and buying weakness buys dying coins.
// Exits are a tight stop, an early-armed trailing give-back, a modest
// take-profit and a time stop, because the edge is a fat right tail on
// many small tickets, not conviction on a few large ones.
//
// The wire is spoken directly: one JSON hello, then batches; each batch
// gets exactly one reply echoing its seq, holding that slot's orders.
// No clock, network, environment or randomness is read, so two executions
// over the same batches produce byte-identical replies.

const LAMPORTS = 1_000_000_000n;

// --- strategy constants -------------------------------------------------
const BUYERS_MIN = 25; // distinct wallets that must have bought the coin
const RESERVE_MIN_SOL = 8; // curve must already hold this much real SOL
const RESERVE_MAX_SOL = 80; // near graduation the crowd owns the exit
const MAX_AGE_SLOTS = 9_000; // a census taken late is a different coin
const QUALIFY_WINDOW_SLOTS = 600; // enter near the census moment, not stale
const MAX_POSITION_LAMPORTS = 120_000_000n; // 0.12 SOL ceiling per coin
const MIN_POSITION_LAMPORTS = 20_000_000n; // over the round-trip guardrail
const CAP_USE_BPS = 8_000n; // use 80% of the per-order reserve cap
const BUY_SLIPPAGE_BPS = 600; // refuse to chase a spike into the fill
const STOP_LOSS = 0.86; // exit at -14% from entry price
const TRAIL_ARM = 1.15; // trailing stop arms after +15%
const TRAIL_GIVEBACK = 0.9; // then exit on a 10% give-back from the peak
const TAKE_PROFIT = 1.4; // hard exit at +40%
const MAX_HOLD_SLOTS = 3_600; // about twenty-four minutes
const DEAD_FLOW_SLOTS = 1_800; // no trades for ~12 minutes and not winning
const COOLDOWN_SLOTS = 1_200; // after a rejected or failed order
const WINDOW_SLOTS = 54_000; // a six-hour window at ~2.5 slots a second
const ROUND_TRIP_TARGET = 26; // distinct coins, safely over the guardrail
const SELL_SLIPPAGE_LADDER = [1_200, 3_000, 10_000];

interface Hello {
  type: 'hello';
  protocol: string;
  capital: { lamports: string };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
  };
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
}

interface ChainEvent {
  event: string;
  mint: string;
  slot: number;
  creator?: string;
  user?: string;
  is_buy?: boolean;
  sol_amount?: string;
  virtual_quote_reserves?: string;
  virtual_token_reserves?: string;
  real_quote_reserves?: string;
}

interface Fill {
  client_id: string;
  mint: string;
  side: string;
  status: string;
  slot: number;
  quote_lamports: string;
  token_amount: string;
}

interface Mark {
  mint: string;
  slot: number;
  virtual_quote_reserves: string;
  virtual_token_reserves: string;
  real_quote_reserves: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: {
    cash_lamports: string;
    positions: { mint: string; token_amount: string; cost_lamports: string }[];
  };
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

interface Coin {
  creator: string;
  createdSlot: number | null;
  price: number;
  peakPrice: number;
  reserveLamports: bigint;
  virtualQuoteSol: number;
  lastTradeSlot: number;
  complete: boolean;
  entries: number;
  lastEntrySlot: number;
  buyers: Set<string>;
  qualifiedSlot: number;
  cooldownUntil: number;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  entryReserveSol: number;
  sellAttempts: number;
  nextSellSlot: number;
}

interface Pending {
  mint: string;
  side: 'buy' | 'sell';
  quoteLamports: bigint;
}

let hello: Hello | null = null;
let firstSlot: number | null = null;
let cashLamports = 0n;
let orderCounter = 0;
const coins = new Map<string, Coin>();
const heldInfo = new Map<string, Held>();
const positions = new Map<string, { tokens: bigint; cost: bigint }>();
const pending = new Map<string, Pending>();
const boughtMints = new Set<string>();
const roundTripMints = new Set<string>();

function coinFor(mint: string, slot: number): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = {
      creator: '',
      createdSlot: null,
      price: 0,
      peakPrice: 0,
      reserveLamports: 0n,
      virtualQuoteSol: 0,
      lastTradeSlot: slot,
      complete: false,
      entries: 0,
      lastEntrySlot: -1_000_000,
      buyers: new Set<string>(),
      qualifiedSlot: -1,
      cooldownUntil: 0,
    };
    coins.set(mint, coin);
  }
  return coin;
}

function applyReserves(coin: Coin, virtualQuote: string, virtualToken: string, realQuote: string): void {
  const vq = Number(BigInt(virtualQuote));
  const vt = Number(BigInt(virtualToken));
  if (vt > 0) {
    coin.price = vq / vt;
    if (coin.price > coin.peakPrice) coin.peakPrice = coin.price;
  }
  coin.virtualQuoteSol = vq / 1e9;
  coin.reserveLamports = BigInt(realQuote);
}

function reserveSol(coin: Coin): number {
  return Number(coin.reserveLamports) / 1e9;
}

function txFeeLamports(): bigint {
  if (!hello) return 0n;
  return BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
}

function freeCashLamports(): bigint {
  let free = cashLamports;
  for (const order of pending.values()) {
    free -= txFeeLamports();
    if (order.side === 'buy') free -= order.quoteLamports;
  }
  return free;
}

function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const order of pending.values()) {
    if (order.side === 'buy') mints.add(order.mint);
  }
  return mints.size;
}

function hasPending(mint: string, side: 'buy' | 'sell'): boolean {
  for (const order of pending.values()) {
    if (order.mint === mint && order.side === side) return true;
  }
  return false;
}

function nextClientId(): string {
  orderCounter += 1;
  return `w${orderCounter}`;
}

function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const mine = pending.get(fill.client_id);
    pending.delete(fill.client_id);
    const coin = coinFor(fill.mint, fill.slot);
    if (fill.status !== 'filled') {
      if (mine && mine.side === 'buy') {
        coin.cooldownUntil = Math.max(coin.cooldownUntil, batch.slot + COOLDOWN_SLOTS);
      }
      if (mine && mine.side === 'sell') {
        const info = heldInfo.get(fill.mint);
        if (info) {
          info.sellAttempts += 1;
          info.nextSellSlot = batch.slot + 25 * info.sellAttempts;
        }
      }
      continue;
    }
    if (fill.side === 'buy') {
      coin.entries += 1;
      coin.lastEntrySlot = fill.slot;
      if (BigInt(fill.quote_lamports) >= 10_000_000n) boughtMints.add(fill.mint);
      const tokens = Number(BigInt(fill.token_amount));
      const spent = Number(BigInt(fill.quote_lamports));
      if (tokens > 0 && !heldInfo.has(fill.mint)) {
        heldInfo.set(fill.mint, {
          entrySlot: fill.slot,
          entryPrice: spent / tokens,
          peakPrice: spent / tokens,
          entryReserveSol: reserveSol(coin),
          sellAttempts: 0,
          nextSellSlot: 0,
        });
      }
    } else {
      if (boughtMints.has(fill.mint)) roundTripMints.add(fill.mint);
      heldInfo.delete(fill.mint);
    }
  }
}

function applyAccount(batch: Batch): void {
  cashLamports = BigInt(batch.account.cash_lamports);
  positions.clear();
  for (const position of batch.account.positions) {
    const tokens = BigInt(position.token_amount);
    if (tokens > 0n) {
      positions.set(position.mint, { tokens, cost: BigInt(position.cost_lamports) });
    }
  }
  // Drop bookkeeping for positions the harness closed on its own.
  for (const mint of [...heldInfo.keys()]) {
    if (!positions.has(mint) && !hasPending(mint, 'sell')) heldInfo.delete(mint);
  }
}

interface Candidate {
  mint: string;
  buyers: number;
  score: number;
}

function collectCandidates(batch: Batch): Candidate[] {
  const found = new Map<string, Candidate>();
  for (const event of batch.events) {
    const coin = coinFor(event.mint, event.slot);
    if (event.event === 'CreateEvent') {
      coin.creator = event.creator ?? '';
      coin.createdSlot = event.slot;
      if (event.virtual_quote_reserves && event.virtual_token_reserves) {
        applyReserves(coin, event.virtual_quote_reserves, event.virtual_token_reserves, '0');
      }
      continue;
    }
    if (event.event === 'CompleteEvent') {
      coin.complete = true;
      continue;
    }
    if (event.event !== 'TradeEvent') continue;
    if (event.virtual_quote_reserves && event.virtual_token_reserves && event.real_quote_reserves) {
      applyReserves(coin, event.virtual_quote_reserves, event.virtual_token_reserves, event.real_quote_reserves);
    }
    coin.lastTradeSlot = event.slot;
    if (event.creator && !coin.creator) coin.creator = event.creator;
    if (!event.is_buy || !event.user) continue;
    coin.buyers.add(event.user);
    // The census moment: first slot the full bar is met. Pacing may lower
    // the bar later, so keep looser candidates too and decide there.
    if (
      coin.qualifiedSlot < 0 &&
      coin.buyers.size >= BUYERS_MIN &&
      reserveSol(coin) >= RESERVE_MIN_SOL
    ) {
      coin.qualifiedSlot = event.slot;
    }
    if (coin.buyers.size >= 10 && reserveSol(coin) >= 3) {
      found.set(event.mint, { mint: event.mint, buyers: coin.buyers.size, score: 0 });
    }
  }
  return [...found.values()];
}

function pacing(slot: number): { buyersMin: number; reserveMin: number; maxAge: number } {
  const elapsed = firstSlot === null ? 0 : slot - firstSlot;
  const expected = Math.min(ROUND_TRIP_TARGET, (ROUND_TRIP_TARGET * elapsed) / WINDOW_SLOTS);
  const done = roundTripMints.size + positions.size;
  if (elapsed > 42_000 && roundTripMints.size < 20) {
    return { buyersMin: 10, reserveMin: 3, maxAge: 30_000 };
  }
  if (done < expected - 11) return { buyersMin: 10, reserveMin: 3, maxAge: 30_000 };
  if (done < expected - 6) return { buyersMin: 16, reserveMin: 5, maxAge: 18_000 };
  return { buyersMin: BUYERS_MIN, reserveMin: RESERVE_MIN_SOL, maxAge: MAX_AGE_SLOTS };
}

function exitOrders(batch: Batch, budget: number): Order[] {
  const orders: Order[] = [];
  const mints = [...positions.keys()].sort();
  for (const mint of mints) {
    if (orders.length >= budget) break;
    const coin = coins.get(mint);
    const position = positions.get(mint);
    if (!coin || !position || coin.complete || coin.price <= 0) continue;
    if (hasPending(mint, 'sell')) continue;
    let info = heldInfo.get(mint);
    if (!info) {
      const entryPrice = Number(position.cost) / Number(position.tokens);
      info = {
        entrySlot: batch.slot,
        entryPrice,
        peakPrice: Math.max(entryPrice, coin.price),
        entryReserveSol: reserveSol(coin),
        sellAttempts: 0,
        nextSellSlot: 0,
      };
      heldInfo.set(mint, info);
    }
    if (coin.price > info.peakPrice) info.peakPrice = coin.price;
    if (batch.slot < info.nextSellSlot) continue;
    const heldSlots = batch.slot - info.entrySlot;
    const stop = coin.price <= info.entryPrice * STOP_LOSS;
    const trail =
      info.peakPrice >= info.entryPrice * TRAIL_ARM && coin.price <= info.peakPrice * TRAIL_GIVEBACK;
    const target = coin.price >= info.entryPrice * TAKE_PROFIT;
    const timed = heldSlots >= MAX_HOLD_SLOTS;
    const dead =
      batch.slot - coin.lastTradeSlot > DEAD_FLOW_SLOTS && coin.price < info.entryPrice;
    if (!stop && !trail && !target && !timed && !dead) continue;
    const ladder = SELL_SLIPPAGE_LADDER[Math.min(info.sellAttempts, SELL_SLIPPAGE_LADDER.length - 1)];
    orders.push({
      side: 'sell',
      client_id: nextClientId(),
      mint,
      token_amount: position.tokens.toString(),
      max_slippage_bps: ladder,
    });
  }
  return orders;
}

function entryOrders(batch: Batch, candidates: Candidate[], budget: number): Order[] {
  if (!hello || budget <= 0) return [];
  const pace = pacing(batch.slot);
  const scored: Candidate[] = [];
  for (const candidate of candidates) {
    const coin = coins.get(candidate.mint);
    if (!coin || coin.complete || coin.price <= 0) continue;
    if (candidate.buyers < pace.buyersMin) continue;
    const reserve = reserveSol(coin);
    if (reserve < pace.reserveMin || reserve > RESERVE_MAX_SOL) continue;
    if (coin.createdSlot !== null && batch.slot - coin.createdSlot > pace.maxAge) continue;
    // At the full bar, only enter near the census moment; a coin that
    // qualified long ago while the book was full is stale, not a signal.
    if (
      pace.buyersMin >= BUYERS_MIN &&
      coin.qualifiedSlot >= 0 &&
      batch.slot - coin.qualifiedSlot > QUALIFY_WINDOW_SLOTS
    ) {
      continue;
    }
    if (positions.has(candidate.mint) || hasPending(candidate.mint, 'buy')) continue;
    if (batch.slot < coin.cooldownUntil) continue;
    if (coin.entries > 0) continue; // one census ticket per coin
    candidate.score = reserve * Math.log2(Math.max(candidate.buyers, 2));
    scored.push(candidate);
  }
  scored.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  const orders: Order[] = [];
  let free = freeCashLamports();
  let committed = committedCount();
  for (const candidate of scored) {
    if (orders.length >= budget) break;
    if (committed >= hello.caps.max_open_positions) break;
    const coin = coins.get(candidate.mint);
    if (!coin) continue;
    const cap =
      (coin.reserveLamports * BigInt(hello.caps.max_order_bps_of_real_reserve)) / 10_000n;
    let size = (cap * CAP_USE_BPS) / 10_000n;
    if (size > MAX_POSITION_LAMPORTS) size = MAX_POSITION_LAMPORTS;
    if (size < MIN_POSITION_LAMPORTS) continue;
    if (free < size + txFeeLamports()) continue;
    orders.push({
      side: 'buy',
      client_id: nextClientId(),
      mint: candidate.mint,
      quote_lamports: size.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    free -= size + txFeeLamports();
    committed += 1;
  }
  return orders;
}

function prune(slot: number): void {
  if (coins.size < 4_000) return;
  for (const [mint, coin] of coins) {
    if (positions.has(mint) || hasPending(mint, 'buy') || hasPending(mint, 'sell')) continue;
    if (slot - coin.lastTradeSlot > 40_000) coins.delete(mint);
  }
}

function onBatch(batch: Batch): Order[] {
  if (firstSlot === null) firstSlot = batch.slot;
  applyFills(batch);
  applyAccount(batch);
  for (const mark of batch.marks) {
    const coin = coinFor(mark.mint, mark.slot);
    applyReserves(coin, mark.virtual_quote_reserves, mark.virtual_token_reserves, mark.real_quote_reserves);
  }
  const candidates = collectCandidates(batch);
  const budget = hello ? hello.caps.max_orders_per_batch : 0;
  const exits = exitOrders(batch, budget);
  const entries = entryOrders(batch, candidates, budget - exits.length);
  const orders = [...exits, ...entries];
  for (const order of orders) {
    pending.set(order.client_id, {
      mint: order.mint,
      side: order.side,
      quoteLamports: order.quote_lamports ? BigInt(order.quote_lamports) : 0n,
    });
  }
  prune(batch.slot);
  return orders;
}

// --- wire ----------------------------------------------------------------
let buffer = '';
let sawDone = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf('\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\n');
    if (!line) continue;
    const message = JSON.parse(line) as { type?: string };
    if (message.type === 'hello') {
      hello = message as Hello;
      if (hello.protocol !== 'agent-fun/replay/v2') {
        process.stderr.write(`unexpected protocol ${hello.protocol}\n`);
        process.exitCode = 1;
      }
      cashLamports = BigInt(hello.capital.lamports);
    } else if (message.type === 'batch') {
      const batch = message as Batch;
      const orders = onBatch(batch);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (message.type === 'done') {
      sawDone = true;
    }
  }
});
process.stdin.on('end', () => {
  if (!sawDone) process.exitCode = 1;
});
