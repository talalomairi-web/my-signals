/* My Signals - strategy engine v2
   Used by the app (index.html) and by the alert server (bot.cjs), so both give the same signals.

   Strategy: trade WITH the trend, after a pullback, when price turns back in the trend direction.
     1. Trend: 50-average above 200-average and rising (buy) - or the mirror for sell.
     2. Bigger timeframe agrees (its 20-average on the same side of its 50-average, price on that side).
     3. Trend is strong enough: ADX 18 or more.
     4. Pullback: in the last 6 candles price came back to the 20-average and RSI cooled to 50 or less (buy).
     5. Trigger: the candle that just CLOSED broke the previous candle's high (buy), closed above the 20-average,
        and is not a huge chase candle.
     6. Stop-loss: under the pullback's lowest point (plus a small buffer), never closer than 0.8 ATR.
        If that stop would be wider than 2.5 ATR the setup is skipped.
   Every market is then BACKTESTED on its own recent candles (spread included). A setup is only shown as a trade
   when that market + timeframe has been profitable both in the older part and the newer part of the history.
*/
(function (root) {
  'use strict';

  /* ---------- indicators ---------- */
  function ema(a, n) {
    const o = new Array(a.length).fill(null), k = 2 / (n + 1);
    if (a.length < n) return o;
    let s = 0; for (let i = 0; i < n; i++) s += a[i];
    let e = s / n; o[n - 1] = e;
    for (let i = n; i < a.length; i++) { e = a[i] * k + e * (1 - k); o[i] = e; }
    return o;
  }
  function rsi(c, n) {
    n = n || 14; const o = new Array(c.length).fill(null); if (c.length <= n) return o;
    let g = 0, l = 0;
    for (let i = 1; i <= n; i++) { const d = c[i] - c[i - 1]; if (d > 0) g += d; else l -= d; }
    g /= n; l /= n; const f = () => l === 0 ? 100 : 100 - 100 / (1 + g / l); o[n] = f();
    for (let i = n + 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; o[i] = f(); }
    return o;
  }
  function trueRange(h, l, c) { return h.map((x, i) => i ? Math.max(x - l[i], Math.abs(x - c[i - 1]), Math.abs(l[i] - c[i - 1])) : x - l[i]); }
  function atr(h, l, c, n) {
    n = n || 14; const tr = trueRange(h, l, c), o = new Array(c.length).fill(null); if (c.length < n) return o;
    let a = 0; for (let i = 0; i < n; i++) a += tr[i]; a /= n; o[n - 1] = a;
    for (let i = n; i < c.length; i++) { a = (a * (n - 1) + tr[i]) / n; o[i] = a; }
    return o;
  }
  function adx(h, l, c, n) {
    n = n || 14; const len = c.length, o = new Array(len).fill(null); if (len < 2 * n + 1) return o;
    const tr = trueRange(h, l, c), pdm = new Array(len).fill(0), mdm = new Array(len).fill(0);
    for (let i = 1; i < len; i++) { const up = h[i] - h[i - 1], dn = l[i - 1] - l[i]; pdm[i] = up > dn && up > 0 ? up : 0; mdm[i] = dn > up && dn > 0 ? dn : 0; }
    let st = 0, sp = 0, sm = 0; for (let i = 1; i <= n; i++) { st += tr[i]; sp += pdm[i]; sm += mdm[i]; }
    const dx = []; const push = () => { const pdi = st ? 100 * sp / st : 0, mdi = st ? 100 * sm / st : 0; dx.push(pdi + mdi ? 100 * Math.abs(pdi - mdi) / (pdi + mdi) : 0); };
    push();
    for (let i = n + 1; i < len; i++) {
      st = st - st / n + tr[i]; sp = sp - sp / n + pdm[i]; sm = sm - sm / n + mdm[i]; push();
      if (dx.length === n) { o[i] = dx.reduce((x, y) => x + y, 0) / n; }
      else if (dx.length > n) { o[i] = (o[i - 1] * (n - 1) + dx[dx.length - 1]) / n; }
    }
    return o;
  }

  /* ---------- preparing a candle series ---------- */
  function prep(R) {
    const o = R.map(r => r.o), h = R.map(r => r.h), l = R.map(r => r.l), c = R.map(r => r.c), t = R.map(r => r.t);
    return { R, t, o, h, l, c, e20: ema(c, 20), e50: ema(c, 50), e200: ema(c, 200), rs: rsi(c, 14), at: atr(h, l, c, 14), ad: adx(h, l, c, 14) };
  }
  // direction of the bigger timeframe for every candle of the smaller one: 1 up, -1 down, 0 unclear
  function htfDirs(X, H, ms, hms) {
    const out = new Array(X.c.length).fill(null);
    if (!H || H.c.length < 60) return out;
    let j = -1;
    for (let i = 0; i < X.c.length; i++) {
      const closeT = X.t[i] + ms;
      while (j + 1 < H.t.length && H.t[j + 1] + hms <= closeT) j++;
      if (j < 50 || H.e50[j] == null) { out[i] = null; continue; }
      const x = H.c[j], a = H.e20[j], b = H.e50[j];
      out[i] = x > b && a > b ? 1 : x < b && a < b ? -1 : 0;
    }
    return out;
  }

  /* ---------- the setup ---------- */
  const LOOK = 6;
  function setupAt(X, i, hdir) {
    if (i < 210 || X.e200[i] == null || X.ad[i] == null || X.at[i] == null) return null;
    const a = X.at[i], c = X.c[i];
    for (const d of [1, -1]) {
      const checks = [];
      // 1. trend
      if (!(d * (X.e50[i] - X.e200[i]) > 0 && d * (X.e50[i] - X.e50[i - 5]) > 0 && d * (c - X.e50[i]) > 0)) continue;
      checks.push(d > 0 ? 'Uptrend: price above the rising 50 average, 50 above 200' : 'Downtrend: price below the falling 50 average, 50 below 200');
      // 2. bigger timeframe
      if (hdir === 0 || (hdir != null && hdir !== d)) continue;
      if (hdir === d) checks.push('Bigger timeframe trend agrees');
      // 3. trend strength
      if (X.ad[i] < 18) continue;
      checks.push('Trend strength ADX ' + X.ad[i].toFixed(0) + (X.ad[i] >= 25 ? ' (strong)' : ''));
      // 4. pullback
      let touched = false, cooled = false, held = true, ext = d > 0 ? Infinity : -Infinity;
      for (let k = i - LOOK; k < i; k++) {
        if (d > 0 ? X.l[k] <= X.e20[k] + 0.3 * X.at[k] : X.h[k] >= X.e20[k] - 0.3 * X.at[k]) touched = true;
        if (d > 0 ? X.rs[k] <= 50 : X.rs[k] >= 50) cooled = true;
        if (d > 0 ? X.l[k] < X.e50[k] - X.at[k] : X.h[k] > X.e50[k] + X.at[k]) held = false;
      }
      for (let k = i - LOOK; k <= i; k++) ext = d > 0 ? Math.min(ext, X.l[k]) : Math.max(ext, X.h[k]);
      if (!(touched && cooled && held)) continue;
      checks.push('Pulled back to the 20 average, RSI cooled to ' + (d > 0 ? '50 or less' : '50 or more'));
      // 5. trigger on the closed candle
      const rng = X.h[i] - X.l[i];
      if (!(d * (c - (d > 0 ? X.h[i - 1] : X.l[i - 1])) > 0 && d * (c - X.o[i]) > 0 && d * (c - X.e20[i]) > 0)) continue;
      if (rng > 2.5 * a) continue;
      if (d > 0 ? X.rs[i] > 72 : X.rs[i] < 28) continue;
      checks.push(d > 0 ? 'Turned up: closed above the previous candle high' : 'Turned down: closed below the previous candle low');
      // 6. stop
      let sl = ext - d * 0.2 * a, r = d * (c - sl);
      if (r < 0.8 * a) { r = 0.8 * a; sl = c - d * r; }
      if (r > 2.5 * a) continue;
      return { i, t: X.t[i], d, e: c, sl, r, adx: X.ad[i], atr: a, checks };
    }
    return null;
  }

  /* ---------- exits ---------- */
  // f = part closed at t1 (R multiples), the rest at t2. After t1 the stop moves to entry.
  const PROFILES = {
    A: { f: 0.5, t1: 1, t2: 2, name: 'Close half at 1R, move stop to entry, rest at 2R' },
    B: { f: 0, t1: 0, t2: 1.5, name: 'Close all at 1.5R' },
    C: { f: 0.5, t1: 1, t2: 3, name: 'Close half at 1R, move stop to entry, rest at 3R' },
    D: { f: 0, t1: 0, t2: 2, name: 'Close all at 2R' }
  };
  function levels(s, P) {
    return { e: s.e, sl: s.sl, tp1: P.f ? s.e + s.d * P.t1 * s.r : null, tp2: s.e + s.d * P.t2 * s.r };
  }
  // walk candles after the signal; same-candle stop & target = count the stop (cautious)
  function simulate(X, s, P, costR, maxBars) {
    const d = s.d, r0 = s.r, L = levels(s, P); let stop = s.sl, hit1 = false;
    const end = Math.min(X.c.length - 1, s.i + (maxBars || 120));
    for (let j = s.i + 1; j <= end; j++) {
      const hi = X.h[j], lo = X.l[j];
      if (d > 0 ? lo <= stop : hi >= stop) {
        const res = hit1 ? P.f * P.t1 + (1 - P.f) * (d * (stop - s.e) / r0) : -1;
        return { r: res - costR, j, st: hit1 ? 'be' : 'sl', hit1 };
      }
      if (!hit1 && P.f && (d > 0 ? hi >= L.tp1 : lo <= L.tp1)) { hit1 = true; stop = s.e; }
      if (d > 0 ? hi >= L.tp2 : lo <= L.tp2) return { r: (P.f ? P.f * P.t1 + (1 - P.f) * P.t2 : P.t2) - costR, j, st: 'tp', hit1: true };
    }
    if (end - s.i >= (maxBars || 120)) {
      const mv = d * (X.c[end] - s.e) / r0;
      return { r: (hit1 ? P.f * P.t1 + (1 - P.f) * mv : mv) - costR, j: end, st: 'time', hit1 };
    }
    return null; // still running at the end of the data
  }
  function stats(rs) {
    const n = rs.length; if (!n) return { n: 0, win: 0, exp: 0, pf: 0, tot: 0, dd: 0 };
    let pos = 0, neg = 0, tot = 0, peak = 0, dd = 0, w = 0;
    for (const r of rs) { tot += r; if (r > 0) { pos += r; w++; } else neg -= r; peak = Math.max(peak, tot); dd = Math.max(dd, peak - tot); }
    return { n, win: w / n, exp: tot / n, pf: neg ? pos / neg : (pos ? 9.99 : 0), tot, dd };
  }

  /* ---------- backtest + choose the exit + grade ---------- */
  // opt: { ms, hms, spread (fraction of price, e.g. 0.0003) }
  function evaluate(R, Hr, opt) {
    opt = opt || {};
    const X = prep(R), H = Hr && Hr.length ? prep(Hr) : null, n = X.c.length;
    const hd = htfDirs(X, H, opt.ms, opt.hms), spread = opt.spread || 0;
    const res = { n, trades: [], profile: null, stats: null, isStats: null, oosStats: null, gate: false, grade: 'C', why: '', current: null, tscore: 0, warmup: n < 260 };
    if (n < 260) { res.why = 'Not enough price history to test this market yet.'; return res; }
    // backtest
    const split = Math.floor(n * 0.6); let busyTo = -1;
    for (let i = 210; i < n - 1; i++) {
      if (i <= busyTo) continue;
      const s = setupAt(X, i, H ? hd[i] : undefined); if (!s) continue;
      const costR = spread * s.e / s.r, out = {}; let last = i, open = false;
      for (const k in PROFILES) { const z = simulate(X, s, PROFILES[k], costR); if (!z) { open = true; break; } out[k] = z; last = Math.max(last, z.j); }
      if (open) break;
      res.trades.push({ i, t: s.t, d: s.d, e: s.e, sl: s.sl, oos: i >= split, out });
      busyTo = last;
    }
    // choose the exit style on the OLDER part only, then judge it on everything + the newer part
    let best = null, bestExp = -Infinity;
    const is = res.trades.filter(t => !t.oos), oos = res.trades.filter(t => t.oos);
    for (const k in PROFILES) {
      const st = stats((is.length >= 5 ? is : res.trades).map(t => t.out[k].r));
      if (st.n && st.exp > bestExp) { bestExp = st.exp; best = k; }
    }
    best = best || 'A';
    res.profile = best;
    res.stats = stats(res.trades.map(t => t.out[best].r));
    res.isStats = stats(is.map(t => t.out[best].r));
    res.oosStats = stats(oos.map(t => t.out[best].r));
    const S = res.stats, O = res.oosStats;
    // confidence: is the average result clearly above zero, or could it be luck? (t-score)
    const rs = res.trades.map(t => t.out[best].r);
    let tsc = 0; if (rs.length > 2) { const m = S.exp, sd = Math.sqrt(rs.reduce((a, b) => a + (b - m) ** 2, 0) / (rs.length - 1)); tsc = sd ? m / (sd / Math.sqrt(rs.length)) : 0; }
    res.tscore = tsc;
    res.gate = S.n >= 15 && tsc >= 1.5 && S.pf >= 1.3 && O.n >= 5 && O.exp > 0;
    if (!res.gate) {
      res.why = S.n < 15 ? `Only ${S.n} past setups on this market and timeframe — too few to trust.` :
        S.exp <= 0 ? `This setup lost money here (${S.n} past trades, ${fmtR(S.exp)} per trade).` :
        O.exp <= 0 ? `Worked in the older data but not recently (last ${O.n} trades ${fmtR(O.exp)} each).` :
        `Results too close to luck (${S.n} trades, ${fmtR(S.exp)} per trade).`;
    }
    res.grade = !res.gate ? 'C' : (tsc >= 2.2 && S.exp >= 0.2 && O.exp >= 0.1) ? 'A' : 'B';
    // the latest closed candle(s)
    for (let i = n - 1; i >= Math.max(210, n - 3); i--) {
      const s = setupAt(X, i, H ? hd[i] : undefined);
      if (s) { s.age = n - 1 - i; s.htf = H ? hd[i] : null; res.current = s; break; }
    }
    if (res.current) {
      const s = res.current, P = PROFILES[best], L = levels(s, P);
      Object.assign(s, L, { profile: best, pname: P.name, f: P.f, t1: P.t1, t2: P.t2 });
      // did price already reach the stop or the first target after the signal candle?
      s.done = null;
      for (let j = s.i + 1; j < n; j++) {
        if (s.d > 0 ? X.l[j] <= s.sl : X.h[j] >= s.sl) { s.done = 'stop'; break; }
        const first = L.tp1 != null ? L.tp1 : L.tp2;
        if (s.d > 0 ? X.h[j] >= first : X.l[j] <= first) { s.done = 'target'; break; }
      }
    }
    res.last = { t: X.t[n - 1], c: X.c[n - 1], prev: X.c[n - 2], atr: X.at[n - 1], adx: X.ad[n - 1], rsi: X.rs[n - 1],
      trend: X.e50[n - 1] > X.e200[n - 1] ? 1 : X.e50[n - 1] < X.e200[n - 1] ? -1 : 0, htf: H ? hd[n - 1] : null, closes: X.c.slice(-60) };
    return res;
  }
  // is a fresh setup still worth entering at the live price?
  function entryState(s, live) {
    if (!s) return 'none';
    if (s.done) return s.done === 'stop' ? 'stopped' : 'ran';
    if (live == null) return 'active';
    const moved = s.d * (live - s.e) / s.r;
    if (s.d * (live - (s.stopNow != null ? s.stopNow : s.sl)) <= 0) return 'stopped';
    if (moved >= (s.f ? s.t1 : s.t2) ) return 'ran';
    if (moved > (s.strat === 'bo' ? 0.5 : 0.35)) return 'late';
    return 'active';
  }
  function fmtR(x) { return (x >= 0 ? '+' : '') + x.toFixed(2) + 'R'; }



  /* ---------- strategy 2: channel breakout trend-following (classic "turtle" rules, fixed in advance) ----------
     Buy when a candle closes above the highest high of the previous 55 candles (sell: below the lowest low).
     Stop-loss 2 x ATR(20). No fixed target: exit when price closes below the lowest low of the last 20 candles
     (sell: above the highest high), so winners can run. */
  const BO = { entry: 55, exit: 20, stopAtr: 2 };
  function breakoutAt(X, i, at20) {
    if (i < BO.entry + 1 || at20[i] == null) return null;
    let hi = -Infinity, lo = Infinity; for (let k = i - BO.entry; k < i; k++) { hi = Math.max(hi, X.h[k]); lo = Math.min(lo, X.l[k]); }
    const c = X.c[i], d = c > hi ? 1 : c < lo ? -1 : 0; if (!d) return null;
    const r = BO.stopAtr * at20[i];
    return { i, t: X.t[i], d, e: c, sl: c - d * r, r, atr: at20[i], checks: [d > 0 ? 'Closed above the highest high of the last 55 candles' : 'Closed below the lowest low of the last 55 candles', 'Stop 2 x ATR; exit on a 20-candle opposite break'] };
  }
  function exitLevel(X, j, d) { let v = d > 0 ? Infinity : -Infinity; for (let k = j - BO.exit; k < j; k++) v = d > 0 ? Math.min(v, X.l[k]) : Math.max(v, X.h[k]); return v; }
  function simBreakout(X, s, costR) {
    for (let j = s.i + 1; j < X.c.length; j++) {
      if (s.d > 0 ? X.l[j] <= s.sl : X.h[j] >= s.sl) return { r: -1 - costR, j, st: 'sl' };
      const ex = exitLevel(X, j, s.d);
      if (s.d > 0 ? X.c[j] < ex : X.c[j] > ex) return { r: s.d * (X.c[j] - s.e) / s.r - costR, j, st: 'exit' };
    }
    return null;
  }
  function evaluateBreakout(R, opt) {
    opt = opt || {}; const X = prep(R), n = X.c.length, at20 = atr(X.h, X.l, X.c, 20), spread = opt.spread || 0;
    const res = { strategy: 'breakout', n, trades: [], gate: false, grade: 'C', why: '', current: null, open: null, tscore: 0, profile: 'BO' };
    const empty = () => { res.stats = stats([]); res.oosStats = stats([]); res.isStats = stats([]); };
    if (n < 200) { res.why = 'Not enough price history to test this market yet.'; empty(); return res; }
    const split = Math.floor(n * 0.6); let busyTo = -1;
    for (let i = BO.entry + 1; i < n; i++) {
      if (i <= busyTo) continue; const s = breakoutAt(X, i, at20); if (!s) continue;
      const z = i < n - 1 ? simBreakout(X, s, spread * s.e / s.r) : null;
      if (!z) { res.open = s; break; } // this trade is still running today
      res.trades.push({ i, t: s.t, d: s.d, oos: i >= split, out: { BO: z } }); busyTo = z.j;
    }
    const rs = res.trades.map(t => t.out.BO.r);
    res.stats = stats(rs); res.isStats = stats(res.trades.filter(t => !t.oos).map(t => t.out.BO.r)); res.oosStats = stats(res.trades.filter(t => t.oos).map(t => t.out.BO.r));
    const S = res.stats, O = res.oosStats;
    if (rs.length > 2) { const m = S.exp, sd = Math.sqrt(rs.reduce((a, b) => a + (b - m) ** 2, 0) / (rs.length - 1)); res.tscore = sd ? m / (sd / Math.sqrt(rs.length)) : 0; }
    res.gate = S.n >= 15 && res.tscore >= 1.5 && S.pf >= 1.3 && O.n >= 5 && O.exp > 0;
    res.grade = !res.gate ? 'C' : (res.tscore >= 2.2 && S.exp >= 0.2 && O.exp >= 0.1) ? 'A' : 'B';
    if (!res.gate) res.why = S.n < 15 ? `Only ${S.n} past breakouts on this market — too few to trust.` : S.exp <= 0 ? `Breakouts lost money here (${S.n} past trades, ${fmtR(S.exp)} per trade).` : O.exp <= 0 ? `Worked in the older data but not recently (last ${O.n} trades ${fmtR(O.exp)} each).` : `Positive (${S.n} trades, ${fmtR(S.exp)} each) but could still be luck.`;
    let hi = -Infinity, lo = Infinity; for (let k = n - BO.entry; k < n; k++) { hi = Math.max(hi, X.h[k]); lo = Math.min(lo, X.l[k]); }
    res.last = { t: X.t[n - 1], c: X.c[n - 1], prev: X.c[n - 2], atr: at20[n - 1], hi55: hi, lo55: lo, trend: 0, htf: null, adx: null, closes: X.c.slice(-60) };
    if (res.open) {
      const s = res.open; s.age = n - 1 - s.i; s.done = null;
      // trailing exit level for tomorrow = 20-candle low (long) / high (short) including today
      s.trail = exitLevel(X, n, s.d); s.stopNow = s.d > 0 ? Math.max(s.sl, s.trail) : Math.min(s.sl, s.trail);
      Object.assign(s, { tp1: null, tp2: null, f: 0, t1: 0, t2: Infinity, profile: 'BO', pname: 'No fixed target — move the stop to the 20-day ' + (s.d > 0 ? 'low' : 'high') + ' each day and let the trend run', strat: 'bo' });
      res.current = s;
    }
    return res;
  }
  // which strategy each timeframe uses
  const strategyFor = tf => tf === '1d' ? 'breakout' : 'pullback';
  function evaluateFor(tf, R, H, opt) { return strategyFor(tf) === 'breakout' ? evaluateBreakout(R, opt) : evaluate(R, H, opt); }
  /* ---------- shared settings: markets, timeframes, news calendar ---------- */
  const TFMS = { '15m': 9e5, '1h': 36e5, '4h': 144e5, '1d': 864e5 };
  const HI = { '15m': '1h', '1h': '4h', '4h': '1d', '1d': null };
  const NEWSWIN = { '15m': [45, 15], '1h': [120, 30], '4h': [360, 60], '1d': [1440, 120] }; // minutes before / after
  const DEF = [
    { id: 'gold', cap: 'GOLD', name: 'Gold', sym: 'XAUUSD', src: 'bf', data: 'XAUUSDT', td: 'XAU/USD', alt: 'PAXGUSDT', cs: 100, unit: 'oz', spr: 0.0003 },
    { id: 'silver', cap: 'SILVER', name: 'Silver', sym: 'XAGUSD', src: 'bf', data: 'XAGUSDT', td: 'XAG/USD', cs: 5000, unit: 'oz', spr: 0.0006 },
    { id: 'oil', cap: 'OIL_CRUDE', name: 'Crude oil', sym: 'USOIL', src: 'bf', data: 'CLUSDT', td: 'WTI/USD', cs: 1000, unit: 'barrels', spr: 0.0005 },
    { id: 'btc', cap: 'BTCUSD', name: 'Bitcoin', sym: 'BTCUSD', src: 'bn', data: 'BTCUSDT', cs: 1, unit: 'BTC', spr: 0.0004 },
    { id: 'eth', cap: 'ETHUSD', name: 'Ethereum', sym: 'ETHUSD', src: 'bn', data: 'ETHUSDT', cs: 1, unit: 'ETH', spr: 0.0005 },
    { id: 'eur', cap: 'EURUSD', name: 'Euro', sym: 'EURUSD', src: 'bn', data: 'EURUSDT', td: 'EUR/USD', cs: 100000, unit: 'EUR', spr: 0.0001 },
    { id: 'nvda', cap: 'NVDA', name: 'Nvidia', sym: 'NVDA', src: 'bf', data: 'NVDAUSDT', td: 'NVDA', cs: 1, unit: 'shares', spr: 0.0006 }];
  // US news (BLS and Federal Reserve schedules), New York time converted to UTC
  function usDST(y, m, d) { const sun = (mo, n) => { const f = new Date(Date.UTC(y, mo - 1, 1)).getUTCDay(); return 1 + (7 - f) % 7 + 7 * (n - 1); }; if (m < 3 || m > 11) return false; if (m > 3 && m < 11) return true; return m === 3 ? d >= sun(3, 2) : d < sun(11, 1); }
  const ET = (ds, h, mi) => { const [y, m, d] = ds.split('-').map(Number); return Date.UTC(y, m - 1, d, h + (usDST(y, m, d) ? 4 : 5), mi); };
  const EVENTS = [].concat(
    ['2027-01-13', '2027-02-11', '2027-03-10', '2027-04-13', '2027-05-12', '2027-06-10', '2027-07-14', '2027-08-11', '2027-09-14', '2027-10-14', '2027-11-10', '2027-12-10'].map(d => ({ t: ET(d, 8, 30), n: 'US CPI inflation' })),
    ['2027-01-08', '2027-02-05', '2027-03-05', '2027-04-02', '2027-05-07', '2027-06-04', '2027-07-02', '2027-08-06', '2027-09-03', '2027-10-08', '2027-11-05', '2027-12-03'].map(d => ({ t: ET(d, 8, 30), n: 'US jobs report' })),
    ['2027-01-27', '2027-03-17', '2027-04-28', '2027-06-09', '2027-07-28', '2027-09-15', '2027-11-17'].map(d => ({ t: ET(d, 14, 0), n: 'Fed rate decision' }))).sort((a, b) => a.t - b.t);
  const nextNews = now => EVENTS.find(e => e.t > (now || Date.now()) - 30 * 6e4);
  function newsBlock(tf, now) { now = now || Date.now(); const w = NEWSWIN[tf] || [120, 30]; return EVENTS.find(e => e.t - now < w[0] * 6e4 && now - e.t < w[1] * 6e4) || null; }

  const Engine = { ema, rsi, atr, adx, prep, setupAt, simulate, stats, evaluate, entryState, PROFILES, levels, fmtR, TFMS, HI, NEWSWIN, DEF, EVENTS, nextNews, newsBlock, evaluateBreakout, BO, evaluateFor, strategyFor };
  if (typeof module !== 'undefined' && module.exports) module.exports = Engine; else root.Engine = Engine;
})(typeof self !== 'undefined' ? self : this);
