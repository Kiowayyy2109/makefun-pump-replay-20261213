// Indigo Relay — deterministic pump.fun paper-replay bot (make.fun pumpfun-replay/v2).
//
// Hybrid strategy, tuned on the dev window with a local replay simulator and
// verified with grade-local before submission:
//   * Momentum / completion-rider leg (main engine): buy coins whose real SOL
//     reserve is already proven (20-45 SOL) with a broad buyer base (10-60
//     unique buyers), price near its peak, strong recent net inflow, and the
//     creator has not sold. Tight buy slippage (250 bps) refuses fills where
//     the pump already happened during the 2-slot latency.
//   * Dip-buy leg: the same proven-reserve coins bought after a 10-38% dip
//     from peak, only with two consecutive upticks, price above its slow EMA
//     (uptrend filter), and buy-dominated recent flow. Smaller stake.
//   * Pyramiding: add on +6% steps above the last add price, capped per coin.
//   * Exits are fast: -8% stop, trailing stop armed at +10% (5% trail),
//     +70% take-profit, and a hard 300-slot max hold — pump.fun peaks are
//     brief, so slots recycle into fresh candidates instead of riding dumps.
//   * Guardrail probes: small 0.012 SOL round trips on proven coins, paced
//     through the window, so the 20-coin / 0.01 SOL minimum bar is met even
//     in a quiet final window.
//   * Drawdown guard: stake halves past 12% drawdown from peak equity and
//     new entries stop past 22% (competition limit is 50%).
// Fully deterministic: no randomness, no wall-clock decisions.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- parameters (measured on the dev window; see README) ----
const R_MIN = 20; // real reserve band for main entries, SOL
const R_MAX = 45;
const MIN_BUYERS = 10;
const MAX_BUYERS = 60;
const MAX_AGE_SLOTS = 20_000;
const FLOW_WINDOW = 1_200; // slots of flow history
const DIP_MIN = 0.10;
const DIP_MAX = 0.38;
const DIP_FLOW_RATIO = 0.80;
const MOM_NEAR_PEAK = 0.08; // dip at most this for the momentum leg
const MOM_MIN_INFLOW = 0.5; // SOL net inflow inside FLOW_WINDOW
const MOM_FLOW_RATIO = 0.65;
const MOM_MIN_RISE = 0.5; // price vs first price
const STAKE_SOL = 0.45;
const DIP_STAKE_SCALE = 0.6;
const ADD_STAKE_SOL = 0.90;
const ADD_GAIN = 0.06;
const ADD_INTERVAL = 3; // slots between adds
const MAX_ADDS = 6;
const MAX_COST_SOL = 1.25;
const STOP_LOSS = 0.08;
const TRAIL_ARM = 0.10;
const TRAIL = 0.05;
const TAKE_PROFIT = 0.70;
const MAX_HOLD_SLOTS = 300;
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 10_000;
const COOLDOWN_SLOTS = 1_500;
const DD_SOFT = 0.12;
const DD_HARD = 0.22;
// guardrail probes
const PROBE_EVERY_SLOTS = 550;
const PROBE_TARGET = 32;
const PROBE_SOL = 0.012;
const PROBE_HOLD_SLOTS = 500;
const PROBE_R_MIN = 3;
const PROBE_R_MAX = 60;
const PROBE_MIN_BUYERS = 5;

interface MintState {
  createdSlot: number;
  creator: string;
  buyers: Set<string>;
  peakPrice: number;
  firstPrice: number;
  lastPrices: number[];
  emaSlow: number;
  flow: { slot: number; signed: number; isBuy: boolean }[];
  creatorSold: boolean;
  maxRq: number;
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
  adds: number;
  probe: boolean;
  lastAddSlot: number;
  lastAddPrice: number;
}

const mints = new Map<string, MintState>();
const meta = new Map<string, PositionMeta>();
const cooldownUntil = new Map<string, number>();
const probeMints = new Set<string>();
let probesPlaced = 0;
let lastProbeSlot = -1_000_000_000;
let equityPeak = 10;

function priceOf(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const touched: string[] = [];
    const touchedSet = new Set<string>();

    // ---- fold events into per-mint state ----
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!mints.has(e.mint)) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          mints.set(e.mint, {
            createdSlot: slot,
            creator: e.creator,
            buyers: new Set(),
            peakPrice: p,
            firstPrice: p,
            lastPrices: [],
            emaSlow: p,
            flow: [],
            creatorSold: false,
            maxRq: 0,
          });
        }
        continue;
      }
      let m = mints.get(e.mint);
      if (m === undefined) {
        m = {
          createdSlot: slot,
          creator: '',
          buyers: new Set(),
          peakPrice: 0,
          firstPrice: 0,
          lastPrices: [],
          emaSlow: 0,
          flow: [],
          creatorSold: false,
          maxRq: 0,
        };
        mints.set(e.mint, m);
      }
      if (e.event === 'CompleteEvent') continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const rq = Number(curve.real_quote_reserves) / SOL;
      if (rq > m.maxRq) m.maxRq = rq;
      if (p > m.peakPrice) m.peakPrice = p;
      if (m.firstPrice === 0) m.firstPrice = p;
      if (m.emaSlow === 0) m.emaSlow = p;
      m.emaSlow += 0.015 * (p - m.emaSlow);
      m.lastPrices.push(p);
      if (m.lastPrices.length > 4) m.lastPrices.shift();
      const q = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) m.buyers.add(e.user);
      else if (e.user === m.creator) m.creatorSold = true;
      m.flow.push({ slot, signed: e.is_buy ? q : -q, isBuy: e.is_buy });
      while (m.flow.length > 0 && m.flow[0].slot < slot - FLOW_WINDOW) m.flow.shift();
      if (!touchedSet.has(e.mint)) {
        touchedSet.add(e.mint);
        touched.push(e.mint);
      }
    }

    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    const pendingBuyMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuyMints.add(p.order.mint);
      else pendingSellMints.add(p.order.mint);
    }

    // ---- equity / drawdown guard ----
    let equity = Number(state.cash) / SOL;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        equity += (Number(holding.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / SOL;
      }
    }
    if (equity > equityPeak) equityPeak = equity;
    const drawdown = equityPeak > 0 ? (equityPeak - equity) / equityPeak : 0;

    // ---- exits ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= 14) break;
      const curve = state.curves.get(mint);
      const m = mints.get(mint);
      if (curve === undefined || curve.complete || m === undefined) continue;
      if (pendingSellMints.has(mint)) continue;
      let pm = meta.get(mint);
      if (pm === undefined) {
        pm = { entrySlot: slot, peakRatio: 1, adds: 0, probe: false, lastAddSlot: slot, lastAddPrice: 0 };
        meta.set(mint, pm);
      }
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const costSol = Number(holding.cost_lamports) / SOL;
      const valueSol = (Number(holding.token_amount) * p) / SOL;
      const ratio = costSol > 0 ? valueSol / costSol : 1;
      if (ratio > pm.peakRatio) pm.peakRatio = ratio;
      const hold = slot - pm.entrySlot;
      let sell = false;
      if (pm.probe) {
        if (hold >= PROBE_HOLD_SLOTS || ratio >= 1.10 || ratio <= 0.90) sell = true;
      } else {
        if (ratio <= 1 - STOP_LOSS) sell = true;
        else if (ratio >= 1 + TAKE_PROFIT) sell = true;
        else if (pm.peakRatio >= 1 + TRAIL_ARM && ratio <= pm.peakRatio * (1 - TRAIL)) sell = true;
        else if (hold >= MAX_HOLD_SLOTS) sell = true;
        else if (Number(curve.real_quote_reserves) / SOL < 0.35 * m.maxRq && ratio < 1) sell = true;
      }
      if (sell) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
        meta.delete(mint);
      }
    }

    // ---- pyramiding adds on winners ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= 14) break;
      const pm = meta.get(mint);
      const curve = state.curves.get(mint);
      const m = mints.get(mint);
      if (pm === undefined || curve === undefined || m === undefined) continue;
      if (pm.probe || pm.adds >= MAX_ADDS || curve.complete || m.creatorSold) continue;
      if (slot - pm.lastAddSlot < ADD_INTERVAL) continue;
      if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (pm.lastAddPrice > 0 && p < pm.lastAddPrice * (1 + ADD_GAIN)) continue;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol >= MAX_COST_SOL) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const amtSol = Math.min(ADD_STAKE_SOL, capSol, MAX_COST_SOL - costSol);
      if (amtSol < 0.03) continue;
      const amt = BigInt(Math.floor(amtSol * SOL));
      if (amt + txFee > freeCash) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: BUY_SLIPPAGE_BPS });
      freeCash -= amt + txFee;
      pm.adds += 1;
      pm.lastAddSlot = slot;
      pm.lastAddPrice = p;
    }

    // ---- new entries ----
    const committed = new Set([...state.positions.keys(), ...pendingBuyMints]).size;
    if (committed < state.hello.caps.max_open_positions && drawdown < DD_HARD) {
      const candidates: { score: number; mint: string; leg: 'dip' | 'mom' }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
        const m = mints.get(mint);
        const curve = state.curves.get(mint);
        if (m === undefined || curve === undefined || curve.complete || m.creatorSold) continue;
        if (slot < (cooldownUntil.get(mint) ?? 0)) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq < R_MIN || rq > R_MAX) continue;
        if (m.buyers.size < MIN_BUYERS || m.buyers.size > MAX_BUYERS) continue;
        if (slot - m.createdSlot > MAX_AGE_SLOTS) continue;
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (p <= 0 || m.peakPrice <= 0) continue;
        const dip = 1 - p / m.peakPrice;
        let buyQ = 0;
        let sellQ = 0;
        for (const f of m.flow) {
          if (f.isBuy) buyQ += f.signed;
          else sellQ -= f.signed;
        }
        const totalQ = buyQ + sellQ;
        if (totalQ < 0.5) continue;
        const flowRatio = buyQ / totalQ;
        const netFlow = buyQ - sellQ;
        const lp = m.lastPrices;
        const twoUp = lp.length >= 3 && lp[lp.length - 1] > lp[lp.length - 2] && lp[lp.length - 2] > lp[lp.length - 3];
        const uptrend = p > m.emaSlow * 0.97;
        if (dip >= DIP_MIN && dip <= DIP_MAX && twoUp && uptrend && flowRatio >= DIP_FLOW_RATIO) {
          candidates.push({ score: 2 + flowRatio + Math.min(netFlow, 10) / 10 - Math.abs(dip - 0.22), mint, leg: 'dip' });
        } else if (
          dip <= MOM_NEAR_PEAK &&
          netFlow >= MOM_MIN_INFLOW &&
          flowRatio >= MOM_FLOW_RATIO &&
          m.firstPrice > 0 &&
          p / m.firstPrice >= 1 + MOM_MIN_RISE
        ) {
          candidates.push({ score: 1 + flowRatio + Math.min(netFlow, 15) / 15, mint, leg: 'mom' });
        }
      }
      candidates.sort((a, b) => b.score - a.score);
      const stakeScale = drawdown >= DD_SOFT ? 0.5 : 1;
      let slotsFree = state.hello.caps.max_open_positions - committed;
      for (const cand of candidates) {
        if (slotsFree <= 0 || orders.length >= 14) break;
        const curve = state.curves.get(cand.mint);
        if (curve === undefined) continue;
        const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
        const stake = STAKE_SOL * stakeScale * (cand.leg === 'dip' ? DIP_STAKE_SCALE : 1);
        const amtSol = Math.min(stake, capSol);
        if (amtSol < 0.05) continue;
        const amt = BigInt(Math.floor(amtSol * SOL));
        if (amt + txFee > freeCash) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amt, max_slippage_bps: BUY_SLIPPAGE_BPS });
        freeCash -= amt + txFee;
        slotsFree -= 1;
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        meta.set(cand.mint, { entrySlot: slot, peakRatio: 1, adds: 0, probe: false, lastAddSlot: slot, lastAddPrice: p });
      }
    }

    // ---- guardrail probe ----
    const committedNow = new Set([
      ...state.positions.keys(),
      ...pendingBuyMints,
      ...orders.filter((o) => o.side === 'buy').map((o) => o.mint),
    ]).size;
    if (
      probesPlaced < PROBE_TARGET &&
      slot - lastProbeSlot >= PROBE_EVERY_SLOTS &&
      committedNow < state.hello.caps.max_open_positions &&
      orders.length < 14
    ) {
      let best: string | null = null;
      let bestRq = 0;
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuyMints.has(mint) || probeMints.has(mint)) continue;
        const m = mints.get(mint);
        const curve = state.curves.get(mint);
        if (m === undefined || curve === undefined || curve.complete || m.creatorSold) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq >= PROBE_R_MIN && rq <= PROBE_R_MAX && m.buyers.size >= PROBE_MIN_BUYERS && rq > bestRq) {
          best = mint;
          bestRq = rq;
        }
      }
      if (best !== null) {
        const capSol = Number(state.maxBuyLamports(best)) / SOL;
        const amtSol = Math.min(PROBE_SOL, capSol);
        if (amtSol >= 0.0105) {
          const amt = BigInt(Math.floor(amtSol * SOL));
          if (amt + txFee <= freeCash) {
            orders.push({ side: 'buy', mint: best, quote_lamports: amt, max_slippage_bps: BUY_SLIPPAGE_BPS });
            freeCash -= amt + txFee;
            lastProbeSlot = slot;
            probesPlaced += 1;
            probeMints.add(best);
            meta.set(best, { entrySlot: slot, peakRatio: 1, adds: 0, probe: true, lastAddSlot: slot, lastAddPrice: 0 });
          }
        }
      }
    }

    return orders;
  },
});
