// ============================================================================
//  analise.js — o miolo da nota. Matematica pura sobre Float32Array.
//  Nada de DOM, nada de rede. Da pra testar sozinho.
//
//  A nota tem TRES pedacos, que sao os tres que o doutor Gabriel pediu:
//    TEMPO      — ele entrou junto e durou o mesmo tanto?
//    COMPASSO   — as palavras cairam nos mesmos lugares dentro da fala?
//    ENTONACAO  — a voz subiu e desceu no mesmo desenho?
// ============================================================================
'use strict';

// 🪤 Tudo dentro de uma funcao: sem isso o `const A` daqui briga com o
//    `const A = window.Analise` do app.js, que roda no MESMO escopo global,
//    e a pagina morre com "Identifier 'A' has already been declared".
(function () {

const A = {};

A.TAXA   = 16000;   // tudo e reamostrado pra 16 kHz mono
A.JANELA = 1024;    // 64 ms por quadro de analise
A.PASSO  = 256;     // 16 ms de avanco  -> 62,5 quadros por segundo
A.F0MIN  = 70;      // Hz
A.F0MAX  = 400;     // Hz
A.CLAREZA = 0.62;   // abaixo disso o quadro e considerado MUDO (sem altura definida)

// ---------------------------------------------------------------- reamostrar
A.mono16k = async function (audioBuffer) {
  const n = Math.max(1, Math.ceil(audioBuffer.duration * A.TAXA));
  const off = new OfflineAudioContext(1, n, A.TAXA);
  const src = off.createBufferSource();
  src.buffer = audioBuffer;
  src.connect(off.destination);
  src.start();
  const saida = await off.startRendering();
  return saida.getChannelData(0);
};

// Recorta um pedaco (em segundos) de um Float32Array ja a 16 kHz.
A.recortar = function (x, t0, t1) {
  const i0 = Math.max(0, Math.floor(t0 * A.TAXA));
  const i1 = Math.min(x.length, Math.ceil(t1 * A.TAXA));
  return x.subarray(i0, Math.max(i0, i1));
};

// ------------------------------------------------- altura (f0) de UM quadro
// Diferenca quadratica normalizada (a ideia do McLeod). Devolve {f0, clareza}.
A.alturaQuadro = function (x, ini) {
  const W = A.JANELA;
  if (ini + W > x.length) return { f0: 0, clareza: 0 };
  const tauMin = Math.floor(A.TAXA / A.F0MAX);   // 40
  const tauMax = Math.floor(A.TAXA / A.F0MIN);   // 228

  let melhorTau = -1, melhorVal = 0;
  let anterior = 0, subindo = false;

  for (let tau = tauMin; tau <= tauMax; tau++) {
    const lim = W - tau;
    let ac = 0, ea = 0, eb = 0;
    for (let j = 0; j < lim; j++) {
      const a = x[ini + j], b = x[ini + j + tau];
      ac += a * b; ea += a * a; eb += b * b;
    }
    const den = ea + eb;
    const v = den > 1e-12 ? (2 * ac) / den : 0;

    // primeiro maximo local que valha a pena, nao o maior global:
    // o maior global costuma ser a oitava errada
    if (v > anterior) subindo = true;
    else if (subindo) {
      if (anterior > melhorVal) { melhorVal = anterior; melhorTau = tau - 1; }
      subindo = false;
      if (melhorVal > 0.92) break;   // ja esta bom demais, para por aqui
    }
    anterior = v;
  }
  if (melhorTau < 0 || melhorVal < A.CLAREZA) return { f0: 0, clareza: melhorVal };

  // interpolacao parabolica no pico, pra nao ficar preso ao passo inteiro
  const f = (tau) => {
    const lim = W - tau;
    if (lim <= 0) return 0;
    let ac = 0, ea = 0, eb = 0;
    for (let j = 0; j < lim; j++) {
      const a = x[ini + j], b = x[ini + j + tau];
      ac += a * b; ea += a * a; eb += b * b;
    }
    const den = ea + eb;
    return den > 1e-12 ? (2 * ac) / den : 0;
  };
  const y0 = f(melhorTau - 1), y1 = melhorVal, y2 = f(melhorTau + 1);
  const den2 = (y0 - 2 * y1 + y2);
  const desloc = den2 !== 0 ? (0.5 * (y0 - y2)) / den2 : 0;
  const tau = melhorTau + Math.max(-1, Math.min(1, desloc));
  return { f0: A.TAXA / tau, clareza: melhorVal };
};

// --------------------------------------------- curva da fala inteira (quadros)
// Devolve { quadros: [{t, f0, st, en, voz}], duracao, inicioFala, fimFala }
A.curva = function (x) {
  const quadros = [];
  let maxEn = 1e-9;

  for (let ini = 0; ini + A.JANELA <= x.length; ini += A.PASSO) {
    let soma = 0;
    for (let j = 0; j < A.JANELA; j++) { const v = x[ini + j]; soma += v * v; }
    const rms = Math.sqrt(soma / A.JANELA);
    if (rms > maxEn) maxEn = rms;
    const al = A.alturaQuadro(x, ini);
    quadros.push({ t: ini / A.TAXA, f0: al.f0, rms: rms, st: 0, en: 0, voz: al.f0 > 0 });
  }

  // energia normalizada em dB relativo ao pico da propria fala:
  // assim um take mais baixo ou mais alto nao e punido pelo volume, so pelo DESENHO
  const piso = -42;
  for (const q of quadros) {
    const db = 20 * Math.log10(Math.max(q.rms, 1e-9) / maxEn);
    q.en = Math.max(0, Math.min(1, (db - piso) / (0 - piso)));
  }

  // altura em SEMITONS em volta da mediana da propria fala:
  // tira a diferenca de tom geral e deixa so o desenho da entonacao
  const vozes = quadros.filter((q) => q.voz).map((q) => q.f0).sort((a, b) => a - b);
  const mediana = vozes.length ? vozes[Math.floor(vozes.length / 2)] : 0;
  for (const q of quadros) q.st = (q.voz && mediana > 0) ? 12 * Math.log2(q.f0 / mediana) : 0;

  // 🔑 a altura pula de oitava de vez em quando; uma mediana de 5 limpa isso
  const brutos = quadros.map((q) => q.st);
  for (let i = 0; i < quadros.length; i++) {
    if (!quadros[i].voz) continue;
    const jan = [];
    for (let k = i - 2; k <= i + 2; k++) if (k >= 0 && k < quadros.length && quadros[k].voz) jan.push(brutos[k]);
    jan.sort((a, b) => a - b);
    quadros[i].st = jan[Math.floor(jan.length / 2)];
  }

  // onde a fala comeca e acaba de verdade (25 dB abaixo do pico ja e silencio)
  const limiar = 0.28;
  let i0 = 0, i1 = quadros.length - 1;
  while (i0 < quadros.length && quadros[i0].en < limiar) i0++;
  while (i1 > i0 && quadros[i1].en < limiar) i1--;

  return {
    quadros: quadros,
    duracao: x.length / A.TAXA,
    inicioFala: quadros.length ? (i0 < quadros.length ? quadros[i0].t : 0) : 0,
    fimFala: quadros.length ? quadros[Math.max(i0, i1)].t : 0,
    temVoz: quadros.some((q) => q.voz)
  };
};

// ---------------------------------------------------------------------- DTW
// Alinha as duas curvas e devolve o caminho. Faixa de Sakoe-Chiba pra nao
// deixar o alinhamento fugir e "consertar" um take que esta errado de verdade.
A.alinhar = function (qa, qb) {
  const n = qa.length, m = qb.length;
  if (!n || !m) return { caminho: [], custo: Infinity };
  const banda = Math.max(12, Math.round(0.28 * Math.max(n, m)));

  const custo = (a, b) => {
    const dE = Math.abs(a.en - b.en) * 6;
    if (a.voz && b.voz) return Math.abs(a.st - b.st) + dE;
    if (a.voz !== b.voz) return 3 + dE;
    return dE;
  };

  const INF = 1e18;
  let ant = new Float64Array(m + 1).fill(INF);
  const vindo = new Uint8Array((n + 1) * (m + 1));
  ant[0] = 0;

  for (let i = 1; i <= n; i++) {
    const atual = new Float64Array(m + 1).fill(INF);
    const centro = Math.round((i * m) / n);
    const jIni = Math.max(1, centro - banda), jFim = Math.min(m, centro + banda);
    for (let j = jIni; j <= jFim; j++) {
      const c = custo(qa[i - 1], qb[j - 1]);
      let melhor = ant[j - 1], de = 1;                 // diagonal
      if (ant[j] < melhor) { melhor = ant[j]; de = 2; } // pula em A
      if (atual[j - 1] < melhor) { melhor = atual[j - 1]; de = 3; } // pula em B
      atual[j] = c + melhor;
      vindo[i * (m + 1) + j] = de;
    }
    ant = atual;
  }

  // volta pelo caminho
  const caminho = [];
  let i = n, j = m, guarda = 0;
  while (i > 0 && j > 0 && guarda++ < 4 * (n + m)) {
    caminho.push([i - 1, j - 1]);
    const de = vindo[i * (m + 1) + j];
    if (de === 1) { i--; j--; }
    else if (de === 2) { i--; }
    else if (de === 3) { j--; }
    else break;
  }
  caminho.reverse();
  return { caminho: caminho, custo: ant[m] / Math.max(1, caminho.length) };
};

// -------------------------------------------------------------------- notas
A.nota = function (refCurva, takeCurva) {
  const seg = A.PASSO / A.TAXA;   // 0,016 s por quadro
  const vazio = (c) => {
    const vozes = c.quadros.filter((q) => q.voz).length;
    return vozes < 8 || (c.fimFala - c.inicioFala) < 0.25;
  };

  // 🔴 take sem voz nenhuma e ZERO, nao "57 de tempo". Sem esta guarda o
  //    silencio tirava 33, porque tempo e compasso ainda calculavam alguma coisa.
  if (vazio(takeCurva)) {
    return { total: 0, pior: 0, tempo: 0, compasso: 0, entonacao: 0, atraso: 0, razao: 0,
             correlacao: 0, custo: 99, caminho: [], qa: [], qb: [], vazio: true };
  }

  // -- 1. TEMPO: entrou junto e durou o mesmo tanto? --
  // 🔑 Ele dubla POR CIMA DA PROPRIA BOCA, que aparece no vídeo. Entao o tempo
  //    e severo de proposito: 4% de folga e depois cai rapido.
  const durRef  = Math.max(0.05, refCurva.fimFala - refCurva.inicioFala);
  const durTake = Math.max(0.05, takeCurva.fimFala - takeCurva.inicioFala);
  const razao = durTake / durRef;
  const erroDur = Math.abs(razao - 1);
  const atraso = takeCurva.inicioFala - refCurva.inicioFala;   // + = entrou atrasado

  const notaDur     = 100 * Math.max(0, 1 - Math.max(0, erroDur - 0.03) / 0.13);
  const notaEntrada = 100 * Math.max(0, 1 - Math.max(0, Math.abs(atraso) - 0.10) / 0.40);
  const notaTempo   = 0.6 * notaDur + 0.4 * notaEntrada;

  // -- 2 e 3: alinhar SO a parte falada, sem o silencio das pontas --
  const corta = (c) => c.quadros.filter((q) => q.t >= c.inicioFala - 0.05 && q.t <= c.fimFala + 0.05);
  const qa = corta(refCurva), qb = corta(takeCurva);
  if (qa.length < 6 || qb.length < 6) {
    return { total: 0, tempo: Math.round(notaTempo), compasso: 0, entonacao: 0,
             atraso: atraso, razao: razao, caminho: [], qa: qa, qb: qb, vazio: true };
  }
  const al = A.alinhar(qa, qb);

  // -- 2. COMPASSO: o quanto o caminho fugiu da diagonal, em segundos --
  // (diagonal = as palavras cairam nos mesmos lugares dentro da fala)
  let somaDesvio = 0;
  for (const [i, j] of al.caminho) {
    const esperado = (i / Math.max(1, qa.length - 1)) * Math.max(1, qb.length - 1);
    somaDesvio += Math.abs(j - esperado) * seg * (durTake / Math.max(0.05, qb.length * seg));
  }
  const desvioMedio = al.caminho.length ? somaDesvio / al.caminho.length : 9;
  const notaCompasso = 100 * Math.max(0, 1 - desvioMedio / 0.42);

  // -- 3. ENTONACAO: o desenho da voz, nos quadros em que os dois tem altura --
  const xs = [], ys = [];
  for (const [i, j] of al.caminho) {
    if (qa[i].voz && qb[j].voz) { xs.push(qa[i].st); ys.push(qb[j].st); }
  }
  let r = 0;
  if (xs.length >= 10) {
    const mx = xs.reduce((s, v) => s + v, 0) / xs.length;
    const my = ys.reduce((s, v) => s + v, 0) / ys.length;
    let sxy = 0, sxx = 0, syy = 0;
    for (let k = 0; k < xs.length; k++) {
      const dx = xs[k] - mx, dy = ys[k] - my;
      sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
    }
    r = (sxx > 1e-9 && syy > 1e-9) ? sxy / Math.sqrt(sxx * syy) : 0;
  }
  // quanto a curva ANDA (se o take for monotono, correlacao alta nao vale nada)
  const amplitude = xs.length ? Math.sqrt(ys.reduce((s, v) => s + v * v, 0) / ys.length) : 0;
  const fatorVida = Math.min(1, amplitude / 1.6);
  // 🔑 o DTW sempre acha ALGUM alinhamento, ate entre falas diferentes. O custo
  //    medio diz se o casamento foi barato (parecido) ou caro (forcado).
  const fatorCusto = Math.max(0.15, Math.min(1, 1 - (al.custo - 1.1) / 1.9));
  const notaEntonacao = 100 * Math.max(0, r) * (0.55 + 0.45 * fatorVida) * fatorCusto;

  const total = 0.33 * notaTempo + 0.37 * notaCompasso + 0.30 * notaEntonacao;

  return {
    total: Math.round(total),
    // 🔑 a pior das tres. Media alta nao salva um take que errou feio num item so:
    //    um take 15% mais rapido tem desenho perfeito e nota media boa, e mesmo
    //    assim nao serve, porque a boca dele aparece no video.
    pior: Math.round(Math.min(notaTempo, notaCompasso, notaEntonacao)),
    tempo: Math.round(notaTempo),
    compasso: Math.round(notaCompasso),
    entonacao: Math.round(notaEntonacao),
    atraso: atraso,
    razao: razao,
    correlacao: r,
    custo: al.custo,
    caminho: al.caminho,
    qa: qa, qb: qb,
    vazio: false
  };
};

// ---------------------------------------------------- dica em portugues claro
// O piso de cada parcial. Abaixo disso nao aprova, nem com media alta.
A.PISO_PARCIAL = 55;
A.aprovavel = function (n, minimo) { return n.total >= minimo && n.pior >= A.PISO_PARCIAL; };

A.dica = function (n) {
  if (n.vazio) return 'Nao ouvi voz nenhuma. Confere o microfone.';
  const d = [];
  if (n.atraso > 0.22) d.push('voce entrou ' + n.atraso.toFixed(2).replace('.', ',') + ' s DEPOIS');
  if (n.atraso < -0.22) d.push('voce entrou ' + Math.abs(n.atraso).toFixed(2).replace('.', ',') + ' s ANTES');
  if (n.razao > 1.12) d.push('voce falou mais DEVAGAR que o original');
  if (n.razao < 0.89) d.push('voce falou mais RAPIDO que o original');
  if (n.compasso < 70) d.push('o compasso saiu do lugar no meio da fala');
  if (n.entonacao < 70) d.push('a entonacao ficou mais parada que a do original');
  if (!d.length) return 'Ficou colado no original.';
  return d.join(' · ');
};

window.Analise = A;

})();
