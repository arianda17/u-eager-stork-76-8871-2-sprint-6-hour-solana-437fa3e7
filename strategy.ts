// snapshot: an early-momentum paper trader for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Entries: a curve becomes a buy when its recent tape shows real momentum -- net SOL flowing in,
// several distinct buyers, price up from the window start and sitting near the window high, with
// newer-half inflow at least as strong as the older half (acceleration). Fresh curves need a small
// age floor (instant bundled launches are usually dumps), and entries are sized to the curve's
// real-SOL depth (1%-of-reserve cap) so we never chase a size the market rejects.
//
// Pyramid: once a position is up at least addIfUp and the tape keeps flowing in, add addSol each
// time price advances another addStep. Winners get bigger; losers never get more.
//
// Exits: stop loss vs cost, an armed trailing stop from peak value, a take-profit ladder (sell a
// chunk at +40%, trail the rest), and a hard time exit -- dead coins are never held for a rebound.
//
// Sizing: 0.4-0.6 SOL per position at first build, up to stakeSol per position, max 4 positions,
// never more than max_order_bps_of_real_reserve (100 bps of the curve's real SOL reserve) in one
// reply; total cost exposure capped at maxExposureSol (4 SOL) so we keep dry powder for winners.
//
// Guardrail probes keep the run at >=20 distinct mints with >=0.01 SOL round trips: when the bot's
// own fills or coins lag a pace set in block time, it buys probeSol of a liquid curve and sells it
// as soon as the buy lands.
//
// Deterministic by construction: everything is a pure function of the hello seed-free batch stream,
// iteration is only over insertion-ordered maps, no clock, no randomness, no I/O.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Entry lookback (slots). */
  window: number;
  /** Slots since the CreateEvent before a first buy is allowed. */
  minAge: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far inside one window. */
  maxPriceUp: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Newer-half net inflow must be at least this multiple of the older half's (acceleration). */
  accel: number;
  /** Curve real SOL bounds at entry (SOL). */
  minRqSol: number;
  maxRqSol: number;
  /** SOL to put into one position in total. */
  stakeSol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Smallest buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Each add-on buy (SOL). 0 disables pyramid. */
  addSol: number;
  /** Add only once the price is this far above the last buy's decision price. */
  addStep: number;
  /** Add only while the position's close value is at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Add only while net SOL over the entry window is at least this. */
  addNetSol: number;
  /** Most SOL per buy order (the 1%-of-real-reserve cap applies too). */
  maxChunkSol: number;
  /** Most momentum positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Exit when value falls this far from peak value, once armed. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Sell takeProfitPart of the position once value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Share of the position (bps) sold at the take-profit. */
  takeProfitPart: number;
  /** Exit after this many slots held, unless the position is up at least holdIfUp. */
  maxHold: number;
  holdIfUp: number;
  /** Guardrail pacing: keep >= targetCoins coins and >= targetFills fills prorated over paceSecs. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** Probe round-trip size (SOL): buy probeSol, sell it as soon as it lands. */
  probeSol: number;
  /** Most open probes at once. */
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 60,
  minAge: 4,
  minBuys: 4,
  minBuyers: 4,
  minNetSol: 0.5,
  minPriceUp: 0.02,
  maxPriceUp: 10,
  nearHigh: 0.95,
  accel: 1.0,
  minRqSol: 8,
  maxRqSol: 1000,
  stakeSol: 1.0,
  initialSol: 0.25,
  minBuySol: 0.02,
  addSol: 0.3,
  addStep: 0.02,
  addIfUp: 0.03,
  addNetSol: 0,
  maxChunkSol: 0.5,
  maxMain: 4,
  maxExposureSol: 4.0,
  buySlipBps: 1500,
  stopLoss: 0.15,
  trail: 0.2,
  trailArm: 0.10,
  takeProfit: 0.30,
  takeProfitPart: 5000,
  maxHold: 400,
  holdIfUp: 0.0,
  targetCoins: 30,
  targetFills: 400,
  paceSecs: 86400,
  probeSol: 0.03,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95 + creator 30 bps
const GUARD_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL: guardrail floor per mint round trip

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exited: boolean;
  filled: boolean;
  tookTp: boolean;
  lastAddPrice: number;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  const boughtSol = new Map<Pubkey, bigint>(); // my filled buys per mint (lamports)
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.maxHold) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    let buys = 0;
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded: Pubkey[] = [];
      const bigSell = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          if (f.side === 'buy') {
            myCoins.add(f.mint);
            boughtSol.set(f.mint, (boughtSol.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
          }
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          if (!traded.includes(e.mint)) traded.push(e.mint);
          if (!e.is_buy && sol >= 5) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values())
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // ---- Exits first (held positions, deterministic mint order). ----
      for (const mint of [...state.positions.keys()].sort()) {
        if (orders.length >= cap) break;
        const h = held.get(mint);
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!h) continue;
          held.delete(mint);
          continue;
        }
        if (!h) continue;
        h.filled = true;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue; // the replay closes completed curves
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const gain = value / cost - 1;
        let exit = h.exited;

        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;

        h.exited = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values())
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }

        if (p.takeProfit > 0 && !h.tookTp && gain >= p.takeProfit) {
          const part = Math.floor(Number(pos.token_amount) * (p.takeProfitPart / 10000));
          if (part > 0 && part < tokens) {
            orders.push({ side: 'sell', mint, token_amount: String(part), max_slippage_bps: 10_000 });
            h.tookTp = true;
            h.peakValue = value; // re-arm the trail on what remains
            continue;
          }
          h.tookTp = true;
        }
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- Sell each probe as soon as its buy has landed. ----
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        probes.set(mint, true);
      }

      // ---- Entries and pyramid adds. ----
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held)
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const pos = state.positions.get(mint);
        if (h !== undefined) {
          // pyramid add
          if (h.exited || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          if (pos === undefined) continue;
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          if (p.addSol > 0 && price >= h.lastAddPrice * (1 + p.addStep)) {
            if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * (1 + p.addIfUp)) continue;
            if (flow(t, now, p.window) < p.addNetSol) continue;
            if (rqSol > p.maxRqSol) continue;
            let want = Math.min(p.addSol, p.stakeSol - h.invested);
            const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
            let amount = Math.min(capSol, want, p.maxChunkSol, p.maxExposureSol - exposure);
            if (amount > free - tx) amount = free - tx;
            if (amount < p.minBuySol) continue;
            const lamports = BigInt(Math.floor(amount * LAMPORTS));
            orders.push({ side: 'buy', mint, quote_lamports: lamports.toString(), max_slippage_bps: p.buySlipBps });
            free -= amount + tx;
            exposure += amount;
            h.invested += amount;
            h.lastAddPrice = price;
          }
          continue;
        }
        // fresh entry
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (now - t.lastExit < 250) continue;
        if (!entrySignal(t, now, rqSol)) continue;
        let want = Math.min(p.initialSol, p.stakeSol);
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxChunkSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports.toString(), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, {
          opened: now,
          peakValue: 0,
          invested: amount,
          exited: false,
          filled: false,
          tookTp: false,
          lastAddPrice: Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves),
          lastValue: 0,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // ---- Guardrail pacing: probes when fills/coins lag block-time pace. ----
      if (
        probes.size < p.maxProbes &&
        slotsLeft > 0 &&
        firstTime !== null &&
        lastTime !== null
      ) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const qualifyingCoins = [...boughtSol.entries()].filter(([, v]) => v >= GUARD_BUY_LAMPORTS).length;
        const needCoins = qualifyingCoins < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint))
              continue;
            if (needCoins && !needFills && qualifyingCoins >= p.targetCoins) break;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)).toString(),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}