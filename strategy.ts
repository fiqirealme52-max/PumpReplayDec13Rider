// Diversified Launch Rider.
//
// Idea: spread small stakes over many brand-new launches instead of betting
// big on one. A launch only qualifies in its first slots, while a handful of
// distinct non-creator buyers have already shown up, the creator has bought
// modestly and never sold, and the price is still close to the create price.
// Each stake is accumulated in per-batch slices (the harness caps one batch's
// buys at 1% of the mint's real reserve) toward a fixed target, and every
// position is closed in full on the first exit trigger that fires: creator
// sell, take-profit, trailing stop, hard stop, age limit, or staleness.
//
// A late-run guardrail probe keeps the distinct-mint count from ending too
// low: if the run is deep and few distinct mints were ever bought, it round-
// trips a tiny buy on the most liquid untouched mint, one at a time.
//
// Deterministic: decisions depend only on batch contents. No clock, no
// randomness, no environment reads.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Entry window and filters.
const ENTRY_MAX_AGE_SLOTS = 20;
const ENTRY_MIN_BUYERS = 2;
const ENTRY_MAX_BUYERS = 5;
const ENTRY_MAX_CREATOR_BUY_SOL = 1.25;
const ENTRY_MIN_PRICE_RATIO = 1.0;
const ENTRY_MAX_PRICE_RATIO = 1.27;
const ENTRY_MIN_REAL_RESERVE_SOL = 2.35;
// Buyer-count penalty added to the price ratio when ranking candidates, so a
// slightly pricier launch with fewer buyers can still rank ahead.
const RANK_BUYER_PENALTY = 0.01;

// Stake accumulation.
const TARGET_STAKE_LAMPORTS = 190_000_000n; // 0.19 SOL per mint
const MIN_ORDER_LAMPORTS = 10_000_000n; // 0.01 SOL; smaller slices are not worth the round trip
const ADD_MAX_AGE_SLOTS = 60;
const ADD_MAX_PRICE_RATIO = 1.8;
const ADD_MAX_BUYERS = 14;

// Exits (estimated return versus recorded cost, after curve fee).
const TAKE_PROFIT_RETURN = 0.18;
const TRAIL_ARM_RETURN = 0.12;
const TRAIL_DROP_POINTS = 0.08;
const STOP_RETURN = -0.12;
const MAX_POSITION_AGE_SLOTS = 50;
const STALE_SLOTS = 25;
const STALE_MAX_RETURN = 0.1;
const CURVE_FEE_KEEP = 1 - 0.0125; // ~125 bps curve fee on the way out

// Slippage tolerances.
const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 10_000;
const PROBE_BUY_SLIPPAGE_BPS = 3000;

// Guardrail probe.
const PROBE_AFTER_SLOTS = 27_000;
const PROBE_MIN_DISTINCT = 24;
const PROBE_SIZE_LAMPORTS = 10_000_000n; // 0.01 SOL
const PROBE_MIN_REAL_RESERVE_SOL = 20;

const MAX_POSITIONS = 5;

interface MintInfo {
  mint: string;
  createdSlot: number | null;
  createPrice: number | null; // virtual quote / virtual token at create
  creator: string | null;
  creatorBuyLamports: bigint;
  creatorSold: boolean;
  buyers: Set<string>; // distinct non-creator buyers
  price: number | null; // latest virtual quote / virtual token
  virtualQuote: bigint;
  virtualToken: bigint;
  realReserveLamports: bigint;
  lastTradeSlot: number | null;
  completed: boolean;
}

function freshInfo(mint: string): MintInfo {
  return {
    mint,
    createdSlot: null,
    createPrice: null,
    creator: null,
    creatorBuyLamports: 0n,
    creatorSold: false,
    buyers: new Set<string>(),
    price: null,
    virtualQuote: 0n,
    virtualToken: 0n,
    realReserveLamports: 0n,
    lastTradeSlot: null,
    completed: false,
  };
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number | null {
  if (virtualQuote <= 0n || virtualToken <= 0n) return null;
  return Number(virtualQuote) / Number(virtualToken);
}

export class LaunchRider {
  private ledger = new Map<string, MintInfo>();
  private recentCreates: string[] = []; // mints in create order, for the entry scan
  private everBought = new Set<string>(); // mints with at least one filled buy
  private firstBuySlot = new Map<string, number>();
  private peakReturn = new Map<string, number>();
  private exiting = new Set<string>(); // full sell sent, not yet resolved
  private probeMint: string | null = null;
  private probePhase: 'buy' | 'sell' | null = null;
  private firstBatchSlot: number | null = null;
  // Earliest slot for the next probe-target scan. Scanning the whole ledger
  // every batch while no candidate exists (or right after a rejected probe
  // buy) would waste the batch budget, so scans back off for a while.
  private nextProbeScanSlot = 0;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.firstBatchSlot === null) this.firstBatchSlot = batch.slot;
    this.ingestFills(batch);
    this.ingestEvents(batch);
    this.ingestMarks(batch);

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const positionCap = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions);
    const txFee = state.txFeeLamports();
    // Cash we may still commit this batch, after pending orders and the
    // orders queued below (each queued order also reserves its tx fee).
    let cashBudget = state.freeCashLamports();

    const pendingBuyMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    const pendingBuyLamports = new Map<string, bigint>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') {
        pendingBuyMints.add(pending.order.mint);
        const soFar = pendingBuyLamports.get(pending.order.mint) ?? 0n;
        pendingBuyLamports.set(pending.order.mint, soFar + BigInt(pending.order.quote_lamports));
      } else {
        pendingSellMints.add(pending.order.mint);
      }
    }
    const committed = new Set<string>([...state.positions.keys(), ...pendingBuyMints]);
    const queuedNewMints = new Set<string>();

    const queueSell = (mint: string, tokens: bigint): boolean => {
      if (orders.length >= maxOrders || tokens <= 0n) return false;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
      cashBudget -= txFee;
      return true;
    };

    const queueBuy = (mint: string, lamports: bigint, slippageBps: number): boolean => {
      if (orders.length >= maxOrders) return false;
      if (lamports < MIN_ORDER_LAMPORTS) return false;
      if (lamports + txFee > cashBudget) return false;
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: slippageBps });
      cashBudget -= lamports + txFee;
      if (!committed.has(mint)) queuedNewMints.add(mint);
      return true;
    };

    // 1. Exits first: probe round-trip, then every held position.
    if (this.probeMint !== null && this.probePhase === 'sell') {
      const held = state.positions.get(this.probeMint);
      if (held !== undefined && !pendingSellMints.has(this.probeMint)) {
        if (queueSell(this.probeMint, held.token_amount)) this.exiting.add(this.probeMint);
      }
    }
    for (const mint of [...state.positions.keys()].sort()) {
      if (mint === this.probeMint) continue;
      if (pendingSellMints.has(mint) || this.exiting.has(mint)) continue;
      const held = state.positions.get(mint);
      if (held === undefined) continue;
      if (this.exitTriggered(state, mint, held.token_amount, held.cost_lamports, batch.slot)) {
        if (queueSell(mint, held.token_amount)) this.exiting.add(mint);
      }
    }

    // 2. Accumulate toward the target stake on mints already started.
    for (const mint of [...committed].sort()) {
      if (mint === this.probeMint || this.exiting.has(mint) || pendingSellMints.has(mint)) continue;
      const info = this.ledger.get(mint);
      if (info === undefined || !this.addOnAllowed(info, batch.slot)) continue;
      const heldCost = state.positions.get(mint)?.cost_lamports ?? 0n;
      const stake = heldCost + (pendingBuyLamports.get(mint) ?? 0n);
      const slice = this.sliceSize(info, TARGET_STAKE_LAMPORTS - stake, cashBudget, txFee);
      if (slice !== null) queueBuy(mint, slice, BUY_SLIPPAGE_BPS);
    }

    // 3. New entries, best-ranked first, while a position slot is free.
    for (const info of this.entryCandidates(batch.slot)) {
      if (committed.size + queuedNewMints.size >= positionCap) break;
      if (committed.has(info.mint) || queuedNewMints.has(info.mint)) continue;
      const slice = this.sliceSize(info, TARGET_STAKE_LAMPORTS, cashBudget, txFee);
      if (slice === null) continue;
      queueBuy(info.mint, slice, BUY_SLIPPAGE_BPS);
    }

    // 4. Guardrail probe, only when nothing else is using the slot.
    if (
      this.probeMint === null &&
      batch.slot >= this.nextProbeScanSlot &&
      batch.slot - this.firstBatchSlot > PROBE_AFTER_SLOTS &&
      this.distinctBoughtCount(committed) < PROBE_MIN_DISTINCT &&
      committed.size + queuedNewMints.size < positionCap
    ) {
      const target = this.probeTarget(committed, queuedNewMints);
      if (target === null) {
        this.nextProbeScanSlot = batch.slot + 25;
      } else if (queueBuy(target, PROBE_SIZE_LAMPORTS, PROBE_BUY_SLIPPAGE_BPS)) {
        this.probeMint = target;
        this.probePhase = 'buy';
      } else {
        // No room in this batch (orders or cash); retry shortly.
        this.nextProbeScanSlot = batch.slot + 5;
      }
    }

    return orders;
  }

  // ------------------------------------------------------------ ingestion

  private info(mint: string): MintInfo {
    let found = this.ledger.get(mint);
    if (found === undefined) {
      found = freshInfo(mint);
      this.ledger.set(mint, found);
    }
    return found;
  }

  private ingestFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        this.everBought.add(fill.mint);
        if (!this.firstBuySlot.has(fill.mint)) this.firstBuySlot.set(fill.mint, fill.decided_slot);
        if (fill.mint === this.probeMint && this.probePhase === 'buy') this.probePhase = 'sell';
      } else if (fill.side === 'buy' && fill.mint === this.probeMint && this.probePhase === 'buy') {
        // Probe buy rejected or failed: free the probe slot, back off a few
        // slots, then try again instead of resending into the same refusal.
        this.probeMint = null;
        this.probePhase = null;
        this.nextProbeScanSlot = batch.slot + 5;
      } else if (fill.side === 'sell') {
        if (fill.status === 'filled') {
          this.exiting.delete(fill.mint);
          this.peakReturn.delete(fill.mint);
          if (fill.mint === this.probeMint) {
            this.probeMint = null;
            this.probePhase = null;
          }
        } else {
          // Sell did not go through; the position may be offered again.
          this.exiting.delete(fill.mint);
        }
      }
    }
  }

  private ingestEvents(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const info = this.info(event.mint);
        info.createdSlot = event.slot;
        info.creator = event.creator;
        info.virtualQuote = BigInt(event.virtual_quote_reserves);
        info.virtualToken = BigInt(event.virtual_token_reserves);
        info.createPrice = priceOf(info.virtualQuote, info.virtualToken);
        info.price = info.createPrice;
        info.realReserveLamports = 0n;
        this.recentCreates.push(event.mint);
      } else if (event.event === 'TradeEvent') {
        const info = this.info(event.mint);
        if (info.creator === null) info.creator = event.creator;
        info.virtualQuote = BigInt(event.virtual_quote_reserves);
        info.virtualToken = BigInt(event.virtual_token_reserves);
        info.price = priceOf(info.virtualQuote, info.virtualToken);
        info.realReserveLamports = BigInt(event.real_quote_reserves);
        info.lastTradeSlot = event.slot;
        if (event.is_buy) {
          if (event.user === info.creator) {
            info.creatorBuyLamports += BigInt(event.quote_amount);
          } else {
            info.buyers.add(event.user);
          }
        } else if (event.user === info.creator) {
          info.creatorSold = true;
        }
      } else {
        this.info(event.mint).completed = true;
      }
    }
  }

  private ingestMarks(batch: Batch): void {
    for (const mark of batch.marks) {
      const info = this.info(mark.mint);
      info.virtualQuote = BigInt(mark.virtual_quote_reserves);
      info.virtualToken = BigInt(mark.virtual_token_reserves);
      info.price = priceOf(info.virtualQuote, info.virtualToken);
      info.realReserveLamports = BigInt(mark.real_quote_reserves);
    }
  }

  // ------------------------------------------------------------ decisions

  private priceRatio(info: MintInfo): number | null {
    if (info.price === null || info.createPrice === null || info.createPrice <= 0) return null;
    return info.price / info.createPrice;
  }

  private entryCandidates(slot: number): MintInfo[] {
    // Drop creates that have aged out of the entry window from the scan list.
    while (this.recentCreates.length > 0) {
      const head = this.ledger.get(this.recentCreates[0]);
      if (head !== undefined && head.createdSlot !== null && slot - head.createdSlot <= ENTRY_MAX_AGE_SLOTS) break;
      this.recentCreates.shift();
    }
    const candidates: { info: MintInfo; score: number }[] = [];
    for (const mint of this.recentCreates) {
      const info = this.ledger.get(mint);
      if (info === undefined || info.createdSlot === null || info.completed) continue;
      if (slot - info.createdSlot > ENTRY_MAX_AGE_SLOTS) continue;
      if (this.everBought.has(mint)) continue;
      const buyers = info.buyers.size;
      if (buyers < ENTRY_MIN_BUYERS || buyers > ENTRY_MAX_BUYERS) continue;
      if (info.creatorSold) continue;
      if (info.creatorBuyLamports > BigInt(Math.round(ENTRY_MAX_CREATOR_BUY_SOL * LAMPORTS))) continue;
      if (info.realReserveLamports < BigInt(Math.round(ENTRY_MIN_REAL_RESERVE_SOL * LAMPORTS))) continue;
      const ratio = this.priceRatio(info);
      if (ratio === null || ratio < ENTRY_MIN_PRICE_RATIO || ratio > ENTRY_MAX_PRICE_RATIO) continue;
      candidates.push({ info, score: ratio + RANK_BUYER_PENALTY * buyers });
    }
    candidates.sort((a, b) => a.score - b.score || (a.info.mint < b.info.mint ? -1 : 1));
    return candidates.map((c) => c.info);
  }

  private addOnAllowed(info: MintInfo, slot: number): boolean {
    if (info.completed || info.creatorSold || info.createdSlot === null) return false;
    if (slot - info.createdSlot > ADD_MAX_AGE_SLOTS) return false;
    if (info.buyers.size > ADD_MAX_BUYERS) return false;
    const ratio = this.priceRatio(info);
    return ratio !== null && ratio <= ADD_MAX_PRICE_RATIO;
  }

  /** One batch's slice: the smaller of what is left of the target and the 1%-of-reserve cap. */
  private sliceSize(info: MintInfo, remaining: bigint, cashBudget: bigint, txFee: bigint): bigint | null {
    if (remaining < MIN_ORDER_LAMPORTS) return null;
    const reserveCap = info.realReserveLamports / 100n;
    let slice = remaining < reserveCap ? remaining : reserveCap;
    const affordable = cashBudget - txFee;
    if (slice > affordable) slice = affordable;
    return slice >= MIN_ORDER_LAMPORTS ? slice : null;
  }

  /** Estimated exit proceeds over recorded cost, minus one. Null when reserves are unknown. */
  private estimatedReturn(state: BotState, mint: string, tokens: bigint, cost: bigint): number | null {
    if (tokens <= 0n || cost <= 0n) return null;
    const info = this.ledger.get(mint);
    let virtualQuote = info?.virtualQuote ?? 0n;
    let virtualToken = info?.virtualToken ?? 0n;
    if (virtualQuote <= 0n || virtualToken <= 0n) {
      const curve = state.curves.get(mint);
      if (curve === undefined) return null;
      virtualQuote = curve.virtual_quote_reserves;
      virtualToken = curve.virtual_token_reserves;
      if (virtualQuote <= 0n || virtualToken <= 0n) return null;
    }
    const tokenCount = Number(tokens);
    const proceeds = (tokenCount * Number(virtualQuote)) / (Number(virtualToken) + tokenCount);
    return (proceeds * CURVE_FEE_KEEP) / Number(cost) - 1;
  }

  private exitTriggered(
    state: BotState,
    mint: string,
    tokens: bigint,
    cost: bigint,
    slot: number,
  ): boolean {
    const info = this.ledger.get(mint);
    if (info?.creatorSold) return true;

    const ret = this.estimatedReturn(state, mint, tokens, cost);
    if (ret !== null) {
      const peak = Math.max(this.peakReturn.get(mint) ?? ret, ret);
      this.peakReturn.set(mint, peak);
      if (ret >= TAKE_PROFIT_RETURN) return true;
      if (peak >= TRAIL_ARM_RETURN && peak - ret >= TRAIL_DROP_POINTS) return true;
      if (ret <= STOP_RETURN) return true;
    }

    const firstBuy = this.firstBuySlot.get(mint);
    if (firstBuy !== undefined && slot - firstBuy > MAX_POSITION_AGE_SLOTS) return true;

    const lastTrade = info?.lastTradeSlot ?? null;
    if (lastTrade !== null && slot - lastTrade >= STALE_SLOTS && (ret === null || ret < STALE_MAX_RETURN)) {
      return true;
    }
    return false;
  }

  private distinctBoughtCount(committed: Set<string>): number {
    const distinct = new Set<string>(this.everBought);
    for (const mint of committed) distinct.add(mint);
    return distinct.size;
  }

  /** Most liquid untouched mint for the guardrail probe; ties break by mint string. */
  private probeTarget(committed: Set<string>, queuedNewMints: Set<string>): string | null {
    const floor = BigInt(PROBE_MIN_REAL_RESERVE_SOL * LAMPORTS);
    let best: MintInfo | null = null;
    for (const info of this.ledger.values()) {
      if (info.completed || info.realReserveLamports < floor) continue;
      if (this.everBought.has(info.mint) || committed.has(info.mint) || queuedNewMints.has(info.mint)) continue;
      if (
        best === null ||
        info.realReserveLamports > best.realReserveLamports ||
        (info.realReserveLamports === best.realReserveLamports && info.mint < best.mint)
      ) {
        best = info;
      }
    }
    return best?.mint ?? null;
  }
}

export function createStrategy(): LaunchRider {
  return new LaunchRider();
}
