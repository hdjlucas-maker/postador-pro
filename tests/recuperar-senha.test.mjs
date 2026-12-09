import test from 'node:test';
import assert from 'node:assert/strict';

// Esqueci minha senha na extensão: as duas chamadas vão para as rotas certas,
// com o corpo certo, e não gravam token (recuperar a senha não faz login).
// O módulo real roda com chrome.storage e fetch simulados, sem rede.

let armazenado = {};

globalThis.chrome = {
  storage: {
    local: {
      get(chaves, cb) {
        const resultado = {};
        for (const chave of [].concat(chaves)) {
          if (chave in armazenado) resultado[chave] = armazenado[chave];
        }
        cb(resultado);
      },
      set(objeto, cb) {
        Object.assign(armazenado, objeto);
        if (cb) cb();
      },
      remove(chaves, cb) {
        for (const chave of [].concat(chaves)) delete armazenado[chave];
        if (cb) cb();
      }
    }
  }
};

const licenca = await import('../extensao/lib/licenca.js');
const { CONFIG } = await import('../extensao/lib/config.js');

function servidor(corpo, status = 200) {
  const chamadas = [];
  globalThis.fetch = async (url, opcoes) => {
    chamadas.push({ url, metodo: opcoes.method, corpo: opcoes.body ? JSON.parse(opcoes.body) : null });
    return { ok: status >= 200 && status < 300, status, json: async () => corpo };
  };
  return chamadas;
}

test('pedir código chama /recuperar-codigo com o e-mail', async () => {
  armazenado = {};
  const chamadas = servidor({ ok: true, mensagem: 'Enviamos um código.' });
  const dados = await licenca.pedirCodigoRecuperacao('cliente@exemplo.com');

  assert.equal(dados.mensagem, 'Enviamos um código.');
  assert.equal(chamadas.length, 1);
  assert.equal(chamadas[0].url, `${CONFIG.API_BASE}/api/extensao/recuperar-codigo`);
  assert.equal(chamadas[0].metodo, 'POST');
  assert.deepEqual(chamadas[0].corpo, { email: 'cliente@exemplo.com' });
});

test('redefinir com código envia e-mail, código e nova senha, sem gravar token', async () => {
  armazenado = {};
  const chamadas = servidor({ ok: true, mensagem: 'Senha redefinida.' });
  await licenca.redefinirSenhaComCodigo({ email: 'cliente@exemplo.com', codigo: '048213', novaSenha: 'senha-nova-segura' });

  assert.equal(chamadas[0].url, `${CONFIG.API_BASE}/api/extensao/redefinir-com-codigo`);
  assert.deepEqual(chamadas[0].corpo, { email: 'cliente@exemplo.com', codigo: '048213', novaSenha: 'senha-nova-segura' });
  // Nada foi gravado no navegador: nenhum token, nenhum estado de login.
  assert.equal(JSON.stringify(armazenado).includes('token'), false);
});

test('código errado devolve a mensagem do servidor', async () => {
  armazenado = {};
  servidor({ erro: 'Código inválido ou expirado. Peça um novo código.' }, 400);
  await assert.rejects(
    licenca.redefinirSenhaComCodigo({ email: 'cliente@exemplo.com', codigo: '000000', novaSenha: 'senha-nova-segura' }),
    erro => erro.status === 400 && erro.message === 'Código inválido ou expirado. Peça um novo código.'
  );
});
