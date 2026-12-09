import { afterEach, describe, expect, it } from 'vitest';
import { enviar, enviarCodigoRecuperacao } from '../src/email.js';

// O envio pelo Resend é uma chamada HTTP. Aqui o `fetch` é trocado por um
// dublê para conferir o pedido montado e o tratamento de erro, sem rede.

const fetchOriginal = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = fetchOriginal;
});

function dubleDeFetch(status, corpo) {
  const chamadas = [];
  globalThis.fetch = async (url, opcoes) => {
    chamadas.push({ url: String(url), opcoes });
    return new Response(JSON.stringify(corpo), { status, headers: { 'Content-Type': 'application/json' } });
  };
  return chamadas;
}

const ambienteResend = { RESEND_API_KEY: 're_teste', EMAIL_FROM: 'nao-responda@orderly.tec.br' };

describe('envio de e-mail', () => {
  it('envia pelo Resend com a chave, o remetente e os dois corpos', async () => {
    const chamadas = dubleDeFetch(200, { id: 'msg_1' });
    const resultado = await enviar(ambienteResend, { para: 'cliente@exemplo.com', assunto: 'Oi', texto: 'texto', html: '<p>html</p>' });

    expect(resultado).toEqual({ enviado: true, messageId: 'msg_1' });
    expect(chamadas).toHaveLength(1);
    expect(chamadas[0].url).toBe('https://api.resend.com/emails');
    expect(chamadas[0].opcoes.headers.Authorization).toBe('Bearer re_teste');
    const corpo = JSON.parse(chamadas[0].opcoes.body);
    expect(corpo).toEqual({
      from: 'Postador Pro <nao-responda@orderly.tec.br>',
      to: ['cliente@exemplo.com'],
      subject: 'Oi',
      text: 'texto',
      html: '<p>html</p>'
    });
  });

  it('devolve não enviado quando o Resend recusa', async () => {
    dubleDeFetch(403, { message: 'domínio não verificado' });
    const resultado = await enviar(ambienteResend, { para: 'cliente@exemplo.com', assunto: 'Oi', texto: 't', html: 'h' });
    expect(resultado).toEqual({ enviado: false, motivo: 'domínio não verificado' });
  });

  it('não chama nada sem EMAIL_FROM', async () => {
    const chamadas = dubleDeFetch(200, {});
    const resultado = await enviar({ RESEND_API_KEY: 're_teste' }, { para: 'a@b.com', assunto: 'x', texto: 'x', html: 'x' });
    expect(resultado.enviado).toBe(false);
    expect(chamadas).toHaveLength(0);
  });

  it('o e-mail do código traz o código no assunto e no corpo', async () => {
    const chamadas = dubleDeFetch(200, { id: 'msg_2' });
    const resultado = await enviarCodigoRecuperacao(ambienteResend, { email: 'cliente@exemplo.com', codigo: '048213' });
    expect(resultado).toEqual({ enviado: true });
    const corpo = JSON.parse(chamadas[0].opcoes.body);
    expect(corpo.subject).toContain('048213');
    expect(corpo.text).toContain('Seu código: 048213');
    expect(corpo.text).toContain('15 minutos');
  });
});
