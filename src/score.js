// Regola della sfida, tutta in pedoni (valutazione del motore) e dal lato di chi gioca.
//
// Si tiene il punto migliore raggiunto (peak). Il limite sta sotto di un margine:
// un valore fisso, oppure una percentuale del vantaggio quando il vantaggio e' grande.
//   margine 0,8 e 30%:  da 0,0 non sotto -0,8;  da +4,0 non sotto +2,8.

export const CAP = 6; // oltre +6 la posizione e' vinta comunque: differenze ignorate

export function pawns(s, sign) {
  const v = s.mate != null ? (s.mate > 0 ? CAP : -CAP) : s.cp / 100;
  return Math.max(-CAP, Math.min(CAP, v * sign));
}

export const slack = (adv, margin, drop) => Math.max(margin, (drop / 100) * adv);
export const limitFrom = (peak, margin, drop) => peak - slack(peak, margin, drop);

// log: le mosse giocate, in ordine, con before (mossa migliore) e after (mossa giocata)
export function assess(log, sign, margin, drop) {
  let peak = null;
  let prev = null;
  const breaks = [];
  let last = null;
  for (const r of log) {
    if (!r.before || !r.after) continue;
    const b = pawns(r.before, sign);
    const a = Math.min(b, pawns(r.after, sign));
    r.loss = b - a < 0.1 ? 0 : b - a; // sotto 0,1 e' rumore del motore
    r.gain = prev == null ? 0 : Math.max(0, b - prev); // regalato dall'avversario
    // Se la valutazione cala tra una mossa e l'altra, e' il motore che ha cambiato idea,
    // non chi gioca: il punto di riferimento cala insieme.
    if (peak == null) peak = b;
    else if (b < prev) peak -= prev - b;
    peak = Math.max(peak, b);
    r.peak = peak;
    r.limit = limitFrom(peak, margin, drop);
    r.broke = r.loss > 0 && a < r.limit - 1e-9;
    const t = slack(b, margin, drop);
    r.sev = r.loss >= 2 * t ? 3 : r.loss >= t || r.broke ? 2 : r.loss >= Math.max(0.3, t / 2) ? 1 : 0;
    r.missed = r.sev >= 2 && r.gain >= 1;
    r.b = b;
    r.a = a;
    if (r.broke) breaks.push(r);
    if (r.broke && !r.retried) peak = a; // da qui si riparte
    prev = r.retried ? b : a;
    last = r;
  }
  return { breaks, last, peak, limit: peak == null ? null : limitFrom(peak, margin, drop) };
}
