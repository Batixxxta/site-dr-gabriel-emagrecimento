// ============================================================================
//  zipador.js — junta os takes num UNICO arquivo pra ele mandar pelo Telegram.
//
//  Por que um zip: na pagina publica (GitHub Pages) nao existe servidor pra
//  receber nada. Entao ele grava no 3G, aperta um botao e manda UM arquivo
//  pra mim. Oito arquivos soltos no celular ele nao vai achar nem mandar.
//
//  Sem biblioteca nenhuma: zip "store" (sem compressao). O audio em Opus ja
//  esta comprimido — comprimir de novo nao ganharia quase nada e exigiria
//  carregar um deflate aqui dentro.
// ============================================================================
'use strict';

window.Zip = (function () {

  // tabela do CRC-32, feita uma vez
  const TAB = (function () {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(u8) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = TAB[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  // hora no formato do DOS, que e o que o zip guarda
  function horaDos(d) {
    const hora = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) |
                 ((Math.floor(d.getSeconds() / 2)) & 31);
    const data = (((d.getFullYear() - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) |
                 (d.getDate() & 31);
    return { hora: hora, data: data };
  }

  async function paraBytes(v) {
    if (v instanceof Uint8Array) return v;
    if (typeof v === 'string') return new TextEncoder().encode(v);
    if (v instanceof Blob) return new Uint8Array(await v.arrayBuffer());
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
    throw new Error('nao sei zipar isso');
  }

  // itens: [{ nome, dados }]  ->  Blob do zip
  async function criar(itens) {
    const agora = horaDos(new Date());
    const pedacos = [];      // o corpo do zip, em ordem
    const fichas = [];       // o indice (central directory)
    let desloc = 0;

    for (const it of itens) {
      const nome = new TextEncoder().encode(it.nome);
      const dados = await paraBytes(it.dados);
      const soma = crc32(dados);

      const cab = new DataView(new ArrayBuffer(30));
      cab.setUint32(0, 0x04034b50, true);   // assinatura
      cab.setUint16(4, 20, true);           // versao necessaria
      cab.setUint16(6, 0x0800, true);       // nome em UTF-8
      cab.setUint16(8, 0, true);            // metodo 0 = guardado
      cab.setUint16(10, agora.hora, true);
      cab.setUint16(12, agora.data, true);
      cab.setUint32(14, soma, true);
      cab.setUint32(18, dados.length, true);
      cab.setUint32(22, dados.length, true);
      cab.setUint16(26, nome.length, true);
      cab.setUint16(28, 0, true);           // sem extra
      pedacos.push(new Uint8Array(cab.buffer), nome, dados);

      const fi = new DataView(new ArrayBuffer(46));
      fi.setUint32(0, 0x02014b50, true);
      fi.setUint16(4, 20, true);            // feito por
      fi.setUint16(6, 20, true);            // versao necessaria
      fi.setUint16(8, 0x0800, true);
      fi.setUint16(10, 0, true);
      fi.setUint16(12, agora.hora, true);
      fi.setUint16(14, agora.data, true);
      fi.setUint32(16, soma, true);
      fi.setUint32(20, dados.length, true);
      fi.setUint32(24, dados.length, true);
      fi.setUint16(28, nome.length, true);
      fi.setUint16(30, 0, true);            // extra
      fi.setUint16(32, 0, true);            // comentario
      fi.setUint16(34, 0, true);            // disco
      fi.setUint16(36, 0, true);            // atributos internos
      fi.setUint32(38, 0, true);            // atributos externos
      fi.setUint32(42, desloc, true);       // onde comeca o cabecalho local
      fichas.push(new Uint8Array(fi.buffer), nome);

      desloc += 30 + nome.length + dados.length;
    }

    let tamIndice = 0;
    for (const f of fichas) tamIndice += f.length;

    const fim = new DataView(new ArrayBuffer(22));
    fim.setUint32(0, 0x06054b50, true);
    fim.setUint16(4, 0, true);
    fim.setUint16(6, 0, true);
    fim.setUint16(8, itens.length, true);
    fim.setUint16(10, itens.length, true);
    fim.setUint32(12, tamIndice, true);
    fim.setUint32(16, desloc, true);
    fim.setUint16(20, 0, true);

    return new Blob(pedacos.concat(fichas, [new Uint8Array(fim.buffer)]),
                    { type: 'application/zip' });
  }

  return { criar: criar, crc32: crc32 };
})();
