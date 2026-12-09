'use strict';

import { Hono } from 'hono';
import * as configMod from '../config.js';
import * as auth from '../auth.js';
import * as security from '../security.js';
import * as billing from '../billing.js';
import * as log from '../log.js';
import * as db from '../db.js';
import * as ia from '../ia.js';
import * as email from '../email.js';
import * as crypto from '../crypto.js';
import * as helpers from './helpers.js';

// Rotas consumidas pela extensão. Aqui não entra campanha, imagem, destino nem
// histórico: tudo isso vive no `chrome.storage` e no IndexedDB do navegador do
// cliente. O servidor responde três coisas — quem é o usuário, até quando a
// licença vale, e onde pagar.
//
// Nenhuma rota recebe `env` por argumento: o app é montado uma vez no módulo e
// o objeto de ambiente pertence à requisição, então cada handler lê `c.env`.

// Nota a partir da qual a avaliação do cliente entra publicada direto na
// janela "Avaliar ferramenta". Abaixo disso (1 a 3), espera aprovação no
// painel do administrador.
const NOTA_PUBLICA_DIRETA = 4;


function resumoLicenca(env, user) {
  const adm = auth.eAdmin(user, env);
  const limites = auth.limitesDoPlano(env, user);
  const expiracao = user.dataExpiracao ? new Date(user.dataExpiracao) : null;
  const fimAvaliacao = user.trialFim ? new Date(user.trialFim) : null;
  const valida = d => d && !Number.isNaN(d.getTime());

  return {
    email: user.email,
    nome: user.nome,
    // Administrador não expira: para a extensão ele aparece como Pro
    // permanente, sem data de fim e com os limites do Pro.
    plano: adm ? 'pro' : user.plano,
    tipoPlano: user.tipoPlano || null,
    statusPagamento: user.statusPagamento,
    expiraEm: valida(expiracao) ? expiracao.toISOString() : null,
    avaliacaoAte: !adm && valida(fimAvaliacao) ? fimAvaliacao.toISOString() : null,
    limites: {
      gruposPorDia: limites.gruposPorDia,
      campanhasAtivas: limites.campanhasAtivas,
      destinosPorCampanha: limites.destinosPorCampanha,
      // A extensão mostra a cota certa do gerador de IA conforme o plano.
      iaGeracoesDia: limites.iaGeracoesDia
    }
  };
}

// Código de 6 números sorteado pela Web Crypto (não `Math.random`). O
// descarte acima de 4.294.000.000 evita viés no resto da divisão.
function gerarCodigo() {
  const numero = new Uint32Array(1);
  do {
    globalThis.crypto.getRandomValues(numero);
  } while (numero[0] >= 4294000000);
  return String(numero[0] % 1000000).padStart(6, '0');
}

// O código fica guardado só como hash, junto com a conta: o mesmo código em
// duas contas gera hashes diferentes e não colide no índice único da tabela.
function hashDoCodigo(userId, codigo) {
  return crypto.sha256Hex(`codigo:${userId}:${codigo}`);
}

function porConta(c) {
  return c.get('user')?._id || 'desconhecido';
}

function criar() {
  const app = new Hono();

  // Público: a extensão precisa dos preços e dos limites antes de o usuário criar
  // conta, para montar a vitrine. Não devolve nada de usuário.
  app.get('/planos', c => {
    const cfg = configMod.config(c.env);
    return c.json({
      planos: Object.values(cfg.PLANS).map(p => ({ id: p.id, nome: p.name, preco: p.price, dias: p.days })),
      limites: cfg.PLAN_LIMITS,
      avaliacaoDias: cfg.TRIAL_DAYS,
      pago: Boolean(cfg.INFINITEPAY_HANDLE)
    });
  });

  // Público no acesso, restrito na origem: a extensão autorizada faz login com
  // e-mail e senha e recebe um token. A resposta nunca traz a senha nem o hash,
  // e o token fica guardado só como SHA-256 no servidor.
  app.post('/login', security.limiteD1('extensaoLogin', { max: 10 }), async c => {
    const env = c.env;
    const body = await c.req.json().catch(() => ({}));
    const user = await auth.autenticar(env, { email: body.email, senha: body.senha });

    const token = await auth.criarTokenExtensao(env, user._id);
    const estado = auth.estadoDeAcesso(env, user);

    log.info('extensao_login', { userId: user._id, status: estado.status });

    return c.json({
      token,
      expiraEm: auth.tokenDeExtensaoExpiracao(env).toISOString(),
      acesso: estado,
      licenca: resumoLicenca(env, user)
    });
  });

  app.post('/cadastro', security.limiteD1('extensaoCadastro', { max: 5 }), async c => {
    const env = c.env;
    const body = await c.req.json().catch(() => ({}));
    const user = await auth.registrar(env, body);

    const token = await auth.criarTokenExtensao(env, user._id);
    const estado = auth.estadoDeAcesso(env, user);

    return c.json(
      {
        token,
        expiraEm: auth.tokenDeExtensaoExpiracao(env).toISOString(),
        acesso: estado,
        licenca: resumoLicenca(env, user)
      },
      201
    );
  });

  // Esqueci minha senha (extensão), passo 1: manda um código de 6 números para
  // o e-mail. A resposta é a mesma para e-mail cadastrado ou não, para não
  // revelar quem tem conta. Limites: por IP (rota) e por conta (pedidos por
  // hora), para ninguém encher a caixa de um cliente.
  app.post('/recuperar-codigo', security.limiteD1('recuperarCodigo', { max: 5 }), async c => {
    const env = c.env;
    const cfg = configMod.config(env);
    const body = await c.req.json().catch(() => ({}));
    const emailRecebido = auth.normalizarEmail(body.email);
    const resposta = {
      ok: true,
      mensagem: `Se o e-mail estiver cadastrado, enviamos um código de 6 números. Ele vale por ${cfg.RESET_CODIGO_MINUTOS} minutos.`
    };

    if (!auth.emailValido(emailRecebido)) return c.json(resposta);

    const user = await db.users_porEmail(env, emailRecebido);
    if (!user || user.bloqueado) return c.json(resposta);

    const cota = await db.rateLimit_atingir(
      env,
      'recuperarCodigoConta',
      user._id,
      cfg.JANELAS_RATE_LIMIT.recuperarCodigoConta,
      cfg.RESET_CODIGO_PEDIDOS_POR_HORA
    );
    if (!cota.permitido) {
      log.warn('codigo_recuperacao_limite', { userId: user._id });
      return c.json(resposta);
    }

    const codigo = gerarCodigo();
    await db.resets_inserir(env, {
      tokenHash: await hashDoCodigo(user._id, codigo),
      userId: user._id,
      criadoEm: new Date(),
      expiraEm: new Date(Date.now() + cfg.RESET_CODIGO_MINUTOS * 60000),
      usadoEm: null
    });

    const envio = await email.enviarCodigoRecuperacao(env, { email: user.email, codigo });
    if (!envio.enviado && envio.codigo && env.EXPOSIR_LINK_REDEFINICAO && !cfg.IS_PROD) {
      resposta.codigoDev = envio.codigo;
    }

    return c.json(resposta);
  });

  // Passo 2: confere o código e grava a nova senha. Erra demais na mesma
  // conta, a conta fica uma hora sem aceitar código (os pedidos novos também
  // não passam do limite por hora). Trocar a senha anula os outros códigos,
  // derruba as sessões e libera a trava de login por senha errada.
  app.post('/redefinir-com-codigo', security.limiteD1('redefinirCodigo', { max: 20 }), async c => {
    const env = c.env;
    const cfg = configMod.config(env);
    const body = await c.req.json().catch(() => ({}));
    const emailRecebido = auth.normalizarEmail(body.email);
    const codigo = String(body.codigo || '').replace(/\D/g, '');
    const novaSenha = String(body.novaSenha || '');
    const invalido = () =>
      Object.assign(new Error('Código inválido ou expirado. Peça um novo código.'), { status: 400 });

    if (!auth.forcaSenha(novaSenha)) {
      throw Object.assign(new Error('A senha precisa ter pelo menos 8 caracteres.'), { status: 400 });
    }
    if (!auth.emailValido(emailRecebido) || codigo.length !== 6) throw invalido();

    const user = await db.users_porEmail(env, emailRecebido);
    if (!user || user.bloqueado) throw invalido();

    const tentativas = await db.rateLimit_atingir(
      env,
      'codigoTentativasConta',
      user._id,
      cfg.JANELAS_RATE_LIMIT.codigoTentativasConta,
      cfg.RESET_CODIGO_TENTATIVAS
    );
    if (!tentativas.permitido) {
      log.warn('codigo_recuperacao_tentativas', { userId: user._id });
      throw Object.assign(new Error('Muitas tentativas com código errado. Aguarde uma hora e peça um novo código.'), {
        status: 429
      });
    }

    const registro = await db.resets_porTokenHash(env, await hashDoCodigo(user._id, codigo));
    if (!registro || registro.userId !== user._id || registro.usadoEm || new Date(registro.expiraEm) <= new Date()) {
      throw invalido();
    }

    await db.users_atualizar(env, user._id, {
      senhaHash: await crypto.hasharSenha(novaSenha, cfg.PBKDF2_ITERACOES),
      senhaAlteradaEm: new Date()
    });
    await db.users_removerCampos(env, user._id, ['loginFalhas', 'bloqueadoAte']);
    await db.resets_anularDoUsuario(env, user._id);
    await db.sessions_removerPorUsuario(env, user._id);

    log.info('senha_redefinida_codigo', { userId: user._id });
    return c.json({ ok: true, mensagem: 'Senha redefinida. Entre com o seu e-mail e a nova senha.' });
  });

  // Token válido, licença vencida ainda responde: a extensão precisa saber que
  // está expirada para mostrar a tela de assinatura, e não um erro.
  app.get('/licenca', auth.exigirToken(), c =>
    c.json({ acesso: c.get('acesso'), licenca: resumoLicenca(c.env, c.get('user')) })
  );

  app.post('/sair', auth.exigirToken(), async c => {
    await auth.encerrarToken(c);
    return c.json({ ok: true });
  });

  app.post('/checkout', auth.exigirToken(), security.limiteD1('checkout', { max: 10, chave: porConta }), async c => {
    const env = c.env;
    const body = await c.req.json().catch(() => ({}));
    const url = await billing.criarCheckout(env, c.req.raw, c.get('user'), String(body.plano || ''));
    return c.json({ url });
  });

  // Reconciliação: se o webhook se perdeu, a extensão pergunta ao voltar do
  // checkout. Sem token válido não sai nada, e a consulta à InfinitePay acontece
  // no servidor, não no navegador.
  app.post('/reconciliar', auth.exigirToken(), security.limiteD1('reconciliar', { max: 20, chave: porConta }), async c => {
    const env = c.env;
    const resultado = await billing.reconciliar(env, c.get('user'));
    // O usuário foi lido antes de a reconciliação rodar. Se ela aplicou um
    // pagamento, a licença mudou agora: reler para devolver o estado novo.
    const user = resultado.aplicados ? await db.users_porId(env, c.get('user')._id) : c.get('user');

    return c.json({
      ...resultado,
      acesso: auth.estadoDeAcesso(env, user),
      licenca: resumoLicenca(env, user)
    });
  });

  // Limite diário server-side: a extensão consulta antes de publicar e o servidor
  // incrementa somente quando a publicação é confirmada. Isso impede que quem
  // editar a extensão localmente passe do limite do plano — e, com acesso
  // exigido (402 quando vencido), o vencido não consegue nem contar publicação.
  app.get('/publicacao/hoje', auth.exigirTokenComAcesso(), async c => {
    const env = c.env;
    const user = c.get('user');
    const hoje = new Date().toISOString().slice(0, 10);
    const limites = auth.limitesDoPlano(env, user);
    const contador = await db.publicacoes_contarHoje(env, user._id, hoje);
    return c.json({
      hoje,
      limite: limites.gruposPorDia,
      contador,
      restante: Math.max(0, limites.gruposPorDia - contador),
      pode: contador < limites.gruposPorDia
    });
  });

  // Incrementa o contador de hoje de forma atômica. Só avança se o contador
  // atual for menor que o limite do plano, então requisições duplicadas ou
  // simultâneas nunca ultrapassam o teto.
  app.post('/publicacao', auth.exigirTokenComAcesso(), security.limiteD1('publicacao', { max: 60, chave: porConta }), async c => {
    const env = c.env;
    const user = c.get('user');
    const hoje = new Date().toISOString().slice(0, 10);
    const limites = auth.limitesDoPlano(env, user);
    const resultado = await db.publicacoes_incrementarHoje(env, user._id, hoje, limites.gruposPorDia);

    if (!resultado.ok) {
      log.warn('limite_diario_atingido', { userId: user._id, hoje, limite: limites.gruposPorDia });
      return c.json({ ok: false, erro: 'Limite diário atingido. A fila foi pausada para proteger sua conta.' }, 429);
    }

    log.info('publicacao_registrada', { userId: user._id, hoje, contador: resultado.contador, limite: limites.gruposPorDia });
    return c.json({
      ok: true,
      hoje,
      limite: limites.gruposPorDia,
      contador: resultado.contador,
      restante: Math.max(0, limites.gruposPorDia - resultado.contador)
    });
  });

  // Gera três variações de mensagem com a IA da Cloudflare (binding `AI`).
  // A conta precisa ter acesso válido (a avaliação conta) e a cota por plano
  // fica no D1, por conta e a cada 24 h: menos gerações na avaliação
  // (`LIMIT_TRIAL_IA_GERACOES`) e mais no Pro (`LIMIT_PRO_IA_GERACOES`).
  app.post('/gerar-textos', auth.exigirTokenComAcesso(), security.limiteD1('gerarTextos', {
    chave: porConta,
    max: c => auth.limitesDoPlano(c.env, c.get('user')).iaGeracoesDia,
    mensagem: c => c.get('acesso').status === 'pro'
      ? 'Você já usou as gerações de texto de hoje. Tente novamente amanhã ou escreva as mensagens manualmente.'
      : 'Você já usou as gerações de texto de hoje na avaliação. Assine um plano para liberar mais gerações.'
  }), async c => {
    const body = await c.req.json().catch(() => ({}));

    const produto = helpers.texto(body.produto, 'o produto ou serviço', { max: 120 });
    const beneficios = helpers.texto(body.beneficios, 'os benefícios', { obrigatorio: false, max: 500 });
    const publico = helpers.texto(body.publico, 'o público', { obrigatorio: false, max: 160 });
    const link = helpers.texto(body.link, 'o link', { obrigatorio: false, max: 300 });
    if (link && !/^https?:\/\//i.test(link)) {
      throw helpers.erroDeValidacao('O link precisa começar com http:// ou https://.');
    }

    const textos = await ia.gerarTextos(c.env, {
      produto,
      beneficios,
      publico,
      link,
      tom: body.tom,
      objetivo: body.objetivo
    });

    log.info('textos_gerados', { userId: c.get('user')._id, quantidade: textos.length });
    return c.json({ textos });
  });

  // Avaliações exibidas na janela "Avaliar ferramenta". Público de propósito:
  // quem ainda não entrou também vê o que os clientes estão dizendo. Nota alta
  // (4 ou 5) entra publicada na hora; nota baixa (1 a 3) espera aprovação no
  // painel — o administrador decide o que aparece, e pode ocultar depois.
  app.get('/avaliacoes', security.limiteD1('avaliacoes', { max: 120 }), async c => {
    const resumo = await db.avaliacoes_resumo(c.env);
    return c.json({
      media: resumo.media,
      total: resumo.total,
      avaliacoes: resumo.avaliacoes.map(a => ({
        nome: a.nome,
        nota: a.nota,
        comentario: a.comentario,
        criadoEm: a.criadoEm
      }))
    });
  });

  // Envio exige conta (Bearer). O nome exibido é só o primeiro nome da conta,
  // por privacidade, e uma avaliação por conta: reenviar atualiza a anterior e
  // ela volta para revisão.
  app.post('/avaliacao', auth.exigirToken(), security.limiteD1('avaliacao', { max: 5, chave: porConta }), async c => {
    const env = c.env;
    const user = c.get('user');
    const corpo = await c.req.json().catch(() => ({}));

    const nota = Math.round(Number(corpo.nota));
    if (!Number.isInteger(nota) || nota < 1 || nota > 5) {
      return c.json({ erro: 'Escolha uma nota de 1 a 5.' }, 400);
    }

    const comentario = String(corpo.comentario || '').trim().slice(0, 500);
    const nome = String(user.nome || '').trim().split(/\s+/)[0] || 'Cliente';

    await db.avaliacoes_salvar(env, {
      userId: user._id,
      nome,
      nota,
      comentario,
      aprovada: nota >= NOTA_PUBLICA_DIRETA
    });
    log.info('avaliacao_registrada', { userId: user._id, nota });
    return c.json({ ok: true });
  });

  return app;
}

export { criar, resumoLicenca };
