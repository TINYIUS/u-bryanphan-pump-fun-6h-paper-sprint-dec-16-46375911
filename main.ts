// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
// Deterministic momentum scalper: broad distinct-buyer flow entries on young
// bonding curves, hard stop-loss, staged take-profits, trailing stop and
// time exits. Only event timestamps/slots drive decisions, so two runs over
// the same window produce byte-identical order logs.

const LAMPORTS = 1_000_000_000;
const WINDOW_SEC = 6 * 3600;

interface Trade {
  ts: number;
  buy: boolean;
  sol: number; // lamports
  user: string;
}

interface Coin {
  mint: string;
  creator: string;
  firstTs: number;
  firstPrice: number;
  price: number; // lamports per token unit, from virtual reserves
  realReserve: number; // lamports
  complete: boolean;
  trades: Trade[];
  priceHist: { ts: number; price: number }[];
  lastTs: number;
}

interface PosState {
  entryTs: number;
  peakRatio: number;
  halfSold: boolean;
  stopArmed: boolean;
}

const coins = new Map<string, Coin>();
const posState = new Map<string, PosState>();
const entriesPerMint = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const boughtMints = new Set<string>(); // buy fill >= 0.01 SOL
const roundTripMints = new Set<string>();

let startTs = 0;
let nowTs = 0;
let orderSeq = 0;
let peakEquity = 10 * LAMPORTS;
let maxPositions = 5;
let maxOrders = 16;
let reserveCapBps = 100;

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
}

function getCoin(mint: string, ts: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: "",
      firstTs: ts,
      firstPrice: 0,
      price: 0,
      realReserve: 0,
      complete: false,
      trades: [],
      priceHist: [],
      lastTs: ts,
    };
    coins.set(mint, c);
  }
  return c;
}

function notePrice(c: Coin, ts: number, vSol: number, vTok: number, real: number): void {
  if (vSol > 0 && vTok > 0) {
    c.price = vSol / vTok;
    if (c.firstPrice === 0) c.firstPrice = c.price;
    const last = c.priceHist[c.priceHist.length - 1];
    if (!last || ts - last.ts >= 5) c.priceHist.push({ ts, price: c.price });
    while (c.priceHist.length > 2 && ts - c.priceHist[0].ts > 300) c.priceHist.shift();
  }
  if (real > 0) c.realReserve = real;
  c.lastTs = ts;
}

function priceAgo(c: Coin, ts: number, agoSec: number): number {
  let best = 0;
  for (const p of c.priceHist) {
    if (p.ts <= ts - agoSec) best = p.price;
    else break;
  }
  return best;
}

interface Flow {
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  topBuyerSol: number;
  creatorSellSol: number;
}

function flow(c: Coin, ts: number, spanSec: number): Flow {
  const f: Flow = { buyers: new Set(), buySol: 0, sellSol: 0, topBuyerSol: 0, creatorSellSol: 0 };
  const perBuyer = new Map<string, number>();
  for (const t of c.trades) {
    if (t.ts < ts - spanSec) continue;
    if (t.buy) {
      f.buyers.add(t.user);
      f.buySol += t.sol;
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      f.sellSol += t.sol;
      if (c.creator && t.user === c.creator) f.creatorSellSol += t.sol;
    }
  }
  for (const v of perBuyer.values()) if (v > f.topBuyerSol) f.topBuyerSol = v;
  return f;
}

function prune(c: Coin, ts: number): void {
  while (c.trades.length > 0 && ts - c.trades[0].ts > 180) c.trades.shift();
}

interface Order {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function nextId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

// Largest token amount whose expected proceeds stay under the reserve cap.
function cappedTokens(c: Coin, wantTokens: number): number {
  if (c.price <= 0 || c.realReserve <= 0) return wantTokens;
  const capLamports = (c.realReserve * reserveCapBps * 0.85) / 10000;
  const capTokens = capLamports / c.price;
  return Math.min(wantTokens, capTokens);
}

function sellOrder(c: Coin, tokens: number, slippageBps: number): Order | null {
  const amt = Math.floor(cappedTokens(c, tokens));
  if (amt <= 0) return null;
  return {
    side: "sell",
    client_id: nextId(),
    mint: c.mint,
    token_amount: String(amt),
    max_slippage_bps: slippageBps,
  };
}

interface Position {
  mint: string;
  tokens: number;
  cost: number; // lamports
}

function exitOrders(positions: Position[], remainingSec: number): Order[] {
  const orders: Order[] = [];
  const flatten = remainingSec <= 240;
  for (const pos of positions) {
    const c = coins.get(pos.mint);
    if (!c || c.price <= 0 || pos.cost <= 0) continue;
    let st = posState.get(pos.mint);
    if (!st) {
      st = { entryTs: nowTs, peakRatio: 1, halfSold: false, stopArmed: false };
      posState.set(pos.mint, st);
    }
    const value = pos.tokens * c.price;
    const ratio = value / pos.cost;
    if (ratio > st.peakRatio) st.peakRatio = ratio;
    const heldSec = nowTs - st.entryTs;

    let sellFrac = 0;
    let slip = 2000;
    if (flatten || c.complete) {
      sellFrac = 1;
      slip = 4000;
    } else if (ratio <= 0.84) {
      sellFrac = 1; // -16% hard stop
      slip = 3500;
    } else if (ratio >= 2.6) {
      sellFrac = 1; // +160% take all
    } else if (st.peakRatio >= 1.35 && ratio <= st.peakRatio * 0.74) {
      sellFrac = 1; // trailing stop: armed +35%, 26% giveback
      slip = 3000;
    } else if (!st.halfSold && ratio >= 1.55) {
      sellFrac = 0.5; // +55% sell half
      st.halfSold = true;
    } else if (heldSec >= 1500) {
      sellFrac = 1; // 25-minute time exit
      slip = 3000;
    } else if (heldSec >= 720 && ratio < 1.08) {
      sellFrac = 1; // 12-minute dead-money exit
      slip = 3000;
    }
    if (sellFrac > 0 && orders.length < maxOrders) {
      const o = sellOrder(c, pos.tokens * sellFrac, slip);
      if (o) orders.push(o);
    }
  }
  return orders;
}

interface Candidate {
  coin: Coin;
  score: number;
}

function entryCandidates(
  held: Set<string>,
  remainingSec: number,
  drawdown: number,
): Candidate[] {
  const out: Candidate[] = [];
  if (remainingSec <= 1200) return out; // no entries in the last 20 minutes
  if (drawdown >= 0.42) return out; // drawdown brake: stop entering
  // Loosen filters late if we still owe the 20 distinct round trips.
  const needTrips = roundTripMints.size < 20;
  const loose = needTrips && remainingSec < 5400;
  const minBuyers = loose ? 4 : 6;
  const minBuySol = (loose ? 0.6 : 1.2) * LAMPORTS;
  const minRatio = loose ? 1.3 : 1.8;

  for (const c of coins.values()) {
    if (c.complete || c.price <= 0) continue;
    if (held.has(c.mint)) continue;
    if ((entriesPerMint.get(c.mint) ?? 0) >= 2) continue;
    if ((cooldownUntil.get(c.mint) ?? 0) > nowTs) continue;
    const age = nowTs - c.firstTs;
    if (age < 15 || age > 1500) continue;
    if (c.realReserve < 3 * LAMPORTS || c.realReserve > 65 * LAMPORTS) continue;
    if (nowTs - c.lastTs > 30) continue; // stale tape
    if (c.firstPrice > 0 && c.price > c.firstPrice * 3.2) continue; // already ran
    const f = flow(c, nowTs, 60);
    if (f.buyers.size < minBuyers) continue;
    if (f.buySol < minBuySol) continue;
    if (f.buySol < f.sellSol * minRatio) continue;
    if (f.topBuyerSol > f.buySol * 0.45) continue; // one whale, not breadth
    if (f.creatorSellSol > f.buySol * 0.25) continue; // creator dumping
    const p45 = priceAgo(c, nowTs, 45);
    if (p45 > 0 && c.price <= p45) continue; // must be rising over 45s
    const p15 = priceAgo(c, nowTs, 15);
    if (p15 > 0 && c.price < p15 * 0.97) continue; // rolling over now
    const breadth = Math.min(f.buyers.size, 20) / 20;
    const pressure = Math.min(f.buySol / (6 * LAMPORTS), 1);
    const ratioScore = Math.min(f.buySol / Math.max(f.sellSol, 1), 6) / 6;
    const momentum = p45 > 0 ? Math.min(c.price / p45 - 1, 0.6) / 0.6 : 0;
    const score = breadth * 3 + pressure * 2 + ratioScore * 2 + momentum * 2;
    out.push({ coin: c, score });
  }
  out.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
  return out;
}

function handleBatch(msg: any): Order[] {
  const events: any[] = Array.isArray(msg.events) ? msg.events : [];
  for (const ev of events) {
    const ts = num(ev.timestamp);
    if (ts > 0) {
      if (startTs === 0) startTs = ts;
      if (ts > nowTs) nowTs = ts;
    }
    if (ev.event === "CreateEvent") {
      const c = getCoin(ev.mint, ts);
      c.creator = ev.creator ?? ev.user ?? "";
      notePrice(c, ts, num(ev.virtual_sol_reserves), num(ev.virtual_token_reserves), 0);
    } else if (ev.event === "TradeEvent") {
      const c = getCoin(ev.mint, ts);
      if (!c.creator && ev.creator) c.creator = ev.creator;
      notePrice(
        c,
        ts,
        num(ev.virtual_sol_reserves),
        num(ev.virtual_token_reserves),
        num(ev.real_sol_reserves),
      );
      c.trades.push({ ts, buy: !!ev.is_buy, sol: num(ev.sol_amount), user: ev.user ?? "" });
      prune(c, ts);
    } else if (ev.event === "CompleteEvent") {
      const c = getCoin(ev.mint, ts);
      c.complete = true;
    }
  }
  const marks: any[] = Array.isArray(msg.marks) ? msg.marks : [];
  for (const m of marks) {
    const c = coins.get(m.mint);
    if (c) {
      notePrice(
        c,
        nowTs,
        num(m.virtual_quote_reserves),
        num(m.virtual_token_reserves),
        num(m.real_quote_reserves),
      );
    }
  }
  const fills: any[] = Array.isArray(msg.fills) ? msg.fills : [];
  for (const f of fills) {
    if (f.status !== "filled") continue;
    if (f.side === "buy" && num(f.quote_lamports) >= 0.01 * LAMPORTS) {
      boughtMints.add(f.mint);
    }
    if (f.side === "sell" && boughtMints.has(f.mint)) {
      roundTripMints.add(f.mint);
    }
  }

  const account = msg.account ?? {};
  const cash = num(account.cash_lamports);
  const positions: Position[] = (Array.isArray(account.positions) ? account.positions : []).map(
    (p: any) => ({ mint: p.mint, tokens: num(p.token_amount), cost: num(p.cost_lamports) }),
  );
  const held = new Set(positions.map((p) => p.mint));
  for (const mint of [...posState.keys()]) {
    if (!held.has(mint)) {
      posState.delete(mint);
      cooldownUntil.set(mint, nowTs + 600);
    }
  }

  let equity = cash;
  for (const pos of positions) {
    const c = coins.get(pos.mint);
    equity += c && c.price > 0 ? pos.tokens * c.price : pos.cost;
  }
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const elapsed = startTs > 0 ? nowTs - startTs : 0;
  const remainingSec = Math.max(0, WINDOW_SEC - elapsed);

  const orders = exitOrders(positions, remainingSec);

  const slotsFree = maxPositions - positions.length;
  if (slotsFree > 0 && orders.length < maxOrders) {
    const sizeScale = drawdown >= 0.25 ? 0.5 : 1;
    let buys = 0;
    for (const cand of entryCandidates(held, remainingSec, drawdown)) {
      if (buys >= Math.min(2, slotsFree)) break;
      if (orders.length >= maxOrders) break;
      const c = cand.coin;
      const capLamports = (c.realReserve * reserveCapBps * 0.85) / 10000;
      // Urgency tiers: only the strongest flow earns the full 0.25 SOL ticket.
      const ticket = cand.score >= 5.5 ? 0.25 : cand.score >= 4 ? 0.18 : 0.12;
      let size = Math.min(ticket * LAMPORTS * sizeScale, capLamports);
      if (size < 0.05 * LAMPORTS) size = Math.min(0.05 * LAMPORTS, capLamports);
      if (size < 0.02 * LAMPORTS) continue;
      if (size > cash * 0.4) size = cash * 0.4;
      if (size < 0.02 * LAMPORTS) continue;
      orders.push({
        side: "buy",
        client_id: nextId(),
        mint: c.mint,
        quote_lamports: String(Math.floor(size)),
        max_slippage_bps: 1500,
      });
      entriesPerMint.set(c.mint, (entriesPerMint.get(c.mint) ?? 0) + 1);
      if (!posState.has(c.mint)) {
        posState.set(c.mint, { entryTs: nowTs, peakRatio: 1, halfSold: false, stopArmed: false });
      }
      buys += 1;
    }
  }
  return orders.slice(0, maxOrders);
}

function main(): void {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buf += chunk;
    let idx = buf.indexOf("\n");
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      idx = buf.indexOf("\n");
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === "hello") {
        const caps = msg.caps ?? {};
        if (caps.max_open_positions) maxPositions = caps.max_open_positions;
        if (caps.max_orders_per_batch) maxOrders = caps.max_orders_per_batch;
        if (caps.max_order_bps_of_real_reserve) reserveCapBps = caps.max_order_bps_of_real_reserve;
        const cap = num(msg.capital?.lamports);
        if (cap > 0) peakEquity = cap;
      } else if (msg.type === "batch") {
        const orders = handleBatch(msg);
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      } else if (msg.type === "done") {
        process.exit(0);
      }
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

main();
