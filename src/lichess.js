// Accesso a Lichess: login OAuth (PKCE), explorer delle aperture, cloud eval.
import { store } from './store.js';

const EXP = 'https://explorer.lichess.org/';
const API = 'https://lichess.org/';
const CLIENT = 'palestra-aperture';

export const canOAuth = location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname);
const redirectUri = () => location.origin + location.pathname;

const b64url = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const auth = {
  get token() { return store.get('token', null); },
  get user() { return store.get('user', null); },

  async login() {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
    const state = b64url(crypto.getRandomValues(new Uint8Array(12)));
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    store.set('pkce', { verifier, state });
    location.href = API + 'oauth?' + new URLSearchParams({
      response_type: 'code', client_id: CLIENT, redirect_uri: redirectUri(),
      code_challenge_method: 'S256', code_challenge: challenge, state,
    });
  },

  // Da chiamare all'avvio: completa il login se siamo appena tornati da Lichess.
  async finish() {
    const q = new URLSearchParams(location.search);
    if (!q.has('code') && !q.has('error')) return null;
    const saved = store.get('pkce', null);
    store.del('pkce');
    history.replaceState(null, '', location.pathname);
    if (q.has('error')) return { error: 'Accesso annullato.' };
    if (!saved || saved.state !== q.get('state')) return { error: 'Accesso non valido, riprova.' };
    try {
      const r = await fetch(API + 'api/token', {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code', code: q.get('code'), code_verifier: saved.verifier,
          redirect_uri: redirectUri(), client_id: CLIENT,
        }),
      });
      if (!r.ok) return { error: 'Lichess ha rifiutato l\u2019accesso, riprova.' };
      return this.useToken((await r.json()).access_token);
    } catch {
      return { error: 'Lichess non raggiungibile, riprova.' };
    }
  },

  async useToken(token) {
    try {
      const r = await fetch(API + 'api/account', { headers: { Authorization: 'Bearer ' + token } });
      if (!r.ok) return { error: 'Token non valido.' };
      const a = await r.json();
      const user = { name: a.username, blitz: a.perfs?.blitz?.rating, rapid: a.perfs?.rapid?.rating };
      store.set('token', token);
      store.set('user', user);
      cache.clear(); ready.clear();
      return { user };
    } catch {
      return { error: 'Lichess non raggiungibile, riprova.' };
    }
  },

  async logout() {
    const t = this.token;
    store.del('token');
    store.del('user');
    cache.clear(); ready.clear();
    if (t) fetch(API + 'api/token', { method: 'DELETE', headers: { Authorization: 'Bearer ' + t } }).catch(() => {});
  },
};

const cache = new Map();
let blockedUntil = 0;
const posKey = (fen) => fen.split(' ').slice(0, 4).join(' ');

const ALL_SPEEDS = ['ultraBullet', 'bullet', 'blitz', 'rapid', 'classical', 'correspondence'];

function parse(d) {
  const moves = d.moves.map((m) => ({ san: m.san, uci: m.uci, white: m.white, draws: m.draws, black: m.black, n: m.white + m.draws + m.black }));
  moves.sort((a, b) => b.n - a.n);
  return { moves, total: d.white + d.draws + d.black, opening: d.opening || null };
}

// L'archivio per giocatore arriva a righe: la prima volta Lichess indicizza le partite
// e manda aggiornamenti parziali, l'ultima riga e' quella buona.
async function lastLine(r, onPartial) {
  const rd = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let last = null;
  for (;;) {
    const { value, done } = await rd.read();
    buf += done ? dec.decode() : dec.decode(value, { stream: true });
    const rows = buf.split('\n');
    buf = done ? '' : rows.pop();
    for (const x of rows) if (x.trim()) { last = JSON.parse(x); if (!done) onPartial?.(parse(last)); }
    if (done) return last;
  }
}

export async function findPlayer(name) {
  try {
    const r = await fetch(API + 'api/user/' + encodeURIComponent(name));
    if (r.status === 404) return { error: 'none' };
    if (!r.ok) return { error: 'net' };
    const u = await r.json();
    if (u.disabled) return { error: 'none' };
    const best = Object.entries(u.perfs || {}).filter(([k, v]) => ['bullet', 'blitz', 'rapid', 'classical'].includes(k) && v.games).sort((a, b) => b[1].games - a[1].games)[0];
    return { name: u.username, info: [u.title, best && `${best[0]} ${best[1].rating}`].filter(Boolean).join(', ') };
  } catch { return { error: 'net' }; }
}

export async function suggestPlayers(term) {
  try {
    const r = await fetch(API + 'api/player/autocomplete?' + new URLSearchParams({ object: 'true', term }));
    return r.ok ? (await r.json()).result.slice(0, 8).map((x) => x.name) : [];
  } catch { return []; }
}

const ready = new Map(); // risposte gia' arrivate
const keyOf = (db, fen, { ratings = [], speeds = [], player = '', color }) =>
  [db, posKey(fen), db === 'lichess' ? speeds + '|' + ratings : db === 'player' ? [player.toLowerCase(), color, speeds] : ''].join('#');
// Quello che sappiamo gia', senza aspettare
export const known = (db, fen, opt) => ready.get(keyOf(db, fen, opt));

// Restituisce {total, moves, opening} oppure {error: 'auth'|'limit'|'net'|'abort'}
export async function explorer(db, fen, { ratings = [], speeds = [], player, color, signal, onPartial } = {}) {
  if (db !== 'masters' && !auth.token) return { error: 'auth' };
  const p = new URLSearchParams({ fen, moves: 30, topGames: 0 });
  if (db === 'lichess') {
    p.set('variant', 'standard');
    p.set('recentGames', 0);
    p.set('speeds', speeds.join(','));
    p.set('ratings', ratings.join(','));
  }
  if (db === 'player') {
    p.set('player', player);
    p.set('color', color);
    p.set('recentGames', 0);
    p.set('modes', 'rated,casual');
    p.set('speeds', (speeds.length ? speeds : ALL_SPEEDS).join(','));
  }
  const key = keyOf(db, fen, { ratings, speeds, player, color });
  if (cache.has(key)) return cache.get(key);
  if (Date.now() < blockedUntil) return { error: 'limit' };

  const job = (async () => {
    try {
      const r = await fetch(EXP + db + '?' + p, { signal, headers: auth.token ? { Authorization: 'Bearer ' + auth.token } : {} });
      if (r.status === 401) return { error: 'auth' };
      if (r.status === 429) { blockedUntil = Date.now() + 60000; return { error: 'limit' }; }
      if (!r.ok) return { error: 'net' };
      return parse(db === 'player' ? await lastLine(r, onPartial) : await r.json());
    } catch (e) {
      return { error: e.name === 'AbortError' ? 'abort' : 'net' };
    }
  })();
  cache.set(key, job);
  const res = await job;
  if (res.error) cache.delete(key);
  else ready.set(key, res);
  return res;
}

const cloudCache = new Map();
let cloudBlocked = 0;
// Valutazioni profonde gia' calcolate da Lichess, quando esistono.
export async function cloudEval(fen) {
  const key = posKey(fen);
  if (cloudCache.has(key)) return cloudCache.get(key);
  if (Date.now() < cloudBlocked) return null;
  try {
    const r = await fetch(API + 'api/cloud-eval?' + new URLSearchParams({ fen, multiPv: 3 }));
    if (r.status === 429) { cloudBlocked = Date.now() + 60000; return null; }
    let out = null;
    if (r.ok) {
      const d = await r.json();
      out = {
        cloud: true, depth: d.depth,
        lines: d.pvs.map((v) => ({ ...(v.mate != null ? { mate: v.mate } : { cp: v.cp }), depth: d.depth, pv: v.moves.split(' ') })),
      };
    }
    cloudCache.set(key, out);
    return out;
  } catch {
    return null;
  }
}
