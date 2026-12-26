# Palestra aperture

App web per allenarsi sulle aperture di scacchi partendo da una posizione scelta: statistiche di Lichess e dei maestri, valutazione di Stockfish e sfide di N mosse.

`index.html` è l'app completa. I sorgenti sono in `src/`. Per ricostruirla: `npm i`, copiare in questa cartella `stockfish-19-lite-single.js` e `.wasm` dal pacchetto npm `stockfish` 19.0.2, poi `node src/build.mjs`.

Licenza: GPL-3.0. Include Stockfish.js 19 e Chessground (GPL-3.0) e chess.js (BSD-2-Clause). Dati: Lichess.
