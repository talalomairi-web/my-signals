/* Edge engine: rules that held up on real Capital.com data across whole groups of markets
   (chosen on older data, confirmed on the most recent 40 % they never saw, spreads and overnight fees included).
   - FX dips/bounces, 4h:      RSI(3) < 15 in an uptrend (price above the 200-bar average) -> BUY, > 85 in a downtrend -> SELL.
                               Stop 3 ATR, take-profit 1R; closes early when a bar closes back past the 5-bar average; out after 15 bars.
                               Test: 741 trades on 4 pairs, 67 % winners, +0.055R each, all 4 pairs positive.
   - Index dips, 1 day:        RSI(2) < 10 while above the 200-day average -> BUY only. Same exits.
                               Test: 608 trades on 5 indices, 69 % winners, +0.05R each.
   - Gold trend, 4h:           close beyond the 40-bar high/low in the direction of the 200-bar average.
                               Stop 3 ATR, then trailed at the 15-bar low/high. Take-profit 6R.
                               Test: 91 trades, +0.38R each, positive on old and recent data.            */
'use strict';
const MARKETS = [
  { id: 'eurusd', cap: 'EURUSD', name: 'Euro', tf: '4h', rule: 'mr', p: { k: 3, lo: 15, x: 5, st: 3, side: 0 }, grp: 'fx', news: 'eur' },
  { id: 'gbpusd', cap: 'GBPUSD', name: 'British pound', tf: '4h', rule: 'mr', p: { k: 3, lo: 15, x: 5, st: 3, side: 0 }, grp: 'fx' },
  { id: 'usdjpy', cap: 'USDJPY', name: 'Japanese yen', tf: '4h', rule: 'mr', p: { k: 3, lo: 15, x: 5, st: 3, side: 0 }, grp: 'fx' },
  { id: 'audusd', cap: 'AUDUSD', name: 'Australian dollar', tf: '4h', rule: 'mr', p: { k: 3, lo: 15, x: 5, st: 3, side: 0 }, grp: 'fx' },
  { id: 'ustech', cap: 'US100', name: 'US Tech 100', tf: '1d', rule: 'mr', p: { k: 2, lo: 10, x: 5, st: 3, side: 1 }, grp: 'idx' },
  { id: 'us500', cap: 'US500', name: 'US 500', tf: '1d', rule: 'mr', p: { k: 2, lo: 10, x: 5, st: 3, side: 1 }, grp: 'idx' },
  { id: 'de40', cap: 'DE40', name: 'Germany 40', tf: '1d', rule: 'mr', p: { k: 2, lo: 10, x: 5, st: 3, side: 1 }, grp: 'idx' },
  { id: 'uk100', cap: 'UK100', name: 'UK 100', tf: '1d', rule: 'mr', p: { k: 2, lo: 10, x: 5, st: 3, side: 1 }, grp: 'idx' },
  { id: 'j225', cap: 'J225', name: 'Japan 225', tf: '1d', rule: 'mr', p: { k: 2, lo: 10, x: 5, st: 3, side: 1 }, grp: 'idx' },
  { id: 'gold', cap: 'GOLD', name: 'Gold', tf: '4h', rule: 'trend', p: { n: 40, x: 15, st: 3, tp: 6 }, grp: 'metals', news: 'gold' },
];
const EPICS = new Set(MARKETS.map(m => m.cap));
const MAXBARS = 15, TFMS = { '4h': 4 * 36e5, '1d': 864e5 };

// indicators (same formulas as the test lab)
const sma = (a, n) => { const o = Array(a.length).fill(null); let s = 0; for (let i = 0; i < a.length; i++) { s += a[i]; if (i >= n) s -= a[i - n]; if (i >= n - 1) o[i] = s / n; } return o; };
const atr = (R, n) => { const o = Array(R.length).fill(null); let a = null; for (let i = 1; i < R.length; i++) { const tr = Math.max(R[i].h - R[i].l, Math.abs(R[i].h - R[i - 1].c), Math.abs(R[i].l - R[i - 1].c)); a = a == null ? tr : (a * (n - 1) + tr) / n; if (i >= n) o[i] = a; } return o; };
const rsi = (a, n) => { const o = Array(a.length).fill(null); let g = 0, l = 0; for (let i = 1; i < a.length; i++) { const d = a[i] - a[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0); if (i <= n) { g += up / n; l += dn / n; if (i === n) o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); } else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); } } return o; };
const hh = (R, i, n) => { let v = -Infinity; for (let k = i - n; k < i; k++) v = Math.max(v, R[k].h); return v; };
const ll = (R, i, n) => { let v = Infinity; for (let k = i - n; k < i; k++) v = Math.min(v, R[k].l); return v; };

// signal on closed bar i (or null)
function signal(m, R, i) {
  const c = R.map(k => k.c), a = atr(R, 20), s200 = sma(c, 200); if (a[i] == null || s200[i] == null) return null;
  const p = m.p;
  if (m.rule === 'mr') {
    const r = rsi(c, p.k); if (r[i] == null) return null; const up = c[i] > s200[i];
    const d = up && r[i] < p.lo ? 1 : !up && r[i] > 100 - p.lo ? -1 : 0; if (!d || (p.side === 1 && d < 0)) return null;
    return { d, e: c[i], sl: c[i] - d * p.st * a[i], t: R[i].t, why: `RSI(${p.k}) ${r[i].toFixed(0)} ${d > 0 ? 'in an uptrend - a sharp dip' : 'in a downtrend - a sharp bounce'}` };
  }
  if (i < p.n + 1) return null;
  const H = hh(R, i, p.n), L = ll(R, i, p.n), d = c[i] > H ? 1 : c[i] < L ? -1 : 0; if (!d || d * (c[i] - s200[i]) < 0) return null;
  return { d, e: c[i], sl: c[i] - d * p.st * a[i], t: R[i].t, why: `closed ${d > 0 ? 'above the 40-bar high' : 'below the 40-bar low'} with the trend` };
}

module.exports = function makeEdge(D) {
  const { cj, capConfirm, capital, ntfy, S, env, log } = D;
  const RISK = Math.min(Math.max(+(env.EDGE_RISK || 2) || 2, 0.1), 10), HEAT = +(env.EDGE_HEAT || 10) || 10;
  const GMAX = { fx: +(env.EDGE_FX_MAX || 4), idx: +(env.EDGE_IDX_MAX || 4), metals: +(env.EDGE_METALS_MAX || 2) };
  const ON = String(env.EDGE_TRADE || 'on').toLowerCase() === 'on';
  S.edge = S.edge || {}; S.edge.trades = S.edge.trades || []; S.edge.done = S.edge.done || {};
  const P = (x, dg) => +(+x).toFixed(dg);

  async function run() {
    if (!ON || !D.ready()) return;
    const CEQ = D.equity();
    const pos = (await cj('GET', '/api/v1/positions')).positions || [];
    const byId = new Map(pos.map(x => [x.position.dealId, x]));
    // currency -> USD for sizing (UK100 in GBP, DE40 in EUR, J225 and USDJPY in JPY)
    const fx = {}; try { const j = await cj('GET', '/api/v1/markets?epics=EURUSD,GBPUSD,USDJPY'); for (const x of j.marketDetails || []) fx[x.instrument.epic] = (+x.snapshot.bid + +x.snapshot.offer) / 2; } catch (e) { }
    const toUSD = cur => cur === 'USD' ? 1 : cur === 'EUR' ? fx.EURUSD : cur === 'GBP' ? fx.GBPUSD : cur === 'JPY' && fx.USDJPY ? 1 / fx.USDJPY : null;
    let heat = 0; const gh = {};
    const cache = {}; const bars = async m => cache[m.cap] || (cache[m.cap] = await capital(m.cap, m.tf, 400));

    // 1. manage open trades
    for (const t of S.edge.trades.filter(t => t.open)) {
      const m = MARKETS.find(m => m.cap === t.epic); const x = byId.get(t.id);
      if (!x || !m) { t.open = false; t.closed = Date.now(); log(`${t.name}: trade closed at the broker (stop or take-profit)`); await ntfy(`Edge: ${t.name} ${t.d > 0 ? 'BUY' : 'SELL'} closed`, `Closed by its stop-loss or take-profit. Demo equity now $${CEQ.toFixed(2)}.`, { priority: 3, tags: ['checkered_flag'] }); continue; }
      heat += t.risk || RISK; gh[m.grp] = (gh[m.grp] || 0) + (t.risk || RISK);
      try {
        const R = await bars(m), c = R.map(k => k.c), n = R.length, after = R.filter(k => k.t > t.tsig);
        const mk = await cj('GET', '/api/v1/markets/' + encodeURIComponent(m.cap)), sn = mk.snapshot || {}, dg = sn.decimalPlacesFactor != null ? +sn.decimalPlacesFactor : 5, px = t.d > 0 ? +sn.bid : +sn.offer;
        const close = async why => { try { await cj('DELETE', '/api/v1/positions/' + encodeURIComponent(t.id)); t.open = false; t.closed = Date.now(); log(`${t.name}: closed - ${why}`); await ntfy(`Edge: ${t.name} closed`, why[0].toUpperCase() + why.slice(1) + '.', { priority: 3, tags: ['checkered_flag'] }); } catch (e) { log(`${t.name}: close failed - ${e.message}`); } };
        if (m.rule === 'mr') {
          const sx = sma(c, m.p.x), lastC = c[n - 1], lastS = sx[n - 1];
          if (after.some(k => { const j = R.indexOf(k); return sx[j] != null && (t.d > 0 ? k.c > sx[j] : k.c < sx[j]); })) { await close('a bar closed beyond the 5-bar average (the exit rule)'); continue; }
          if (after.length >= MAXBARS) { await close(`${MAXBARS} bars passed without reaching the target`); continue; }
          void lastC; void lastS; void px;
        } else {
          const tr = P(t.d > 0 ? ll(R, n, m.p.x) : hh(R, n, m.p.x), dg), sl = +x.position.stopLevel;
          if (t.d * (tr - sl) > 0) {
            if (px && t.d * (px - tr) <= 0) { await close('price is past the trailing stop'); continue; }
            const body = { guaranteedStop: false, stopLevel: tr }; if (x.position.profitLevel != null) body.profitLevel = +x.position.profitLevel;
            try { await cj('PUT', '/api/v1/positions/' + encodeURIComponent(t.id), body); log(`${t.name}: stop moved ${sl} -> ${tr} (15-bar ${t.d > 0 ? 'low' : 'high'})`); await ntfy(`Edge: ${t.name} stop moved`, `New stop ${tr} - locks in more of the move.`, { priority: 2 }); } catch (e) { log(`${t.name}: stop move failed - ${e.message}`); }
          }
        }
      } catch (e) { log(`${t.name}: manage failed - ${e.message}`); }
    }

    // 2. new entries
    for (const m of MARKETS) {
      try {
        if (S.edge.trades.some(t => t.open && t.epic === m.cap)) continue;
        if (pos.some(x => x.market && x.market.epic === m.cap)) { log(`${m.name}: skipped - another engine has a trade here`); continue; }
        const R = await bars(m), n = R.length; if (n < 260) { log(`${m.name}: not enough history`); continue; }
        if (Date.now() - R[n - 1].t > 3 * TFMS[m.tf] + 3 * 864e5) { log(`${m.name}: market closed`); continue; }
        // the signal may be on the last closed bar or the one before (the server runs every few hours)
        let sg = null; for (const i of [n - 1, n - 2]) { const s = module.exports.signal(m, R, i); if (s && !S.edge.done[m.cap + ':' + s.t]) { sg = Object.assign(s, { i }); break; } }
        if (!sg) { log(`${m.name}: no signal`); continue; }
        const key = m.cap + ':' + sg.t;
        if (m.rule === 'mr' && sg.i < n - 1) { const sx = sma(R.map(k => k.c), m.p.x), k = R[n - 1]; if (sg.d > 0 ? k.c > sx[n - 1] : k.c < sx[n - 1]) { S.edge.done[key] = 1; log(`${m.name}: signal already played out`); continue; } }
        const g = m.grp; if (heat + RISK > HEAT + 1e-9 || (gh[g] || 0) + RISK > (GMAX[g] || HEAT) + 1e-9) { log(`${m.name}: signal, but the risk budget is full`); continue; }
        const mk = await cj('GET', '/api/v1/markets/' + encodeURIComponent(m.cap)), sn = mk.snapshot || {}, dr = mk.dealingRules || {}, ins = mk.instrument || {};
        if (sn.marketStatus && sn.marketStatus !== 'TRADEABLE') { log(`${m.name}: signal, market not open now`); continue; }
        const ls = +ins.lotSize || 1, inc = (dr.minSizeIncrement && +dr.minSizeIncrement.value) || 0.01, mn = (dr.minDealSize && +dr.minDealSize.value) || inc;
        const dg = sn.decimalPlacesFactor != null ? +sn.decimalPlacesFactor : 5, px = sg.d > 0 ? +sn.offer : +sn.bid, conv = toUSD(ins.currency || 'USD');
        if (!(px > 0) || !conv) { log(`${m.name}: no price or currency rate`); continue; }
        const r = sg.d * (px - sg.sl); if (r <= 0) { S.edge.done[key] = 1; log(`${m.name}: price already past the stop`); continue; }
        let tp;
        tp = px + sg.d * (m.rule === 'mr' ? 1 : m.p.tp) * r; // dips: 1R (tested best with late runs); gold trend: 6R
        let z = Math.floor(CEQ * RISK / 100 / (r * ls * conv) / inc + 1e-9) * inc; z = +z.toFixed(8);
        if (z < mn) { log(`${m.name}: smallest size risks more than ${RISK}%, skipped`); continue; }
        const body = { epic: m.cap, direction: sg.d > 0 ? 'BUY' : 'SELL', size: z, guaranteedStop: false, stopLevel: P(sg.sl, dg), profitLevel: P(tp, dg) };
        const j = await cj('POST', '/api/v1/positions', body), id = await capConfirm(j.dealReference);
        S.edge.done[key] = 1; heat += RISK; gh[g] = (gh[g] || 0) + RISK;
        S.edge.trades.unshift({ id, epic: m.cap, name: m.name, d: sg.d, rule: m.rule, tsig: sg.t, t: Date.now(), e: px, sl: body.stopLevel, tp: body.profitLevel, size: z, risk: RISK, open: true });
        S.edge.trades = S.edge.trades.slice(0, 300);
        log(`${m.name}: ${body.direction} ${z} @ ~${P(px, dg)}, stop ${body.stopLevel}, take-profit ${body.profitLevel} (${sg.why})`);
        await ntfy(`Edge: ${body.direction} ${m.name} opened`, `${sg.why[0].toUpperCase() + sg.why.slice(1)}. Size ${z} at about ${P(px, dg)}, stop ${body.stopLevel}, take-profit ${body.profitLevel}${m.rule === 'mr' ? ' (or closes when price is back at the 5-bar average)' : ' (stop trails the 15-bar ' + (sg.d > 0 ? 'low' : 'high') + ')'}. Risk about ${RISK}% of the demo.`, { priority: 4, tags: [sg.d > 0 ? 'green_circle' : 'red_circle'] });
      } catch (e) { log(`${m.name}: ${e.message}`); }
    }
    // keep the done-list small
    const keys = Object.keys(S.edge.done); if (keys.length > 400) for (const k of keys.slice(0, keys.length - 400)) delete S.edge.done[k];
    log(`risk in use: ${heat.toFixed(1)}% of ${HEAT}% (fx ${(gh.fx || 0).toFixed(1)}%, indices ${(gh.idx || 0).toFixed(1)}%, gold ${(gh.metals || 0).toFixed(1)}%)`);
  }
  return { run, MARKETS, EPICS, signal };
};
module.exports.MARKETS = MARKETS; module.exports.EPICS = EPICS; module.exports.signal = signal;
