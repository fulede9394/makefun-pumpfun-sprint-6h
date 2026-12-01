// RetraceRide — a pump.fun dip-catch paper-trading bot.
//
// Idea: fresh memecoins pump hard, retrace, then often bounce a second time as
// new buyers step in. Instead of sniping launches (crowded, fee-heavy) this bot
// waits for a deep retrace from the recent high and only steps in once buy flow
// has visibly resumed: several distinct buyers and positive net SOL inflow over
// the last minute of slots. One tight stop, one generous take-profit, and a
// trailing stop once the trade is working. Small, equal stakes; never more than
// five open positions; never more than two entries per mint; a cooldown after
// every exit so a stopped-out mint cannot be re-entered immediately.
//
// Run by the grader as `node /bot/main.ts`. The protocol shim is vendored
// untouched in vendor/makefun-bot.ts (a byte-identical copy of the kit SDK).

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Bot, BotState, Batch, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ config
// Tuned on the kit's 24h dev replay (1222 coins). The neighbourhood around
// these values is flat (retrace 30-40%, take-profit 40-60%, stop 6-10% all
// land within ~0.05 SOL of each other), so these are the centre of a flat
// region, not a single best cell — the bot should not lean on one coin.
const CONFIG = {
  stakeSol: 0.1, // SOL risked per entry
  minBuySol: 0.01, // smallest legal round trip
  retracePct: 35, // entry: last price at least this far below the lookback high
  lookbackSlots: 3600, // window for the high the retrace is measured from
  minAgeSlots: 600, // coin must be at least this old before we touch it
  minRealSol: 1, // curve must hold at least this much real SOL
  flowWindowSlots: 60, // recent window for the buy-flow confirmation
  minFlowSol: 0.1, // net SOL inflow over the flow window
  minFlowBuyers: 3, // distinct buyers over the flow window
  maxEntriesPerMint: 2, // re-entries allowed per mint
  cooldownSlots: 2000, // wait this long after an exit before re-entering a mint
  takeProfitPct: 50, // sell when the position's value is up this much on cost
  stopLossPct: 8, // sell when the position's value is down this much on cost
  trailArmPct: 15, // trailing stop arms once up this much
  trailPct: 12, // trailing stop distance once armed
  maxHoldSlots: 6000, // hard time exit
  maxSlippageBps: 10000, // replay fills move fast; a tight guard only rejects fills
} as const;

// ------------------------------------------------------------------ checks
// Fail fast on a bad config instead of trading nonsense into the replay.
function validate(cfg: typeof CONFIG): void {
  const bad: string[] = [];
  if (!(cfg.stakeSol > cfg.minBuySol)) bad.push('stakeSol must exceed minBuySol');
  if (!(cfg.retracePct > 0 && cfg.retracePct < 100)) bad.push('retracePct out of range');
  if (!(cfg.takeProfitPct > cfg.stopLossPct)) bad.push('takeProfitPct must exceed stopLossPct');
  if (!(cfg.trailArmPct > 0 && cfg.trailPct > 0 && cfg.trailPct < cfg.trailArmPct)) {
    bad.push('trailPct must be positive and below trailArmPct');
  }
  if (!(cfg.maxEntriesPerMint >= 1)) bad.push('maxEntriesPerMint must be >= 1');
  if (!(cfg.minFlowBuyers >= 1)) bad.push('minFlowBuyers must be >= 1');
  if (bad.length > 0) throw new Error(`RetraceRide config invalid: ${bad.join('; ')}`);
}
validate(CONFIG);

// ------------------------------------------------------------------ helpers
const SOL = (lamports: bigint): number => Number(lamports) / Number(LAMPORTS_PER_SOL);
// Curve fee on each side: protocol 95 bps + creator 30 bps.
const FEE_BPS = 125n;
const BPS = 10000n;

// What selling `tokens` against this curve would pay, net of curve fees and
// one transaction fee. Mirrors the harness's own fill math.
function holdingValue(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0n;
  const gross = (tokens * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + tokens);
  const net = gross - (gross * FEE_BPS + BPS - 1n) / BPS;
  const value = net - state.txFeeLamports();
  return value > 0n ? value : 0n;
}

// ------------------------------------------------------------------ tape
// One rolling record per mint: its creator, its recent trades with prices.
interface TapeTrade {
  slot: number;
  isBuy: boolean;
  solLamports: bigint;
  buyer: string;
  price: number; // post-trade curve price, quote per token
}

interface TapeEntry {
  createdSlot: number;
  creator: Pubkey | null;
  trades: TapeTrade[];
  creatorSold: boolean;
  entries: number;
  exiting: boolean;
  coolUntil: number;
}

class TapeBook {
  private readonly tapes = new Map<Pubkey, TapeEntry>();

  get entries(): IterableIterator<[Pubkey, TapeEntry]> {
    return this.tapes.entries();
  }

  tape(mint: Pubkey): TapeEntry | undefined {
    return this.tapes.get(mint);
  }

  note(state: BotState, batch: Batch): void {
    for (const ev of batch.events) {
      let tape = this.tapes.get(ev.mint);
      if (tape === undefined) {
        tape = {
          createdSlot: ev.slot,
          creator: null,
          trades: [],
          creatorSold: false,
          entries: 0,
          exiting: false,
          coolUntil: 0,
        };
        this.tapes.set(ev.mint, tape);
      }
      if (ev.event === 'CreateEvent') {
        tape.createdSlot = ev.slot;
        tape.creator = ev.creator;
        continue;
      }
      if (ev.event === 'CompleteEvent') continue;
      // TradeEvent: size is sol_amount (lamports of SOL in/out); the creator
      // is whoever created the curve, detected by matching user.
      const curve = state.curves.get(ev.mint);
      const price =
        curve !== undefined && curve.virtual_token_reserves > 0n
          ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
          : 0;
      tape.trades.push({
        slot: ev.slot,
        isBuy: ev.is_buy,
        solLamports: BigInt(ev.sol_amount),
        buyer: ev.user,
        price,
      });
      if (tape.creator !== null && ev.user === tape.creator && !ev.is_buy) tape.creatorSold = true;
      if (tape.trades.length > 600) tape.trades.splice(0, tape.trades.length - 600);
    }
  }

  // High and last price over the lookback window, from trade prices.
  lookback(tape: TapeEntry, slot: number): { high: number; lastPrice: number } {
    let high = 0;
    let lastPrice = 0;
    const cutoff = slot - CONFIG.lookbackSlots;
    for (const tr of tape.trades) {
      if (tr.slot < cutoff) continue;
      if (tr.price > high) high = tr.price;
      lastPrice = tr.price;
    }
    return { high, lastPrice };
  }

  // Fresh buy flow: distinct buyers and net SOL inflow over the flow window.
  freshFlow(tape: TapeEntry, slot: number): { buyers: number; netSol: number } {
    const cutoff = slot - CONFIG.flowWindowSlots;
    const buyers = new Set<string>();
    let netLamports = 0n;
    for (const tr of tape.trades) {
      if (tr.slot < cutoff) continue;
      if (!tr.isBuy) {
        netLamports -= tr.solLamports;
        continue;
      }
      buyers.add(tr.buyer);
      netLamports += tr.solLamports;
    }
    return { buyers: buyers.size, netSol: SOL(netLamports) };
  }
}

// ------------------------------------------------------------------ the bot
function createRetraceRideBot(): Bot {
  const tapes = new TapeBook();
  // Best (highest) position value seen per mint, for the trailing stop.
  const bestValues = new Map<Pubkey, { best: bigint; entrySlot: number }>();

  // Decide the exit for one open position; returns true when it must close.
  function shouldExit(state: BotState, mint: Pubkey, tape: TapeEntry): boolean {
    const holding = state.positions.get(mint);
    if (holding === undefined) {
      bestValues.delete(mint);
      return false;
    }
    if (holding.token_amount === 0n) return false; // dust position: nothing to sell
    const value = holdingValue(state, mint, holding.token_amount);
    const cost = holding.cost_lamports;
    let track = bestValues.get(mint);
    if (track === undefined) {
      track = { best: value, entrySlot: state.slot };
      bestValues.set(mint, track);
    }
    if (value > track.best) track.best = value;
    const upPct = cost > 0n ? Number(((value - cost) * BPS) / cost) / 100 : 0;
    const dropFromBest =
      track.best > 0n ? Number(((track.best - value) * BPS) / track.best) / 100 : 0;
    if (upPct >= CONFIG.takeProfitPct) return true;
    if (upPct <= -CONFIG.stopLossPct) return true;
    if (upPct >= CONFIG.trailArmPct && dropFromBest >= CONFIG.trailPct) return true;
    if (state.slot - track.entrySlot >= CONFIG.maxHoldSlots) return true;
    if (tape.creatorSold) return true;
    return false;
  }

  // Decide whether a mint is a fresh dip-catch entry right now.
  function isEntry(state: BotState, mint: Pubkey, tape: TapeEntry): boolean {
    if (state.slot - tape.createdSlot < CONFIG.minAgeSlots) return false;
    if (state.slot < tape.coolUntil) return false;
    if (tape.exiting) return false;
    if (tape.entries >= CONFIG.maxEntriesPerMint) return false;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return false;
    if (SOL(curve.real_quote_reserves) < CONFIG.minRealSol) return false;
    const { high, lastPrice } = tapes.lookback(tape, state.slot);
    if (high <= 0 || lastPrice <= 0) return false;
    // Retrace measured against the high, as a share of the high.
    const retrace = (1 - lastPrice / high) * 100;
    if (retrace < CONFIG.retracePct) return false;
    // Buy flow must have resumed: enough distinct buyers, net inflow.
    const flow = tapes.freshFlow(tape, state.slot);
    if (flow.buyers < CONFIG.minFlowBuyers) return false;
    if (flow.netSol < CONFIG.minFlowSol) return false;
    return true;
  }

  function tryBuy(state: BotState, mint: Pubkey, tape: TapeEntry, orders: OrderInput[]): void {
    if (state.positions.has(mint) || tape.exiting) return;
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint && pending.order.side === 'buy') return;
    }
    if (tape.entries >= CONFIG.maxEntriesPerMint) return;
    if (state.slot < tape.coolUntil) return;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
    const cap = state.maxBuyLamports(mint);
    const stake = BigInt(Math.round(CONFIG.stakeSol * 1e9));
    const minBuy = BigInt(Math.round(CONFIG.minBuySol * 1e9));
    const amount = cap < stake ? cap : stake;
    if (amount < minBuy) return;
    if (state.freeCashLamports() < amount + state.txFeeLamports()) return;
    if (orders.length >= state.hello.caps.max_orders_per_batch) return;
    tape.entries += 1;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: amount,
      max_slippage_bps: CONFIG.maxSlippageBps,
    });
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      tapes.note(state, batch);
      const orders: OrderInput[] = [];

      // 1) Exits first, on everything held.
      for (const [mint] of state.positions) {
        const tape = tapes.tape(mint);
        if (tape === undefined) continue;
        if (shouldExit(state, mint, tape)) {
          const holding = state.positions.get(mint);
          if (holding === undefined) continue;
          tape.exiting = true;
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: CONFIG.maxSlippageBps,
          });
        }
      }
      // A sell that filled frees the tape and starts the cooldown.
      for (const fill of batch.fills) {
        if (fill.side === 'sell' && !state.positions.has(fill.mint)) {
          const tape = tapes.tape(fill.mint);
          if (tape !== undefined) {
            tape.exiting = false;
            tape.coolUntil = batch.slot + CONFIG.cooldownSlots;
          }
        }
      }

      // 2) Entries: scan every known mint, cheapest checks first.
      for (const [mint, tape] of tapes.entries) {
        if (state.positions.has(mint)) continue;
        if (!isEntry(state, mint, tape)) continue;
        tryBuy(state, mint, tape, orders);
      }
      return orders;
    },
  };
}

await runBot(createRetraceRideBot());
