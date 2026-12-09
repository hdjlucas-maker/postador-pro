'use strict';

import { CONFIG } from '../lib/config.js';
import * as licenca from '../lib/licenca.js';
import * as armazenamento from '../lib/armazenamento.js';

const $ = id => document.getElementById(id);

const telas = {
  login: $('tela-login'),
  cadastro: $('tela-cadastro'),
  recuperar: $('tela-recuperar'),
  principal: $('tela-principal')
};

function mostrar(tela) {
  for (const chave of Object.keys(telas)) {
    telas[chave].classList.toggle('oculta', chave !== tela);
  }
}

function formatarData(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('pt-BR');
}

function nomePlano(plano) {
  if (plano === 'pro') return 'Pro';
  return 'Avaliação';
}

async function atualizarTelaPrincipal() {
  const estado = await armazenamento.carregarEstado();

  if (!estado.token) {
    mostrar('login');
    return;
  }

  mostrar('principal');

  try {
    const resultado = await licenca.verificarLicenca(true);

    if (!resultado.permitido) {
      $('status-licenca').textContent = 'Licença expirada';
      $('status-licenca').style.color = 'var(--vermelho)';
      $('detalhes-licenca').textContent = 'Assine para voltar a publicar.';
      $('botao-assinar').classList.remove('oculta');
      return;
    }

    const lic = estado.licenca || {};
    const plano = lic.plano === 'pro' ? 'Pro' : 'Avaliação';
    $('status-licenca').textContent = `Plano ${plano}`;
    $('status-licenca').style.color = 'var(--verde)';

    let detalhes = '';
    if (lic.expiraEm) {
      detalhes += `Expira em ${formatarData(lic.expiraEm)}`;
    } else if (lic.avaliacaoAte) {
      detalhes += `Avaliação até ${formatarData(lic.avaliacaoAte)}`;
    }
    if (lic.limites) {
      detalhes += ` · ${lic.limites.gruposPorDia} grupos/dia`;
    }
    $('detalhes-licenca').textContent = detalhes;

    // O botão fica visível para qualquer conta logada: na avaliação ele
    // antecipa a assinatura, no Pro permite renovar e no expirado libera o
    // acesso. Antes ele sumia no plano Pro e não havia como renovar.
    $('botao-assinar').classList.remove('oculta');
  } catch (erro) {
    $('status-licenca').textContent = 'Sem conexão';
    $('status-licenca').style.color = 'var(--texto-suave)';
    $('detalhes-licenca').textContent = 'Verifique sua internet e tente de novo.';
  }
}

$('form-login').addEventListener('submit', async evento => {
  evento.preventDefault();
  $('erro-login').classList.add('oculta');
  try {
    await licenca.login($('login-email').value.trim(), $('login-senha').value);
    await atualizarTelaPrincipal();
    await chrome.runtime.openOptionsPage();
  } catch (erro) {
    $('erro-login').textContent = erro.message || 'Falha no login.';
    $('erro-login').classList.remove('oculta');
  }
});

$('link-cadastro').addEventListener('click', evento => {
  evento.preventDefault();
  mostrar('cadastro');
});

$('link-voltar-login').addEventListener('click', evento => {
  evento.preventDefault();
  mostrar('login');
});

$('form-cadastro').addEventListener('submit', async evento => {
  evento.preventDefault();
  $('erro-cadastro').classList.add('oculta');
  if (!$('cad-consentimento').checked) {
    $('erro-cadastro').textContent = 'Você precisa aceitar os termos de uso.';
    $('erro-cadastro').classList.remove('oculta');
    return;
  }
  try {
    await licenca.cadastro({
      nome: $('cad-nome').value.trim(),
      email: $('cad-email').value.trim(),
      senha: $('cad-senha').value
    });
    await atualizarTelaPrincipal();
    await chrome.runtime.openOptionsPage();
  } catch (erro) {
    $('erro-cadastro').textContent = erro.message || 'Falha ao criar conta.';
    $('erro-cadastro').classList.remove('oculta');
    // E-mail já cadastrado: oferece a recuperação ali mesmo.
    $('esqueci-cadastro').classList.toggle('oculta', erro.status !== 409);
  }
});

// --- Esqueci minha senha: e-mail -> código -> nova senha -----------------

function avisoRecuperar(tipo, texto) {
  $('ok-recuperar').classList.add('oculta');
  $('erro-recuperar').classList.add('oculta');
  if (!tipo) return;
  const alvo = tipo === 'ok' ? $('ok-recuperar') : $('erro-recuperar');
  alvo.textContent = texto;
  alvo.classList.remove('oculta');
}

function abrirRecuperacao(email) {
  $('rec-email').value = email || '';
  $('form-recuperar-email').classList.remove('oculta');
  $('form-recuperar-codigo').classList.add('oculta');
  $('rec-codigo').value = '';
  $('rec-senha').value = '';
  $('rec-senha2').value = '';
  avisoRecuperar(null);
  mostrar('recuperar');
  $('rec-email').focus();
}

async function enviarCodigo() {
  const email = $('rec-email').value.trim();
  if (!email) {
    avisoRecuperar('erro', 'Digite o e-mail da conta.');
    return false;
  }
  $('botao-enviar-codigo').disabled = true;
  avisoRecuperar(null);
  try {
    const dados = await licenca.pedirCodigoRecuperacao(email);
    $('rec-instrucao').textContent = `${dados.mensagem || 'Enviamos um código para o seu e-mail.'} Confira também a caixa de spam. E-mail: ${email}`;
    $('form-recuperar-email').classList.add('oculta');
    $('form-recuperar-codigo').classList.remove('oculta');
    $('rec-codigo').focus();
    return true;
  } catch (erro) {
    avisoRecuperar('erro', erro.message || 'Não foi possível enviar o código.');
    return false;
  } finally {
    $('botao-enviar-codigo').disabled = false;
  }
}

$('link-esqueci').addEventListener('click', evento => {
  evento.preventDefault();
  abrirRecuperacao($('login-email').value.trim());
});

$('link-esqueci-cadastro').addEventListener('click', evento => {
  evento.preventDefault();
  abrirRecuperacao($('cad-email').value.trim());
});

$('link-recuperar-voltar').addEventListener('click', evento => {
  evento.preventDefault();
  mostrar('login');
});

$('form-recuperar-email').addEventListener('submit', evento => {
  evento.preventDefault();
  enviarCodigo();
});

$('link-reenviar').addEventListener('click', evento => {
  evento.preventDefault();
  enviarCodigo().then(enviou => {
    if (enviou) avisoRecuperar('ok', 'Enviamos outro código. Use sempre o mais recente.');
  });
});

$('form-recuperar-codigo').addEventListener('submit', async evento => {
  evento.preventDefault();
  avisoRecuperar(null);
  const email = $('rec-email').value.trim();
  const codigo = $('rec-codigo').value.replace(/\D/g, '');
  const novaSenha = $('rec-senha').value;

  if (codigo.length !== 6) {
    avisoRecuperar('erro', 'O código tem 6 números.');
    return;
  }
  if (novaSenha.length < 8) {
    avisoRecuperar('erro', 'A nova senha precisa ter pelo menos 8 caracteres.');
    return;
  }
  if (novaSenha !== $('rec-senha2').value) {
    avisoRecuperar('erro', 'As duas senhas não são iguais.');
    return;
  }

  $('botao-salvar-senha').disabled = true;
  try {
    const dados = await licenca.redefinirSenhaComCodigo({ email, codigo, novaSenha });
    $('login-email').value = email;
    $('login-senha').value = '';
    $('erro-login').classList.add('oculta');
    $('ok-login').textContent = dados.mensagem || 'Senha redefinida. Entre com a nova senha.';
    $('ok-login').classList.remove('oculta');
    mostrar('login');
    $('login-senha').focus();
  } catch (erro) {
    avisoRecuperar('erro', erro.message || 'Não foi possível trocar a senha.');
  } finally {
    $('botao-salvar-senha').disabled = false;
  }
});

$('link-termos').addEventListener('click', evento => {
  evento.preventDefault();
  chrome.tabs.create({ url: `${CONFIG.API_BASE}/termos.html` });
});

$('botao-sair').addEventListener('click', async () => {
  await licenca.sair();
  mostrar('login');
});

// Assinar / Renovar abre a janela da assinatura (planos mensal e anual,
// verificação de pagamento) sem disparar cobrança direto do popup.
$('botao-assinar').addEventListener('click', () => {
  chrome.windows.create({ url: chrome.runtime.getURL('assinar/assinar.html'), type: 'popup', width: 480, height: 760 });
});

$('botao-campanhas').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

// Ao abrir o popup, mostra o estado atual.
atualizarTelaPrincipal();

// A versão do cabeçalho vem do manifesto; antes era um texto fixo no HTML e
// ficava desatualizado a cada versão publicada.
$('versao').textContent = `v${chrome.runtime.getManifest().version}`;

// Avaliar abre a janela própria da extensão, sem sair da página atual.
$('botao-feedback').addEventListener('click', () => {
  chrome.windows.create({ url: chrome.runtime.getURL('avaliar/avaliar.html'), type: 'popup', width: 480, height: 680 });
});
