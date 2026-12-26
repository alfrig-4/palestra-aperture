const PRE = 'aperture.';
export const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem(PRE + k);
      return v == null ? d : JSON.parse(v);
    } catch { return d; }
  },
  set(k, v) { try { localStorage.setItem(PRE + k, JSON.stringify(v)); } catch { /* memoria non disponibile */ } },
  del(k) { try { localStorage.removeItem(PRE + k); } catch { /* idem */ } },
};

export const BANDS = [0, 1000, 1200, 1400, 1600, 1800, 2000, 2200, 2500];

export const DEFAULTS = {
  // database Lichess (vale per la tabella e per l'avversario)
  ratings: [1800, 2000], ratingsAuto: true, speeds: ['blitz', 'rapid'],
  rows: 5,
  // avversario
  source: 'lichess', variety: 'freq',
  // sfida
  target: 10, perMove: 2, maxSingle: 10, onError: 'go', effort: 1200,
  // cosa mostrare mentre esplori
  exLichess: true, exMasters: true, exPlayer: true, exEval: true, exArrow: false,
  // cosa mostrare durante la sfida: always | after | never
  prLichess: 'after', prMasters: 'after', prPlayer: 'after', prEval: 'after', prArrow: 'after',
  // giocatore specifico
  player: '', playerInfo: '', playerColor: 'auto', playerSpeeds: 'all', players: [],
  tab: 'all', theme: 'auto', board: 'legno',
};

export const PRESETS = [
  ['Trompowsky', 'white', 'd4 Nf6 Bg5'],
  ['Trompowsky, 2...Ne4', 'white', 'd4 Nf6 Bg5 Ne4 Bf4'],
  ['Gambetto di Donna rifiutato', 'white', 'd4 d5 c4 e6'],
  ['Slava', 'white', 'd4 d5 c4 c6'],
  ['Nimzo-Indiana', 'white', 'd4 Nf6 c4 e6 Nc3 Bb4'],
  ['Siciliana Najdorf', 'black', 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6'],
  ['Est-Indiana', 'black', 'd4 Nf6 c4 g6 Nc3 Bg7 e4 d6'],
].map(([name, color, moves], i) => ({ id: 'p' + i, name, color, moves: moves.split(' '), fen: null }));
