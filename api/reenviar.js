/* Reenvio das mensagens de pedido que não chegaram (ex.: conta da Meta bloqueada por pagamento).

   GET  /api/reenviar?k=CHAVE&desde=2026-11-29            → só lista o que falta (não envia nada)
   POST /api/reenviar?k=CHAVE&desde=2026-11-29&enviar=1   → envia

   Regras:
   - Pedido já ENVIADO (com rastreio)  → manda só o aviso de envio (não faz sentido "pedido confirmado" agora).
   - Pedido pago e ainda não enviado   → manda a confirmação.
   - Pula quem já recebeu (registro com status enviada/entregue/lida para o mesmo tipo e pedido).
   - Trava curta por pedido no Redis: duas chamadas ao mesmo tempo não mandam em dobro.
   - Testa a primeira mensagem antes de mandar o resto: se a Meta recusar (ainda bloqueada), para.
   - Carrinho abandonado fica de fora. */

export const config = { maxDuration: 300 };

import { listarEnvios } from './_registro.js';
import { enviarTemplate, normalizarTelefone, primeiroNome, montarLinkRastreio } from './webhook.js';

async function redis(comando) {
  const url = process.env.UPSTASH_REDIS_REST_URL, token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(comando)
  });
  return (await r.json().catch(() => ({}))).result;
}

async function nuvem(caminho) {
  const r = await fetch(`https://api.tiendanube.com/v1/${process.env.NUVEMSHOP_STORE_ID}${caminho}`, {
    headers: {
      Authentication: `bearer ${process.env.NUVEMSHOP_ACCESS_TOKEN}`,
      'User-Agent': 'Use Arcanju (contato@usearcanju.com.br)',
      'Content-Type': 'application/json'
    }
  });
  if (r.status === 404) return [];
  if (!r.ok) throw new Error(`Nuvemshop ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

const CAMPOS = 'id,number,contact_name,contact_email,contact_phone,customer,shipping_address,payment_status,paid_at,'
  + 'shipping_status,shipped_at,status,shipping_tracking_number,shipping_tracking_url';

async function pedidosDesde(desdeISO) {
  const todos = [];
  for (let pagina = 1; pagina <= 10; pagina++) {
    const lote = await nuvem(`/orders?updated_at_min=${encodeURIComponent(desdeISO)}&per_page=200&page=${pagina}&fields=${CAMPOS}`);
    if (!Array.isArray(lote) || !lote.length) break;
    todos.push(...lote);
    if (lote.length < 200) break;
  }
  return todos;
}

export default async function handler(req, res) {
  const u = new URL(req.url, 'http://x');
  const chaves = [process.env.ADMIN_KEY, process.env.WEBHOOK_SECRET, process.env.PAINEL_KEY].filter(Boolean);
  if (!chaves.includes(u.searchParams.get('k'))) return res.status(401).json({ erro: 'Não autorizado' });

  const desdeTxt = u.searchParams.get('desde') || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desdeTxt)) return res.status(400).json({ erro: 'Informe desde=AAAA-MM-DD' });
  const desde = new Date(desdeTxt + 'T00:00:00-03:00');
  const enviar = req.method === 'POST' && u.searchParams.get('enviar') === '1';

  try {
    const [pedidos, envios] = await Promise.all([pedidosDesde(desde.toISOString()), listarEnvios(500)]);
    const recebeu = new Set(envios.filter((e) => e.status !== 'falhou').map((e) => `${e.tipo}|${e.pedido}`));

    const fila = [];
    for (const p of pedidos) {
      if (p.status === 'cancelled' || p.payment_status !== 'paid') continue;
      const enviado = p.shipping_status === 'shipped' && p.shipped_at && new Date(p.shipped_at) >= desde;
      const pagoNoPeriodo = p.paid_at && new Date(p.paid_at) >= desde;
      const numero = String(p.number);
      if (enviado && !recebeu.has(`Pedido enviado|${numero}`)) fila.push({ tipo: 'Pedido enviado', p });
      else if (!enviado && p.shipping_status !== 'shipped' && pagoNoPeriodo && !recebeu.has(`Pedido confirmado|${numero}`))
        fila.push({ tipo: 'Pedido confirmado', p });
    }
    fila.sort((a, b) => a.p.number - b.p.number);

    const resultado = [];
    let testada = false;
    for (const { tipo, p } of fila) {
      const numero = String(p.number);
      const telefone = normalizarTelefone(p.contact_phone || (p.customer && p.customer.phone) || (p.shipping_address && p.shipping_address.phone));
      const item = { tipo, pedido: numero, nome: primeiroNome(p.contact_name || (p.customer && p.customer.name)) };
      if (!telefone) { resultado.push({ ...item, situacao: 'sem telefone válido' }); continue; }
      if (!enviar) { resultado.push({ ...item, situacao: 'vai reenviar' }); continue; }

      const trava = await redis(['SET', `wa:reenvio:${tipo}:${numero}`, '1', 'NX', 'EX', '600']);
      if (!trava) { resultado.push({ ...item, situacao: 'já reenviado antes' }); continue; }
      const email = p.contact_email || (p.customer && p.customer.email) || '—';
      let resp;
      try {
        if (tipo === 'Pedido enviado') {
          resp = await enviarTemplate(telefone, process.env.TEMPLATE_ENVIO, [item.nome, numero, email, montarLinkRastreio(p)]);
        } else {
          resp = await enviarTemplate(telefone, process.env.TEMPLATE_CONFIRMACAO, [item.nome, numero, email]);
        }
        resultado.push({ ...item, situacao: 'reenviada' });
        if (!testada) {                    // espera o retorno da Meta sobre a 1ª antes de seguir
          testada = true;
          const id = resp && resp.messages && resp.messages[0] && resp.messages[0].id;
          await new Promise((r) => setTimeout(r, 9000));
          const reg = id ? JSON.parse((await redis(['GET', `wa:msg:${id}`])) || '{}') : {};
          resultado[resultado.length - 1].statusMeta = reg.status || 'sem retorno ainda';
          if (reg.status === 'falhou') {
            resultado[resultado.length - 1].situacao = 'falhou de novo';
            resultado[resultado.length - 1].erro = reg.erro;
            break;
          }
        }
      } catch (e) {
        await redis(['DEL', `wa:reenvio:${tipo}:${numero}`]);   // libera para tentar de novo
        resultado.push({ ...item, situacao: 'erro', erro: String(e.message).slice(0, 300) });
        if (/131042|payment/i.test(String(e.message))) break;    // conta ainda bloqueada: para tudo
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ desde: desdeTxt, enviou: enviar, total: resultado.length, resultado });
  } catch (e) {
    return res.status(500).json({ erro: e.message });
  }
}
