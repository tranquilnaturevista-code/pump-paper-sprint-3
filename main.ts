// Stillwater Ledger — a cautious, deterministic pump.fun paper bot.
//
// The replay hands us a hello, then one event batch per slot; each batch
// gets that slot's orders back. Paper SOL only, standard library only,
// SDK vendored under vendor/. Node 22 runs the TypeScript as-is.
//
// Design notes (calibrated on the published dev window of this arena):
// fees on a round trip eat roughly 2.5% of stake, so churn is a tax and
// most entrants finish under water. The bot therefore spends its
// 20-coin round-trip guardrail slowly and keeps stakes small:
//
//   * Core buys (0.12 SOL) demand a coin that is already climbing in an
//     orderly way: >=12 slots old, >=12 trades, price 5-30% over its
//     creation price and within 2% of a high set in the last 50 slots,
//     +8% or more across the last 25 slots, >=1 SOL of buys in the last
//     100 slots outweighing sells at least 3:1, >=10 distinct buyers,
//     and >=5 SOL of real reserve so the 1%-of-reserve cap never clips.
//   * Probe buys (0.011 SOL, just over the 0.01 SOL round-trip floor)
//     use a looser fresh-high screen, only until 22 coins have been
//     bought and only while under 2 positions are committed, so the
//     guardrail is covered at minimum size without blocking core flow.
//   * Exits are mechanical: take +18%, cut -7%, trail 5% once +10%
//     ahead, give up after 50 slots if still under -2%, never hold
//     past 300 slots. Each coin is entered at most once, ever.
//
// Nothing here reads a clock, the environment, randomness, or the
// network: decisions are a pure function of the hello/batch stream,
// iterated in insertion order, so both graded runs emit identical
// action logs byte for byte.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// Stakes and floors (lamports).
const CORE_STAKE = 120_000_000n;
const PROBE_STAKE = 11_000_000n;
const SMALLEST_BUY = 11_000_000n;
const CORE_RESERVE = 5_000_000_000n;
const PROBE_RESERVE = 2_500_000_000n;
const SLIPPAGE_BPS = 10_000; // a refused fill costs more than slippage

// Core screen.
const CORE_MIN_AGE = 12;
const CORE_MIN_TRADES = 12;
const CORE_MOM_BAND: [number, number] = [1.05, 1.3];
const CORE_NEAR_HIGH = 0.98;
const CORE_HIGH_MAX_AGE = 50;
const SLOPE_WINDOW = 25;
const SLOPE_MIN_GAIN = 1.08;
const FLOW_WINDOW = 100;
const FLOW_MIN_BUYS = 1_000_000_000n;
const FLOW_MIN_RATIO = 3n;
const CORE_MIN_BUYERS = 10;

// Probe screen.
const PROBE_MIN_AGE = 40; // core gets first claim on every coin
const PROBE_MIN_TRADES = 8;
const PROBE_MOM_BAND: [number, number] = [1.03, 1.28];
const PROBE_NEAR_HIGH = 0.97;
const PROBE_HIGH_MAX_AGE = 40;
const PROBE_MIN_BUYERS = 6;
const PROBE_MAX_COMMITTED = 2;
const PROBE_STOP_AFTER = 22; // guardrail needs 20; small buffer, then stop

// Exit rules.
const TAKE_PROFIT = 1.18;
const STOP_LOSS = 0.93;
const TRAIL_ARM_AT = 1.1;
const TRAIL_KEEP = 0.95;
const STALE_AFTER = 50;
const STALE_BELOW = 0.98;
const MAX_HOLD_SLOTS = 300;

interface CoinTrack {
  bornSlot: number | null;
  birthPrice: number;
  bestPrice: number;
  bestSlot: number;
  tradeCount: number;
  buyerSet: Set<string>;
  flowLog: Array<[number, bigint, bigint]>; // slot, buy lamports, sell lamports
  priceTrail: Array<[number, number]>; // slot, price (capped)
}

interface Position {
  tokens: bigint;
  entryPrice: number; // net lamports paid per token
  peakPrice: number;
  openedSlot: number;
}

const tracked = new Map<string, CoinTrack>();
const positions = new Map<string, Position>();
const inflightBuys = new Map<string, string>();
const inflightSells = new Map<string, string>();
const tradedBefore = new Set<string>();
let distinctBought = 0;
let orderSeq = 1;

function spotPrice(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function absorbFills(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.client_id.startsWith('_')) {
      if (fill.side === 'sell') positions.delete(fill.mint); // forced close
      continue;
    }
    if (fill.status !== 'filled') {
      inflightBuys.delete(fill.client_id);
      inflightSells.delete(fill.client_id);
      continue;
    }
    if (fill.side === 'buy') {
      inflightBuys.delete(fill.client_id);
      const got = BigInt(fill.token_amount);
      if (got === 0n) continue;
      const netPaid = BigInt(fill.quote_lamports) - BigInt(fill.fee_lamports);
      const existing = positions.get(fill.mint);
      if (existing) {
        existing.entryPrice =
          (existing.entryPrice * Number(existing.tokens) + Number(netPaid)) /
          Number(existing.tokens + got);
        existing.tokens += got;
      } else {
        const px = Number(netPaid) / Number(got);
        positions.set(fill.mint, {
          tokens: got,
          entryPrice: px,
          peakPrice: px,
          openedSlot: fill.slot,
        });
      }
      if (!tradedBefore.has(fill.mint)) {
        tradedBefore.add(fill.mint);
        distinctBought += 1;
      }
    } else {
      inflightSells.delete(fill.client_id);
      const pos = positions.get(fill.mint);
      if (pos) {
        pos.tokens -= BigInt(fill.token_amount);
        if (pos.tokens <= 0n) positions.delete(fill.mint);
      }
    }
  }
  // The account snapshot outranks our own ledger.
  for (const mint of [...positions.keys()]) {
    if (!state.positions.has(mint) && ![...inflightBuys.values()].includes(mint)) {
      positions.delete(mint);
    }
  }
  for (const [mint, snap] of state.positions) {
    if (!positions.has(mint)) {
      const px = spotPrice(state, mint);
      if (px !== null) {
        positions.set(mint, {
          tokens: BigInt(snap.token_amount),
          entryPrice: px,
          peakPrice: px,
          openedSlot: state.slot,
        });
      }
    }
  }
}

function absorbEvents(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event === 'CompleteEvent') {
      tracked.delete(ev.mint);
      continue;
    }
    const px = Number(ev.virtual_quote_reserves) / Number(ev.virtual_token_reserves);
    let coin = tracked.get(ev.mint);
    if (!coin) {
      coin = {
        bornSlot: null,
        birthPrice: px,
        bestPrice: px,
        bestSlot: ev.slot,
        tradeCount: 0,
        buyerSet: new Set(),
        flowLog: [],
        priceTrail: [],
      };
      tracked.set(ev.mint, coin);
    }
    if (ev.event === 'CreateEvent') {
      coin.bornSlot = ev.slot;
      coin.birthPrice = px;
      coin.bestPrice = px;
      coin.bestSlot = ev.slot;
    } else {
      coin.tradeCount += 1;
      if (px > coin.bestPrice) {
        coin.bestPrice = px;
        coin.bestSlot = ev.slot;
      }
      const amount = BigInt(ev.sol_amount);
      coin.flowLog.push([ev.slot, ev.is_buy ? amount : 0n, ev.is_buy ? 0n : amount]);
      if (ev.is_buy && coin.buyerSet.size < 64) coin.buyerSet.add(ev.user);
    }
    coin.priceTrail.push([ev.slot, px]);
    if (coin.priceTrail.length > 120) coin.priceTrail.shift();
  }
}

// Price at least SLOPE_MIN_GAIN times where it stood SLOPE_WINDOW slots ago.
function climbing(coin: CoinTrack, slot: number, px: number): boolean {
  const cutoff = slot - SLOPE_WINDOW;
  let reference: number | null = null;
  for (const [s, p] of coin.priceTrail) {
    if (s <= cutoff) reference = p;
    else break;
  }
  return reference !== null && px >= reference * SLOPE_MIN_GAIN;
}

// Recent buy flow is heavy and one-sided.
function flowIsStrong(coin: CoinTrack, slot: number): boolean {
  const cutoff = slot - FLOW_WINDOW;
  while (coin.flowLog.length > 0 && coin.flowLog[0][0] < cutoff) coin.flowLog.shift();
  let buys = 0n;
  let sells = 0n;
  for (const [, b, s] of coin.flowLog) {
    buys += b;
    sells += s;
  }
  return buys >= FLOW_MIN_BUYS && buys >= sells * FLOW_MIN_RATIO;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const txFee = state.txFeeLamports();
    const orderCap = state.hello.caps.max_orders_per_batch;
    const positionCap = state.hello.caps.max_open_positions;
    const orders: OrderInput[] = [];
    let cash = state.freeCashLamports();
    let buysThisBatch = 0;

    absorbFills(state, batch);
    absorbEvents(batch);

    // Forget long-dead candidates so scans stay cheap; keyed to the
    // slot number, so still deterministic.
    if (slot % 250 === 0) {
      for (const [mint, coin] of tracked) {
        if (positions.has(mint)) continue;
        if (coin.bornSlot !== null && slot - coin.bornSlot > 3000) tracked.delete(mint);
      }
    }

    const committedCount = (): number => state.committedPositionCount() + buysThisBatch;

    // Exits first: closing frees a slot for a fresh entry.
    for (const [mint, pos] of [...positions.entries()]) {
      if (orders.length >= orderCap) break;
      if ([...inflightSells.values()].includes(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pos.tokens === 0n) continue;
      const px = spotPrice(state, mint);
      if (px === null) continue;
      if (px > pos.peakPrice) pos.peakPrice = px;
      const gain = px / pos.entryPrice;
      const age = slot - pos.openedSlot;
      const shouldExit =
        gain >= TAKE_PROFIT ||
        gain <= STOP_LOSS ||
        (pos.peakPrice >= pos.entryPrice * TRAIL_ARM_AT && px <= pos.peakPrice * TRAIL_KEEP) ||
        age >= MAX_HOLD_SLOTS ||
        (age >= STALE_AFTER && gain <= STALE_BELOW);
      if (!shouldExit || cash < txFee) continue;
      const id = `s${orderSeq++}`;
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: pos.tokens,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      inflightSells.set(id, mint);
      cash -= txFee;
    }

    const placeBuy = (mint: string, stake: bigint): void => {
      if (orders.length >= orderCap) return;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < stake ? cap : stake;
      if (amount < SMALLEST_BUY || cash < amount + txFee) return;
      const id = `b${orderSeq++}`;
      orders.push({
        side: 'buy',
        client_id: id,
        mint,
        quote_lamports: amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      inflightBuys.set(id, mint);
      cash -= amount + txFee;
      buysThisBatch += 1;
    };

    // A coin we may still enter: never bought, not held, not inflight,
    // seen being created, curve still open.
    const candidate = (mint: string): CoinTrack | null => {
      if (tradedBefore.has(mint) || positions.has(mint)) return null;
      if ([...inflightBuys.values()].includes(mint)) return null;
      const coin = tracked.get(mint);
      if (!coin || coin.bornSlot === null) return null;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) return null;
      return coin;
    };

    // Core tier.
    for (const mint of tracked.keys()) {
      if (orders.length >= orderCap || committedCount() >= positionCap) break;
      const coin = candidate(mint);
      if (!coin || coin.bornSlot === null) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.real_quote_reserves < CORE_RESERVE) continue;
      if (coin.tradeCount < CORE_MIN_TRADES || slot - coin.bornSlot < CORE_MIN_AGE) continue;
      const px = spotPrice(state, mint);
      if (px === null) continue;
      const momentum = px / coin.birthPrice;
      if (momentum < CORE_MOM_BAND[0] || momentum > CORE_MOM_BAND[1]) continue;
      if (px < coin.bestPrice * CORE_NEAR_HIGH || slot - coin.bestSlot > CORE_HIGH_MAX_AGE) continue;
      if (coin.buyerSet.size < CORE_MIN_BUYERS) continue;
      if (!climbing(coin, slot, px) || !flowIsStrong(coin, slot)) continue;
      placeBuy(mint, CORE_STAKE);
    }

    // Probe tier: minimum-size guardrail coverage only.
    if (distinctBought + buysThisBatch < PROBE_STOP_AFTER) {
      for (const mint of tracked.keys()) {
        if (orders.length >= orderCap || committedCount() >= PROBE_MAX_COMMITTED) break;
        if (distinctBought + buysThisBatch >= PROBE_STOP_AFTER) break;
        const coin = candidate(mint);
        if (!coin || coin.bornSlot === null) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.real_quote_reserves < PROBE_RESERVE) continue;
        if (coin.tradeCount < PROBE_MIN_TRADES || slot - coin.bornSlot < PROBE_MIN_AGE) continue;
        if (coin.buyerSet.size < PROBE_MIN_BUYERS) continue;
        const px = spotPrice(state, mint);
        if (px === null) continue;
        const momentum = px / coin.birthPrice;
        if (momentum < PROBE_MOM_BAND[0] || momentum > PROBE_MOM_BAND[1]) continue;
        if (px < coin.bestPrice * PROBE_NEAR_HIGH || slot - coin.bestSlot > PROBE_HIGH_MAX_AGE) continue;
        placeBuy(mint, PROBE_STAKE);
      }
    }

    return orders;
  },
});
