// Vigia da Start — roda no GitHub Actions a cada 5 min (ver .github/workflows/vigia.yml).
// Testa cada serviço (até 3 tentativas, para não dar alarme falso), grava mudanças em
// dados/status.json e manda e-mail pela Resend quando um serviço cai ou volta.
//
// 23/10/2026 — alarmes falsos: o caminho GitHub (EUA) → VPS Hostinger dava "sem resposta" por
// 30–60 s, umas 15× por dia, com o servidor funcionando normalmente (o contador do entregador nunca
// reiniciou). Agora: (1) um serviço só é dado como FORA depois de falhar em DUAS rodadas seguidas
// (10 min) — a primeira falha fica como "suspeita" e não manda e-mail; (2) o motivo registra o tipo
// do erro (DNS, conexão recusada, conexão caiu, tempo esgotado) para diagnóstico.
//
// 22/12/2026 — alarmes falsos de novo (97 desde outubro): o entregador e o Atas eram testados direto dos EUA, e só essa rota
// falhava; na mesma hora, a Vercel em São Paulo falava com a mesma VPS sem problema. Agora os dois são testados por São
// Paulo (/api/saude do Start Álbuns) e só contam como FORA se falharem por São Paulo E direto. A falha só da rota dos EUA
// fica em "rota_eua" (7 dias, sem e-mail), que é a prova para o suporte da Hostinger.
import { readFile, writeFile } from "node:fs/promises";

const SITE = process.env.VIGIA_SITE || "https://albuns.startfotos.com.br";
const STATUS_URL = "https://status.startfotos.com.br";
export const SERVICOS = [
  { slug: "site", nome: "Site e painel da equipe", url: `${SITE}/login` },
  { slug: "galeria", nome: "Galeria do formando", url: `${SITE}/api/saude?s=galeria` },
  { slug: "fotos", nome: "Fotos", url: `${SITE}/api/saude?s=fotos` },
  { slug: "escolha", nome: "Escolha de fotos e aprovação", url: `${SITE}/api/saude?s=escolha` },
  { slug: "banco", nome: "Banco de dados", url: `${SITE}/api/saude?s=banco` },
  { slug: "emails", nome: "E-mails", url: `${SITE}/api/saude?s=emails` },
];
// Entregador de fotos na VPS (19/10/2026): só é vigiado quando a variável VIGIA_ENTREGADOR
// (Settings → Secrets and variables → Actions → Variables) tem o endereço, ex.: https://fotos.startfotos.com.br
if (process.env.VIGIA_ENTREGADOR) SERVICOS.push({ slug: "entregador", nome: "Entregador de fotos (VPS)", porSP: "entregador", url: `${process.env.VIGIA_ENTREGADOR.replace(/\/+$/, "")}/saude` });
// Start Atas — monitor dos grupos de WhatsApp das turmas (21/10/2026). Vigiado quando a variável VIGIA_ATAS tem o endereço,
// ex.: https://atas.startfotos.com.br — o /saude responde 503 quando o WhatsApp desconecta, então o alerta avisa isso também.
if (process.env.VIGIA_ATAS) SERVICOS.push({ slug: "atas", nome: "Monitor dos grupos (WhatsApp)", porSP: "atas", url: `${process.env.VIGIA_ATAS.replace(/\/+$/, "")}/saude` });
// Entregas (13/11/2026): o separador da VPS (lê as fotos e reconhece os rostos) e a vitrine (miniaturas com logo).
// O Start Álbuns responde por eles em /api/saude. Enquanto a versão dele não tiver esses testes (resposta 400),
// o vigia simplesmente pula — não vira queda nem e-mail.
SERVICOS.push({ slug: "separador", nome: "Leitura e reconhecimento das fotos (VPS)", url: `${SITE}/api/saude?s=separador`, pula400: true });
SERVICOS.push({ slug: "vitrine", nome: "Vitrine das entregas (VPS)", url: `${SITE}/api/saude?s=vitrine`, pula400: true });
const ARQ = new URL("../dados/status.json", import.meta.url);
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

function motivoDoErro(e) {
  if (e?.name === "TimeoutError") return "Sem resposta do servidor (30 s)";
  const code = e?.cause?.code || e?.code || "";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return `Sem resposta: DNS não resolveu (${code})`;
  if (code === "ECONNREFUSED") return "Sem resposta: conexão recusada (ECONNREFUSED)";
  if (code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET") return `Sem resposta: conexão caiu (${code})`;
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") return `Sem resposta: tempo esgotado na conexão (${code})`;
  if (/CERT|TLS|SSL/i.test(code) || /certificate/i.test(e?.message ?? "")) return `Sem resposta: certificado/TLS (${code || e?.message})`;
  return `Sem resposta do servidor${code ? ` (${code})` : ""}`;
}

async function testar(s) {
  let ultimo = "";
  for (let t = 1; t <= 3; t++) {
    try {
      const r = await fetch(s.url, { signal: AbortSignal.timeout(30_000), headers: { "User-Agent": "vigia-start" }, redirect: "follow" });
      if (r.ok) return { ok: true };
      if (r.status === 400 && s.pula400) return { ok: true, pular: true };
      ultimo = r.status >= 500 ? `Erro no servidor (${r.status})` : `Página respondeu com erro (${r.status})`;
    } catch (e) {
      ultimo = motivoDoErro(e);
    }
    if (t < 3) await espera(15_000);
  }
  return { ok: false, motivo: ultimo };
}

const hora = (iso) => new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
function duracao(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
}
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]));

async function avisar(caiu, servico, linhas, outros) {
  const chave = process.env.RESEND_API_KEY;
  const para = (process.env.ALERTA_EMAIL || "formaturasstart@gmail.com").split(",").map((x) => x.trim()).filter(Boolean);
  const de = process.env.EMAIL_REMETENTE || "Status Start <onboarding@resend.dev>";
  if (!chave) return console.log("[vigia] sem RESEND_API_KEY — e-mail não enviado:", caiu ? "caiu" : "voltou", servico);
  const assunto = caiu ? `🔴 Fora do ar: ${servico}` : `🟢 Voltou: ${servico} (fora por ${linhas[0][1]})`;
  const html = `
<div style="background:#f4f2ee;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#161615">
  <div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden">
    <div style="background:#0e0e0d;color:#f4f2ee;padding:16px 22px;font-weight:900;font-size:20px;letter-spacing:.02em">START <span style="font-weight:400;font-size:11px;letter-spacing:.3em;color:#8f8a82">ALERTA AUTOMÁTICO</span></div>
    <div style="background:${caiu ? "#b4232a" : "#1f8a4c"};color:#fff;padding:13px 22px;font-weight:700;font-size:15px">${caiu ? "🔴" : "🟢"} ${esc(servico)} ${caiu ? "está fora do ar" : "voltou"}</div>
    <div style="padding:18px 22px 22px;font-size:14px;line-height:1.5">
      <p style="margin:0 0 10px">${caiu ? "O vigia testou em duas rodadas seguidas (10 minutos, 3 tentativas em cada) e não teve resposta. Ele continua testando a cada 5 minutos e avisa quando voltar." : "Tudo normal de novo."}</p>
      <table style="width:100%;border-collapse:collapse;margin:10px 0 16px;font-size:13.5px">
        ${[...linhas, ...(outros ? [["Outros serviços", outros]] : [])].map(([k, v]) => `<tr><td style="padding:7px 0;border-bottom:1px solid #e6e2da;color:#6e6961;width:42%">${esc(k)}</td><td style="padding:7px 0;border-bottom:1px solid #e6e2da">${esc(v)}</td></tr>`).join("")}
      </table>
      <a href="${STATUS_URL}" style="display:inline-block;background:#161615;color:#f4f2ee;text-decoration:none;padding:10px 16px;border-radius:8px;font-weight:700;font-size:13.5px">Ver página de status</a>
    </div>
    <div style="padding:10px 22px 16px;font-size:12px;color:#6e6961">Você recebe este e-mail porque está cadastrado nos alertas do sistema Start.</div>
  </div>
</div>`;
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: de, to: para, subject: assunto, html, text: `${assunto}\n${linhas.map((l) => l.join(": ")).join("\n")}\n${STATUS_URL}` }),
  });
  console.log("[vigia] e-mail", caiu ? "caiu" : "voltou", servico, r.status);
}

if (process.env.VIGIA_TESTE === "true") {
  await avisar(true, "Teste do vigia", [["Serviço", "Teste do vigia (pode ignorar)"], ["Desde", hora(new Date().toISOString())], ["Motivo", "e-mail de teste pedido no GitHub"]], "todos operando");
  process.exit(0);
}

const dados = JSON.parse(await readFile(ARQ, "utf8"));
const agora = new Date().toISOString();
dados.inicio ??= agora;
dados.estado ??= {};
dados.incidentes ??= [];
dados.suspeitas ??= {}; // slug → { desde, motivo }: falhou UMA rodada; vira "fora" se falhar de novo
dados.oscilacoes ??= []; // falhas de uma rodada só (não viraram incidente) — para diagnóstico, ~7 dias
let mudou = false;

// Economia (13/11/2026): os serviços do Start Álbuns são testados numa chamada só (/api/saude devolve "servicos"),
// em vez de uma chamada por serviço — eram ~2.000 chamadas por dia na Vercel só do vigia. Se a resposta não vier
// (site fora, versão antiga sem "servicos"), cai no teste antigo, serviço por serviço, com as 3 tentativas.
async function saudeDeUmaVez() {
  for (let t = 1; t <= 2; t++) {
    try {
      const r = await fetch(`${SITE}/api/saude`, { signal: AbortSignal.timeout(45_000), headers: { "User-Agent": "vigia-start" } });
      const j = await r.json(); // responde 503 com o mesmo corpo quando algum teste falha
      if (j && typeof j.servicos === "object" && j.servicos) return j.servicos;
      return null;
    } catch {
      if (t < 2) await espera(10_000);
    }
  }
  return null;
}
const deUmaVez = await saudeDeUmaVez();
const prefixo = `${SITE}/api/saude?s=`;
/** Serviço da VPS: primeiro por São Paulo; só se lá falhar (ou o site não souber responder) testa direto daqui. */
async function testarPelaVercel(s) {
  if (deUmaVez?.[s.porSP]?.ok === true) return { ok: true, sp: true };
  const sp = await testar({ url: `${SITE}/api/saude?s=${s.porSP}` });
  if (sp.ok) return { ok: true, sp: true };
  return testar(s);
}
async function testarServico(s) {
  if (s.porSP) return testarPelaVercel(s);
  const nome = s.url.startsWith(prefixo) ? s.url.slice(prefixo.length) : null;
  const pronto = nome && deUmaVez ? deUmaVez[nome] : null;
  if (pronto && pronto.ok === true) return { ok: true };
  if (nome && deUmaVez && !pronto && s.pula400) return { ok: true, pular: true };
  return testar(s); // falhou ou não veio: confirma do jeito antigo antes de dar como queda
}
const resultados = await Promise.all(SERVICOS.map(async (s) => [s, await testarServico(s)]));

// Diagnóstico da rota EUA → VPS: uma tentativa direta, sem e-mail e sem contar como queda.
dados.rota_eua ??= [];
const ent = resultados.find(([s, r]) => s.slug === "entregador" && r.ok && r.sp)?.[0];
if (ent) {
  try {
    await fetch(ent.url, { signal: AbortSignal.timeout(12_000), headers: { "User-Agent": "vigia-start" } });
  } catch (e) {
    dados.rota_eua.push({ em: agora, motivo: motivoDoErro(e) });
    mudou = true;
    console.log(`[vigia] rota EUA → VPS falhou (${motivoDoErro(e)}); por São Paulo está no ar`);
  }
}
const limiteRota = Date.now() - 7 * 86400_000;
dados.rota_eua = dados.rota_eua.filter((o) => Date.parse(o.em) > limiteRota);

// Histórico antigo: queda do entregador/Atas "sem resposta" sem que "Fotos" ou "Galeria" (testados por São Paulo, na mesma
// VPS) falhassem na mesma hora foi só a rota dos EUA. Fica marcada ("so_rota") e a página não conta como queda.
if (!dados.historico_revisado) {
  const prova = dados.incidentes.filter((i) => i.servico === "fotos" || i.servico === "galeria");
  for (const i of dados.incidentes) {
    if (!["entregador", "atas"].includes(i.servico) || !i.fim || !/^Sem resposta/.test(i.motivo ?? "")) continue;
    if (!prova.some((p) => p.inicio <= i.fim && (p.fim ?? agora) >= i.inicio)) i.so_rota = true;
  }
  dados.historico_revisado = agora;
  mudou = true;
}
const foraAgora = resultados.filter(([, r]) => !r.ok).map(([s]) => s.nome);
for (const [s, r] of resultados) {
  if (r.pular) continue; // serviço ainda não publicado do outro lado
  const antes = dados.estado[s.slug] ?? "ok";
  let depois = r.ok ? "ok" : "fora";
  const suspeita = dados.suspeitas[s.slug];
  // Primeira falha de um serviço que estava ok: só marca suspeita (confirma na próxima rodada, em 5 min)
  if (!r.ok && antes === "ok" && !suspeita) {
    dados.suspeitas[s.slug] = { desde: agora, motivo: r.motivo };
    mudou = true;
    console.log(`[vigia] ${s.nome}: SUSPEITA (${r.motivo}) — confirma na próxima rodada`);
    continue;
  }
  if (r.ok && suspeita) {
    // oscilou uma rodada só: não foi queda; guarda para diagnóstico e segue
    delete dados.suspeitas[s.slug];
    dados.oscilacoes.push({ servico: s.slug, em: suspeita.desde, motivo: suspeita.motivo });
    mudou = true;
    console.log(`[vigia] ${s.nome}: ok de novo (oscilação de uma rodada: ${suspeita.motivo})`);
    depois = "ok";
  }
  const inicioQueda = suspeita?.desde ?? agora; // a queda conta desde a primeira falha
  if (!r.ok && suspeita) delete dados.suspeitas[s.slug];
  console.log(`[vigia] ${s.nome}: ${depois}${r.motivo ? ` (${r.motivo})` : ""}`);
  dados.estado[s.slug] = depois; // sempre gravado (a página só mostra serviços opcionais que já têm estado)
  if (antes === depois) continue;
  mudou = true;
  const outros = SERVICOS.filter((x) => x.slug !== s.slug).map((x) => x.nome);
  if (depois === "fora") {
    dados.incidentes.push({ servico: s.slug, inicio: inicioQueda, fim: null, motivo: r.motivo });
    const ok = outros.filter((n) => !foraAgora.includes(n));
    await avisar(true, s.nome, [["Serviço", s.nome], ["Desde", hora(inicioQueda)], ["Motivo", r.motivo], ["Confirmação", "falhou em 2 rodadas seguidas (10 min)"]], ok.length === outros.length ? "todos operando" : `também fora: ${outros.filter((n) => foraAgora.includes(n)).join(", ")}`);
  } else {
    const inc = [...dados.incidentes].reverse().find((i) => i.servico === s.slug && !i.fim);
    if (inc) inc.fim = agora;
    const ms = inc ? Date.parse(agora) - Date.parse(inc.inicio) : 0;
    await avisar(false, s.nome, [["Ficou fora", duracao(ms)], ["Voltou em", hora(agora)]]);
  }
}

// guarda só ~100 dias de quedas (e ~7 dias de oscilações)
const limite = Date.now() - 100 * 86400_000;
const antesN = dados.incidentes.length;
dados.incidentes = dados.incidentes.filter((i) => !i.fim || Date.parse(i.fim) > limite);
if (dados.incidentes.length !== antesN) mudou = true;
const limiteOsc = Date.now() - 7 * 86400_000;
const antesO = dados.oscilacoes.length;
dados.oscilacoes = dados.oscilacoes.filter((o) => Date.parse(o.em) > limiteOsc);
if (dados.oscilacoes.length !== antesO) mudou = true;

// "última verificação": grava a cada mudança ou, no máximo, uma vez por hora (para não encher o histórico)
const ultima = dados.ultima_verificacao ? Date.parse(dados.ultima_verificacao) : 0;
if (mudou || Date.now() - ultima > 55 * 60_000) {
  dados.ultima_verificacao = agora;
  await writeFile(ARQ, JSON.stringify(dados, null, 2) + "\n");
}
