// ============================================================================
//  app.js — a mesa de dublagem do doutor Gabriel.
//
//  O ciclo: ouve a fala -> grava por cima -> leva nota -> repete ate passar.
//  Nada sai deste computador: o celular dele fala com o servidor local e so.
// ============================================================================
'use strict';

const A = window.Analise;
const $ = (id) => document.getElementById(id);

const PRE  = 1.2;   // s de respiro ANTES da fala (ele ouve a deixa e entra junto)
const POS  = 0.6;   // s de respiro DEPOIS
const MARGEM = 0.4; // s que entram na janela comparada, de cada lado

const E = {
  projeto: null,
  falas: [],
  i: 0,
  refPCM: null,        // Float32Array 16 kHz do audio original inteiro
  curvaRef: null,      // curva da fala atual (original)
  takes: {},           // id -> {blob, nota, curva}
  aprovadas: {},       // id -> true
  forcadas: {},        // id -> true: ele mandou seguir SEM a nota minima
  noServidor: {},      // id -> take que JA esta salvo no computador
  fluxo: null,         // MediaStream
  fluxoComFone: null,  // com qual ajuste de fone o fluxo acima foi aberto
  gravador: null,
  gravando: false,
  ctx: null,
  vivo: [],            // [{t, st, en}] do take enquanto ele fala
  vazamento: 0,
  pacoteCache: null,   // {assinatura, p} do zip montado em FUNDO, pro toque nao esperar
  pacoteTarefa: null   // timer do debounce de prepararPacoteEmFundo()
};

// ---------------------------------------------------------------- utilidades
function aviso(txt, erro) {
  const el = $('aviso');
  if (!txt) { el.classList.remove('on'); return; }
  el.textContent = txt;
  el.classList.toggle('erro', !!erro);
  el.classList.add('on');
}
const seg = (v) => v.toFixed(2).replace('.', ',') + ' s';
const op = {
  ouvir:  () => $('optOuvir').checked,
  vol:    () => $('optVol').value / 100,
  min:    () => +$('optMin').value,
  cont:   () => +$('optCont').value,
  fone:   () => $('optFone').checked
};

// -------------------------------------------------------------------- inicio
async function iniciar() {
  try {
    const r = await fetch('dados/' + PROJETO + '/falas.json');
    const d = await r.json();
    E.projeto = d;
    E.falas = d.falas;
    $('nomeProj').textContent = d.projeto + ' · ' + d.falas.length + ' falas';
    $('totFala').textContent = d.falas.length;
    montarTrilha();
  } catch (e) {
    aviso('Nao achei o projeto. A Mari precisa preparar os dados.', true);
    return;
  }

  $('orig').src = 'dados/' + PROJETO + '/audio.mp3';

  // o audio original inteiro, decodificado uma vez, pra analise
  try {
    const resp = await fetch('dados/' + PROJETO + '/audio.mp3');
    const buf = await resp.arrayBuffer();
    E.ctx = new (window.AudioContext || window.webkitAudioContext)();
    const dec = await E.ctx.decodeAudioData(buf);
    E.refPCM = await A.mono16k(dec);
  } catch (e) {
    aviso('Nao consegui ler o audio original: ' + e.message, true);
    return;
  }

  // 🔑 O que ja esta salvo NO COMPUTADOR e a unica gravacao que sobrevive a
  //    recarregar a pagina: o blob fica so na memoria do navegador.
  //    (04/12/2026: ele recarregou a pagina pra pegar o botao novo, as aprovacoes
  //     voltaram do localStorage mas o audio das falas 1 a 3 tinha sumido, e o
  //     envio pulou essas tres caladinho.)
  if (MODO === 'local') {
    try {
      const rt = await fetch('takes/' + PROJETO + '/takes.json');
      if (rt.ok) {
        const dt = await rt.json();
        Object.keys(dt.takes || {}).forEach((k) => { E.noServidor[k] = dt.takes[k]; });
      }
    } catch (e) {}
  }

  // 🔑 E o cofre do proprio celular (IndexedDB) e o que salva ele dublando
  //    LONGE de casa, no 3G: o take fica em disco, nao na memoria da aba.
  //    Fecha a aba, cai a internet, recarrega a pagina — o audio continua ali.
  try {
    const guardados = await Cofre.ler(PROJETO);
    guardados.forEach((l) => {
      E.takes[l.id] = { blob: l.blob, nota: l.nota, doCofre: true };
      if (l.forcada) E.forcadas[l.id] = true;
    });
    if (guardados.length) {
      E.recuperados = guardados.length;
    }
  } catch (e) {
    E.semCofre = true;
  }

  // 2 s porque na carga o celular ainda esta decodificando o audio de referencia
  prepararPacoteEmFundo(2000);

  restaurar();
  mostrarFala();
  ajustarEntrega();

  if (E.semCofre) {
    aviso('Atencao: este navegador nao deixou eu guardar as gravacoes no celular. ' +
          'Nao feche nem recarregue a pagina antes de me mandar os takes.', true);
  } else if (E.recuperados) {
    aviso('Achei ' + E.recuperados + ' gravacao' + (E.recuperados > 1 ? 'oes' : '') +
          ' que voce ja tinha feito, guardada' + (E.recuperados > 1 ? 's' : '') +
          ' aqui no celular. Pode continuar de onde parou.');
  }
}

function montarTrilha() {
  const t = $('trilha');
  t.innerHTML = '';
  E.falas.forEach(() => t.appendChild(document.createElement('i')));
}

function pintarTrilha() {
  [...$('trilha').children].forEach((el, k) => {
    const id = E.falas[k].id;
    el.className = E.aprovadas[id]
      ? (E.forcadas[id] ? 'forcada' : 'ok')
      : (k === E.i ? 'agora' : '');
  });
}

// --------------------------------------------------------------- mostrar fala
function falaAtual() { return E.falas[E.i]; }

function mostrarFala() {
  const f = falaAtual();
  $('numFala').textContent = E.i + 1;
  $('durFala').textContent = seg(f.fim - f.ini);
  const cx = $('fala');
  cx.innerHTML = '';
  f.palavras.forEach((w, k) => {
    const s = document.createElement('span');
    s.textContent = w.p + (k < f.palavras.length - 1 ? ' ' : '');
    s.dataset.ini = w.ini; s.dataset.fim = w.fim;
    cx.appendChild(s);
  });

  // curva do original desta fala
  const t0 = Math.max(0, f.ini - MARGEM), t1 = f.fim + MARGEM;
  E.curvaRef = A.curva(A.recortar(E.refPCM, t0, t1));
  E.vivo = [];

  const t = E.takes[f.id];
  // da pra ouvir o que esta na memoria OU o que ja foi salvo no computador
  $('btTake').disabled = !t && !E.noServidor[f.id];
  if (t) mostrarNota(t.nota);
  else {
    $('cartaoNota').style.display = 'none';
    $('btAprovar').disabled = true;
    // sem take gravado nao ha o que forcar
    $('btForcar').style.display = 'none';
  }
  $('btVoltar').disabled = E.i === 0;
  pintarTrilha();
  desenhar();
  $('fim').classList.toggle('on', E.falas.every((x) => E.aprovadas[x.id]));
}

function acenderPalavras(tAbs) {
  const f = falaAtual();
  [...$('fala').children].forEach((s) => {
    const i = +s.dataset.ini, m = +s.dataset.fim;
    s.className = tAbs >= m ? 'dita' : (tAbs >= i ? 'agora' : '');
  });
  if (tAbs < f.ini) [...$('fala').children].forEach((s) => (s.className = ''));
}

// ------------------------------------------------------------------- desenho
function desenhar() {
  const c = $('tela'), g = c.getContext('2d');
  const L = c.width, H = c.height;
  g.clearRect(0, 0, L, H);
  g.fillStyle = '#1f1f25'; g.fillRect(0, 0, L, H);
  if (!E.curvaRef) return;

  const qs = E.curvaRef.quadros;
  if (!qs.length) return;
  const dur = qs[qs.length - 1].t || 1;
  const x = (t) => (t / dur) * L;
  // altura: -10 a +10 semitons em volta da mediana
  const y = (st) => H * 0.5 - (Math.max(-10, Math.min(10, st)) / 10) * (H * 0.40);

  // energia do original, de fundo
  g.fillStyle = 'rgba(90,90,104,.30)';
  qs.forEach((q) => { const h = q.en * H * 0.92; g.fillRect(x(q.t), H - h, Math.max(1, L / qs.length), h); });

  // curva do original
  traco(g, qs.map((q) => (q.voz ? [x(q.t), y(q.st)] : null)), '#8a8a98', 3);

  // a voz dele
  if (E.vivo.length) traco(g, E.vivo.map((q) => (q.voz ? [x(q.t), y(q.st)] : null)), '#ff6a1a', 3);

  // linha do meio
  g.strokeStyle = 'rgba(255,255,255,.07)'; g.lineWidth = 1;
  g.beginPath(); g.moveTo(0, H / 2); g.lineTo(L, H / 2); g.stroke();
}

function traco(g, pts, cor, larg) {
  g.strokeStyle = cor; g.lineWidth = larg; g.lineJoin = 'round'; g.lineCap = 'round';
  let abriu = false;
  g.beginPath();
  for (const p of pts) {
    if (!p) { abriu = false; continue; }
    if (!abriu) { g.moveTo(p[0], p[1]); abriu = true; } else g.lineTo(p[0], p[1]);
  }
  g.stroke();
}

// -------------------------------------------------------------- ouvir o original
let tocando = null;
function pararTudo() {
  const a = $('orig');
  a.pause();
  if (tocando) { cancelAnimationFrame(tocando); tocando = null; }
}

function tocarTrecho(t0, t1, aoFim, aoQuadro) {
  const a = $('orig');
  a.volume = op.vol();
  a.currentTime = t0;
  const p = a.play();
  if (p && p.catch) p.catch(() => aviso('Toque na tela uma vez pra liberar o som.', true));
  const passo = () => {
    if (a.currentTime >= t1) { a.pause(); if (aoFim) aoFim(); tocando = null; return; }
    acenderPalavras(a.currentTime);
    if (aoQuadro) aoQuadro(a.currentTime);
    tocando = requestAnimationFrame(passo);
  };
  tocando = requestAnimationFrame(passo);
}

$('btOuvir').onclick = () => {
  if (E.gravando) return;
  pararTudo();
  const f = falaAtual();
  tocarTrecho(Math.max(0, f.ini - 0.25), f.fim + 0.25, () => acenderPalavras(0));
};

$('btTake').onclick = () => {
  const f = falaAtual();
  const t = E.takes[f.id];
  pararTudo();
  if (t) {
    const url = URL.createObjectURL(t.blob);
    const a = new Audio(url);
    a.play();
    a.onended = () => URL.revokeObjectURL(url);
    return;
  }
  // nao esta na memoria, mas ja foi salvo no computador: toco de la
  const sv = E.noServidor[f.id];
  if (!sv) return;
  new Audio('takes/' + PROJETO + '/' + sv.arquivo).play();
};

// ------------------------------------------------------------------- microfone
// 🔑 O cancelamento de eco e o motivo de ele nao precisar de fone: o proprio
//    celular tira do microfone o que ele mesmo esta tocando no alto-falante.
//    MAS no Android ele joga o microfone no modo "voz de telefone" (banda
//    estreita, com supressao agressiva) e a gravacao sai ABAFADA, "dentro de um
//    copo d'agua" — foi exatamente a reclamacao dele em 04/12/2026.
//    Com fone nao existe vazamento, entao da pra desligar o filtro e gravar a
//    voz limpa. A chave "Estou usando fone" nos Ajustes escolhe um dos dois.
function soltarMicrofone() {
  if (!E.fluxo) return;
  try { E.fluxo.getTracks().forEach((t) => t.stop()); } catch (e) {}
  E.fluxo = null;
  E.fluxoComFone = null;
}

async function pegarMicrofone() {
  // o fluxo guardado so serve se foi aberto com o MESMO ajuste de fone
  if (E.fluxo && E.fluxoComFone === op.fone()) return E.fluxo;
  soltarMicrofone();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('Este navegador nao libera o microfone aqui. Abra o endereco https.');
  }
  const comFone = op.fone();
  E.fluxo = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: !comFone,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 1,
      // pedido, nao exigencia: se o aparelho nao der 48 kHz, ele entrega o que tem
      sampleRate: { ideal: 48000 }
    }
  });
  E.fluxoComFone = comFone;
  return E.fluxo;
}

// ------------------------------------------------------------------- gravar
$('btGravar').onclick = async () => {
  if (E.gravando) { pararGravacao(); return; }
  aviso('');
  try { await pegarMicrofone(); }
  catch (e) {
    // 🔑 plano B: se o navegador nao liberar o microfone, ele grava no gravador
    //    do proprio celular e manda o arquivo. A nota sai igual.
    aviso('Nao consegui abrir o microfone (' + e.message + '). Grave no gravador do celular ' +
          'seguindo as palavras e envie o arquivo pelo botao que apareceu.', true);
    $('rotArq').style.display = 'block';
    return;
  }
  if (E.ctx && E.ctx.state === 'suspended') await E.ctx.resume();
  contagem();
};

function contagem() {
  const n = op.cont();
  const tela = $('telaCont'), num = $('contNum'), av = $('contAviso');
  if (n === 0) { gravar(); return; }
  tela.classList.add('on');
  av.textContent = (op.ouvir() && !op.fone())
    ? 'Fique calado ate a contagem acabar — e assim que eu meço o vazamento do alto-falante.'
    : 'Siga as palavras acendendo na tela.';
  let k = n;
  num.textContent = k;
  const tic = setInterval(() => {
    k--;
    if (k <= 0) { clearInterval(tic); tela.classList.remove('on'); gravar(); }
    else num.textContent = k;
  }, 1000);
}

async function gravar() {
  const f = falaAtual();
  const fluxo = E.fluxo;
  const t0 = Math.max(0, f.ini - PRE);
  const t1 = f.fim + POS;

  // --- medidor ao vivo ---
  const fonte = E.ctx.createMediaStreamSource(fluxo);
  const an = E.ctx.createAnalyser();
  an.fftSize = 2048;
  fonte.connect(an);
  const quadro = new Float32Array(an.fftSize);

  E.vivo = [];
  E.vazamento = 0;
  let somaVaz = 0, nVaz = 0;

  const pedacos = [];
  const tipos = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', ''];
  const tipo = tipos.find((t) => !t || (window.MediaRecorder && MediaRecorder.isTypeSupported(t)));
  // 🔑 sem dizer a taxa, o Chrome do celular grava voz em ~32 kbps e some com o
  //    brilho. 128 kbps em Opus mono ja e transparente pra fala.
  const conf = { audioBitsPerSecond: 128000 };
  if (tipo) conf.mimeType = tipo;
  E.gravador = new MediaRecorder(fluxo, conf);
  E.gravador.ondataavailable = (ev) => { if (ev.data && ev.data.size) pedacos.push(ev.data); };

  const tIni = performance.now();
  E.gravador.start();
  E.gravando = true;
  $('btGravar').textContent = 'Parar';
  $('btGravar').classList.add('gravando');

  const aoQuadro = (tAbs) => {
    an.getFloatTimeDomainData(quadro);
    let s = 0;
    for (let i = 0; i < quadro.length; i++) s += quadro[i] * quadro[i];
    const rms = Math.sqrt(s / quadro.length);
    const rel = (performance.now() - tIni) / 1000;

    // antes da fala comecar, o que o microfone pega e VAZAMENTO
    if (tAbs < f.ini - 0.12 && op.ouvir() && !op.fone()) { somaVaz += rms; nVaz++; }

    const al = A.alturaQuadro(quadro, Math.floor((quadro.length - A.JANELA) / 2));
    E.vivo.push({ t: rel - (PRE - MARGEM), st: 0, f0: al.f0, voz: al.f0 > 0, en: Math.min(1, rms * 9) });
    // altura em semitons em volta da mediana ja vista
    const vs = E.vivo.filter((q) => q.voz).map((q) => q.f0).sort((a, b) => a - b);
    const med = vs.length ? vs[Math.floor(vs.length / 2)] : 0;
    if (med > 0) for (const q of E.vivo) q.st = q.voz ? 12 * Math.log2(q.f0 / med) : 0;
    desenhar();
  };

  const terminar = async () => {
    E.vazamento = nVaz ? somaVaz / nVaz : 0;
    pararGravacao();
    await new Promise((r) => { E.gravador.onstop = r; });
    fonte.disconnect();
    // 🔑 devolver o microfone: enquanto esta pagina o segura, o Telegram e o
    //    gravador do celular gravam SILENCIO. Ele mandou um audio de 17 s mudo
    //    por causa disso em 04/12/2026.
    soltarMicrofone();
    const blob = new Blob(pedacos, { type: pedacos[0] ? pedacos[0].type : 'audio/webm' });
    avaliar(blob);
  };

  // 🔑 Quem manda no fim da gravacao e o RELOGIO, nunca o <audio>.
  //    Se o som nao tocar (navegador bloqueou, celular no silencioso), o
  //    currentTime fica parado e a gravacao nunca terminava — ficava pendurada.
  const a = $('orig');
  if (op.ouvir()) {
    a.volume = op.vol();
    a.currentTime = t0;
    const pr = a.play();
    if (pr && pr.catch) pr.catch(() => aviso('O som nao tocou. Toque uma vez na tela e grave de novo.'));
  }

  const limite = (t1 - t0) + 0.25;
  const passo = () => {
    const correu = (performance.now() - tIni) / 1000;
    // segue o audio quando ele esta mesmo andando; senao, segue o relogio
    const porAudio = op.ouvir() && !a.paused && a.currentTime > t0 + 0.05;
    const tAbs = porAudio ? a.currentTime : t0 + correu;
    acenderPalavras(tAbs);
    aoQuadro(tAbs);
    if (correu >= limite || tAbs >= t1) { tocando = null; a.pause(); terminar(); return; }
    tocando = requestAnimationFrame(passo);
  };
  tocando = requestAnimationFrame(passo);
}

function pararGravacao() {
  if (!E.gravando) return;
  E.gravando = false;
  $('btGravar').textContent = 'Gravar esta fala';
  $('btGravar').classList.remove('gravando');
  pararTudo();
  try { if (E.gravador && E.gravador.state !== 'inactive') E.gravador.stop(); } catch (e) {}
}

// plano B: arquivo gravado fora do app
$('arq').onchange = async (ev) => {
  const f = ev.target.files && ev.target.files[0];
  if (!f) return;
  aviso('Lendo o arquivo…');
  // aqui nao existe a janela de 1,2 s antes: o arquivo comeca onde ele apertou
  // o gravador, entao a comparacao usa o arquivo inteiro a partir do zero.
  await avaliar(f, true);
  ev.target.value = '';
};

// ------------------------------------------------------------------- avaliar
async function avaliar(blob, deArquivo) {
  const f = falaAtual();
  let curva;
  try {
    const buf = await blob.arrayBuffer();
    const dec = await E.ctx.decodeAudioData(buf);
    const pcm = await A.mono16k(dec);
    // 🔑 a janela comparada tem que ter EXATAMENTE o mesmo tamanho da do original,
    //    senao a diagonal do DTW ja nasce torta e o compasso sai errado de graça.
    const janela = (f.fim - f.ini) + 2 * MARGEM;
    // gravacao do app: o take comeca PRE segundos antes da fala.
    // arquivo de fora: alinho pelo comeco da voz, que e o unico ponto que eu sei.
    let d0 = Math.max(0, PRE - MARGEM);
    if (deArquivo) {
      const bruta = A.curva(pcm);
      d0 = Math.max(0, bruta.inicioFala - (E.curvaRef.inicioFala));
    }
    curva = A.curva(A.recortar(pcm, d0, d0 + janela));
  } catch (e) {
    aviso('Nao consegui ler a gravacao: ' + e.message, true);
    return;
  }

  const n = A.nota(E.curvaRef, curva);
  E.takes[f.id] = { blob: blob, nota: n, curva: curva };

  // guarda no cofre do celular ANTES de qualquer outra coisa: e o unico lugar
  // onde o audio sobrevive a fechar a aba
  let erroCofre = '';
  try {
    await Cofre.guardar(PROJETO, f.id, { blob: blob, nota: n, forcada: !!E.forcadas[f.id] });
  } catch (e) {
    E.semCofre = true;
    erroCofre = 'Gravei e dei a nota, mas NAO consegui guardar no celular (' + e.message +
                '). Nao feche a pagina antes de me mandar os takes.';
  }

  // pacote novo pronto em segundo plano, pro botao de mandar nao ter que zipar no toque
  prepararPacoteEmFundo();

  // a curva dele, no desenho, agora e a medida de verdade
  E.vivo = curva.quadros.map((q) => ({ t: q.t, st: q.st, voz: q.voz, en: q.en }));
  desenhar();

  mostrarNota(n);
  $('btTake').disabled = false;

  // 🔑 o erro do cofre tem prioridade: e o unico que pode custar a gravacao
  if (erroCofre) aviso(erroCofre, true);
  else if (op.ouvir() && !op.fone() && E.vazamento > 0.016) {
    aviso('O alto-falante esta vazando pro microfone. Baixe o volume do original nos Ajustes, ou use fone.');
  } else aviso('');
}

function mostrarNota(n) {
  $('cartaoNota').style.display = '';
  const passa = A.aprovavel(n, op.min());
  const cor = passa ? 'var(--bom)' : (n.total >= op.min() - 15 ? 'var(--meio)' : 'var(--ruim)');
  $('notaNum').textContent = n.total;
  $('notaNum').style.color = cor;
  const por = (id, bid, v) => {
    $(id).textContent = v;
    $(bid).style.width = v + '%';
    $(bid).style.background = v < A.PISO_PARCIAL ? 'var(--ruim)' : 'var(--laranja)';
  };
  por('vTempo', 'bTempo', n.tempo);
  por('vComp', 'bComp', n.compasso);
  por('vEnt', 'bEnt', n.entonacao);

  let txt = A.dica(n);
  if (!passa && n.total >= op.min() && n.pior < A.PISO_PARCIAL) {
    txt = 'A média passou, mas uma das três ficou baixa demais. ' + txt;
  }
  $('dica').textContent = txt;
  $('btAprovar').disabled = !passa;
  // 🔑 pedido dele (msg 846, 04/12/2026): quando a nota nao passa, ele quer poder
  //    seguir no lugar de regravar. O botao SO aparece nesse caso.
  $('btForcar').style.display = passa ? 'none' : '';
}

// ------------------------------------------------------------------- navegar
function seguir(forcada) {
  const f = falaAtual();
  if (!E.takes[f.id]) { aviso('Grave a fala antes de seguir.', true); return; }
  E.aprovadas[f.id] = true;
  if (forcada) E.forcadas[f.id] = true; else delete E.forcadas[f.id];
  guardar();
  // o cofre tambem precisa saber: e de la que sai o takes.json do pacote
  Cofre.marcarForcada(PROJETO, f.id, !!forcada).catch(() => {});
  // 🔑 achado da Videos (recado 98): a assinatura carrega o 'f' da forcada, entao seguir
  //    SEM a nota invalidava o zip pronto. Sem este gatilho, o toque seguinte caia no
  //    caminho lento e pedia um segundo toque sem necessidade.
  prepararPacoteEmFundo();
  pararTudo();
  if (E.i < E.falas.length - 1) { E.i++; mostrarFala(); }
  else { pintarTrilha(); $('fim').classList.add('on'); listarFim(); }
}

$('btAprovar').onclick = () => seguir(false);
$('btForcar').onclick = () => seguir(true);
$('btVoltar').onclick = () => { if (E.i > 0) { E.i--; mostrarFala(); } };

function listarFim() {
  const el = $('listaFim');
  el.innerHTML = '';
  E.falas.forEach((f) => {
    const t = E.takes[f.id];
    const d = document.createElement('div');
    const forcada = !!E.forcadas[f.id];
    d.innerHTML = '<b' + (forcada ? ' class="forcada"' : '') + '>' +
                  (t ? t.nota.total : '—') + '</b><span></span>';
    d.lastChild.textContent = f.texto.slice(0, 60) +
                              (forcada ? '  (seguiu sem a nota)' : '');
    el.appendChild(d);
  });
}

// ------------------------------------------------------------------- entregar
//  Na pagina publica (GitHub Pages) NAO existe servidor pra receber nada: o
//  GitHub serve arquivo, nao recebe. Entao o caminho e empacotar tudo num zip
//  e ele mandar pelo Telegram — um arquivo, um toque.
//
//  O pacote sai com os mesmos nomes e o mesmo takes.json que o servidor local
//  escreveria, pra ferramentas/montar-dublagem.js funcionar sem mudanca: eu so
//  descompacto em apps/dublagem/takes/<projeto>/.
function nomeDoArquivo(id, tipo) {
  const t = String(tipo || '');
  // o gravador do celular pode entregar mp4 em vez de webm, e o plano B (arquivo
  // gravado fora do app) pode trazer qualquer coisa: a extensao segue o tipo real,
  // senao o ffmpeg abre um arquivo com cara de webm que nao e webm
  const ext = /mp4|m4a|aac/.test(t) ? '.mp4'
            : /wav/.test(t) ? '.wav'
            : /mpeg|mp3/.test(t) ? '.mp3'
            : /ogg/.test(t) ? '.ogg'
            : '.webm';
  return 'fala-' + String(id).padStart(2, '0') + ext;
}

async function empacotar() {
  const itens = [];
  const manifesto = { projeto: PROJETO, takes: {} };
  const faltam = [];

  for (let k = 0; k < E.falas.length; k++) {
    const f = E.falas[k];
    const t = E.takes[f.id];
    // 🔑 quem pula item tem que CONTAR o que pulou: em 04/12/2026 o envio
    //    pulou tres falas sem audio caladinho e o video foi com buraco.
    if (!t || !t.blob) { faltam.push(k + 1); continue; }
    const nome = nomeDoArquivo(f.id, t.blob.type);
    itens.push({ nome: nome, dados: t.blob });
    manifesto.takes[f.id] = {
      arquivo: nome,
      inicio: f.ini - (PRE - MARGEM),
      nota: t.nota ? t.nota.total : 0,
      forcada: !!E.forcadas[f.id],
      em: new Date().toISOString(),
      bytes: t.blob.size
    };
  }
  if (!itens.length) return { faltam: faltam, vazio: true };

  itens.push({ nome: 'takes.json', dados: JSON.stringify(manifesto, null, 2) });
  const zip = await Zip.criar(itens);
  const hoje = new Date().toISOString().slice(0, 10);
  return {
    blob: zip,
    nome: 'dublagem-' + PROJETO + '-' + hoje + '.zip',
    quantas: itens.length - 1,
    faltam: faltam
  };
}

function recado(p) {
  let txt = 'Pacote pronto: ' + p.quantas + ' de ' + E.falas.length + ' falas, ' +
            (p.blob.size / 1024 / 1024).toFixed(2).replace('.', ',') + ' MB.';
  if (p.faltam.length) {
    txt += ' FALTA gravar ' + (p.faltam.length === 1 ? 'a fala ' : 'as falas ') +
           p.faltam.join(', ') + ' — sem elas o video fica com buraco.';
  }
  return txt;
}

// 🔑 05/12/2026 — CONSERTO (ele pediu: "tem que consertar o outro botao pra ir
//    automaticamente"). O Android so autoriza navigator.share() enquanto o toque
//    dele ainda esta VIVO. Zipar os audios dentro do onclick gastava essa janela e o
//    share voltava NotAllowedError ("Permission denied") — e a mensagem antiga ainda
//    culpava o EMPACOTAMENTO por uma falha do COMPARTILHAMENTO, mandando quem depura
//    pro lado errado. Conserto: o pacote fica PRONTO em segundo plano enquanto ele
//    grava, e o onclick chama o share na hora, sem nenhum await antes.
// 🔑 lido do HTML (ideia da Videos, recado 98): rotulo chumbado aqui desencontra do
//    index.html na primeira vez que o botao mudar de nome.
// Assumo o botao, como as outras 10 linhas que fazem $('bt...').onclick sem guarda.
const ROTULO_MANDAR = $('btMandar').textContent.trim();

function assinaturaDosTakes() {
  const partes = [];
  E.falas.forEach((f) => {
    const t = E.takes[f.id];
    if (t && t.blob) partes.push(f.id + ':' + t.blob.size + (E.forcadas[f.id] ? 'f' : ''));
  });
  return partes.join('|');
}

function prepararPacoteEmFundo(atraso) {
  // take novo mata o cache, entao a medida que estava no rotulo ficou mentirosa.
  const btR = $('btMandar');
  if (btR.textContent.trim() !== ROTULO_MANDAR) btR.textContent = ROTULO_MANDAR;
  clearTimeout(E.pacoteTarefa);
  E.pacoteTarefa = setTimeout(async () => {
    const assinatura = assinaturaDosTakes();
    if (!assinatura) { E.pacoteCache = null; return; }
    if (E.pacoteCache && E.pacoteCache.assinatura === assinatura) return;
    try {
      const p = await empacotar();
      // a assinatura pode ter mudado enquanto eu zipava: so guardo se ainda bate
      if (!p.vazio && assinaturaDosTakes() === assinatura) {
        E.pacoteCache = { assinatura: assinatura, p: p };
      }
    } catch (e) {
      E.pacoteCache = null;   // sem pacote pronto o botao cai no caminho lento, nao quebra
    }
  }, atraso || 400);
}

function pacoteEmCache() {
  const c = E.pacoteCache;
  if (!c) return null;
  return c.assinatura === assinaturaDosTakes() ? c.p : null;
}

// 🔑 rede de seguranca: se a folha de compartilhar for recusada, EU BAIXO e explico,
//    em vez de deixar ele parado num erro. Ele nunca mais trava neste botao.
function cairNoDownload(p, motivo) {
  baixar(p.blob, p.nome);
  aviso(recado(p) + ' O celular nao deixou abrir a folha de compartilhar' +
        (motivo ? ' (' + motivo + ')' : '') +
        ', entao eu baixei o arquivo: mande ele pra mim no Telegram.',
        p.faltam.length > 0);
}
// manda pelo proprio celular, na folha de compartilhar (Telegram, WhatsApp, Drive…)
$('btMandar').onclick = () => {
  const bt = $('btMandar');
  const pronto = pacoteEmCache();

  // CAMINHO RAPIDO: pacote ja pronto -> share IMEDIATO, com o toque dele ainda vivo.
  // NADA de await antes desta linha, senao o bug volta.
  if (pronto) {
    bt.textContent = ROTULO_MANDAR;   // sincrono: NAO gasta a ativacao do toque
    const arq = new File([pronto.blob], pronto.nome, { type: 'application/zip' });
    if (navigator.canShare && navigator.canShare({ files: [arq] })) {
      let prom;
      try {
        prom = navigator.share({ files: [arq], title: 'Dublagem', text: 'Takes da dublagem' });
      } catch (e) {
        cairNoDownload(pronto, e && e.message);
        return;
      }
      bt.disabled = true;
      prom.then(() => { aviso(recado(pronto) + ' Mandado! 💛', pronto.faltam.length > 0); })
          .catch((e) => {
            // ele cancelar a folha de compartilhar nao e erro
            if (e && (e.name === 'AbortError' || /abort|cancel/i.test(e.message || ''))) aviso('');
            else cairNoDownload(pronto, e && e.message);
          })
          .finally(() => { bt.disabled = false; bt.textContent = ROTULO_MANDAR; });
      return;
    }
    cairNoDownload(pronto, '');
    return;
  }

  // CAMINHO LENTO: ele tocou antes de o pacote ficar pronto. Aqui o share pode ser
  // recusado, e por isso ele cai no download em vez de virar erro na tela.
  mandarPeloCaminhoLento();
};

async function mandarPeloCaminhoLento() {
  const bt = $('btMandar');
  let pedindoSegundo = false;
  bt.disabled = true; bt.textContent = 'Montando o pacote…';
  try {
    const p = await empacotar();
    if (p.vazio) { aviso('Nao tem nenhuma gravacao pra mandar ainda.', true); return; }
    E.pacoteCache = { assinatura: assinaturaDosTakes(), p: p };
    const arq = new File([p.blob], p.nome, { type: 'application/zip' });
    if (navigator.canShare && navigator.canShare({ files: [arq] })) {
      // 🔑 Aqui eu NAO chamo o share: o await de cima JA gastou a ativacao do toque e o
      //    Android recusaria. Tentar e cair no download funcionava, mas entregava menos do
      //    que ele pediu. Entao eu peco UM segundo toque, que chega com ativacao fresca e
      //    vai pelo caminho rapido (medido: la o share e aceito). Um toque quando o pacote
      //    esta pronto, dois so quando ele se adiantou — e nunca um share condenado.
      pedindoSegundo = true;
      bt.textContent = 'Toque pra mandar (' + p.quantas + ' falas, ' +
                       (p.blob.size / 1024 / 1024).toFixed(2).replace('.', ',') + ' MB)';
      aviso(recado(p) + ' Toque no botao DE NOVO pra abrir a folha de compartilhar.',
            p.faltam.length > 0);
      return;
    }
    cairNoDownload(p, '');
  } catch (e) {
    // 🔑 so chega aqui quem falhou MONTANDO. A mensagem antiga dizia isto tambem
    //    quando o erro era do compartilhamento, e culpava a etapa errada.
    aviso('Nao consegui MONTAR o pacote: ' + e.message, true);
  } finally {
    bt.disabled = false;
    if (!pedindoSegundo) bt.textContent = ROTULO_MANDAR;
  }
}

function baixar(blob, nome) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = nome;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

$('btBaixar').onclick = async () => {
  const bt = $('btBaixar');
  bt.disabled = true;
  try {
    const p = await empacotar();
    if (p.vazio) { aviso('Nao tem nenhuma gravacao pra baixar ainda.', true); return; }
    baixar(p.blob, p.nome);
    aviso(recado(p) + ' Baixei o arquivo no celular: mande ele pra mim no Telegram.',
          p.faltam.length > 0);
  } catch (e) {
    aviso('Nao consegui MONTAR o pacote: ' + e.message, true);
  } finally { bt.disabled = false; }
};

// mostra so os botoes que fazem sentido onde o app esta rodando
function ajustarEntrega() {
  const naWeb = MODO === 'web' && !DESTINO;
  $('btEnviar').style.display = naWeb ? 'none' : '';
  const podeFolha = !!(navigator.canShare && window.File &&
    (function () { try { return navigator.canShare({ files: [new File([new Blob(['x'])], 'a.zip', { type: 'application/zip' })] }); } catch (e) { return false; } })());
  $('btMandar').style.display = podeFolha ? '' : 'none';
  // 🔑 a tela do fim precisa ter SEMPRE um botao grande, que e o caminho obvio.
  //    No celular dele o grande e "mandar pelo Telegram"; num aparelho que nao
  //    abre a folha de compartilhar, o grande vira "baixar o arquivo".
  $('btMandar').classList.toggle('grande', naWeb && podeFolha);
  $('btBaixar').classList.toggle('grande', naWeb && !podeFolha);
}

// ------------------------------------------------------------------- enviar
$('btEnviar').onclick = async () => {
  const bt = $('btEnviar');
  bt.disabled = true; bt.textContent = 'Enviando…';
  try {
    let enviadas = 0;
    const faltam = [];
    for (let k = 0; k < E.falas.length; k++) {
      const f = E.falas[k];
      const t = E.takes[f.id];
      // 🔑 nao basta pular o que falta: ele tem que SABER o que faltou
      if (!t) { if (!E.noServidor[f.id]) faltam.push(k + 1); continue; }
      await fetch((DESTINO || '') + 'salvar?projeto=' + encodeURIComponent(PROJETO) +
                  '&fala=' + f.id + '&ini=' + (f.ini - (PRE - MARGEM)) +
                  '&nota=' + t.nota.total + '&forcada=' + (E.forcadas[f.id] ? '1' : '0') +
                  '&tipo=' + encodeURIComponent(t.blob.type), {
        method: 'POST', body: t.blob
      });
      E.noServidor[f.id] = { arquivo: 'fala-' + String(f.id).padStart(2, '0') + '.webm' };
      enviadas++;
    }
    bt.textContent = 'Enviado ✓';
    if (faltam.length) {
      bt.disabled = false;
      aviso('Enviei ' + enviadas + '. FALTA gravar ' +
            (faltam.length === 1 ? 'a fala ' : 'as falas ') + faltam.join(', ') +
            ' — sem elas o vídeo fica com buraco.', true);
    } else {
      aviso('Pronto, as ' + E.falas.length + ' falas estão aqui. ' +
            'Agora é só me chamar no Telegram que eu monto o vídeo.');
    }
  } catch (e) {
    bt.disabled = false; bt.textContent = 'Enviar as gravações';
    aviso('Nao consegui enviar: ' + e.message, true);
  }
};

// ------------------------------------------------------------------- ajustes
$('btOpcoes').onclick = () => $('opcoes').classList.toggle('on');
$('optMin').oninput = () => {
  $('vMin').textContent = $('optMin').value;
  const t = E.takes[falaAtual().id];
  if (t) $('btAprovar').disabled = t.nota.total < op.min();
  guardar();
};
$('optCont').oninput = () => { $('vCont').textContent = $('optCont').value; guardar(); };
$('optVol').oninput = guardar;
$('optOuvir').onchange = guardar;
// mudar o fone muda o microfone: solto o fluxo pra abrir de novo com o filtro certo
$('optFone').onchange = () => {
  soltarMicrofone();
  aviso(op.fone()
    ? 'Filtro de eco desligado: a voz sai limpa. Ponha o fone antes de gravar, senao o original vaza.'
    : 'Filtro de eco ligado de novo: da pra gravar sem fone, mas a voz fica mais abafada.');
  guardar();
};

function guardar() {
  try {
    localStorage.setItem('dublagem:' + PROJETO, JSON.stringify({
      aprovadas: E.aprovadas, forcadas: E.forcadas, min: op.min(), cont: op.cont(),
      vol: $('optVol').value, ouvir: op.ouvir(), fone: op.fone()
    }));
  } catch (e) {}
}
function restaurar() {
  try {
    const d = JSON.parse(localStorage.getItem('dublagem:' + PROJETO) || '{}');
    if (d.aprovadas) E.aprovadas = d.aprovadas;
    if (d.forcadas) E.forcadas = d.forcadas;

    // aprovada sem gravacao na memoria E sem arquivo no computador = perdida:
    // volta pra fila, senao ela sai do video sem ninguem perceber
    const perdidas = [];
    E.falas.forEach((f, k) => {
      if (E.aprovadas[f.id] && !E.takes[f.id] && !E.noServidor[f.id]) {
        delete E.aprovadas[f.id];
        delete E.forcadas[f.id];
        perdidas.push(k + 1);
      }
    });
    if (perdidas.length) {
      guardar();
      aviso('Preciso que você grave de novo ' +
            (perdidas.length === 1 ? 'a fala ' : 'as falas ') + perdidas.join(', ') +
            ': estava marcada como aprovada, mas o áudio não está mais guardado aqui.');
    }
    if (d.min) { $('optMin').value = d.min; $('vMin').textContent = d.min; }
    if (d.cont !== undefined) { $('optCont').value = d.cont; $('vCont').textContent = d.cont; }
    if (d.vol) $('optVol').value = d.vol;
    if (d.ouvir !== undefined) $('optOuvir').checked = d.ouvir;
    if (d.fone !== undefined) $('optFone').checked = d.fone;
    // volta pra primeira fala ainda nao aprovada
    const k = E.falas.findIndex((f) => !E.aprovadas[f.id]);
    E.i = k < 0 ? 0 : k;
  } catch (e) {}
}

// ---------------------------------------------------------------------- liga
const PROJETO = (location.hash || '#fome-e-hormonio').slice(1) || 'fome-e-hormonio';
const CFG = window.DUB || {};
const MODO = CFG.modo === 'web' ? 'web' : 'local';
// destino alternativo (um tunel apontando pra cá), se algum dia houver;
// tem que terminar em barra
const DESTINO = CFG.destino ? (CFG.destino.replace(/\/*$/, '') + '/') : '';
iniciar();
