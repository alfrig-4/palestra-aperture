import { Chess, validateFen } from 'chess.js';
import { Chessground } from 'chessground';
import { Engine, winPct, fmtScore } from './engine.js';
import { CAP, pawns, limitFrom, assess } from './score.js';
import { auth, canOAuth, explorer, known, cloudEval, findPlayer, suggestPlayers } from './lichess.js';
import { store, DEFAULTS, PRESETS, BANDS } from './store.js';

const START = new Chess().fen();
const $ = (id) => document.getElementById(id);
// el.html = testo: riscrive un riquadro solo se il contenuto e' cambiato davvero
Object.defineProperty(HTMLElement.prototype, 'html', { set(h) { if (this._h !== h) { this._h = h; this.innerHTML = h; } } });
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const nf = new Intl.NumberFormat('it-IT');
const compact = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1).replace('.', ',') + ' mln' : n >= 1e4 ? Math.round(n / 1e3) + 'k' : nf.format(n));
const pct = (n) => (n > 0 && n < 1 ? '<1' : Math.round(n)) + '%';
const FIG = { K: '\u265A', Q: '\u265B', R: '\u265C', B: '\u265D', N: '\u265E' };
const fig = (san) => esc(san).replace(/[KQRBN]/g, (c) => `<i class="fg">${FIG[c]}\uFE0E</i>`);
const other = (c) => (c === 'white' ? 'black' : 'white');
const sideName = (c) => (c === 'white' ? 'Bianco' : 'Nero');
const turnOf = (fen) => (fen.split(' ')[1] === 'w' ? 'white' : 'black');

// ---------- stato ----------
const S = { ...DEFAULTS, ...store.get('settings', {}) };
let favs = store.get('favs', null) || PRESETS;
let results = store.get('results', []);
const G = { startFen: START, moves: [], ply: 0 }; // linea sulla scacchiera
let mode = 'explore'; // explore | practice | report
let orientation = 'white';
let myColor = 'white';
let P = null; // sfida in corso o appena finita
let live = null; // ultima analisi mostrata: {fen, lines, depth, cloud}
const DBS = ['masters', 'lichess', 'player'];
const noStats = () => ({ lichess: null, masters: null, player: null });
let stats = noStats();
let opening = null;
let hint = 0;
const engine = new Engine();
engine.onfail = () => { toast('Il motore non parte su questo browser: la valutazione non \u00e8 disponibile.'); render(); };

const fenAt = (i) => (i === 0 ? G.startFen : G.moves[i - 1].fen);
const curFen = () => fenAt(G.ply);
// Nella sfida le valutazioni sono sempre dal lato di chi gioca: + e' meglio per te
const mySign = () => (P?.color === 'black' ? -1 : 1);
const own = (x) => (!x ? '' : fmtScore(mySign() === 1 ? x : x.mate != null ? { mate: -x.mate } : { cp: -x.cp || 0 }));
const num1 = (v) => fmtScore({ cp: Math.round(v * 10) * 10 || 0 });
const plain = (v) => String(Math.round(v * 10) / 10).replace('.', ',');
const peakTxt = (v) => (v >= CAP ? `${num1(CAP)} o pi\u00f9` : num1(v));
const recount = (p) => { p.st = assess(p.log, p.color === 'white' ? 1 : -1, p.margin, p.drop); };
const saveSettings = () => store.set('settings', S);
const saveLine = () => mode === 'explore' && store.set('last', { startFen: G.startFen, moves: G.moves.map((m) => m.san), ply: G.ply, orientation, myColor });

// L'arrocco puo' arrivare come "re cattura torre" (e1h1): lo porto a e1g1.
function normUci(fen, uci) {
  const fix = { e1h1: 'e1g1', e1a1: 'e1c1', e8h8: 'e8g8', e8a8: 'e8c8' }[uci];
  if (!fix) return uci;
  const piece = new Chess(fen).get(uci.slice(0, 2));
  return piece?.type === 'k' ? fix : uci;
}

// Le stesse mosse vengono rilette molte volte: si ricordano
const moveMemo = new Map();
function tryMove(fen, mv) {
  const key = typeof mv === 'string' ? fen + '|' + mv : null;
  if (key && moveMemo.has(key)) { const r = moveMemo.get(key); return r && { ...r }; }
  const r = readMove(fen, mv);
  if (key) { if (moveMemo.size > 6000) moveMemo.clear(); moveMemo.set(key, r); }
  return r && { ...r };
}
function readMove(fen, mv) {
  const c = new Chess(fen);
  try {
    const m = c.move(typeof mv === 'string' && /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(mv)
      ? { from: mv.slice(0, 2), to: mv.slice(2, 4), promotion: mv[4] } : mv);
    return { san: m.san, uci: m.from + m.to + (m.promotion || ''), fen: c.fen() };
  } catch { return null; }
}

function pvSan(fen, pv, max = 6) {
  const out = [];
  let f = fen;
  for (const u of pv.slice(0, max)) {
    const m = tryMove(f, normUci(f, u));
    if (!m) break;
    out.push(m);
    f = m.fen;
  }
  return out;
}

function setLine(startFen, sans, ply = null) {
  G.startFen = startFen || START;
  G.moves = [];
  let f = G.startFen;
  for (const s of sans) {
    const m = tryMove(f, s);
    if (!m) break;
    G.moves.push(m);
    f = m.fen;
  }
  G.ply = ply == null ? G.moves.length : Math.min(ply, G.moves.length);
}

function pushMove(m) {
  G.moves = [...G.moves.slice(0, G.ply), m];
  if (mode === 'report' && !P.review) browse();
  G.ply = G.moves.length;
}

// ---------- scacchiera ----------
const cg = Chessground($('board'), {
  animation: { duration: 180 },
  highlight: { lastMove: true, check: true },
  premovable: { enabled: false },
  drawable: { enabled: true },
  movable: { free: false, showDests: true, events: { after: onDrop } },
});

const destMemo = new Map();
function dests(fen) {
  if (destMemo.has(fen)) return destMemo.get(fen);
  if (destMemo.size > 400) destMemo.clear();
  const map = new Map();
  destMemo.set(fen, map);
  for (const m of new Chess(fen).moves({ verbose: true })) {
    if (!map.has(m.from)) map.set(m.from, []);
    map.get(m.from).push(m.to);
  }
  return map;
}

const myTurn = () => mode === 'practice' && P && !P.done && !P.busy && G.ply === G.moves.length && turnOf(curFen()) === P.color;

function renderBoard() {
  const fen = curFen();
  const turn = turnOf(fen);
  const last = G.ply ? G.moves[G.ply - 1].uci : null;
  const can = mode !== 'practice' || myTurn();
  const c = new Chess(fen);
  cg.set({
    fen, orientation, turnColor: turn,
    lastMove: last ? [last.slice(0, 2), last.slice(2, 4)] : undefined,
    check: c.inCheck(),
    movable: { color: can ? turn : undefined, dests: can ? dests(fen) : new Map() },
    drawable: { autoShapes: shapes(fen) },
  });
  $('board').parentElement.dataset.b = S.board;
}

function shapes(fen) {
  const arrow = (u, brush) => ({ orig: u.slice(0, 2), dest: u.slice(2, 4), brush });
  if (mode === 'practice') {
    if (hint && P?.parentRes && myTurn()) {
      const u = normUci(fen, P.parentRes.lines[0].pv[0]);
      return hint === 1 ? [{ orig: u.slice(0, 2), brush: 'green' }] : [arrow(u, 'green')];
    }
    if (S.prArrow === 'always' && live?.fen === fen && myTurn()) return [arrow(normUci(fen, live.lines[0].pv[0]), 'green')];
    return [];
  }
  if (mode === 'report') {
    const nx = G.ply <= varBase() ? P.main[G.ply] : null;
    if (nx?.by === 'me' && nx.best && (nx.loss > 0 || P.review === G.ply + 1)) {
      const out = [arrow(nx.best.uci, 'green')];
      const top = P.review === G.ply + 1 && P.book?.ply === P.review && P.book.rows[0];
      if (top && top.uci !== nx.best.uci) out.push(arrow(top.uci, 'blue'));
      if (nx.uci !== nx.best.uci && nx.uci !== top?.uci) out.push(arrow(nx.uci, 'red'));
      return out;
    }
    // Dopo un tuo errore: in rosso la risposta che ti punisce
    const m = G.moves[G.ply - 1];
    const reply = m?.sev >= 1 && live?.fen === fen && (S.exEval || P.why) && live.lines[0].pv[0];
    if (reply) return [arrow(normUci(fen, reply), 'red')];
  }
  if (mode !== 'practice' && S.exArrow && S.exEval && live?.fen === fen) return [arrow(normUci(fen, live.lines[0].pv[0]), 'green')];
  return [];
}

async function onDrop(from, to) {
  const fen = curFen();
  const piece = new Chess(fen).get(from);
  let promo = '';
  if (piece?.type === 'p' && /[18]$/.test(to)) {
    promo = await askPromotion(turnOf(fen));
    if (!promo) return renderBoard();
  }
  const m = tryMove(fen, from + to + promo);
  if (!m) return renderBoard();
  if (mode === 'practice') return userMove(m);
  if (G.moves[G.ply]?.san === m.san) return go(G.ply + 1);
  pushMove(m);
  update();
}

function askPromotion(color) {
  return new Promise((res) => {
    const d = $('promo');
    d.innerHTML = '<div class="cg-wrap promo">' + [['q', 'queen', 'Donna'], ['r', 'rook', 'Torre'], ['b', 'bishop', 'Alfiere'], ['n', 'knight', 'Cavallo']]
      .map(([k, n, l]) => `<button value="${k}" aria-label="${l}"><piece class="${n} ${color}"></piece></button>`).join('') + '</div>';
    d.onclick = (e) => { const b = e.target.closest('button'); d.close(b ? b.value : ''); };
    d.onclose = () => res(d.returnValue);
    d.returnValue = '';
    d.showModal();
  });
}

// ---------- analisi mentre esplori ----------
const evals = new Map(); // fen -> {lines, depth, cloud, done}
function keepEval(fen, r) {
  const old = evals.get(fen);
  if (old && (old.cloud && !r.cloud ? r.depth < old.depth : !r.done && r.depth < old.depth)) return false;
  if (evals.size > 300) evals.delete(evals.keys().next().value);
  evals.set(fen, r);
  return true;
}
let evalT;
let startT;
function analyzeExplore() {
  engine.cancel('explore');
  clearTimeout(startT);
  clearTimeout(evalT);
  evalT = null;
  const fen = curFen();
  if (mode === 'practice') return;
  const known = evals.get(fen);
  live = known ? { fen, ...known } : null;
  if (!wantEval(fen) || new Chess(fen).isGameOver()) return renderEval();
  renderEval();
  const draw = () => {
    evalT = null;
    if (curFen() !== fen || mode === 'practice') return;
    const top = live?.lines[0].pv[0];
    live = { fen, ...evals.get(fen) };
    renderEval();
    if (live.lines[0].pv[0] !== top) cg.setAutoShapes(shapes(fen));
    if (mode === 'report' && P.review && P.why && P.main[P.review - 1].fen === fen) renderPrac();
  };
  const show = (r, now) => {
    if (!keepEval(fen, r)) return;
    if (now) { clearTimeout(evalT); draw(); } else evalT ??= setTimeout(draw, 250);
  };
  if (known?.done) return;
  // Un attimo di attesa: scorrendo veloce non si avvia un'analisi per ogni mossa
  startT = setTimeout(() => {
    let first = true;
    engine.analyze(fen, {
      movetime: S.effort * 3, depth: 22, multipv: 3, tag: 'explore',
      onInfo: (lines) => { if (lines[0].depth >= 8) { show({ lines: lines.map((l) => ({ ...l })), depth: lines[0].depth }, first); first = false; } },
    }).then((r) => r && show({ ...r, done: true }, true));
    cloudEval(fen).then((c) => c && show({ ...c, done: true }, true));
  }, 140);
}

// ---------- statistiche ----------
const KEY = { lichess: 'Lichess', masters: 'Masters', player: 'Player' };
const wantEval = (fen) => S.exEval || (mode === 'report' && P.review && P.why && P.main[P.review - 1].fen === fen);
const visFor = (db) => {
  if (db === 'player' && !S.player) return 'never';
  if (mode !== 'practice') return S['ex' + KEY[db]] ? 'always' : 'never';
  return S['pr' + KEY[db]];
};
const tabShows = (db) => S.tab === 'all' || S.tab === db;

// Quale posizione descrive la tabella, e quale mossa evidenziare
function statsTarget(db) {
  const v = visFor(db);
  if (v === 'never' || !tabShows(db)) return null;
  if (mode !== 'practice') return { fen: curFen(), mark: G.moves[G.ply]?.san };
  if (v === 'always') return { fen: curFen() };
  for (let i = G.moves.length - 1; i >= P.from; i--) if (G.moves[i].by === 'me') return { fen: fenAt(i), mark: G.moves[i].san, prev: true };
  return { wait: true };
}

let statsRun = 0;
let statsTimer;
let playerAbort;
const playerSpeeds = () => (S.playerSpeeds === 'same' ? S.speeds : []);
function statsJob(db) {
  const t = statsTarget(db);
  if (!t || t.wait) return { t };
  if (db !== 'player') return { t, opt: S };
  t.color = S.playerColor === 'auto' ? turnOf(t.fen) : S.playerColor;
  t.player = S.player;
  return { t, opt: { player: S.player, color: t.color, speeds: playerSpeeds() } };
}
function loadStats() {
  clearTimeout(statsTimer);
  const run = ++statsRun;
  playerAbort?.abort();
  const todo = [];
  for (const db of DBS) {
    const { t, opt } = statsJob(db);
    const data = opt && known(db, t.fen, opt);
    if (!opt) stats[db] = t;
    else if (data) stats[db] = { ...t, data };
    else {
      const old = stats[db];
      const same = old?.fen === t.fen && old.player === t.player && old.color === t.color;
      if (!same) stats[db] = old?.data?.moves?.length && old.player === t.player ? { ...old, stale: true } : { ...t, loading: true };
      todo.push([db, t, opt]);
    }
  }
  renderStats();
  statsTimer = setTimeout(async () => {
    playerAbort = new AbortController();
    const { signal } = playerAbort;
    await Promise.all(todo.map(async ([db, t, opt]) => {
      const onPartial = (data) => { if (run === statsRun) { stats[db] = { ...t, data, partial: true }; renderStats(); } };
      const data = await explorer(db, t.fen, db === 'player' ? { ...opt, signal, onPartial } : opt);
      if (run !== statsRun || data.error === 'abort') return;
      stats[db] = { ...t, data };
      renderStats();
    }));
    if (run === statsRun) findOpening(run);
  }, todo.length ? 180 : 0);
}

// Il nome dell'apertura e' quello dell'ultima posizione con un nome lungo la linea
async function findOpening(run) {
  const upto = G.ply;
  for (let i = upto; i >= Math.max(0, upto - 6); i--) {
    const d = await explorer('masters', fenAt(i));
    if (run !== statsRun) return;
    if (d.error) break;
    if (d.opening) { opening = d.opening; return renderTitle(); }
  }
  if (!G.moves.length) opening = null;
  renderTitle();
}

// ---------- sfida ----------
function startChallenge() {
  if (new Chess(curFen()).isGameOver()) return toast('La partita \u00e8 gi\u00e0 finita in questa posizione.');
  engine.cancel();
  saveLine();
  G.moves = G.moves.slice(0, G.ply).map(({ san, uci, fen }) => ({ san, uci, fen }));
  orientation = myColor;
  mode = 'practice';
  hint = 0;
  live = null;
  P = {
    color: myColor, from: G.moves.length, fen: curFen(), name: titleText(), target: S.target,
    margin: S.margin, drop: S.drop, log: [], st: { breaks: [] }, count: 0, hints: 0, retries: 0,
    busy: false, done: false, judging: 0, notes: [], last: null,
  };
  stats = noStats();
  window.scrollTo({ top: 0 });
  render();
  $('scroll').scrollTop = 0;
  loadStats();
  turnOf(curFen()) === P.color ? userTurn(P) : opponentTurn(P);
}

const over = () => new Chess(curFen()).isGameOver();

function userTurn(p) {
  if (P !== p || p.done) return;
  if (over()) return finish(p);
  hint = 0;
  p.busy = false;
  const fen = curFen();
  p.parentFen = fen;
  p.parentRes = null;
  p.parentCloud = cloudEval(fen);
  p.parent = engine.analyze(fen, {
    movetime: S.effort, multipv: 3, tag: 'practice',
    onInfo: (lines) => {
      if (P !== p || curFen() !== fen || S.prEval !== 'always') return;
      live = { fen, lines: lines.map((l) => ({ ...l })), depth: lines[0].depth };
      renderEval();
      if (S.prArrow === 'always') renderBoard();
    },
  }).then((r) => { if (r) keepEval(fen, r); if (P === p && p.parentFen === fen) p.parentRes = r; return r; });
  render();
}

async function userMove(m) {
  const p = P;
  const rec = { ...m, by: 'me' };
  const ctx = { fen: p.parentFen, parent: p.parent, cloud: p.parentCloud };
  p.busy = true;
  p.count++;
  pushMove(rec);
  p.last = rec;
  p.log.push(rec);
  render();
  loadStats();
  p.judging++;
  const judged = judge(p, rec, ctx).then(() => { p.judging--; if (P === p) { S.prEval === 'after' && rec.after && (live = { fen: rec.fen, lines: [{ ...rec.after, pv: [] }], depth: 0, prev: true }); render(); } });

  if (S.onError !== 'go') {
    await judged;
    if (P !== p || p.done) return;
    if (rec.broke && S.onError === 'stop') { p.stopped = true; return finish(p); }
    if (rec.broke) {
      rec.retried = true;
      recount(p);
      p.retries++;
      p.count--;
      G.moves = G.moves.slice(0, -1);
      G.ply = G.moves.length;
      toast(`${rec.san}: da ${own(rec.before)} a ${own(rec.after)}, sotto il limite di ${num1(rec.limit)}. Prova un\u2019altra mossa.`);
      return userTurn(p);
    }
  }
  if (p.count >= p.target || over()) { await judged; return finish(p); }
  opponentTurn(p);
}

// Confronta la mossa giocata con la migliore, a parita' di profondita'
async function judge(p, rec, { fen, parent, cloud }) {
  const sign = p.color === 'white' ? 1 : -1;
  const has = (r) => r?.lines.find((l) => l.pv[0] && normUci(fen, l.pv[0]) === rec.uci);
  let res = await cloud;
  let mine = has(res);
  if (!mine) {
    res = await parent;
    mine = has(res);
    if (res && !mine) {
      const r = await engine.analyze(fen, { searchmoves: [rec.uci], depth: res.depth, movetime: S.effort * 2, tag: 'practice' });
      mine = r?.lines[0];
    }
  }
  if (!res || !mine) return;
  const best = res.lines[0];
  const score = (l) => (l.mate != null ? { mate: l.mate } : { cp: l.cp });
  rec.before = score(best);
  rec.after = score(mine);
  const b = tryMove(fen, normUci(fen, best.pv[0]));
  rec.best = b && { san: b.san, uci: b.uci, line: pvSan(fen, best.pv, 6).map((x) => x.san) };
  rec.opts = res.lines.slice(0, 3)
    .filter((l, i) => !i || pawns(best, sign) - pawns(l, sign) <= 0.4)
    .map((l) => ({ score: score(l), sans: pvSan(fen, l.pv, 8).map((x) => x.san) }));
  recount(p);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function pickHuman(data) {
  let mv = data.moves.filter((m) => m.n > 0);
  if (!mv.length) return null;
  if (S.variety === 'top1') mv = mv.slice(0, 1);
  if (S.variety === 'top5') mv = mv.slice(0, 5);
  const tot = mv.reduce((a, m) => a + m.n, 0);
  let r = Math.random() * tot;
  const m = mv.find((x) => (r -= x.n) < 0) || mv[0];
  return { ...m, share: (100 * m.n) / data.total };
}

// Quando i dati finiscono: una mossa plausibile, non per forza la migliore
async function pickEngine(fen) {
  const r = await engine.analyze(fen, { movetime: S.effort, multipv: 6, tag: 'practice' });
  if (!r) return null;
  const sign = turnOf(fen) === 'white' ? 1 : -1;
  const elo = S.ratings.reduce((a, b) => a + b + 100, 0) / (S.ratings.length || 1);
  const temp = Math.max(1, Math.min(8, (2800 - elo) / 250));
  const top = winPct(r.lines[0]);
  const c = r.lines.map((l) => ({ uci: l.pv[0], d: Math.max(0, sign * (top - winPct(l))) })).filter((x) => x.d <= 4 * temp);
  const w = c.map((x) => Math.exp(-x.d / temp));
  let k = Math.random() * w.reduce((a, b) => a + b, 0);
  return c.find((_, i) => (k -= w[i]) < 0) || c[0];
}

async function opponentTurn(p) {
  p.busy = true;
  if (over()) return finish(p);
  const fen = curFen();
  render();
  const t0 = Date.now();
  let mv = null;
  let src = '';
  const human = async (db, opt, label) => {
    if (mv) return;
    const d = await explorer(db, fen, opt);
    if (d.error) {
      const msg = { auth: 'Accedi a Lichess per usare le mosse della tua fascia Elo.', limit: 'Lichess chiede una pausa di un minuto: nel frattempo uso le altre fonti.', net: 'Lichess non risponde: uso le altre fonti.' }[d.error];
      if (!p.notes.includes(msg)) { p.notes.push(msg); toast(msg); }
      return;
    }
    const h = pickHuman(d);
    const m = h && tryMove(fen, h.san);
    if (m) { mv = m; src = `${label}, giocata nel ${pct(h.share)} di ${compact(d.total)} ${d.total === 1 ? 'partita' : 'partite'}`; }
  };
  if (S.source === 'lichess') {
    await human('lichess', S, 'Lichess ' + bandLabel());
    if (S.ratings.length < BANDS.length) await human('lichess', { ratings: BANDS, speeds: S.speeds }, 'Lichess, tutte le fasce');
  }
  if (S.source === 'player' && S.player) {
    await human('player', { player: S.player, color: turnOf(fen), speeds: playerSpeeds() }, S.player);
    await human('lichess', S, 'Lichess ' + bandLabel());
  }
  if (S.source !== 'engine') await human('masters', {}, 'Maestri');
  if (P !== p || p.done) return;
  if (!mv) {
    const e = await pickEngine(fen);
    if (P !== p || p.done) return;
    mv = e && tryMove(fen, e.uci);
    src = S.source === 'engine' ? 'Stockfish' : 'Stockfish, dati finiti';
  }
  if (!mv) { toast('Non riesco a trovare una risposta: sfida interrotta.'); return finish(p); }
  await wait(Math.max(0, 550 - (Date.now() - t0)));
  if (P !== p || p.done) return;
  pushMove({ ...mv, by: 'opp', src });
  loadStats();
  userTurn(p);
}

async function finish(p) {
  if (P !== p || p.done) return;
  p.done = true;
  p.busy = true;
  render();
  while (p.judging > 0) await wait(60);
  if (P !== p) return;
  engine.cancel('practice');
  const mine = G.moves.filter((m) => m.by === 'me');
  recount(p);
  p.unrated = mine.some((m) => m.loss == null);
  p.complete = p.stopped || p.count >= p.target || over();
  p.passed = p.complete && !p.unrated && !p.st.breaks.length;
  if (p.complete && !p.unrated) {
    results.push({ k: posKey(p.fen), color: p.color, t: Date.now(), ok: p.passed, n: p.count });
    results = results.slice(-500);
    store.set('results', results);
  }
  if (!mine.length) return leaveReport(p.from);
  mode = 'report';
  p.main = G.moves;
  p.review = null;
  render();
  $('scroll').scrollTop = 0;
  analyzeExplore();
  loadStats();
}

const posKey = (fen) => fen.split(' ').slice(0, 4).join(' ');
const resFor = (fen, color) => results.filter((r) => r.k === posKey(fen) && r.color === color);

// ---------- rivedere una mossa senza perdere il resoconto ----------
const inVar = () => mode === 'report' && G.moves !== P.main;
// Quante mosse la linea mostrata ha in comune con la partita
function varBase() {
  if (!inVar()) return P.main.length;
  let i = 0;
  while (i < G.moves.length && G.moves[i] === P.main[i]) i++;
  return i;
}

let playT;
const stopPlay = () => clearTimeout(playT);

function backToGame(ply) {
  stopPlay();
  G.moves = P.main;
  G.ply = Math.max(0, Math.min(ply, P.main.length));
}

function browse() {
  if (P.browse) return;
  P.browse = true;
  $('scroll').scrollTop = 0;
}

// La mossa che ha portato alla posizione mostrata, in poche righe
function browseHtml() {
  const v = inVar();
  const m = G.moves[G.ply - 1];
  const next = !v && P.main[G.ply];
  const what = !m ? '<p>Posizione iniziale.</p>'
    : v && G.ply > varBase() ? `<p>Variante: <b>${plyNum(G.ply)}${fig(m.san)}</b></p>`
    : m.by === 'me' ? `<p><b>${plyNum(G.ply)}${fig(m.san)}</b>, tua. ${m.before ? `<b class="t-${sevClass(m)}">${verdict(m)}.</b> ${evalLine(m)}` : ''}</p>`
    : m.by === 'opp' ? `<p><b>${plyNum(G.ply)}${fig(m.san)}</b>, avversario. ${next?.gain >= 0.5 ? `<b>Ti concede ${plain(next.gain)}.</b> ` : ''}<span class="dim">${esc(m.src)}.</span></p>`
    : `<p><b>${plyNum(G.ply)}${fig(m.san)}</b>, prima della sfida.</p>`;
  return `<div class="pbox brw"><div class="rvtop"><button class="link" data-act="closeReview">\u2190 Risultato</button>${v ? '<button class="link" data-act="backLine">Torna alla partita</button>' : ''}</div>${what}${!v && m?.by === 'me' && m.before ? `<div class="two"><button data-review="${G.ply}">Cosa giocare</button><button data-review="${G.ply}" data-why="1">${m.sev >= 1 ? 'Perch\u00e9 \u00e8 un errore' : 'Come continua'}</button></div>` : ''}</div>`;
}

// Apre la posizione PRIMA della mossa giocata, con le alternative
function openReview(ply, why = false) {
  P.review = ply;
  P.why = why;
  backToGame(tabBase());
  if (P.book?.ply !== ply) loadBook(P, ply);
  update();
  $('scroll').scrollTop = 0;
  bringUp(why ? '.two' : '#prac');
}
// Sul telefono porta il riquadro subito sotto la barra delle frecce
function bringUp(sel) {
  if (!matchMedia('(max-width:780px)').matches) return;
  const el = document.querySelector(sel);
  const under = $('board').parentElement.offsetHeight + 50;
  if (el) window.scrollTo(0, Math.max(0, el.getBoundingClientRect().top + window.scrollY - under - 6));
}
// Le alternative partono da prima della mossa, la spiegazione da dopo
const tabBase = () => P.review - (P.why ? 0 : 1);

function closeReview() {
  backToGame(P.main.length);
  P.review = null;
  P.browse = false;
  update();
  $('scroll').scrollTop = 0;
}

// Le mosse dei maestri in quella posizione, ognuna con il seguito piu' giocato.
// Se i maestri non ci sono mai arrivati, uso i giocatori della fascia scelta.
async function loadBook(p, ply) {
  const fen = ply > 1 ? p.main[ply - 2].fen : G.startFen;
  const b = (p.book = { ply, rows: [], loading: true });
  const alive = () => P === p && p.book === b;
  const show = () => { if (alive() && p.review === ply) { renderPrac(); renderBoard(); } };
  let db = 'masters';
  let d = await explorer(db, fen);
  if (!alive()) return;
  if (!d.error && !d.moves.length && auth.token) { db = 'lichess'; d = await explorer(db, fen, S); }
  if (!alive()) return;
  Object.assign(b, { loading: false, db, error: d.error, total: d.total });
  b.rows = (d.moves || []).slice(0, 3).map((m) => ({ ...m, uci: normUci(fen, m.uci), sans: [m.san] }));
  show();
  for (const r of b.rows) {
    let f = tryMove(fen, r.san)?.fen;
    for (let i = 0; i < 5 && f; i++) {
      const x = await explorer(db, f, S);
      if (!alive() || p.review !== ply || x.error) return;
      const top = x.moves[0];
      const m = top && top.n >= 2 && tryMove(f, top.san);
      if (!m) break;
      r.sans.push(m.san);
      f = m.fen;
    }
    show();
  }
}

// Mostra una linea sulla scacchiera, dalla posizione rivista fino alla mossa n
function showLine(sans, n, auto) {
  stopPlay();
  const base = tabBase();
  let f = base ? P.main[base - 1].fen : G.startFen;
  const add = [];
  for (const x of sans) { const m = tryMove(f, x); if (!m) break; add.push(m); f = m.fen; }
  G.moves = [...P.main.slice(0, base), ...add];
  if (!auto) { G.ply = base + n; return update(); }
  G.ply = base;
  render();
  const step = () => {
    if (mode !== 'report' || G.ply >= G.moves.length) return;
    G.ply++;
    if (G.ply === G.moves.length) return update();
    render();
    playT = setTimeout(step, 900);
  };
  playT = setTimeout(step, 350);
}

// Le risposte dell'avversario alla mossa sbagliata, dall'analisi della posizione dopo.
// Mentre guardi una linea l'elenco resta fermo, anche se il motore approfondisce.
function replies() {
  if (inVar() && P.shown?.ply === P.review) return P.shown;
  const f = P.main[P.review - 1].fen;
  const r = evals.get(f);
  P.shown = r && { ...r, ply: P.review, rows: r.lines.map((l) => ({ score: l, sans: pvSan(f, l.pv, 10).map((x) => x.san) })) };
  return P.shown;
}
const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9 };
const material = (fen, white) => [...fen.split(' ')[0]].reduce((a, c) => { const v = VAL[c.toLowerCase()]; return v ? a + ((c === c.toUpperCase()) === white ? v : -v) : a; }, 0);
// Materiale a scambi finiti: l'ultimo punto della linea senza catture in corso
function quietMaterial(fen, sans) {
  let f = fen;
  let out = null;
  sans.forEach((x, i) => {
    f = f && tryMove(f, x)?.fen;
    if (f && i >= 1 && !x.includes('x') && sans[i + 1] && !sans[i + 1].includes('x')) out = material(f, P.color === 'white');
  });
  return out;
}
// Cosa costa l'errore, a parole: la linea che ti punisce contro quella migliore
function costText(m, r) {
  if (r.score.mate != null && r.score.mate * mySign() < 0) return `L\u2019avversario d\u00e0 matto in ${Math.abs(r.score.mate)}.`;
  const before = P.review > 1 ? P.main[P.review - 2].fen : G.startFen;
  const bad = quietMaterial(m.fen, r.sans);
  const good = m.opts?.length ? quietMaterial(before, m.opts[0].sans) : null;
  if (bad == null || good == null) return '';
  const d = good - bad;
  const what = { 1: 'un pedone', 2: 'due pedoni', 3: 'un pezzo', 4: 'un pezzo e un pedone', 5: 'una torre', 9: 'la donna' };
  return d >= 1 ? `Rispetto alla mossa migliore ti costa ${what[d] || `materiale per ${d} punti`}.` : 'In queste mosse non perdi materiale: a peggiorare \u00e8 la posizione.';
}

const lineOf = (key) => (key[0] === 'b' ? P.book.rows : key[0] === 'r' ? P.shown.rows : P.main[P.review - 1].opts)[+key.slice(1)].sans;

function lineHtml(key, sans, head, extra = '') {
  const base = tabBase();
  const here = inVar() ? G.moves.slice(base, G.ply).map((m) => m.san).join(' ') : '';
  const whole = inVar() ? G.moves.slice(base).map((m) => m.san).join(' ') : '';
  const cur = whole === sans.join(' ') ? G.ply - base : 0;
  return `<div class="alt ${cur || (here && whole === sans.join(' ')) ? 'cur' : ''}"><div class="alth">${head}<button class="btn ghost play" data-play="${key}" aria-label="Guarda la linea ${esc(sans.join(' '))}">\u25B6\uFE0E Guarda</button></div>${extra}
    <div class="altm">${sans.map((x, i) => {
      const k = plyNum(base + i + 1);
      return `${i === 0 || !k.endsWith('...') ? `<span class="n">${k}</span>` : ''}<button data-line="${key}" data-k="${i + 1}" class="${cur === i + 1 ? 'on' : ''}">${fig(x)}</button>`;
    }).join('')}</div></div>`;
}

function reviewHtml() {
  const p = P;
  const m = p.main[p.review - 1];
  const b = p.book;
  const mine = p.main.map((x, i) => i + 1).filter((i) => p.main[i - 1].by === 'me');
  const at = mine.indexOf(p.review);
  const book = !b || b.loading ? '<p class="hint">Carico le partite\u2026</p>'
    : b.error ? `<p class="hint">${b.error === 'limit' ? 'Lichess chiede di aspettare un minuto, poi riapri la mossa.' : 'Lichess non risponde.'}</p>`
    : !b.rows.length ? '<p class="hint">Nessuna partita in questa posizione: restano le linee del motore.</p>'
    : b.rows.map((r, i) => lineHtml('b' + i, r.sans, `<b class="big">${fig(r.san)}</b><span class="dim">${pct((100 * r.n) / b.total)} delle partite (${compact(r.n)})${r.uci === m.uci ? ', la tua' : ''}</span>`, barHtml(r))).join('');
  return `<div class="pbox review">
    <div class="rvtop"><button class="link" data-act="closeReview">\u2190 Risultato</button><span><button class="btn ghost" data-review="${mine[at - 1] || ''}" ${at > 0 ? '' : 'disabled'} aria-label="Tua mossa precedente">\u2039</button> <button class="btn ghost" data-review="${mine[at + 1] || ''}" ${at < mine.length - 1 ? '' : 'disabled'} aria-label="Tua mossa successiva">\u203a</button></span></div>
    <h2 class="turn">Hai giocato ${plyNum(p.review)}${fig(m.san)}${m.loss == null ? '' : m.loss ? `, <span class="t-${sevClass(m)}">${verdict(m).toLowerCase()}</span>` : ', <span class="t-l0">ottima</span>'}</h2>
    ${m.before ? `<p>${evalLine(m)}</p><p class="hint">${p.color === 'black' ? 'Valutazioni dal tuo lato: + \u00e8 meglio per te. ' : ''}Tocca una mossa per vederla sulla scacchiera.</p>` : ''}
    <div class="two" role="group"><button data-act="alts" aria-pressed="${!p.why}">Cosa giocare</button><button data-act="why" aria-pressed="${!!p.why}">${m.sev >= 1 ? 'Perch\u00e9 \u00e8 un errore' : 'Come continua'}</button></div>
    ${inVar() ? '<button class="btn back" data-act="backReview">Torna alla posizione della sfida</button>' : ''}
  </div>
  ${p.why ? whyHtml(m) : altsHtml()}
  <div class="pbox btns"><button class="btn" data-retry="${p.review - 1}">Riprova da qui</button></div>`;

  function altsHtml() {
    return `  <div class="pbox"><h2><i class="key blue"></i>${b?.db === 'lichess' ? `Mosse dei giocatori ${esc(bandLabel())}` : 'Mosse dei maestri'}</h2>${b?.db === 'lichess' ? '<p class="hint">Nessun maestro \u00e8 arrivato a questa posizione.</p>' : ''}${book}</div>
  ${m.opts?.length ? `<div class="pbox"><h2><i class="key green"></i>Linee del motore</h2>${m.opts.map((o, i) => lineHtml('e' + i, o.sans, `<b class="big">${fig(o.sans[0])}</b><span class="dim">${own(o.score)}${o.sans[0] === m.san ? ', la tua' : ''}</span>`)).join('')}</div>` : ''}`;
  }
}

function whyHtml(m) {
  const r = replies();
  if (new Chess(m.fen).isGameOver()) return '<div class="pbox"><p>La partita finisce qui.</p></div>';
  if (!r) return `<div class="pbox"><p class="hint">${engine.failed ? 'Il motore non \u00e8 disponibile su questo browser.' : 'Il motore sta cercando le risposte\u2026'}</p></div>`;
  const cost = m.sev >= 1 ? costText(m, r.rows[0]) : '';
  return `<div class="pbox"><h2><i class="key red"></i>${m.sev >= 1 ? 'Come ti punisce l\u2019avversario' : 'Le risposte migliori dell\u2019avversario'}</h2>
    ${cost ? `<p>${cost}</p>` : ''}
    ${r.rows.filter((x) => x.sans.length).map((x, i) => lineHtml('r' + i, x.sans, `<b class="big">${fig(x.sans[0])}</b><span class="dim">arrivi a ${own(x.score)}</span>`)).join('')}
    <p class="hint">Profondit\u00e0 ${r.depth}${r.cloud ? ', analisi cloud di Lichess' : r.done ? '' : ', in corso\u2026'}</p></div>`;
}

// Le tue mosse come pulsanti colorati
const chips = (mine) => `<div class="chips">${mine.map((m) => `<button data-review="${m.ply}" class="${sevClass(m)} ${P.review === m.ply ? 'on' : ''}"><span>${plyNum(m.ply)}${fig(m.san)}</span><small>${m.loss == null ? '\u2013' : m.loss ? '\u2212' + plain(m.loss) : 'ok'}</small></button>`).join('')}</div>`;

function leaveReport(ply = G.ply) {
  stopPlay();
  G.moves = G.moves.slice(0, Math.max(ply, G.ply));
  G.ply = ply;
  mode = 'explore';
  P = null;
  update();
}

function retryFrom(ply) {
  stopPlay();
  if (P?.main) G.moves = P.main;
  G.ply = ply;
  G.moves = G.moves.slice(0, ply);
  startChallenge();
}

// ---------- disegno ----------
function bandLabel() {
  const r = [...S.ratings].sort((a, b) => a - b);
  if (!r.length || r.length === BANDS.length) return 'tutti gli Elo';
  const top = BANDS[BANDS.indexOf(r[r.length - 1]) + 1];
  const gap = r.some((x, i) => i && BANDS.indexOf(x) !== BANDS.indexOf(r[i - 1]) + 1);
  if (gap) return r.map((x) => x || '<1000').join(', ');
  return top ? `${r[0]}\u2013${top - 1}` : `${r[0]}+`;
}
const SPEEDS = { bullet: 'Bullet', blitz: 'Blitz', rapid: 'Rapid', classical: 'Classical' };

const titleText = () => (opening ? opening.name : G.startFen === START && !G.ply ? 'Posizione iniziale' : 'Posizione personalizzata');
function renderTitle() {
  $('eco').textContent = opening?.eco || '';
  $('eco').hidden = !opening;
  $('eco').dataset.v = opening?.eco?.[0] || '';
  $('opname').textContent = titleText();
}

function barHtml(m) {
  const n = m.white + m.draws + m.black;
  const seg = (v, c) => { const p = (100 * v) / n; return `<span class="${c}" style="width:${p}%">${p >= 13 ? Math.round(p) + '%' : ''}</span>`; };
  const t = `Bianco ${pct((100 * m.white) / n)}, patta ${pct((100 * m.draws) / n)}, Nero ${pct((100 * m.black) / n)}`;
  return `<span class="wdb" title="${t}" role="img" aria-label="${t}">${seg(m.white, 'w')}${seg(m.draws, 'd')}${seg(m.black, 'l')}</span>`;
}

const TABLE = { lichess: 'Giocatori Lichess', masters: 'Maestri' };
function renderStats() {
  $('tabs').html = [['all', 'Tutti'], ['masters', 'Maestri'], ['lichess', 'Lichess'], ['player', S.player ? esc(S.player) : 'Giocatore']]
    .map(([k, l]) => `<button data-tab="${k}" aria-pressed="${S.tab === k}">${l}</button>`).join('');
  renderPlayerForm();
  let shown = 0;
  for (const db of DBS) {
    const s = stats[db];
    const box = $('st-' + db);
    // Il giocatore scelto compare solo se ha partite in questa posizione (la sua scheda lo dice a parole)
    const empty = db === 'player' && S.tab === 'all' && !(s?.data?.moves?.length || s?.data?.error === 'limit');
    box.classList.toggle('stale', !!s?.stale);
    box.hidden = !tabShows(db) || visFor(db) === 'never' || empty;
    if (box.hidden) continue;
    shown++;
    const head = db === 'lichess'
      ? `<h2>${TABLE[db]}</h2><button class="link" data-act="settings">${esc(bandLabel())}, ${S.speeds.map((x) => SPEEDS[x].toLowerCase()).join(' e ')}</button>`
      : db === 'masters' ? `<h2>${TABLE[db]}</h2><span class="dim">partite di torneo, 2200+</span>`
      : `<h2>${esc(S.player)}</h2><span class="dim">${[s?.color && 'con il ' + sideName(s.color), S.playerInfo && esc(S.playerInfo)].filter(Boolean).join(', ')}</span>`;
    let body;
    if (!s || s.loading) body = `<p class="ph">${db === 'player' ? 'Cerco le sue partite…' : 'Carico…'}</p>`;
    else if (s.wait) body = '<p class="ph">Nascoste: le vedi dopo la tua mossa.</p>';
    else if (s.data.error === 'auth') body = '<p class="ph">Lichess mostra questi dati solo a chi è collegato.<br><button class="btn" data-act="account">Collega Lichess</button></p>';
    else if (s.data.error) body = `<p class="ph">${s.data.error === 'limit' ? 'Troppe richieste: Lichess chiede di aspettare un minuto.' : 'Lichess non risponde.'}<br><button class="btn" data-act="reload">Riprova</button></p>`;
    else if (!s.data.moves.length) body = `<p class="ph">${s.partial ? 'Lichess sta raccogliendo le sue partite…' : db === 'player' ? `Nessuna partita di ${esc(S.player)} in questa posizione.` : 'Nessuna partita in questa posizione.'}</p>`;
    else {
      let rows = s.data.moves.slice(0, S.rows);
      const mk = s.mark && s.data.moves.find((m) => m.san === s.mark);
      if (mk && !rows.includes(mk)) rows = [...rows, mk];
      const can = mode !== 'practice' || (mode === 'practice' && !s.prev && myTurn());
      const min = db === 'player' ? 10 : 30;
      const win = (m) => (100 * (s.color === 'white' ? m.white : m.black)) / m.n;
      body = `<table><thead><tr><th>Mossa</th><th class="r">Partite</th>${db === 'player' ? '<th class="r">Vince</th>' : ''}<th>Bianco / Patta / Nero</th></tr></thead><tbody>${rows.map((m) => `
        <tr class="${m.san === s.mark ? 'mark' : ''} ${m.n < min ? 'few' : ''}" ${can ? `data-san="${esc(m.san)}" tabindex="0"` : ''} data-uci="${esc(m.uci)}">
        <td class="mv">${fig(m.san)}</td><td class="r"><b>${pct((100 * m.n) / s.data.total)}</b> <span class="dim">${compact(m.n)}</span></td>${db === 'player' ? `<td class="r"><b>${pct(win(m))}</b></td>` : ''}<td class="bar">${barHtml(m)}</td></tr>`).join('')}</tbody></table>
        ${s.mark && !mk ? `<p class="note">${fig(s.mark)} non compare in queste partite.</p>` : ''}
        ${s.partial ? '<p class="note">Lichess sta ancora raccogliendo le partite: i numeri si aggiornano.</p>' : ''}
        ${rows.some((m) => m.n < min) ? `<p class="note">Sbiadite: meno di ${min} partite, percentuali poco affidabili.</p>` : ''}`;
    }
    box.html = `<header>${head}</header>${s?.prev ? `<p class="note">Prima della tua mossa ${fig(s.mark)}</p>` : ''}${body}`;
  }
  const none = $('stnone');
  none.hidden = shown > 0 || (S.tab === 'player' && !S.player);
  none.textContent = 'Nascoste dalle impostazioni.';
}

function renderPlayerForm() {
  $('plform').hidden = S.tab !== 'player';
  if (document.activeElement !== $('plname')) $('plname').value = S.player;
  const me = auth.user?.name;
  $('plopts').html = (S.player ? `<span class="dim">Partite giocate con</span>${seg('playerColor', [['auto', 'Chi muove'], ['white', 'Bianco'], ['black', 'Nero']])}` : '<span class="hint">Scrivi un username di Lichess per vedere le sue mosse in questa posizione. Quelli di Chess.com non funzionano.</span>')
    + [...new Set([me, ...S.players].filter(Boolean))].filter((n) => n !== S.player).slice(0, 4).map((n) => `<button type="button" class="link" data-player="${esc(n)}">${n === me ? 'Le mie partite' : esc(n)}</button>`).join('')
    + (S.player ? '<button type="button" class="link" data-player="">Togli</button>' : '');
}

async function setPlayer(name) {
  name = name.trim();
  if (!name) {
    S.player = S.playerInfo = '';
    if (S.source === 'player') S.source = 'lichess';
    return changed('player');
  }
  const u = await findPlayer(name);
  if (u.error) return toast(u.error === 'none' ? `Su Lichess non esiste nessun «${name}».` : 'Lichess non risponde, riprova.');
  S.player = u.name;
  S.playerInfo = u.info;
  S.players = [u.name, ...S.players.filter((n) => n !== u.name)].slice(0, 6);
  $('plname').blur();
  $('plname').value = u.name;
  changed('player');
}

function evalVisible() {
  if (mode !== 'practice') return S.exEval;
  return S.prEval !== 'never';
}

function renderEval() {
  const on = evalVisible() && (!engine.failed || !!live?.cloud);
  $('bmot').setAttribute('aria-pressed', S.exEval);
  $('bmot').hidden = mode === 'practice';
  $('bar').hidden = !on;
  let s = live?.lines[0];
  if (mode === 'practice' && live?.fen !== curFen() && !live?.prev) s = null;
  if (mode !== 'practice' && live?.fen !== curFen()) s = null;
  const w = winPct(s);
  $('barfill').style.setProperty('--w', ((orientation === 'white' ? w : 100 - w) / 100).toFixed(3));
  $('bar').dataset.o = orientation;
  $('barnum').textContent = s ? fmtScore(s).replace(/^[+\u2212]/, '') : '';
  $('barnum').className = s && (s.mate != null ? s.mate > 0 : s.cp >= 0) ? 'w' : 'b';
  $('bar').setAttribute('aria-label', s ? 'Valutazione ' + fmtScore(s) : 'Valutazione');

  const box = $('lines');
  const showLines = on && (mode !== 'practice' || (S.prEval === 'always' && S.prArrow === 'always'));
  box.hidden = !showLines;
  if (!showLines) return;
  const fen = curFen();
  if (live?.fen !== fen) { box.html = `<div class="ev"><b>–</b><span>${over() ? 'Partita finita' : 'Stockfish 19 sta valutando…'}</span></div>${over() ? '' : '<div class="ln"><b>…</b></div>'.repeat(3)}`; return; }
  box.html = `<div class="ev"><b>${fmtScore(live.lines[0])}</b><span>${live.cloud ? 'Analisi cloud di Lichess' : 'Stockfish 19'}<br>Profondità ${live.depth}</span></div>`
    + live.lines.map((l) => `<div class="ln"><b>${fmtScore(l)}</b><span>${pvSan(fen, l.pv, 8).map((m, i) => `<button data-pv="${i}">${fig(m.san)}</button>`).join(' ')}</span></div>`).join('');
}

const sevClass = (m) => (m.sev == null ? '' : 'l' + m.sev);
const sevMark = (m) => ['', '?!', '?', '??'][m.sev || 0];
const verdict = (m) => (m.missed ? 'Occasione mancata' : m.sev === 3 ? 'Errore grave' : m.sev === 2 ? 'Errore' : m.sev === 1 ? 'Imprecisione' : m.loss > 0 ? 'Buona' : 'Ottima');
// "Potevi restare a +3,5, sei a +0,8"
const evalLine = (m) => (m.loss
  ? `Potevi restare a <b class="num2">${own(m.before)}</b>, sei sceso a <b class="num2">${own(m.after)}</b>.${m.broke ? ` Il limite era <b class="num2">${num1(m.limit)}</b>.` : ''}`
  : `Valutazione <b class="num2">${own(m.after)}</b>.`);

function renderMoves() {
  const first = +G.startFen.split(' ')[5] || 1;
  const show = mode === 'report' || (mode === 'practice' && S.prEval !== 'never');
  const cells = G.moves.map((m, i) => {
    const cls = [i + 1 === G.ply ? 'on' : '', show ? sevClass(m) : '', P && i >= P.from ? 'live' : '', inVar() && i >= varBase() ? 'var' : ''].join(' ');
    return `<button class="${cls}" data-ply="${i + 1}" ${mode === 'practice' ? 'disabled' : ''}>${fig(m.san)}${show ? sevMark(m) : ''}</button>`;
  });
  if (cells.length && turnOf(G.startFen) === 'black') cells.unshift('<span class="gap">…</span>');
  let h = '';
  for (let i = 0; i < cells.length; i += 2) h += `<div class="mr"><span class="num">${first + i / 2}</span>${cells[i]}${cells[i + 1] || ''}</div>`;
  const box = $('moves');
  box.html = h || '<p class="dim">Muovi i pezzi, scegli una posizione salvata o incolla un FEN o un PGN.</p>';
  const on = box.querySelector('.on');
  if (on) {
    const a = on.getBoundingClientRect(), b = box.getBoundingClientRect();
    box.scrollTop += a.top - b.top - box.clientHeight / 2 + a.height / 2;
    box.scrollLeft += a.left - b.left - box.clientWidth / 2 + a.width / 2;
  }
}

const seg = (key, opts, multi) => `<span class="seg" role="group">${opts.map(([v, l]) => {
  const on = multi ? S[key].includes(v) : S[key] === v;
  return `<button data-set="${key}" data-v='${JSON.stringify(v)}' ${multi ? 'data-multi' : ''} aria-pressed="${on}">${l}</button>`;
}).join('')}</span>`;
const bandOpts = BANDS.map((b) => [b, b === 0 ? '<1000' : b === 2500 ? '2500+' : String(b)]);
const LEVELS = [['Morbida', 1.2, 40], ['Normale', 0.8, 30], ['Severa', 0.5, 20]];
const levelSeg = () => `<span class="seg" role="group">${LEVELS.map(([l, a, b]) => `<button data-level="${a},${b}" aria-pressed="${S.margin === a && S.drop === b}">${l}</button>`).join('')}</span>`;
const NUM = { target: [1, 60, 1], margin: [0.2, 3, 0.1], drop: [5, 100, 5] };
const ruleText = () => `Se parti alla pari non puoi scendere sotto <b>${num1(limitFrom(0, S.margin, S.drop))}</b>. Se arrivi a +4,0 non puoi scendere sotto <b>${num1(limitFrom(4, S.margin, S.drop))}</b>.`;
const stepper = (key, label) => { const [a, b, st] = NUM[key]; return `<span class="step"><button data-step="${key},${-st}" aria-label="Diminuisci">−</button><input type="number" inputmode="decimal" data-num="${key}" min="${a}" max="${b}" step="${st}" value="${S[key]}" aria-label="${label}"><button data-step="${key},${st}" aria-label="Aumenta">+</button></span>`; };
const sources = () => [['lichess', 'Mosse Lichess'], ['masters', 'Mosse dei maestri'], ...(S.player ? [['player', S.player]] : []), ['engine', 'Stockfish']];
const pick = (key, opts, label) => `<select data-sel="${key}" aria-label="${esc(label)}">${opts.map(([v, l]) => `<option value="${v}" ${S[key] === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
const plyNum = (ply) => { const k = ply - 1 + (turnOf(G.startFen) === 'white' ? 0 : 1); return (+G.startFen.split(' ')[5] || 1) + Math.floor(k / 2) + (k % 2 ? '...' : '.'); };
let favDraft = false; // l'utente ha scritto un nome suo nel campo Salva

function dots(list) {
  return list.slice(-8).map((r) => `<i class="dot ${r.ok ? 'ok' : 'ko'}" title="${new Date(r.t).toLocaleDateString('it-IT')}: ${r.ok ? 'superata' : 'non superata'}"></i>`).join('');
}

function renderSide() {
  renderLeft();
  renderPrac();
}

function renderLeft() {
  const el = $('left');
  const focus = document.activeElement?.dataset?.num;
  if (mode === 'explore') {
    const rs = resFor(curFen(), myColor);
    const draft = favDraft && $('favname')?.value;
    const auto = titleText() === 'Posizione iniziale' ? '' : titleText();
    el.html = `
    <section class="card">
      <h2>Sfida da questa posizione</h2>
      <div class="row"><label>Giochi con</label><span class="seg"><button data-color="white" aria-pressed="${myColor === 'white'}">Bianco</button><button data-color="black" aria-pressed="${myColor === 'black'}">Nero</button></span></div>
      <div class="row"><label>Mosse</label>${stepper('target', 'Numero di mosse')}</div>
      <div class="row wrap"><label>Avversario</label>${pick('source', sources(), 'Avversario')}${S.source === 'lichess' ? seg('ratings', bandOpts, true) : ''}</div>
      <div class="row wrap"><label>Soglia</label>${levelSeg()}</div>
      <p class="hint">${ruleText()}</p>
      <button class="btn big" data-act="start">Inizia la sfida</button>
      ${rs.length ? `<p class="hint">${dots(rs)} ${rs.filter((r) => r.ok).length} superate su ${rs.length}</p>` : ''}
    </section>
    <section class="card">
      <h2>Posizioni salvate</h2>
      <ul class="favs">${favs.map((f) => {
        const r = results.filter((x) => x.k === f.key && x.color === f.color);
        return `<li><button class="fav" data-fav="${esc(f.id)}"><i class="pc ${f.color}" title="${sideName(f.color)}"></i><span>${esc(f.name)}</span>${dots(r.slice(-5))}</button><button class="x" data-delfav="${esc(f.id)}" aria-label="Elimina ${esc(f.name)}">×</button></li>`;
      }).join('')}</ul>
      <form id="savefav"><input id="favname" maxlength="60" placeholder="Nome" aria-label="Nome della posizione" value="${esc(draft || auto)}"><button class="btn">Salva</button></form>
    </section>`;
  } else if (mode === 'practice') {
    el.html = `
    <section class="card"><h2>Sfida in corso</h2>
      <div class="row"><label>Mosse</label>${stepper('target', 'Numero di mosse')}</div>
      <div class="row"><label>Avversario</label>${pick('source', sources(), 'Avversario')}</div>
    </section>
    <section class="card"><h2>Cosa mostrare</h2>
      ${[['prMasters', 'Maestri'], ['prLichess', 'Lichess'], ...(S.player ? [['prPlayer', S.player]] : []), ['prEval', 'Valutazione'], ['prArrow', 'Mossa migliore']].map(([k, l]) => `<div class="row"><label>${esc(l)}</label>${pick(k, [['always', 'Sempre'], ['after', 'Dopo'], ['never', 'Mai']], l)}</div>`).join('')}
    </section>`;
  } else {
    const mine = P.main.map((m, i) => ({ ...m, ply: i + 1 })).filter((m) => m.by === 'me');
    el.html = `<section class="card minecard"><h2>Le tue mosse</h2><ol class="rep">${mine.map((m) => `<li><button data-review="${m.ply}" class="${m.ply === P.review ? 'on' : ''}"><span class="n">${plyNum(m.ply)}</span><b>${fig(m.san)}</b><span class="dim">${m.best && m.best.uci !== m.uci && m.loss ? 'meglio ' + fig(m.best.san) : ''}</span><span class="r t-${sevClass(m)}">${m.loss == null ? '–' : m.loss ? '\u2212' + plain(m.loss) : 'ok'}</span></button></li>`).join('')}</ol>
    <p class="hint"><a href="https://lichess.org/analysis/standard/${encodeURI(curFen()).replace(/%20/g, '_')}?color=${P.color}" target="_blank" rel="noopener">Apri questa posizione su Lichess</a></p></section>`;
  }
  if (focus) el.querySelector(`[data-num="${focus}"]`)?.focus();
}

function renderPrac() {
  const el = $('prac');
  if (mode === 'explore') { el.html = ''; return; }
  if (mode === 'report') return renderReport(el);
  const p = P;
  const l = p.last;
  const showEval = S.prEval !== 'never';
  const st = p.st;
  const a = st.last?.retried ? st.last.b : st.last?.a;
  const left = st.last ? Math.max(0, Math.min(100, (100 * (a - st.limit)) / Math.max(0.1, st.peak - st.limit))) : 100;
  const mine = G.moves.filter((x) => x.by === 'me');
  el.html = `
    <div class="pbox">
      <h2 class="turn">${p.done ? 'Calcolo il risultato…' : myTurn() ? 'Tocca a te' : 'Risponde l’avversario…'}</h2>
      <div class="steps" style="--n:${p.target}">${Array.from({ length: p.target }, (_, i) => `<i class="${mine[i] ? 'did ' + (showEval ? sevClass(mine[i]) : '') : ''}"></i>`).join('')}</div>
      <p class="meta"><span>Mossa ${Math.min(p.count + (myTurn() ? 1 : 0), p.target)} di ${p.target}</span></p>
      ${showEval ? `<div class="budget"><span style="width:${left}%" class="${left < 25 ? 'out' : ''}"></span></div>
      <p class="meta">${st.last ? `<span>Sei a <b>${num1(a)}</b></span><span>Non scendere sotto <b>${num1(st.limit)}</b></span>` : `<span>Margine: ${plain(p.margin)}, oppure il ${plain(p.drop)}% se il vantaggio \u00e8 grande</span>`}${p.judging ? '<span>\u2026</span>' : ''}</p>
      ${st.breaks.length ? `<p class="t-l3">Limite superato con ${st.breaks.map((m) => fig(m.san)).join(', ')}${S.onError === 'go' ? '. Si riparte da qui' : ''}.</p>` : ''}` : ''}
    </div>
    ${l ? `<div class="pbox"><h2>La tua ultima mossa: ${fig(l.san)}</h2>${feedback(l)}${oppNote()}</div>` : oppNote() && `<div class="pbox">${oppNote()}</div>`}
    <div class="pbox btns"><button class="btn ghost" data-act="hint" ${myTurn() ? '' : 'disabled'}>${hint === 1 ? 'Mostra la mossa' : 'Suggerimento'}</button><button class="btn ghost" data-act="quit">Interrompi</button></div>`;
}

function oppNote() {
  const o = [...G.moves].reverse().find((m) => m.by === 'opp');
  return o ? `<p class="hint">Risposta ${fig(o.san)}: ${esc(o.src)}.</p>` : '';
}

function feedback(m) {
  if (S.prEval === 'never' && mode === 'practice') return '<p class="hint">Valutazione nascosta fino alla fine.</p>';
  if (m.loss === undefined) return '<p class="hint">Sto valutando\u2026</p>';
  const showBest = m.best && m.best.uci !== m.uci && (mode !== 'practice' || S.prArrow !== 'never');
  return `<p><b class="t-${sevClass(m)}">${verdict(m)}.</b> ${evalLine(m)}</p>${m.missed ? `<p class="hint">L\u2019avversario aveva sbagliato e ti aveva concesso ${plain(m.gain)}.</p>` : ''}${showBest ? `<p class="hint">Il motore preferisce ${m.best.line.slice(0, 5).map(fig).join(' ')}</p>` : ''}`;
}

function renderReport(el) {
  const p = P;
  if (p.review) { el.html = reviewHtml(); return; }
  if (p.browse) { el.html = browseHtml(); return; }
  const mine = p.main.map((m, i) => ({ ...m, ply: i + 1 })).filter((m) => m.by === 'me');
  const bad = mine.filter((m) => m.sev >= 2);
  const rated = mine.filter((m) => m.loss != null);
  const first = rated[0]?.before;
  const last = rated[rated.length - 1]?.after;
  const broke = p.st.breaks[0];
  const worst = mine.find((m) => m.broke) || rated.reduce((a, m) => (m.loss > (a?.loss || 0) ? m : a), null);
  const sel = G.moves[G.ply - 1];
  const why = p.passed ? '' : !p.complete ? 'Sfida interrotta.' : p.unrated ? 'Alcune mosse non sono state valutate.'
    : `Con ${fig(broke.san)} sei sceso da ${own(broke.before)} a ${own(broke.after)}: il limite era ${num1(broke.limit)}.${broke.missed ? ' Era un\u2019occasione da sfruttare.' : ''}${p.st.breaks.length > 1 ? ` \u00c8 successo ${p.st.breaks.length} volte.` : ''}`;
  el.html = `
  <div class="pbox verdict ${p.passed ? 'ok' : 'ko'}">
    <h2>${p.passed ? 'Sfida superata' : 'Sfida non superata'}</h2>
    ${why ? `<p>${why}</p>` : ''}
    <dl><div><dt>Valutazione${p.color === 'black' ? ' dal tuo lato' : ''}</dt><dd>${own(first) || '\u2013'} \u2192 ${own(last) || '\u2013'}</dd></div>${rated.length ? `<div><dt>Punto migliore raggiunto</dt><dd>${peakTxt(Math.max(...rated.map((m) => m.b)))}</dd></div>` : ''}</dl>
    ${p.hints || p.retries ? `<p class="hint">${[p.hints && `Suggerimenti usati: ${p.hints}`, p.retries && `mosse ripetute: ${p.retries}`].filter(Boolean).join(', ')}.</p>` : ''}
    ${trend(rated)}
    <p class="hint">Tocca una tua mossa per vedere le alternative:</p>${chips(mine)}
    <div class="btns">${bad.length ? `<button class="btn" data-review="${bad[0].ply}">${bad.length === 1 ? 'Rivedi l\u2019errore' : `Rivedi i ${bad.length} errori`}</button>` : ''}<button class="btn ${bad.length ? 'ghost' : ''}" data-act="again">Rigioca</button>${worst ? `<button class="btn ghost" data-retry="${worst.ply - 1}">Riprova da ${plyNum(worst.ply)}${fig(worst.san)}</button>` : ''}<button class="btn ghost" data-act="leave">Esplora da qui</button></div>
    ${inVar() ? '<button class="btn back" data-act="closeReview">Torna alla sfida</button>' : ''}
  </div>
  ${sel?.by === 'me' ? `<div class="pbox"><h2>${plyNum(G.ply)} ${fig(sel.san)}</h2>${feedback(sel)}</div>` : sel?.src ? oppSel(sel) : ''}`;
}
const oppSel = (m) => `<div class="pbox"><h2>${fig(m.san)}</h2><p class="hint">${esc(m.src)}.</p></div>`;

// Andamento della valutazione dal tuo punto di vista
function trend(rated) {
  if (rated.length < 2) return '';
  const v = rated.flatMap((m) => [m.b, m.a]);
  const lim = rated.flatMap((m) => [m.limit, m.limit]);
  const lo = Math.min(-1, ...v, ...lim) - 0.2;
  const hi = Math.max(1, ...v) + 0.2;
  const W = 300, H = 92;
  const x = (i) => ((i / (v.length - 1)) * W).toFixed(1);
  const y = (q) => (H - ((q - lo) / (hi - lo)) * H).toFixed(1);
  const pts = (q) => q.map((e, i) => x(i) + ',' + y(e)).join(' ');
  return `<figure class="trend"><svg viewBox="0 -5 ${W} ${H + 10}" role="img" aria-label="Valutazione da ${num1(v[0])} a ${num1(v[v.length - 1])}"><line x1="0" x2="${W}" y1="${y(0)}" y2="${y(0)}"/><polyline class="lim" points="${pts(lim)}"/><polyline points="${pts(v)}"/>${rated.map((m, i) => (m.broke ? `<circle cx="${x(i * 2 + 1)}" cy="${y(m.a)}" r="4.5"/>` : '')).join('')}</svg><figcaption><i class="k1"></i>valutazione <i class="k2"></i>limite <i class="k3"></i>parit\u00e0</figcaption></figure>`;
}

function renderAccount() {
  $('acc').textContent = auth.user ? auth.user.name : 'Collega Lichess';
  $('acc').classList.toggle('in', !!auth.user);
}

function render() {
  document.body.dataset.mode = mode;
  document.body.classList.toggle('rv', mode === 'report' && !!P.review);
  renderBoard();
  renderTitle();
  renderEval();
  renderMoves();
  renderSide();
  renderStats();
  renderAccount();
  for (const [id, off] of [['b0', !G.ply], ['b1', !G.ply], ['b2', G.ply >= G.moves.length], ['b3', G.ply >= G.moves.length]]) $(id).disabled = off || mode === 'practice';
  $('quick').hidden = mode !== 'explore';
  if (document.activeElement !== $('fen')) $('fen').value = curFen();
  document.documentElement.style.colorScheme = { chiaro: 'light', scuro: 'dark' }[S.theme] || '';
}

function update() {
  saveLine();
  render();
  loadStats();
  analyzeExplore();
}

function go(ply) {
  if (mode === 'practice') return;
  stopPlay();
  // Scorrendo la partita finita, al posto del resoconto si vede la posizione con le analisi
  if (mode === 'report' && !inVar()) { P.review = null; browse(); }
  G.ply = Math.max(0, Math.min(G.moves.length, ply));
  update();
}

// ---------- impostazioni e account ----------
const VIS = [['always', 'Sempre'], ['after', 'Dopo la mossa'], ['never', 'Mai']];
const YN = [[true, 'S\u00ec'], [false, 'No']];
function renderSettings() {
  const r = (l, c, note) => `<div class="row wrap"><label>${l}</label>${c}${note ? `<p class="hint">${note}</p>` : ''}</div>`;
  $('settings').querySelector('.body').html = `
  <h3>Durante la sfida mostra</h3>
  ${r('Mosse dei maestri', seg('prMasters', VIS))}${r('Mosse Lichess', seg('prLichess', VIS))}${r('Mosse del giocatore scelto', seg('prPlayer', VIS))}${r('Valutazione', seg('prEval', VIS))}${r('Mossa migliore', seg('prArrow', VIS), '\u00abDopo la mossa\u00bb mostra i dati della posizione in cui hai appena giocato, non di quella attuale.')}
  <h3>Mentre esplori mostra</h3>
  ${r('Mosse dei maestri', seg('exMasters', YN))}${r('Mosse Lichess', seg('exLichess', YN))}${r('Mosse del giocatore scelto', seg('exPlayer', YN))}${r('Valutazione', seg('exEval', YN))}${r('Freccia della mossa migliore', seg('exArrow', YN))}${r('Mosse per tabella', seg('rows', [[3, '3'], [5, '5'], [10, '10']]))}
  <h3>Database e avversario</h3>
  ${r('Elo su Lichess', seg('ratings', bandOpts, true), auth.user?.blitz ? `Il tuo blitz \u00e8 ${auth.user.blitz}. Ogni fascia parte dal numero indicato.` : 'Ogni fascia parte dal numero indicato.')}
  ${r('Cadenza', seg('speeds', Object.entries(SPEEDS), true))}
  ${r('L\u2019avversario gioca', seg('source', sources().map(([v, l]) => [v, esc(l)])), 'Se nella tua fascia non c\u2019\u00e8 nessuna partita cerca in tutte le fasce, poi tra i maestri. Stockfish entra solo dopo, e non sceglie sempre la mossa migliore.')}
  ${r('Scelta della mossa', seg('variety', [['freq', 'Frequenza reale'], ['top5', 'Tra le prime 5'], ['top1', 'La pi\u00f9 giocata']]))}
  <h3>Giocatore specifico</h3>
  ${r('Username Lichess', S.player ? `<b>${esc(S.player)}</b>` : '<span class="dim">nessuno</span>', 'Si sceglie dalla scheda Giocatore, sopra le tabelle.')}
  ${r('Partite giocate con', seg('playerColor', [['auto', 'Chi muove'], ['white', 'Bianco'], ['black', 'Nero']]), '«Chi muove» mostra sempre le mosse fatte da lui.')}
  ${r('Cadenze', seg('playerSpeeds', [['all', 'Tutte'], ['same', 'Quelle scelte sopra']]))}
  <h3>Regole della sfida</h3>
  ${r('Mosse da giocare', stepper('target', 'Mosse da giocare'), 'Da 1 a 60.')}
  ${r('Soglia', levelSeg())}
  ${r('Margine fisso, in pedoni', stepper('margin', 'Margine fisso'), 'Quanto puoi scendere sotto il punto migliore che hai raggiunto.')}
  ${r('Se il vantaggio \u00e8 grande, quanto puoi perderne, %', stepper('drop', 'Percentuale di vantaggio'), ruleText() + ' Vale il pi\u00f9 largo dei due margini, e oltre +6 le differenze non contano. Se \u00e8 il motore a cambiare idea, senza una tua colpa, il limite si sposta con lui.')}
  ${r('Se superi il limite', seg('onError', [['go', 'Si continua'], ['stop', 'Finisce subito'], ['retry', 'Riprovi la mossa']]), 'La sfida risulta comunque non superata.')}
  ${r('Analisi del motore', seg('effort', [[600, 'Rapida'], [1200, 'Normale'], [3000, 'Profonda']]))}
  <h3>Aspetto</h3>
  ${r('Tema', seg('theme', [['auto', 'Come il dispositivo'], ['chiaro', 'Chiaro'], ['scuro', 'Scuro']]))}
  ${r('Scacchiera', seg('board', [['legno', 'Legno'], ['verde', 'Verde'], ['blu', 'Blu']]))}`;
}

function renderAccountDialog(msg = '') {
  const b = $('account').querySelector('.body');
  b.innerHTML = auth.user
    ? `<p>Sei collegato come <b>${esc(auth.user.name)}</b>${auth.user.blitz ? `: blitz ${auth.user.blitz}, rapid ${auth.user.rapid ?? '\u2013'}` : ''}.</p><button class="btn ghost" data-act="logout">Scollega</button>`
    : `<p>Lichess mostra le partite dei giocatori comuni solo a chi \u00e8 collegato. L\u2019app non chiede nessun permesso sul tuo account: non pu\u00f2 giocare, scrivere o cambiare nulla.</p>
       ${canOAuth ? '<button class="btn big" data-act="login">Accedi con Lichess</button>' : ''}
       <details ${canOAuth ? '' : 'open'}><summary>Usa un token</summary><p class="hint"><a href="https://lichess.org/account/oauth/token/create?description=Palestra+aperture" target="_blank" rel="noopener">Crea un token su Lichess</a> senza selezionare permessi, poi incollalo qui. Resta solo in questo browser.</p>
       <form id="tokform"><input id="tok" type="password" autocomplete="off" placeholder="lip_..." aria-label="Token Lichess"><button class="btn">Collega</button></form></details>`;
  if (msg) b.insertAdjacentHTML('beforeend', `<p class="err">${esc(msg)}</p>`);
}

function onLogged(user) {
  if (S.ratingsAuto && user.blitz) {
    let i = BANDS.findLastIndex((b) => b <= user.blitz);
    const hi = BANDS[i + 1];
    const j = hi && user.blitz - BANDS[i] > (hi - BANDS[i]) / 2 ? i + 1 : Math.max(0, i - 1);
    S.ratings = [...new Set([BANDS[i], BANDS[j]])].sort((a, b) => a - b);
    saveSettings();
  }
  toast(`Collegato come ${user.name}.`);
  update();
}

let toastT;
function toast(t) {
  $('toast').textContent = t;
  $('toast').classList.add('on');
  clearTimeout(toastT);
  toastT = setTimeout(() => $('toast').classList.remove('on'), 4200);
}

function changed(key) {
  saveSettings();
  if ($('settings').open) renderSettings();
  if (mode === 'practice' && P && !P.done) {
    P.target = Math.max(S.target, P.count + 1);
    P.margin = S.margin;
    P.drop = S.drop;
    recount(P);
  }
  if (mode === 'practice') { renderStats(); renderSide(); renderMoves(); renderEval(); renderBoard(); loadStats(); return; }
  render();
  if (/^ex|effort/.test(key)) analyzeExplore();
  loadStats();
}

function loadText(t) {
  t = t.trim();
  if (!t) return;
  if (mode === 'practice') return toast('Prima interrompi la sfida.');
  mode = 'explore';
  P = null;
  if ((t.split(/\s/)[0].match(/\//g) || []).length === 7) {
    const p = t.split(/\s+/);
    const fen = [p[0], p[1] || 'w', p[2] || '-', p[3] || '-', p[4] || '0', p[5] || '1'].join(' ');
    const v = validateFen(fen);
    if (!v.ok) return toast('FEN non valido.');
    let ok = true;
    try { new Chess(fen); } catch { ok = false; }
    if (!ok) return toast('FEN non valido.');
    setLine(fen, []);
    opening = null;
    myColor = orientation = turnOf(fen);
  } else {
    const c = new Chess();
    try { c.loadPgn(t); } catch { return toast('Non riesco a leggere queste mosse: servono in notazione inglese (N, B, R, Q, K).'); }
    const h = c.history({ verbose: true });
    if (!h.length) return toast('Nessuna mossa trovata.');
    setLine(h[0].before, h.map((m) => m.san));
    opening = null;
  }
  update();
}

const ACT = {
  settings() { renderSettings(); $('settings').showModal(); },
  account() { renderAccountDialog(); $('account').showModal(); },
  login() { saveLine(); auth.login(); },
  async logout() { await auth.logout(); $('account').close(); update(); },
  reload: () => loadStats(),
  start: startChallenge,
  quit() { P.done ? 0 : finish(P); },
  hint() {
    if (!P.parentRes) return toast('Un attimo, il motore sta ancora pensando.');
    hint = Math.min(2, hint + 1);
    if (hint === 1) P.hints++;
    renderBoard();
    renderSide();
  },
  again: () => retryFrom(P.from),
  closeReview,
  backLine() { backToGame(varBase()); update(); },
  backReview() { backToGame(tabBase()); update(); },
  why() { P.why = true; backToGame(tabBase()); update(); bringUp('.two'); },
  alts() { P.why = false; backToGame(tabBase()); update(); bringUp('.two'); },
  engine() { S.exEval = !S.exEval; changed('exEval'); toast(S.exEval ? 'Motore acceso.' : 'Motore spento.'); },
  leave: () => leaveReport(),
  reset() { if (mode === 'practice') return toast('Prima interrompi la sfida.'); mode = 'explore'; P = null; setLine(START, []); opening = null; myColor = orientation = 'white'; update(); },
  flip() { orientation = other(orientation); if (mode === 'explore') { myColor = orientation; saveLine(); renderSide(); } renderBoard(); renderEval(); },
  first: () => go(0), prev: () => go(G.ply - 1), next: () => go(G.ply + 1), last: () => go(G.moves.length),
};

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-act],[data-set],[data-level],[data-color],[data-fav],[data-delfav],[data-ply],[data-san],[data-pv],[data-retry],[data-close],[data-tab],[data-player],[data-step],[data-review],[data-play],[data-line]');
  if (!t) return;
  const d = t.dataset;
  if ('close' in d) t.closest('dialog').close();
  else if (d.tab) { S.tab = d.tab; saveSettings(); renderStats(); loadStats(); if (d.tab === 'player' && !S.player) $('plname').focus(); }
  else if ('player' in d) setPlayer(d.player);
  else if (d.step) { const [k, x] = d.step.split(','); setNum(k, S[k] + +x); }
  else if (d.act) ACT[d.act]();
  else if (d.set) {
    const v = JSON.parse(d.v);
    if ('multi' in d) {
      const has = S[d.set].includes(v);
      if (has && S[d.set].length === 1) return;
      S[d.set] = has ? S[d.set].filter((x) => x !== v) : [...S[d.set], v];
      if (d.set === 'ratings') { S.ratings.sort((a, b) => a - b); S.ratingsAuto = false; }
    } else S[d.set] = v;
    changed(d.set);
  } else if (d.level) { [S.margin, S.drop] = d.level.split(',').map(Number); changed('level'); }
  else if (d.color) { myColor = orientation = d.color; saveLine(); render(); }
  else if (d.fav) {
    const f = favs.find((x) => x.id === d.fav);
    setLine(f.fen, f.moves);
    opening = null;
    myColor = orientation = f.color;
    window.scrollTo({ top: 0, behavior: 'smooth' });
    update();
  } else if (d.delfav) { favs = favs.filter((x) => x.id !== d.delfav); store.set('favs', favs); renderSide(); }
  else if (d.ply) {
    go(+d.ply);
  } else if (d.review) openReview(+d.review, d.why ? true : t.closest('.rvtop') ? P.why : false);
  else if (d.play) showLine(lineOf(d.play), 0, true);
  else if (d.line) showLine(lineOf(d.line), +d.k);
  else if (d.retry) retryFrom(+d.retry);
  else if (d.san) playSan(d.san);
  else if (d.pv && mode !== 'practice') {
    const l = [...$('lines').querySelectorAll('.ln')].indexOf(t.closest('.ln'));
    for (const m of pvSan(curFen(), live.lines[l].pv, +d.pv + 1)) pushMove(m);
    update();
  }
});

function playSan(san) {
  const m = tryMove(curFen(), san);
  if (!m) return;
  if (mode === 'practice') return myTurn() && userMove(m);
  if (G.moves[G.ply]?.san === m.san) return go(G.ply + 1);
  pushMove(m);
  update();
}

document.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (e.target.id === 'load') loadText($('paste').value);
  if (e.target.id === 'fenform') { $('fen').blur(); loadText($('fen').value); }
  if (e.target.id === 'plform') setPlayer($('plname').value);
  if (e.target.id === 'savefav') {
    const name = $('favname').value.trim() || titleText();
    favDraft = false;
    favs = [...favs, withKey({ id: 'f' + Date.now(), name, color: myColor, fen: G.startFen === START ? null : G.startFen, moves: G.moves.slice(0, G.ply).map((m) => m.san) })];
    store.set('favs', favs);
    renderSide();
    toast('Posizione salvata.');
  }
  if (e.target.id === 'tokform') {
    const r = await auth.useToken($('tok').value.trim());
    if (r.error) return renderAccountDialog(r.error);
    $('account').close();
    onLogged(r.user);
  }
});
function setNum(k, v) {
  $('left')._h = $('settings').querySelector('.body')._h = null; // il campo torna al valore valido
  const [a, b] = NUM[k];
  v = Math.round((Number.isFinite(v) ? v : DEFAULTS[k]) * 10) / 10;
  if (k === 'target') v = Math.round(v);
  S[k] = Math.max(a, Math.min(b, v));
  if (k === 'target' && mode === 'practice' && P) S[k] = Math.max(S[k], P.count + 1);
  changed(k);
}
document.addEventListener('change', (e) => {
  const d = e.target.dataset || {};
  if (d.num) setNum(d.num, parseFloat(e.target.value.replace(',', '.')));
  if (d.sel) { S[d.sel] = e.target.value; changed(d.sel); }
});
let sugT;
document.addEventListener('input', (e) => {
  if (e.target.id === 'favname') favDraft = true;
  if (e.target.id !== 'plname') return;
  clearTimeout(sugT);
  const v = e.target.value.trim();
  if (v.length >= 3) sugT = setTimeout(async () => { const l = await suggestPlayers(v); $('pllist').replaceChildren(...l.map((n) => new Option(n))); }, 250);
});
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input,textarea,select') || document.querySelector('dialog[open]')) return;
  if (e.key === 'Enter' && e.target.dataset?.san) return playSan(e.target.dataset.san);
  const f = { ArrowLeft: 'prev', ArrowRight: 'next', Home: 'first', End: 'last', f: 'flip' }[e.key];
  if (f) { e.preventDefault(); ACT[f](); }
});
// passando su una mossa della tabella, la freccia sulla scacchiera
const hov = (e) => {
  const tr = e.target.closest?.('#stats tr[data-san]');
  if (!tr) return;
  const u = normUci(curFen(), tr.dataset.uci);
  cg.setAutoShapes(e.type === 'mouseover' ? [{ orig: u.slice(0, 2), dest: u.slice(2, 4), brush: 'blue' }] : shapes(curFen()));
};
$('stats').addEventListener('mouseover', hov);
$('stats').addEventListener('mouseout', hov);
for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', (e) => e.target === d && d.close());

// ---------- avvio ----------
function withKey(f) {
  let fen = f.fen || START;
  for (const s of f.moves) fen = tryMove(fen, s)?.fen || fen;
  return { ...f, key: posKey(fen) };
}
favs = favs.map(withKey);
const last = store.get('last', null);
if (last) { setLine(last.startFen, last.moves, last.ply); orientation = last.orientation; myColor = last.myColor; }
else setLine(favs[0]?.fen, favs[0]?.moves || []);
update();
auth.finish().then((r) => {
  if (r?.error) toast(r.error);
  if (r?.user) onLogged(r.user);
});
