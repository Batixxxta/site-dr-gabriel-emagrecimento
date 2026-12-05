// ============================================================================
//  cofre.js — onde o take fica guardado DE VERDADE, no proprio celular.
//
//  Por que isto existe: em 04/12/2026 o doutor Gabriel gravou 8 falas, eu pedi
//  pra ele recarregar a pagina e TRES gravacoes sumiram. O motivo e simples: o
//  blob do take vivia so na memoria do navegador, e o localStorage guardava
//  apenas "esta aprovada". Recarregou, voltou a aprovacao sem o audio.
//
//  IndexedDB guarda o blob em disco, no celular. Sobrevive a recarregar, a
//  fechar a aba e a ficar sem internet — que e exatamente o caso dele dublando
//  no 3G, longe de casa.
//
//  Chave: "<projeto>:<id da fala>".
// ============================================================================
'use strict';

window.Cofre = (function () {
  const NOME = 'dublagem';
  const LOJA = 'takes';
  const VERSAO = 1;
  let bd = null;

  function temIDB() {
    try { return !!window.indexedDB; } catch (e) { return false; }
  }

  function abrir() {
    return new Promise((ok, falha) => {
      if (bd) return ok(bd);
      if (!temIDB()) return falha(new Error('este navegador nao tem IndexedDB'));
      const p = indexedDB.open(NOME, VERSAO);
      p.onupgradeneeded = () => {
        const d = p.result;
        if (!d.objectStoreNames.contains(LOJA)) d.createObjectStore(LOJA, { keyPath: 'chave' });
      };
      p.onsuccess = () => { bd = p.result; ok(bd); };
      p.onerror = () => falha(p.error || new Error('nao consegui abrir o cofre'));
      p.onblocked = () => falha(new Error('cofre bloqueado por outra aba'));
    });
  }

  function transacao(modo) {
    return abrir().then((d) => d.transaction(LOJA, modo).objectStore(LOJA));
  }

  function pedir(req) {
    return new Promise((ok, falha) => {
      req.onsuccess = () => ok(req.result);
      req.onerror = () => falha(req.error || new Error('o cofre recusou'));
    });
  }

  // reg = { blob, nota, forcada, bytes, em }
  async function guardar(projeto, id, reg) {
    const loja = await transacao('readwrite');
    const linha = {
      chave: projeto + ':' + id,
      projeto: projeto,
      id: id,
      blob: reg.blob,
      tipo: (reg.blob && reg.blob.type) || 'audio/webm',
      bytes: (reg.blob && reg.blob.size) || 0,
      nota: reg.nota || null,
      forcada: !!reg.forcada,
      em: new Date().toISOString()
    };
    await pedir(loja.put(linha));
    return linha;
  }

  // marca/desmarca "seguiu sem a nota" sem reescrever o audio
  async function marcarForcada(projeto, id, forcada) {
    const loja = await transacao('readwrite');
    const atual = await pedir(loja.get(projeto + ':' + id));
    if (!atual) return null;
    atual.forcada = !!forcada;
    await pedir(loja.put(atual));
    return atual;
  }

  async function ler(projeto) {
    const loja = await transacao('readonly');
    const tudo = await pedir(loja.getAll());
    return (tudo || []).filter((l) => l.projeto === projeto);
  }

  async function apagar(projeto, id) {
    const loja = await transacao('readwrite');
    await pedir(loja.delete(projeto + ':' + id));
  }

  async function limpar(projeto) {
    const linhas = await ler(projeto);
    for (const l of linhas) await apagar(projeto, l.id);
    return linhas.length;
  }

  // quanto espaco o navegador deixa usar (pra avisar ANTES de encher)
  async function espaco() {
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const e = await navigator.storage.estimate();
        return { usado: e.usage || 0, teto: e.quota || 0 };
      }
    } catch (e) {}
    return null;
  }

  return { guardar, marcarForcada, ler, apagar, limpar, espaco, temIDB };
})();
