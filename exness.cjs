// My Signals - Exness Trader API connection (used by bot.cjs on the GitHub server).
// Every request is signed with your Ed25519 private key, as Exness requires. Keys come only from GitHub secrets.
'use strict';
const crypto = require('crypto');

function loadKey(text) {
  const s = String(text || '').trim();
  if (s.startsWith('-----BEGIN')) return crypto.createPrivateKey(s);
  let seed;
  if (/^[0-9a-fA-F]{64}$/.test(s)) seed = Buffer.from(s, 'hex');
  else if (/^[0-9a-fA-F]{128}$/.test(s)) seed = Buffer.from(s, 'hex').subarray(0, 32); // Exness 128-hex key: seed + public key
  else { const b = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'); if (b.length === 32) seed = b; else if (b.length === 64) seed = b.subarray(0, 32); }
  if (!seed) throw Error('EXN_PRIVATE_KEY is not in a format Exness uses (128-hex, PEM or base64 seed)');
  return crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
}
const b64u = b => Buffer.from(b).toString('base64url');
const sleep = ms => new Promise(r => setTimeout(r, ms));

class Exness {
  constructor({ apiKey, privateKey, accountId, gateway, state, fetchImpl }) {
    this.apiKey = String(apiKey).trim(); this.key = loadKey(privateKey); this.acc = String(accountId).trim();
    this.gw = String(gateway).trim().replace(/\/+$/, ''); if (!/^https?:\/\//.test(this.gw)) this.gw = 'https://' + this.gw;
    this.st = state; this.f = fetchImpl || fetch;
  }
  sign(method, path, bodyStr, idem) {
    const ts = Date.now();
    const body_hash = crypto.createHash('sha256').update(bodyStr ? Buffer.from(bodyStr, 'utf8') : Buffer.alloc(0)).digest('base64url');
    const data = Buffer.from(JSON.stringify({ api_key: this.apiKey, idempotency_key: idem, timestamp: ts, sign_version: 1, method, path, body_hash }), 'utf8');
    return { 'EXN-API-KEY': this.apiKey, 'EXN-IDEMPOTENCY-KEY': idem, 'EXN-TIMESTAMP': String(ts), 'EXN-SIGN-VERSION': '1', 'EXN-DATA': b64u(data), 'EXN-SIGN': b64u(crypto.sign(null, data, this.key)), 'User-Agent': 'MySignals/1.0' };
  }
  async req(base, method, path, body) {
    const idem = method === 'GET' ? '' : crypto.randomUUID();
    const bodyStr = body === undefined ? undefined : JSON.stringify(body);
    const headers = this.sign(method, path, bodyStr, idem); if (bodyStr !== undefined) headers['Content-Type'] = 'application/json';
    const r = await this.f(base + path, { method, headers, body: bodyStr });
    const text = await r.text(); let j = null; try { j = text ? JSON.parse(text) : {}; } catch (e) { }
    if (!r.ok) { const e = Error(`Exness ${r.status}: ${(j && (j.error_message || j.message || j.error_code)) || text.slice(0, 160)}`); e.status = r.status; throw e; }
    return j || {};
  }
  async ap(force) {
    if (!force && this.st.ap && Date.now() - (this.st.apAt || 0) < 6 * 36e5) return this.st.ap;
    const j = await this.req(this.gw, 'GET', `/v1/trading/access-point?account_id=${this.acc}`);
    if (!j.access_point) throw Error('Exness did not return an access point for account ' + this.acc);
    this.st.ap = String(j.access_point).replace(/\/+$/, ''); this.st.apAt = Date.now(); return this.st.ap;
  }
  async call(method, path, body) {
    try { return await this.req(await this.ap(), method, path, body); }
    catch (e) { if (e.status === 421 || e.status === 404 || /fetch failed|ENOTFOUND|ECONN/.test(e.message)) return this.req(await this.ap(true), method, path, body); throw e; }
  }
  get A() { return `/v1/trading/accounts/${this.acc}`; }
  account() { return this.call('GET', `/v1/configuration/accounts/${this.acc}/account`); }
  snapshot() { return this.call('GET', `${this.A}/snapshot`); }
  instruments() { return this.call('GET', `/v1/configuration/accounts/${this.acc}/instruments`); }
  conditions(name) { return this.call('GET', `/v1/configuration/accounts/${this.acc}/instruments/${encodeURIComponent(name)}/conditions`); }
  async lastBid(name) {
    const from = new Date(Date.now() - 3 * 36e5).toISOString();
    const j = await this.call('GET', `/v1/market-data/accounts/${this.acc}/candles?instrument=${encodeURIComponent(name)}&timeframe=M1&from=${encodeURIComponent(from)}&price_type=bid`);
    const c = (j.candles || []).filter(x => x && x.close != null); if (!c.length) throw Error('Exness gave no recent price for ' + name);
    return +c[c.length - 1].close;
  }
  async waitOp(ack) {
    if (!ack || !ack.operation_id) return ack;
    for (let k = 0; k < 10; k++) {
      await sleep(k ? 800 : 400);
      const s = await this.call('GET', `${this.A}/operations/${ack.operation_id}`);
      if (s.status === 'confirmed') return s;
      if (s.status === 'rejected' || s.status === 'failed') throw Error(`Exness ${s.status}: ${s.error_message || s.error_code || ''}`);
    }
    throw Error('Exness did not confirm the order in time');
  }
  async open(o) { return this.waitOp(await this.call('POST', `${this.A}/positions`, o)); }
  async close(positionId) { return this.waitOp(await this.call('DELETE', `${this.A}/positions/${positionId}`)); }
  // change stop-loss / take-profit of an open position (edits its sltp order, or creates one)
  async setSLTP(positionId, sl, tp) {
    const snap = await this.snapshot();
    const o = (snap.orders || []).find(x => x.position_id === String(positionId) && x.order_type === 'sltp');
    const body = { stop_loss_price: sl, take_profit_price: tp == null ? null : tp };
    if (o) return this.waitOp(await this.call('PATCH', `${this.A}/orders/${o.order_id}`, body));
    const nb = { position_id: String(positionId), type: 'sltp', stop_loss_price: sl }; if (tp != null) nb.take_profit_price = tp;
    return this.waitOp(await this.call('POST', `${this.A}/orders`, nb));
  }
}
module.exports = { Exness, loadKey };
