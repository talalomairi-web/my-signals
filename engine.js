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
    res.weak = !res.gate && S.n >= 10 && S.exp >= 0.05 && S.pf >= 1.1 && (O.n < 3 || O.exp > 0);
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

  /* ---------- daily strategy family (classic published rules, parameters fixed in advance — not fitted) ----------
     bo55 : Turtle System 2 — 55-day breakout, exit on 20-day opposite break, stop 2 ATR
     bo20 : Turtle System 1 — 20-day breakout, exit on 10-day opposite break, stop 2 ATR
     ch55 : 55-day breakout with a 3 ATR "chandelier" trailing stop (from the best close since entry)
     rsi2 : Connors RSI-2 mean reversion — with the 200-day trend, buy when RSI(2) < 10 (sell > 90),
            exit when price closes back above (below) the 5-day average, safety stop 3 ATR */
  const DAILY = {
    bo55: { name: '55-day breakout (Turtle 2)', kind: 'bo', entry: 55, exit: 20, stopAtr: 2 },
    bo20: { name: '20-day breakout (Turtle 1)', kind: 'bo', entry: 20, exit: 10, stopAtr: 2 },
    ch55: { name: '55-day breakout + 3 ATR trailing stop', kind: 'ch', entry: 55, stopAtr: 2, chand: 3 },
    rsi2: { name: 'RSI-2 pullback in the 200-day trend', kind: 'mr', stopAtr: 3 }
  };
  function sma(a, n) { const o = new Array(a.length).fill(null); let s = 0; for (let i = 0; i < a.length; i++) { s += a[i]; if (i >= n) s -= a[i - n]; if (i >= n - 1) o[i] = s / n; } return o; }
  function dailyCtx(X) { return { at20: atr(X.h, X.l, X.c, 20), r2: rsi(X.c, 2), s5: sma(X.c, 5), s200: sma(X.c, 200) }; }
  function dSignal(X, K, P, i, intra) {
    const a = K.at20[i]; if (a == null) return null; const c = X.c[i];
    if (intra && P.kind !== 'mr') {
      if (i < P.entry + 1 || K.at20[i - 1] == null) return null;
      let hi = -Infinity, lo = Infinity; for (let k = i - P.entry; k < i; k++) { hi = Math.max(hi, X.h[k]); lo = Math.min(lo, X.l[k]); }
      const up = X.h[i] > hi, dn = X.l[i] < lo; if (up === dn) return null;
      const d = up ? 1 : -1, e = up ? Math.max(hi, X.o[i]) : Math.min(lo, X.o[i]), r = P.stopAtr * K.at20[i - 1];
      return { i, t: X.t[i], d, e, sl: e - d * r, r, atr: K.at20[i - 1], intra: true, checks: [(d > 0 ? 'Broke above the ' : 'Broke below the ') + P.entry + '-day ' + (d > 0 ? 'high' : 'low')] };
    }
    if (P.kind === 'mr') {
      if (K.s200[i] == null || K.r2[i] == null) return null;
      const d = c > K.s200[i] && K.r2[i] < 10 ? 1 : c < K.s200[i] && K.r2[i] > 90 ? -1 : 0; if (!d) return null;
      const r = P.stopAtr * a; return { i, t: X.t[i], d, e: c, sl: c - d * r, r, atr: a, checks: [d > 0 ? 'Above the 200-day average (uptrend) and RSI(2) under 10 — a sharp dip' : 'Below the 200-day average (downtrend) and RSI(2) over 90 — a sharp bounce'] };
    }
    if (i < P.entry + 1) return null;
    let hi = -Infinity, lo = Infinity; for (let k = i - P.entry; k < i; k++) { hi = Math.max(hi, X.h[k]); lo = Math.min(lo, X.l[k]); }
    const d = c > hi ? 1 : c < lo ? -1 : 0; if (!d) return null;
    const r = P.stopAtr * a; return { i, t: X.t[i], d, e: c, sl: c - d * r, r, atr: a, checks: [(d > 0 ? 'Closed above the highest high of the last ' : 'Closed below the lowest low of the last ') + P.entry + ' days'] };
  }
  function chanLevel(X, j, d, n) { let v = d > 0 ? Infinity : -Infinity; for (let k = j - n; k < j; k++) v = d > 0 ? Math.min(v, X.l[k]) : Math.max(v, X.h[k]); return v; }
  // stop to use for day j (decided from data up to j-1) and whether the rule exit fires at the close of day j
  function dManage(X, K, P, s, j, st) {
    if (P.kind === 'bo') { const ex = chanLevel(X, j, s.d, P.exit); return { stop: s.d > 0 ? Math.max(s.sl, ex) : Math.min(s.sl, ex), exitClose: s.d > 0 ? X.c[j] < ex : X.c[j] > ex }; }
    if (P.kind === 'ch') { st.best = st.best == null ? s.e : (s.d > 0 ? Math.max(st.best, X.c[j - 1]) : Math.min(st.best, X.c[j - 1])); const tr = st.best - s.d * P.chand * K.at20[j - 1]; return { stop: s.d > 0 ? Math.max(s.sl, tr) : Math.min(s.sl, tr), exitClose: false }; }
    return { stop: s.sl, exitClose: K.s5[j] != null && (s.d > 0 ? X.c[j] > K.s5[j] : X.c[j] < K.s5[j]) };
  }
  function dSim(X, K, P, s, costR, tpR) {
    const st = {}, tp = tpR ? s.e + s.d * tpR * s.r : null;
    if (s.intra && (s.d > 0 ? X.l[s.i] <= s.sl : X.h[s.i] >= s.sl)) return { r: -1 - costR, j: s.i, st: 'stop' };
    for (let j = s.i + 1; j < X.c.length; j++) {
      const m = dManage(X, K, P, s, j, st);
      if (s.d > 0 ? X.l[j] <= m.stop : X.h[j] >= m.stop) return { r: s.d * (m.stop - s.e) / s.r - costR, j, st: 'stop' };
      if (tp != null && (s.d > 0 ? X.h[j] >= tp : X.l[j] <= tp)) return { r: tpR - costR, j, st: 'tp' };
      if (m.exitClose) return { r: s.d * (X.c[j] - s.e) / s.r - costR, j, st: 'exit' };
    }
    return null;
  }
  function dRun(X, K, P, spread, intra, tpR) {
    const n = X.c.length, split = Math.floor(n * 0.6), trades = []; let busyTo = -1, open = null;
    for (let i = 201; i < n; i++) {
      if (i <= busyTo) continue; const s = dSignal(X, K, P, i, intra); if (!s) continue;
      const z = i < n - 1 ? dSim(X, K, P, s, spread * s.e / s.r, tpR) : null;
      if (!z) { open = s; break; }
      trades.push({ i, t: s.t, d: s.d, oos: i >= split, r: z.r }); busyTo = z.j;
    }
    const rs = trades.map(t => t.r), S = stats(rs), O = stats(trades.filter(t => t.oos).map(t => t.r));
    let ts = 0; if (rs.length > 2) { const sd = Math.sqrt(rs.reduce((a, b) => a + (b - S.exp) ** 2, 0) / (rs.length - 1)); ts = sd ? S.exp / (sd / Math.sqrt(rs.length)) : 0; }
    return { trades, stats: S, oosStats: O, isStats: stats(trades.filter(t => !t.oos).map(t => t.r)), tscore: ts, open };
  }
  // test every daily strategy on this market; use the best one that clearly passes.
  // Choosing among 4 raises the chance that one looks good by luck, so the bar is higher (t-score 2.0, not 1.5).
  function evaluateDaily(R, opt) {
    opt = opt || {}; const X = prep(R), n = X.c.length, K = dailyCtx(X), spread = opt.spread || 0;
    const res = { strategy: 'breakout', n, trades: [], gate: false, grade: 'C', why: '', current: null, tscore: 0, profile: 'D', all: {} };
    if (n < 260) { res.why = 'Not enough price history to test this market yet.'; res.stats = stats([]); res.oosStats = stats([]); res.isStats = stats([]); return res; }
    let best = null;
    for (const k in DAILY) {
      if (opt.intra && DAILY[k].kind === 'mr') continue;
      const z = dRun(X, K, DAILY[k], spread, opt.intra, opt.tpR); res.all[k] = { name: DAILY[k].name, n: z.stats.n, exp: z.stats.exp, win: z.stats.win, t: z.tscore, oos: z.oosStats.exp, oosN: z.oosStats.n, dd: z.stats.dd, pf: z.stats.pf };
      z.pass = z.stats.n >= 15 && z.tscore >= 2.0 && z.stats.pf >= 1.3 && z.oosStats.n >= 5 && z.oosStats.exp > 0; z.k = k;
      if (!best || (z.pass && !best.pass) || (z.pass === best.pass && z.tscore > best.tscore)) best = z;
    }
    const P = DAILY[best.k]; res.sid = best.k; res.sname = P.name;
    Object.assign(res, { trades: best.trades, stats: best.stats, oosStats: best.oosStats, isStats: best.isStats, tscore: best.tscore, gate: best.pass });
    res.grade = !res.gate ? 'C' : (best.tscore >= 2.6 && best.stats.exp >= 0.2 && best.oosStats.exp >= 0.1) ? 'A' : 'B';
    res.weak = !res.gate && best.stats.n >= 10 && best.stats.exp >= 0.05 && best.stats.pf >= 1.1 && (best.oosStats.n < 3 || best.oosStats.exp > 0);
    const S = res.stats, O = res.oosStats;
    if (!res.gate) res.why = `Best of 4 daily strategies here: ${P.name} — ` + (S.n < 15 ? `only ${S.n} past trades, too few to trust.` : S.exp <= 0 ? `lost money (${fmtR(S.exp)} per trade).` : O.exp <= 0 ? `worked before but not recently.` : `${S.n} trades, ${fmtR(S.exp)} each, but could still be luck.`);
    let hi = -Infinity, lo = Infinity; for (let k = n - 55; k < n; k++) { hi = Math.max(hi, X.h[k]); lo = Math.min(lo, X.l[k]); }
    res.last = { t: X.t[n - 1], c: X.c[n - 1], prev: X.c[n - 2], atr: K.at20[n - 1], hi55: hi, lo55: lo, trend: 0, htf: null, adx: null, closes: X.c.slice(-60), sid: best.k, rsi2: K.r2[n - 1], s200: K.s200[n - 1] };
    if (best.open) {
      const s = best.open; s.age = n - 1 - s.i; s.done = null;
      let stopNow = s.sl;
      if (P.kind === 'ch') { let best = s.e; for (let j = s.i + 1; j < n; j++) best = s.d > 0 ? Math.max(best, X.c[j]) : Math.min(best, X.c[j]); const tr = best - s.d * P.chand * K.at20[n - 1]; stopNow = s.d > 0 ? Math.max(s.sl, tr) : Math.min(s.sl, tr); }
      if (P.kind === 'bo') stopNow = s.d > 0 ? Math.max(s.sl, chanLevel(X, n, s.d, P.exit)) : Math.min(s.sl, chanLevel(X, n, s.d, P.exit));
      const exitText = P.kind === 'bo' ? `Each day move the stop to the ${P.exit}-day ${s.d > 0 ? 'low' : 'high'}; exit when it's hit.` :
        P.kind === 'ch' ? `Each day move the stop to ${P.chand} × ATR ${s.d > 0 ? 'below the highest' : 'above the lowest'} close since entry.` :
        `Exit when a day closes ${s.d > 0 ? 'above' : 'below'} the 5-day average (now ${(K.s5[n - 1] || 0).toFixed(2)}). Stop stays fixed.`;
      Object.assign(s, { trail: stopNow, stopNow, tp1: null, tp2: null, f: 0, t1: 0, t2: Infinity, profile: 'D', pname: P.name, strat: 'bo', sid: best.k, exitText });
      res.current = s;
    }
    return res;
  }


  /* ---------- ACTIVE strategies: pending orders left at the broker (refreshed every few hours) ----------
     brk  : 20-bar channel breakout STOP orders, only in the direction of the 200-bar trend. Stop 1.5 ATR, target 2R.
     brk2 : same, both directions, no trend filter.
     band : Bollinger-band pullback LIMIT orders with the 200-bar trend: buy the lower band (sell the upper),
            stop 1.5 ATR, target the middle band.
     The test places orders only every `refresh` bars (like a server that runs a few times a day), fills them at the
     order price (or worse if price gaps), and counts a stop and target hit in the same bar as a loss. */
  const ACTIVE = { brk: 'Breakout stop orders with the trend', brk2: 'Breakout stop orders, both ways', band: 'Pullback limit orders at the bands' };
  function activeOrders(X, K, i, v) {
    const a = K.at[i]; if (a == null || K.e200[i] == null || K.mid[i] == null) return [];
    const up = X.c[i] > K.e200[i], dn = X.c[i] < K.e200[i], out = [];
    if (v === 'band') {
      if (up && K.lo[i] < X.c[i]) { const e = K.lo[i], r = 1.5 * a; if (K.mid[i] - e > 0.5 * r) out.push({ d: 1, type: 'LIMIT', level: e, sl: e - r, tp: K.mid[i], r }); }
      if (dn && K.hi[i] > X.c[i]) { const e = K.hi[i], r = 1.5 * a; if (e - K.mid[i] > 0.5 * r) out.push({ d: -1, type: 'LIMIT', level: e, sl: e + r, tp: K.mid[i], r }); }
      return out;
    }
    let hh = -Infinity, ll = Infinity; for (let k = i - 19; k <= i; k++) { hh = Math.max(hh, X.h[k]); ll = Math.min(ll, X.l[k]); }
    const r = 1.5 * a;
    if (v === 'brk2' || up) { const e = hh + 0.1 * a; out.push({ d: 1, type: 'STOP', level: e, sl: e - r, tp: e + 2 * r, r }); }
    if (v === 'brk2' || dn) { const e = ll - 0.1 * a; out.push({ d: -1, type: 'STOP', level: e, sl: e + r, tp: e - 2 * r, r }); }
    return out;
  }
  function activeCtx(X) {
    const c = X.c, n = c.length, mid = sma(c, 20), sd = new Array(n).fill(null);
    for (let i = 19; i < n; i++) { let m = mid[i], q = 0; for (let k = i - 19; k <= i; k++) q += (c[k] - m) ** 2; sd[i] = Math.sqrt(q / 20); }
    return { at: X.at, e200: X.e200, mid, hi: mid.map((m, i) => m == null ? null : m + 2 * sd[i]), lo: mid.map((m, i) => m == null ? null : m - 2 * sd[i]) };
  }
  function evaluateActive(R, opt) {
    opt = opt || {}; const X = prep(R), n = X.c.length, K = activeCtx(X), spread = opt.spread || 0, v = opt.variant || 'brk';
    const refresh = Math.max(1, Math.round((opt.refreshMs || 6 * 36e5) / (opt.ms || 36e5))), maxHold = opt.maxHold || 48;
    const trades = []; let i = 210, pos = null;
    while (i < n - 1) {
      if (!pos) {
        const ords = activeOrders(X, K, i, v); let filled = null;
        for (let j = i + 1; j <= Math.min(n - 1, i + refresh) && !filled; j++) {
          const hits = ords.filter(o => o.type === 'STOP' ? (o.d > 0 ? X.h[j] >= o.level : X.l[j] <= o.level) : (o.d > 0 ? X.l[j] <= o.level : X.h[j] >= o.level));
          if (!hits.length) continue;
          if (hits.length > 1) { trades.push({ i: j, d: 0, r: -1 - spread * X.c[j] / hits[0].r, both: true }); filled = 'both'; i = j; break; }
          const o = hits[0], gap = o.type === 'STOP' ? (o.d > 0 ? Math.max(o.level, X.o[j]) : Math.min(o.level, X.o[j])) : (o.d > 0 ? Math.min(o.level, X.o[j]) : Math.max(o.level, X.o[j]));
          pos = { d: o.d, e: gap, sl: o.sl, tp: o.tp, r: Math.abs(gap - o.sl), j0: j }; filled = 'one';
          // same bar: stop first
          if (o.d > 0 ? X.l[j] <= pos.sl : X.h[j] >= pos.sl) { trades.push({ i: j, d: o.d, r: -Math.abs(pos.e - pos.sl) / pos.r - spread * pos.e / pos.r }); pos = null; i = j; }
          else i = j;
        }
        if (!filled) i += refresh;
        continue;
      }
      const j = i + 1; if (j >= n) break;
      const p = pos; let res = null;
      if (p.d > 0 ? X.l[j] <= p.sl : X.h[j] >= p.sl) res = -1;
      else if (p.d > 0 ? X.h[j] >= p.tp : X.l[j] <= p.tp) res = p.d * (p.tp - p.e) / p.r;
      else if (j - p.j0 >= maxHold) res = p.d * (X.c[j] - p.e) / p.r;
      if (res != null) { trades.push({ i: j, d: p.d, r: res - spread * p.e / p.r }); pos = null; }
      i = j;
    }
    const rs = trades.map(t => t.r), S = stats(rs), split = Math.floor(n * 0.6), O = stats(trades.filter(t => t.i >= split).map(t => t.r));
    let ts = 0; if (rs.length > 2) { const sd = Math.sqrt(rs.reduce((a, b) => a + (b - S.exp) ** 2, 0) / (rs.length - 1)); ts = sd ? S.exp / (sd / Math.sqrt(rs.length)) : 0; }
    const days = (X.t[n - 1] - X.t[210]) / 864e5;
    return { variant: v, name: ACTIVE[v], stats: S, oosStats: O, tscore: ts, perDay: S.n / Math.max(days, 1), days, orders: activeOrders(X, K, n - 1, v), last: { t: X.t[n - 1], c: X.c[n - 1], atr: X.at[n - 1] } };
  }

  // PRO: orders to leave at the broker for a daily strategy, and the trailing stop of a live trade
  function dailyOrders(R, sid) {
    const P = DAILY[sid]; if (!P || P.kind === 'mr') return null;
    const X = prep(R), K = dailyCtx(X), n = X.c.length, a = K.at20[n - 1]; if (a == null) return null;
    let hi = -Infinity, lo = Infinity; for (let k = n - P.entry; k < n; k++) { hi = Math.max(hi, X.h[k]); lo = Math.min(lo, X.l[k]); }
    const r = P.stopAtr * a;
    return { buy: { level: hi, sl: hi - r, r }, sell: { level: lo, sl: lo + r, r }, atr: a, last: X.c[n - 1], name: P.name };
  }
  function dailyTrail(R, sid, d, entryT, sl0) {
    const P = DAILY[sid]; const X = prep(R), K = dailyCtx(X), n = X.c.length; if (!P) return { stop: sl0 };
    let stop = sl0;
    if (P.kind === 'bo') { const ch = chanLevel(X, n, d, P.exit); stop = d > 0 ? Math.max(sl0, ch) : Math.min(sl0, ch); }
    else if (P.kind === 'ch') { let best = null; for (let j = 0; j < n; j++) if (X.t[j] >= entryT - 864e5) best = best == null ? X.c[j] : (d > 0 ? Math.max(best, X.c[j]) : Math.min(best, X.c[j])); if (best != null && K.at20[n - 1] != null) { const tr = best - d * P.chand * K.at20[n - 1]; stop = d > 0 ? Math.max(sl0, tr) : Math.min(sl0, tr); } }
    return { stop, rule: P.kind === 'bo' ? `stop follows the ${P.exit}-day ${d > 0 ? 'low' : 'high'}` : `stop follows ${P.chand} x ATR behind the best close` };
  }
  // which strategy each timeframe uses
  const strategyFor = tf => tf === '1d' ? 'breakout' : 'pullback';
  function evaluateFor(tf, R, H, opt) { return strategyFor(tf) === 'breakout' ? evaluateDaily(R, opt) : evaluate(R, H, opt); }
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
  // mk: which markets an event moves ('all' = every market). Sources: BLS, Federal Reserve, ECB, EIA calendars.
  const CET = (ds, h, mi) => { const [y, m, d] = ds.split('-').map(Number); return Date.UTC(y, m - 1, d, h - 1, mi); }; // ECB dates fall in CET winter / CEST handled below
  const CEST = (ds, h, mi) => { const [y, m, d] = ds.split('-').map(Number); return Date.UTC(y, m - 1, d, h - 2, mi); };
  const EVENTS = [].concat(
    ['2027-01-13', '2027-02-11', '2027-03-10', '2027-04-13', '2027-05-12', '2027-06-10', '2027-07-14', '2027-08-11', '2027-09-14', '2027-10-14', '2027-11-10', '2027-12-10'].map(d => ({ t: ET(d, 8, 30), n: 'US CPI inflation', mk: 'all' })),
    ['2027-01-08', '2027-02-05', '2027-03-05', '2027-04-02', '2027-05-07', '2027-06-04', '2027-07-02', '2027-08-06', '2027-09-03', '2027-10-08', '2027-11-05', '2027-12-03'].map(d => ({ t: ET(d, 8, 30), n: 'US jobs report', mk: 'all' })),
    ['2027-01-27', '2027-03-17', '2027-04-28', '2027-06-09', '2027-07-28', '2027-09-15', '2027-10-27', '2027-11-17'].map(d => ({ t: ET(d, 14, 0), n: 'Fed rate decision', mk: 'all' })),
    ['2026-12-17', '2027-02-04', '2027-03-18'].map(d => ({ t: CET(d, 14, 15), n: 'ECB rate decision', mk: ['eur', 'gold', 'silver'] })),
    ['2027-04-29', '2027-06-10', '2027-07-22', '2027-09-09', '2027-10-28'].map(d => ({ t: CEST(d, 14, 15), n: 'ECB rate decision', mk: ['eur', 'gold', 'silver'] })),
    [{ t: CET('2027-12-16', 14, 15), n: 'ECB rate decision', mk: ['eur', 'gold', 'silver'] }]).sort((a, b) => a.t - b.t);
  // weekly US oil inventories (EIA): Wednesdays 10:30 New York time — oil only, short timeframes only
  function eiaNear(now, before, after) { const d = new Date(now); for (let k = -1; k <= 1; k++) { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + k)); if (x.getUTCDay() !== 3) continue; const ds = x.toISOString().slice(0, 10), t = ET(ds, 10, 30); if (t - now < before && now - t < after) return { t, n: 'US oil inventories (EIA)', mk: ['oil'] }; } return null; }
  const hits = (e, id) => !id || e.mk === 'all' || (Array.isArray(e.mk) && e.mk.includes(id));
  const nextNews = (now, id) => EVENTS.find(e => e.t > (now || Date.now()) - 30 * 6e4 && hits(e, id));
  function newsBlock(tf, now, id) {
    now = now || Date.now(); const w = NEWSWIN[tf] || [120, 30];
    const e = EVENTS.find(e => hits(e, id) && e.t - now < w[0] * 6e4 && now - e.t < w[1] * 6e4); if (e) return e;
    if (id === 'oil' && tf !== '1d') return eiaNear(now, w[0] * 6e4, w[1] * 6e4);
    return null;
  }
  // other things that cause surprise losses: thin holiday markets, weekend gaps, the daily rollover, earnings
  function riskBlock(tf, now, id) {
    now = now || Date.now(); const d = new Date(now), mo = d.getUTCMonth() + 1, day = d.getUTCDate(), crypto = id === 'btc' || id === 'eth';
    if (!crypto && ((mo === 12 && day >= 24) || (mo === 1 && day <= 2))) return { n: 'Holiday markets (thin trading, wide spreads)', t: now };
    if (id === 'nvda' && [[2, 18, 3, 1], [5, 18, 6, 1], [8, 18, 9, 1], [11, 12, 11, 26]].some(([m1, d1, m2, d2]) => (mo > m1 || (mo === m1 && day >= d1)) && (mo < m2 || (mo === m2 && day <= d2)))) return { n: 'Nvidia earnings season (usual dates — a big gap is likely)', t: now };
    if (tf !== '1d' && !crypto) {
      const ny = new Date(now - (usDST(d.getUTCFullYear(), mo, day) ? 4 : 5) * 36e5), wd = ny.getUTCDay(), hr = ny.getUTCHours() + ny.getUTCMinutes() / 60;
      if (wd === 5 && hr >= 15) return { n: 'Weekend gap risk (no new short-term trades late Friday)', t: now };
      if (hr >= 16.75 && hr < 17.5) return { n: 'Daily rollover (spreads widen)', t: now };
    }
    return null;
  }


  const Engine = { ema, rsi, atr, adx, prep, setupAt, simulate, stats, evaluate, entryState, PROFILES, levels, fmtR, TFMS, HI, NEWSWIN, DEF, EVENTS, nextNews, newsBlock, riskBlock, dailyOrders, dailyTrail, evaluateActive, ACTIVE, evaluateDaily, DAILY, evaluateBreakout, BO, evaluateFor, strategyFor };
  if (typeof module !== 'undefined' && module.exports) module.exports = Engine; else root.Engine = Engine;
})(typeof self !== 'undefined' ? self : this);
