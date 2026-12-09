import test from 'node:test';
import assert from 'node:assert/strict';

// Regressão de 08/12/2026: depois de "Encerrar campanha", nenhuma outra
// campanha publicava e nenhum erro aparecia. O encerramento grava a execução
// como `encerrada` + `pausada: true`, e a fila recusava tudo enquanto a
// execução estivesse pausada; o botão Retomar fica escondido quando a fase é
// `encerrada`, então não havia saída. Iniciar uma campanha (clique em
// INICIAR PUBLICAÇÃO ou "Usar novamente") precisa começar uma execução nova.
//
// O service worker roda com chrome.storage, alarmes e fetch simulados. O
// servidor responde "licença sem permissão" de propósito: isso prova que a
// fila passou da trava de pausa e chegou à consulta de licença, sem abrir
// nenhuma aba do Facebook.

let armazenado = {};
let ouvinteMensagens = null;
let ouvinteAlarmes = null;

globalThis.chrome = {
  runtime: {
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
    onMessage: { addListener(fn) { ouvinteMensagens = fn; } }
  },
  alarms: {
    create: async () => {},
    clear: async () => {},
    onAlarm: { addListener(fn) { ouvinteAlarmes = fn; } }
  },
  storage: {
    local: {
      get(chaves, cb) {
        const resultado = {};
        for (const chave of [].concat(chaves)) {
          if (chave in armazenado) resultado[chave] = structuredClone(armazenado[chave]);
        }
        cb(resultado);
      },
      set(objeto, cb) {
        Object.assign(armazenado, structuredClone(objeto));
        if (cb) cb();
      },
      remove(chaves, cb) {
        for (const chave of [].concat(chaves)) delete armazenado[chave];
        if (cb) cb();
      }
    }
  }
};

globalThis.fetch = async () => ({
  ok: true,
  status: 200,
  json: async () => ({ acesso: { permitido: false, status: 'expirado' }, licenca: { plano: 'trial' } })
});

await import('../extensao/background/service-worker.js');

function enviar(mensagem) {
  return new Promise(resolve => {
    const assincrono = ouvinteMensagens(mensagem, {}, resolve);
    if (!assincrono) resolve(undefined);
  });
}

function campanha(id, status, destinos) {
  return { id, nome: id, status, textos: ['Texto de teste'], destinos, destinosOriginais: destinos, publicado: 0, falhou: 0 };
}

function estadoDepoisDeEncerrar() {
  armazenado = {
    token: 'token-de-teste',
    acesso: { permitido: true, status: 'pro' },
    licenca: { plano: 'pro', limites: { gruposPorDia: 10 } },
    ultimaVerificacao: Date.now(),
    campanhas: [
      campanha('encerrada-antes', 'encerrada', ['111', '222']),
      campanha('nova', 'ativa', ['333'])
    ],
    execucao: {
      fase: 'encerrada',
      pausada: true,
      proximaEm: 0,
      campanhaId: 'encerrada-antes',
      mensagem: 'Campanha encerrada. Nenhum novo grupo será iniciado.'
    },
    proximaPublicacaoEm: 0
  };
}

const MENSAGEM_PAUSA = 'A fila está pausada porque o Facebook exibiu um aviso. Verifique o Facebook antes de retomar.';

test('depois de encerrar uma campanha, iniciar outra passa da trava de pausa', async () => {
  estadoDepoisDeEncerrar();
  const resposta = await enviar({ tipo: 'processar-agora' });

  assert.notEqual(resposta.erro, MENSAGEM_PAUSA, 'a fila continuou presa na execução encerrada');
  assert.equal(resposta.erro, 'Sua avaliação ou licença não permite publicar no momento.');
});

test('Retomar não reabre uma execução encerrada', async () => {
  estadoDepoisDeEncerrar();
  // O alarme "processar-fila" chama a fila sem clique (forcar = false); aqui
  // isso é simulado pelo retomar, que também não pode passar do encerramento.
  await enviar({ tipo: 'retomar-campanha' });
  assert.equal(armazenado.execucao.fase, 'encerrada');
  assert.equal(armazenado.execucao.pausada, true);
});

test('a execução nova começa sem a pausa da campanha encerrada', async () => {
  estadoDepoisDeEncerrar();
  // Licença liberada e limite do dia esgotado no servidor: a fila chega
  // até a consulta do limite, depois da trava, sem abrir aba nenhuma.
  globalThis.fetch = async url => ({
    ok: true,
    status: 200,
    json: async () => String(url).includes('/publicacao/hoje')
      ? { pode: false }
      : { acesso: { permitido: true, status: 'pro' }, licenca: { plano: 'pro', limites: { gruposPorDia: 10 } } }
  });
  const resposta = await enviar({ tipo: 'processar-agora' });
  assert.match(resposta.erro, /Limite diário/);
  assert.notEqual(armazenado.execucao.fase, 'encerrada');
});

test('campanha agendada que chega na hora abre execução nova depois de um encerramento', async () => {
  estadoDepoisDeEncerrar();
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ acesso: { permitido: false, status: 'expirado' }, licenca: { plano: 'trial' } })
  });
  await ouvinteAlarmes({ name: 'campanha-nova' });
  assert.notEqual(armazenado.execucao.fase, 'encerrada');
});

test('o alarme de cada minuto não reabre a execução encerrada', async () => {
  estadoDepoisDeEncerrar();
  await ouvinteAlarmes({ name: 'processar-fila' });
  assert.equal(armazenado.execucao.fase, 'encerrada');
});

test('pausa de verdade (aviso do Facebook) continua barrando o início', async () => {
  estadoDepoisDeEncerrar();
  armazenado.execucao = { fase: 'erro', pausada: true, campanhaId: 'nova', mensagem: 'O Facebook exibiu um aviso.' };
  const resposta = await enviar({ tipo: 'processar-agora' });

  assert.equal(resposta.erro, MENSAGEM_PAUSA);
});
