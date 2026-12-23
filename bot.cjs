// My Signals - alert server. GitHub runs this every 5 minutes (see .github/workflows/alerts.yml).
// It uses the same engine.js as the app and sends trade alerts to the ntfy app, so they arrive even when the phone is locked.
// It only READS prices. It never places trades.
'use strict';
const fs = require('fs');
const E = require('./engine.js');
const { Exness } = require('./exness.cjs');
const env = process.env;
const TF = E.TFMS[env.TIMEFRAME] ? env.TIMEFRAME : '4h';
const TFS = env.FULL ? [TF] : String(env.TIMEFRAMES || '4h,1d').split(',').map(x => x.trim()).filter(x => E.TFMS[x]);
const ACCOUNT = +env.ACCOUNT || 1000, RISK = +env.RISK || 1;
const TOPIC = (env.NTFY_TOPIC || '').trim(), APP = env.APP_URL || '';
const CAPENV = env.CAP_ENV === 'live' ? 'live' : 'demo';
const CAPBASE = CAPENV === 'live' ? 'https://api-capital.backend-capital.com' : 'https://demo-api-capital.backend-capital.com';
const useCap = !!(env.CAP_KEY && env.CAP_ID && env.CAP_PW);
const STATE = 'bot-state.json';
const FULLTEST = !!env.FULL;
const RELAXED = String(env.RELAXED || 'on').toLowerCase() !== 'off';
const JOIN = String(env.JOIN || 'on').toLowerCase() !== 'off'; // demo: also join a daily trend that is already running, at today's trailing stop // also trade / alert 'weaker proof' (grade C) setups // manual test run: evaluate every market, send nothing
let S = {}; try { S = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { }
S.sent = S.sent || {}; S.bo = S.bo || {};
S.exn = S.exn || {}; S.exn.trades = S.exn.trades || []; S.exn.done = S.exn.done || {}; S.exn.cond = S.exn.cond || {}; S.exn.warned = S.exn.warned || {}; S.seen = S.seen || {}; S.fail = S.fail || {}; S.warned = S.warned || {};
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
// markets traded only by this server (Capital.com data)
for (const x of [{ id: 'sol', cap: 'SOLUSD', name: 'Solana', sym: 'SOLUSD', src: 'cap', cs: 1, unit: 'coins', spr: 0.005 }, { id: 'xrp', cap: 'XRPUSD', name: 'XRP', sym: 'XRPUSD', src: 'cap', cs: 1, unit: 'coins', spr: 0.005 }]) if (!E.DEF.some(m => m.id === x.id)) E.DEF.push(x);
const EDGE_MOD = require('./edge.cjs');
if (!E.DEF.some(m => m.id === 'ustech')) E.DEF.push({ id: 'ustech', cap: 'US100', name: 'US Tech 100', sym: 'US100', src: 'cap', cs: 1, unit: 'contracts', spr: 0.0002 });
async function series(m, tf, n) {
  if (useCap && m.cap) return { R: await capital(m.cap, tf, n), via: 'Capital.com ' + m.cap };
  if (m.src === 'bn') return { R: await binance(m.data, tf, n), via: 'Binance ' + m.data };
  try { return { R: await binanceF(m.data, tf, n), via: 'Binance futures ' + m.data }; }
  catch (e) { if (m.alt) return { R: await binance(m.alt, tf, n), via: 'Binance ' + m.alt + ' (backup)' }; throw e; }
}

/* ---------- Exness demo auto-trading (runs on this server, also when your phone is off) ---------- */
const EXN_ON = !!(env.EXN_API_KEY && env.EXN_PRIVATE_KEY && env.EXN_ACCOUNT_ID && env.EXN_GATEWAY);
const EXN_MODE = String(env.EXN_TRADE || 'on').trim().toLowerCase(); // on | off (no new trades) | close (close all, no new trades)
const EXN_LIM = { risk: 1, maxOpen: Infinity, maxDay: Infinity, dayLoss: 3 }; // demo: no limit on the number of trades (one per market at a time)
const EXN_BASE = { gold: ['XAUUSD'], silver: ['XAGUSD'], oil: ['USOIL', 'XTIUSD', 'WTI'], btc: ['BTCUSD'], eth: ['ETHUSD'], eur: ['EURUSD'], nvda: ['NVDA'] };
let X = null, XEQ = 0;
const today = () => new Date().toISOString().slice(0, 10);
async function exWarn(key, title, msg) { if (S.exn.warned[key] && Date.now() - S.exn.warned[key] < 864e5) return; S.exn.warned[key] = Date.now(); await ntfy(title, msg, { priority: 3, tags: ['warning'] }); }
function exName(id) {
  const L = S.exn.inst || [];
  for (const b of EXN_BASE[id] || []) { const n = L.find(x => x === b) || L.find(x => x.startsWith(b) && x.length <= b.length + 2); if (n) return n; }
  return null;
}
async function exInit() {
  if (!EXN_ON || FULLTEST) return;
  if (String(env.EXN_ACCOUNT_KIND || '').toLowerCase() !== 'demo') { console.log('Exness: EXN_ACCOUNT_KIND is not demo - auto-trading stays off.'); return; }
  try {
    X = new Exness({ apiKey: env.EXN_API_KEY, privateKey: env.EXN_PRIVATE_KEY, accountId: env.EXN_ACCOUNT_ID, gateway: env.EXN_GATEWAY, state: S.exn });
    if (!S.exn.inst) { S.exn.inst = (await X.instruments()).instruments || []; console.log('Exness instruments:', S.exn.inst.length); }
    const snap = await X.snapshot(), pos = (snap.positions || []).filter(p => p.state !== 'closed'), st = snap.account_state || {};
    XEQ = +st.equity || +st.balance || 0;
    if (S.exn.day !== today()) { S.exn.day = today(); S.exn.count = 0; S.exn.dayStart = XEQ; S.exn.halt = ''; }
    for (const t of S.exn.trades.filter(t => t.open)) if (!pos.some(p => p.position_id === t.pid)) { t.open = false; await ntfy(`Exness demo: ${t.name} trade closed`, `Closed by its stop-loss or target. Equity now ${XEQ.toFixed(2)}.`, { priority: 3, tags: ['checkered_flag'] }); }
    if (EXN_MODE === 'close') for (const t of S.exn.trades.filter(t => t.open)) { try { await X.close(t.pid); t.open = false; await ntfy(`Exness demo: closed ${t.name}`, 'Closed because EXN_TRADE is set to close.', { priority: 3 }); } catch (e) { console.log('Exness close failed', e.message); } }
    if (S.exn.dayStart && S.exn.halt !== today() && XEQ <= S.exn.dayStart * (1 - EXN_LIM.dayLoss / 100)) { S.exn.halt = today(); await ntfy('Exness demo: paused for today', `Down ${EXN_LIM.dayLoss}% today - no new trades until tomorrow. Open trades keep their stops.`, { priority: 4 }); }
    if (!S.exn.hello) { S.exn.hello = Date.now(); await ntfy('Exness demo connected', `Account ${env.EXN_ACCOUNT_ID}: equity ${XEQ.toFixed(2)} ${(await X.account()).settings?.currency || ''}. Auto-trading is ${EXN_MODE === 'on' ? 'ON' : 'OFF'}: 1% risk per trade, no limit on the number of trades (one per market at a time), pause after -3% in a day.`, { priority: 3, tags: ['link'] }); }
    console.log(`Exness: equity ${XEQ}, open positions ${pos.length}, mode ${EXN_MODE}`);
  } catch (e) { console.log('Exness init failed: ' + e.message); X = null; await exWarn('init', 'Exness connection problem', e.message + ' - check the 4 EXN_ secrets on GitHub.'); }
}
async function exEnter(m, tf, c, ev, bo) {
  if (!X || EXN_MODE !== 'on') return;
  const key = m.id + ':' + tf + ':' + c.t; if (S.exn.done[key] && Date.now() - S.exn.done[key] < 12 * 36e5) return;
  const open = S.exn.trades.filter(t => t.open);
  if (open.some(t => t.mid === m.id)) return;
  if (open.length >= EXN_LIM.maxOpen) { console.log(`Exness: skip ${m.name}, ${EXN_LIM.maxOpen} trades already open`); return; }
  if (S.exn.count >= EXN_LIM.maxDay || S.exn.halt === today()) { console.log(`Exness: skip ${m.name}, daily limit`); return; }
  const name = exName(m.id);
  if (!name) { S.exn.done[key] = Date.now(); await exWarn('noinst:' + m.id, `Exness: no ${m.name} on your account`, `Your Exness account doesn't offer ${m.name}, so that signal was not traded there.`); return; }
  const cond = S.exn.cond[name] || (S.exn.cond[name] = await X.conditions(name));
  const px = await X.lastBid(name), d = c.d, dist = Math.abs(c.e - (bo ? c.stopNow : c.sl));
  if (!(dist > 0)) return;
  const cs = +(cond.contract_size || 1), step = +(cond.volume_step || 0.01), vmin = +(cond.volume_min || step), vmax = +(cond.volume_max || 1e9);
  const risk$ = XEQ * EXN_LIM.risk / 100; let vol = Math.floor(risk$ / (dist * cs) / step + 1e-9) * step;
  if (vol < vmin) { S.exn.done[key] = Date.now(); await exWarn('small:' + m.id, `Exness: ${m.name} signal skipped`, `The smallest size (${vmin}) would risk about $${(vmin * cs * dist).toFixed(2)}, more than 1% of your demo ($${risk$.toFixed(2)}).`); return; }
  vol = Math.min(vol, vmax);
  const dg = cond.point_digits != null ? +cond.point_digits : (px >= 1000 ? 2 : px >= 10 ? 3 : 5), P = x => (+x).toFixed(dg), vd = (String(step).split('.')[1] || '').length;
  const sl = px - d * dist, tp = !bo && c.tp2 != null ? px + d * Math.abs(c.tp2 - c.e) : null;
  const body = { instrument: name, side: d > 0 ? 'buy' : 'sell', volume: vol.toFixed(vd), stop_loss_price: P(sl), comment: 'MySignals' }; if (tp != null) body.take_profit_price = P(tp);
  await X.open(body);
  const snap = await X.snapshot();
  const pos = (snap.positions || []).filter(p => p.instrument === name && p.state !== 'closed').sort((a, b) => Date.parse(b.create_time) - Date.parse(a.create_time))[0];
  const op = pos && pos.open_price ? +pos.open_price : px;
  S.exn.trades.unshift({ mid: m.id, name: m.name, inst: name, tf, sigT: c.t, d, pid: pos && pos.position_id, open: true, op, off: op - c.e, sl: +P(sl), tp: tp != null ? +P(tp) : null, tp1: !bo && c.tp1 != null ? op + d * Math.abs(c.tp1 - c.e) : null, be: false, bo, dg, vol: +vol.toFixed(vd), t: Date.now() });
  S.exn.trades = S.exn.trades.slice(0, 60); S.exn.done[key] = Date.now(); S.exn.count++;
  await ntfy(`Exness demo: ${d > 0 ? 'BUY' : 'SELL'} ${m.name} opened`, `${vol.toFixed(vd)} lots ${name} at about ${P(op)} · stop ${P(sl)}${tp != null ? ' · target ' + P(tp) : ' · trailing stop, no fixed target'} · risk about $${risk$.toFixed(2)} (1%).`, { priority: 4, tags: [d > 0 ? 'green_circle' : 'red_circle'] });
}
async function exManage(m, tf, ev, R) {
  if (!X) return;
  for (const t of S.exn.trades.filter(t => t.open && t.mid === m.id && t.tf === tf)) {
    try {
      const cur = ev.current;
      if (t.bo) {
        if (!cur || cur.t !== t.sigT) { await X.close(t.pid); t.open = false; await ntfy(`Exness demo: closed ${t.name}`, 'The exit rule fired (the trend ended).', { priority: 4, tags: ['checkered_flag'] }); continue; }
        const ns = +(cur.stopNow + t.off).toFixed(t.dg);
        if (t.d * (ns - t.sl) > 0) {
          const px = await X.lastBid(t.inst);
          if (t.d * (px - ns) <= 0) { await X.close(t.pid); t.open = false; await ntfy(`Exness demo: closed ${t.name}`, 'Price is already past the new stop - closed.', { priority: 4 }); continue; }
          await X.setSLTP(t.pid, ns.toFixed(t.dg), t.tp != null ? t.tp.toFixed(t.dg) : null); t.sl = ns;
          await ntfy(`Exness demo: ${t.name} stop moved`, `New stop ${ns.toFixed(t.dg)}.`, { priority: 2 });
        }
      } else if (!t.be && t.tp1 != null && R.length) {
        const hi = Math.max(...R.slice(-3).map(k => k.h)) + t.off, lo = Math.min(...R.slice(-3).map(k => k.l)) + t.off;
        if (t.d > 0 ? hi >= t.tp1 : lo <= t.tp1) { await X.setSLTP(t.pid, t.op.toFixed(t.dg), t.tp != null ? t.tp.toFixed(t.dg) : null); t.be = true; t.sl = t.op; await ntfy(`Exness demo: ${t.name} stop at entry`, 'First target reached - stop moved to the entry price.', { priority: 2 }); }
      }
    } catch (e) { console.log(`Exness manage ${t.name} failed: ${e.message}`); }
  }
}

/* ---------- Capital.com DEMO auto-trading from this server (no phone needed) ---------- */
const CAP_DEMO = useCap && CAPENV === 'demo' && CAPBASE.includes('demo-api');
const CAP_TRADE = CAP_DEMO && String(env.CAP_TRADE || 'off').toLowerCase() === 'on'; // daily-trend entries (now off: the active engine trades)
if (env.FORCE) { for (const k in (S.cap && S.cap.done) || {}) S.cap.done[k] = 0; }
const CAP_RISK = Math.min(Math.max(+env.CAP_RISK || 10, 0.1), 10);
S.cap = S.cap || { trades: [], done: {}, warned: {} };
let CEQ = 0, CPOS = [];
async function cj(method, path, body) {
  await sleep(200);
  const r = await fetch(CAPBASE + path, { method, headers: { CST, 'X-SECURITY-TOKEN': SEC, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j = {}; try { j = t ? JSON.parse(t) : {}; } catch (e) { }
  if (!r.ok) throw Error(`Capital.com ${r.status} ${j.errorCode || t.slice(0, 120)}`); return j;
}
async function capConfirm(ref) {
  for (let k = 0; k < 8; k++) { await sleep(k ? 700 : 300); try { const c = await cj('GET', '/api/v1/confirms/' + encodeURIComponent(ref)); if (c.dealStatus) { if (c.dealStatus !== 'ACCEPTED') throw Error('Rejected: ' + (c.reason || c.status)); const ad = (c.affectedDeals || []).find(x => /OPEN/i.test(x.status || '')) || (c.affectedDeals || [])[0]; return ad && ad.dealId || c.dealId; } } catch (e) { if (/Rejected/.test(e.message)) throw e; } }
  throw Error('Capital.com did not confirm the order');
}
async function capInitT() {
  if (!CAP_DEMO || FULLTEST || !CST) return;
  try {
    const a = await cj('GET', '/api/v1/accounts'); const acc = (a.accounts || []).find(x => x.preferred) || (a.accounts || [])[0]; const b = (acc && acc.balance) || {};
    CEQ = (+b.balance || 0) + (+b.profitLoss || 0);
    CPOS = (await cj('GET', '/api/v1/positions')).positions || [];
    const ids = new Set(CPOS.map(x => x.position.dealId));
    for (const t of S.cap.trades.filter(t => t.open)) if (!ids.has(t.id)) { t.open = false; await ntfy(`Capital.com demo: ${t.name} closed`, `Closed by its stop. Demo equity now ${CEQ.toFixed(2)}.`, { priority: 3, tags: ['checkered_flag'] }); }
    console.log(`Capital.com demo trading: equity ${CEQ.toFixed(2)}, open positions ${CPOS.length}, risk ${CAP_RISK}% per trade`);
    if (String(env.CAP_MAXLEV || 'on').toLowerCase() === 'on') await capMaxLeverage();
    if (CAP_TRADE) await capTopUp();
  } catch (e) { console.log('Capital.com trading init failed: ' + e.message); CEQ = 0; }
}
// demo: use the highest leverage Capital.com allows for each asset type, so bigger positions fit the margin
async function capMaxLeverage() {
  try {
    const pr = await cj('GET', '/api/v1/accounts/preferences'), L = pr.leverages || {}, want = {}, changed = [];
    for (const k in L) { const av = (L[k].available || []).map(Number).filter(x => x > 0); if (!av.length) continue; const mx = Math.max(...av); if (+L[k].current !== mx) { want[k] = mx; changed.push(`${k.toLowerCase()} ${L[k].current}→${mx}`); } }
    if (!changed.length) { console.log('Capital.com leverage already at maximum: ' + Object.entries(L).map(([k, v]) => k.toLowerCase() + ' ' + v.current).join(', ')); return; }
    await cj('PUT', '/api/v1/accounts/preferences', { leverages: want });
    console.log('Capital.com leverage changed: ' + changed.join(', '));
    await ntfy('Capital.com demo: leverage raised', 'Set to the highest allowed: ' + changed.join(', ') + '.', { priority: 3 });
  } catch (e) { console.log('Capital.com leverage change failed: ' + e.message); }
}
// demo: bring open trades up to the current risk % by adding to them (same direction, same stop)
async function capTopUp() {
  const risk$ = CEQ * CAP_RISK / 100;
  for (const t of S.cap.trades.filter(t => t.open && !t.topUp && (t.riskPct || 0) < CAP_RISK)) {
    try {
      const mk = await cj('GET', '/api/v1/markets/' + encodeURIComponent(t.epic)), sn = mk.snapshot || {}, dr = mk.dealingRules || {}, ins = mk.instrument || {};
      const px = t.d > 0 ? +sn.offer : +sn.bid, dist = Math.abs(px - t.sl); if (!px || t.d * (px - t.sl) <= 0) continue;
      const ls = +ins.lotSize || 1, inc = (dr.minSizeIncrement && +dr.minSizeIncrement.value) || 0.01, mn = (dr.minDealSize && +dr.minDealSize.value) || inc;
      const have = CPOS.filter(x => x.market && x.market.epic === t.epic).reduce((a, x) => a + (+x.position.size || 0), 0);
      let add = Math.floor((risk$ / dist / ls - have) / inc + 1e-9) * inc; add = +add.toFixed(8);
      t.riskPct = CAP_RISK;
      if (add < mn) { console.log(`Capital.com: ${t.name} already at about ${CAP_RISK}% risk`); continue; }
      const j = await cj('POST', '/api/v1/positions', { epic: t.epic, direction: t.d > 0 ? 'BUY' : 'SELL', size: add, guaranteedStop: false, stopLevel: t.sl });
      const id = await capConfirm(j.dealReference);
      S.cap.trades.unshift(Object.assign({}, t, { id, t: Date.now(), riskPct: CAP_RISK, topUp: true }));
      CPOS.push({ market: { epic: t.epic }, position: { dealId: id, size: add } });
      console.log(`Capital.com: added ${add} to ${t.name} (now about ${CAP_RISK}% risk)`);
      await ntfy(`Capital.com demo: ${t.name} size increased`, `Added ${add} (${t.d > 0 ? 'BUY' : 'SELL'}) with the same stop ${t.sl}. Total risk now about $${risk$.toFixed(2)} (${CAP_RISK}%).`, { priority: 3 });
    } catch (e) { console.log(`Capital.com top-up ${t.name} failed: ${e.message}`); await ntfy(`Capital.com demo: could not enlarge ${t.name}`, e.message, { priority: 2 }); }
  }
}
async function capEnter(m, tf, c, ev, bo) {
  if (!CAP_TRADE || !CEQ || !m.cap) return;
  const key = m.id + ':' + tf + ':' + c.t;
  if (CPOS.some(x => x.market && x.market.epic === m.cap)) return; // already holding this market
  if (S.cap.done[key] && Date.now() - S.cap.done[key] < 12 * 36e5) return; // re-enter a running trend at most every 12 hours after a trade closed
  const mk = await cj('GET', '/api/v1/markets/' + encodeURIComponent(m.cap)), sn = mk.snapshot || {}, dr = mk.dealingRules || {}, ins = mk.instrument || {};
  const d = c.d, px = d > 0 ? +sn.offer : +sn.bid, stop = bo ? c.stopNow : c.sl, dist = Math.abs(px - stop);
  if (!px || d * (px - stop) <= 0) { console.log(`Capital.com: ${m.name} price already past the stop`); return; }
  const ls = +ins.lotSize || 1, inc = (dr.minSizeIncrement && +dr.minSizeIncrement.value) || 0.01, mn = (dr.minDealSize && +dr.minDealSize.value) || inc;
  const risk$ = CEQ * CAP_RISK / 100; let z = Math.floor(risk$ / dist / ls / inc + 1e-9) * inc; z = +z.toFixed(8);
  if (z < mn) { S.cap.done[key] = Date.now(); console.log(`Capital.com: ${m.name} skipped, smallest size ${mn} risks $${(mn * ls * dist).toFixed(2)} > $${risk$.toFixed(2)}`); await ntfy(`Capital.com demo: ${m.name} skipped`, `The smallest size (${mn}) would risk $${(mn * ls * dist).toFixed(2)}, more than ${CAP_RISK}% of the demo ($${risk$.toFixed(2)}).`, { priority: 2 }); return; }
  const dg = sn.decimalPlacesFactor != null ? +sn.decimalPlacesFactor : 5, R5 = x => +(+x).toFixed(dg);
  const body = { epic: m.cap, direction: d > 0 ? 'BUY' : 'SELL', size: z, guaranteedStop: false, stopLevel: R5(stop) };
  if (!bo && c.tp2 != null) body.profitLevel = R5(px + d * Math.abs(c.tp2 - c.e));
  const j = await cj('POST', '/api/v1/positions', body); const id = await capConfirm(j.dealReference);
  S.cap.trades.unshift({ id, mid: m.id, name: m.name, epic: m.cap, tf, sigT: c.t, d, sl: R5(stop), bo, dg, open: true, t: Date.now(), riskPct: CAP_RISK }); S.cap.trades = S.cap.trades.slice(0, 60);
  S.cap.done[key] = Date.now(); CPOS.push({ market: { epic: m.cap }, position: { dealId: id } });
  console.log(`Capital.com: opened ${body.direction} ${m.name} ${z}`);
  await ntfy(`Capital.com demo: ${body.direction} ${m.name} opened`, `Size ${z} at about ${R5(px)} · stop ${R5(stop)}${body.profitLevel ? ' · target ' + body.profitLevel : ' · trailing stop'} · risk about $${risk$.toFixed(2)} (${CAP_RISK}%).`, { priority: 4, tags: [d > 0 ? 'green_circle' : 'red_circle'] });
}
async function capManage(m, tf, ev) {
  if (!CAP_DEMO || !CEQ) return;
  for (const t of S.cap.trades.filter(t => t.open && t.mid === m.id && t.tf === tf && t.bo)) {
    try {
      const cur = ev.current;
      if (!cur || cur.t !== t.sigT) { await cj('DELETE', '/api/v1/positions/' + encodeURIComponent(t.id)); t.open = false; await ntfy(`Capital.com demo: closed ${t.name}`, 'The exit rule fired (the trend ended).', { priority: 4 }); continue; }
      const ns = +cur.stopNow.toFixed(t.dg);
      if (t.d * (ns - t.sl) > 0) { await cj('PUT', '/api/v1/positions/' + encodeURIComponent(t.id), { guaranteedStop: false, stopLevel: ns }); t.sl = ns; await ntfy(`Capital.com demo: ${t.name} stop moved`, `New stop ${ns}.`, { priority: 2 }); }
    } catch (e) { console.log(`Capital.com manage ${t.name} failed: ${e.message}`); }
  }
}

/* ---------- ACTIVE engine: pending orders at Capital.com (demo), refreshed every run ---------- */
const ACT_ON = CAP_DEMO && String(env.ACT_TRADE || 'off').toLowerCase() === 'on';
const ACT_TF = E.TFMS[env.ACT_TF] ? env.ACT_TF : '1h', ACT_RISK = Math.min(Math.max(+env.ACT_RISK || 1, 0.1), 10), ACT_HOLD_H = 48, ACT_GTD_H = 8;
const ACT_TP_R = Math.max(+(env.ACT_TP_R ?? 1) || 1, 0.3); // swing take-profit distance in R (1 = as far as the stop)
const ACT_NOW = String(env.ACT_NOW || 'on').toLowerCase() === 'on'; // swing enters at market straight away (follow the 1h trend) instead of waiting orders
const ACT_MARKETS = String(env.ACT_MARKETS || 'silver,oil,eur').split(',').map(x => x.trim()); // swing experiment: only markets the pro engine doesn't trade
S.act = S.act || {}; S.act.orders = S.act.orders || {}; S.act.trades = S.act.trades || []; S.act.pick = S.act.pick || {}; S.act.log = S.act.log || [];
const isoUTC = t => new Date(t).toISOString().slice(0, 19);
function alog(x) { console.log('ACTIVE ' + x); S.act.log.unshift({ t: Date.now(), m: x }); S.act.log = S.act.log.slice(0, 80); }
// enter now at market in the direction of the 1h trend: stop 1.5 ATR, take-profit 3 ATR (2R), 1% risk, closes after 48 h at the latest
async function actMarket(m) {
  const R = await capital(m.cap, ACT_TF, 300); if (R.length < 210) { alog(`${m.name}: not enough 1h candles`); return; }
  const c = R.map(k => k.c), ema = n => { const k = 2 / (n + 1); let e = c[0]; for (const x of c) e = x * k + e * (1 - k); return e; };
  const e50 = ema(50), e200 = ema(200), last = c[c.length - 1];
  let tr = 0; for (let i = R.length - 14; i < R.length; i++) tr += Math.max(R[i].h - R[i].l, Math.abs(R[i].h - R[i - 1].c), Math.abs(R[i].l - R[i - 1].c)); const atr = tr / 14;
  const d = last > e50 && e50 > e200 ? 1 : last < e50 && e50 < e200 ? -1 : (last > e50 ? 1 : -1);
  const mk = await cj('GET', '/api/v1/markets/' + encodeURIComponent(m.cap)), sn = mk.snapshot || {}, dr = mk.dealingRules || {}, ins = mk.instrument || {};
  const ls = +ins.lotSize || 1, inc = (dr.minSizeIncrement && +dr.minSizeIncrement.value) || 0.01, mn = (dr.minDealSize && +dr.minDealSize.value) || inc;
  const dg = sn.decimalPlacesFactor != null ? +sn.decimalPlacesFactor : 5, P = x => +(+x).toFixed(dg), px = d > 0 ? +sn.offer : +sn.bid;
  if (!(px > 0) || !(atr > 0)) { alog(`${m.name}: no live price`); return; }
  const r = 1.5 * atr, sl = px - d * r, tp = px + d * ACT_TP_R * r;
  let z = Math.floor(CEQ * ACT_RISK / 100 / r / ls / inc + 1e-9) * inc; z = +z.toFixed(8);
  if (z < mn) { alog(`${m.name}: smallest size risks more than ${ACT_RISK}%, skipped`); return; }
  const body = { epic: m.cap, direction: d > 0 ? 'BUY' : 'SELL', size: z, guaranteedStop: false, stopLevel: P(sl), profitLevel: P(tp) };
  try {
    const j = await cj('POST', '/api/v1/positions', body); const id = await capConfirm(j.dealReference);
    S.act.trades.unshift({ id, mid: m.id, name: m.name, epic: m.cap, d, open: true, t: Date.now(), level: px, size: z }); S.act.trades = S.act.trades.slice(0, 200);
    S.act.orders[m.cap] = [];
    alog(`${m.name}: ${body.direction} NOW ${z} @ ~${P(px)} (stop ${body.stopLevel}, target ${body.profitLevel})`);
    await ntfy(`Swing: ${body.direction} ${m.name} opened`, `Size ${z} at about ${P(px)}. Stop ${body.stopLevel} · target ${body.profitLevel}. Risk about ${ACT_RISK}% of the demo.`, { priority: 4, tags: [d > 0 ? 'green_circle' : 'red_circle'] });
  } catch (e) { alog(`${m.name}: trade refused - ${e.message}`); }
}
async function actRun() {
  if (!ACT_ON || FULLTEST || !CST || !CEQ) return;
  const ms = E.TFMS[ACT_TF];
  let wo = (await cj('GET', '/api/v1/workingorders')).workingOrders || [];
  let pos = (await cj('GET', '/api/v1/positions')).positions || [];
  const posByEpic = e => pos.filter(x => x.market && x.market.epic === e);
  // 1. trades that closed since last run
  const ids = new Set(pos.map(x => x.position.dealId));
  for (const t of S.act.trades.filter(t => t.open)) if (![t.id].concat(t.ids || []).some(i => ids.has(i))) {
    t.open = false; t.closed = Date.now();
    await ntfy(`Swing: ${t.name} ${t.d > 0 ? 'BUY' : 'SELL'} closed`, `Hit its ${t.tpHint || 'stop-loss or take-profit'}. Demo equity now $${CEQ.toFixed(2)}.`, { priority: 3, tags: ['checkered_flag'] });
    alog(`${t.name} trade closed`);
  }
  for (const m of E.DEF.filter(m => m.cap && ACT_MARKETS.includes(m.id))) {
    try {
      if ((S.pro && ((S.pro.orders[m.cap] || []).length || S.pro.trades.some(t => t.open && t.epic === m.cap)))) { alog(`${m.name}: left to the pro engine`); continue; }
      const mine = new Set(S.act.orders[m.cap] || []), myWo = wo.filter(x => mine.has(x.workingOrderData.dealId));
      const held = posByEpic(m.cap);
      // 2. a pending order filled -> record it, cancel the other side
      for (const x of held) {
        const id = x.position.dealId; if (S.act.trades.some(t => t.id === id) || S.cap.trades.some(t => t.id === id && t.open)) continue;
        if (!myWo.length && !(S.act.orders[m.cap] || []).length) continue; // not ours (market trades are recorded when opened)
        const d = x.position.direction === 'BUY' ? 1 : -1;
        S.act.trades.unshift({ id, mid: m.id, name: m.name, epic: m.cap, d, open: true, t: Date.now(), level: +x.position.level, size: +x.position.size });
        S.act.trades = S.act.trades.slice(0, 200);
        alog(`${m.name} ${d > 0 ? 'BUY' : 'SELL'} order filled at ${x.position.level}`);
        await ntfy(`Swing: ${d > 0 ? 'BUY' : 'SELL'} ${m.name} filled`, `Size ${x.position.size} at ${x.position.level}. Stop ${x.position.stopLevel ?? '-'} · target ${x.position.profitLevel ?? '-'}. Risk about ${ACT_RISK}% of the demo.`, { priority: 4, tags: [d > 0 ? 'green_circle' : 'red_circle'] });
      }
      if (held.length) {
        // top up our open trade to the current risk setting (same stop and target)
        const mt = S.act.trades.find(t => t.open && t.epic === m.cap);
        const ours = mt ? held.filter(x => x.position.dealId === mt.id || (mt.ids || []).includes(x.position.dealId)) : [];
        if (ours.length && ours[0].position.stopLevel != null) {
          const mk = await cj('GET', '/api/v1/markets/' + encodeURIComponent(m.cap)), sn = mk.snapshot || {}, dr = mk.dealingRules || {}, ins = mk.instrument || {};
          const ls = +ins.lotSize || 1, inc = (dr.minSizeIncrement && +dr.minSizeIncrement.value) || 0.01, mn = (dr.minDealSize && +dr.minDealSize.value) || inc;
          const p0 = ours[0].position, d = p0.direction === 'BUY' ? 1 : -1, sl = +p0.stopLevel, px = d > 0 ? +sn.offer : +sn.bid;
          const dg = sn.decimalPlacesFactor != null ? +sn.decimalPlacesFactor : 5, e0 = +(mt.level || p0.level);
          let tp = p0.profitLevel != null ? +p0.profitLevel : null; const tpNew = +(e0 + d * ACT_TP_R * Math.abs(e0 - sl)).toFixed(dg);
          // bring the take-profit closer if the setting changed (never past the current price)
          if (tp == null || d * (tp - tpNew) > 0) { if (d * (tpNew - px) > 0) { let ok = 0; for (const x of ours) { try { await cj('PUT', '/api/v1/positions/' + encodeURIComponent(x.position.dealId), { stopLevel: sl, profitLevel: tpNew }); ok++; } catch (e) { alog(`${m.name}: take-profit move refused - ${e.message}`); } } if (ok) { alog(`${m.name}: take-profit moved to ${tpNew}`); tp = tpNew; } } }
          const dist = d * (px - sl), cur = ours.reduce((a, x) => a + (+x.position.size) * Math.abs(+x.position.level - sl) * ls, 0), want = CEQ * ACT_RISK / 100;
          if (dist > 0 && cur < want * 0.8) {
            let z = Math.floor((want - cur) / dist / ls / inc + 1e-9) * inc; z = +z.toFixed(8);
            if (z >= mn) {
              const body = { epic: m.cap, direction: p0.direction, size: z, guaranteedStop: false, stopLevel: sl }; if (tp != null) body.profitLevel = tp;
              try { const j = await cj('POST', '/api/v1/positions', body); const id = await capConfirm(j.dealReference); mt.ids = (mt.ids || []).concat(id); alog(`${m.name}: added ${z} to reach ${ACT_RISK}% risk (stop ${sl}, target ${tp})`); await ntfy(`Swing: ${m.name} size increased`, `Added ${z} at about ${px}. Same stop ${sl} and target ${tp}. Risk now about ${ACT_RISK}% of the demo.`, { priority: 3, tags: ['arrow_up'] }); }
              catch (e) { alog(`${m.name}: top-up refused - ${e.message}`); }
            }
          }
        }
        for (const x of myWo) { try { await cj('DELETE', '/api/v1/workingorders/' + encodeURIComponent(x.workingOrderData.dealId)); } catch (e) { } }
        S.act.orders[m.cap] = [];
        // 3. time exit after 2 days
        for (const t of S.act.trades.filter(t => t.open && t.epic === m.cap && Date.now() - t.t > ACT_HOLD_H * 36e5)) {
          try { for (const pid of [t.id].concat(t.ids || [])) { try { await cj('DELETE', '/api/v1/positions/' + encodeURIComponent(pid)); } catch (e) { } } t.open = false; alog(`${m.name} closed after ${ACT_HOLD_H} h`); await ntfy(`Swing: ${m.name} closed`, `Open for ${ACT_HOLD_H} hours without hitting stop or target - closed.`, { priority: 3 }); } catch (e) { }
        }
        continue;
      }
      // 4. no position: cancel old orders, place fresh ones
      for (const x of myWo) { try { await cj('DELETE', '/api/v1/workingorders/' + encodeURIComponent(x.workingOrderData.dealId)); } catch (e) { } }
      S.act.orders[m.cap] = [];
      if (E.newsBlock(ACT_TF, Date.now(), m.id) || E.riskBlock(ACT_TF, Date.now(), m.id)) { alog(`${m.name}: no orders (news / holiday / weekend filter)`); continue; }
      if (ACT_NOW) { await actMarket(m); continue; }
      const day = new Date().toISOString().slice(0, 10);
      if (!S.act.pick[m.id] || S.act.pick[m.id].day !== day) {
        const Rl = await capital(m.cap, ACT_TF, 3000); let best = null;
        for (const v of ['brk', 'brk2', 'band']) { const a = E.evaluateActive(Rl, { ms, spread: m.spr || 5e-4, variant: v }); if (!best || a.stats.exp > best.exp) best = { v, exp: a.stats.exp, n: a.stats.n }; }
        S.act.pick[m.id] = { day, v: best.v, exp: best.exp, n: best.n };
      }
      const pk = S.act.pick[m.id], R = await capital(m.cap, ACT_TF, 400);
      const a = E.evaluateActive(R, { ms, spread: m.spr || 5e-4, variant: pk.v });
      if (!a.orders.length) continue;
      const mk = await cj('GET', '/api/v1/markets/' + encodeURIComponent(m.cap)), sn = mk.snapshot || {}, dr = mk.dealingRules || {}, ins = mk.instrument || {};
      const ls = +ins.lotSize || 1, inc = (dr.minSizeIncrement && +dr.minSizeIncrement.value) || 0.01, mn = (dr.minDealSize && +dr.minDealSize.value) || inc;
      const dg = sn.decimalPlacesFactor != null ? +sn.decimalPlacesFactor : 5, P = x => +(+x).toFixed(dg), bid = +sn.bid, ask = +sn.offer;
      const placed = [];
      for (const o of a.orders) {
        // an order on the wrong side of the current price would fill at once: skip it
        const px = o.d > 0 ? ask : bid;
        if (o.type === 'STOP' ? o.d * (o.level - px) <= 0 : o.d * (px - o.level) <= 0) continue;
        const risk$ = CEQ * ACT_RISK / 100; let z = Math.floor(risk$ / o.r / ls / inc + 1e-9) * inc; z = +z.toFixed(8);
        if (z < mn) { alog(`${m.name}: smallest size risks more than ${ACT_RISK}%, skipped`); continue; }
        const body = { epic: m.cap, direction: o.d > 0 ? 'BUY' : 'SELL', size: z, level: P(o.level), type: o.type, guaranteedStop: false, stopLevel: P(o.sl), profitLevel: P(o.tp), goodTillDate: isoUTC(Date.now() + ACT_GTD_H * 36e5) };
        try { const j = await cj('POST', '/api/v1/workingorders', body); const id = await capConfirm(j.dealReference); placed.push(id); alog(`${m.name}: ${body.direction} ${o.type} ${z} @ ${body.level} (stop ${body.stopLevel}, target ${body.profitLevel})`); }
        catch (e) { alog(`${m.name}: order refused - ${e.message}`); }
      }
      S.act.orders[m.cap] = placed;
    } catch (e) { alog(`${m.name}: ${e.message}`); }
  }
  // 5. one short daily report
  const day = new Date().toISOString().slice(0, 10);
  if (false && S.act.reportDay !== day) {
    const closed = S.act.trades.filter(t => t.closed && Date.now() - t.closed < 864e5).length, open = S.act.trades.filter(t => t.open).length;
    if (S.act.eqDay) await ntfy('My Signals daily report', `Demo equity $${CEQ.toFixed(2)} (${CEQ >= S.act.eqDay ? '+' : ''}${(CEQ - S.act.eqDay).toFixed(2)} in 24 h). Trades closed: ${closed}. Open now: ${open}.`, { priority: 3, tags: ['bar_chart'] });
    S.act.reportDay = day; S.act.eqDay = CEQ;
  }
}

/* ---------- PRO engine: proven daily trend system, breakout stop orders waiting at Capital.com ---------- */
const PRO_ON = CAP_DEMO && String(env.PRO_TRADE || 'on').toLowerCase() === 'on';
const PRO_RISK = Math.min(Math.max(+env.PRO_RISK || 1, 0.1), 10), PRO_HEAT = Math.max(+env.PRO_HEAT || 4, PRO_RISK);
const PRO_TP = Math.max(+(env.PRO_TP ?? 6) || 0, 0); // take-profit in R on every trade (6R tested best); the stop still trails
const GROUP = { sol: 'crypto', xrp: 'crypto', btc: 'crypto', eth: 'crypto', gold: 'metals', silver: 'metals', nvda: 'ustech', ustech: 'ustech' }, GROUP_MAX = 2; // correlated markets share one budget (in % risk)
S.pro = S.pro || {}; S.pro.orders = S.pro.orders || {}; S.pro.trades = S.pro.trades || []; S.pro.log = S.pro.log || [];
function plog(x) { console.log('PRO ' + x); S.pro.log.unshift({ t: Date.now(), m: x }); S.pro.log = S.pro.log.slice(0, 100); }
const sma5 = R => R.slice(-5).reduce((a, k) => a + k.c, 0) / 5;
async function proOpenMR(m, R, sg) {
  const mk = await cj('GET', '/api/v1/markets/' + encodeURIComponent(m.cap)), sn = mk.snapshot || {}, dr = mk.dealingRules || {}, ins = mk.instrument || {};
  const ls = +ins.lotSize || 1, inc = (dr.minSizeIncrement && +dr.minSizeIncrement.value) || 0.01, mn = (dr.minDealSize && +dr.minDealSize.value) || inc;
  const dg = sn.decimalPlacesFactor != null ? +sn.decimalPlacesFactor : 5, P = x => +(+x).toFixed(dg), d = sg.d, px = d > 0 ? +sn.offer : +sn.bid;
  const sl = sg.sl, r = d * (px - sl), tp = sma5(R), tag = `${m.name}: ${d > 0 ? 'BUY' : 'SELL'} signal (${E.DAILY[sg.sid].name}, ${sg.n} past trades, ${sg.exp >= 0 ? '+' : ''}${sg.exp.toFixed(2)}R each)`;
  if (!(px > 0) || r <= 0) { plog(`${tag} - price already past the stop, skipped`); return false; }
  if (d * (tp - px) < 0.2 * r) { plog(`${tag} - already back at the 5-day average, skipped`); (S.pro.mrDone = S.pro.mrDone || {})[m.id + ':' + sg.tsig] = 1; return false; }
  let z = Math.floor(CEQ * PRO_RISK / 100 / r / ls / inc + 1e-9) * inc; z = +z.toFixed(8);
  if (z < mn) { plog(`${tag} - smallest size risks more than ${PRO_RISK}%, skipped`); return false; }
  const body = { epic: m.cap, direction: d > 0 ? 'BUY' : 'SELL', size: z, guaranteedStop: false, stopLevel: P(sl), profitLevel: P(tp) };
  try {
    const j = await cj('POST', '/api/v1/positions', body); const id = await capConfirm(j.dealReference);
    S.pro.trades.unshift({ id, mid: m.id, name: m.name, epic: m.cap, d, sid: sg.sid, kind: 'mr', tsig: sg.tsig, open: true, t: Date.now(), e: px, sl: P(sl), tp: P(tp), size: z }); S.pro.trades = S.pro.trades.slice(0, 200);
    (S.pro.mrDone = S.pro.mrDone || {})[m.id + ':' + sg.tsig] = 1;
    plog(`${tag}: ${body.direction} ${z} @ ~${P(px)}, stop ${body.stopLevel}, take-profit ${body.profitLevel} (5-day average, moves daily)`);
    await ntfy(`Pro: ${body.direction} ${m.name} opened`, `${E.DAILY[sg.sid].name}. Size ${z} at about ${P(px)}, stop ${body.stopLevel}, take-profit ${body.profitLevel} (the 5-day average, updated daily). Risk about ${PRO_RISK}% of the demo.`, { priority: 4, tags: [d > 0 ? 'green_circle' : 'red_circle'] });
    return true;
  } catch (e) { plog(`${tag} - refused: ${e.message}`); return false; }
}
// RSI-2 trade: stop fixed; take-profit follows the 5-day average; close when a day closes beyond it
async function proManageMR(m, R, t, x) {
  const last = R[R.length - 1], s5 = sma5(R);
  if (last.t > t.t && (t.d > 0 ? last.c > s5 : last.c < s5)) {
    try { await cj('DELETE', '/api/v1/positions/' + encodeURIComponent(t.id)); t.open = false; plog(`${m.name}: closed - daily close crossed the 5-day average (exit rule)`); await ntfy(`Pro: ${m.name} closed`, 'The day closed beyond the 5-day average - the RSI-2 exit rule.', { priority: 3 }); } catch (e) { plog(`${m.name}: close failed - ${e.message}`); }
    return;
  }
  const mk = await cj('GET', '/api/v1/markets/' + encodeURIComponent(m.cap)), sn = mk.snapshot || {}, dg = sn.decimalPlacesFactor != null ? +sn.decimalPlacesFactor : 5, px = t.d > 0 ? +sn.bid : +sn.offer, tp = +s5.toFixed(dg);
  const cur = x.position.profitLevel != null ? +x.position.profitLevel : null;
  if (px && t.d * (tp - px) > 0 && tp !== cur) {
    try { await cj('PUT', '/api/v1/positions/' + encodeURIComponent(t.id), { guaranteedStop: false, stopLevel: +x.position.stopLevel, profitLevel: tp }); t.tp = tp; plog(`${m.name}: take-profit moved to ${tp} (5-day average)`); } catch (e) { plog(`${m.name}: take-profit move failed - ${e.message}`); }
  }
}
async function proRun() {
  if (!PRO_ON || FULLTEST || !CST || !CEQ) return;
  // switch the old active engine off: cancel its waiting orders once
  if (!S.pro.cleaned) { for (const ep in S.act.orders || {}) for (const id of S.act.orders[ep] || []) { try { await cj('DELETE', '/api/v1/workingorders/' + encodeURIComponent(id)); plog('cancelled old active order ' + id); } catch (e) { } } S.act.orders = {}; S.pro.cleaned = Date.now(); }
  let wo = (await cj('GET', '/api/v1/workingorders')).workingOrders || [], pos = (await cj('GET', '/api/v1/positions')).positions || [];
  const ids = new Set(pos.map(x => x.position.dealId));
  for (const t of S.pro.trades.filter(t => t.open)) if (!ids.has(t.id)) {
    t.open = false; t.closed = Date.now();
    await ntfy(`Pro: ${t.name} ${t.d > 0 ? 'BUY' : 'SELL'} closed`, `Closed at its stop. Demo equity now $${CEQ.toFixed(2)}.`, { priority: 3, tags: ['checkered_flag'] }); plog(`${t.name} closed`);
  }
  const plan = [];
  for (const m of E.DEF.filter(m => m.cap && EDGE_MOD.EPICS.has(m.cap))) { // handed to the Edge engine: cancel old pro orders there
    for (const id of (S.pro.orders[m.cap] || [])) { try { await cj('DELETE', '/api/v1/workingorders/' + encodeURIComponent(id)); plog(`${m.name}: pro order cancelled - the Edge engine trades this market now`); } catch (e) { } }
    S.pro.orders[m.cap] = [];
  }
  for (const m of E.DEF.filter(m => m.cap && !EDGE_MOD.EPICS.has(m.cap) && !['silver', 'oil', 'eur'].includes(m.id))) {
    try {
      const R = await capital(m.cap, '1d', 3000); if (R.length < 260) continue;
      const ev = E.evaluateDaily(R, { spread: m.spr || 5e-4, intra: true, tpR: PRO_TP || undefined });
      // proven mean-reversion signal (RSI-2) on the daily close: traded at market, exit at the 5-day average
      const dv = E.evaluateDaily(R, { spread: m.spr || 5e-4 }), cur = dv.current;
      const mr = dv.gate && cur && E.DAILY[cur.sid] && E.DAILY[cur.sid].kind === 'mr' ? Object.assign({}, cur, { tsig: cur.t, n: dv.all[cur.sid].n, exp: dv.all[cur.sid].exp, tt: dv.all[cur.sid].t }) : null;
      plan.push({ m, R, ev, mr });
    } catch (e) { plog(`${m.name}: ${e.message}`); }
  }
  const riskOf = m => PRO_RISK; let heat = 0; const groupHeat = {};
  const addHeat = (m, r) => { heat += r; const g = GROUP[m.id]; if (g) groupHeat[g] = (groupHeat[g] || 0) + r; };
  // 1. manage open trades first (they use budget)
  for (const { m, R, ev } of plan) {
    const held = pos.filter(x => x.market && x.market.epic === m.cap);
    if (!held.length) continue;
    const mine = new Set(S.pro.orders[m.cap] || []);
    for (const x of held) {
      const id = x.position.dealId, d = x.position.direction === 'BUY' ? 1 : -1;
      let t = S.pro.trades.find(t => t.id === id);
      if (!t && mine.size) { // one of our waiting orders filled
        t = { id, mid: m.id, name: m.name, epic: m.cap, d, sid: ev.sid, open: true, t: Date.now(), e: +x.position.level, sl: +x.position.stopLevel, tp: x.position.profitLevel != null ? +x.position.profitLevel : null, size: +x.position.size };
        S.pro.trades.unshift(t); S.pro.trades = S.pro.trades.slice(0, 200);
        plog(`${m.name} ${d > 0 ? 'BUY' : 'SELL'} filled at ${x.position.level}`);
        await ntfy(`Pro: ${d > 0 ? 'BUY' : 'SELL'} ${m.name} - breakout filled`, `${x.position.size} at ${x.position.level}, stop ${x.position.stopLevel}, take-profit ${x.position.profitLevel ?? '-'}. Strategy: ${E.DAILY[ev.sid] ? E.DAILY[ev.sid].name : ev.sid}. The stop also trails the trend. Risk ${PRO_RISK}%.`, { priority: 4, tags: [d > 0 ? 'green_circle' : 'red_circle'] });
      }
      if (!t) continue;
      addHeat(m, riskOf(m));
      if (t.kind === 'mr') { await proManageMR(m, R, t, x); continue; }
      if (PRO_TP && x.position.profitLevel == null && t.e && t.sl) { const r0 = Math.abs(t.e - t.sl), tp = +(t.e + t.d * PRO_TP * r0).toFixed(8); try { await cj('PUT', '/api/v1/positions/' + encodeURIComponent(t.id), { guaranteedStop: false, stopLevel: +x.position.stopLevel, profitLevel: tp }); t.tp = tp; plog(`${m.name}: take-profit added at ${tp}`); } catch (e) { plog(`${m.name}: could not add take-profit - ${e.message}`); } }
      const tr = E.dailyTrail(R, t.sid, t.d, t.t, t.sl);
      const mk = await cj('GET', '/api/v1/markets/' + encodeURIComponent(m.cap)), sn = mk.snapshot || {}, dg = sn.decimalPlacesFactor != null ? +sn.decimalPlacesFactor : 5;
      const ns = +tr.stop.toFixed(dg), px = t.d > 0 ? +sn.bid : +sn.offer;
      if (t.d * (ns - t.sl) > 0) {
        if (px && t.d * (px - ns) <= 0) { await cj('DELETE', '/api/v1/positions/' + encodeURIComponent(t.id)); t.open = false; plog(`${m.name}: price passed the new stop - closed`); await ntfy(`Pro: ${m.name} closed`, 'Price is past the trailing stop.', { priority: 4 }); continue; }
        const tpNow = x.position.profitLevel != null ? +x.position.profitLevel : t.tp; const body = { guaranteedStop: false, stopLevel: ns }; if (tpNow != null) body.profitLevel = tpNow;
        await cj('PUT', '/api/v1/positions/' + encodeURIComponent(t.id), body); plog(`${m.name}: stop moved ${t.sl} -> ${ns} (${tr.rule})`);
        await ntfy(`Pro: ${m.name} stop moved`, `New stop ${ns} (${tr.rule}).`, { priority: 2 }); t.sl = ns;
      }
    }
    // a position is open: the other waiting order must go
    for (const x of wo.filter(w => mine.has(w.workingOrderData.dealId))) { try { await cj('DELETE', '/api/v1/workingorders/' + encodeURIComponent(x.workingOrderData.dealId)); } catch (e) { } }
    S.pro.orders[m.cap] = [];
  }
  // 2. waiting breakout orders on proven markets with no position, within the risk budget
  for (const { m, R, ev, mr } of plan) {
    const held = pos.some(x => x.market && x.market.epic === m.cap); if (held) continue;
    const mineIds = S.pro.orders[m.cap] || [], mine = wo.filter(w => mineIds.includes(w.workingOrderData.dealId));
    if (mr && !(S.pro.mrDone || {})[m.id + ':' + mr.tsig] && !E.newsBlock('1d', Date.now(), m.id) && !E.riskBlock('1d', Date.now(), m.id)) {
      const r0 = riskOf(m), g0 = GROUP[m.id];
      if (heat + r0 <= PRO_HEAT + 1e-9 && (!g0 || (groupHeat[g0] || 0) + r0 <= GROUP_MAX + 1e-9)) {
        for (const x of mine) { try { await cj('DELETE', '/api/v1/workingorders/' + encodeURIComponent(x.workingOrderData.dealId)); } catch (e) { } }
        S.pro.orders[m.cap] = [];
        if (await proOpenMR(m, R, mr)) { addHeat(m, r0); continue; }
      }
    }
    const why = !ev.gate ? `not proven here (${ev.why || 'failed the history test'})` : E.newsBlock('1d', Date.now(), m.id) ? 'big news soon' : E.riskBlock('1d', Date.now(), m.id) ? E.riskBlock('1d', Date.now(), m.id).n : null;
    const r = riskOf(m), g = GROUP[m.id];
    const budget = !why && heat + r <= PRO_HEAT + 1e-9 && (!g || (groupHeat[g] || 0) + r <= GROUP_MAX + 1e-9);
    if (why || !budget) {
      for (const x of mine) { try { await cj('DELETE', '/api/v1/workingorders/' + encodeURIComponent(x.workingOrderData.dealId)); } catch (e) { } }
      S.pro.orders[m.cap] = []; plog(`${m.name}: no orders - ${why || 'risk budget full'}`); continue;
    }
    addHeat(m, r);
    for (const id of (S.act.orders[m.cap] || [])) { try { await cj('DELETE', '/api/v1/workingorders/' + encodeURIComponent(id)); plog(`${m.name}: swing order cancelled - the pro engine takes this market`); } catch (e) { } }
    S.act.orders[m.cap] = [];
    const o = E.dailyOrders(R, ev.sid); if (!o) continue;
    const mk = await cj('GET', '/api/v1/markets/' + encodeURIComponent(m.cap)), sn = mk.snapshot || {}, dr = mk.dealingRules || {}, ins = mk.instrument || {};
    const ls = +ins.lotSize || 1, inc = (dr.minSizeIncrement && +dr.minSizeIncrement.value) || 0.01, mn = (dr.minDealSize && +dr.minDealSize.value) || inc;
    const dg = sn.decimalPlacesFactor != null ? +sn.decimalPlacesFactor : 5, P = x => +(+x).toFixed(dg), bid = +sn.bid, ask = +sn.offer;
    const want = [];
    for (const [side, d] of [['buy', 1], ['sell', -1]]) {
      const q = o[side], tick = Math.pow(10, -dg), level = P(q.level + d * tick), px = d > 0 ? ask : bid;
      if (d * (level - px) <= 0) continue; // price already beyond the breakout: no chasing
      let z = Math.floor(CEQ * r / 100 / q.r / ls / inc + 1e-9) * inc; z = +z.toFixed(8);
      if (z < mn) { plog(`${m.name}: smallest size risks more than ${r}% - skipped`); continue; }
      want.push({ d, level, sl: P(q.sl + d * tick), tp: PRO_TP ? P(d > 0 ? q.level + tick + PRO_TP * q.r : Math.max(q.level - tick - PRO_TP * q.r, (q.level - tick) * 0.5)) : null, z });
    }
    // keep orders that are already right, replace the rest
    const keep = [];
    for (const x of mine) { const w = x.workingOrderData, d = w.direction === 'BUY' ? 1 : -1, k = want.find(q => q.d === d && Math.abs(q.level - +w.orderLevel) <= Math.pow(10, -dg) * 2 && Math.abs(q.z - +w.orderSize) < 1e-9 && (!q.tp || !!w.profitDistance));
      if (k) { keep.push(w.dealId); want.splice(want.indexOf(k), 1); } else { try { await cj('DELETE', '/api/v1/workingorders/' + encodeURIComponent(w.dealId)); } catch (e) { } } }
    for (const q of want) {
      const body = { epic: m.cap, direction: q.d > 0 ? 'BUY' : 'SELL', size: q.z, level: q.level, type: 'STOP', guaranteedStop: false, stopLevel: q.sl, ...(q.tp ? { profitLevel: q.tp } : {}), goodTillDate: isoUTC(Date.now() + 3 * 864e5) };
      try { const j = await cj('POST', '/api/v1/workingorders', body); keep.push(await capConfirm(j.dealReference)); plog(`${m.name}: ${body.direction} STOP ${q.z} @ ${q.level}, stop ${q.sl}, take-profit ${q.tp ?? '-'}`); }
      catch (e) { plog(`${m.name}: order refused - ${e.message}`); }
    }
    S.pro.orders[m.cap] = keep;
  }
  plog(`risk in use: ${heat.toFixed(1)}% of ${PRO_HEAT}% (crypto ${(groupHeat.crypto || 0).toFixed(1)}%, metals ${(groupHeat.metals || 0).toFixed(1)}%)`);
  const day = new Date().toISOString().slice(0, 10);
  if (S.pro.reportDay !== day && new Date().getUTCHours() >= 4) {
    const open = S.pro.trades.filter(t => t.open), closed = S.pro.trades.filter(t => t.closed && Date.now() - t.closed < 864e5).length;
    if (S.pro.eqDay) await ntfy('My Signals daily report', `Demo equity $${CEQ.toFixed(2)} (${CEQ >= S.pro.eqDay ? '+' : ''}${(CEQ - S.pro.eqDay).toFixed(2)} in 24 h).\nPro engine - open: ${open.map(t => (t.d > 0 ? 'BUY ' : 'SELL ') + t.name).join(', ') || 'none'}, closed in 24 h: ${closed}.\nSwing experiment - open: ${S.act.trades.filter(t => t.open).map(t => (t.d > 0 ? 'BUY ' : 'SELL ') + t.name).join(', ') || 'none'}, closed in 24 h: ${S.act.trades.filter(t => t.closed && Date.now() - t.closed < 864e5).length}.\nThe app's cockpit shows the scorecard of both.`, { priority: 3, tags: ['bar_chart'] });
    S.pro.reportDay = day; S.pro.eqDay = CEQ;
  }
}

/* ---------- main ---------- */
(async () => {
  S.started = S.started || Date.now();
  const markets = E.DEF, ok = [], bad = [];
  await exInit();
  if (useCap) { try { await capLogin(); } catch (e) { bad.push('Capital.com login: ' + e.message); } }
  if (env.EXPORT) { // research only: save candles, no trading
    const fs = require('fs'); fs.mkdirSync('export', { recursive: true });
    const extra = ['US500', 'UK100', 'DE40', 'J225', 'GBPUSD', 'USDJPY', 'AUDUSD', 'NATURALGAS', 'COPPER', 'SOLUSD', 'XRPUSD', 'BRENT', 'TSLA', 'AAPL', 'MSFT'];
    const epics = [...new Set(markets.map(m => m.cap).filter(Boolean).concat(extra))];
    for (const ep of epics) for (const [tf, n] of [['1d', 4000], ['4h', 6000], ['1h', 8000]]) {
      try { const R = await capital(ep, tf, n); fs.writeFileSync(`export/${ep}_${tf}.json`, JSON.stringify(R)); console.log(`EXPORT ${ep} ${tf}: ${R.length} candles from ${R[0] && iso(R[0].t)}`); }
      catch (e) { console.log(`EXPORT ${ep} ${tf}: ${e.message}`); }
    }
    try { const j = await cj('GET', '/api/v1/markets?epics=' + epics.join(',')); fs.writeFileSync('export/markets.json', JSON.stringify(j)); } catch (e) { console.log('EXPORT markets: ' + e.message); }
    return;
  }
  await capInitT();
  for (const tf of TFS) for (const m of markets) {
    const ms = E.TFMS[tf], HTF = E.HI[tf], sk = m.id + ':' + tf, bo = E.strategyFor(tf) === 'breakout';
    try {
      // cheap check first: has a new candle closed since the last run?
      const probe = (await series(m, tf, 3)).R, lastT = probe.length ? probe[probe.length - 1].t : 0;
      if (S.seen[sk] === lastT && !env.FULL && !env.FORCE) { if (!ok.includes(m.name)) ok.push(m.name); S.fail[m.id] = 0; continue; }
      const { R, via } = await series(m, tf, 3000);
      if (R.length < 200) throw Error('only ' + R.length + ' candles');
      if (FULLTEST && env.STRATEGY === 'active') { for (const v of ['brk', 'brk2', 'band']) { const a = E.evaluateActive(R, { ms, spread: m.spr || 5e-4, variant: v, refreshMs: 6 * 36e5 }), S2 = a.stats; console.log(`  ${m.name} ACTIVE ${tf} ${v}: ${S2.n} trades (${a.perDay.toFixed(2)}/day over ${a.days.toFixed(0)} days), win ${Math.round(S2.win * 100)}%, ${fR(S2.exp)} each, total ${fR(S2.tot)}, t ${a.tscore.toFixed(2)}, recent ${a.oosStats.n} ${fR(a.oosStats.exp)}, maxDD ${S2.dd.toFixed(1)}R`); } continue; }
      if (FULLTEST && env.STRATEGY === 'tp') { for (const tpR of [0, 2, 3, 4, 6]) { const v = E.evaluateDaily(R, { spread: m.spr || 5e-4, intra: true, tpR }); const a = v.all[v.sid]; console.log(`  ${m.name} TP ${tpR ? tpR + 'R' : 'none'} (${v.sid}): ${a.n} trades, win ${Math.round(a.win * 100)}%, ${fR(a.exp)} each, total ${fR(a.exp * a.n)}, t ${a.t.toFixed(2)}, maxDD ${a.dd.toFixed(1)}R, passes ${v.gate}`); } continue; }
      if (FULLTEST && (env.STRATEGY === 'daily' || env.STRATEGY === 'daily-intra')) { const v = E.evaluateDaily(R, { spread: m.spr || 5e-4, intra: !!env.INTRA }); for (const k in v.all) { const a = v.all[k]; console.log(`  ${m.name} DAILY ${k}: ${a.n} trades, win ${Math.round(a.win * 100)}%, ${fR(a.exp)} each, t ${a.t.toFixed(2)}, recent ${a.oosN} ${fR(a.oos)}, maxDD ${a.dd.toFixed(1)}R`); } console.log(`  ${m.name} CHOSEN ${v.sid} gate ${v.gate} grade ${v.grade}`); continue; }
      if (FULLTEST && env.STRATEGY === 'breakout') { const b = E.evaluateBreakout(R, { spread: m.spr || 5e-4 }), B = b.stats, O = b.oosStats; console.log(`  ${m.name} BREAKOUT ${tf}: ${B.n} trades, win ${Math.round(B.win * 100)}%, ${fR(B.exp)} each, pf ${B.pf.toFixed(2)}, t ${b.tscore.toFixed(2)}, recent ${O.n} ${fR(O.exp)}, maxDD ${B.dd.toFixed(1)}R -> grade ${b.grade}`); continue; }
      let H = null; if (HTF) { try { H = (await series(m, HTF, 1000)).R; } catch (e) { } }
      const ev = E.evaluateFor(tf, R, H, { ms, hms: HTF ? E.TFMS[HTF] : 0, spread: m.spr || 5e-4 });
      S.seen[sk] = R[R.length - 1].t; S.fail[m.id] = 0; if (!ok.includes(m.name)) ok.push(m.name);
      const c = ev.current, news = E.newsBlock(tf, Date.now(), m.id) || E.riskBlock(tf, Date.now(), m.id), last = R[R.length - 1].c;
      console.log(`${m.name} ${tf} ${bo ? (ev.sid || 'daily') : 'pullback'}${news ? ' [' + news.n + ']' : ''}: ${R.length} candles via ${via}; test ${ev.stats.n} trades ${fR(ev.stats.exp)} t ${(ev.tscore || 0).toFixed(2)} grade ${ev.gate ? ev.grade : ev.weak ? 'C-weak' : 'C'}; ${c ? (c.d > 0 ? 'BUY' : 'SELL') + ' age ' + c.age : 'no setup'}`);
      if (FULLTEST) continue;
      await exManage(m, tf, ev, R);
      await capManage(m, tf, ev);
      const ok2 = ev.gate || (RELAXED && ev.weak);
      const est = c ? E.entryState(c, last) : 'none', fresh = c && c.age <= 2 && est === 'active';
      const cjn = !fresh && JOIN && c && bo && est !== 'stopped' && c.d * (last - c.stopNow) > 0 && Math.abs(last - c.stopNow) >= 0.3 * (c.atr || 0) ? Object.assign({}, c, { e: last, joined: true }) : null;
      if ((fresh || cjn) && ok2 && !news) { try { await capEnter(m, tf, cjn || c, ev, bo); } catch (e) { console.log(`Capital.com order for ${m.name} failed: ${e.message}`); delete S.seen[sk]; } }
      if ((fresh || cjn) && ok2 && !news) { try { await exEnter(m, tf, cjn || c, ev, bo); } catch (e) { console.log(`Exness order for ${m.name} failed: ${e.message}`); delete S.seen[sk]; await exWarn('order:' + m.id, `Exness: ${m.name} order failed`, e.message + ' - will retry in 5 minutes.'); } }
      // breakout trades we alerted: tell the user when to move the stop, and when the trade is over
      const held = S.bo[sk];
      if (bo && held) {
        if (!c || c.t !== held.t) { await ntfy(`EXIT ${m.name} (1 day)`, `The exit rule fired - close the ${held.d > 0 ? 'BUY' : 'SELL'} trade from ${fp(held.e)} if it is still open. Price now ${fp(last)}.`, { priority: 4, tags: ['checkered_flag'] }); delete S.bo[sk]; }
        else if (held.d * (c.stopNow - held.stop) > 0) { held.stop = c.stopNow; await ntfy(`${m.name}: move stop to ${fp(c.stopNow)}`, `Breakout trade from ${fp(held.e)} is still running. New stop ${fp(c.stopNow)}. ${c.exitText || ''} Price now ${fp(last)}.`, { priority: 3, tags: ['arrow_up_small'] }); }
      }
      if (!c || !ok2 || news || c.age > 2 || E.entryState(c, last) !== 'active') continue;
      const key = m.id + ':' + tf + ':' + c.t; if (S.sent[key]) continue;
      const units = ACCOUNT * RISK / 100 / c.r, lots = Math.floor(units / m.cs * 100) / 100, st = ev.stats;
      const title = `${c.d > 0 ? 'BUY' : 'SELL'} ${m.name} (${tf}) - Grade ${ev.gate ? ev.grade : 'C (weaker proof)'}`;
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
  try { await actRun(); } catch (e) { console.log('Active engine failed: ' + e.message); }
  if (!FULLTEST) try { await EDGE_MOD({ cj, capConfirm, capital, ntfy, S, env, log: x => console.log('EDGE ' + x), ready: () => CAP_DEMO && !!CST && !!CEQ, equity: () => CEQ }).run(); } catch (e) { console.log('Edge engine failed: ' + e.message); }
  try { await proRun(); } catch (e) { console.log('Pro engine failed: ' + e.message); }
  if (TOPIC && S.startedTopic !== TOPIC + ':v4' && !env.FULL) {
    S.startedTopic = TOPIC + ':v4';
    await ntfy('My Signals alert server is running', `Checking ${markets.length} markets every 5 minutes: 4h pullback, and on the 1 day chart the best of 4 classic strategies per market. News and holiday filters are on. Prices: ${useCap ? 'Capital.com ' + (CAPENV === 'live' ? 'Live' : 'Demo') : 'Binance'}.\nWorking: ${ok.join(', ') || 'none'}` + (bad.length ? `\nNot loading: ${bad.join('; ')}` : ''), { priority: 3, tags: ['rocket'] });
  }
  const cut = Date.now() - 14 * 864e5; for (const k in S.sent) if (S.sent[k] < cut) delete S.sent[k];
  fs.writeFileSync(STATE, JSON.stringify(S));
})().catch(e => { console.error(e); fs.writeFileSync(STATE, JSON.stringify(S)); process.exitCode = 0; });
