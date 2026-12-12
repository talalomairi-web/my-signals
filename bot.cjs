// My Signals - alert server. GitHub runs this every 5 minutes (see .github/workflows/alerts.yml).
// It uses the same engine.js as the app and sends trade alerts to the ntfy app, so they arrive even when the phone is locked.
// It only READS prices. It never places trades.
'use strict';
const fs = require('fs');
const E = require('./engine.js');
const env = process.env;
const TF = E.TFMS[env.TIMEFRAME] ? env.TIMEFRAME : '4h';
const TFS = env.FULL ? [TF] : String(env.TIMEFRAMES || '4h,1d').split(',').map(x => x.trim()).filter(x => E.TFMS[x]);
const ACCOUNT = +env.ACCOUNT || 1000, RISK = +env.RISK || 1;
const TOPIC = (env.NTFY_TOPIC || '').trim(), APP = env.APP_URL || '';
const CAPENV = env.CAP_ENV === 'live' ? 'live' : 'demo';
const CAPBASE = CAPENV === 'live' ? 'https://api-capital.backend-capital.com' : 'https://demo-api-capital.backend-capital.com';
const useCap = !!(env.CAP_KEY && env.CAP_ID && env.CAP_PW);
const STATE = 'bot-state.json';
const FULLTEST = !!env.FULL; // manual test run: evaluate every market, send nothing
let S = {}; try { S = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { }
S.sent = S.sent || {}; S.bo = S.bo || {}; S.seen = S.seen || {}; S.fail = S.fail || {}; S.warned = S.warned || {};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fp = x => Math.abs(x) >= 1000 ? x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : Math.abs(x) >= 10 ? x.toFixed(2) : Math.abs(x) >= 1 ? x.toFixed(4) : x.toPrecision(4);
const fR = x => (x >= 0 ? '+' : '') + x.toFixed(2) + 'R';

async function ntfy(title, message, opt) {
  if (!TOPIC) { console.log('[no NTFY_TOPIC] ' + title + ' | ' + message); return; }
  const body = Object.assign({ topic: TOPIC, title, message }, opt || {});
  if (APP && !body.click) body.click = APP;
  const r = await fetch('https://ntfy.sh/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  console.log('ntfy', r.status, title);
}

/* ---------- prices ---------- */
async function getJSON(url, opt) { const r = await fetch(url, opt); if (!r.ok) throw Error(url.split('?')[0].split('/').slice(2, 3) + ' ' + r.status); return r.json(); }
async function pageKl(base, path, total) {
  let out = [], end = 0;
  for (let p = 0; p < Math.ceil(total / 1000); p++) {
    const a = await getJSON(base + path + (end ? '&endTime=' + end : ''));
    if (!Array.isArray(a) || !a.length) break;
    out = a.filter(k => !out.length || k[0] < out[0][0]).concat(out); end = a[0][0] - 1; if (a.length < 1000) break;
  }
  const now = Date.now(); return out.filter(k => k[6] < now).map(k => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
}
const binance = (sym, tf, n) => pageKl('https://data-api.binance.vision', `/api/v3/klines?symbol=${sym}&interval=${tf}&limit=${Math.min(1000, n)}`, n);
const binanceF = (sym, tf, n) => pageKl('https://fapi.binance.com', `/fapi/v1/klines?symbol=${sym}&interval=${tf}&limit=${Math.min(1000, n)}`, n);
let CST = '', SEC = '';
async function capLogin() {
  const r = await fetch(CAPBASE + '/api/v1/session', { method: 'POST', headers: { 'X-CAP-API-KEY': env.CAP_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ identifier: env.CAP_ID, password: env.CAP_PW }) });
  if (!r.ok) throw Error('Capital.com login refused (' + r.status + ')');
  CST = r.headers.get('cst'); SEC = r.headers.get('x-security-token');
}
const CAPRES = { '15m': 'MINUTE_15', '1h': 'HOUR', '4h': 'HOUR_4', '1d': 'DAY' };
const iso = t => new Date(t).toISOString().slice(0, 19);
async function capital(epic, tf, n) {
  const ms = E.TFMS[tf], px = o => o ? +(o.bid ?? o.ask) : NaN; let out = [], to = 0, span = 1000 * ms, fails = 0;
  for (let p = 0; p < 40 && out.length < n; p++) {
    let q = `?resolution=${CAPRES[tf]}&max=${Math.min(1000, n)}`; if (to) q += `&from=${iso(to - span)}&to=${iso(to)}`;
    await sleep(150);
    const r = await fetch(`${CAPBASE}/api/v1/prices/${encodeURIComponent(epic)}${q}`, { headers: { CST, 'X-SECURITY-TOKEN': SEC } });
    let txt = ''; if (!r.ok) { try { txt = await r.text(); } catch (e) { } }
    if (FULLTEST) console.log(`  page ${p} ${epic} ${tf} ${q.replace(/&max=\d+/, '')} -> ${r.status} ${txt.slice(0, 120)}`);
    if (!r.ok) {
      if (!p) throw Error('Capital.com ' + epic + ' ' + r.status);
      if (/daterange/i.test(txt) && span > 20 * ms && ++fails < 8) { span = Math.floor(span / 2); p--; continue; }
      break;
    }
    const j = await r.json();
    const a = (j.prices || []).map(x => ({ t: Date.parse(String(x.snapshotTimeUTC || x.snapshotTime).replace(' ', 'T') + (/Z|[+-]\d\d:?\d\d$/.test(x.snapshotTimeUTC || '') ? '' : 'Z')), o: px(x.openPrice), h: px(x.highPrice), l: px(x.lowPrice), c: px(x.closePrice) })).filter(k => isFinite(k.t) && isFinite(k.c));
    const add = a.filter(k => !out.length || k.t < out[0].t);
    if (to && !add.length) { to -= span; if (++fails > 10) break; continue; } // a gap (weekend/holiday): step further back
    if (!add.length) break;
    out = add.concat(out); to = out[0].t - 1000;
    if (!p && a.length < 20) break;
  }
  if (FULLTEST) console.log(`    ${epic} ${tf}: ${out.length} candles from ${out[0] && iso(out[0].t)}`);
  const now = Date.now(); return out.filter(k => k.t + ms <= now);
}
async function series(m, tf, n) {
  if (useCap && m.cap) return { R: await capital(m.cap, tf, n), via: 'Capital.com ' + m.cap };
  if (m.src === 'bn') return { R: await binance(m.data, tf, n), via: 'Binance ' + m.data };
  try { return { R: await binanceF(m.data, tf, n), via: 'Binance futures ' + m.data }; }
  catch (e) { if (m.alt) return { R: await binance(m.alt, tf, n), via: 'Binance ' + m.alt + ' (backup)' }; throw e; }
}

/* ---------- main ---------- */
(async () => {
  S.started = S.started || Date.now();
  const markets = E.DEF, ok = [], bad = [];
  if (useCap) { try { await capLogin(); } catch (e) { bad.push('Capital.com login: ' + e.message); } }
  for (const tf of TFS) for (const m of markets) {
    const ms = E.TFMS[tf], HTF = E.HI[tf], sk = m.id + ':' + tf, bo = E.strategyFor(tf) === 'breakout';
    try {
      // cheap check first: has a new candle closed since the last run?
      const probe = (await series(m, tf, 3)).R, lastT = probe.length ? probe[probe.length - 1].t : 0;
      if (S.seen[sk] === lastT && !env.FULL) { if (!ok.includes(m.name)) ok.push(m.name); S.fail[m.id] = 0; continue; }
      const { R, via } = await series(m, tf, 3000);
      if (R.length < 200) throw Error('only ' + R.length + ' candles');
      if (FULLTEST && env.STRATEGY === 'daily') { const v = E.evaluateDaily(R, { spread: m.spr || 5e-4 }); for (const k in v.all) { const a = v.all[k]; console.log(`  ${m.name} DAILY ${k}: ${a.n} trades, win ${Math.round(a.win * 100)}%, ${fR(a.exp)} each, t ${a.t.toFixed(2)}, recent ${a.oosN} ${fR(a.oos)}, maxDD ${a.dd.toFixed(1)}R`); } console.log(`  ${m.name} CHOSEN ${v.sid} gate ${v.gate} grade ${v.grade}`); continue; }
      if (FULLTEST && env.STRATEGY === 'breakout') { const b = E.evaluateBreakout(R, { spread: m.spr || 5e-4 }), B = b.stats, O = b.oosStats; console.log(`  ${m.name} BREAKOUT ${tf}: ${B.n} trades, win ${Math.round(B.win * 100)}%, ${fR(B.exp)} each, pf ${B.pf.toFixed(2)}, t ${b.tscore.toFixed(2)}, recent ${O.n} ${fR(O.exp)}, maxDD ${B.dd.toFixed(1)}R -> grade ${b.grade}`); continue; }
      let H = null; if (HTF) { try { H = (await series(m, HTF, 1000)).R; } catch (e) { } }
      const ev = E.evaluateFor(tf, R, H, { ms, hms: HTF ? E.TFMS[HTF] : 0, spread: m.spr || 5e-4 });
      S.seen[sk] = R[R.length - 1].t; S.fail[m.id] = 0; if (!ok.includes(m.name)) ok.push(m.name);
      const c = ev.current, news = E.newsBlock(tf, Date.now(), m.id) || E.riskBlock(tf, Date.now(), m.id), last = R[R.length - 1].c;
      console.log(`${m.name} ${tf} ${bo ? (ev.sid || 'daily') : 'pullback'}${news ? ' [' + news.n + ']' : ''}: ${R.length} candles via ${via}; test ${ev.stats.n} trades ${fR(ev.stats.exp)} t ${(ev.tscore || 0).toFixed(2)} grade ${ev.grade}; ${c ? (c.d > 0 ? 'BUY' : 'SELL') + ' age ' + c.age : 'no setup'}`);
      if (FULLTEST) continue;
      // breakout trades we alerted: tell the user when to move the stop, and when the trade is over
      const held = S.bo[sk];
      if (bo && held) {
        if (!c || c.t !== held.t) { await ntfy(`EXIT ${m.name} (1 day)`, `The exit rule fired - close the ${held.d > 0 ? 'BUY' : 'SELL'} trade from ${fp(held.e)} if it is still open. Price now ${fp(last)}.`, { priority: 4, tags: ['checkered_flag'] }); delete S.bo[sk]; }
        else if (held.d * (c.stopNow - held.stop) > 0) { held.stop = c.stopNow; await ntfy(`${m.name}: move stop to ${fp(c.stopNow)}`, `Breakout trade from ${fp(held.e)} is still running. New stop ${fp(c.stopNow)}. ${c.exitText || ''} Price now ${fp(last)}.`, { priority: 3, tags: ['arrow_up_small'] }); }
      }
      if (!c || !ev.gate || news || c.age > 2 || E.entryState(c, last) !== 'active') continue;
      const key = m.id + ':' + tf + ':' + c.t; if (S.sent[key]) continue;
      const units = ACCOUNT * RISK / 100 / c.r, lots = Math.floor(units / m.cs * 100) / 100, st = ev.stats;
      const title = `${c.d > 0 ? 'BUY' : 'SELL'} ${m.name} (${tf}) - Grade ${ev.grade}`;
      const exits = bo ? `Strategy: ${c.pname}. No fixed target. ${c.exitText} You'll get an alert when to move the stop and when to exit.` :
        (c.tp1 != null ? `TP1 ${fp(c.tp1)} (close half, then stop to entry) · TP2 ${fp(c.tp2)}` : `Target ${fp(c.tp2)} (close all)`);
      const msg = `Entry ${fp(c.e)} · Stop ${fp(bo ? c.stopNow : c.sl)}\n${exits}` +
        `\nSize: ${lots >= 0.01 ? lots.toFixed(2) + ' lots Exness' : 'below 0.01 lot on Exness'} · ${units >= 1 ? units.toFixed(2) : units.toFixed(4)} ${m.unit} · risks $${(ACCOUNT * RISK / 100).toFixed(2)}` +
        `\nTested: ${st.n} trades, ${Math.round(st.win * 100)}% won, ${fR(st.exp)} each · prices: ${via}`;
      await ntfy(title, msg, { priority: 5, tags: [c.d > 0 ? 'green_circle' : 'red_circle'] });
      S.sent[key] = Date.now(); if (bo) S.bo[sk] = { t: c.t, d: c.d, e: c.e, stop: c.stopNow };
    } catch (e) {
      console.log(m.name + ' ' + tf + ' failed: ' + e.message);
      S.fail[m.id] = (S.fail[m.id] || 0) + 1; if (!bad.some(x => x.startsWith(m.name + ':'))) bad.push(m.name + ': ' + e.message);
      if (S.fail[m.id] === 12 && (!S.warned[m.id] || Date.now() - S.warned[m.id] > 864e5)) { S.warned[m.id] = Date.now(); await ntfy(`My Signals: ${m.name} is not loading`, e.message + ' (for about an hour). Other markets keep working.', { priority: 3 }); }
    }
  }
  if (TOPIC && S.startedTopic !== TOPIC + ':v4' && !env.FULL) {
    S.startedTopic = TOPIC + ':v4';
    await ntfy('My Signals alert server is running', `Checking ${markets.length} markets every 5 minutes: 4h pullback, and on the 1 day chart the best of 4 classic strategies per market. News and holiday filters are on. Prices: ${useCap ? 'Capital.com ' + (CAPENV === 'live' ? 'Live' : 'Demo') : 'Binance'}.\nWorking: ${ok.join(', ') || 'none'}` + (bad.length ? `\nNot loading: ${bad.join('; ')}` : ''), { priority: 3, tags: ['rocket'] });
  }
  const cut = Date.now() - 14 * 864e5; for (const k in S.sent) if (S.sent[k] < cut) delete S.sent[k];
  fs.writeFileSync(STATE, JSON.stringify(S));
})().catch(e => { console.error(e); fs.writeFileSync(STATE, JSON.stringify(S)); process.exitCode = 0; });
