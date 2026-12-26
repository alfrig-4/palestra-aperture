// Stockfish in un Web Worker, con una coda: una sola analisi alla volta.
// Tutti i punteggi escono dal punto di vista del Bianco.

export const winPct = (s) => {
  if (!s) return 50;
  if (s.mate != null) return s.mate > 0 ? 100 : 0;
  const cp = Math.max(-1000, Math.min(1000, s.cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
};

export const fmtScore = (s) => {
  if (!s) return '';
  if (s.mate != null) return (s.mate > 0 ? '#' : '#-') + Math.abs(s.mate);
  const v = s.cp / 100;
  return (v > 0 ? '+' : v < 0 ? '\u2212' : '') + Math.abs(v).toFixed(1).replace('.', ',');
};

function b64ToBlob(b64, type) {
  const bin = atob(b64.trim());
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new Blob([u], { type });
}

export class Engine {
  constructor() {
    this.queue = [];
    this.job = null;
    this.ready = false;
    this.failed = false;
    this.start();
  }

  start() {
    try {
      // Il wasm viaggia dentro il worker: cosi' funziona ovunque, anche aprendo il file dal disco.
      const wasm = document.getElementById('sf-wasm').textContent.trim();
      const pre = `{const b=atob("${wasm}"),u=new Uint8Array(b.length);for(let i=0;i<b.length;i++)u[i]=b.charCodeAt(i);self.fetch=()=>Promise.resolve(new Response(u,{headers:{'content-type':'application/wasm','content-length':u.length}}))}\n`;
      const src = new Blob([pre, b64ToBlob(document.getElementById('sf-js').textContent, 'text/javascript')], { type: 'text/javascript' });
      this.w = new Worker(URL.createObjectURL(src) + '#engine.wasm');
      this.w.onmessage = (e) => this.line(String(e.data));
      this.w.onerror = () => this.fail();
      this.send('uci');
    } catch (e) {
      this.fail();
    }
  }

  // Un telefono puo' sospendere il motore: se non risponde piu', si riparte da capo
  restart(j) {
    if (this.job !== j) return;
    this.w.terminate();
    this.job = null;
    this.ready = false;
    if (j.cancelled || j.again) j.resolve(null);
    else this.queue.unshift({ ...j, lines: [], again: true });
    this.start();
  }

  fail() {
    clearTimeout(this.dog);
    this.failed = true;
    for (const j of [this.job, ...this.queue]) j?.resolve(null);
    this.job = null;
    this.queue = [];
    this.onfail?.();
  }

  send(c) { this.w.postMessage(c); }

  line(l) {
    if (l === 'uciok') {
      this.send('setoption name Hash value 32');
      this.send('isready');
    } else if (l === 'readyok') {
      this.ready = true;
      this.next();
    } else if (l.startsWith('info') && this.job && l.includes(' pv ')) {
      this.info(l);
    } else if (l.startsWith('bestmove') && this.job) {
      const j = this.job;
      this.job = null;
      clearTimeout(this.dog);
      const lines = j.lines.filter(Boolean);
      j.resolve(j.cancelled || !lines.length ? null : { lines, depth: lines[0].depth });
      this.next();
    }
  }

  info(l) {
    if (/ (lower|upper)bound/.test(l)) return;
    const g = (re) => l.match(re)?.[1];
    const k = +(g(/ multipv (\d+)/) || 1) - 1;
    const sign = this.job.fen.split(' ')[1] === 'w' ? 1 : -1;
    const cp = g(/ score cp (-?\d+)/);
    const mate = g(/ score mate (-?\d+)/);
    this.job.lines[k] = {
      ...(mate != null ? { mate: +mate * sign } : { cp: +cp * sign }),
      depth: +g(/ depth (\d+)/),
      pv: l.split(' pv ')[1].trim().split(/\s+/),
    };
    if (this.job.onInfo && k === 0) this.job.onInfo(this.job.lines.filter(Boolean));
  }

  // opts: movetime, depth, multipv, searchmoves, onInfo, tag
  analyze(fen, opts = {}) {
    if (this.failed) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.queue.push({ fen, lines: [], resolve, ...opts });
      this.next();
    });
  }

  next() {
    if (!this.ready || this.job || !this.queue.length) return;
    const j = (this.job = this.queue.shift());
    clearTimeout(this.dog);
    this.dog = setTimeout(() => this.restart(j), (j.movetime || 1000) + 6000);
    this.send('setoption name MultiPV value ' + (j.multipv || 1));
    this.send('position fen ' + j.fen);
    this.send(
      'go depth ' + (j.depth || 30) + ' movetime ' + (j.movetime || 1000) +
      (j.searchmoves ? ' searchmoves ' + j.searchmoves.join(' ') : ''),
    );
  }

  cancel(tag) {
    this.queue = this.queue.filter((j) => {
      if (tag && j.tag !== tag) return true;
      j.resolve(null);
      return false;
    });
    if (this.job && (!tag || this.job.tag === tag)) {
      this.job.cancelled = true;
      this.job.onInfo = null;
      this.send('stop');
    }
  }
}
