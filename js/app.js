/*
 * PEDIDO — distribuição de pedidos para atletas
 * Autenticação: Firebase Authentication (e-mail e senha)
 * Banco de dados: Cloud Firestore
 *
 * Nenhuma senha fica neste código nem no banco. As permissões, os limites e a
 * baixa no estoque são garantidos pelas regras do Firestore (firestore.rules),
 * não apenas por esta tela.
 */
(async function () {
  'use strict';

  const SDK = 'https://www.gstatic.com/firebasejs/12.19.0/';
  const MAX_ITENS_POR_SOLICITACAO = 6; // mesmo valor das regras do Firestore
  const app = document.getElementById('app');
  const $ = id => document.getElementById(id);
  const CARREGANDO = '<div class="carregando">Carregando…</div>';

  // Os setores não são fixos: são cadastrados pelo Administrador ("+ NOVO SETOR")
  // e lidos da coleção "modalidades" do Firebase, sem limite de quantidade.
  const UNIDADES = ['un', 'pct', 'cx', 'kg', 'g', 'L', 'ml'];

  /* ---------- Configuração ---------- */
  const cfg = window.FIREBASE_CONFIG || {};
  if (!cfg.apiKey || cfg.apiKey === 'COLE_AQUI') {
    app.innerHTML = `<div class="login-wrap"><div class="card login">
      <span class="marca">Configuração pendente</span>
      <h1>Firebase não configurado</h1>
      <p class="muted">Preencha o arquivo <strong>js/firebase-config.js</strong> com os dados do seu projeto Firebase.</p>
    </div></div>`;
    return;
  }

  let fbApp, fbAuth, fbStore;
  try {
    [fbApp, fbAuth, fbStore] = await Promise.all([
      import(SDK + 'firebase-app.js'),
      import(SDK + 'firebase-auth.js'),
      import(SDK + 'firebase-firestore.js')
    ]);
  } catch (e) {
    app.innerHTML = `<div class="login-wrap"><div class="card login">
      <h1>Sem conexão</h1>
      <p class="muted">Não foi possível carregar o sistema. Verifique a internet e recarregue a página.</p>
    </div></div>`;
    return;
  }

  const { initializeApp, deleteApp } = fbApp;
  const {
    getAuth, initializeAuth, inMemoryPersistence, signInWithEmailAndPassword, signOut,
    onAuthStateChanged, createUserWithEmailAndPassword, sendPasswordResetEmail
  } = fbAuth;
  const {
    getFirestore, collection, doc, getDoc, getDocs, setDoc, addDoc, updateDoc, deleteDoc,
    query, where, serverTimestamp, writeBatch, increment, onSnapshot
  } = fbStore;

  const firebaseApp = initializeApp(cfg);
  const auth = getAuth(firebaseApp);
  const db = getFirestore(firebaseApp);

  /* ---------- Estado ---------- */
  let perfil = null;        // { uid, nome, email, perfil, modalidadeId }
  let mensagemLogin = '';
  let dados = vazio();
  let filtroSolicitacoes = 'todas';
  const gruposRecolhidos = new Set();   // datas minimizadas na lista de solicitações do Administrador
  let filtroData = 'todas';
  // Tela Solicitações (Administrador e Paioleiro): calendário de retiradas ou lista por data.
  let modoSol = 'calendario', diaSol = null, mesSol = null;
  const filtroHistorico = { tipo: '', de: '', ate: '', admin: '' }; // filtros do Histórico de Exclusões   // data da retirada selecionada no painel de solicitações
  // Quem está usando o painel de solicitações (Administrador ou Paioleiro).
  const CTX_ADMIN = { papel: 'admin', recarregar: msg => telaAdmin('solicitacoes', msg, true) };
  const CTX_PAIOLEIRO = { papel: 'paioleiro', recarregar: msg => telaPaioleiro(msg) };
  // Perfil "paioleiro" (o valor antigo "catanheiro" continua aceito para acessos já criados).
  const ehPerfilPaioleiro = u => !!u && (u.perfil === 'paioleiro' || u.perfil === 'catanheiro');
  let ctxSol = CTX_ADMIN;

  function vazio() {
    return { modalidades: [], eventos: [], usuarios: [], solicitacoes: [], itens: [], movimentos: [], exclusoes: [], auditoria: [], contadores: [], vales: [] };
  }

  /* ---------- Utilitários ---------- */
  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtData(iso) {
    if (!iso) return '—';
    const [a, m, d] = iso.split('-');
    return `${d}/${m}/${a}`;
  }
  function fmtDataHora(ts) {
    if (!ts || !ts.toDate) return '—';
    const d = ts.toDate();
    return d.toLocaleDateString('pt-BR') + ' ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  }
  const ms = ts => (ts && ts.toMillis) ? ts.toMillis() : 0;
  const plural = (n, um, varios) => `${n} ${n === 1 ? um : varios}`;
  const pedidos = n => plural(n, 'pedido', 'pedidos');

  // ---------- Datas, prazo e retirada (horário de Brasília, GMT-3, sem horário de verão) ----------
  const FUSO_BRASILIA_MS = 3 * 60 * 60 * 1000;
  const HORA_LIMITE = 9, MINUTO_LIMITE = 30;  // solicitações até 9h30 do próprio dia da retirada
  const PRAZO_TEXTO = '9h30';
  const HORARIO_RETIRADA = '10:00 às 11:00';   // valor gravado na solicitação
  const RETIRADA_TEXTO = '10h às 11h';         // como é exibido
  const NOMES_MESES = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
  const NOMES_DIAS = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
  const isoData = (a, m, d) => `${a}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  function hojeISO() {
    const b = new Date(Date.now() - FUSO_BRASILIA_MS); // campos UTC = horário de Brasília
    return isoData(b.getUTCFullYear(), b.getUTCMonth() + 1, b.getUTCDate());
  }
  // Instante (UTC) em que encerra o prazo da data: 9h30 de Brasília = 12h30 UTC.
  function prazoDaData(dt) {
    const [a, m, d] = dt.split('-').map(Number);
    return Date.UTC(a, m - 1, d, HORA_LIMITE, MINUTO_LIMITE) + FUSO_BRASILIA_MS;
  }
  function situacaoData(dt) {
    if (!dt || dt < hojeISO()) return 'passada';
    return Date.now() >= prazoDaData(dt) ? 'encerrada' : 'aberta';
  }
  // ---------- Permissões individuais (definidas pelo Administrador em "Gerenciar Permissões") ----------
  // Para criar uma nova permissão: acrescente-a aqui e na lista PERMISSOES() das regras do Firestore.
  const PERMISSOES = [
    { id: 'qualquerHorario', titulo: 'Realizar pedidos em qualquer horário', curto: 'Qualquer horário',
      descricao: 'Pode solicitar mesmo depois das 9h30 (até 23h59 do dia da retirada). Continua respeitando os limites de quantidade por item e os limites diários do setor.' },
    { id: 'aprovacaoAutomatica', titulo: 'Aprovação automática dos pedidos', curto: 'Aprovação automática',
      descricao: 'A solicitação já entra como “Pedido Recebido”, sem confirmação manual do Administrador. O estoque só baixa no FORNECER.' },
    { id: 'retiradaAteUmDia', titulo: 'Retirada de até 1 dia após a solicitação', curto: 'Retirada até D+1',
      descricao: 'Só pode escolher como retirada o dia da solicitação ou o dia seguinte (horário de Brasília). Datas posteriores ficam bloqueadas.' }
  ];
  const permissoesDe = u => { const p = (u && u.permissoes) || {}; return Object.fromEntries(PERMISSOES.map(x => [x.id, p[x.id] === true])); };
  const temPermissao = (u, id) => permissoesDe(u)[id];
  const amanhaISO = () => { const [a, m, d] = hojeISO().split('-').map(Number); const t = new Date(Date.UTC(a, m - 1, d + 1)); return isoData(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()); };
  // Situação de uma data para o Responsável logado, considerando as permissões dele:
  // 'passada' | 'encerrada' (passou das 9h30) | 'foraPermissao' (depois de amanhã, com a permissão 3) | 'aberta'.
  function situacaoParaMim(dt) {
    if (!dt || dt < hojeISO()) return 'passada';
    if (temPermissao(perfil, 'retiradaAteUmDia') && dt > amanhaISO()) return 'foraPermissao';
    if (temPermissao(perfil, 'qualquerHorario')) return 'aberta';   // datas de hoje em diante, a qualquer hora
    return Date.now() >= prazoDaData(dt) ? 'encerrada' : 'aberta';
  }
  function fmtDataSemana(dt) {
    if (!dt) return '—';
    const [a, m, d] = dt.split('-').map(Number);
    return `${fmtData(dt)} (${NOMES_DIAS[new Date(Date.UTC(a, m - 1, d)).getUTCDay()]})`;
  }

  function msgErro(e) {
    const c = (e && e.code) || '';
    if (['auth/invalid-credential', 'auth/wrong-password', 'auth/user-not-found', 'auth/invalid-email', 'auth/invalid-login-credentials'].includes(c))
      return 'E-mail ou senha inválidos.';
    if (c === 'auth/too-many-requests') return 'Muitas tentativas. Aguarde alguns minutos e tente novamente.';
    if (c === 'auth/email-already-in-use') return 'Este e-mail já possui um login no Firebase Authentication (pode ser de um usuário excluído). Remova-o em Firebase → Authentication → Usuários e tente novamente.';
    if (c === 'auth/weak-password') return 'A senha deve ter pelo menos 6 caracteres.';
    if (c === 'auth/network-request-failed' || c === 'unavailable') return 'Sem conexão com a internet. Tente novamente.';
    if (c === 'permission-denied') return 'Você não tem permissão para realizar esta operação.';
    return 'Ocorreu um erro inesperado' + (c ? ` (${c})` : '') + '.';
  }
  async function comBotao(btn, fn) {
    btn.disabled = true;
    try { await fn(); } finally { if (btn.isConnected) btn.disabled = false; }
  }
  async function lista(nome) {
    const s = await getDocs(collection(db, nome));
    return s.docs.map(d => ({ id: d.id, ...d.data() }));
  }
  async function listaConsulta(q) {
    const s = await getDocs(q);
    return s.docs.map(d => ({ id: d.id, ...d.data() }));
  }
  // Quantidades: inteiros ou decimais (até 3 casas), digitados com vírgula ou ponto.
  // São gravados como número no Firebase. EPS absorve diferenças de arredondamento.
  const EPS = 0.0005;
  const arred = n => Math.round(Number(n) * 1000) / 1000;
  const maior = (a, b) => a - b > EPS;            // a > b, com tolerância
  function paraNumero(txt) {
    const t = String(txt ?? '').trim().replace(/\s/g, '');
    if (t === '') return null;
    if (!/^\d+([.,]\d{1,3})?$/.test(t)) return NaN;   // recusa ",", ".", "1,2,3", "abc", negativos
    return arred(parseFloat(t.replace(',', '.')));
  }
  // Contagens (ex.: limite de pedidos por dia): somente inteiros.
  function paraInteiro(txt) {
    const t = String(txt ?? '').trim();
    if (t === '') return null;
    if (!/^\d+$/.test(t)) return NaN;
    return Number(t);
  }
  const fmtQtd = n => { const v = arred(n || 0); return (Math.abs(v) < EPS ? 0 : v).toLocaleString('pt-BR', { maximumFractionDigits: 3 }); };
  const qtdUn = (n, un) => `${fmtQtd(n)} ${un || ''}`.trim();
  const editavel = n => n == null ? '' : fmtQtd(n).replace(/\./g, '');
  const DICA_DECIMAL = 'aceita decimais, ex.: 1,5';
  const inteiro = txt => {
    const t = String(txt ?? '').trim();
    if (t === '') return null;
    const n = Number(t);
    return Number.isInteger(n) ? n : NaN;
  };

  // Nome do setor: espaços repetidos viram um só e as pontas são aparadas.
  // A "chave" ignora maiúsculas/minúsculas (é o id da reserva em "setoresNomes";
  // a mesma conta é refeita pelas regras do Firebase).
  const NOME_SETOR_MAX = 60;
  const limparNomeSetor = t => String(t ?? '').replace(/[ \t\n\f\r ]+/g, ' ').trim();
  const chaveSetor = nome => String(nome ?? '').toLowerCase().replace(/\//g, '_');
  // Devolve a mensagem de erro (ou '') para o nome informado.
  function erroNomeSetor(nome, ignorarId, outrosNomes) {
    if (!nome) return 'Informe o nome do setor.';
    if (nome.length > NOME_SETOR_MAX) return `O nome do setor pode ter no máximo ${NOME_SETOR_MAX} caracteres.`;
    const c = chaveSetor(nome);
    if (/^\.\.?$/.test(c) || /^__.*__$/.test(c)) return 'Nome de setor inválido.';
    const outros = outrosNomes || dados.modalidades.filter(m => m.id !== ignorarId).map(m => m.nome);
    const igual = outros.find(n => chaveSetor(limparNomeSetor(n)) === c);
    if (igual) return `Já existe um setor com este nome: "${igual}". Escolha outro nome.`;
    const reserva = dadosReservas.find(r => r.id === c && r.modalidadeId !== ignorarId && modalidade(r.modalidadeId));
    if (reserva) return `Já existe um setor com este nome: "${modalidade(reserva.modalidadeId).nome}". Escolha outro nome.`;
    return '';
  }
  const modalidade = id => dados.modalidades.find(m => m.id === id);
  // Nome do setor para exibição ("setor" na tela = coleção "modalidades" no banco).
  // Se o setor foi excluído, usa o nome guardado no Histórico de Exclusões.
  const nomeSetor = id => modalidade(id)?.nome
    ?? (dados.exclusoes || []).find(x => x.tipo === 'setor' && x.refId === id)?.nome
    ?? '—';
  const evento = id => dados.eventos.find(e => e.id === id);
  const item = id => dados.itens.find(i => i.id === id);
  const unidadeDoItem = id => item(id)?.unidade ?? (dados.exclusoes || []).find(x => x.tipo === 'item' && x.refId === id)?.unidade ?? '';
  // Fluxo: pendente -> recebido ("Pedido Recebido") -> fornecido ("Fornecido" + baixa no estoque).
  // "atendido" existe apenas em solicitações antigas (anteriores a este fluxo).
  // Solicitação registrada pelo Administrador ("Nova Solicitação").
  const criadaPeloAdmin = s => s.criadoPorAdmin === true;
  const statusDe = s => ['recebido', 'fornecido', 'atendido', 'cancelado'].includes(s.status) ? s.status : 'pendente';
  const grupoDe = s => ({ pendente: 'pendentes', recebido: 'recebidos', fornecido: 'fornecidos', atendido: 'fornecidos', cancelado: 'cancelados' })[statusDe(s)];
  const classeLinha = s => ({ pendente: 'linha-pendente', recebido: 'linha-recebida', fornecido: 'linha-atendida', atendido: 'linha-atendida', cancelado: 'linha-cancelada' })[statusDe(s)];
  const cancelada = s => statusDe(s) === 'cancelado';
  const NOME_STATUS = { pendente: 'Pendente', recebido: 'Pedido Recebido', fornecido: 'Fornecido', atendido: 'Atendido', cancelado: 'Cancelado' };
  // Data efetiva do fornecimento/baixa ("AAAA-MM-DD"). Fornecimentos anteriores a este campo
  // usam o dia (Brasília) em que foram lançados.
  const diaDoLancamento = ts => { if (!ts || !ts.toMillis) return ''; const b = new Date(ts.toMillis() - FUSO_BRASILIA_MS); return isoData(b.getUTCFullYear(), b.getUTCMonth() + 1, b.getUTCDate()); };
  const dataEfetivaDe = s => s.dataEfetiva || diaDoLancamento(s.fornecidoEm);
  const retroativo = s => !!s.dataEfetiva && !!s.fornecidoEm && s.dataEfetiva !== diaDoLancamento(s.fornecidoEm);
  // Solicitações novas baixam o estoque no "Fornecido"; as antigas já baixaram ao serem criadas.
  const baixaNoFornecimento = s => s.baixaNoFornecimento === true;
  const estoqueBaixado = s => baixaNoFornecimento(s) ? statusDe(s) === 'fornecido' : true;
  const dataDaBaixa = s => baixaNoFornecimento(s) ? s.fornecidoEm : s.criadoEm;

  // Data da retirada. Solicitações antigas (anteriores ao calendário) usam a data do evento.
  const dataDe = s => s.data || evento(s.eventoId)?.data || '';
  const itensOrdenados = () => dados.itens.slice().sort((a, b) => a.nome.localeCompare(b.nome));
  const ordenarModalidades = l => l.slice().sort((a, b) => (a.ordem || 0) - (b.ordem || 0) || a.nome.localeCompare(b.nome));
  const itensDaSolicitacao = s => Object.entries(s.itens || {}).map(([id, v]) => ({ id, ...v })).sort((a, b) => a.nome.localeCompare(b.nome));

  // Quantidade efetivamente fornecida de um item (quando a solicitação já foi fornecida).
  const qtdFornecida = (s, i) => (s.fornecidos && s.fornecidos[i.id] != null) ? s.fornecidos[i.id] : i.quantidade;
  const textoRetirada = s => s.data ? RETIRADA_TEXTO : (s.horarioRetirada || '—');
  // ---------- Quantidades editadas pelo Administrador (antes do "Pedido Recebido") ----------
  // "itensOriginais": o pedido como o Responsável fez (gravado na 1ª edição, nunca muda).
  // "edicoesQuantidade": mapa { e1, e2, ... }, uma entrada por edição { em, porUid, porNome, itens: { id: { nome, unidade, de, para } } }.
  const edicoesDe = s => Object.entries((s && s.edicoesQuantidade) || {}).sort((a, b) => +a[0].slice(1) - +b[0].slice(1)).map(([, e]) => e);
  const foiEditada = s => !!(s && s.itensOriginais && edicoesDe(s).length);
  const qtdSolicitadaOriginal = (s, id) => {
    const o = s && s.itensOriginais && s.itensOriginais[id];
    return o ? o.quantidade : ((s.itens || {})[id] || {}).quantidade || 0;
  };
  function historicoQtdHtml(s) {
    if (!foiEditada(s)) return '';
    return `<span class="selo-editado">✏ QUANTIDADES ALTERADAS</span><div class="hist-qtd"><strong>Histórico de quantidades</strong>${edicoesDe(s).map(e =>
      `<div>${fmtDataHora(e.em)} — <strong>${esc(e.porNome || '—')}</strong>: ${Object.values(e.itens || {}).sort((a, b) => a.nome.localeCompare(b.nome))
        .map(x => `${esc(x.nome)} ${esc(fmtQtd(x.de))} → ${esc(qtdUn(x.para, x.unidade))}${x.para === 0 ? ' (retirado)' : ''}`).join('; ')}.</div>`).join('')}</div>`;
  }
  function listaItensHtml(s) {
    const l = itensDaSolicitacao(s);
    const retirados = foiEditada(s) ? Object.entries(s.itensOriginais).filter(([id]) => !(s.itens || {})[id]).map(([id, v]) => ({ id, ...v })) : [];
    if (!l.length && !retirados.length) return '<span class="muted">—</span>';
    const orig = i => {
      if (!foiEditada(s)) return '';
      const o = qtdSolicitadaOriginal(s, i.id);
      return Math.abs(o - i.quantidade) > EPS ? ` <span class="qtd-orig">(solicitado ${esc(qtdUn(o, i.unidade))})</span>` : '';
    };
    return `<ul class="lista-itens">${l.map(i => {
      const f = qtdFornecida(s, i);
      return s.fornecidos && Math.abs(f - i.quantidade) > EPS
        ? `<li>${esc(i.nome)}: <strong>${esc(qtdUn(f, i.unidade))}</strong> <span class="muted">(aprovado ${esc(qtdUn(i.quantidade, i.unidade))})</span>${orig(i)}</li>`
        : `<li>${esc(i.nome)}: <strong>${esc(qtdUn(i.quantidade, i.unidade))}</strong>${orig(i)}</li>`;
    }).join('')}${retirados.map(i => `<li class="item-retirado">${esc(i.nome)}: <strong>retirado</strong> <span class="qtd-orig">(solicitado ${esc(qtdUn(i.quantidade, i.unidade))})</span></li>`).join('')}</ul>${historicoQtdHtml(s)}`;
  }
  // "Registro de Alterações na Quantidade": somente itens com redução.
  function tabelaRegistro(alteracoes, porNome, quando) {
    const l = Object.values(alteracoes || {}).sort((a, b) => a.nome.localeCompare(b.nome));
    if (!l.length) return '<p class="muted small registro-vazio">Nenhuma alteração: quantidade fornecida igual à aprovada.</p>';
    return `<div class="tabela-wrap registro"><table>
      <thead><tr><th>Item</th><th class="num">Aprovada</th><th class="num">Fornecida</th><th class="num">Diferença</th><th>Paioleiro</th><th>Data e horário</th><th>Justificativa</th></tr></thead>
      <tbody>${l.map(r => `<tr>
        <td>${esc(r.nome)}</td>
        <td class="num">${esc(qtdUn(r.aprovada, r.unidade))}</td>
        <td class="num">${esc(qtdUn(r.fornecida, r.unidade))}</td>
        <td class="num"><strong>−${esc(qtdUn(r.diferenca, r.unidade))}</strong></td>
        <td>${esc(porNome || '—')}</td>
        <td>${esc(quando)}</td>
        <td>${r.justificativa ? esc(r.justificativa) : '<span class="muted">não informada</span>'}</td>
      </tr>`).join('')}</tbody></table></div>`;
  }
  const temAlteracoes = s => !!s.alteracoes && Object.keys(s.alteracoes).length > 0;
  function seloStatus(s) {
    return {
      pendente: '<span class="status pendente">● Pendente</span>',
      recebido: '<span class="status recebido">◐ Pedido Recebido</span>',
      fornecido: '<span class="status atendido">✓ Fornecido</span>',
      atendido: '<span class="status atendido">✓ Atendido</span>',
      cancelado: '<span class="status cancelado">✕ Cancelado</span>'
    }[statusDe(s)];
  }
  function historicoStatus(s) {
    const linhas = [];
    if (s.recebidoEm) linhas.push(`Recebido: ${fmtDataHora(s.recebidoEm)} por ${esc(s.recebidoPorNome || '—')}`);
    if (s.fornecidoEm && s.dataEfetiva) {
      linhas.push(`<strong>Fornecido em ${esc(fmtData(s.dataEfetiva))}</strong> (data efetiva)${retroativo(s) ? ' <span class="selo-retro">retroativo</span>' : ''}`);
      linhas.push(`Lançado em ${fmtDataHora(s.fornecidoEm)} por ${esc(s.fornecidoPorNome || '—')}`);
      if (s.dataEfetivaCorrigidaEm) linhas.push(`Data efetiva corrigida em ${fmtDataHora(s.dataEfetivaCorrigidaEm)} por ${esc(s.dataEfetivaCorrigidaPorNome || '—')}`);
    } else if (s.fornecidoEm) linhas.push(`Fornecido: ${fmtDataHora(s.fornecidoEm)} por ${esc(s.fornecidoPorNome || '—')}`);
    if (s.canceladoEm) linhas.push(`Cancelado: ${fmtDataHora(s.canceladoEm)} por ${esc(s.canceladoPorNome || '—')}<br>Status anterior: ${esc(NOME_STATUS[s.statusAnterior] || s.statusAnterior || '—')}`);
    if (s.atendidoEm) linhas.push(`Atendido: ${fmtDataHora(s.atendidoEm)} por ${esc(s.atendidoPorNome || '—')}`);
    return linhas.length ? `<div class="atendimento">${linhas.join('<br>')}</div>` : '';
  }

  async function sair(mensagem) {
    pararSaldo();
    pararComunicacao();
    mensagemLogin = mensagem || '';
    dados = vazio();
    mesCalendario = null;   // o calendário volta ao mês atual no próximo acesso
    dataSelecionada = null;
    filtroData = 'todas';
    gruposRecolhidos.clear();
    modoSol = 'calendario'; diaSol = null; mesSol = null;
    await signOut(auth);
  }

  /* ---------- Sessão ---------- */
  onAuthStateChanged(auth, async user => {
    if (!user) { perfil = null; return telaLogin(); }
    app.innerHTML = CARREGANDO;
    try {
      const s = await getDoc(doc(db, 'usuarios', user.uid));
      if (!s.exists()) return sair('Seu acesso não está ativo (não configurado ou excluído). Procure o Administrador.');
      perfil = { uid: user.uid, ...s.data() };
      iniciarComunicacao();
      if (perfil.perfil === 'admin') { filtroSolicitacoes = 'todas'; ctxSol = CTX_ADMIN; return telaAdmin('solicitacoes', '', true); }
      if (ehPerfilPaioleiro(perfil)) { filtroSolicitacoes = 'recebidos'; ctxSol = CTX_PAIOLEIRO; return telaPaioleiro(); }
      if (perfil.perfil === 'responsavel' && perfil.modalidadeId) return telaResponsavel();
      return sair('Usuário sem setor vinculado. Procure o Administrador.');
    } catch (e) {
      return sair(msgErro(e));
    }
  });

  function cabecalho(sub, comAtualizar) {
    return `<header class="topo">
      <div><strong>PEDIDO</strong> <span class="sub">· ${esc(sub)}</span></div>
      <div class="topo-dir">
        <span>${esc(perfil.nome)}</span>
        <button class="btn claro pequeno btn-com" id="btnCom" aria-label="Comunicação" title="Comunicação">💬<span class="txt"> Comunicação</span><span class="badge" id="badgeCom" hidden></span></button>
        ${comAtualizar ? '<button class="btn claro pequeno" id="btnAtualizar">Atualizar</button>' : ''}
        <button class="btn claro pequeno" id="btnSair">Sair</button>
      </div>
    </header>`;
  }
  function ligarSair() {
    $('btnSair').onclick = () => sair();
    if ($('btnCom')) { $('btnCom').onclick = () => telaComunicacao(); atualizarBadgeCom(); }
  }

  function telaFalha(sub, e, tentarDeNovo) {
    app.innerHTML = cabecalho(sub) + `<main class="conteudo estreito"><section class="card">
      <h2>Não foi possível carregar os dados</h2>
      <div class="erro">${esc(msgErro(e))}</div>
      <button class="btn primario" id="btnTentar">Tentar novamente</button>
    </section></main>`;
    ligarSair();
    $('btnTentar').onclick = tentarDeNovo;
  }

  /* ================= COMUNICAÇÃO INTERNA ================= */
  // Coleção "conversas": um documento por comunicado ou conversa; as mensagens ficam em
  // conversas/{id}/mensagens/{m1, m2, ...}.
  //  - comunicado: do Administrador para vários usuários ("participantes"); aviso de mão única
  //    (a resposta vira uma conversa particular com os Administradores).
  //  - conversa: Administrador ↔ um usuário, ou usuário → Administradores (todos os Administradores leem).
  // "lidoPor" { uid: horário } guarda até quando cada um leu. Cada pessoa conectada ouve só a
  // própria lista de conversas; as mensagens só são lidas ao abrir uma conversa.
  let ultimaAbaAdmin = 'solicitacoes';
  const COM = { conversas: [], pronto: false, parar: null, pararMsgs: null, vistos: new Map(), tela: null, toastTimer: null };
  const COM_MAX_ASSUNTO = 120, COM_MAX_TEXTO = 4000, COM_PREVIA = 140;
  const meuNomeCom = () => (perfil && perfil.nome) || '';
  const ehAdminCom = () => perfil && perfil.perfil === 'admin';
  const NOME_PERFIL = p => p === 'admin' ? 'Administrador' : p === 'responsavel' ? 'Responsável' : 'Paioleiro';
  const iniciais = { comunicado: '📣', conversa: '💬' };
  const lidoEm = (c, uid) => ms((c.lidoPor || {})[uid]);
  // Não lida para mim: a última mensagem não é minha e é posterior à minha leitura.
  function naoLidaCom(c) {
    if (!perfil || !c || c.ultimaPorUid === perfil.uid) return false;
    if (ehAdminCom() && c.tipo === 'comunicado' && !(c.participantes || []).includes(perfil.uid)) return false;
    return ms(c.ultimaEm) > lidoEm(c, perfil.uid);
  }
  const ordenarCom = l => l.slice().sort((a, b) => ms(b.ultimaEm) - ms(a.ultimaEm));
  function iniciarComunicacao() {
    pararComunicacao();
    if (!perfil) return;
    const alvo = ehAdminCom() ? collection(db, 'conversas') : query(collection(db, 'conversas'), where('participantes', 'array-contains', perfil.uid));
    try {
      COM.parar = onSnapshot(alvo, snap => {
        const novas = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        // Aviso discreto para mensagens que chegaram depois da primeira leitura.
        if (COM.pronto) {
          const chegou = novas.filter(c => naoLidaCom(c) && ms(c.ultimaEm) > (COM.vistos.get(c.id) || 0))
            .filter(c => !(COM.tela && COM.tela.aberta === c.id));
          if (chegou.length) avisarNovaMensagem(ordenarCom(chegou)[0]);
        }
        COM.vistos = new Map(novas.map(c => [c.id, ms(c.ultimaEm)]));
        COM.conversas = novas; COM.pronto = true;
        atualizarBadgeCom();
        if (COM.tela && $('comCentral')) desenharCentral();
      }, () => { COM.pronto = true; });
    } catch (e) { COM.parar = null; }
  }
  function pararComunicacao() {
    if (COM.parar) { try { COM.parar(); } catch (e) { /* já parado */ } }
    if (COM.pararMsgs) { try { COM.pararMsgs(); } catch (e) { /* já parado */ } }
    COM.parar = null; COM.pararMsgs = null; COM.conversas = []; COM.pronto = false; COM.vistos = new Map(); COM.tela = null;
    $('toastCom')?.remove();
  }
  function atualizarBadgeCom() {
    const b = $('badgeCom'); if (!b) return;
    const n = COM.conversas.filter(naoLidaCom).length;
    b.hidden = !n; b.textContent = n > 99 ? '99+' : String(n);
    $('btnCom')?.setAttribute('aria-label', n ? `Comunicação: ${n} não lida${n > 1 ? 's' : ''}` : 'Comunicação');
  }
  function avisarNovaMensagem(c) {
    $('toastCom')?.remove(); clearTimeout(COM.toastTimer);
    const de = c.ultimaPorNome || 'Administradores';
    document.body.insertAdjacentHTML('beforeend', `<div class="toast-com" id="toastCom" role="status" aria-live="polite">💬
      <button class="toast-corpo" id="toastAbrir"><strong>${c.tipo === 'comunicado' ? 'Novo comunicado' : 'Nova mensagem'} de ${esc(de)}</strong>${esc(c.assunto || '')}${c.ultimaTexto ? ' — ' + esc(c.ultimaTexto) : ''}</button>
      <button class="x" id="toastFechar" aria-label="Fechar aviso">×</button></div>`);
    $('toastFechar').onclick = () => $('toastCom')?.remove();
    $('toastAbrir').onclick = () => { $('toastCom')?.remove(); telaComunicacao({ abrir: c.id }); };
    COM.toastTimer = setTimeout(() => $('toastCom')?.remove(), 8000);
  }
  function voltarDaComunicacao() {
    if (COM.pararMsgs) { COM.pararMsgs(); COM.pararMsgs = null; }
    COM.tela = null;
    if (ehAdminCom()) return telaAdmin(ultimaAbaAdmin || 'solicitacoes');
    if (ehPerfilPaioleiro(perfil)) return telaPaioleiro();
    return telaResponsavel();
  }
  // Nome e detalhe de um usuário (só o Administrador tem a lista de usuários).
  function quemCom(uid) {
    const u = (dados.usuarios || []).find(x => x.id === uid);
    if (!u) return { nome: uid === perfil.uid ? meuNomeCom() : '—', det: '' };
    return { nome: u.nome || '—', det: u.perfil === 'responsavel' ? nomeSetor(u.modalidadeId) : NOME_PERFIL(u.perfil) };
  }
  // Rótulo de quem está do "outro lado" da conversa, para a lista.
  function rotuloCom(c) {
    if (c.tipo === 'comunicado') return `${c.criadoPorNome || '—'} · Administrador`;
    if (ehAdminCom()) { const q = quemCom(c.usuario); return `${c.usuarioNome || q.nome}${q.det ? ' · ' + q.det : ''}`; }
    return 'Administradores';
  }
  function telaComunicacao(op = {}) {
    if (COM.pararMsgs) { COM.pararMsgs(); COM.pararMsgs = null; }
    COM.tela = { aba: op.aba || (COM.tela && COM.tela.aba) || 'entrada', vista: 'lista', aberta: null, msgs: [], form: null };
    app.innerHTML = cabecalho('Comunicação') + `<main class="conteudo com-pagina"><div id="comCentral"></div></main>`;
    ligarSair();
    if (op.abrir) return abrirConversaCom(op.abrir);
    desenharCentral();
  }
  function listaDaAba(aba) {
    const meu = perfil.uid;
    const visiveis = COM.conversas.filter(c => !(ehAdminCom() && c.tipo === 'comunicado' && c.criadoPorUid !== meu && !(c.participantes || []).includes(meu)) || aba === 'comunicados');
    const f = {
      entrada: c => c.criadoPorUid !== meu || c.ultimaPorUid !== meu,
      enviadas: c => c.criadoPorUid === meu || c.ultimaPorUid === meu,
      comunicados: c => c.tipo === 'comunicado',
      conversas: c => c.tipo === 'conversa'
    }[aba];
    return ordenarCom((aba === 'comunicados' ? COM.conversas : visiveis).filter(f));
  }
  function desenharCentral(msgTopo) {
    const el = $('comCentral'); if (!el || !COM.tela) return;
    const t = COM.tela;
    if (t.vista === 'conversa') return desenharConversaCom();
    if (t.vista === 'comunicado' || t.vista === 'mensagem') return;   // formulário aberto: não redesenha
    const abas = [['entrada', 'Caixa de entrada'], ['enviadas', 'Enviadas'], ['comunicados', 'Comunicados'], ['conversas', 'Conversas']];
    const l = listaDaAba(t.aba);
    const naoLidasDe = a => listaDaAba(a).filter(naoLidaCom).length;
    el.innerHTML = `${msgTopo ? `<div class="aviso">${esc(msgTopo)}</div>` : ''}<section class="card">
      <div class="com-topo"><h2>💬 Comunicação</h2>
        <div class="acoes" style="margin:0">${ehAdminCom()
          ? '<button class="btn primario" id="btnNovoComunicado">+ ENVIAR COMUNICADO</button><button class="btn secundario" id="btnNovaMensagem">+ NOVA MENSAGEM</button>'
          : '<button class="btn primario" id="btnNovaMensagem">+ MENSAGEM AOS ADMINISTRADORES</button>'}
          <button class="btn secundario" id="btnVoltarCom">← Voltar</button></div></div>
      <div class="com-abas" role="tablist">${abas.map(([k, n]) => { const q = naoLidasDe(k); return `<button role="tab" data-com-aba="${k}" class="${k === t.aba ? 'ativa' : ''}" aria-selected="${k === t.aba}">${n}${q ? `<span class="n">${q}</span>` : ''}</button>`; }).join('')}</div>
      ${!COM.pronto ? '<p class="muted">Carregando mensagens…</p>' : l.length ? `<ul class="com-lista">${l.map(c => {
        const nova = naoLidaCom(c);
        const quem = c.ultimaPorUid === perfil.uid ? 'Você' : (c.ultimaPorNome || '—');
        return `<li><button class="com-item ${nova ? 'nova' : ''}" data-com-abrir="${c.id}">
          <span class="ico" aria-hidden="true">${iniciais[c.tipo] || '💬'}</span>
          <span class="com-meio"><span class="selo-tipo ${c.tipo}">${c.tipo === 'comunicado' ? 'COMUNICADO' : 'MENSAGEM'}</span><span class="quem">${esc(rotuloCom(c))}</span>
            <span class="assunto">${esc(c.assunto || '(sem assunto)')}</span></span>
          <span class="quando">${nova ? '<span class="sr">Não lida. </span>' : ''}${esc(fmtDataHoraCurta(c.ultimaEm))}</span>
          <span class="previa">${esc(quem)}: ${esc(c.ultimaTexto || '')}</span></button></li>`;
      }).join('')}</ul>` : `<p class="muted">${{ entrada: 'Nenhuma mensagem recebida.', enviadas: 'Nenhuma mensagem enviada.', comunicados: 'Nenhum comunicado.', conversas: 'Nenhuma conversa.' }[t.aba]}</p>`}
    </section>`;
    $('btnVoltarCom').onclick = voltarDaComunicacao;
    el.querySelectorAll('[data-com-aba]').forEach(b => b.onclick = () => { t.aba = b.dataset.comAba; desenharCentral(); });
    el.querySelectorAll('[data-com-abrir]').forEach(b => b.onclick = () => abrirConversaCom(b.dataset.comAbrir));
    if ($('btnNovoComunicado')) $('btnNovoComunicado').onclick = () => formularioCom('comunicado');
    $('btnNovaMensagem').onclick = () => formularioCom('mensagem');
  }
  const fmtDataHoraCurta = v => {
    const m = ms(v); if (!m) return '';
    const d = new Date(m - 3 * 3600 * 1000);   // horário de Brasília
    const p = n => String(n).padStart(2, '0');
    const hojeBr = hojeISO(), dt = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
    return (dt === hojeBr ? 'hoje' : `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}`) + ` ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  };

  // ---------- Abrir comunicado ou conversa ----------
  function abrirConversaCom(id) {
    if (!COM.tela) COM.tela = { aba: 'entrada', vista: 'lista', aberta: null, msgs: [], form: null };
    const t = COM.tela;
    if (COM.pararMsgs) { COM.pararMsgs(); COM.pararMsgs = null; }
    t.vista = 'conversa'; t.aberta = id; t.msgs = []; t.carregando = true;
    desenharConversaCom();
    try {
      COM.pararMsgs = onSnapshot(collection(db, 'conversas', id, 'mensagens'), snap => {
        t.msgs = snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (+a.id.slice(1)) - (+b.id.slice(1)));
        t.carregando = false;
        desenharConversaCom();
      }, e => { t.carregando = false; t.erroMsgs = msgErro(e); desenharConversaCom(); });
    } catch (e) { t.carregando = false; t.erroMsgs = msgErro(e); desenharConversaCom(); }
  }
  // Marca como lida (só grava quando há algo não lido).
  function marcarLidaCom(c) {
    if (!c || !naoLidaCom(c)) return;
    if (!ehAdminCom() && !(c.participantes || []).includes(perfil.uid)) return;
    if (ehAdminCom() && c.tipo === 'comunicado' && !(c.participantes || []).includes(perfil.uid)) return;
    if (c._marcando) return; c._marcando = true;
    updateDoc(doc(db, 'conversas', c.id), { ['lidoPor.' + perfil.uid]: serverTimestamp() }).catch(() => { c._marcando = false; });
  }
  function desenharConversaCom() {
    const el = $('comCentral'); const t = COM.tela; if (!el || !t || t.vista !== 'conversa') return;
    const c = COM.conversas.find(x => x.id === t.aberta);
    if (!c) { el.innerHTML = `<section class="card"><p class="muted">${COM.pronto ? 'Mensagem não encontrada.' : 'Carregando…'}</p><button class="btn secundario" id="btnVoltarLista">← Voltar</button></section>`; $('btnVoltarLista').onclick = () => { t.vista = 'lista'; if (COM.pararMsgs) { COM.pararMsgs(); COM.pararMsgs = null; } desenharCentral(); }; return; }
    if (!t.carregando) marcarLidaCom(c);
    const rascunho = $('comResposta') ? $('comResposta').value : (t.rascunho || '');
    const outros = uid => Object.entries(c.lidoPor || {}).filter(([u]) => u !== uid);
    // Lida: alguém do outro lado leu depois da mensagem.
    const lidaPorOutro = m => {
      if (c.tipo === 'comunicado') return null;
      const ehMinhaLado = m.autorPerfil === 'admin' ? (u => (dados.usuarios || []).find(x => x.id === u)?.perfil === 'admin' || u !== c.usuario) : (u => u === c.usuario);
      return outros(m.autorUid).some(([u, v]) => !ehMinhaLado(u) && ms(v) >= ms(m.em));
    };
    let blocoTopo = '';
    if (c.tipo === 'comunicado' && ehAdminCom()) {
      const dest = (c.participantes || []).filter(u => u !== c.criadoPorUid);
      const leram = dest.filter(u => lidoEm(c, u) >= ms(c.ultimaEm));
      blocoTopo = `<details class="leitura"><summary>Lido por <strong>${leram.length} de ${dest.length}</strong> destinatário${dest.length === 1 ? '' : 's'}</summary>
        <ul>${dest.map(u => { const q = quemCom(u); return `<li>${esc(q.nome)}${q.det ? ` <span class="muted">(${esc(q.det)})</span>` : ''} — ${lidoEm(c, u) >= ms(c.ultimaEm) ? `<span class="lida">Lido ${esc(fmtDataHoraCurta((c.lidoPor || {})[u]))}</span>` : '<span class="nao-lida">Não lido</span>'}</li>`; }).join('')}</ul></details>`;
    }
    const partes = c.tipo === 'comunicado'
      ? `De ${esc(c.criadoPorNome || '—')} (Administrador) · ${esc(publicoTexto(c))}`
      : ehAdminCom() ? `${esc(rotuloCom(c))} ↔ Administradores` : 'Você ↔ Administradores';
    let ultimoDia = '';
    const bolhas = t.msgs.map(m => {
      const minha = m.autorUid === perfil.uid;
      const dia = fmtDataSemanaMs(m.em);
      const sep = dia && dia !== ultimoDia ? `<span class="dia-sep">${esc(dia)}</span>` : '';
      ultimoDia = dia || ultimoDia;
      const lida = minha ? lidaPorOutro(m) : null;
      return `${sep}<div class="bolha ${minha ? 'minha' : 'outro'} ${c.tipo === 'comunicado' ? 'bolha-comunicado' : ''}">
        <div class="meta">${minha ? 'Você' : esc(m.autorNome || '—') + ' · ' + NOME_PERFIL(m.autorPerfil)}</div>${esc(m.texto || '').replace(/\n/g, '<br>')}
        <div class="hora">${esc(horaBr(m.em))}${lida === null ? '' : lida ? ' · <span class="st-lida">✓✓ Lida</span>' : ' · <span class="st-enviada">✓ Enviada</span>'}</div></div>`;
    }).join('');
    const podeResponderAqui = c.tipo === 'conversa';
    el.innerHTML = `<section class="card conversa-card">
      <button class="btn secundario pequeno" id="btnVoltarLista" style="margin-bottom:.6rem">← Voltar</button>
      <div class="conv-cab"><span class="selo-tipo ${c.tipo}">${c.tipo === 'comunicado' ? 'COMUNICADO' : 'MENSAGEM'}</span>
        <div class="assunto">${esc(c.assunto || '(sem assunto)')}</div>
        <div class="part">${partes} · ${c.tipo === 'comunicado' ? 'enviado' : 'iniciada'} em ${esc(fmtDataHora(c.criadoEm))}</div></div>
      ${blocoTopo}
      <div class="bolhas" id="comBolhas" aria-live="polite">${t.carregando ? '<p class="muted">Carregando…</p>' : t.erroMsgs ? `<div class="erro">${esc(t.erroMsgs)}</div>` : bolhas}</div>
      ${podeResponderAqui ? `<form class="responder" id="fResponder" novalidate>
          <textarea id="comResposta" maxlength="${COM_MAX_TEXTO}" placeholder="Escreva sua resposta…" aria-label="Resposta" rows="2"></textarea>
          <button class="btn primario" id="btnResponder" type="submit">ENVIAR</button></form><div class="erro" id="erroResposta"></div>`
        : !ehAdminCom() ? `<div class="acoes"><button class="btn primario" id="btnResponderComunicado">Responder aos Administradores (mensagem particular)</button></div>
          <p class="small muted">A resposta a um comunicado é enviada em particular aos Administradores; os outros destinatários não a veem.</p>` : ''}
    </section>`;
    $('btnVoltarLista').onclick = () => { if (COM.pararMsgs) { COM.pararMsgs(); COM.pararMsgs = null; } t.vista = 'lista'; t.aberta = null; t.rascunho = ''; desenharCentral(); };
    if ($('comResposta')) {
      $('comResposta').value = rascunho;
      $('comResposta').oninput = () => { t.rascunho = $('comResposta').value; };
      $('fResponder').onsubmit = e => { e.preventDefault(); responderCom(c); };
    }
    if ($('btnResponderComunicado')) $('btnResponderComunicado').onclick = () => formularioCom('mensagem', { assunto: ('Re: ' + (c.assunto || '')).slice(0, COM_MAX_ASSUNTO), respostaDe: c.id });
    const b = $('comBolhas'); if (b) b.scrollTop = b.scrollHeight;
  }
  const horaBr = v => { const m = ms(v); if (!m) return ''; const d = new Date(m - 3 * 3600 * 1000); return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`; };
  const fmtDataSemanaMs = v => { const m = ms(v); if (!m) return ''; const d = new Date(m - 3 * 3600 * 1000); const p = n => String(n).padStart(2, '0'); return fmtDataSemana(`${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`); };
  const publicoTexto = c => ({ todos: 'para todos os usuários', responsaveis: 'para todos os Responsáveis', paioleiros: 'para todos os Paioleiros', selecionados: 'para usuários selecionados' }[c.publico] || '');
  const previaTexto = t => t.replace(/\s+/g, ' ').trim().slice(0, COM_PREVIA);

  // Nova mensagem numa conversa existente: mensagem + atualização da conversa no mesmo lote.
  async function responderCom(c) {
    const txt = ($('comResposta').value || '').trim();
    const erro = m => { $('erroResposta').textContent = m; };
    if (!txt) return erro('Escreva a mensagem.');
    if (txt.length > COM_MAX_TEXTO) return erro(`A mensagem pode ter no máximo ${COM_MAX_TEXTO} caracteres.`);
    await comBotao($('btnResponder'), async () => {
      try {
        const atual = await getDoc(doc(db, 'conversas', c.id));
        const n = ((atual.exists() && atual.data().qtdMensagens) || 0) + 1, mid = 'm' + n;
        const b = writeBatch(db);
        b.set(doc(db, 'conversas', c.id, 'mensagens', mid), { autorUid: perfil.uid, autorNome: meuNomeCom(), autorPerfil: perfil.perfil, texto: txt, em: serverTimestamp() });
        b.update(doc(db, 'conversas', c.id), {
          ultimaEm: serverTimestamp(), ultimaPorUid: perfil.uid, ultimaPorNome: meuNomeCom(), ultimaTexto: previaTexto(txt),
          ultimaMsgId: mid, qtdMensagens: n, ['lidoPor.' + perfil.uid]: serverTimestamp()
        });
        await b.commit();
        COM.tela.rascunho = '';
        if ($('comResposta')) $('comResposta').value = '';
      } catch (e) { erro('Não foi possível enviar: ' + msgErro(e)); }
    });
  }

  // ---------- Formulários: comunicado (Administrador) e nova mensagem ----------
  function formularioCom(tipo, pre = {}) {
    const t = COM.tela; if (COM.pararMsgs) { COM.pararMsgs(); COM.pararMsgs = null; }
    t.vista = tipo; t.aberta = null;
    t.form = { publico: 'todos', selecionados: new Set(), assunto: pre.assunto || '', texto: '', para: '', respostaDe: pre.respostaDe || null, ...(t.formAnterior && t.formAnterior.tipo === tipo ? t.formAnterior : {}) };
    t.formAnterior = null;
    desenharFormularioCom(tipo);
  }
  const usuariosCom = () => (dados.usuarios || []).filter(u => u.id !== perfil.uid && ['admin', 'responsavel', 'paioleiro', 'catanheiro'].includes(u.perfil))
    .sort((a, b) => (a.perfil === 'responsavel' ? 0 : a.perfil === 'admin' ? 2 : 1) - (b.perfil === 'responsavel' ? 0 : b.perfil === 'admin' ? 2 : 1) || ordemNatural(a.nome || '', b.nome || ''));
  const ehPaioleiroU = u => u.perfil === 'paioleiro' || u.perfil === 'catanheiro';
  function destinatariosCom(f) {
    const us = usuariosCom();
    if (f.publico === 'todos') return us;
    if (f.publico === 'responsaveis') return us.filter(u => u.perfil === 'responsavel');
    if (f.publico === 'paioleiros') return us.filter(ehPaioleiroU);
    return us.filter(u => f.selecionados.has(u.id));
  }
  function desenharFormularioCom(tipo) {
    const el = $('comCentral'), t = COM.tela, f = t.form;
    const us = usuariosCom();
    const guardar = () => {
      if ($('comAssunto')) f.assunto = $('comAssunto').value;
      if ($('comTexto')) f.texto = $('comTexto').value;
      if ($('comPara')) f.para = $('comPara').value;
    };
    if (tipo === 'comunicado') {
      const dest = destinatariosCom(f);
      const cont = { todos: us.length, responsaveis: us.filter(u => u.perfil === 'responsavel').length, paioleiros: us.filter(ehPaioleiroU).length };
      el.innerHTML = `<section class="card"><h2>📣 Enviar comunicado</h2>
        <form id="fCom" novalidate>
          <label>Assunto<input id="comAssunto" maxlength="${COM_MAX_ASSUNTO}" value="${esc(f.assunto)}" autocomplete="off"></label>
          <div class="rotulo-campo">Destinatários</div>
          <div class="opcoes-pub" role="radiogroup" aria-label="Destinatários">
            ${[['todos', 'Todos os usuários', cont.todos], ['responsaveis', 'Todos os Responsáveis', cont.responsaveis], ['paioleiros', 'Todos os Paioleiros', cont.paioleiros], ['selecionados', 'Selecionar usuários', f.selecionados.size ? `${f.selecionados.size} selecionado${f.selecionados.size > 1 ? 's' : ''}` : '']]
              .map(([k, n, q]) => `<label class="${f.publico === k ? 'marcada' : ''}"><input type="radio" name="comPublico" value="${k}" ${f.publico === k ? 'checked' : ''}> ${n} <span class="qtd">${q}</span></label>`).join('')}
          </div>
          ${f.publico === 'selecionados' ? `<div class="resumo-env">${f.selecionados.size ? `<strong>${f.selecionados.size} selecionado${f.selecionados.size > 1 ? 's' : ''}:</strong> ${esc(dest.map(u => `${u.nome} (${quemCom(u.id).det})`).join(', '))} · ` : 'Nenhum usuário selecionado. '}<button type="button" class="link" id="btnEscolherDest">${f.selecionados.size ? 'alterar' : 'escolher usuários'}</button></div>` : ''}
          <label>Mensagem<textarea class="msg" id="comTexto" maxlength="${COM_MAX_TEXTO}" rows="6">${esc(f.texto)}</textarea></label>
          <div class="resumo-env">Será enviado para <strong>${dest.length ? plural(dest.length, 'usuário', 'usuários') : 'ninguém (escolha os destinatários)'}</strong>. Cada destinatário vê o comunicado na aba “Comunicados”; respostas chegam aos Administradores como mensagem particular.</div>
          <div class="erro" id="erroCom"></div>
          <div class="acoes"><button class="btn primario" type="submit" id="btnEnviarCom">ENVIAR COMUNICADO</button><button class="btn secundario" type="button" id="btnCancelarCom">CANCELAR</button></div>
        </form></section>`;
      el.querySelectorAll('[name=comPublico]').forEach(r => r.onchange = () => { guardar(); f.publico = r.value; if (f.publico === 'selecionados' && !f.selecionados.size) return selecaoDestinatarios(); desenharFormularioCom(tipo); });
      if ($('btnEscolherDest')) $('btnEscolherDest').onclick = () => { guardar(); selecaoDestinatarios(); };
    } else {
      const paraAdmin = !ehAdminCom();
      el.innerHTML = `<section class="card"><h2>✉ ${paraAdmin ? 'Mensagem aos Administradores' : 'Nova mensagem'}</h2>
        <form id="fCom" novalidate>
          ${paraAdmin ? '<p class="small muted" style="margin-top:-.3rem">A mensagem é enviada a todos os Administradores; qualquer um deles pode responder.</p>'
            : `<label>Para<select id="comPara"><option value="">Selecione o usuário</option>${us.map(u => `<option value="${u.id}" ${f.para === u.id ? 'selected' : ''}>${esc(u.nome)} — ${esc(quemCom(u.id).det)}</option>`).join('')}</select></label>`}
          <label>Assunto<input id="comAssunto" maxlength="${COM_MAX_ASSUNTO}" value="${esc(f.assunto)}" autocomplete="off"></label>
          <label>Mensagem<textarea class="msg" id="comTexto" maxlength="${COM_MAX_TEXTO}" rows="6">${esc(f.texto)}</textarea></label>
          <div class="erro" id="erroCom"></div>
          <div class="acoes"><button class="btn primario" type="submit" id="btnEnviarCom">ENVIAR MENSAGEM</button><button class="btn secundario" type="button" id="btnCancelarCom">CANCELAR</button></div>
        </form></section>`;
    }
    $('btnCancelarCom').onclick = () => { t.vista = 'lista'; t.form = null; desenharCentral(); };
    $('fCom').onsubmit = e => { e.preventDefault(); guardar(); enviarNovoCom(tipo); };
  }
  function selecaoDestinatarios() {
    const el = $('comCentral'), t = COM.tela, f = t.form;
    const marcados = new Set(f.selecionados);
    let filtro = 'todos', busca = '';
    const grupos = [['responsavel', 'Responsáveis pelos setores'], ['paioleiro', 'Paioleiros'], ['admin', 'Administradores']];
    const grupoDe = u => ehPaioleiroU(u) ? 'paioleiro' : u.perfil;
    function desenhar() {
      const us = usuariosCom().filter(u => (filtro === 'todos' || grupoDe(u) === filtro) && (!busca || normBusca(`${u.nome} ${quemCom(u.id).det} ${u.email || ''}`).includes(busca)));
      el.innerHTML = `<section class="card"><h2>👥 Selecionar destinatários</h2>
        <div class="sel-topo"><input type="search" id="selBusca" placeholder="🔎 Buscar por nome ou setor" value="${esc(busca)}" aria-label="Buscar usuário">
          <div class="chips">${[['todos', 'Todos'], ['responsavel', 'Responsáveis'], ['paioleiro', 'Paioleiros'], ['admin', 'Administradores']].map(([k, n]) => `<button type="button" class="chip ${filtro === k ? 'ativa' : ''}" data-sel-filtro="${k}">${n}</button>`).join('')}</div></div>
        <div class="small muted sel-cont"><strong id="selQtd">${plural(marcados.size, 'selecionado', 'selecionados')}</strong> · <button type="button" class="link" id="selTodos">marcar todos os exibidos</button> · <button type="button" class="link" id="selLimpar">limpar</button></div>
        ${grupos.map(([g, titulo]) => { const l = us.filter(u => grupoDe(u) === g); return l.length ? `<div class="sel-grupo">${titulo}</div>${l.map(u => `<label class="sel-usu ${marcados.has(u.id) ? 'marcada' : ''}"><input type="checkbox" data-sel-usu="${u.id}" ${marcados.has(u.id) ? 'checked' : ''}><span><strong>${esc(u.nome)}</strong><span class="det">${esc(quemCom(u.id).det)}${u.email ? ' · ' + esc(u.email) : ''}</span></span></label>`).join('')}` : ''; }).join('') || '<p class="muted">Nenhum usuário encontrado.</p>'}
        <div class="acoes"><button type="button" class="btn primario" id="selConfirmar">CONFIRMAR (${marcados.size})</button><button type="button" class="btn secundario" id="selCancelar">CANCELAR</button></div></section>`;
      $('selBusca').oninput = () => { busca = normBusca($('selBusca').value.trim()); const pos = $('selBusca').selectionStart; desenhar(); $('selBusca').focus(); try { $('selBusca').setSelectionRange(pos, pos); } catch (e) { /* ok */ } };
      el.querySelectorAll('[data-sel-filtro]').forEach(b => b.onclick = () => { filtro = b.dataset.selFiltro; desenhar(); });
      el.querySelectorAll('[data-sel-usu]').forEach(cb => cb.onchange = () => {
        if (cb.checked) marcados.add(cb.dataset.selUsu); else marcados.delete(cb.dataset.selUsu);
        cb.closest('.sel-usu').classList.toggle('marcada', cb.checked);
        $('selQtd').textContent = plural(marcados.size, 'selecionado', 'selecionados'); $('selConfirmar').textContent = `CONFIRMAR (${marcados.size})`;
      });
      $('selTodos').onclick = () => { us.forEach(u => marcados.add(u.id)); desenhar(); };
      $('selLimpar').onclick = () => { marcados.clear(); desenhar(); };
      $('selConfirmar').onclick = () => { f.selecionados = marcados; f.publico = 'selecionados'; desenharFormularioCom('comunicado'); };
      $('selCancelar').onclick = () => { if (!f.selecionados.size) f.publico = 'todos'; desenharFormularioCom('comunicado'); };
    }
    desenhar();
  }
  async function enviarNovoCom(tipo) {
    const t = COM.tela, f = t.form;
    const erro = m => { $('erroCom').textContent = m; };
    const assunto = String(f.assunto || '').replace(/\s+/g, ' ').trim(), texto = String(f.texto || '').trim();
    let participantes, publico, usuario = null, usuarioNome = null, tipoDoc;
    if (tipo === 'comunicado') {
      const dest = destinatariosCom(f);
      if (!dest.length) return erro('Escolha pelo menos um destinatário.');
      participantes = [perfil.uid, ...dest.map(u => u.id)]; publico = f.publico; tipoDoc = 'comunicado';
    } else if (ehAdminCom()) {
      const u = (dados.usuarios || []).find(x => x.id === f.para);
      if (!u) return erro('Selecione o usuário que vai receber a mensagem.');
      participantes = [perfil.uid, u.id]; publico = 'individual'; usuario = u.id; usuarioNome = u.nome || ''; tipoDoc = 'conversa';
    } else {
      participantes = [perfil.uid]; publico = 'admins'; usuario = perfil.uid; usuarioNome = meuNomeCom(); tipoDoc = 'conversa';
    }
    if (!assunto) return erro('Informe o assunto.');
    if (assunto.length > COM_MAX_ASSUNTO) return erro(`O assunto pode ter no máximo ${COM_MAX_ASSUNTO} caracteres.`);
    if (!texto) return erro('Escreva a mensagem.');
    if (texto.length > COM_MAX_TEXTO) return erro(`A mensagem pode ter no máximo ${COM_MAX_TEXTO} caracteres.`);
    if (participantes.length > 500) return erro('Selecione no máximo 500 destinatários por comunicado.');
    await comBotao($('btnEnviarCom'), async () => {
      const ref = doc(collection(db, 'conversas'));
      try {
        const b = writeBatch(db);
        b.set(ref, {
          tipo: tipoDoc, assunto, publico, participantes, usuario, usuarioNome, respostaDe: f.respostaDe || null,
          criadoPorUid: perfil.uid, criadoPorNome: meuNomeCom(), criadoPorPerfil: perfil.perfil, criadoEm: serverTimestamp(),
          ultimaEm: serverTimestamp(), ultimaPorUid: perfil.uid, ultimaPorNome: meuNomeCom(), ultimaTexto: previaTexto(texto),
          ultimaMsgId: 'm1', qtdMensagens: 1, lidoPor: { [perfil.uid]: serverTimestamp() }
        });
        b.set(doc(db, 'conversas', ref.id, 'mensagens', 'm1'), { autorUid: perfil.uid, autorNome: meuNomeCom(), autorPerfil: perfil.perfil, texto, em: serverTimestamp() });
        await b.commit();
      } catch (e) { return erro('Não foi possível enviar: ' + msgErro(e)); }
      t.form = null; t.vista = 'lista'; t.aba = 'enviadas';
      desenharCentral(tipo === 'comunicado' ? `✅ Comunicado “${assunto}” enviado para ${plural(participantes.length - 1, 'usuário', 'usuários')}.`
        : ehAdminCom() ? `✅ Mensagem enviada para ${usuarioNome}.` : '✅ Mensagem enviada aos Administradores.');
    });
  }

  /* ---------- Login ---------- */
  function telaLogin() {
    const msg = mensagemLogin; mensagemLogin = '';
    app.innerHTML = `
    <div class="login-wrap">
      <form class="card login" id="fLogin" novalidate>
        <span class="marca">PEDIDO</span>
        <h1>Acesso ao sistema</h1>
        <p class="muted" style="margin-top:-.3rem;margin-bottom:1.2rem">Distribuição de pedidos para atletas</p>
        <label>Usuário/e-mail<input type="email" name="email" autocomplete="username" placeholder="seu@email.com"></label>
        <label>Senha<input type="password" name="senha" autocomplete="current-password"></label>
        <div class="erro" id="erroLogin">${esc(msg)}</div>
        <button class="btn primario" type="submit" id="btnEntrar">Entrar</button>
      </form>
    </div>`;
    $('fLogin').onsubmit = e => {
      e.preventDefault();
      const f = new FormData(e.target);
      const email = String(f.get('email')).trim();
      const senha = String(f.get('senha'));
      if (!email || !senha) { $('erroLogin').textContent = 'Informe o usuário/e-mail e a senha.'; return; }
      comBotao($('btnEntrar'), async () => {
        try { await signInWithEmailAndPassword(auth, email, senha); }
        catch (err) { if ($('erroLogin')) $('erroLogin').textContent = msgErro(err); }
      });
    };
  }

  /* ================= Responsável ================= */
  let mesCalendario = null;   // { ano, mes (1-12) } exibido no calendário
  let dataSelecionada = null; // 'AAAA-MM-DD'

  async function telaResponsavel(mensagem) {
    app.innerHTML = CARREGANDO;
    let mod;
    try {
      const [mSnap, eventos, itens, solicitacoes, contadores] = await Promise.all([
        getDoc(doc(db, 'modalidades', perfil.modalidadeId)),
        // Eventos: apenas para exibir a data de solicitações antigas (anteriores ao calendário).
        listaConsulta(query(collection(db, 'eventos'), where('modalidadeId', '==', perfil.modalidadeId))).catch(() => []),
        lista('itens'),
        listaConsulta(query(collection(db, 'solicitacoes'), where('modalidadeId', '==', perfil.modalidadeId))),
        listaConsulta(query(collection(db, 'contadores'), where('setorId', '==', perfil.modalidadeId))).catch(() => [])
      ]);
      if (!mSnap.exists()) return sair('O setor vinculado ao seu acesso não foi encontrado. Procure o Administrador.');
      mod = { id: mSnap.id, ...mSnap.data() };
      dados = { ...vazio(), modalidades: [mod], eventos, itens, solicitacoes, contadores };
    } catch (e) {
      return telaFalha('Solicitação de pedidos', e, () => telaResponsavel());
    }

    const minhas = dados.solicitacoes.slice().sort((a, b) => dataDe(b).localeCompare(dataDe(a)) || ms(b.criadoEm) - ms(a.criadoEm));
    app.innerHTML = cabecalho('Solicitação de pedidos') + `
    <main class="conteudo estreito">
      ${mensagem ? `<div class="aviso">${esc(mensagem)}</div>` : ''}
      <section class="card" id="secCalendario"></section>
      <section class="card" id="secSolicitacao" hidden></section>
      <section class="card">
        <h2>Solicitações do setor</h2>
        ${minhas.length ? `<div class="tabela-wrap"><table>
          <thead><tr><th>Data da retirada</th><th>Retirada</th><th class="num">Quantidade</th><th>Itens</th><th>Status</th><th>Registrada em</th></tr></thead>
          <tbody>${minhas.map(s => `<tr class="${classeLinha(s)}">
            <td><strong>${esc(fmtDataSemana(dataDe(s)))}</strong>${criadaPeloAdmin(s) ? ' <span class="selo-admin">Criada pelo Administrador</span>' : ''}</td>
            <td>${esc(textoRetirada(s))}</td>
            <td class="num">${fmtQtd(s.quantidade)}</td>
            <td>${listaItensHtml(s)}</td>
            <td>${seloStatus(s)}</td>
            <td>${fmtDataHora(s.criadoEm)}</td>
          </tr>`).join('')}</tbody></table></div>` : '<p class="muted">Nenhuma solicitação registrada.</p>'}
      </section>
    </main>`;
    ligarSair();
    if (!mesCalendario) { const h = hojeISO(); mesCalendario = { ano: +h.slice(0, 4), mes: +h.slice(5, 7) }; }
    dataSelecionada = null;
    desenharCalendario(mod);
  }

  // Limite diário de QUANTIDADE do setor (campo "limite" do setor, definido pelo
  // Administrador): a soma das quantidades de todas as solicitações do setor na mesma
  // data não pode ultrapassá-lo. É independente do limite de NÚMERO de pedidos por dia.
  // O limite de quantidade do setor (campo "limite") vale para CADA item: na mesma data,
  // a soma dos pedidos do setor de um item não pode passar dele (ex.: limite 20 → até
  // 20 L de água, 20 kg de café...). Solicitações feitas pelo Administrador não contam.
  const MSG_SEM_LIMITE = 'O limite de quantidade deste setor ainda não foi definido pelo Administrador.';
  function msgLimiteItem(m, it, ja, tentando, admin) {
    if (admin) return `${it.nome}: o limite do setor ${m.nome} é de ${qtdUn(m.limite, it.unidade)} por item nesta solicitação (informado: ${qtdUn(tentando, it.unidade)}).`;
    const disp = Math.max(0, arred(m.limite - ja));
    return `${it.nome}: o limite do setor ${m.nome} é de ${qtdUn(m.limite, it.unidade)} por item na data. ` +
      `Já solicitado: ${qtdUn(ja, it.unidade)} · disponível: ${qtdUn(disp, it.unidade)} · informado: ${qtdUn(tentando, it.unidade)}.`;
  }
  const msgPrazoEncerrado = dt => `O prazo para solicitar para ${fmtData(dt)} encerrou às ${PRAZO_TEXTO} (horário de Brasília). Não é mais possível solicitar para esta data.`;
  const MSG_DATA_PASSADA = 'Não é possível solicitar para datas anteriores a hoje.';
  const msgForaPermissao = () => `Seu acesso permite retirada somente até 1 dia após a solicitação: hoje (${fmtData(hojeISO())}) ou amanhã (${fmtData(amanhaISO())}).`;
  const msgSituacao = (sit, dt) => sit === 'passada' ? MSG_DATA_PASSADA : sit === 'foraPermissao' ? msgForaPermissao() : msgPrazoEncerrado(dt);
  // Aviso exibido ao Responsável que tem permissões especiais.
  function avisoPermissoes() {
    const p = permissoesDe(perfil), partes = [];
    if (p.qualquerHorario) partes.push(`você pode solicitar <strong>em qualquer horário</strong> (sem o limite das ${PRAZO_TEXTO})`);
    if (p.aprovacaoAutomatica) partes.push('seus pedidos entram <strong>já como “Pedido Recebido”</strong> (aprovação automática)');
    if (p.retiradaAteUmDia) partes.push('a retirada deve ser <strong>hoje ou amanhã</strong> (até 1 dia após a solicitação)');
    if (!partes.length) return '';
    return `<div class="aviso-perm">🔐 <strong>Permissões especiais do seu acesso:</strong> ${partes.join('; ')}. Os limites de quantidade e de pedidos por dia continuam valendo.</div>`;
  }
  // ---------- Limite de pedidos por dia (por setor) ----------
  // Cada setor tem seu "Limite de pedidos por dia" (padrão: 1). A contagem é por data
  // de retirada e fica no documento contadores/{setor}_{data}; cada nova solicitação
  // ocupa a posição seguinte (id {setor}_{data}_{n}). Conta solicitações, não itens.
  const limiteDia = m => (Number.isInteger(m?.limiteDiario) && m.limiteDiario >= 1) ? m.limiteDiario : 1;
  const idContador = (setorId, dt) => `${setorId}_${dt}`;
  // Solicitações do próprio setor na data (as do Administrador ficam fora dos limites diários).
  const solsDoSetorNaData = dt => dados.solicitacoes.filter(s => dataDe(s) === dt && !criadaPeloAdmin(s));
  function usadosNaData(dt) {
    const c = (dados.contadores || []).find(x => x.data === dt);
    return Math.max(c ? c.n || 0 : 0, solsDoSetorNaData(dt).length);
  }
  // Total já contado de um item no contador da data. Contadores anteriores à contagem
  // por item usam o total antigo do dia para todos os itens ("legado"): o Firebase faz a mesma conta.
  const legadoDoContador = c => c ? (c.legado ?? (c.total || 0)) : 0;
  const itemNoContador = (c, id) => !c ? 0 : (c.itens && c.itens[id] != null ? c.itens[id] : legadoDoContador(c));
  // Quantidade de um item já solicitada pelo setor na data.
  function quantidadeItemNaData(dt, id) {
    const c = (dados.contadores || []).find(x => x.data === dt);
    const soma = arred(solsDoSetorNaData(dt).reduce((t, s) => t + ((s.itens && s.itens[id]) ? s.itens[id].quantidade || 0 : 0), 0));
    return Math.max(itemNoContador(c, id), soma);
  }
  const disponivelItemNaData = (mod, dt, id) => mod.limite == null ? 0 : Math.max(0, arred(mod.limite - quantidadeItemNaData(dt, id)));
  const restantesNaData = (mod, dt) => Math.max(0, limiteDia(mod) - usadosNaData(dt));
  const msgLimiteDiario = (mod, dt) => `Seu setor já atingiu o limite diário de ${plural(limiteDia(mod), 'pedido', 'pedidos')} para ${fmtData(dt)}. Não é possível fazer novas solicitações para esta data.`;

  // ---------- Calendário ----------
  function desenharCalendario(mod, aviso) {
    const { ano, mes } = mesCalendario;
    const hoje = hojeISO();
    const mesAtual = hoje.slice(0, 7) === `${ano}-${String(mes).padStart(2, '0')}`;
    const primeiroDiaSemana = new Date(Date.UTC(ano, mes - 1, 1)).getUTCDay();
    const diasNoMes = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
    const limite = limiteDia(mod);

    let celulas = '';
    for (let i = 0; i < primeiroDiaSemana; i++) celulas += '<div class="dia vazio"></div>';
    for (let dia = 1; dia <= diasNoMes; dia++) {
      const dt = isoData(ano, mes, dia);
      const sit = situacaoParaMim(dt);
      const usados = usadosNaData(dt);
      const cheio = usados >= limite;
      const classes = ['dia', sit === 'foraPermissao' ? 'encerrada fora-perm' : sit, dt === hoje ? 'hoje' : '', cheio ? 'solicitado' : usados ? 'parcial' : '', dt === dataSelecionada ? 'selecionado' : ''].join(' ');
      const titulo = sit === 'passada' ? 'Data anterior a hoje'
        : sit === 'foraPermissao' ? 'Fora do limite de retirada (até 1 dia após a solicitação)'
        : sit === 'encerrada' ? `Prazo encerrado (${PRAZO_TEXTO})`
        : cheio ? `Limite diário atingido (${usados}/${limite} pedidos)` : usados ? `${usados} de ${limite} pedidos feitos` : 'Disponível';
      celulas += `<button type="button" class="${classes}" data-dia="${dt}" ${sit === 'passada' ? 'disabled' : ''} title="${titulo}" aria-label="${fmtData(dt)}: ${titulo}">
        <span class="num-dia">${dia}</span>${usados ? `<span class="marca-dia">${cheio ? '✓' : ''}${limite > 1 ? `${usados}/${limite}` : ''}</span>` : sit === 'encerrada' ? '<span class="marca-dia">⏱</span>' : ''}
      </button>`;
    }

    $('secCalendario').innerHTML = `
      <h2>Escolha a data da retirada</h2>
      <p class="muted small" style="margin-top:-.3rem">Solicitações até as <strong>${PRAZO_TEXTO} do próprio dia</strong> da retirada (horário de Brasília). Retirada sempre das <strong>${RETIRADA_TEXTO}</strong>. Limites do seu setor por data: <strong>${plural(limiteDia(mod), 'pedido', 'pedidos')}</strong> e <strong>até ${mod.limite != null ? fmtQtd(mod.limite) : '—'} de cada item</strong> (soma dos pedidos da data).</p>
      ${avisoPermissoes()}
      <div class="calendario">
        <div class="cal-topo">
          <button type="button" class="btn secundario pequeno" id="calAnt" ${mesAtual ? 'disabled' : ''} aria-label="Mês anterior">‹</button>
          <strong>${NOMES_MESES[mes - 1]} de ${ano}</strong>
          <button type="button" class="btn secundario pequeno" id="calProx" aria-label="Próximo mês">›</button>
        </div>
        <div class="cal-semana">${['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'].map(d => `<span>${d}</span>`).join('')}</div>
        <div class="cal-grade">${celulas}</div>
        <div class="cal-legenda">
          <span><i class="leg disponivel"></i>Disponível</span>
          <span><i class="leg parcial"></i>Com pedidos (ainda há vagas)</span>
          <span><i class="leg solicitado"></i>Limite diário atingido</span>
          <span><i class="leg encerrada"></i>Prazo encerrado</span>
        </div>
      </div>
      <div class="erro" id="erroCal" style="margin-top:.8rem">${esc(aviso || '')}</div>`;

    $('calAnt').onclick = () => { mesCalendario = mes === 1 ? { ano: ano - 1, mes: 12 } : { ano, mes: mes - 1 }; desenharCalendario(mod); };
    $('calProx').onclick = () => { mesCalendario = mes === 12 ? { ano: ano + 1, mes: 1 } : { ano, mes: mes + 1 }; desenharCalendario(mod); };
    document.querySelectorAll('[data-dia]').forEach(b => b.onclick = () => {
      const dt = b.dataset.dia;
      const sit = situacaoParaMim(dt);
      if (sit === 'passada') return desenharCalendario(mod, MSG_DATA_PASSADA);
      if (sit !== 'aberta') { dataSelecionada = null; $('secSolicitacao').hidden = true; return desenharCalendario(mod, msgSituacao(sit, dt)); }
      if (restantesNaData(mod, dt) <= 0) { dataSelecionada = null; $('secSolicitacao').hidden = true; return desenharCalendario(mod, msgLimiteDiario(mod, dt)); }
      dataSelecionada = dt;
      desenharCalendario(mod);
      formularioSolicitacao(mod, { data: dt });
      $('secSolicitacao').scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    });
  }

  // Validação usada no formulário e novamente antes de gravar (com dados atualizados).
  // Cada item tem a sua quantidade (d.pedidos = [{ id, quantidade }]).
  // jaPorItem(id): quanto do item o setor já pediu na data (não se aplica ao Administrador).
  // A baixa no estoque só ocorre quando o pedido é marcado como "Fornecido".
  function validarSolicitacao(mod, d, catalogo, jaPorItem = () => 0, admin = false) {
    const erros = [], itens = [];
    if (!admin) {
      const sit = situacaoParaMim(d.data);
      if (sit !== 'aberta') erros.push(msgSituacao(sit, d.data));
    }
    if (mod.limite == null) erros.push(MSG_SEM_LIMITE);
    if (!d.pedidos.length) erros.push('Informe a quantidade de pelo menos um item.');
    if (d.pedidos.length > MAX_ITENS_POR_SOLICITACAO) erros.push(`Informe no máximo ${MAX_ITENS_POR_SOLICITACAO} itens por solicitação.`);
    for (const { id, quantidade } of d.pedidos) {
      const atual = catalogo.find(c => c.id === id);
      if (!atual || !atual.ativo) { erros.push('Um dos itens selecionados não está mais disponível.'); continue; }
      if (mod.limite != null) {
        const ja = admin ? 0 : jaPorItem(id);
        if (maior(arred(ja + quantidade), mod.limite)) erros.push(msgLimiteItem(mod, atual, ja, quantidade, admin));
      }
      if (maior(quantidade, atual.saldo))
        erros.push(`${atual.nome}: estoque insuficiente (necessário ${qtdUn(quantidade, atual.unidade)}; disponível ${qtdUn(Math.max(atual.saldo, 0), atual.unidade)}).`);
      itens.push({ id, nome: atual.nome, unidade: atual.unidade, quantidade });
    }
    return { erros, itens };
  }
  const somaItens = itens => arred(itens.reduce((t, i) => t + i.quantidade, 0));

  // Tabela ITEM → UNIDADE → QUANTIDADE (Responsável e Nova Solicitação do Administrador).
  function tabelaItensQuantidade(disponiveis, valores, dica) {
    return `<div class="tabela-wrap"><table class="tabela-qtd">
      <thead><tr><th>Item</th><th>Unidade</th><th class="num">Quantidade</th></tr></thead>
      <tbody>${disponiveis.map(i => {
        const semEstoque = !(i.saldo > EPS), v = (valores || {})[i.id];
        const info = semEstoque ? '' : dica(i);
        return `<tr class="${semEstoque ? 'linha-inativa' : ''}${v ? ' marcado' : ''}" data-linha-item="${i.id}">
          <td><strong>${esc(i.nome)}</strong>${semEstoque ? ' <span class="status inativo">Sem estoque</span>' : ''}${info ? `<div class="small muted dica-item">${info}</div>` : ''}</td>
          <td>${esc(i.unidade)}</td>
          <td class="num"><input type="text" inputmode="decimal" data-qtd-item="${i.id}" placeholder="0" value="${v ? editavel(v) : ''}" ${semEstoque ? 'disabled' : ''} aria-label="Quantidade de ${esc(i.nome)} (${esc(i.unidade)})"></td>
        </tr>`;
      }).join('')}</tbody></table></div>`;
  }
  function ligarTabelaQuantidade(raiz) {
    raiz.querySelectorAll('[data-qtd-item]').forEach(inp => inp.oninput = () => {
      const n = paraNumero(inp.value);
      inp.closest('tr').classList.toggle('marcado', n != null && !Number.isNaN(n) && n > EPS);
    });
  }
  // Lê as quantidades digitadas. Devolve { pedidos, erro }.
  function lerQuantidades(raiz) {
    const pedidos = [];
    for (const inp of raiz.querySelectorAll('[data-qtd-item]:not([disabled])')) {
      const n = paraNumero(inp.value);
      if (n == null || (!Number.isNaN(n) && !(n > EPS))) continue;          // em branco ou zero: item não pedido
      const nome = item(inp.dataset.qtdItem)?.nome || 'Item';
      if (Number.isNaN(n)) return { erro: `${nome}: quantidade inválida (${DICA_DECIMAL}; até 3 casas decimais).` };
      pedidos.push({ id: inp.dataset.qtdItem, quantidade: n });
    }
    return { pedidos };
  }

  function formularioSolicitacao(mod, valores) {
    const disponiveis = itensOrdenados().filter(i => i.ativo);
    const qtdIniciais = {}; (valores.itens || []).forEach(i => { qtdIniciais[i.id] = i.quantidade; });
    const sec = $('secSolicitacao');
    sec.hidden = false;
    sec.innerHTML = `
      <h2>Solicitação de pedidos</h2>
      <form id="fSol" novalidate>
        <label>Setor<input value="${esc(mod.nome)}" readonly></label>
        <label>Data da retirada<input id="inpData" value="${esc(fmtDataSemana(valores.data))}" readonly></label>
        <div class="retirada-fixa">
          <span class="rotulo">Horário de retirada</span>
          <strong>${RETIRADA_TEXTO}</strong>
          <span class="small">Horário fixo para todas as solicitações.</span>
        </div>
        <p class="muted small" style="margin-top:-.3rem">${temPermissao(perfil, 'qualquerHorario') ? `Seu acesso permite enviar <strong>em qualquer horário</strong> até o fim do dia ${esc(fmtData(valores.data))} (horário de Brasília).` : `Prazo para enviar: até as ${PRAZO_TEXTO} de ${esc(fmtData(valores.data))} (horário de Brasília).`}</p>
        <div class="aviso" id="avisoRestantes">Para esta data você ainda pode fazer <strong>${plural(restantesNaData(mod, valores.data), 'pedido', 'pedidos')}</strong> (limite: ${plural(limiteDia(mod), 'pedido', 'pedidos')} por dia).
          ${mod.limite != null ? `Limite do setor: <strong>até ${fmtQtd(mod.limite)} de cada item</strong> na data (soma dos pedidos do dia).` : esc(MSG_SEM_LIMITE)}</div>

        <h3 style="font-size:1rem;margin-top:1rem">Itens do pedido</h3>
        ${disponiveis.length ? `
        <p class="muted small" style="margin-top:-.3rem">Informe a quantidade de cada item desejado (até ${MAX_ITENS_POR_SOLICITACAO} itens). Deixe em branco os itens que não quiser.</p>
        ${tabelaItensQuantidade(disponiveis, qtdIniciais, i => {
          if (mod.limite == null) return '';
          const ja = quantidadeItemNaData(valores.data, i.id);
          return ja > EPS ? `disponível nesta data: <strong>${esc(qtdUn(disponivelItemNaData(mod, valores.data, i.id), i.unidade))}</strong> de ${esc(fmtQtd(mod.limite))}`
            : `até ${esc(qtdUn(mod.limite, i.unidade))} na data`;
        })}` : '<p class="muted">Nenhum item disponível no momento.</p>'}

        <div class="erro" id="erroSol" style="margin-top:1rem"></div>
        <div class="acoes">
          <button class="btn primario" type="submit">Continuar</button>
          <button class="btn secundario" type="button" id="btnTrocarData">Escolher outra data</button>
        </div>
      </form>`;

    $('btnTrocarData').onclick = () => { dataSelecionada = null; sec.hidden = true; desenharCalendario(mod); };
    ligarTabelaQuantidade(sec);
    $('fSol').onsubmit = e => {
      e.preventDefault();
      const erro = msg => { $('erroSol').textContent = msg; };
      if (restantesNaData(mod, valores.data) <= 0) return erro(msgLimiteDiario(mod, valores.data));
      const lidas = lerQuantidades($('fSol'));
      if (lidas.erro) return erro(lidas.erro);
      const d = { data: valores.data, pedidos: lidas.pedidos };
      const { erros, itens } = validarSolicitacao(mod, d, dados.itens, id => quantidadeItemNaData(d.data, id));
      if (erros.length) return erro(erros.join('\n'));
      d.itens = itens;
      resumoSolicitacao(mod, d);
    };
  }

  function resumoSolicitacao(mod, d) {
    $('secSolicitacao').innerHTML = `
      <h2>Resumo da solicitação</h2>
      <p class="muted">Confira os dados antes de confirmar.</p>
      <dl class="resumo">
        <dt>Setor</dt><dd>${esc(mod.nome)}</dd>
        <dt>Data da retirada</dt><dd>${esc(fmtDataSemana(d.data))}</dd>
        <dt>Horário de retirada</dt><dd>${RETIRADA_TEXTO}</dd>
        <dt>Itens</dt><dd>${d.itens.map(i => `${esc(i.nome)}: ${esc(qtdUn(i.quantidade, i.unidade))}`).join('<br>')}</dd>
      </dl>
      <div class="erro" id="erroConf"></div>
      <div class="acoes">
        <button class="btn primario" id="btnConfirmar">Confirmar Solicitação</button>
        <button class="btn secundario" id="btnVoltar">Voltar</button>
      </div>`;
    $('btnVoltar').onclick = () => formularioSolicitacao(mod, d);
    $('btnConfirmar').onclick = () => comBotao($('btnConfirmar'), async () => {
      const erro = msg => { $('erroConf').textContent = msg; };
      const contRef = doc(db, 'contadores', idContador(mod.id, d.data));
      let itensMap, modAtual;
      try {
        // Confere permissões, limites e estoque com os dados mais recentes.
        const [uSnap, mSnap, ...snaps] = await Promise.all([
          getDoc(doc(db, 'usuarios', perfil.uid)),
          getDoc(doc(db, 'modalidades', mod.id)),
          ...d.pedidos.map(x => getDoc(doc(db, 'itens', x.id)))
        ]);
        if (uSnap.exists()) perfil.permissoes = uSnap.data().permissoes || {};
        // Prazo (e permissões) conferidos de novo no momento da confirmação.
        const sit = situacaoParaMim(d.data);
        if (sit !== 'aberta') return erro(msgSituacao(sit, d.data));
        modAtual = { id: mSnap.id, ...mSnap.data() };
        const catalogo = snaps.filter(s => s.exists()).map(s => ({ id: s.id, ...s.data() }));
        const { erros, itens } = validarSolicitacao(modAtual, d, catalogo);
        if (erros.length) return erro(erros.join('\n'));
        itensMap = {};
        itens.forEach(i => { itensMap[i.id] = { nome: i.nome, unidade: i.unidade, quantidade: i.quantidade }; });
      } catch (e) { return erro(msgErro(e)); }

      // Ocupa a próxima posição do dia. Se outra solicitação do setor for gravada ao
      // mesmo tempo, o Firebase recusa uma delas e o sistema tenta a posição seguinte.
      const quantidadeTotal = somaItens(d.itens);
      for (let tentativa = 0; tentativa < 4; tentativa++) {
        let n, totalAnterior, contAnterior;
        try {
          const cSnap = await getDoc(contRef);
          contAnterior = cSnap.exists() ? cSnap.data() : null;
          n = (contAnterior ? contAnterior.n || 0 : 0) + 1;
          totalAnterior = contAnterior ? contAnterior.total || 0 : 0;
        } catch (e) { return erro(msgErro(e)); }
        const usadosAgora = Math.max(n - 1, solsDoSetorNaData(d.data).length);
        if (usadosAgora >= limiteDia(modAtual)) return erro(msgLimiteDiario(modAtual, d.data));
        // Limite do setor para cada item, somando os pedidos da data (o Firebase confere a mesma conta).
        if (modAtual.limite == null) return erro(MSG_SEM_LIMITE);
        const excedidos = d.itens.map(i => {
          const ja = Math.max(itemNoContador(contAnterior, i.id), quantidadeItemNaData(d.data, i.id));
          return maior(arred(ja + i.quantidade), modAtual.limite) ? msgLimiteItem(modAtual, i, ja, i.quantidade) : '';
        }).filter(Boolean);
        if (excedidos.length) return erro(excedidos.join('\n'));
        const itensCont = { ...((contAnterior && contAnterior.itens) || {}) };
        d.itens.forEach(i => { itensCont[i.id] = arred(itemNoContador(contAnterior, i.id) + i.quantidade); });
        const solRef = doc(db, 'solicitacoes', `${mod.id}_${d.data}_${n}`);
        try {
          const lote = writeBatch(db);
          lote.set(contRef, { setorId: mod.id, data: d.data, n, total: arred(totalAnterior + quantidadeTotal), itens: itensCont, legado: legadoDoContador(contAnterior) });
          // A solicitação não mexe no estoque: a baixa é feita no "Fornecido".
          // Com a permissão "Aprovação automática" ela já entra como "Pedido Recebido".
          const auto = temPermissao(perfil, 'aprovacaoAutomatica');
          lote.set(solRef, {
            modalidadeId: mod.id,
            data: d.data,
            horarioRetirada: HORARIO_RETIRADA,
            quantidade: quantidadeTotal,
            itens: itensMap,
            usuarioId: perfil.uid,
            usuarioNome: perfil.nome,
            status: auto ? 'recebido' : 'pendente',
            ...(auto ? { recebidoEm: serverTimestamp(), recebidoPorUid: perfil.uid, recebidoPorNome: 'Aprovação automática', aprovacaoAutomatica: true } : {}),
            baixaNoFornecimento: true,
            criadoEm: serverTimestamp()
          });
          await lote.commit();
          return telaResponsavel(auto ? 'Solicitação registrada com sucesso e já aprovada (Pedido Recebido).' : 'Solicitação registrada com sucesso.');
        } catch (e) {
          // Se a gravação chegou ao servidor e só a resposta se perdeu, não repete.
          try {
            const ja = await getDoc(solRef);
            if (ja.exists() && ja.data().usuarioId === perfil.uid) return telaResponsavel('Solicitação registrada com sucesso.');
          } catch (_) { /* sem acesso ou sem conexão */ }
          if (e.code !== 'permission-denied') return erro(msgErro(e));
          if (situacaoParaMim(d.data) !== 'aberta') return erro(msgSituacao(situacaoParaMim(d.data), d.data));
          // Permissões alteradas pelo Administrador durante o envio: confere de novo.
          try { const u = await getDoc(doc(db, 'usuarios', perfil.uid)); if (u.exists()) { const antes = JSON.stringify(permissoesDe(perfil)); perfil.permissoes = u.data().permissoes || {}; if (JSON.stringify(permissoesDe(perfil)) !== antes) return erro('Suas permissões foram alteradas pelo Administrador. Volte e revise a solicitação.'); } } catch (_) { /* segue */ }
          // Outra solicitação ocupou esta posição: tenta de novo com o contador atualizado.
        }
      }
      erro('Não foi possível registrar: o prazo, o limite diário, o estoque ou os limites foram alterados. Volte e revise a solicitação.');
    });
  }

  /* ================= Nova Solicitação do Administrador ================= */
  // Sem prazo de horário nem calendário (qualquer data, inclusive passada). Fica vinculada
  // ao setor escolhido, respeita o limite do setor em cada item (nesta solicitação), não
  // conta nos limites diários do setor e já entra como "Pedido Recebido". Sem baixa no
  // estoque: a baixa só ocorre no FORNECER.
  function painelNovaSolicitacao(alvo, valores = {}) {
    const setores = dados.modalidades;
    const setorId = valores.setorId || setores[0]?.id || '';
    const mod = modalidade(setorId);
    const disponiveis = itensOrdenados().filter(i => i.ativo);
    const qtd = {}; (valores.itens || []).forEach(i => { qtd[i.id] = i.quantidade; });
    alvo.innerHTML = `
      <section class="card nova-sol" id="secNovaSol">
        <h2>➕ Nova Solicitação <span class="selo-admin">Administrador</span></h2>
        <p class="muted small" style="margin-top:-.3rem">Sem prazo de horário ou calendário: qualquer data (inclusive passadas) e qualquer hora. A solicitação fica vinculada ao setor escolhido e já entra como <strong>“Pedido Recebido”</strong>. O estoque só baixa quando o pedido for fornecido.</p>
        ${setores.length ? `<form id="fNovaSol" novalidate>
          <div class="grade">
            <label>Setor<select id="novaSetor">${setores.map(m => `<option value="${m.id}" ${m.id === setorId ? 'selected' : ''}>${esc(m.nome)}</option>`).join('')}</select></label>
            <label>Data da retirada<input type="date" id="novaData" value="${esc(valores.data || hojeISO())}"></label>
          </div>
          <div class="aviso" style="font-weight:500">${mod && mod.limite != null
            ? `Limite do setor ${esc(mod.nome)}: <strong>até ${fmtQtd(mod.limite)} de cada item</strong> nesta solicitação. Solicitações do Administrador <strong>não contam</strong> nos limites diários do setor.`
            : esc(MSG_SEM_LIMITE)}</div>
          <h3 style="font-size:1rem;margin-top:.6rem">Itens do pedido</h3>
          ${disponiveis.length ? `<p class="muted small" style="margin-top:-.3rem">Informe a quantidade de cada item (até ${MAX_ITENS_POR_SOLICITACAO} itens). Deixe em branco os itens que não quiser.</p>
            ${tabelaItensQuantidade(disponiveis, qtd, i => mod && mod.limite != null ? `máx. ${esc(qtdUn(mod.limite, i.unidade))} (limite do setor)` : '')}`
            : '<p class="muted">Nenhum item disponível no momento.</p>'}
          <div class="erro" id="erroNovaSol" style="margin-top:.8rem"></div>
          <div class="acoes">
            <button class="btn primario" type="submit">Continuar</button>
            <button class="btn secundario" type="button" id="btnCancelarNova">Cancelar</button>
          </div>
        </form>` : '<p class="muted">Cadastre um setor antes de fazer solicitações.</p>'}
      </section>`;
    if (!setores.length) return;
    const ler = () => ({ setorId: $('novaSetor').value, data: $('novaData').value, ...lerQuantidades($('fNovaSol')) });
    ligarTabelaQuantidade(alvo);
    $('novaSetor').onchange = () => { const v = ler(); painelNovaSolicitacao(alvo, { setorId: v.setorId, data: v.data, itens: v.pedidos || [] }); };
    $('btnCancelarNova').onclick = () => { alvo.innerHTML = ''; alvo.hidden = true; const b = $('btnNovaSol'); if (b) b.classList.remove('ativa-menu'); };
    $('fNovaSol').onsubmit = e => {
      e.preventDefault();
      const erro = msg => { $('erroNovaSol').textContent = msg; };
      const v = ler();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v.data || '')) return erro('Informe a data da retirada.');
      if (v.erro) return erro(v.erro);
      const m = modalidade(v.setorId);
      if (!m) return erro('Escolha o setor.');
      const { erros, itens } = validarSolicitacao(m, { data: v.data, pedidos: v.pedidos }, dados.itens, undefined, true);
      if (erros.length) return erro(erros.join('\n'));
      resumoNovaSolicitacao(alvo, m, { setorId: m.id, data: v.data, pedidos: v.pedidos, itens });
    };
  }

  function resumoNovaSolicitacao(alvo, m, d) {
    alvo.innerHTML = `
      <section class="card nova-sol" id="secNovaSol">
        <h2>Confirme a solicitação</h2>
        <dl class="resumo">
          <dt>Setor</dt><dd>${esc(m.nome)}</dd>
          <dt>Data da retirada</dt><dd>${esc(fmtDataSemana(d.data))}</dd>
          <dt>Retirada</dt><dd>${RETIRADA_TEXTO}</dd>
          <dt>Itens</dt><dd>${d.itens.map(i => `${esc(i.nome)}: ${esc(qtdUn(i.quantidade, i.unidade))}`).join('<br>')}</dd>
          <dt>Status</dt><dd><span class="status recebido">◐ Pedido Recebido</span></dd>
          <dt>Criada por</dt><dd>${esc(perfil.nome)} <span class="selo-admin">Administrador</span></dd>
        </dl>
        <p class="muted small">O estoque não é alterado agora: a baixa ocorre somente no FORNECER.</p>
        <div class="erro" id="erroConfNova"></div>
        <div class="acoes">
          <button class="btn primario" id="btnConfirmarNova">Confirmar Solicitação</button>
          <button class="btn secundario" id="btnVoltarNova">Voltar</button>
        </div>
      </section>`;
    $('btnVoltarNova').onclick = () => painelNovaSolicitacao(alvo, d);
    $('btnConfirmarNova').onclick = () => comBotao($('btnConfirmarNova'), async () => {
      const erro = msg => { $('erroConfNova').textContent = msg; };
      try {
        // Confere o limite do setor e o estoque com os dados mais recentes.
        const [mSnap, ...snaps] = await Promise.all([
          getDoc(doc(db, 'modalidades', m.id)),
          ...d.pedidos.map(x => getDoc(doc(db, 'itens', x.id)))
        ]);
        if (!mSnap.exists()) return erro('O setor escolhido não existe mais.');
        const mAtual = { id: mSnap.id, ...mSnap.data() };
        const catalogo = snaps.filter(s => s.exists()).map(s => ({ id: s.id, ...s.data() }));
        const { erros, itens } = validarSolicitacao(mAtual, d, catalogo, undefined, true);
        if (erros.length) return erro(erros.join('\n'));
        const itensMap = {};
        itens.forEach(i => { itensMap[i.id] = { nome: i.nome, unidade: i.unidade, quantidade: i.quantidade }; });
        const solRef = doc(db, 'solicitacoes', `${m.id}_${d.data}_adm${Date.now()}`);
        await setDoc(solRef, {
          modalidadeId: m.id,
          data: d.data,
          horarioRetirada: HORARIO_RETIRADA,
          quantidade: somaItens(itens),
          itens: itensMap,
          usuarioId: perfil.uid,
          usuarioNome: perfil.nome,
          status: 'recebido',
          criadoPorAdmin: true,
          recebidoEm: serverTimestamp(),
          recebidoPorUid: perfil.uid,
          recebidoPorNome: perfil.nome,
          baixaNoFornecimento: true,
          criadoEm: serverTimestamp()
        });
        ctxSol.recarregar(`Solicitação registrada para ${m.nome} em ${fmtData(d.data)} como "Pedido Recebido".`);
      } catch (e) { erro('Não foi possível registrar: ' + msgErro(e)); }
    });
  }

  /* ================= Administrador ================= */
  const ABAS = [
    ['solicitacoes', 'Solicitações'],
    ['itens', 'Itens e estoque'],
    ['modalidades', 'Setores e limites'],
    ['responsaveis', 'Responsáveis'],
    ['paioleiros', 'Paioleiros'],
    ['administradores', 'Administradores'],
    ['vales', 'Vales de Gêneros'],
    ['permissoes', '🔐 Gerenciar Permissões']
  ];

  // Setores cadastrados no Firebase (quantos forem necessários).
  // Cada nome de setor é reservado na coleção "setoresNomes" (id = nome normalizado),
  // o que permite ao Firebase recusar nomes repetidos. Setores antigos, cadastrados
  // antes desta reserva, recebem a sua aqui (uma única vez; falhas são ignoradas).
  async function carregarSetores() {
    const setores = ordenarModalidades(await lista('modalidades'));
    let reservas = null;
    try { reservas = await lista('setoresNomes'); } catch (e) { reservas = null; }   // regras ainda não publicadas
    if (reservas) {
      // 1) libera reservas que sobraram de setores excluídos ou renomeados fora deste fluxo
      const sobras = reservas.filter(r => { const m = setores.find(x => x.id === r.modalidadeId); return !m || chaveSetor(m.nome) !== r.id; });
      const apagadas = await Promise.allSettled(sobras.map(r => deleteDoc(doc(db, 'setoresNomes', r.id))));
      reservas = reservas.filter(r => { const k = sobras.indexOf(r); return k < 0 || apagadas[k].status !== 'fulfilled'; });
      // 2) reserva o nome dos setores que ainda não têm reserva
      const usadas = new Set(reservas.map(r => r.id));
      const faltando = setores.filter(m => {
        const c = chaveSetor(m.nome);
        return c && !usadas.has(c) && m.nome === limparNomeSetor(m.nome) && !setores.some(o => o.id !== m.id && chaveSetor(o.nome) === c);
      });
      const feitos = await Promise.allSettled(faltando.map(m => setDoc(doc(db, 'setoresNomes', chaveSetor(m.nome)), { modalidadeId: m.id })));
      feitos.forEach((r, i) => { if (r.status === 'fulfilled') reservas.push({ id: chaveSetor(faltando[i].nome), modalidadeId: faltando[i].id }); });
    }
    dadosReservas = reservas || [];
    return setores;
  }
  let dadosReservas = [];
  let setorRecemCriado = null;   // destacado como "NOVO" logo após o cadastro
  const normBusca = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

  // Os dados são carregados ao entrar, ao clicar em "Atualizar" e após cada gravação.
  async function telaAdmin(aba, mensagem, recarregar) {
    ultimaAbaAdmin = aba;
    if (recarregar) {
      app.innerHTML = CARREGANDO;
      try {
        const exclusoes = await lista('exclusoes').catch(() => []);
        const [modalidades, eventos, usuarios, solicitacoes, itens, movimentos, auditoria, vales, auditoriaPermissoes] = await Promise.all([
          carregarSetores(), lista('eventos').catch(() => []), lista('usuarios'), lista('solicitacoes'), lista('itens'), lista('movimentos'),
          lista('auditoria').catch(() => []), lista('vales').catch(() => []), lista('auditoriaPermissoes').catch(() => [])
        ]);
        dados = { modalidades, eventos, usuarios, solicitacoes, itens, movimentos, exclusoes, auditoria, vales, auditoriaPermissoes };
        await carregarConfigForn();
      } catch (e) {
        return telaFalha('Administrador', e, () => telaAdmin(aba, '', true));
      }
    }
    app.innerHTML = cabecalho('Administrador', true) + `
      <nav class="abas">${ABAS.map(([k, t]) => `<button data-aba="${k}" class="${k === aba ? 'ativa' : ''}">${t}</button>`).join('')}
        <button data-aba="historico" class="aba-icone ${aba === 'historico' ? 'ativa' : ''}" title="Histórico de Exclusões" aria-label="Histórico de Exclusões">🗂 Histórico de Exclusões</button></nav>
      <main class="conteudo">
        ${mensagem ? `<div class="aviso">${esc(mensagem)}</div>` : ''}
        <div id="painel"></div>
      </main>`;
    ligarSair();
    $('btnAtualizar').onclick = () => telaAdmin(aba, '', true);
    document.querySelectorAll('.abas button').forEach(b => b.onclick = () => telaAdmin(b.dataset.aba));
    PAINEIS[aba]($('painel'));
  }
  const salvo = (aba, msg) => telaAdmin(aba, msg, true);

  // Cria o login (Firebase Authentication) em uma instância separada,
  // para não desconectar o Administrador. Devolve o UID do novo usuário.
  async function criarAcesso(email, senha) {
    const appCadastro = initializeApp(cfg, 'cadastro-' + Date.now());
    try {
      const authCadastro = initializeAuth(appCadastro, { persistence: inMemoryPersistence });
      const cred = await createUserWithEmailAndPassword(authCadastro, email, senha);
      await signOut(authCadastro);
      return cred.user.uid;
    } finally {
      await deleteApp(appCadastro);
    }
  }

  /* ================= Exclusões (somente Administrador) ================= */
  // Toda exclusão é gravada no Firebase e registrada na coleção "exclusoes"
  // (Histórico de Exclusões), que guarda o nome e a identificação do que foi excluído.
  // Solicitações, fornecimentos, registros de alteração e movimentações NÃO são apagados
  // por essas operações e continuam identificando os usuários pelo nome.
  // Usuários: o cadastro é excluído (o que bloqueia todo o acesso) e o login no Firebase
  // Authentication é removido pelo Administrador no Console (no plano gratuito, o
  // navegador não pode apagar o login de outra pessoa).
  const TIPOS_EXCLUSAO = { setor: 'Setor', responsavel: 'Responsável', paioleiro: 'Paioleiro', administrador: 'Administrador', item: 'Item', historico: 'Histórico' };
  const nomePerfil = u => u.perfil === 'responsavel' ? 'Responsável' : ehPerfilPaioleiro(u) ? 'Paioleiro' : 'Administrador';
  const tipoDoUsuario = u => u.perfil === 'responsavel' ? 'responsavel' : u.perfil === 'admin' ? 'administrador' : 'paioleiro';
  const botaoExcluir = (id, attr = 'data-excluir') => `<button class="btn perigo pequeno" ${attr}="${id}">Excluir</button>`;
  const AVISO_IRREVERSIVEL = 'Esta exclusão é definitiva. O plano gratuito do Firebase não possui backup: os registros apagados não poderão ser recuperados.';

  // Registros antigos do histórico (versão anterior) são lidos no formato novo.
  function normalizarExclusao(x) {
    return {
      ...x,
      tipo: x.tipo || (x.perfil === 'responsavel' ? 'responsavel' : 'paioleiro'),
      identificacao: x.identificacao ?? x.email ?? '',
      refId: x.refId ?? x.id,
      setorId: x.setorId ?? x.modalidadeId ?? null,
      operacao: x.operacao || 'individual',
      resultado: x.resultado || 'concluida',
      detalhe: x.detalhe || ''
    };
  }
  const exclusoesNorm = () => (dados.exclusoes || []).map(normalizarExclusao);

  function dadosRegistro(tipo, nome, identificacao, refId, operacao, resultado, detalhe, extra = {}) {
    return {
      tipo, nome: String(nome || '—'), identificacao: String(identificacao || ''), refId: String(refId || ''),
      setorId: extra.setorId ?? null, unidade: extra.unidade ?? null,
      operacao, resultado, detalhe: String(detalhe || '').slice(0, 500),
      excluidoEm: serverTimestamp(), porUid: perfil.uid, porNome: perfil.nome
    };
  }
  async function registrarFalha(tipo, nome, identificacao, refId, operacao, detalhe, extra) {
    try { await addDoc(collection(db, 'exclusoes'), dadosRegistro(tipo, nome, identificacao, refId, operacao, 'falha', detalhe, extra)); }
    catch (_) { /* sem permissão ou sem conexão: a falha é mostrada na tela */ }
  }

  // Painel de confirmação genérico (Cancelar / Confirmar).
  function abrirConfirmacao(p, { titulo, corpo, bloqueio, rotuloConfirmar, aoConfirmar, extraAcoes = '' }) {
    $('secExcluir')?.remove();
    p.insertAdjacentHTML('afterbegin', `
      <section class="card exclusao" id="secExcluir">
        <h2>${titulo}</h2>
        ${corpo}
        <div class="erro" id="erroExcluir">${esc(bloqueio || '')}</div>
        <div class="acoes">
          <button class="btn secundario" id="btnCancelarExcluir">Cancelar</button>
          ${bloqueio ? '' : `<button class="btn perigo-cheio" id="btnConfirmarExcluir">${rotuloConfirmar || 'Confirmar exclusão'}</button>`}
          ${extraAcoes}
        </div>
      </section>`);
    $('secExcluir').scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    $('btnCancelarExcluir').onclick = () => $('secExcluir').remove();
    if (!bloqueio) $('btnConfirmarExcluir').onclick = () => comBotao($('btnConfirmarExcluir'), () => aoConfirmar(msg => { $('erroExcluir').textContent = msg; }));
  }

  // ---------- Usuários: individual e em lote ----------
  function ligarExclusaoUsuarios(p, aba) {
    const marcados = () => [...p.querySelectorAll('[data-sel-usuario]:checked')].map(c => c.dataset.selUsuario);
    const barra = () => {
      const n = marcados().length;
      $('barraLote').hidden = n === 0;
      $('qtdSelecionados').textContent = plural(n, 'usuário selecionado', 'usuários selecionados');
    };
    p.querySelectorAll('[data-sel-usuario]').forEach(c => c.onchange = barra);
    const todos = $('selTodosUsuarios');
    if (todos) todos.onchange = () => { p.querySelectorAll('[data-sel-usuario]').forEach(c => { c.checked = todos.checked; }); barra(); };
    p.querySelectorAll('[data-excluir]').forEach(b => b.onclick = () => confirmarExclusaoUsuarios(p, aba, [b.dataset.excluir], 'individual'));
    const bLote = $('btnExcluirSelecionados');
    if (bLote) bLote.onclick = () => confirmarExclusaoUsuarios(p, aba, marcados(), 'lote');
  }

  function confirmarExclusaoUsuarios(p, aba, ids, operacao) {
    const lista = ids.map(id => dados.usuarios.find(u => u.id === id)).filter(Boolean);
    if (!lista.length) return;
    // Nunca a própria conta; e sempre deve sobrar ao menos um administrador ativo.
    const admins = dados.usuarios.filter(u => u.perfil === 'admin');
    const adminsNaLista = lista.filter(u => u.perfil === 'admin').length;
    const bloqueio = lista.some(u => u.id === perfil.uid) ? 'Você não pode excluir a própria conta.'
      : (adminsNaLista && admins.length - adminsNaLista < 1) ? 'Não é possível excluir a última conta administrativa ativa.' : '';
    abrirConfirmacao(p, {
      titulo: lista.length === 1 ? 'Excluir usuário' : `Excluir ${lista.length} usuários selecionados`,
      bloqueio,
      corpo: `
        <p><strong>${plural(lista.length, 'usuário será excluído', 'usuários serão excluídos')}:</strong></p>
        <div class="tabela-wrap"><table>
          <thead><tr><th>Nome</th><th>Login</th><th>Perfil</th><th>Setor</th></tr></thead>
          <tbody>${lista.map(u => `<tr><td><strong>${esc(u.nome)}</strong></td><td>${esc(u.email || '—')}</td><td>${esc(nomePerfil(u))}</td>
            <td>${u.perfil === 'responsavel' ? esc(nomeSetor(u.modalidadeId)) : '—'}</td></tr>`).join('')}</tbody></table></div>
        <p class="small">O cadastro de cada usuário será <strong>excluído</strong> e o acesso ao sistema ficará <strong>bloqueado imediatamente</strong>.
          Solicitações, fornecimentos, registros de alteração de quantidade e movimentações de estoque <strong>não serão apagados</strong>
          e continuarão identificando os usuários pelo nome. Depois, remova os logins em Firebase → Authentication → Usuários.</p>`,
      rotuloConfirmar: lista.length === 1 ? 'Confirmar exclusão' : `Confirmar exclusão de ${lista.length} usuários`,
      aoConfirmar: async erro => {
        const ok = [], falhas = [];
        for (const u of lista) {
          try {
            const lote = writeBatch(db);
            if (u.perfil === 'admin') {
              // Exclusões de administradores passam por um controle único (config/admins),
              // para que duas exclusões simultâneas não deixem o sistema sem administrador.
              const cSnap = await getDoc(doc(db, 'config', 'admins'));
              lote.set(doc(db, 'config', 'admins'), {
                versao: (cSnap.exists() ? cSnap.data().versao || 0 : 0) + 1,
                ultimaExclusao: u.id, em: serverTimestamp(), porUid: perfil.uid
              });
            }
            lote.delete(doc(db, 'usuarios', u.id));
            lote.set(doc(db, 'exclusoes', u.id), dadosRegistro(tipoDoUsuario(u), u.nome, u.email, u.id, operacao, 'concluida', '', { setorId: u.modalidadeId || null }));
            await lote.commit();
            ok.push(u);
          } catch (err) {
            falhas.push({ u, msg: msgErro(err) });
            await registrarFalha(tipoDoUsuario(u), u.nome, u.email, u.id, operacao, msgErro(err), { setorId: u.modalidadeId || null });
          }
        }
        if (!ok.length) return erro('Nenhum usuário foi excluído.\n' + falhas.map(f => `• ${f.u.nome}: ${f.msg}`).join('\n'));
        const msg = [
          `Concluído: ${ok.map(u => `${u.nome} (${nomePerfil(u)})`).join(', ')}. O acesso ao sistema foi bloqueado.`,
          falhas.length ? `FALHOU: ${falhas.map(f => `${f.u.nome} (${f.msg})`).join(', ')}.` : '',
          `Para concluir, remova no Firebase → Authentication → Usuários: ${ok.map(u => u.email).join(', ')}.`
        ].filter(Boolean).join(' ');
        salvo(aba, msg);
      }
    });
  }

  // Seleção (caixas) + barra "Excluir selecionados" para as tabelas de usuários.
  const cabecalhoSelecao = () => '<th style="width:2.2rem"><input type="checkbox" id="selTodosUsuarios" aria-label="Selecionar todos" class="caixa"></th>';
  const caixaUsuario = u => `<td><input type="checkbox" class="caixa" data-sel-usuario="${u.id}" aria-label="Selecionar ${esc(u.nome)}"></td>`;
  const barraLote = () => `<div class="barra-lote" id="barraLote" hidden>
      <span id="qtdSelecionados"></span>
      <button class="btn perigo-cheio pequeno" id="btnExcluirSelecionados">Excluir selecionados</button>
    </div>`;

  // ---------- Setores ----------
  function confirmarExclusaoSetor(p, m) {
    const responsaveis = dados.usuarios.filter(u => u.modalidadeId === m.id);
    const sols = dados.solicitacoes.filter(s => s.modalidadeId === m.id);
    const ativas = sols.filter(s => ['pendente', 'recebido'].includes(statusDe(s)));
    const concluidas = sols.length - ativas.length;
    const impedimentos = [
      responsaveis.length ? `Responsável vinculado: ${responsaveis.map(u => u.nome).join(', ')} — exclua o responsável ou transfira-o para outro setor.` : '',
      ativas.length ? `${plural(ativas.length, 'solicitação em andamento', 'solicitações em andamento')} (Pendente ou Pedido Recebido) — conclua ou aguarde o fornecimento antes de excluir.` : ''
    ].filter(Boolean);
    abrirConfirmacao(p, {
      titulo: 'Excluir setor',
      bloqueio: impedimentos.length ? 'Não é possível excluir este setor agora:\n' + impedimentos.map(t => '• ' + t).join('\n') : '',
      corpo: `
        <dl class="resumo"><dt>Setor</dt><dd>${esc(m.nome)}</dd><dt>Limite</dt><dd>${m.limite != null ? pedidos(m.limite) : 'não definido'}</dd>
          <dt>Responsáveis</dt><dd>${responsaveis.length}</dd><dt>Solicitações</dt><dd>${sols.length} (${ativas.length} em andamento, ${concluidas} concluídas)</dd></dl>
        ${!impedimentos.length && concluidas ? `<p class="small">As ${plural(concluidas, 'solicitação concluída', 'solicitações concluídas')} deste setor <strong>permanecerão no histórico</strong>, identificadas pelo nome do setor.</p>` : ''}`,
      aoConfirmar: async erro => {
        try {
          const lote = writeBatch(db);
          lote.delete(doc(db, 'modalidades', m.id));
          // libera o nome do setor excluído (reserva em "setoresNomes")
          dadosReservas.filter(r => r.modalidadeId === m.id).forEach(r => lote.delete(doc(db, 'setoresNomes', r.id)));
          lote.set(doc(collection(db, 'exclusoes')), dadosRegistro('setor', m.nome, m.id, m.id, 'individual', 'concluida', concluidas ? `${concluidas} solicitações concluídas preservadas` : ''));
          await lote.commit();
          salvo('modalidades', `Setor ${m.nome} excluído.`);
        } catch (err) {
          await registrarFalha('setor', m.nome, m.id, m.id, 'individual', msgErro(err));
          erro('Não foi possível excluir o setor: ' + msgErro(err) + ' Nada foi alterado.');
        }
      }
    });
  }

  // ---------- Itens ----------
  function confirmarExclusaoItem(p, i) {
    const ativas = dados.solicitacoes.filter(s => ['pendente', 'recebido'].includes(statusDe(s)) && s.itens && s.itens[i.id]);
    const movs = dados.movimentos.filter(m => m.itemId === i.id).length;
    const saidas = dados.solicitacoes.filter(s => estoqueBaixado(s) && s.itens && s.itens[i.id]).length;
    const impedimentos = [
      i.saldo > EPS ? `O item possui saldo em estoque (${qtdUn(i.saldo, i.unidade)}).` : '',
      ativas.length ? `O item está em ${plural(ativas.length, 'solicitação em andamento', 'solicitações em andamento')} (Pendente ou Pedido Recebido).` : ''
    ].filter(Boolean);
    abrirConfirmacao(p, {
      titulo: 'Excluir item',
      bloqueio: impedimentos.length ? 'Não é possível excluir este item com segurança:\n' + impedimentos.map(t => '• ' + t).join('\n') +
        (i.ativo ? '\nComo alternativa, você pode desativá-lo: ele deixa de aparecer para os responsáveis e o histórico é mantido.' : '') : '',
      extraAcoes: impedimentos.length && i.ativo ? '<button class="btn primario" id="btnDesativarAlternativa">Desativar item</button>' : '',
      corpo: `
        <dl class="resumo"><dt>Item</dt><dd>${esc(i.nome)}</dd><dt>Saldo</dt><dd>${esc(qtdUn(i.saldo, i.unidade))}</dd>
          <dt>Movimentações</dt><dd>${movs} entradas/estoque inicial · ${saidas} fornecimentos</dd></dl>
        ${!impedimentos.length && (movs || saidas) ? '<p class="small">As movimentações, os fornecimentos e as solicitações anteriores <strong>não serão apagados</strong> e continuarão identificando o item pelo nome.</p>' : ''}`,
      aoConfirmar: async erro => {
        try {
          const lote = writeBatch(db);
          lote.delete(doc(db, 'itens', i.id));
          lote.set(doc(collection(db, 'exclusoes')), dadosRegistro('item', i.nome, i.unidade, i.id, 'individual', 'concluida', `${movs + saidas} movimentações preservadas`, { unidade: i.unidade }));
          await lote.commit();
          salvo('itens', `Item ${i.nome} excluído.`);
        } catch (err) {
          await registrarFalha('item', i.nome, i.unidade, i.id, 'individual', msgErro(err), { unidade: i.unidade });
          erro('Não foi possível excluir o item: ' + msgErro(err) + ' Nada foi alterado.');
        }
      }
    });
    const alt = $('btnDesativarAlternativa');
    if (alt) alt.onclick = () => comBotao(alt, async () => {
      try { await updateDoc(doc(db, 'itens', i.id), { ativo: false }); salvo('itens', `Item ${i.nome} desativado. O histórico foi mantido.`); }
      catch (err) { $('erroExcluir').textContent = msgErro(err); }
    });
  }

  // ---------- Exclusão de históricos ----------
  // registros: [{ id, descricao }]. Apaga em lotes e grava um registro administrativo
  // separado (coleção "auditoria") para cada lote, que não pode ser apagado.
  function confirmarExclusaoHistorico(p, { colecao, nomeHistorico, registros, aba }) {
    if (!registros.length) return;
    abrirConfirmacao(p, {
      titulo: `Excluir histórico — ${nomeHistorico}`,
      corpo: `
        <p><strong>${plural(registros.length, 'registro será apagado', 'registros serão apagados')} definitivamente:</strong></p>
        <ul class="lista-exclusao">${registros.slice(0, 50).map(r => `<li>${esc(r.descricao)}</li>`).join('')}${registros.length > 50 ? `<li>… e mais ${registros.length - 50}</li>` : ''}</ul>
        <div class="aviso-perigo">⚠ ${AVISO_IRREVERSIVEL}</div>
        <p class="small">A ação ficará registrada no "Registro administrativo de exclusões de histórico".</p>`,
      rotuloConfirmar: `Apagar ${plural(registros.length, 'registro', 'registros')}`,
      aoConfirmar: async erro => {
        let apagados = 0; const falhas = [];
        for (let k = 0; k < registros.length; k += 400) {
          const parte = registros.slice(k, k + 400);
          try {
            const lote = writeBatch(db);
            parte.forEach(r => lote.delete(doc(db, colecao, r.id)));
            lote.set(doc(collection(db, 'auditoria')), {
              acao: 'exclusao_historico', colecao, nomeHistorico, quantidade: parte.length,
              descricao: parte.map(r => r.descricao).join(' | ').slice(0, 1500),
              em: serverTimestamp(), porUid: perfil.uid, porNome: perfil.nome
            });
            await lote.commit();
            apagados += parte.length;
          } catch (err) { falhas.push(`${parte.length} registros: ${msgErro(err)}`); }
        }
        if (!apagados) return erro('Nenhum registro foi apagado.\n' + falhas.join('\n'));
        salvo(aba, `${plural(apagados, 'registro apagado', 'registros apagados')} de "${nomeHistorico}".` + (falhas.length ? ` FALHOU: ${falhas.join('; ')}.` : ''));
      }
    });
  }

  /* ================= Vale Extraordinário de Gêneros (CN-42) ================= */
  // Gera, em PDF, o modelo oficial "VALE EXTRAORDINÁRIO DE GÊNEROS" com os fornecimentos
  // efetivamente realizados (status "Fornecido") numa data, um vale por item.
  // A tabela lista apenas os setores; o total do item (em quantidade) fica no campo
  // de total, embaixo. Sem numeração e sem valores em reais. Não altera estoque nem
  // solicitações. Cada vale gerado fica registrado em "vales" para consulta.
  const JSPDF_URL = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/4.2.1/jspdf.umd.min.js';
  let carregandoJsPDF = null;
  function carregarJsPDF() {
    if (window.jspdf && window.jspdf.jsPDF) return Promise.resolve(window.jspdf.jsPDF);
    if (!carregandoJsPDF) carregandoJsPDF = new Promise((ok, falha) => {
      const sc = document.createElement('script');
      sc.src = JSPDF_URL; sc.async = true;
      sc.onload = () => (window.jspdf && window.jspdf.jsPDF) ? ok(window.jspdf.jsPDF) : falha(new Error('jsPDF'));
      sc.onerror = () => { carregandoJsPDF = null; falha(new Error('Não foi possível carregar o gerador de PDF. Verifique a internet.')); };
      document.head.appendChild(sc);
    });
    return carregandoJsPDF;
  }
  const diaBrasilia = ts => { if (!ts || !ts.toMillis) return ''; const b = new Date(ts.toMillis() - FUSO_BRASILIA_MS); return isoData(b.getUTCFullYear(), b.getUTCMonth() + 1, b.getUTCDate()); };
  const ordemNatural = (x, y) => String(x).localeCompare(String(y), 'pt-BR', { numeric: true, sensitivity: 'base' });
  const chaveVale = (dt, itemId, setorId) => `${dt}_${itemId}_${setorId || 'todos'}`;

  // Fornecimentos ("Fornecido") feitos na data, opcionalmente de um setor.
  // O Vale usa a DATA EFETIVA do fornecimento (não o dia em que foi lançado no sistema).
  const fornecimentosDaData = (dt, setorId) => dados.solicitacoes.filter(s =>
    statusDe(s) === 'fornecido' && dataEfetivaDe(s) === dt && (!setorId || s.modalidadeId === setorId));
  // Itens que aparecem nos fornecimentos da data.
  function itensFornecidosNaData(dt, setorId) {
    const m = new Map();
    fornecimentosDaData(dt, setorId).forEach(s => itensDaSolicitacao(s).forEach(i => { if (!m.has(i.id)) m.set(i.id, { id: i.id, nome: i.nome, unidade: i.unidade }); }));
    return [...m.values()].sort((a, b) => ordemNatural(a.nome, b.nome));
  }

  // Campo PAIOLEIRO do vale: só quem forneceu como Paioleiro. Fornecimentos marcados
  // por um Administrador não colocam o nome dele nesse campo.
  const perfisFornecedores = new Map();       // uid -> { perfil, nome }
  async function conhecerFornecedores() {
    if (perfil) perfisFornecedores.set(perfil.uid, { perfil: perfil.perfil, nome: perfil.nome });
    (dados.usuarios || []).forEach(u => perfisFornecedores.set(u.id, { perfil: u.perfil, nome: u.nome }));
    const uids = [...new Set((dados.solicitacoes || []).map(s => s.fornecidoPorUid).filter(Boolean))].filter(u => !perfisFornecedores.has(u));
    await Promise.all(uids.map(async uid => {
      try { const sn = await getDoc(doc(db, 'usuarios', uid)); perfisFornecedores.set(uid, sn.exists() ? { perfil: sn.data().perfil, nome: sn.data().nome } : { perfil: '' }); }
      catch (e) { perfisFornecedores.set(uid, { perfil: '' }); }   // sem acesso: não é Administrador
    }));
  }
  const fornecedorEhAdmin = uid => (perfisFornecedores.get(uid) || {}).perfil === 'admin';
  const nomeEhDeAdmin = nome => [...perfisFornecedores.values()].some(p => p.perfil === 'admin' && p.nome === nome);
  const somentePaioleiros = nomes => (nomes || []).filter(n => !nomeEhDeAdmin(n));

  // Monta o vale de UM item (sem gravar nada): uma linha por setor.
  function montarVale(dt, itemId, setorId, complementares) {
    const porSetor = new Map(), vistos = new Set(), paioleiros = new Set();
    let unidade = '', nomeItem = '';
    for (const s of fornecimentosDaData(dt, setorId)) {
      const i = itensDaSolicitacao(s).find(x => x.id === itemId);
      if (!i) continue;
      const chave = `${s.id}|${i.id}`;              // impede duplicar o mesmo fornecimento
      if (vistos.has(chave)) continue; vistos.add(chave);
      unidade = i.unidade; nomeItem = i.nome;
      if (s.fornecidoPorNome && !fornecedorEhAdmin(s.fornecidoPorUid)) paioleiros.add(s.fornecidoPorNome);
      const setor = nomeSetor(s.modalidadeId);
      const l = porSetor.get(s.modalidadeId) || { setor, uf: i.unidade, qtdSol: 0, qtdForn: 0, reduzido: false, solicitacoes: [] };
      const forn = qtdFornecida(s, i);
      // QTD. SOL. = quantidade originalmente solicitada pelo Responsável (antes de uma edição do Administrador).
      l.qtdSol = arred(l.qtdSol + qtdSolicitadaOriginal(s, i.id)); l.qtdForn = arred(l.qtdForn + forn);
      l.solicitacoes.push(s.id);
      porSetor.set(s.modalidadeId, l);
    }
    const linhas = [...porSetor.values()].sort((a, b) => ordemNatural(a.setor, b.setor))
      .map(l => ({ setor: l.setor, uf: l.uf, qtdSol: l.qtdSol, qtdForn: l.qtdForn,
        obs: maior(l.qtdSol, l.qtdForn) ? 'Reduzido' : maior(l.qtdForn, l.qtdSol) ? 'Aumentado' : '', solicitacoes: l.solicitacoes }));
    return {
      data: dt, itemId, itemNome: nomeItem, unidade, setorId: setorId || null,
      setoresNomes: linhas.map(l => l.setor),
      complementares: String(complementares || '').slice(0, 300),
      linhas, paioleiros: [...paioleiros].sort(ordemNatural),
      totalSol: arred(linhas.reduce((t, l) => t + l.qtdSol, 0)),
      totalForn: arred(linhas.reduce((t, l) => t + l.qtdForn, 0)),
      qtdFornecimentos: vistos.size
    };
  }

  // Grava (ou atualiza) o registro do vale, para consulta e nova geração.
  // Cada vale (data efetiva + item + setor) guarda a versão atual e as anteriores.
  // Gerar de novo sem mudança nos fornecimentos não cria versão nova (só baixa o PDF).
  const CAMPOS_VERSAO = ['linhas', 'setoresNomes', 'complementares', 'paioleiros', 'totalSol', 'totalForn', 'qtdFornecimentos', 'geradoPorNome', 'atualizadoEm', 'versao'];
  const idsDoVale = v => (v.linhas || []).flatMap(l => l.solicitacoes || []).slice().sort().join(',');
  const assinaturaVale = v => JSON.stringify([(v.linhas || []).map(l => [l.setor, l.qtdSol, l.qtdForn, l.obs, (l.solicitacoes || []).slice().sort()]), v.totalForn, v.complementares || '', (v.paioleiros || []).slice().sort()]);
  async function registrarVale(conteudo) {
    const ref = doc(db, 'vales', chaveVale(conteudo.data, conteudo.itemId, conteudo.setorId));
    const existente = await getDoc(ref);
    const ant = existente.exists() ? existente.data() : null;
    if (ant && assinaturaVale(ant) === assinaturaVale(conteudo)) return { ...ant, id: ref.id };   // nada mudou
    const fotoAnterior = ant ? { ...Object.fromEntries(CAMPOS_VERSAO.filter(k => ant[k] !== undefined).map(k => [k, ant[k]])), versao: ant.versao || 1 } : null;
    const anteriores = ant ? [...(ant.versoesAnteriores || []), fotoAnterior] : [];
    const v = { ...conteudo, atualizadoEm: serverTimestamp(), geradoPorUid: perfil.uid, geradoPorNome: perfil.nome,
      criadoEm: ant && ant.criadoEm ? ant.criadoEm : serverTimestamp(),
      geracoes: ant ? (ant.geracoes || 1) + 1 : 1,
      versao: ant ? (ant.versao || 1) + 1 : 1,
      versoesAnteriores: anteriores };
    await setDoc(ref, v);
    return { ...v, id: ref.id };
  }
  // Fornecimentos que entraram ou saíram da data do vale depois que ele foi gerado
  // (lançamento retroativo ou correção da data efetiva).
  function mudancasDoVale(x) {
    const atual = montarVale(x.data, x.itemId, x.setorId || '', x.complementares || '');
    const antes = new Set(idsDoVale(x).split(',').filter(Boolean)), agora = new Set(idsDoVale(atual).split(',').filter(Boolean));
    const novos = [...agora].filter(id => !antes.has(id)).map(id => dados.solicitacoes.find(s => s.id === id)).filter(Boolean);
    const saiu = [...antes].filter(id => !agora.has(id));
    const qtdItem = s => { const i = itensDaSolicitacao(s).find(y => y.id === x.itemId); return i ? qtdUn(qtdFornecida(s, i), i.unidade) : ''; };
    const texto = [
      ...novos.map(s => `${nomeSetor(s.modalidadeId)} (${qtdItem(s)}) lançado em ${fmtDataHora(s.fornecidoEm)} com data efetiva ${fmtData(dataEfetivaDe(s))}`),
      ...(saiu.length ? [`${plural(saiu.length, 'fornecimento teve', 'fornecimentos tiveram')} a data efetiva corrigida para outro dia`] : [])
    ];
    return { mudou: assinaturaVale(atual) !== assinaturaVale(x) && atual.linhas.length > 0, texto, atual };
  }

  // ---------- Desenho do PDF (página Carta, medidas do modelo CN-42, em pontos) ----------
  const VALE_COLS = [63.8, 291.6, 317.1, 359.7, 405.0, 464.3, 510.1, 545.7];   // ITEM | UF | QTD.SOL. | QTD.FORN. | PREÇO UNIT. | PREÇO TOTAL | OBS.
  const VALE_RODAPE = [63.8, 171.8, 248.8, 328.0, 413.0, 483.2, 545.7];
  const VALE_LINHAS_POR_PAGINA = 26, VALE_ALT_LINHA = 14.3, VALE_TOPO_TABELA = 181.8, VALE_FIM_CAB = 210.0;

  // vales: lista de vales (um por item); cada um ocupa uma ou mais páginas.
  function desenharValePDF(JsPDF, vales, assinaturas = {}) {
    const pdf = new JsPDF({ unit: 'pt', format: 'letter' });
    const T = (txt, x, y, tam, est = 'normal', alinh = 'left', larguraMax) => {
      pdf.setFont('times', est); let t = tam; pdf.setFontSize(t);
      if (larguraMax) while (t > 4 && pdf.getTextWidth(String(txt)) > larguraMax) { t -= 0.25; pdf.setFontSize(t); }
      pdf.text(String(txt), x, y, { align: alinh });
    };
    const caber = (txt, larg) => {                    // corta com "…" se não couber nem em 5pt
      pdf.setFont('times', 'normal'); pdf.setFontSize(5); let t = String(txt);
      if (pdf.getTextWidth(t) <= larg) return t;
      while (t.length > 1 && pdf.getTextWidth(t + '…') > larg) t = t.slice(0, -1);
      return t + '…';
    };
    let primeira = true;
    for (const v of vales) {
      const paginas = Math.max(1, Math.ceil(v.linhas.length / VALE_LINHAS_POR_PAGINA));
      const [a, m, d] = v.data.split('-');
      for (let pg = 0; pg < paginas; pg++) {
        if (!primeira) pdf.addPage('letter'); primeira = false;
        pdf.setLineWidth(0.5); pdf.setDrawColor(0); pdf.setTextColor(0);
        // Cabeçalho (igual ao modelo; código do usuário e n.º do documento em branco)
        T('RAMON GROSSO DE ALMEIDA', 109.0, 49.2, 6.5, 'normal', 'center');
        T('Capitão de Fragata', 107.5, 58.4, 9, 'normal', 'center');
        T('Agente Fiscal', 105.2, 67.0, 9, 'normal', 'center');
        T('MARINHA DO BRASIL', 296.4, 42.3, 10.75, 'normal', 'center');
        T('COLÉGIO NAVAL', 299.5, 58.4, 10.75, 'normal', 'center');
        T('VALE EXTRAORDINÁRIO DE GÊNEROS', 302.7, 76.5, 10.5, 'normal', 'center');
        T('CÓD.DO USUÁRIO', 429.1, 31.9, 10.25);
        T('_______________', 429.1, 43.5, 10.25);
        T('N.º DO DOC.', 429.1, 55.0, 10.25);
        T('_______________', 429.1, 66.6, 10.25);
        T('CN-42', 429.1, 89.7, 10.25);
        // Campos
        T('LOCAL SOLICITANTE:', 63.9, 132.5, 10.25, 'bold');
        pdf.setFont('times', 'normal'); pdf.setFontSize(7);
        const local = pdf.getTextWidth(v.setoresNomes.join(', ')) > 364 ? 'Diversos setores (ver coluna ITEM)' : (v.setoresNomes.join(', ') || '—');
        T(local, 180.0, 132.5, 10, 'normal', 'left', 364);
        T('DATA : _______ / ________/ _________', 63.9, 144.4, 10.25, 'bold');
        T(d, 118.1, 143.4, 10, 'normal', 'center'); T(m, 162.5, 143.4, 10, 'normal', 'center'); T(a, 211.1, 143.4, 10, 'normal', 'center');
        T('PAGO EM:_____/_____/_________', 258.6, 144.4, 10.25, 'bold');
        T('INFORMAÇÕES COMPLEMENTARES:', 63.9, 167.7, 10.25, 'bold');
        const compl = [v.complementares, paginas > 1 ? `Página ${pg + 1} de ${paginas}.` : ''].filter(Boolean).join(' ');
        if (compl) {
          pdf.setFont('times', 'normal'); pdf.setFontSize(7.5);
          pdf.splitTextToSize(compl, 545.7 - 252).slice(0, 2).forEach((t, k) => pdf.text(t, 252, 166.5 + k * 8));
        }
        // Tabela: uma linha por setor
        const yFim = VALE_FIM_CAB + VALE_LINHAS_POR_PAGINA * VALE_ALT_LINHA;
        pdf.rect(VALE_COLS[0], VALE_TOPO_TABELA, VALE_COLS[7] - VALE_COLS[0], yFim - VALE_TOPO_TABELA);
        VALE_COLS.slice(1, 7).forEach(x => pdf.line(x, VALE_TOPO_TABELA, x, yFim));
        for (let k = 0; k <= VALE_LINHAS_POR_PAGINA; k++) { const y = VALE_FIM_CAB + k * VALE_ALT_LINHA; pdf.line(VALE_COLS[0], y, VALE_COLS[7], y); }
        const cx = k => (VALE_COLS[k] + VALE_COLS[k + 1]) / 2;
        const larg = k => VALE_COLS[k + 1] - VALE_COLS[k] - 4;
        T('ITEM', cx(0), 199.0, 9.25, 'bold', 'center'); T('UF', cx(1), 199.0, 9.25, 'bold', 'center');
        T('QTD.', cx(2), 193.8, 9.25, 'bold', 'center'); T('SOL.', cx(2), 204.2, 9.25, 'bold', 'center');
        T('QTD.', cx(3), 193.8, 9.25, 'bold', 'center'); T('FORN.', cx(3), 204.2, 9.25, 'bold', 'center');
        T('PREÇO', cx(4), 193.8, 9.25, 'bold', 'center'); T('UNITÁRIO', cx(4), 204.2, 9.25, 'bold', 'center');
        T('PREÇO', cx(5), 193.8, 9.25, 'bold', 'center'); T('TOTAL', cx(5), 204.2, 9.25, 'bold', 'center');
        T('OBS.', cx(6), 199.0, 9.25, 'bold', 'center');
        v.linhas.slice(pg * VALE_LINHAS_POR_PAGINA, (pg + 1) * VALE_LINHAS_POR_PAGINA).forEach((l, k) => {
          const y = VALE_FIM_CAB + k * VALE_ALT_LINHA + 10.2;
          T(caber(l.setor, 220), VALE_COLS[0] + 4, y, 8.5, 'normal', 'left', 220);
          T(l.uf || '', cx(1), y, 8, 'normal', 'center', larg(1));
          T(fmtQtd(l.qtdSol), cx(2), y, 8.5, 'normal', 'center', larg(2));
          T(fmtQtd(l.qtdForn), cx(3), y, 8.5, 'normal', 'center', larg(3));
          if (l.obs) T(l.obs, cx(6), y, 6, 'normal', 'center', larg(6));
        });
        // Total (em quantidade fornecida, na unidade do item) — na última página do vale
        const ultima = pg === paginas - 1;
        const yT = yFim, yTb = yT + 28.1;
        pdf.line(291.6, yT, 291.6, yTb); pdf.line(545.7, yT, 545.7, yTb); pdf.line(291.4, yTb, 546.0, yTb);
        pdf.line(427.9, yT, 427.9, yTb); pdf.line(464.3, yT, 464.3, yTb);
        pdf.setLineWidth(0.75); pdf.line(414.2, yT + 22.7, 486.2, yT + 22.7); pdf.setLineWidth(0.5);
        T('TOTAL', 331.2, 599.3, 10.25, 'bold');
        if (ultima) T(qtdUn(v.totalForn, v.unidade), 505.0, 599.0, 10, 'bold', 'center', 76);
        else T('continua', 505.0, 599.0, 8, 'normal', 'center');
        // Assinaturas (iguais ao modelo; o campo PAIOLEIRO recebe quem forneceu)
        const yR = 621.9, yM = 661.5, yB = 684.5;
        pdf.rect(VALE_RODAPE[0], yR, VALE_RODAPE[6] - VALE_RODAPE[0], yB - yR);
        VALE_RODAPE.slice(1, 6).forEach(x => pdf.line(x, yR, x, yB));
        pdf.line(VALE_RODAPE[0], yM, VALE_RODAPE[6], yM);
        const rc = k => (VALE_RODAPE[k] + VALE_RODAPE[k + 1]) / 2;
        T('Assinatura do Encarregado do setor', rc(0), 628.6, 7.25, 'normal', 'center'); T('solicitante:', rc(0), 636.7, 7.25, 'normal', 'center');
        T('Assinatura do Chefe de', rc(1), 628.6, 7.25, 'normal', 'center'); T('Dep. do setor solicitante:', rc(1), 636.7, 7.25, 'normal', 'center');
        T('FIEL DE MUNICIAMENTO', 252.8, 627.7, 6.25);
        T('Autorizado por:', 331.6, 628.6, 7.25);
        T('ENTREGUE POR:', 416.6, 628.6, 7.25);
        T('RECEBIDO POR:', 486.8, 628.6, 7.25);
        T('JOSÉ SAMUEL CALDAS ALVES', rc(2), 666.4, 5.25, 'normal', 'center');
        T('Segundo-Sargento  (CO)', rc(2), 672.1, 5.25, 'normal', 'center');
        T('Fiel de Municiamento', rc(2), 677.9, 5.25, 'normal', 'center');
        T('MARIANA CARVALHO TARANTO', rc(3), 665.5, 4.25, 'normal', 'center');
        T('Segundo-Tenente (RM2-S)', rc(3), 671.0, 5.25, 'normal', 'center');
        T('Gestor de Municiamento', rc(3), 676.7, 5.25, 'normal', 'center');
        // Imagens das assinaturas: logo abaixo do título de cada campo, no espaço acima do nome
        desenharAssinatura(pdf, assinaturas.fiel, VALE_RODAPE[2] + 2.5, 630.6, VALE_RODAPE[3] - VALE_RODAPE[2] - 5, 30.0);
        desenharAssinatura(pdf, assinaturas.autorizado, VALE_RODAPE[3] + 2.5, 631.2, VALE_RODAPE[4] - VALE_RODAPE[3] - 5, 29.4);
        T('PAIOLEIRO:', rc(4), 666.4, 5.25, 'normal', 'center');
        const paiol = somentePaioleiros(v.paioleiros);
        if (paiol.length) T(paiol.join(', '), rc(4), 674.5, 5.25, 'normal', 'center', VALE_RODAPE[5] - VALE_RODAPE[4] - 4);
        T('POSTO/GRAD/NOME', rc(5), 666.4, 5.25, 'normal', 'center');
      }
    }
    return pdf;
  }

  // Coloca a imagem centralizada dentro da caixa (x, y, larg, alt), mantendo a proporção.
  function desenharAssinatura(pdf, a, x, y, larg, alt) {
    if (!a || !a.imagem || !a.largura || !a.altura) return;
    const k = Math.min(larg / a.largura, alt / a.altura);
    const w = a.largura * k, h = a.altura * k;
    try { pdf.addImage(a.imagem, 'PNG', x + (larg - w) / 2, y + (alt - h) / 2, w, h); } catch (e) { /* imagem inválida: segue sem ela */ }
  }

  async function carregarAssinaturas() {
    const r = {};
    await Promise.all(CAMPOS_ASSINATURA.map(async c => {
      try { const s = await getDoc(doc(db, 'assinaturas', c.id)); if (s.exists()) r[c.id] = s.data(); } catch (e) { /* sem permissão ou sem assinatura */ }
    }));
    return r;
  }

  async function baixarValePDF(vales) {
    const [JsPDF, assinaturas] = await Promise.all([carregarJsPDF(), carregarAssinaturas(), conhecerFornecedores()]);
    const pdf = desenharValePDF(JsPDF, vales, assinaturas);
    const nome = vales.length === 1 ? vales[0].itemNome.replace(/[^\wÀ-ÿ-]+/g, '_') : 'todos_os_itens';
    pdf.save(`Vale_Generos_CN-42_${fmtData(vales[0].data).replace(/\//g, '-')}_${nome}.pdf`);
    return pdf;
  }

  // ---------- Tela "Gerar Vale de Gêneros" (Paioleiro e Administrador) ----------
  function painelVales(alvo, ctx) {
    const hoje = hojeISO();
    const setoresComForn = dt => [...new Set(fornecimentosDaData(dt).map(s => s.modalidadeId))]
      .map(id => ({ id, nome: nomeSetor(id) })).sort((x, y) => ordemNatural(x.nome, y.nome));
    const vales = (dados.vales || []).slice().sort((x, y) => (y.data || '').localeCompare(x.data || '') || ordemNatural(x.itemNome || '', y.itemNome || ''));
    const desenhar = (dt, setorSel, itemSel, compl) => {
      const itens = itensFornecidosNaData(dt, setorSel);
      if (itemSel && !itens.some(i => i.id === itemSel)) itemSel = '';
      const alvoItens = itemSel ? itens.filter(i => i.id === itemSel) : itens;
      const conteudos = alvoItens.map(i => montarVale(dt, i.id, setorSel, compl)).filter(v => v.linhas.length);
      alvo.innerHTML = `
      <section class="card">
        <h2>📄 Vale Extraordinário de Gêneros (CN-42)</h2>
        <p class="muted small" style="margin-top:-.3rem">Um vale por item, com os fornecimentos efetivamente realizados na data (somente "Fornecido", com as quantidades fornecidas). A tabela lista os setores e o total do item, em quantidade, aparece embaixo. O estoque e as solicitações não são alterados.</p>
        <div class="grade">
          <label>Data efetiva do fornecimento<input type="date" id="valeData" value="${esc(dt)}" max="${hoje}"></label>
          <label>Item
            <select id="valeItem">
              ${itens.length ? `<option value="">Todos os itens (um vale para cada)</option>` : '<option value="">Nenhum item fornecido nesta data</option>'}
              ${itens.map(i => `<option value="${i.id}" ${i.id === itemSel ? 'selected' : ''}>${esc(i.nome)} (${esc(i.unidade)})</option>`).join('')}
            </select></label>
          <label>Setor
            <select id="valeSetor"><option value="">Todos os setores da data</option>
              ${setoresComForn(dt).map(s => `<option value="${s.id}" ${s.id === setorSel ? 'selected' : ''}>${esc(s.nome)}</option>`).join('')}
            </select></label>
        </div>
        <label>Informações complementares (opcional)<input id="valeCompl" maxlength="300" value="${esc(compl || '')}" placeholder="Texto que aparecerá no campo INFORMAÇÕES COMPLEMENTARES"></label>
        <div class="resumo-vale">
          ${conteudos.length
            ? conteudos.map(v => `<strong>${esc(v.itemNome)}</strong>: ${plural(v.linhas.length, 'setor', 'setores')} (${esc(v.setoresNomes.join(', '))}) · total fornecido <strong>${esc(qtdUn(v.totalForn, v.unidade))}</strong>`).join('<br>')
            : 'Nenhum fornecimento (status "Fornecido") nesta data.'}
        </div>
        <div class="erro" id="erroVale"></div>
        <div class="acoes"><button class="btn primario" id="btnGerarVale" ${conteudos.length ? '' : 'disabled'}>Gerar Vale de Gêneros (PDF)${conteudos.length > 1 ? ` — ${conteudos.length} vales` : ''}</button></div>
      </section>
      <section class="card">
        <h2>Vales gerados</h2>
        ${vales.length ? `<div class="tabela-wrap"><table>
          <thead><tr><th>Data efetiva</th><th>Item</th><th>Setores</th><th class="num">Total fornecido</th><th>Versão</th><th></th></tr></thead>
          <tbody>${vales.map(x => { const m = mudancasDoVale(x); return `<tr>
            <td>${esc(fmtData(x.data))}</td><td><strong>${esc(x.itemNome || '—')}</strong></td><td>${esc((x.setoresNomes || []).join(', '))}</td>
            <td class="num">${esc(qtdUn(x.totalForn || 0, x.unidade))}</td>
            <td>v${x.versao || 1} · ${esc(x.geradoPorNome || '—')}<div class="small muted">${fmtDataHora(x.atualizadoEm)}</div>
              ${(x.versoesAnteriores || []).length ? `<div class="small muted">Versões anteriores: ${(x.versoesAnteriores || []).map(a => `v${a.versao || 1} (${fmtDataHora(a.atualizadoEm)})`).join(', ')}</div>` : ''}
              ${m.mudou ? `<div class="alerta-vale">⚠ Nova movimentação retroativa${m.texto.length ? ': ' + esc(m.texto.join('; ')) : ''}.</div>` : ''}</td>
            <td class="num">${m.mudou ? `<button class="btn primario pequeno" data-atualizar-vale="${x.id}">Gerar versão atualizada (v${(x.versao || 1) + 1})</button><div style="margin-top:.3rem"></div>` : ''}
              <button class="btn secundario pequeno" data-baixar-vale="${x.id}">Baixar PDF${m.mudou || (x.versoesAnteriores || []).length ? ` v${x.versao || 1}` : ''}</button>
              ${(x.versoesAnteriores || []).map((a, k) => `<div style="margin-top:.3rem"><button class="btn secundario pequeno" data-baixar-versao="${x.id}" data-k="${k}">PDF v${a.versao || 1}</button></div>`).join('')}</td>
          </tr>`; }).join('')}</tbody></table></div>` : '<p class="muted">Nenhum vale gerado ainda.</p>'}
      </section>`;
      const erro = msg => { $('erroVale').textContent = msg; };
      const atual = () => [$('valeSetor').value, $('valeItem').value, $('valeCompl').value];
      $('valeData').onchange = () => { alvo.dataset.valeData = $('valeData').value; desenhar($('valeData').value, '', '', $('valeCompl').value); };
      $('valeSetor').onchange = () => desenhar(dt, ...atual());
      $('valeItem').onchange = () => desenhar(dt, ...atual());
      $('btnGerarVale').onclick = () => comBotao($('btnGerarVale'), async () => {
        try {
          const [setor, itemId, compl2] = atual();
          const alvoIds = itemId ? [itemId] : itensFornecidosNaData(dt, setor).map(i => i.id);
          const lista = alvoIds.map(id => montarVale(dt, id, setor, compl2)).filter(v => v.linhas.length);
          if (!lista.length) return erro('Nenhum fornecimento nesta data.');
          const registrados = [];
          for (const v of lista) registrados.push(await registrarVale(v));
          await baixarValePDF(registrados);
          ctx.recarregar(`${plural(registrados.length, 'Vale de Gêneros gerado', 'Vales de Gêneros gerados')} para ${fmtData(dt)}.`);
        } catch (e) { erro(e.message && !e.code ? e.message : 'Não foi possível gerar o vale: ' + msgErro(e)); }
      });
      alvo.querySelectorAll('[data-baixar-vale]').forEach(b => b.onclick = () => comBotao(b, async () => {
        const x = vales.find(y => y.id === b.dataset.baixarVale);
        try { await baixarValePDF([x]); } catch (e) { erro(e.message || msgErro(e)); }
      }));
      alvo.querySelectorAll('[data-baixar-versao]').forEach(b => b.onclick = () => comBotao(b, async () => {
        const x = vales.find(y => y.id === b.dataset.baixarVersao), a = (x.versoesAnteriores || [])[+b.dataset.k];
        try { await baixarValePDF([{ ...x, ...a, id: x.id }]); } catch (e) { erro(e.message || msgErro(e)); }
      }));
      alvo.querySelectorAll('[data-atualizar-vale]').forEach(b => b.onclick = () => comBotao(b, async () => {
        const x = vales.find(y => y.id === b.dataset.atualizarVale);
        try {
          const novo = await registrarVale(montarVale(x.data, x.itemId, x.setorId || '', x.complementares || ''));
          await baixarValePDF([novo]);
          ctx.recarregar(`Versão atualizada (v${novo.versao}) do Vale de ${fmtData(x.data)} · ${x.itemNome} gerada. A versão anterior foi preservada.`);
        } catch (e) { erro(e.message && !e.code ? e.message : 'Não foi possível gerar a versão atualizada: ' + msgErro(e)); }
      }));
    };
    conhecerFornecedores().finally(() => desenhar(alvo.dataset.valeData || hoje, '', '', ''));
  }

  /* ================= Assinaturas do Vale (imagens) ================= */
  // Guardadas no próprio Firestore (coleção "assinaturas"), sem Firebase Storage,
  // para não depender de recurso pago. A imagem é tratada no navegador:
  // o fundo do papel fica transparente e a assinatura é recortada e reduzida.
  const CAMPOS_ASSINATURA = [
    { id: 'fiel', titulo: 'Fiel de Municiamento', ajuda: 'Aparece no campo FIEL DE MUNICIAMENTO do vale.' },
    { id: 'autorizado', titulo: 'Autorizado por', ajuda: 'Aparece no campo "Autorizado por:" do vale.' }
  ];
  const ASSIN_MAX_LARG = 600, ASSIN_MAX_ALT = 300, ASSIN_MAX_BYTES = 600000;

  // Recebe os pixels RGBA e devolve a assinatura recortada com fundo transparente.
  function limparAssinatura(px, w, h) {
    const lum = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) lum[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
    // Fundo estimado por blocos (compensa sombra e iluminação desigual da foto)
    const tam = Math.max(16, Math.round(Math.max(w, h) / 20));
    const gw = Math.ceil(w / tam), gh = Math.ceil(h / tam), grade = new Float32Array(gw * gh);
    for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
      const hist = new Uint32Array(256); let n = 0;
      for (let y = gy * tam; y < Math.min(h, (gy + 1) * tam); y++) for (let x = gx * tam; x < Math.min(w, (gx + 1) * tam); x++) { hist[lum[y * w + x] | 0]++; n++; }
      let acum = 0, v = 255; const alvo = n * 0.6;            // 60% mais escuros ficam abaixo: o papel domina o bloco
      for (let k = 0; k < 256; k++) { acum += hist[k]; if (acum >= alvo) { v = k; break; } }
      grade[gy * gw + gx] = v;
    }
    const fundo = (x, y) => {                                 // interpolação bilinear entre os blocos
      const fx = Math.min(Math.max(x / tam - 0.5, 0), gw - 1), fy = Math.min(Math.max(y / tam - 0.5, 0), gh - 1);
      const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(x0 + 1, gw - 1), y1 = Math.min(y0 + 1, gh - 1), ax = fx - x0, ay = fy - y0;
      const g = (a, b) => grade[b * gw + a];
      return (g(x0, y0) * (1 - ax) + g(x1, y0) * ax) * (1 - ay) + (g(x0, y1) * (1 - ax) + g(x1, y1) * ax) * ay;
    };
    const alfa = new Float32Array(w * h);
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, a = Math.min(1, Math.max(0, (fundo(x, y) - lum[i] - 18) / 45));
      alfa[i] = a;
      if (a > 0.35) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    if (x1 < 0) return null;
    const pad = Math.round(Math.max(w, h) * 0.01) + 2;
    x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(h - 1, y1 + pad);
    const cw = x1 - x0 + 1, ch = y1 - y0 + 1, out = new Uint8ClampedArray(cw * ch * 4);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      const i = (y + y0) * w + (x + x0), o = (y * cw + x) * 4;
      out[o] = px[i * 4] * 0.6; out[o + 1] = px[i * 4 + 1] * 0.6; out[o + 2] = px[i * 4 + 2] * 0.6;   // tinta um pouco mais forte, mantendo a cor
      out[o + 3] = alfa[i] * 255;
    }
    return { pixels: out, largura: cw, altura: ch };
  }

  function lerImagem(arquivo) {
    return new Promise((ok, falha) => {
      const url = URL.createObjectURL(arquivo), img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); ok(img); };
      img.onerror = () => { URL.revokeObjectURL(url); falha(new Error('Não foi possível abrir a imagem. Use um arquivo JPG ou PNG.')); };
      img.src = url;
    });
  }

  async function prepararAssinatura(arquivo) {
    if (!arquivo || !/^image\//.test(arquivo.type)) throw new Error('Escolha um arquivo de imagem (JPG ou PNG).');
    const img = await lerImagem(arquivo);
    const red = Math.min(1, 1400 / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * red)), h = Math.max(1, Math.round(img.naturalHeight * red));
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const c = cv.getContext('2d'); c.fillStyle = '#fff'; c.fillRect(0, 0, w, h); c.drawImage(img, 0, 0, w, h);
    const r = limparAssinatura(c.getImageData(0, 0, w, h).data, w, h);
    if (!r) throw new Error('Não foi possível identificar a assinatura na imagem. Use uma foto nítida, em papel branco.');
    const recorte = document.createElement('canvas'); recorte.width = r.largura; recorte.height = r.altura;
    recorte.getContext('2d').putImageData(new ImageData(r.pixels, r.largura, r.altura), 0, 0);
    for (let fator = 1; fator >= 0.3; fator -= 0.15) {
      const e = Math.min(1, ASSIN_MAX_LARG / r.largura, ASSIN_MAX_ALT / r.altura) * fator;
      const fw = Math.max(1, Math.round(r.largura * e)), fh = Math.max(1, Math.round(r.altura * e));
      const fin = document.createElement('canvas'); fin.width = fw; fin.height = fh;
      const fc = fin.getContext('2d'); fc.imageSmoothingQuality = 'high'; fc.drawImage(recorte, 0, 0, fw, fh);
      const imagem = fin.toDataURL('image/png');
      if (imagem.length <= ASSIN_MAX_BYTES) return { imagem, largura: fw, altura: fh };
    }
    throw new Error('A imagem ficou grande demais. Recorte a foto deixando só a assinatura e tente novamente.');
  }

  // Seção do Administrador (aba "Vales de Gêneros") para cadastrar as imagens.
  async function painelAssinaturas(alvo, ctx) {
    alvo.innerHTML = `<section class="card"><h2>✍️ Assinaturas do Vale</h2><p class="muted">Carregando…</p></section>`;
    const atuais = await carregarAssinaturas();
    const novas = {};
    const desenhar = () => {
      alvo.innerHTML = `
      <section class="card">
        <h2>✍️ Assinaturas do Vale</h2>
        <p class="muted small" style="margin-top:-.3rem">Envie a foto ou o escaneamento de cada assinatura (de preferência em papel branco). O sistema remove o fundo, recorta a assinatura e a imprime em todos os vales gerados, logo abaixo do título do campo.</p>
        <div class="assin-grade">
          ${CAMPOS_ASSINATURA.map(c => {
            const nova = novas[c.id], atual = atuais[c.id], mostra = nova || atual;
            return `<div class="assin-campo">
              <h3>${esc(c.titulo)}</h3>
              <p class="small muted">${esc(c.ajuda)}</p>
              <div class="assin-previa">${mostra ? `<img src="${mostra.imagem}" alt="Assinatura — ${esc(c.titulo)}">` : '<span class="muted small">Nenhuma assinatura cadastrada</span>'}</div>
              ${nova ? '<p class="small"><strong>Prévia da nova imagem</strong> — clique em “Salvar assinatura” para usar.</p>'
                : (atual ? `<p class="small muted">Atualizada por ${esc(atual.atualizadoPorNome || '—')} · ${fmtDataHora(atual.atualizadoEm)}</p>` : '')}
              <label>Imagem da assinatura<input type="file" accept="image/*" data-assin-arquivo="${c.id}"></label>
              <div class="acoes">
                <button class="btn primario" data-assin-salvar="${c.id}" ${nova ? '' : 'disabled'}>Salvar assinatura</button>
                ${atual && !nova ? `<button class="btn secundario" data-assin-remover="${c.id}">Remover</button>` : ''}
                ${nova ? `<button class="btn secundario" data-assin-cancelar="${c.id}">Cancelar</button>` : ''}
              </div>
              <div class="erro" id="erroAssin_${c.id}"></div>
            </div>`;
          }).join('')}
        </div>
      </section>`;
      alvo.querySelectorAll('[data-assin-arquivo]').forEach(inp => inp.onchange = async () => {
        const id = inp.dataset.assinArquivo, erro = $('erroAssin_' + id);
        erro.textContent = 'Processando imagem…';
        try { novas[id] = await prepararAssinatura(inp.files[0]); desenhar(); }
        catch (e) { erro.textContent = e.message || 'Não foi possível processar a imagem.'; inp.value = ''; }
      });
      alvo.querySelectorAll('[data-assin-cancelar]').forEach(b => b.onclick = () => { delete novas[b.dataset.assinCancelar]; desenhar(); });
      alvo.querySelectorAll('[data-assin-salvar]').forEach(b => b.onclick = () => comBotao(b, async () => {
        const id = b.dataset.assinSalvar, n = novas[id];
        try {
          await setDoc(doc(db, 'assinaturas', id), {
            imagem: n.imagem, largura: n.largura, altura: n.altura,
            atualizadoEm: serverTimestamp(), atualizadoPor: perfil.uid, atualizadoPorNome: perfil.nome
          });
          ctx.recarregar(`Assinatura "${CAMPOS_ASSINATURA.find(c => c.id === id).titulo}" salva. Ela será impressa nos próximos vales.`);
        } catch (e) { $('erroAssin_' + id).textContent = 'Não foi possível salvar: ' + msgErro(e); }
      }));
      alvo.querySelectorAll('[data-assin-remover]').forEach(b => b.onclick = () => comBotao(b, async () => {
        const id = b.dataset.assinRemover, c = CAMPOS_ASSINATURA.find(x => x.id === id);
        if (!confirm(`Remover a assinatura "${c.titulo}"? Os próximos vales sairão sem ela.`)) return;
        try { const lote = writeBatch(db); lote.delete(doc(db, 'assinaturas', id)); await lote.commit(); ctx.recarregar(`Assinatura "${c.titulo}" removida.`); }
        catch (e) { $('erroAssin_' + id).textContent = 'Não foi possível remover: ' + msgErro(e); }
      }));
    };
    desenhar();
  }

  /* ================= Data efetiva: dias retroativos (config/fornecimento) ================= */
  const DIAS_RETROATIVOS_PADRAO = 7;
  let configForn = { diasRetroativos: DIAS_RETROATIVOS_PADRAO };
  async function carregarConfigForn() {
    try {
      const c = await getDoc(doc(db, 'config', 'fornecimento'));
      const d = c.exists() ? c.data().diasRetroativos : null;
      configForn = { diasRetroativos: Number.isInteger(d) && d >= 0 ? d : DIAS_RETROATIVOS_PADRAO };
    } catch (e) { configForn = { diasRetroativos: DIAS_RETROATIVOS_PADRAO }; }
  }
  const somarDias = (iso, n) => { const [a, m, d] = iso.split('-').map(Number); const t = new Date(Date.UTC(a, m - 1, d + n)); return isoData(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()); };
  // Menor data efetiva aceita para o perfil atual ('' = sem limite: Administrador).
  const menorDataEfetiva = () => perfil && perfil.perfil === 'admin' ? '' : somarDias(hojeISO(), -configForn.diasRetroativos);
  function painelRetroativo(alvo, ctx) {
    alvo.innerHTML = `<section class="card">
      <h2>⏱ Lançamentos retroativos</h2>
      <p class="muted small" style="margin-top:-.3rem">Quantos dias para trás o Paioleiro pode informar como <strong>data efetiva do fornecimento/baixa</strong>. O Administrador não tem esse limite. Datas futuras nunca são aceitas.</p>
      <form id="fRetro" novalidate>
        <div class="grade"><label>Paioleiro pode informar até (dias antes de hoje)<input id="inpDiasRetro" inputmode="numeric" value="${configForn.diasRetroativos}"></label></div>
        <p class="small muted" style="margin-top:-.5rem">0 = somente a data de hoje. Padrão: ${DIAS_RETROATIVOS_PADRAO} dias.</p>
        <div class="erro" id="erroRetro"></div>
        <div class="acoes"><button class="btn primario" type="submit">Salvar</button></div>
      </form></section>`;
    $('fRetro').onsubmit = e => {
      e.preventDefault();
      const n = paraInteiro($('inpDiasRetro').value);
      if (n == null || Number.isNaN(n) || n < 0 || n > 365) { $('erroRetro').textContent = 'Informe um número inteiro de 0 a 365.'; return; }
      comBotao(e.submitter || alvo.querySelector('button[type=submit]'), async () => {
        try {
          await setDoc(doc(db, 'config', 'fornecimento'), { diasRetroativos: n, atualizadoEm: serverTimestamp(), atualizadoPorUid: perfil.uid, atualizadoPorNome: perfil.nome });
          configForn = { diasRetroativos: n };
          ctx.recarregar(`Lançamentos retroativos: o Paioleiro poderá informar até ${plural(n, 'dia', 'dias')} antes de hoje.`);
        } catch (err) { $('erroRetro').textContent = 'Não foi possível salvar: ' + msgErro(err); }
      });
    };
  }

  // Janela de confirmação (cancelamento e correção da data efetiva).
  function abrirModal(html) {
    fecharModal();
    document.body.insertAdjacentHTML('beforeend', `<div class="modal-fundo" id="modalPedido"><div class="modal" role="dialog" aria-modal="true">${html}</div></div>`);
    document.body.classList.add('com-modal');
  }
  function fecharModal() { $('modalPedido')?.remove(); document.body.classList.remove('com-modal'); }

  /* ================= EDITAR QUANTIDADES (Administrador, pedido Pendente) ================= */
  // O Administrador ajusta a quantidade de cada item antes do "Pedido Recebido". Respeita o
  // limite do setor por item (somando os pedidos do setor na data) e o saldo em estoque.
  // Guarda a quantidade original e cada edição; ajusta o contador do dia no mesmo lote.
  // Não mexe no estoque (a baixa continua no FORNECER).
  const numeroDoPedido = s => { const m = String(s.id).match(/_\d{4}-\d{2}-\d{2}_(\d+)$/); return m ? `Nº ${m[1]}` : '—'; };
  async function editarQuantidades(s) {
    if (!s) return;
    if (statusDe(s) !== 'pendente') return alert('Só é possível editar as quantidades de pedidos Pendentes (antes do "Pedido Recebido").');
    const setor = modalidade(s.modalidadeId) || {};
    const originais = s.itensOriginais || s.itens || {};
    const linhas = Object.entries(originais).map(([id, v]) => ({ id, nome: v.nome, unidade: v.unidade, original: v.quantidade, atual: (s.itens || {})[id] ? s.itens[id].quantidade : 0 }))
      .sort((a, b) => a.nome.localeCompare(b.nome));
    // Já pedido no dia pelos OUTROS pedidos do setor (o contador inclui este pedido).
    let cont = null;
    try { const c = await getDoc(doc(db, 'contadores', idContador(s.modalidadeId, dataDe(s)))); cont = c.exists() ? c.data() : null; } catch (e) { cont = null; }
    const outrosDe = id => {
      const atual = (s.itens || {})[id] ? s.itens[id].quantidade : 0;
      const soma = dados.solicitacoes.filter(x => x.id !== s.id && x.modalidadeId === s.modalidadeId && dataDe(x) === dataDe(s) && !criadaPeloAdmin(x))
        .reduce((t, x) => t + ((x.itens && x.itens[id]) ? x.itens[id].quantidade || 0 : 0), 0);
      return Math.max(0, arred(Math.max(cont ? itemNoContador(cont, id) - atual : 0, soma)));
    };
    const limite = setor.limite;
    const dica = l => limite == null ? '' : `disponível no dia: até ${esc(qtdUn(Math.max(0, arred(limite - outrosDe(l.id))), l.unidade))} (outros pedidos do setor: ${esc(qtdUn(outrosDe(l.id), l.unidade))})`;
    abrirModal(`<div class="modal-largo-conteudo"><h3 class="modal-titulo">✏ Editar quantidades do pedido</h3>
      <dl class="resumo"><dt>Pedido</dt><dd>${esc(numeroDoPedido(s))}</dd><dt>Setor</dt><dd>${esc(nomeSetor(s.modalidadeId))}</dd>
        <dt>Data de retirada</dt><dd>${esc(fmtDataSemana(dataDe(s)))}</dd><dt>Solicitado por</dt><dd>${esc(s.usuarioNome || '—')} · ${fmtDataHora(s.criadoEm)}</dd></dl>
      <p class="small muted" style="margin-top:-.4rem">Altere a quantidade de cada item. Limite do setor ${esc(nomeSetor(s.modalidadeId))}: <strong>${limite != null ? `até ${esc(fmtQtd(limite))} de cada item por dia` : 'não definido'}</strong> (soma dos pedidos do setor na data). Unidade e item não mudam. Use 0 para retirar um item do pedido (pelo menos um item precisa ficar).</p>
      <div class="tabela-wrap"><table class="tabela-editar">
        <thead><tr><th>Item</th><th>Unidade</th><th class="num">Quantidade solicitada</th><th class="num">Nova quantidade</th><th class="num">Diferença</th></tr></thead>
        <tbody>${linhas.map(l => `<tr data-ed-linha="${l.id}">
          <td><strong>${esc(l.nome)}</strong><span class="lim-item">${dica(l)}</span><span class="msg-lim" hidden></span></td>
          <td>${esc(l.unidade)}</td>
          <td class="num">${esc(fmtQtd(l.original))}</td>
          <td class="num">${l.atual > EPS ? `<input type="text" inputmode="decimal" data-ed-qtd="${l.id}" value="${editavel(l.atual)}" aria-label="Nova quantidade de ${esc(l.nome)} (${esc(l.unidade)})">` : `<input type="text" data-ed-qtd="${l.id}" value="0" disabled title="Item retirado em edição anterior" aria-label="${esc(l.nome)}: retirado">`}</td>
          <td class="num"><span class="dif" data-ed-dif="${l.id}"></span></td></tr>`).join('')}</tbody></table></div>
      <div class="erro" id="erroModal"></div>
      <div class="acoes modal-acoes"><button class="btn secundario" id="btnModalVoltar">CANCELAR</button><button class="btn primario" id="btnModalSalvarQtd">SALVAR ALTERAÇÕES</button></div></div>`);
    $('modalPedido').querySelector('.modal').classList.add('modal-largo');
    const em = msg => { $('erroModal').textContent = msg; };
    // Lê e valida. Devolve { erros, porLinha, novas } (novas: id -> quantidade).
    function ler() {
      const erros = [], porLinha = {}, novas = {};
      for (const l of linhas) {
        if (!(l.atual > EPS)) { novas[l.id] = 0; continue; }
        const txt = $('modalPedido').querySelector(`[data-ed-qtd="${l.id}"]`).value.trim();
        const n = txt === '' ? NaN : paraNumero(txt);
        const it = dados.itens.find(x => x.id === l.id);
        let msg = '';
        if (n == null || Number.isNaN(n) || n < 0) msg = `quantidade inválida (${DICA_DECIMAL}; até 3 casas decimais; 0 retira o item).`;
        else if (n > EPS) {
          const outros = outrosDe(l.id);
          if (limite == null) msg = MSG_SEM_LIMITE;
          else if (maior(n, limite)) msg = `ultrapassa o limite do setor por item: máximo ${qtdUn(limite, l.unidade)}.`;
          else if (maior(arred(outros + n), limite) && maior(n, l.atual)) msg = `ultrapassa o limite diário do setor por item: ${qtdUn(outros, l.unidade)} já pedidos por outros pedidos + ${qtdUn(n, l.unidade)} = ${qtdUn(arred(outros + n), l.unidade)} (máximo ${qtdUn(limite, l.unidade)}).`;
          else if (!it || !it.ativo) msg = 'item não está mais disponível.';
          else if (maior(n, it.saldo)) msg = `estoque insuficiente (disponível ${qtdUn(Math.max(0, it.saldo), l.unidade)}).`;
        }
        if (msg) { porLinha[l.id] = msg; erros.push(`${l.nome}: ${msg}`); }
        novas[l.id] = Number.isNaN(n) || n == null ? null : arred(n);
      }
      if (!erros.length && !linhas.some(l => novas[l.id] > EPS)) erros.push('Pelo menos um item precisa ficar no pedido (quantidade maior que 0).');
      return { erros, porLinha, novas };
    }
    function atualizar() {
      const { porLinha, novas } = ler();
      for (const l of linhas) {
        const tr = $('modalPedido').querySelector(`[data-ed-linha="${l.id}"]`), n = novas[l.id];
        const d = n == null ? null : arred(n - l.original);
        const dif = tr.querySelector('[data-ed-dif]');
        dif.textContent = d == null || Math.abs(d) <= EPS ? '—' : (d > 0 ? '+' : '−') + fmtQtd(Math.abs(d));
        dif.className = 'dif ' + (d == null || Math.abs(d) <= EPS ? 'muted' : d > 0 ? 'mais' : 'menos');
        tr.classList.toggle('mudou', n != null && Math.abs(n - l.atual) > EPS);
        tr.classList.toggle('excede', !!porLinha[l.id]);
        const ml = tr.querySelector('.msg-lim'); ml.hidden = !porLinha[l.id]; ml.textContent = porLinha[l.id] || '';
      }
      em('');
    }
    $('modalPedido').querySelectorAll('[data-ed-qtd]').forEach(i => i.oninput = atualizar);
    atualizar();
    $('btnModalVoltar').onclick = fecharModal;
    $('btnModalSalvarQtd').onclick = salvarEdicao;
    function salvarEdicao() {
      const { erros, novas } = ler();
      if (erros.length) return em(erros.join('\n'));
      const mudancas = linhas.filter(l => Math.abs(novas[l.id] - l.atual) > EPS);
      if (!mudancas.length) return em('Nenhuma alteração: as quantidades são iguais às atuais.');
      // Confirmação
      const corpo = $('modalPedido').querySelector('.modal');
      const salvoHtml = corpo.innerHTML;
      const valores = Object.fromEntries(linhas.map(l => [l.id, $('modalPedido').querySelector(`[data-ed-qtd="${l.id}"]`).value]));
      corpo.innerHTML = `<h3 class="modal-titulo">Confirmar alteração das quantidades</h3>
        <p style="margin:.2rem 0 .5rem;font-weight:600">As quantidades do pedido ${esc(numeroDoPedido(s))} do setor ${esc(nomeSetor(s.modalidadeId))} (retirada ${esc(fmtData(dataDe(s)))}) serão modificadas:</p>
        <ul class="resumo-mud">${linhas.map(l => {
          const n = novas[l.id], d = arred(n - l.atual);
          if (Math.abs(d) <= EPS) return `<li class="muted">${esc(l.nome)}: ${esc(qtdUn(l.atual, l.unidade))} (sem alteração)</li>`;
          return `<li>${esc(l.nome)}: ${esc(qtdUn(l.atual, l.unidade))} → <strong>${n > EPS ? esc(qtdUn(n, l.unidade)) : 'retirado do pedido'}</strong> <span class="dif ${d > 0 ? 'mais' : 'menos'}">(${d > 0 ? '+' : '−'}${esc(qtdUn(Math.abs(d), l.unidade))})</span></li>`;
        }).join('')}</ul>
        <p class="small muted">A quantidade originalmente solicitada fica preservada no histórico, com o seu nome, a data e o horário. O pedido continua <strong>Pendente</strong> até você marcar “Pedido Recebido”. O estoque não é alterado.</p>
        <div class="erro" id="erroModal"></div>
        <div class="acoes modal-acoes"><button class="btn secundario" id="btnModalVoltarEd">Voltar</button><button class="btn primario" id="btnModalConfirmarQtd">Confirmar e salvar</button></div>`;
      $('btnModalVoltarEd').onclick = () => {
        corpo.innerHTML = salvoHtml;
        linhas.forEach(l => { $('modalPedido').querySelector(`[data-ed-qtd="${l.id}"]`).value = valores[l.id]; });
        $('modalPedido').querySelectorAll('[data-ed-qtd]').forEach(i => i.oninput = atualizar);
        $('btnModalVoltar').onclick = fecharModal;
        $('btnModalSalvarQtd').onclick = salvarEdicao;
        atualizar();
      };
      $('btnModalConfirmarQtd').onclick = () => comBotao($('btnModalConfirmarQtd'), async () => {
        const erroC = msg => { $('erroModal').textContent = msg; };
        const ref = doc(db, 'solicitacoes', s.id), contRef = doc(db, 'contadores', idContador(s.modalidadeId, dataDe(s)));
        try {
          const [sSnap, cSnap] = await Promise.all([getDoc(ref), getDoc(contRef)]);
          if (!sSnap.exists()) return erroC('Pedido não encontrado.');
          const atual = { id: sSnap.id, ...sSnap.data() };
          if (statusDe(atual) !== 'pendente') return erroC('Este pedido não está mais Pendente (já foi recebido, fornecido ou cancelado). As quantidades não podem ser alteradas.');
          if (JSON.stringify(atual.itens) !== JSON.stringify(s.itens)) return erroC('As quantidades deste pedido foram alteradas por outra pessoa. Feche e abra a edição novamente.');
          if (!cSnap.exists()) return erroC('Não foi possível ajustar o limite diário deste pedido (contador do dia não encontrado). Pedidos antigos não podem ser editados.');
          const c = cSnap.data();
          const novosItens = {}, regItens = {};
          linhas.forEach(l => {
            const n = novas[l.id];
            if (n > EPS) novosItens[l.id] = { nome: l.nome, unidade: l.unidade, quantidade: n };
            if (Math.abs(n - l.atual) > EPS) regItens[l.id] = { nome: l.nome, unidade: l.unidade, de: l.atual, para: n };
          });
          const quantidadeNova = arred(Object.values(novosItens).reduce((t, i) => t + i.quantidade, 0));
          const itensCont = { ...(c.itens || {}) };
          Object.keys(atual.itens || {}).forEach(id => { const l = linhas.find(x => x.id === id); itensCont[id] = arred(itemNoContador(c, id) + (novas[id] || 0) - l.atual); });
          const numEd = Object.keys(atual.edicoesQuantidade || {}).length + 1;
          const lote = writeBatch(db);
          lote.update(ref, {
            itens: novosItens,
            quantidade: quantidadeNova,
            itensOriginais: atual.itensOriginais || atual.itens,
            ['edicoesQuantidade.e' + numEd]: { em: serverTimestamp(), porUid: perfil.uid, porNome: perfil.nome, itens: regItens }
          });
          lote.update(contRef, { itens: itensCont, total: arred((c.total || 0) + quantidadeNova - (atual.quantidade || 0)), ultimoAjuste: s.id, ultimoAjusteEm: serverTimestamp() });
          await lote.commit();
        } catch (e) { return erroC('Não foi possível salvar as alterações: ' + msgErro(e) + (e && e.code === 'permission-denied' ? ' Verifique o limite do setor, o estoque e se o pedido ainda está Pendente (clique em "Atualizar").' : '')); }
        fecharModal();
        ctxSol.recarregar(`Quantidades do pedido ${numeroDoPedido(s)} (${nomeSetor(s.modalidadeId)}) alteradas: ${mudancas.map(l => `${l.nome} ${fmtQtd(l.atual)} → ${novas[l.id] > EPS ? qtdUn(novas[l.id], l.unidade) : 'retirado'}`).join('; ')}. O pedido continua Pendente.`);
      });
    }
  }

  /* ================= Paioleiro ================= */
  // Vê apenas solicitações autorizadas ("Pedido Recebido") e as já fornecidas,
  // e só pode marcar "Fornecido" (com baixa no estoque).
  /* ---------- Saldo em Estoque (Paioleiro): somente consulta ---------- */
  // Lê os próprios cadastros de itens no Firebase (coleção "itens"): o campo "saldo"
  // já reflete o estoque inicial, as entradas e as baixas feitas em cada fornecimento.
  // A tela acompanha as alterações em tempo real e não grava nada.
  let pararSaldoFn = null;
  function pararSaldo() { if (pararSaldoFn) { try { pararSaldoFn(); } catch (e) { /* já encerrado */ } pararSaldoFn = null; } }
  function painelSaldo(alvo) {
    pararSaldo();
    const filtro = { texto: '', unidade: '', situacao: '' };
    let itens = null, falha = '';
    const norm = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const desenharLinhas = () => {
      const corpo = $('saldoCorpo'); if (!corpo) return;
      if (falha) { $('saldoInfo').innerHTML = `<span class="erro">${esc(falha)}</span>`; corpo.innerHTML = ''; return; }
      if (!itens) { $('saldoInfo').textContent = 'Carregando saldos…'; return; }
      const sel = $('saldoUnidade'), unidades = [...new Set(itens.map(i => i.unidade).filter(Boolean))].sort(ordemNatural);
      const atualU = filtro.unidade && unidades.includes(filtro.unidade) ? filtro.unidade : '';
      sel.innerHTML = '<option value="">Todas</option>' + unidades.map(u => `<option value="${esc(u)}" ${u === atualU ? 'selected' : ''}>${esc(u)}</option>`).join('');
      filtro.unidade = atualU;
      const q = norm(filtro.texto);
      const vis = itens.filter(i => (!q || norm(i.nome).includes(q))
        && (!filtro.unidade || i.unidade === filtro.unidade)
        && (!filtro.situacao || (filtro.situacao === 'com' ? i.saldo > EPS : !(i.saldo > EPS))));
      const semSaldo = itens.filter(i => !(i.saldo > EPS)).length;
      $('saldoInfo').textContent = `${plural(vis.length, 'item', 'itens')}${vis.length !== itens.length ? ` de ${itens.length}` : ''} · ${plural(semSaldo, 'sem saldo', 'sem saldo')}`;
      corpo.innerHTML = vis.length ? vis.map(i => {
        const zero = !(i.saldo > EPS);
        return `<tr><td><strong>${esc(i.nome)}</strong>${i.ativo === false ? ' <span class="status inativo">Inativo</span>' : ''}</td>
          <td>${esc(i.unidade || '—')}</td>
          <td class="num">${zero ? `<span class="saldo-zero">${fmtQtd(i.saldo)}</span> <span class="status sem-saldo">Sem saldo</span>` : `<strong>${fmtQtd(i.saldo)}</strong>`}</td></tr>`;
      }).join('') : '<tr><td colspan="3" class="muted">Nenhum item encontrado com esses filtros.</td></tr>';
    };
    alvo.innerHTML = `
      <section class="card">
        <h2 class="titulo-saldo">📦 Saldo em Estoque <span class="ao-vivo" id="saldoAoVivo">Atualizado em tempo real</span></h2>
        <p class="muted small" style="margin-top:-.3rem">Somente consulta. Mostra o saldo cadastrado de cada item, já considerando o estoque inicial, as entradas e as baixas feitas ao confirmar cada fornecimento.</p>
        <div class="saldo-filtros">
          <label>Pesquisar item<input id="saldoBusca" type="search" placeholder="Digite o nome do item…" autocomplete="off"></label>
          <label>Unidade<select id="saldoUnidade"><option value="">Todas</option></select></label>
          <label>Situação<select id="saldoSituacao"><option value="">Todos os itens</option><option value="com">Com saldo</option><option value="sem">Sem saldo</option></select></label>
        </div>
        <p class="small muted" id="saldoInfo" style="margin:.2rem 0 .6rem">Carregando saldos…</p>
        <div class="tabela-wrap"><table class="tabela-saldo">
          <thead><tr><th>Item</th><th>Unidade</th><th class="num">Saldo cadastrado</th></tr></thead>
          <tbody id="saldoCorpo"></tbody></table></div>
      </section>`;
    $('saldoBusca').oninput = () => { filtro.texto = $('saldoBusca').value; desenharLinhas(); };
    $('saldoUnidade').onchange = () => { filtro.unidade = $('saldoUnidade').value; desenharLinhas(); };
    $('saldoSituacao').onchange = () => { filtro.situacao = $('saldoSituacao').value; desenharLinhas(); };
    const receber = docs => { itens = docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => ordemNatural(a.nome, b.nome)); falha = ''; desenharLinhas(); };
    if (typeof onSnapshot === 'function') {
      pararSaldoFn = onSnapshot(collection(db, 'itens'), snap => receber(snap.docs),
        e => { falha = 'Não foi possível acompanhar os saldos: ' + msgErro(e); const v = $('saldoAoVivo'); if (v) v.hidden = true; desenharLinhas(); });
    } else {
      getDocs(collection(db, 'itens')).then(snap => receber(snap.docs)).catch(e => { falha = 'Não foi possível carregar os saldos: ' + msgErro(e); desenharLinhas(); });
    }
  }

  async function telaPaioleiro(mensagem) {
    pararSaldo();
    app.innerHTML = CARREGANDO;
    try {
      const [modalidades, eventos, solicitacoes, itens, vales] = await Promise.all([
        lista('modalidades'), lista('eventos').catch(() => []),
        listaConsulta(query(collection(db, 'solicitacoes'), where('status', 'in', ['recebido', 'fornecido']))),
        lista('itens').catch(() => []), lista('vales').catch(() => [])
      ]);
      dados = { ...vazio(), modalidades: ordenarModalidades(modalidades), eventos, solicitacoes, itens, vales };
      await carregarConfigForn();
    } catch (e) {
      return telaFalha('Paioleiro', e, () => telaPaioleiro());
    }
    app.innerHTML = cabecalho('Paioleiro', true) + `
      <main class="conteudo">
        ${mensagem ? `<div class="aviso">${esc(mensagem)}</div>` : ''}
        <div class="acoes" style="margin:0 0 1rem"><button class="btn primario" id="btnAbrirVale">📄 Gerar Vale de Gêneros</button><button class="btn primario" id="btnAbrirSaldo">📦 Saldo em Estoque</button></div>
        <div id="areaVale" hidden></div>
        <div id="areaSaldo" hidden></div>
        <div id="painel"></div>
      </main>`;
    ligarSair();
    $('btnAtualizar').onclick = () => telaPaioleiro();
    $('btnAbrirVale').onclick = () => {
      const area = $('areaVale'); area.hidden = !area.hidden;
      $('btnAbrirVale').textContent = area.hidden ? '📄 Gerar Vale de Gêneros' : 'Fechar Vale de Gêneros';
      if (!area.hidden) painelVales(area, { recarregar: msg => telaPaioleiro(msg) });
    };
    $('btnAbrirSaldo').onclick = () => {
      const area = $('areaSaldo'); area.hidden = !area.hidden;
      $('btnAbrirSaldo').textContent = area.hidden ? '📦 Saldo em Estoque' : 'Fechar Saldo em Estoque';
      $('btnAbrirSaldo').classList.toggle('ativa-menu', !area.hidden);
      if (area.hidden) { pararSaldo(); area.innerHTML = ''; } else painelSaldo(area);
    };
    PAINEIS.solicitacoes($('painel'));
  }

  const botaoSalvar = (ed, id) => `<button class="btn primario" type="submit" id="${id}">${ed ? 'Salvar alterações' : 'Cadastrar'}</button>`;
  const botaoCancelar = ed => ed ? '<button class="btn secundario" type="button" id="btnCancelar">Cancelar edição</button>' : '';

  const PAINEIS = {
    /* ---- Solicitações ---- */
    solicitacoes(p) {
      const paioleiro = ctxSol.papel === 'paioleiro';
      const hoje = hojeISO();
      const todas = dados.solicitacoes.slice();
      const grupo = (g, l = todas) => l.filter(s => grupoDe(s) === g);
      const soma = l => l.reduce((t, s) => t + (s.quantidade || 0), 0);
      // Datas que possuem solicitações: próximas primeiro (da mais próxima para a mais distante), depois as passadas.
      const ordemDatas = (x, y) => {
        const fx = x >= hoje, fy = y >= hoje;
        if (fx !== fy) return fx ? -1 : 1;
        return fx ? x.localeCompare(y) : y.localeCompare(x);
      };
      const datas = [...new Set(todas.map(dataDe))].sort(ordemDatas);
      const noCalendario = modoSol === 'calendario';
      if (noCalendario) {
        // A data de retirada é gravada como texto "AAAA-MM-DD" (sem horário), então não muda
        // de dia com o fuso; o "hoje" é calculado pelo horário de Brasília (UTC−3).
        if (!/^\d{4}-\d{2}-\d{2}$/.test(diaSol || '')) diaSol = hoje;
        if (!mesSol) mesSol = { ano: +diaSol.slice(0, 4), mes: +diaSol.slice(5, 7) };
      }
      if (filtroData && filtroData !== 'todas' && !datas.includes(filtroData) && filtroData !== hoje) filtroData = 'todas';
      const naData = !noCalendario && filtroData && filtroData !== 'todas' ? todas.filter(s => dataDe(s) === filtroData) : todas;
      const pend = grupo('pendentes', naData), rec = grupo('recebidos', naData), forn = grupo('fornecidos', naData);
      const visiveis = filtroSolicitacoes === 'todas' ? naData : grupo(filtroSolicitacoes, naData);
      const indicador = (rotulo, l, destaque) => `<div class="indicador ${destaque ? 'destaque' : ''}">
        <div class="rotulo">${rotulo}</div><div class="valor">${fmtQtd(soma(l))}</div>
        <div class="small ${destaque ? '' : 'muted'}" ${destaque ? 'style="color:var(--azul-200)"' : ''}>${plural(l.length, 'solicitação', 'solicitações')}</div></div>`;

      const btnCancelar = s => paioleiro ? '' : `<div style="margin-top:.35rem"><button class="btn pequeno btn-cancelar" data-cancelar="${s.id}">✕ CANCELAR PEDIDO</button></div>`;
      const acoes = s => {
        const st = statusDe(s);
        if (st === 'pendente' && !paioleiro)
          return (criadaPeloAdmin(s) ? '' : `<div style="margin-top:.35rem"><button class="btn secundario pequeno btn-editar-qtd" data-editar-qtd="${s.id}">✏ EDITAR QUANTIDADES</button></div>`) +
            `<div style="margin-top:.35rem"><button class="btn primario pequeno" data-receber="${s.id}">Pedido Recebido</button></div>${btnCancelar(s)}`;
        if (st === 'recebido')
          return `<div style="margin-top:.35rem"><button class="btn primario pequeno" data-fornecer="${s.id}">FORNECER</button></div>${btnCancelar(s)}`;
        if (st === 'fornecido')
          return `<div style="margin-top:.35rem"><button class="btn secundario pequeno" disabled title="Esta solicitação já foi fornecida">✓ Fornecido</button></div>` +
            (paioleiro ? '' : `<div style="margin-top:.35rem"><button class="btn secundario pequeno" data-corrigir-data="${s.id}">📅 Corrigir data efetiva</button></div>`);
        return '';
      };

      // Itens a preparar na data: soma dos itens das solicitações ainda não fornecidas.
      function itensAPreparar(l) {
        const tot = {};
        l.filter(s => !['fornecidos', 'cancelados'].includes(grupoDe(s))).forEach(s => itensDaSolicitacao(s).forEach(i => {
          tot[i.nome] = tot[i.nome] || { q: 0, un: i.unidade };
          tot[i.nome].q += i.quantidade;
        }));
        const e = Object.entries(tot).sort((x, y) => x[0].localeCompare(y[0]));
        return e.length ? e.map(([n, v]) => `${esc(n)}: <strong>${esc(qtdUn(v.q, v.un))}</strong>`).join(' · ') : 'tudo fornecido';
      }

      const recolhivel = !paioleiro;                  // minimizar/expandir: área do Administrador
      const fechado = dt => recolhivel && gruposRecolhidos.has(dt);
      const porData = [...new Set(visiveis.map(dataDe))].sort(ordemDatas).map(dt => ({
        dt, lista: visiveis.filter(s => dataDe(s) === dt).sort((x, y) => (modalidade(x.modalidadeId)?.nome || '').localeCompare(modalidade(y.modalidadeId)?.nome || ''))
      }));

      // ---- Calendário de retiradas ----
      const caixaExclusao = s => !paioleiro && grupoDe(s) === 'fornecidos' ? `<input type="checkbox" class="caixa" data-sel-sol="${s.id}" aria-label="Selecionar para excluir do histórico" style="margin-right:.35rem">` : '';
      const numeroPedido = s => {
        if (criadaPeloAdmin(s)) return 'ADM';
        const m = String(s.id).match(/_\d{4}-\d{2}-\d{2}_(\d+)$/);
        return m ? `Nº ${m[1]}` : '—';
      };
      const temAcaoPendente = s => paioleiro ? statusDe(s) === 'recebido' : statusDe(s) === 'pendente';
      function htmlCalendario() {
        const { ano, mes } = mesSol;
        const porDia = {};
        todas.filter(s => !cancelada(s)).forEach(s => { const dt = dataDe(s); if (dt) (porDia[dt] = porDia[dt] || []).push(s); });
        const ini = new Date(Date.UTC(ano, mes - 1, 1)).getUTCDay(), dias = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
        let cel = '';
        for (let i = 0; i < ini; i++) cel += '<div class="cs-dia vazio"></div>';
        for (let d = 1; d <= dias; d++) {
          const dt = isoData(ano, mes, d), l = porDia[dt] || [], aguarda = l.some(temAcaoPendente);
          const titulo = `${fmtDataSemana(dt)}: ${l.length ? plural(l.length, 'pedido', 'pedidos') : 'sem pedidos'}${aguarda ? (paioleiro ? ' · há pedidos a fornecer' : ' · há pedidos pendentes') : ''}`;
          cel += `<button type="button" class="cs-dia${l.length ? ' com' : ''}${dt === hoje ? ' hoje' : ''}${dt === diaSol ? ' sel' : ''}" data-dia-sol="${dt}" title="${esc(titulo)}" aria-label="${esc(titulo)}" aria-pressed="${dt === diaSol}">
            <span>${d}</span>${l.length ? `<span class="cs-n">${l.length}</span>` : ''}${aguarda ? '<span class="cs-pend"></span>' : ''}</button>`;
        }
        const mesCurto = !!(window.matchMedia && window.matchMedia('(max-width: 480px)').matches);
        const anos = [...new Set([...datas.map(dt => +dt.slice(0, 4)).filter(Boolean), +hoje.slice(0, 4) - 1, +hoje.slice(0, 4), +hoje.slice(0, 4) + 1, ano])].sort((a, b) => a - b);
        const anoMin = anos[0], anoMax = anos[anos.length - 1];
        return `<div class="cs-cal">
          <div class="cs-topo">
            <button type="button" class="btn secundario pequeno" id="csAnt" aria-label="Mês anterior">‹</button>
            <select id="csMes" aria-label="Mês">${NOMES_MESES.map((n, i) => `<option value="${i + 1}" ${i + 1 === mes ? 'selected' : ''}>${mesCurto ? n.slice(0, 3) : n}</option>`).join('')}</select>
            <select id="csAno" aria-label="Ano">${Array.from({ length: anoMax - anoMin + 1 }, (_, k) => anoMin + k).map(a => `<option ${a === ano ? 'selected' : ''}>${a}</option>`).join('')}</select>
            <button type="button" class="btn secundario pequeno" id="csProx" aria-label="Próximo mês">›</button>
            <button type="button" class="btn secundario pequeno" id="csHoje">Hoje</button>
          </div>
          <div class="cs-sem">${['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'].map(x => `<span>${x}</span>`).join('')}</div>
          <div class="cs-grade">${cel}</div>
          <div class="cs-leg"><span><i class="com"></i>Com pedidos</span><span><i class="sel"></i>Selecionado</span><span><i></i>Sem pedidos</span><span><i class="pend"></i>${paioleiro ? 'A fornecer' : 'Pendente de recebimento'}</span>${paioleiro ? '' : '<span><i class="canc"></i>Cancelados aparecem na lista do dia</span>'}</div>
          <button type="button" class="btn secundario pequeno cs-lista" id="btnModoLista">Ver todas as datas em lista</button>
        </div>`;
      }
      function htmlDoDia() {
        const doDiaTodos = todas.filter(s => dataDe(s) === diaSol), doDia = doDiaTodos.filter(s => !cancelada(s));
        const nCanc = doDiaTodos.length - doDia.length;
        const lista = visiveis.filter(s => dataDe(s) === diaSol).sort((x, y) => (modalidade(x.modalidadeId)?.nome || '').localeCompare(modalidade(y.modalidadeId)?.nome || ''));
        const cab = `<div class="cs-cab"><strong>📅 ${esc(fmtDataSemana(diaSol))}</strong>${diaSol === hoje ? ' <span class="status recebido">hoje</span>' : ''}
          ${doDiaTodos.length ? `<span class="grupo-info">Retirada ${RETIRADA_TEXTO} · ${plural(doDia.length, 'pedido', 'pedidos')}${nCanc ? ` · ${plural(nCanc, 'cancelado', 'cancelados')}` : ''}${lista.length !== doDiaTodos.length ? ` · ${lista.length} neste filtro` : ''}</span>
          <div class="grupo-itens">Itens a preparar: ${itensAPreparar(doDia)}</div>` : ''}</div>`;
        if (!doDiaTodos.length) {
          const prox = datas.filter(dt => dt > diaSol).sort()[0], ant = datas.filter(dt => dt < diaSol).sort().pop();
          const ir = prox || ant;
          return cab + `<div class="cs-vazio"><strong>Não há pedidos para esta data.</strong>${ir ? `<div class="small" style="margin-top:.4rem">${prox ? 'Próxima' : 'Última'} data com pedidos: <button type="button" class="cs-link" data-ir-dia="${ir}">${esc(fmtData(ir))} ${prox ? '→' : '←'}</button></div>` : ''}</div>`;
        }
        if (!lista.length) return cab + '<div class="cs-vazio">Nenhum pedido desta data neste filtro.</div>';
        return cab + `<div class="tabela-wrap"><table class="tabela-dia">
          <thead><tr><th>Pedido</th><th>Setor</th><th>Itens</th><th>Status e ações</th></tr></thead>
          <tbody>${lista.map(s => `<tr class="${classeLinha(s)}">
            <td>${caixaExclusao(s)}<span class="cs-num">${numeroPedido(s)}</span><div class="small muted">Retirada ${esc(fmtData(dataDe(s)))} · ${esc(textoRetirada(s))}</div></td>
            <td><strong>${esc(nomeSetor(s.modalidadeId))}</strong>${criadaPeloAdmin(s) ? ' <span class="selo-admin">Criada pelo Administrador</span>' : ''}<div class="small muted">${esc(s.usuarioNome || '—')} · ${fmtDataHora(s.criadoEm)}</div></td>
            <td>${listaItensHtml(s)}</td>
            <td>${seloStatus(s)}${historicoStatus(s)}${acoes(s)}</td>
          </tr>${temAlteracoes(s) ? `<tr class="linha-registro"><td colspan="4">
            <div class="registro-titulo">Registro de Alterações na Quantidade</div>
            ${tabelaRegistro(s.alteracoes, s.fornecidoPorNome, fmtDataHora(s.fornecidoEm))}
          </td></tr>` : ''}`).join('')}</tbody></table></div>`;
      }
      const filtrosHtml = `<div class="filtros">
          ${(paioleiro
            ? [['recebidos', 'A fornecer'], ['fornecidos', 'Fornecidos'], ['todas', 'Todas']]
            : [['todas', 'Todas'], ['pendentes', 'Pendentes'], ['recebidos', 'Pedido Recebido'], ['fornecidos', 'Fornecidos'], ['cancelados', 'Cancelados']]).map(([k, t]) =>
            `<button data-filtro="${k}" class="${filtroSolicitacoes === k ? 'ativo' : ''}">${t}</button>`).join('')}
        </div>
        <div class="erro" id="erroAtend"></div>
        ${paioleiro ? '' : `<div class="barra-lote" id="barraSol" hidden><span id="qtdSol"></span>
          <button class="btn perigo-cheio pequeno" id="btnExcluirSol">Excluir histórico</button></div>`}`;

      p.innerHTML = `
      ${paioleiro ? '' : `<div class="acoes" style="margin:0 0 1rem"><button class="btn primario" id="btnNovaSol">➕ Nova Solicitação</button></div>
      <div id="areaNovaSol" hidden></div>`}
      <div class="indicadores">
        ${paioleiro
          ? indicador('Pedidos a fornecer', rec, true) + indicador('Pedidos fornecidos', forn)
          : indicador('Pedidos pendentes', pend, true) + indicador('Pedidos recebidos', rec) + indicador('Pedidos fornecidos', forn) + indicador('Total de pedidos', naData.filter(s => !cancelada(s)))}
      </div>
      ${noCalendario ? `<section class="card">
        <h2>${paioleiro ? 'Solicitações autorizadas' : 'Solicitações'}</h2>
        <p class="muted small" style="margin-top:-.3rem">Escolha um dia no calendário para ver os pedidos com retirada nessa data. Os dias em azul têm pedidos (o número mostra quantos). ${paioleiro ? 'Ao entregar, clique em "FORNECER" e confirme: a baixa no estoque é feita nesse momento.' : 'Fluxo: Pendente → Pedido Recebido → Fornecido; a baixa no estoque ocorre somente no "Fornecido".'}</p>
        <div class="cs-layout">${htmlCalendario()}<div class="cs-lista-dia">${filtrosHtml}${htmlDoDia()}</div></div>
      </section>` : `<section class="card">
        <h2>${paioleiro ? 'Solicitações autorizadas' : 'Solicitações por data'}</h2>
        <div class="acoes" style="margin:-.2rem 0 .6rem"><button type="button" class="btn secundario pequeno" id="btnModoCal">📅 Ver no calendário</button></div>
        <p class="muted small" style="margin-top:-.3rem">${paioleiro
          ? 'Aqui aparecem as solicitações autorizadas pelo Administrador ("Pedido Recebido"). Ao entregar o pedido, clique em "FORNECER" e confirme: a baixa no estoque é feita nesse momento e o status passa para "Fornecido".'
          : 'Fluxo: Pendente → Pedido Recebido → Fornecido. A baixa no estoque ocorre somente no "Fornecido".'} Retirada sempre das ${RETIRADA_TEXTO}.</p>
        <div class="filtro-data">
          <label>Data da retirada
            <select id="selData">
              <option value="todas" ${!filtroData || filtroData === 'todas' ? 'selected' : ''}>Todas as datas</option>
              ${(datas.includes(hoje) ? datas : [hoje, ...datas]).map(dt => {
                const n = todas.filter(s => dataDe(s) === dt).length;
                return `<option value="${dt}" ${filtroData === dt ? 'selected' : ''}>${esc(fmtDataSemana(dt))}${dt === hoje ? ' — hoje' : ''} · ${plural(n, 'solicitação', 'solicitações')}</option>`;
              }).join('')}
            </select>
          </label>
          <button type="button" class="btn secundario pequeno" id="btnHoje">Hoje</button>
        </div>
        ${filtrosHtml}
        ${porData.length ? `<div class="tabela-wrap"><table>
          <thead><tr><th>Setor</th><th class="num">Quantidade</th><th>Itens</th><th>Responsável</th><th>Registrada em</th><th>Status</th></tr></thead>
          <tbody>${porData.map(({ dt, lista }) => `
            <tr class="grupo-data${fechado(dt) ? ' recolhido' : ''}"><td colspan="6">
              <div class="grupo-titulo">${recolhivel ? `<button type="button" class="btn-grupo" data-alternar-grupo="${dt}" aria-expanded="${!fechado(dt)}" title="${fechado(dt) ? 'Expandir' : 'Minimizar'} as solicitações desta data">${fechado(dt) ? '▼ Expandir' : '▲ Minimizar'}</button>` : ''}📅 ${esc(fmtDataSemana(dt))}${dt === hoje ? ' <span class="status recebido">hoje</span>' : ''}
                <span class="grupo-info">Retirada ${RETIRADA_TEXTO} · ${plural(lista.length, 'solicitação', 'solicitações')} · Quantidade total: ${fmtQtd(soma(lista))}</span></div>
              <div class="grupo-itens">Itens a preparar: ${itensAPreparar(lista)}</div>
            </td></tr>
            ${lista.map(s => `<tr class="${classeLinha(s)}" data-grupo-de="${dt}" ${fechado(dt) ? 'hidden' : ''}>
              <td>${!paioleiro && grupoDe(s) === 'fornecidos' ? `<input type="checkbox" class="caixa" data-sel-sol="${s.id}" aria-label="Selecionar para excluir do histórico" style="margin-right:.35rem">` : ''}<strong>${esc(nomeSetor(s.modalidadeId))}</strong>${criadaPeloAdmin(s) ? ' <span class="selo-admin">Criada pelo Administrador</span>' : ''}</td>
              <td class="num">${fmtQtd(s.quantidade)}</td>
              <td>${listaItensHtml(s)}</td>
              <td>${esc(s.usuarioNome || '—')}</td>
              <td>${fmtDataHora(s.criadoEm)}</td>
              <td>${seloStatus(s)}${historicoStatus(s)}${acoes(s)}</td>
            </tr>${temAlteracoes(s) ? `<tr class="linha-registro" data-grupo-de="${dt}" ${fechado(dt) ? 'hidden' : ''}><td colspan="6">
              <div class="registro-titulo">Registro de Alterações na Quantidade</div>
              ${tabelaRegistro(s.alteracoes, s.fornecidoPorNome, fmtDataHora(s.fornecidoEm))}
            </td></tr>` : ''}`).join('')}`).join('')}</tbody></table></div>` : '<p class="muted">Nenhuma solicitação neste filtro.</p>'}
      </section>`}`;

      // ---- Navegação do calendário (sem consultar o Firebase de novo) ----
      const redesenhar = () => PAINEIS.solicitacoes(p);
      const irPara = dt => { diaSol = dt; mesSol = { ano: +dt.slice(0, 4), mes: +dt.slice(5, 7) }; redesenhar(); };
      if (noCalendario) {
        p.querySelectorAll('[data-dia-sol]').forEach(b => b.onclick = () => { diaSol = b.dataset.diaSol; redesenhar(); });
        p.querySelectorAll('[data-ir-dia]').forEach(b => b.onclick = () => irPara(b.dataset.irDia));
        $('csAnt').onclick = () => { mesSol = mesSol.mes === 1 ? { ano: mesSol.ano - 1, mes: 12 } : { ano: mesSol.ano, mes: mesSol.mes - 1 }; redesenhar(); };
        $('csProx').onclick = () => { mesSol = mesSol.mes === 12 ? { ano: mesSol.ano + 1, mes: 1 } : { ano: mesSol.ano, mes: mesSol.mes + 1 }; redesenhar(); };
        $('csMes').onchange = () => { mesSol = { ano: mesSol.ano, mes: +$('csMes').value }; redesenhar(); };
        $('csAno').onchange = () => { mesSol = { ano: +$('csAno').value, mes: mesSol.mes }; redesenhar(); };
        $('csHoje').onclick = () => irPara(hoje);
        $('btnModoLista').onclick = () => { modoSol = 'lista'; redesenhar(); };
      } else {
        $('btnModoCal').onclick = () => { modoSol = 'calendario'; if (filtroData && filtroData !== 'todas') { diaSol = filtroData; mesSol = null; } redesenhar(); };
      }

      const erro = msg => { $('erroAtend').textContent = msg; };
      const resumoTexto = s =>
        `Setor: ${nomeSetor(s.modalidadeId)}\n` +
        `Data da retirada: ${fmtDataSemana(dataDe(s))}\n` +
        `Retirada: ${textoRetirada(s)}\n` +
        `Quantidade: ${fmtQtd(s.quantidade)}`;

      if (!paioleiro) {
        const solMarcadas = () => [...p.querySelectorAll('[data-sel-sol]:checked')].map(c => c.dataset.selSol);
        p.querySelectorAll('[data-sel-sol]').forEach(c => c.onchange = () => {
          const n = solMarcadas().length; $('barraSol').hidden = !n; $('qtdSol').textContent = plural(n, 'solicitação concluída selecionada', 'solicitações concluídas selecionadas');
        });
        $('btnExcluirSol').onclick = () => confirmarExclusaoHistorico(p, {
          colecao: 'solicitacoes', nomeHistorico: 'Solicitações e fornecimentos', aba: 'solicitacoes',
          registros: solMarcadas().map(id => { const s = dados.solicitacoes.find(x => x.id === id);
            return { id, descricao: `${fmtData(dataDe(s))} · ${nomeSetor(s.modalidadeId)} · ${s.usuarioNome || '—'} · quantidade ${fmtQtd(s.quantidade)}${temAlteracoes(s) ? ' · com registro de alterações' : ''}` }; })
        });
      }
      // Minimizar / expandir cada data, sem afetar as demais (o estado vale durante a sessão)
      p.querySelectorAll('[data-alternar-grupo]').forEach(b => b.onclick = () => {
        const dt = b.dataset.alternarGrupo, fechar = !gruposRecolhidos.has(dt);
        if (fechar) gruposRecolhidos.add(dt); else gruposRecolhidos.delete(dt);
        p.querySelectorAll(`tr[data-grupo-de="${dt}"]`).forEach(tr => { tr.hidden = fechar; });
        b.closest('tr').classList.toggle('recolhido', fechar);
        b.setAttribute('aria-expanded', String(!fechar));
        b.title = (fechar ? 'Expandir' : 'Minimizar') + ' as solicitações desta data';
        b.textContent = fechar ? '▼ Expandir' : '▲ Minimizar';
      });
      if (!paioleiro) $('btnNovaSol').onclick = () => {
        const area = $('areaNovaSol'); area.hidden = !area.hidden;
        $('btnNovaSol').classList.toggle('ativa-menu', !area.hidden);
        if (area.hidden) area.innerHTML = ''; else { painelNovaSolicitacao(area); area.scrollIntoView?.({ behavior: 'smooth', block: 'start' }); }
      };
      if ($('selData')) {
        $('selData').onchange = () => { filtroData = $('selData').value; PAINEIS.solicitacoes(p); };
        $('btnHoje').onclick = () => { filtroData = hoje; PAINEIS.solicitacoes(p); };
      }

      p.querySelectorAll('[data-filtro]').forEach(b => b.onclick = () => { filtroSolicitacoes = b.dataset.filtro; PAINEIS.solicitacoes(p); });

      // ---- Pedido Recebido (não altera o estoque) ----
      p.querySelectorAll('[data-receber]').forEach(b => b.onclick = () => {
        const s = dados.solicitacoes.find(x => x.id === b.dataset.receber);
        if (!window.confirm(`Confirmar que este pedido foi recebido e registrado para atendimento?\n\n${resumoTexto(s)}\n\nO estoque não será alterado.`)) return;
        comBotao(b, async () => {
          try {
            await updateDoc(doc(db, 'solicitacoes', s.id), {
              status: 'recebido',
              recebidoEm: serverTimestamp(),
              recebidoPorUid: perfil.uid,
              recebidoPorNome: perfil.nome
            });
            ctxSol.recarregar('Solicitação marcada como Pedido Recebido.');
          } catch (err) {
            erro(err.code === 'permission-denied'
              ? 'Não foi possível marcar como Pedido Recebido: o status desta solicitação já foi alterado. Clique em Atualizar.'
              : msgErro(err));
          }
        });
      });

      // ---- Cancelar pedido (somente Administrador; antes do fornecimento) ----
      p.querySelectorAll('[data-editar-qtd]').forEach(b => b.onclick = () => editarQuantidades(dados.solicitacoes.find(x => x.id === b.dataset.editarQtd)));
      p.querySelectorAll('[data-cancelar]').forEach(b => b.onclick = () => {
        const s = dados.solicitacoes.find(x => x.id === b.dataset.cancelar);
        if (statusDe(s) === 'fornecido' || statusDe(s) === 'atendido') return erro('Não é possível cancelar este pedido, pois o fornecimento já foi realizado.');
        abrirModal(`<h3 class="modal-titulo perigo">✕ Cancelar pedido</h3>
          <p style="margin:.2rem 0 .4rem;font-weight:600">Deseja realmente cancelar este pedido? Essa ação ficará registrada no histórico do sistema.</p>
          <dl class="resumo"><dt>Pedido</dt><dd>${esc(numeroPedido(s))}</dd><dt>Setor</dt><dd>${esc(nomeSetor(s.modalidadeId))}</dd>
            <dt>Data de retirada</dt><dd>${esc(fmtDataSemana(dataDe(s)))}</dd><dt>Itens</dt><dd>${itensDaSolicitacao(s).map(i => `${esc(i.nome)}: ${esc(qtdUn(i.quantidade, i.unidade))}`).join('<br>')}</dd>
            <dt>Status atual</dt><dd>${seloStatus(s)}</dd></dl>
          <p class="small muted" style="margin-top:-.4rem">O registro não será excluído e o estoque não será alterado.</p>
          <div class="erro" id="erroModal"></div>
          <div class="acoes modal-acoes"><button class="btn secundario" id="btnModalVoltar">Voltar</button><button class="btn perigo-cheio" id="btnModalConfirmar">Confirmar cancelamento</button></div>`);
        $('btnModalVoltar').onclick = fecharModal;
        $('btnModalConfirmar').onclick = () => comBotao($('btnModalConfirmar'), async () => {
          const em = msg => { $('erroModal').textContent = msg; };
          const ref = doc(db, 'solicitacoes', s.id);
          try {
            const snap = await getDoc(ref);
            if (!snap.exists()) return em('Pedido não encontrado.');
            const atual = { id: snap.id, ...snap.data() }, st = statusDe(atual);
            if (st === 'fornecido' || st === 'atendido') return em('Não é possível cancelar este pedido, pois o fornecimento já foi realizado.');
            if (st === 'cancelado') return em('Este pedido já foi cancelado.');
            const lote = writeBatch(db);
            lote.update(ref, { status: 'cancelado', statusAnterior: st, canceladoEm: serverTimestamp(), canceladoPorUid: perfil.uid, canceladoPorNome: perfil.nome });
            lote.set(doc(db, 'auditoriaPedidos', `${s.id}_cancelamento`), {
              tipo: 'cancelamento', solicitacaoId: s.id, setorId: atual.modalidadeId, setorNome: nomeSetor(atual.modalidadeId),
              dataRetirada: dataDe(atual), statusAnterior: st, statusNovo: 'cancelado',
              em: serverTimestamp(), porUid: perfil.uid, porNome: perfil.nome
            });
            await lote.commit();
            fecharModal();
            ctxSol.recarregar(`Pedido ${numeroPedido(s)} de ${nomeSetor(s.modalidadeId)} (${fmtData(dataDe(s))}) cancelado. O registro foi mantido e o cancelamento ficou no histórico. Nenhuma alteração no estoque.`);
          } catch (e) {
            try {
              const d2 = await getDoc(ref);
              if (d2.exists() && statusDe(d2.data()) === 'cancelado') { fecharModal(); return ctxSol.recarregar('Pedido cancelado.'); }
              if (d2.exists() && ['fornecido', 'atendido'].includes(statusDe(d2.data()))) return em('Não é possível cancelar este pedido, pois o fornecimento já foi realizado.');
            } catch (_) { /* sem conexão */ }
            em(e.code === 'permission-denied' ? 'Não foi possível cancelar: o pedido foi alterado ou você não tem permissão. Clique em Atualizar.' : msgErro(e));
          }
        });
      });

      // ---- Corrigir data efetiva (somente Administrador; pedido já fornecido) ----
      p.querySelectorAll('[data-corrigir-data]').forEach(b => b.onclick = () => {
        const s = dados.solicitacoes.find(x => x.id === b.dataset.corrigirData);
        const atualDE = dataEfetivaDe(s);
        const temVale = (dados.vales || []).some(v => v.data === atualDE && idsDoVale(v).split(',').includes(s.id));
        abrirModal(`<h3 class="modal-titulo">📅 Corrigir data efetiva do fornecimento</h3>
          <p class="small muted" style="margin-top:0">Somente Administrador. Não altera quantidades nem o estoque: muda apenas o dia da baixa e do Vale. Fica registrado na auditoria.</p>
          <dl class="resumo"><dt>Pedido</dt><dd>${esc(numeroPedido(s))} · ${esc(nomeSetor(s.modalidadeId))} · retirada ${esc(fmtData(dataDe(s)))}</dd>
            <dt>Data efetiva atual</dt><dd>${esc(fmtData(atualDE))}</dd><dt>Lançado</dt><dd>${fmtDataHora(s.fornecidoEm)} por ${esc(s.fornecidoPorNome || '—')}</dd></dl>
          <label>Nova data efetiva<input type="date" id="inpNovaDataEf" value="${esc(atualDE)}" max="${hojeISO()}"></label>
          <label>Motivo da correção (obrigatório)<input id="inpMotivoDataEf" maxlength="300" placeholder="Ex.: material entregue no dia anterior"></label>
          ${temVale ? `<div class="alerta-vale">O Vale de ${esc(fmtData(atualDE))} com este fornecimento já foi gerado: após a correção ele ficará marcado para gerar uma versão atualizada.</div>` : ''}
          <div class="erro" id="erroModal" style="margin-top:.6rem"></div>
          <div class="acoes modal-acoes"><button class="btn secundario" id="btnModalVoltar">Voltar</button><button class="btn primario" id="btnModalConfirmar">Salvar correção</button></div>`);
        $('btnModalVoltar').onclick = fecharModal;
        $('btnModalConfirmar').onclick = () => comBotao($('btnModalConfirmar'), async () => {
          const em = msg => { $('erroModal').textContent = msg; };
          const nova = $('inpNovaDataEf').value, motivo = $('inpMotivoDataEf').value.trim().slice(0, 300);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(nova || '')) return em('Informe a nova data efetiva.');
          if (nova > hojeISO()) return em('A data efetiva não pode ser futura.');
          if (nova === atualDE) return em('A nova data é igual à data efetiva atual.');
          if (motivo.length < 3) return em('Informe o motivo da correção.');
          const ref = doc(db, 'solicitacoes', s.id);
          try {
            const snap = await getDoc(ref);
            const atual = snap.data();
            if (statusDe(atual) !== 'fornecido') return em('Somente pedidos fornecidos têm data efetiva para corrigir.');
            const n = (atual.correcoesDataEfetiva || 0) + 1;
            const lote = writeBatch(db);
            lote.update(ref, { dataEfetiva: nova, correcoesDataEfetiva: n, dataEfetivaCorrigidaEm: serverTimestamp(), dataEfetivaCorrigidaPorUid: perfil.uid, dataEfetivaCorrigidaPorNome: perfil.nome });
            lote.set(doc(db, 'auditoriaPedidos', `${s.id}_data_${n}`), {
              tipo: 'correcao_data_efetiva', solicitacaoId: s.id, setorId: atual.modalidadeId, setorNome: nomeSetor(atual.modalidadeId),
              dataAnterior: dataEfetivaDe({ id: s.id, ...atual }), dataNova: nova, motivo,
              em: serverTimestamp(), porUid: perfil.uid, porNome: perfil.nome
            });
            await lote.commit();
            fecharModal();
            ctxSol.recarregar(`Data efetiva corrigida de ${fmtData(atualDE)} para ${fmtData(nova)}. Estoque e quantidades não foram alterados.`);
          } catch (e) { em(e.code === 'permission-denied' ? 'Não foi possível corrigir: o pedido foi alterado ou você não tem permissão. Clique em Atualizar.' : msgErro(e)); }
        });
      });

      // ---- Fornecido (tela de fornecimento; baixa no estoque, uma única vez) ----
      p.querySelectorAll('[data-fornecer]').forEach(b => b.onclick = () => {
        const s = dados.solicitacoes.find(x => x.id === b.dataset.fornecer);
        abrirFornecimento(s);
      });

      function abrirFornecimento(s) {
        $('secFornec')?.remove();
        const comBaixa = baixaNoFornecimento(s);
        const lista = itensDaSolicitacao(s);
        p.insertAdjacentHTML('afterbegin', `
        <section class="card fornecimento" id="secFornec">
          <h2>Fornecimento</h2>
          <dl class="resumo">
            <dt>Setor</dt><dd>${esc(nomeSetor(s.modalidadeId))}</dd>
            <dt>Data da retirada</dt><dd>${esc(fmtDataSemana(dataDe(s)))}</dd>
            <dt>Retirada</dt><dd>${esc(textoRetirada(s))}</dd>
            <dt>Responsável</dt><dd>${esc(s.usuarioNome || '—')}</dd>
            <dt>Quantidade aprovada</dt><dd>${fmtQtd(s.quantidade)}</dd>
          </dl>
          ${comBaixa ? `
          <p class="muted small">Confira cada item. Você pode <strong>manter ou reduzir</strong> a quantidade fornecida, mas não pode ultrapassar a quantidade aprovada pelo Administrador. A baixa no estoque considera a quantidade fornecida.</p>
          <div class="tabela-wrap"><table>
            <thead><tr><th>Item</th><th class="num">Aprovado</th><th class="num">Fornecido</th><th>Justificativa da redução (opcional)</th></tr></thead>
            <tbody>${lista.map(i => `<tr>
              <td><strong>${esc(i.nome)}</strong></td>
              <td class="num">${esc(qtdUn(i.quantidade, i.unidade))}</td>
              <td class="num"><input type="text" inputmode="decimal" data-forn="${i.id}" value="${editavel(i.quantidade)}" aria-label="Quantidade fornecida de ${esc(i.nome)}" style="max-width:110px;margin-left:auto"></td>
              <td><input data-just="${i.id}" maxlength="300" placeholder="Motivo da redução" aria-label="Justificativa para ${esc(i.nome)}"></td>
            </tr>`).join('')}</tbody></table></div>
          <h3 style="font-size:1rem;margin-top:1.1rem">Registro de Alterações na Quantidade</h3>
          <div id="previaRegistro"></div>` : `
          <p class="muted small">Esta solicitação é anterior ao fornecimento com ajuste de quantidade: o estoque já foi baixado na época e não será baixado novamente.</p>`}
          <div class="data-efetiva">
            <label>📅 Data efetiva do fornecimento/baixa<input type="date" id="inpDataEfetiva" value="${hojeISO()}" max="${hojeISO()}" ${menorDataEfetiva() ? `min="${menorDataEfetiva()}"` : ''}></label>
            <div class="small muted">Dia em que o material foi realmente entregue. Padrão: hoje. ${menorDataEfetiva() ? `Pode ser anterior a hoje (até ${plural(configForn.diasRetroativos, 'dia', 'dias')})` : 'Pode ser anterior a hoje'}, nunca futura.</div>
            <div id="avisoDataEfetiva"></div>
          </div>
          <div class="erro" id="erroFornec" style="margin-top:.8rem"></div>
          <div class="acoes">
            <button class="btn primario" id="btnConfirmarFornec">Confirmar fornecimento em ${esc(fmtData(hojeISO()))}</button>
            <button class="btn secundario" id="btnCancelarFornec">Cancelar</button>
          </div>
        </section>`);
        $('secFornec').scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        const erroF = msg => { $('erroFornec').textContent = msg; };
        $('btnCancelarFornec').onclick = () => $('secFornec').remove();

        // Lê os valores informados e monta o registro (somente itens reduzidos).
        function lerFornecimento() {
          const fornecidos = {}, alteracoes = {}, erros = [];
          for (const i of lista) {
            const f = paraNumero(document.querySelector(`[data-forn="${i.id}"]`).value);
            const just = document.querySelector(`[data-just="${i.id}"]`).value.trim().slice(0, 300);
            if (f == null || Number.isNaN(f) || f < 0) { erros.push(`${i.nome}: informe a quantidade fornecida (zero ou mais; ${DICA_DECIMAL}).`); continue; }
            if (maior(f, i.quantidade)) { erros.push(`${i.nome}: a quantidade fornecida (${qtdUn(f, i.unidade)}) não pode ser maior que a aprovada (${qtdUn(i.quantidade, i.unidade)}).`); continue; }
            fornecidos[i.id] = f;
            if (maior(i.quantidade, f))
              alteracoes[i.id] = { nome: i.nome, unidade: i.unidade, aprovada: i.quantidade, fornecida: f, diferenca: arred(i.quantidade - f), justificativa: just };
            else fornecidos[i.id] = i.quantidade; // igual ao aprovado (sem redução)
          }
          if (!erros.length && Object.values(fornecidos).every(f => !(f > EPS)))
            erros.push('Informe ao menos um item com quantidade fornecida maior que zero.');
          return { fornecidos, alteracoes, erros };
        }
        function atualizarPrevia() {
          const { alteracoes } = lerFornecimento();
          $('previaRegistro').innerHTML = tabelaRegistro(alteracoes, perfil.nome, 'no momento da confirmação');
        }
        if (comBaixa) {
          document.querySelectorAll('#secFornec [data-forn], #secFornec [data-just]').forEach(inp => inp.oninput = atualizarPrevia);
          atualizarPrevia();
        }
        // Data efetiva: validação e resumo das datas antes de confirmar.
        function lerDataEfetiva() {
          const v = $('inpDataEfetiva').value, hoje = hojeISO(), min = menorDataEfetiva();
          if (!/^\d{4}-\d{2}-\d{2}$/.test(v || '')) return { erro: 'Informe a data efetiva do fornecimento/baixa.' };
          if (v > hoje) return { erro: 'A data efetiva não pode ser futura.' };
          if (min && v < min) return { erro: `A data efetiva pode ser no máximo ${plural(configForn.diasRetroativos, 'dia', 'dias')} antes de hoje (a partir de ${fmtData(min)}). Para datas anteriores, procure o Administrador.` };
          return { data: v };
        }
        function atualizarDataEfetiva() {
          const r = lerDataEfetiva(), alvoAviso = $('avisoDataEfetiva');
          if (r.erro) { alvoAviso.innerHTML = `<div class="erro" style="margin:.5rem 0 0">${esc(r.erro)}</div>`; $('btnConfirmarFornec').textContent = 'Confirmar fornecimento'; return; }
          const retro = r.data !== hojeISO();
          alvoAviso.innerHTML = `${retro ? `<div class="aviso-retro">⚠ <strong>Lançamento retroativo.</strong> A baixa no estoque e o Vale de Gêneros serão do dia <strong>${esc(fmtData(r.data))}</strong>.</div>` : ''}
            <dl class="resumo-datas"><dt>Data efetiva (baixa e Vale)</dt><dd>${esc(fmtDataSemana(r.data))}</dd>
            <dt>Lançamento no sistema</dt><dd>hoje, ${esc(fmtData(hojeISO()))}, no momento da confirmação</dd>
            <dt>Data de retirada solicitada</dt><dd>${esc(fmtData(dataDe(s)))} (não muda)</dd></dl>`;
          $('btnConfirmarFornec').textContent = `Confirmar fornecimento em ${fmtData(r.data)}`;
        }
        $('inpDataEfetiva').oninput = $('inpDataEfetiva').onchange = atualizarDataEfetiva;
        atualizarDataEfetiva();

        $('btnConfirmarFornec').onclick = () => {
          const leitura = comBaixa ? lerFornecimento() : { fornecidos: {}, alteracoes: {}, erros: [] };
          if (leitura.erros.length) return erroF(leitura.erros.join('\n'));
          const de = lerDataEfetiva();
          if (de.erro) return erroF(de.erro);
          leitura.dataEfetiva = de.data;
          const linhas = lista.map(i => {
            const f = leitura.fornecidos[i.id];
            return `• ${i.nome}: fornecido ${qtdUn(f, i.unidade)}${maior(i.quantidade, f) ? ` (aprovado ${qtdUn(i.quantidade, i.unidade)}; redução de ${qtdUn(i.quantidade - f, i.unidade)})` : ''}`;
          }).join('\n');
          const texto = `Confirmar que este pedido foi FORNECIDO ao responsável?\n\n${resumoTexto(s)}\n` +
            `Data efetiva do fornecimento/baixa: ${fmtDataSemana(leitura.dataEfetiva)}${leitura.dataEfetiva !== hojeISO() ? ' (lançamento retroativo)' : ''}\n\n` +
            (comBaixa ? `Serão descontados do estoque:\n${linhas}\n\nEsta ação não pode ser desfeita.`
                      : 'O estoque já foi baixado anteriormente e não será baixado novamente.');
          if (!window.confirm(texto)) return;
          fornecer(s, leitura);
        };

        function fornecer(s, leitura) {
          const btn = $('btnConfirmarFornec');
          comBotao(btn, async () => {
            const solRef = doc(db, 'solicitacoes', s.id);
            try {
              // Confere o status atual no servidor (evita baixa duplicada após atualização da página).
              const atualSnap = await getDoc(solRef);
              const atual = { id: atualSnap.id, ...atualSnap.data() };
              if (statusDe(atual) === 'fornecido') return ctxSol.recarregar('Esta solicitação já estava marcada como Fornecido. Nenhuma nova baixa foi feita.');
              if (statusDe(atual) === 'cancelado') return erroF('Este pedido foi cancelado pelo Administrador e não pode ser fornecido.');
              if (statusDe(atual) !== 'recebido') return erroF('Esta solicitação precisa estar como "Pedido Recebido" antes de ser marcada como Fornecido.');

              const lote = writeBatch(db);
              const dadosFornec = {
                status: 'fornecido',
                fornecidoEm: serverTimestamp(),
                fornecidoPorUid: perfil.uid,
                fornecidoPorNome: perfil.nome,
                dataEfetiva: leitura.dataEfetiva
              };
              if (baixaNoFornecimento(atual)) {
                const itensAtuais = itensDaSolicitacao(atual);
                const snaps = await Promise.all(itensAtuais.map(i => getDoc(doc(db, 'itens', i.id))));
                const faltas = [];
                itensAtuais.forEach((i, k) => {
                  const f = leitura.fornecidos[i.id];
                  const it = snaps[k].exists() ? snaps[k].data() : null;
                  if (f == null || maior(f, i.quantidade)) faltas.push(`${i.nome}: quantidade fornecida inválida.`);
                  else if (!it) faltas.push(`${i.nome}: item não encontrado no cadastro.`);
                  else if (maior(f, it.saldo))
                    faltas.push(`${i.nome}: estoque insuficiente (necessário ${qtdUn(f, i.unidade)}; disponível ${qtdUn(Math.max(it.saldo, 0), it.unidade)}).`);
                });
                if (faltas.length) return erroF('Não foi possível marcar como Fornecido:\n' + faltas.join('\n') + '\nAjuste a quantidade fornecida ou registre uma entrada no estoque.');
                // A quantidade aprovada (campo "itens") não é alterada: o fornecido fica em campos próprios.
                dadosFornec.fornecidos = leitura.fornecidos;
                dadosFornec.alteracoes = leitura.alteracoes;
                itensAtuais.forEach(i => lote.update(doc(db, 'itens', i.id), {
                  saldo: increment(-leitura.fornecidos[i.id]),
                  saidas: increment(leitura.fornecidos[i.id]),
                  ultimaBaixa: s.id,
                  ultimaBaixaEm: serverTimestamp()
                }));
              }
              lote.update(solRef, dadosFornec);
              await lote.commit();
              const quando = leitura.dataEfetiva !== hojeISO() ? ` Data efetiva: ${fmtData(leitura.dataEfetiva)} (lançamento retroativo).` : '';
              ctxSol.recarregar((baixaNoFornecimento(atual)
                ? 'Solicitação marcada como Fornecido e baixa realizada no estoque pela quantidade fornecida.'
                : 'Solicitação marcada como Fornecido.') + quando);
            } catch (err) {
              // Se a gravação chegou ao servidor e só a resposta se perdeu, não repete.
              try {
                const depois = await getDoc(solRef);
                if (depois.exists() && depois.data().status === 'fornecido')
                  return ctxSol.recarregar('Solicitação marcada como Fornecido.');
              } catch (_) { /* sem acesso ou sem conexão */ }
              erroF(err.code === 'permission-denied'
                ? 'Não foi possível marcar como Fornecido: o estoque ou o status foi alterado. Clique em Atualizar e tente novamente.'
                : msgErro(err));
            }
          });
        }
      }
    },

    /* ---- Histórico de Exclusões (aberto pelo ícone) ---- */
    historico(p) {
      const f = filtroHistorico;
      const todos = exclusoesNorm().sort((a, b) => ms(b.excluidoEm) - ms(a.excluidoEm));
      const admins = [...new Set(todos.map(x => x.porNome).filter(Boolean))].sort();
      const diaDe = ts => { if (!ts || !ts.toMillis) return ''; const b = new Date(ts.toMillis() - FUSO_BRASILIA_MS); return isoData(b.getUTCFullYear(), b.getUTCMonth() + 1, b.getUTCDate()); };
      const vis = todos.filter(x => (!f.tipo || x.tipo === f.tipo) && (!f.admin || x.porNome === f.admin)
        && (!f.de || diaDe(x.excluidoEm) >= f.de) && (!f.ate || diaDe(x.excluidoEm) <= f.ate));
      const aud = (dados.auditoria || []).slice().sort((a, b) => ms(b.em) - ms(a.em));

      p.innerHTML = `
      <section class="card">
        <h2>🗂 Histórico de Exclusões</h2>
        <p class="muted small" style="margin-top:-.3rem">Registros de setores, usuários, itens e históricos excluídos. Ficam guardados no Firebase mesmo depois que o cadastro original deixa de existir.</p>
        <div class="grade filtros-hist">
          <label>Tipo de registro
            <select id="fhTipo"><option value="">Todos</option>
              ${Object.entries(TIPOS_EXCLUSAO).map(([k, t]) => `<option value="${k}" ${f.tipo === k ? 'selected' : ''}>${t}</option>`).join('')}
            </select></label>
          <label>De<input type="date" id="fhDe" value="${esc(f.de)}"></label>
          <label>Até<input type="date" id="fhAte" value="${esc(f.ate)}"></label>
          <label>Administrador
            <select id="fhAdmin"><option value="">Todos</option>
              ${admins.map(a => `<option ${f.admin === a ? 'selected' : ''}>${esc(a)}</option>`).join('')}
            </select></label>
        </div>
        <div class="acoes" style="margin:-.3rem 0 .8rem"><button class="btn secundario pequeno" id="fhLimpar">Limpar filtros</button></div>
        <div class="erro" id="erroHist"></div>
        ${vis.length ? `<div class="tabela-wrap"><table>
          <thead><tr><th style="width:2.2rem"><input type="checkbox" class="caixa" id="fhTodos" aria-label="Selecionar todos"></th>
            <th>Tipo</th><th>Nome e identificação</th><th>Data e horário</th><th>Administrador</th><th>Operação</th><th>Resultado</th></tr></thead>
          <tbody>${vis.map(x => `<tr class="${x.resultado === 'falha' ? 'linha-falha' : ''}">
            <td><input type="checkbox" class="caixa" data-sel-hist="${x.id}" aria-label="Selecionar registro"></td>
            <td><span class="status ativo">${TIPOS_EXCLUSAO[x.tipo] || esc(x.tipo)}</span></td>
            <td><strong>${esc(x.nome)}</strong>${x.identificacao ? `<div class="small muted">${esc(x.identificacao)}${x.setorId && x.tipo === 'responsavel' ? ' · setor ' + esc(nomeSetor(x.setorId)) : ''}</div>` : ''}
              ${x.detalhe ? `<div class="small muted">${esc(x.detalhe)}</div>` : ''}</td>
            <td>${fmtDataHora(x.excluidoEm)}</td>
            <td>${esc(x.porNome || '—')}</td>
            <td>${x.operacao === 'lote' ? 'Em lote' : 'Individual'}</td>
            <td>${x.resultado === 'falha' ? '<span class="status pendente">Com falha</span>' : '<span class="status atendido">Concluída</span>'}</td>
          </tr>`).join('')}</tbody></table></div>
          <div class="barra-lote" id="barraHist" hidden><span id="qtdHist"></span>
            <button class="btn perigo-cheio pequeno" id="btnExcluirHist">Excluir histórico</button></div>`
        : '<p class="muted">Nenhum registro de exclusão' + (todos.length ? ' com estes filtros' : '') + '.</p>'}
      </section>
      <section class="card">
        <h2>Registro administrativo de exclusões de histórico</h2>
        <p class="muted small" style="margin-top:-.3rem">Rastreabilidade: cada vez que um histórico é apagado, fica registrado aqui quem apagou, quando e o quê. Este registro não pode ser apagado.</p>
        ${aud.length ? `<div class="tabela-wrap"><table>
          <thead><tr><th>Data e horário</th><th>Administrador</th><th>Histórico</th><th class="num">Registros</th><th>Descrição</th></tr></thead>
          <tbody>${aud.map(a => `<tr><td>${fmtDataHora(a.em)}</td><td>${esc(a.porNome || '—')}</td><td>${esc(a.nomeHistorico || a.colecao)}</td>
            <td class="num">${a.quantidade}</td><td class="small">${esc(a.descricao)}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="muted">Nenhum histórico foi apagado até agora.</p>'}
      </section>`;

      const refazer = () => PAINEIS.historico(p);
      $('fhTipo').onchange = () => { f.tipo = $('fhTipo').value; refazer(); };
      $('fhAdmin').onchange = () => { f.admin = $('fhAdmin').value; refazer(); };
      $('fhDe').onchange = () => { f.de = $('fhDe').value; refazer(); };
      $('fhAte').onchange = () => { f.ate = $('fhAte').value; refazer(); };
      $('fhLimpar').onclick = () => { Object.assign(f, { tipo: '', de: '', ate: '', admin: '' }); refazer(); };
      if (!vis.length) return;
      const marcados = () => [...p.querySelectorAll('[data-sel-hist]:checked')].map(c => c.dataset.selHist);
      const barra = () => { const n = marcados().length; $('barraHist').hidden = !n; $('qtdHist').textContent = plural(n, 'registro selecionado', 'registros selecionados'); };
      p.querySelectorAll('[data-sel-hist]').forEach(c => c.onchange = barra);
      $('fhTodos').onchange = () => { p.querySelectorAll('[data-sel-hist]').forEach(c => { c.checked = $('fhTodos').checked; }); barra(); };
      $('btnExcluirHist').onclick = () => confirmarExclusaoHistorico(p, {
        colecao: 'exclusoes', nomeHistorico: 'Histórico de Exclusões', aba: 'historico',
        registros: marcados().map(id => { const x = vis.find(y => y.id === id);
          return { id, descricao: `${TIPOS_EXCLUSAO[x.tipo] || x.tipo} · ${x.nome}${x.identificacao ? ' (' + x.identificacao + ')' : ''} · ${fmtDataHora(x.excluidoEm)} · por ${x.porNome || '—'}` }; })
      });
    },

    /* ---- Itens e estoque ---- */
    itens(p, editId) {
      const ed = editId ? item(editId) : null;
      const temMovimento = ed && (ed.entradas > 0 || ed.saidas > 0);
      const l = itensOrdenados();

      // Movimentações: estoque inicial e entradas (registradas pelo Administrador)
      // e saídas (registradas em cada solicitação).
      const movs = [
        ...dados.movimentos.map(m => ({
          id: m.id, quando: m.criadoEm, itemNome: m.itemNome, tipo: m.tipo === 'inicial' ? 'Estoque inicial' : 'Entrada',
          quantidade: m.quantidade, unidade: unidadeDoItem(m.itemId), origem: m.porNome || '—', saida: false
        })),
        ...dados.solicitacoes.filter(estoqueBaixado).flatMap(s => itensDaSolicitacao(s).map(i => ({
          quando: dataDaBaixa(s), efetiva: baixaNoFornecimento(s) ? dataEfetivaDe(s) : '', itemNome: i.nome, tipo: 'Saída', quantidade: qtdFornecida(s, i), unidade: i.unidade,
          origem: `Fornecido · ${nomeSetor(s.modalidadeId)}${s.fornecidoPorNome ? ' · por ' + s.fornecidoPorNome : ''}` +
            (Math.abs(qtdFornecida(s, i) - i.quantidade) > EPS ? ` · aprovado ${qtdUn(i.quantidade, i.unidade)}, reduzido em ${qtdUn(i.quantidade - qtdFornecida(s, i), i.unidade)}` : ''),
          saida: true
        })).filter(m => m.quantidade > EPS))
      ].sort((a, b) => ms(b.quando) - ms(a.quando));

      p.innerHTML = `
      <section class="card">
        <h2>${ed ? 'Editar item' : 'Cadastrar item'}</h2>
        <form id="fItem" novalidate>
          <div class="grade">
            <label>Nome do item<input name="nome" value="${esc(ed?.nome)}"></label>
            <label>Unidade de medida<input name="unidade" list="listaUnidades" value="${esc(ed?.unidade)}" placeholder="un, pct, kg…"></label>
            <label>Estoque inicial<input type="text" inputmode="decimal" placeholder="ex.: 50 ou 12,5" name="inicial" value="${editavel(ed?.estoqueInicial)}" ${temMovimento ? 'readonly' : ''}></label>
          </div>
          <datalist id="listaUnidades">${UNIDADES.map(u => `<option value="${u}">`).join('')}</datalist>
          <p class="muted small" style="margin-top:-.4rem">Aceita números inteiros ou decimais (até 3 casas, ex.: 12,5). Em cada solicitação, o item é descontado pela quantidade efetivamente fornecida.${temMovimento ? ' Este item já tem movimentações; para aumentar o estoque, registre uma entrada.' : ''}</p>
          <div class="erro" id="erroItem"></div>
          <div class="acoes">${botaoSalvar(ed, 'btnItem')}${botaoCancelar(ed)}</div>
        </form>
      </section>

      ${l.length ? `
      <section class="card">
        <h2>Registrar entrada no estoque</h2>
        <form id="fEntrada" novalidate>
          <div class="grade">
            <label>Item
              <select name="item">
                <option value="">Selecione</option>
                ${l.map(i => `<option value="${i.id}">${esc(i.nome)} (saldo: ${esc(qtdUn(i.saldo, i.unidade))})</option>`).join('')}
              </select>
            </label>
            <label>Quantidade de entrada<input type="text" inputmode="decimal" placeholder="ex.: 10 ou 2,5" name="qtd"></label>
          </div>
          <div class="erro" id="erroEntrada"></div>
          <button class="btn primario" type="submit" id="btnEntrada">Registrar entrada</button>
        </form>
      </section>` : ''}

      <section class="card">
        <h2>Itens cadastrados e estoque atual</h2>
        <div class="erro" id="erroLista"></div>
        ${l.length ? `<div class="tabela-wrap"><table>
          <thead><tr><th>Item</th><th>Unidade</th><th class="num">Estoque inicial</th><th class="num">Entradas</th><th class="num">Saídas</th><th class="num">Saldo</th><th>Situação</th><th></th></tr></thead>
          <tbody>${l.map(i => `<tr class="${i.ativo ? '' : 'linha-inativa'}">
            <td><strong>${esc(i.nome)}</strong></td><td>${esc(i.unidade)}</td>
            <td class="num">${fmtQtd(i.estoqueInicial)}</td>
            <td class="num">${fmtQtd(i.entradas)}</td>
            <td class="num">${fmtQtd(i.saidas)}</td>
            <td class="num"><strong>${fmtQtd(i.saldo)}</strong></td>
            <td>${i.ativo ? '<span class="status ativo">Ativo</span>' : '<span class="status inativo">Inativo</span>'}</td>
            <td class="num" style="white-space:nowrap">
              <button class="btn secundario pequeno" data-edit="${i.id}">Editar</button>
              <button class="btn secundario pequeno" data-ativo="${i.id}">${i.ativo ? 'Desativar' : 'Ativar'}</button>
              ${botaoExcluir(i.id, 'data-excluir-item')}
            </td>
          </tr>`).join('')}</tbody></table></div>` : '<p class="muted">Nenhum item cadastrado.</p>'}
      </section>

      <section class="card">
        <h2>Movimentações de estoque</h2>
        <p class="muted small" style="margin-top:-.3rem">Marque as entradas e estoques iniciais que deseja apagar do histórico. As saídas fazem parte das solicitações fornecidas e são apagadas junto com elas, na aba Solicitações. Apagar o histórico não altera o saldo dos itens.</p>
        <div class="erro" id="erroMov"></div>
        ${movs.length ? `<div class="tabela-wrap"><table>
          <thead><tr><th style="width:2.2rem"></th><th>Data</th><th>Item</th><th>Tipo</th><th class="num">Quantidade</th><th>Origem</th></tr></thead>
          <tbody>${movs.map(m => `<tr>
            <td>${m.id ? `<input type="checkbox" class="caixa" data-sel-mov="${m.id}" aria-label="Selecionar movimentação">` : ''}</td>
            <td>${m.efetiva ? `${esc(fmtData(m.efetiva))}<div class="small muted">efetiva · lançado ${fmtDataHora(m.quando)}</div>` : fmtDataHora(m.quando)}</td><td>${esc(m.itemNome)}</td><td>${m.tipo}</td>
            <td class="num">${m.saida ? '−' : '+'}${esc(qtdUn(m.quantidade, m.unidade))}</td><td>${esc(m.origem)}</td>
          </tr>`).join('')}</tbody></table></div>
          <div class="acoes" style="margin-top:.6rem"><button class="btn perigo pequeno" id="btnExcluirMov" hidden>Excluir histórico</button></div>` : '<p class="muted">Nenhuma movimentação registrada.</p>'}
      </section>`;

      p.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => PAINEIS.itens(p, b.dataset.edit));
      p.querySelectorAll('[data-excluir-item]').forEach(b => b.onclick = () => confirmarExclusaoItem(p, item(b.dataset.excluirItem)));
      const movsMarcadas = () => [...p.querySelectorAll('[data-sel-mov]:checked')].map(c => c.dataset.selMov);
      p.querySelectorAll('[data-sel-mov]').forEach(c => c.onchange = () => { $('btnExcluirMov').hidden = !movsMarcadas().length; });
      if ($('btnExcluirMov')) $('btnExcluirMov').onclick = () => confirmarExclusaoHistorico(p, {
        colecao: 'movimentos', nomeHistorico: 'Movimentações de estoque', aba: 'itens',
        registros: movsMarcadas().map(id => { const m = dados.movimentos.find(x => x.id === id);
          return { id, descricao: `${fmtDataHora(m.criadoEm)} · ${m.itemNome} · ${m.tipo === 'inicial' ? 'Estoque inicial' : 'Entrada'} +${qtdUn(m.quantidade, unidadeDoItem(m.itemId))}` }; })
      });
      if (ed) $('btnCancelar').onclick = () => PAINEIS.itens(p);

      p.querySelectorAll('[data-ativo]').forEach(b => b.onclick = () => comBotao(b, async () => {
        const i = item(b.dataset.ativo);
        try {
          await updateDoc(doc(db, 'itens', i.id), { ativo: !i.ativo });
          salvo('itens', `Item ${i.nome} ${i.ativo ? 'desativado' : 'ativado'}.`);
        } catch (err) { $('erroLista').textContent = msgErro(err); }
      }));

      $('fItem').onsubmit = e => {
        e.preventDefault();
        const f = new FormData(e.target);
        const erro = msg => { $('erroItem').textContent = msg; };
        const nome = String(f.get('nome')).trim();
        const unidade = String(f.get('unidade')).trim();
        const inicial = paraNumero(f.get('inicial'));
        if (!nome) return erro('Informe o nome do item.');
        if (dados.itens.some(i => i.nome.toLowerCase() === nome.toLowerCase() && i.id !== ed?.id)) return erro('Já existe um item com este nome.');
        if (!unidade) return erro('Informe a unidade de medida.');
        if (inicial == null || Number.isNaN(inicial) || inicial < 0) return erro(`Informe o estoque inicial (zero ou mais; ${DICA_DECIMAL}; até 3 casas decimais).`);

        comBotao($('btnItem'), async () => {
          try {
            if (ed) {
              const alt = { nome, unidade };
              if (!temMovimento && inicial !== ed.estoqueInicial) { alt.estoqueInicial = inicial; alt.saldo = inicial; }
              await updateDoc(doc(db, 'itens', ed.id), alt);
              return salvo('itens', 'Item atualizado.');
            }
            const ref = doc(collection(db, 'itens'));
            const lote = writeBatch(db);
            lote.set(ref, {
              nome, unidade, ativo: true,
              estoqueInicial: inicial, entradas: 0, saidas: 0, saldo: inicial, ultimaBaixa: ''
            });
            lote.set(doc(collection(db, 'movimentos')), {
              itemId: ref.id, itemNome: nome, tipo: 'inicial', quantidade: inicial,
              criadoEm: serverTimestamp(), porUid: perfil.uid, porNome: perfil.nome
            });
            await lote.commit();
            salvo('itens', 'Item cadastrado.');
          } catch (err) { erro(msgErro(err)); }
        });
      };

      if (l.length) $('fEntrada').onsubmit = e => {
        e.preventDefault();
        const f = new FormData(e.target);
        const erro = msg => { $('erroEntrada').textContent = msg; };
        const i = item(String(f.get('item')));
        const q = paraNumero(f.get('qtd'));
        if (!i) return erro('Selecione o item.');
        if (q == null || Number.isNaN(q) || !(q > EPS)) return erro(`Informe uma quantidade de entrada válida, maior que zero (${DICA_DECIMAL}; até 3 casas decimais).`);
        comBotao($('btnEntrada'), async () => {
          try {
            const lote = writeBatch(db);
            lote.update(doc(db, 'itens', i.id), { entradas: increment(q), saldo: increment(q) });
            lote.set(doc(collection(db, 'movimentos')), {
              itemId: i.id, itemNome: i.nome, tipo: 'entrada', quantidade: q,
              criadoEm: serverTimestamp(), porUid: perfil.uid, porNome: perfil.nome
            });
            await lote.commit();
            salvo('itens', `Entrada de ${qtdUn(q, i.unidade)} registrada para ${i.nome}.`);
          } catch (err) { erro(msgErro(err)); }
        });
      };
    },

    /* ---- Setores e limites (coleção "modalidades" no banco) ---- */
    modalidades(p, abrirNovo) {
      const respDe = id => dados.usuarios.find(u => u.perfil === 'responsavel' && u.modalidadeId === id);
      const responsaveis = dados.usuarios.filter(u => u.perfil === 'responsavel').sort((a, b) => a.nome.localeCompare(b.nome));
      const total = dados.modalidades.length;
      const cadastro = m => m.criadoEm ? `<div class="small muted setor-criado">Cadastrado em ${fmtDataHora(m.criadoEm)}${m.criadoPorNome ? ' por ' + esc(m.criadoPorNome) : ''}</div>` : '';
      p.innerHTML = `
        <section class="card form-setor" id="cardNovoSetor" hidden>
          <h2>Cadastrar novo setor</h2>
          <p class="muted small" style="margin-top:-.3rem">O novo setor passa a aparecer automaticamente em todo o sistema: solicitações, calendário, limites, responsáveis, históricos e Vales de Gêneros.</p>
          <form id="fNovoSetor" novalidate>
            <fieldset><legend>Dados do setor</legend>
              <div class="grade grade-3">
                <label>Nome do setor <span class="obrig">*</span><input name="nome" maxlength="${NOME_SETOR_MAX}" autocomplete="off" placeholder="Ex.: CN-50"><span class="dica">Não pode repetir o nome de um setor já cadastrado (maiúsculas, minúsculas e espaços extras são desconsiderados).</span></label>
                <label>Limite de quantidade por dia<input name="limite" type="text" inputmode="decimal" placeholder="Não definido"><span class="dica">Máximo de cada item por data (aceita decimais).</span></label>
                <label>Limite de pedidos por dia<input name="limiteDiario" type="number" min="1" step="1" inputmode="numeric" value="1"><span class="dica">Padrão: 1.</span></label>
              </div>
            </fieldset>
            <fieldset><legend>Responsável pelo setor</legend>
              <div class="opcoes-resp" role="radiogroup" aria-label="Responsável pelo setor">
                <label class="marcada"><input type="radio" name="modoResp" value="depois" checked> Definir depois</label>
                <label><input type="radio" name="modoResp" value="vincular"> Vincular responsável já cadastrado</label>
                <label><input type="radio" name="modoResp" value="novo"> Cadastrar novo responsável</label>
              </div>
              <div id="respVincular" hidden>
                <div class="grade"><label>Responsável já cadastrado
                  <select name="respExistente"><option value="">Selecione</option>
                    ${responsaveis.map(u => { const m = modalidade(u.modalidadeId); return `<option value="${u.id}">${esc(u.nome)} — ${m ? 'atualmente em ' + esc(m.nome) + ' (será transferido)' : 'sem setor'}</option>`; }).join('')}
                  </select><span class="dica">Um setor tem um único responsável. Ao transferir, o setor anterior fica sem responsável até um novo ser vinculado.</span></label></div>
              </div>
              <div id="respNovo" hidden>
                <div class="grade">
                  <label>Nome<input name="respNome" autocomplete="off"></label>
                  <label>Usuário/e-mail (login)<input type="email" name="respEmail" autocomplete="off"></label>
                  <label>Senha inicial<input type="password" name="respSenha" autocomplete="new-password" placeholder="Mínimo de 6 caracteres"></label>
                  <label>Confirmação de senha<input type="password" name="respSenha2" autocomplete="new-password"></label>
                </div>
                <p class="muted small" style="margin-top:-.4rem">O login é criado pelo mesmo processo já usado em "Responsáveis" (Firebase Authentication). A senha não fica gravada no sistema.</p>
              </div>
            </fieldset>
            <div class="erro" id="erroNovoSetor"></div>
            <div class="acoes">
              <button class="btn primario" type="submit" id="btnSalvarSetor">Cadastrar setor</button>
              <button class="btn secundario" type="button" id="btnCancelarSetor">Cancelar</button>
            </div>
          </form>
        </section>
        <section class="card">
        <h2>Setores e limites</h2>
        <div class="setor-topo">
          <span class="contagem" id="contSetores">${plural(total, 'setor cadastrado', 'setores cadastrados')}</span>
          <input class="setor-busca" id="buscaSetor" type="search" placeholder="🔎 Buscar setor ou responsável" aria-label="Buscar setor ou responsável">
          <button type="button" class="btn primario btn-novo-setor" id="btnNovoSetor">+ NOVO SETOR</button>
        </div>
        <p class="muted small" style="margin-top:-.3rem"><strong>Limite de quantidade por dia</strong>: quantidade máxima <strong>de cada item</strong> que o setor pode pedir na mesma data, somando os pedidos do dia (ex.: 20 → até 20 L de água, 20 kg de café...; aceita decimais). Também é o máximo de cada item numa solicitação feita pelo Administrador, que não conta nos limites diários.
          <strong>Limite de pedidos por dia</strong>: quantas solicitações o setor pode registrar na mesma data (padrão: 1). Os dois limites valem ao mesmo tempo e a contagem recomeça a cada data.</p>
        ${total ? '' : '<p class="aviso">Nenhum setor cadastrado. Use "+ NOVO SETOR" para cadastrar o primeiro.</p>'}
        <form id="fMod" novalidate ${total ? '' : 'hidden'}>
          <div class="tabela-wrap"><table>
            <thead><tr><th>#</th><th>Setor</th><th>Limite de quantidade por dia</th><th>Limite de pedidos por dia</th><th>Responsável</th><th></th></tr></thead>
            <tbody>${dados.modalidades.map((m, i) => {
              const resp = respDe(m.id);
              const busca = normBusca(m.nome + ' ' + (resp ? resp.nome : ''));
              return `<tr data-busca="${esc(busca)}" class="${m.id === setorRecemCriado ? 'setor-novo' : ''}">
                <td>${i + 1}</td>
                <td><input name="nome_${m.id}" value="${esc(m.nome)}" maxlength="${NOME_SETOR_MAX}" aria-label="Nome do setor">${m.id === setorRecemCriado ? '<span class="selo-novo">NOVO</span>' : ''}${cadastro(m)}</td>
                <td><input type="text" inputmode="decimal" name="lim_${m.id}" value="${editavel(m.limite)}" placeholder="Não definido"></td>
                <td><input type="number" min="1" step="1" inputmode="numeric" name="dia_${m.id}" value="${limiteDia(m)}" aria-label="Limite de pedidos por dia de ${esc(m.nome)}"></td>
                <td>${resp ? esc(resp.nome) : '<span class="muted">—</span>'}</td>
                <td class="num"><button type="button" class="btn perigo pequeno" data-excluir-setor="${m.id}">Excluir</button></td>
              </tr>`;
            }).join('')}</tbody></table></div>
          <p class="muted small" id="semResultadoSetor" hidden>Nenhum setor encontrado para a busca.</p>
          <div class="erro" id="erroMod" style="margin-top:.8rem"></div>
          <button class="btn primario" type="submit" id="btnMod">Salvar alterações</button>
        </form></section>`;
      setorRecemCriado = null;
      p.querySelectorAll('[data-excluir-setor]').forEach(b => b.onclick = () => confirmarExclusaoSetor(p, modalidade(b.dataset.excluirSetor)));

      // Busca (sem acentos) por setor ou responsável
      $('buscaSetor').oninput = () => {
        const q = normBusca($('buscaSetor').value.trim());
        let vis = 0;
        p.querySelectorAll('#fMod tbody tr').forEach(tr => { const ok = !q || tr.dataset.busca.includes(q); tr.hidden = !ok; if (ok) vis++; });
        $('semResultadoSetor').hidden = vis > 0 || !total;
        $('contSetores').textContent = q ? `${vis} de ${plural(total, 'setor cadastrado', 'setores cadastrados')}` : plural(total, 'setor cadastrado', 'setores cadastrados');
      };

      // ---- Cadastro de novo setor ----
      const fN = $('fNovoSetor');
      const cN = n => fN.querySelector(`[name="${n}"]`);
      const erroN = msg => { $('erroNovoSetor').textContent = msg; if (msg) $('erroNovoSetor').scrollIntoView({ block: 'nearest' }); };
      const abrir = () => { $('cardNovoSetor').hidden = false; $('btnNovoSetor').disabled = true; cN('nome').focus(); $('cardNovoSetor').scrollIntoView({ block: 'start' }); };
      $('btnNovoSetor').onclick = abrir;
      $('btnCancelarSetor').onclick = () => PAINEIS.modalidades(p);
      const modo = () => fN.querySelector('[name=modoResp]:checked').value;
      fN.querySelectorAll('[name=modoResp]').forEach(r => r.onchange = () => {
        fN.querySelectorAll('.opcoes-resp label').forEach(l => l.classList.toggle('marcada', l.querySelector('input').checked));
        $('respVincular').hidden = modo() !== 'vincular';
        $('respNovo').hidden = modo() !== 'novo';
        erroN('');
      });
      cN('nome').oninput = () => { cN('nome').classList.remove('invalido'); erroN(''); };
      if (abrirNovo) abrir();

      fN.onsubmit = e => {
        e.preventDefault();
        const nome = limparNomeSetor(cN('nome').value);
        const limite = paraNumero(cN('limite').value);
        const limiteDiario = paraInteiro(cN('limiteDiario').value);
        const falha = (msg, campo) => { erroN(msg); if (campo) { campo.classList.add('invalido'); campo.focus(); } };
        const eNome = erroNomeSetor(nome);
        if (eNome) return falha(eNome, cN('nome'));
        if (Number.isNaN(limite)) return falha(`Limite de quantidade por dia inválido (${DICA_DECIMAL}; até 3 casas decimais).`, cN('limite'));
        if (limiteDiario == null || Number.isNaN(limiteDiario) || limiteDiario < 1) return falha('Limite de pedidos por dia inválido (número inteiro, 1 ou mais).', cN('limiteDiario'));
        const m = modo();
        let vinc = null, novoResp = null;
        if (m === 'vincular') {
          vinc = dados.usuarios.find(u => u.id === cN('respExistente').value);
          if (!vinc) return falha('Selecione o responsável já cadastrado.', cN('respExistente'));
        }
        if (m === 'novo') {
          novoResp = { nome: String(cN('respNome').value).trim(), email: String(cN('respEmail').value).trim(), senha: String(cN('respSenha').value), senha2: String(cN('respSenha2').value) };
          if (!novoResp.nome) return falha('Informe o nome do responsável.', cN('respNome'));
          if (!/^\S+@\S+\.\S+$/.test(novoResp.email)) return falha('Informe um e-mail válido para o login do responsável.', cN('respEmail'));
          if (dados.usuarios.some(u => (u.email || '').toLowerCase() === novoResp.email.toLowerCase())) return falha('Este e-mail já está cadastrado no sistema.', cN('respEmail'));
          if (novoResp.senha.length < 6) return falha('A senha inicial deve ter pelo menos 6 caracteres.', cN('respSenha'));
          if (novoResp.senha !== novoResp.senha2) return falha('A confirmação de senha não confere.', cN('respSenha2'));
        }
        comBotao($('btnSalvarSetor'), async () => {
          const id = doc(collection(db, 'modalidades')).id;
          const ordem = dados.modalidades.reduce((mx, x) => Math.max(mx, Number.isInteger(x.ordem) ? x.ordem : 0), 0) + 1;
          let uid = null;
          try {
            // 1) login do novo responsável (mesmo processo da aba "Responsáveis")
            if (novoResp) uid = await criarAcesso(novoResp.email, novoResp.senha);
            // 2) setor + reserva do nome + vínculo do responsável, tudo de uma vez
            const b = writeBatch(db);
            b.set(doc(db, 'modalidades', id), { nome, limite, limiteDiario, ordem, criadoEm: serverTimestamp(), criadoPorUid: perfil.uid, criadoPorNome: perfil.nome });
            b.set(doc(db, 'setoresNomes', chaveSetor(nome)), { modalidadeId: id });
            if (vinc) b.update(doc(db, 'usuarios', vinc.id), { modalidadeId: id });
            if (uid) b.set(doc(db, 'usuarios', uid), { nome: novoResp.nome, email: novoResp.email, perfil: 'responsavel', modalidadeId: id });
            await b.commit();
          } catch (err) {
            const dup = err && err.code === 'permission-denied' ? ' Verifique se já existe um setor com este nome (clique em "Atualizar").' : '';
            return erroN((uid ? `O login ${novoResp.email} foi criado, mas o setor não foi cadastrado (${msgErro(err)}).${dup} Remova esse login em Firebase → Authentication → Usuários antes de tentar de novo.` : `Não foi possível cadastrar o setor: ${msgErro(err)}${dup}`));
          }
          setorRecemCriado = id;
          const resp = vinc ? ` Responsável: ${vinc.nome}${vinc.modalidadeId && modalidade(vinc.modalidadeId) ? ` (transferido de ${modalidade(vinc.modalidadeId).nome})` : ''}.`
            : novoResp ? ` Responsável: ${novoResp.nome} (login ${novoResp.email}).` : ' Responsável: a definir (aba "Responsáveis").';
          salvo('modalidades', `✅ Setor ${nome} cadastrado com sucesso.${resp} O setor já está disponível em solicitações, calendário, limites e Vales de Gêneros.`);
        });
      };

      // ---- Edição dos setores existentes ----
      $('fMod').onsubmit = e => {
        e.preventDefault();
        const f = new FormData(e.target);
        const erro = msg => { $('erroMod').textContent = msg; };
        const novos = [];
        for (const m of dados.modalidades) {
          const nome = limparNomeSetor(f.get('nome_' + m.id));
          const limite = paraNumero(f.get('lim_' + m.id));
          const limiteDiario = paraInteiro(f.get('dia_' + m.id));
          if (!nome) return erro('Todos os setores precisam de um nome.');
          if (nome.length > NOME_SETOR_MAX) return erro(`O nome do setor pode ter no máximo ${NOME_SETOR_MAX} caracteres ("${nome.slice(0, 20)}…").`);
          if (Number.isNaN(limite)) return erro(`Limite de quantidade por dia inválido para "${nome}" (${DICA_DECIMAL}; até 3 casas decimais).`);
          if (limiteDiario == null || Number.isNaN(limiteDiario) || limiteDiario < 1) return erro(`Limite de pedidos por dia inválido para "${nome}" (número inteiro, 1 ou mais).`);
          novos.push({ m, nome, limite, limiteDiario });
        }
        const chaves = novos.map(n => chaveSetor(n.nome));
        const rep = novos.find((n, i) => chaves.indexOf(chaves[i]) !== i);
        if (rep) return erro(`Existem setores com nomes repetidos: "${rep.nome}".`);
        const alterados = novos.filter(n => n.nome !== n.m.nome || n.limite !== (n.m.limite ?? null) || n.limiteDiario !== limiteDia(n.m) || n.m.limiteDiario == null);
        if (!alterados.length) return erro('Nenhuma alteração para salvar.');
        for (const n of alterados) {
          if (n.nome === n.m.nome) continue;
          if (/^\.\.?$/.test(chaveSetor(n.nome)) || /^__.*__$/.test(chaveSetor(n.nome))) return erro(`Nome de setor inválido: "${n.nome}".`);
        }
        comBotao($('btnMod'), async () => {
          try {
            const b = writeBatch(db);
            alterados.forEach(n => {
              b.update(doc(db, 'modalidades', n.m.id), { nome: n.nome, limite: n.limite, limiteDiario: n.limiteDiario });
              // renomeado: reserva o novo nome e libera o anterior
              const cNova = chaveSetor(n.nome), cAntiga = chaveSetor(n.m.nome);
              if (cNova !== cAntiga) {
                b.set(doc(db, 'setoresNomes', cNova), { modalidadeId: n.m.id });
                dadosReservas.filter(r => r.modalidadeId === n.m.id && r.id !== cNova).forEach(r => b.delete(doc(db, 'setoresNomes', r.id)));
              }
            });
            await b.commit();
            salvo('modalidades', 'Setores atualizados.');
          } catch (err) { erro(msgErro(err) + (err && err.code === 'permission-denied' ? ' Verifique se o novo nome já pertence a outro setor (clique em "Atualizar").' : '')); }
        });
      };
    },

    /* ---- Gerenciar Permissões (permissões individuais dos Responsáveis) ---- */
    permissoes(p, selecionadoId, msgErro0) {
      const PERFIS = { admin: 'Administrador', responsavel: 'Responsável', paioleiro: 'Paioleiro', catanheiro: 'Paioleiro' };
      const usuarios = dados.usuarios.slice().sort((a, b) => (a.perfil === 'responsavel' ? 0 : 1) - (b.perfil === 'responsavel' ? 0 : 1) || ordemNatural(a.nome || '', b.nome || ''));
      const setorDe = u => u.perfil === 'responsavel' ? nomeSetor(u.modalidadeId) : '—';
      const sel = usuarios.find(u => u.id === selecionadoId && u.perfil === 'responsavel');
      const atuais = sel ? permissoesDe(sel) : null;
      const historico = sel ? (dados.auditoriaPermissoes || []).filter(a => a.usuarioId === sel.id).sort((a, b) => ms(b.em) - ms(a.em)) : [];
      const titulo = id => (PERMISSOES.find(x => x.id === id) || { titulo: id }).titulo;
      const juntar = l => l.map(id => `“${titulo(id)}”`).join(' e ');
      p.innerHTML = `
        ${sel ? `<section class="card perm-editor" id="cardPerm">
          <h2>🔐 Permissões do usuário</h2>
          <div class="perm-quem"><span class="nome">${esc(sel.nome)}</span><span class="setor">Setor ${esc(setorDe(sel))}</span><span class="muted small">${PERFIS[sel.perfil]}</span></div>
          <form id="fPerm" novalidate>
            <div class="perm-lista">${PERMISSOES.map(x => `<label class="perm-op ${atuais[x.id] ? 'ativa' : ''}" data-perm-op="${x.id}">
              <input type="checkbox" name="${x.id}" ${atuais[x.id] ? 'checked' : ''}>
              <span><span class="tit">${esc(x.titulo)} <span class="selo-ativa" ${atuais[x.id] ? '' : 'hidden'}>ATIVA</span><span class="selo-alterada" hidden>ALTERADA — NÃO SALVA</span></span>
              <span class="desc">${esc(x.descricao)}</span></span></label>`).join('')}</div>
            <p class="muted small">As permissões são independentes: qualquer combinação pode ser marcada. Valem só para este usuário e ficam ativas até um Administrador alterá-las.${sel.permissoesAtualizadasEm ? ` Última alteração: ${fmtDataHora(sel.permissoesAtualizadasEm)} por ${esc(sel.permissoesAtualizadasPorNome || '—')}.` : ''}</p>
            <div class="erro" id="erroPerm">${esc(msgErro0 || '')}</div>
            <div class="acoes"><button class="btn primario" type="submit" id="btnSalvarPerm">SALVAR PERMISSÕES</button><button class="btn secundario" type="button" id="btnCancelarPerm">CANCELAR</button></div>
          </form>
          <div class="perm-hist small"><strong>Histórico de alterações</strong>
            ${historico.length ? `<ul>${historico.map(a => `<li>${fmtDataHora(a.em)} — <strong>${esc(a.porNome || '—')}</strong> ${[
              (a.concedidas || []).length ? 'concedeu ' + esc(juntar(a.concedidas)) : '',
              (a.retiradas || []).length ? 'retirou ' + esc(juntar(a.retiradas)) : ''].filter(Boolean).join('; ')}.</li>`).join('')}</ul>`
              : '<p class="muted">Nenhuma alteração registrada.</p>'}
          </div>
        </section>` : ''}
        <section class="card">
          <h2>Gerenciar Permissões</h2>
          <p class="muted small" style="margin-top:-.3rem">Permissões adicionais por usuário, sem criar novos perfis. As permissões valem para as solicitações dos <strong>Responsáveis</strong>. Escolha um usuário para configurar.</p>
          <div class="perm-topo">
            <span class="contagem" id="contPerm">${plural(usuarios.length, 'usuário cadastrado', 'usuários cadastrados')}</span>
            <input class="perm-busca" id="buscaPerm" type="search" placeholder="🔎 Buscar por nome ou setor" aria-label="Buscar usuário por nome ou setor">
          </div>
          ${usuarios.length ? `<div class="tabela-wrap"><table>
            <thead><tr><th>Usuário</th><th>Perfil</th><th>Setor</th><th>Permissões ativas</th><th></th></tr></thead>
            <tbody>${usuarios.map(u => {
              const resp = u.perfil === 'responsavel', ativas = resp ? PERMISSOES.filter(x => permissoesDe(u)[x.id]) : [];
              return `<tr data-busca="${esc(normBusca((u.nome || '') + ' ' + setorDe(u) + ' ' + (u.email || '')))}" class="${sel && u.id === sel.id ? 'selecionada' : ''}">
                <td><strong>${esc(u.nome || '—')}</strong></td><td>${PERFIS[u.perfil] || esc(u.perfil || '—')}</td><td>${esc(setorDe(u))}</td>
                <td>${!resp ? '<span class="sem-perm">Não se aplica (só Responsáveis fazem solicitações)</span>'
                  : ativas.length ? ativas.map(x => `<span class="chip-perm">✓ ${esc(x.curto)}</span>`).join('') : '<span class="sem-perm">Nenhuma</span>'}</td>
                <td class="num">${resp ? `<button type="button" class="btn ${sel && u.id === sel.id ? 'primario' : 'secundario'} pequeno" data-config-perm="${u.id}">${sel && u.id === sel.id ? 'Selecionado' : 'Configurar'}</button>` : ''}</td>
              </tr>`;
            }).join('')}</tbody></table></div>
            <p class="muted small" id="semResultadoPerm" hidden>Nenhum usuário encontrado para a busca.</p>` : '<p class="muted">Nenhum usuário cadastrado.</p>'}
        </section>`;

      p.querySelectorAll('[data-config-perm]').forEach(b => b.onclick = () => { PAINEIS.permissoes(p, b.dataset.configPerm); window.scrollTo?.(0, 0); });
      const busca = $('buscaPerm');
      if (busca) busca.oninput = () => {
        const q = normBusca(busca.value.trim()); let vis = 0;
        p.querySelectorAll('tbody tr[data-busca]').forEach(tr => { const ok = !q || tr.dataset.busca.includes(q); tr.hidden = !ok; if (ok) vis++; });
        $('semResultadoPerm').hidden = vis > 0;
        $('contPerm').textContent = q ? `${vis} de ${plural(usuarios.length, 'usuário cadastrado', 'usuários cadastrados')}` : plural(usuarios.length, 'usuário cadastrado', 'usuários cadastrados');
      };
      if (!sel) return;

      const f = $('fPerm');
      const marcadas = () => Object.fromEntries(PERMISSOES.map(x => [x.id, f.querySelector(`[name="${x.id}"]`).checked]));
      f.querySelectorAll('input[type=checkbox]').forEach(cb => cb.onchange = () => {
        const op = cb.closest('[data-perm-op]'), id = op.dataset.permOp;
        op.classList.toggle('ativa', cb.checked);
        op.querySelector('.selo-ativa').hidden = !cb.checked;
        op.querySelector('.selo-alterada').hidden = cb.checked === atuais[id];
        $('erroPerm').textContent = '';
      });
      $('btnCancelarPerm').onclick = () => PAINEIS.permissoes(p);
      f.onsubmit = e => {
        e.preventDefault();
        const depois = marcadas();
        const concedidas = PERMISSOES.filter(x => depois[x.id] && !atuais[x.id]).map(x => x.id);
        const retiradas = PERMISSOES.filter(x => !depois[x.id] && atuais[x.id]).map(x => x.id);
        if (!concedidas.length && !retiradas.length) { $('erroPerm').textContent = 'Nenhuma alteração para salvar.'; return; }
        comBotao($('btnSalvarPerm'), async () => {
          // Registro de auditoria + permissões do usuário, gravados juntos (o Firebase exige os dois).
          const regId = `${sel.id}_${Date.now()}${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`;
          try {
            const b = writeBatch(db);
            b.set(doc(db, 'auditoriaPermissoes', regId), {
              usuarioId: sel.id, usuarioNome: sel.nome || '', setorId: sel.modalidadeId || null,
              antes: atuais, depois, concedidas, retiradas,
              porUid: perfil.uid, porNome: perfil.nome, em: serverTimestamp()
            });
            b.update(doc(db, 'usuarios', sel.id), {
              permissoes: depois, permissoesRegistro: regId,
              permissoesAtualizadasEm: serverTimestamp(), permissoesAtualizadasPorUid: perfil.uid, permissoesAtualizadasPorNome: perfil.nome
            });
            await b.commit();
          } catch (err) { $('erroPerm').textContent = 'Não foi possível salvar as permissões: ' + msgErro(err); return; }
          const ativas = PERMISSOES.filter(x => depois[x.id]).map(x => x.titulo);
          salvo('permissoes', `✅ Permissões de ${sel.nome} (${setorDe(sel)}) salvas. ${ativas.length ? 'Ativas: ' + ativas.join('; ') + '.' : 'Nenhuma permissão especial ativa.'}`);
        });
      };
    },

    /* ---- Vales de Gêneros (CN-42) ---- */
    vales(p) {
      const ctx = { recarregar: msg => telaAdmin('vales', msg, true) };
      p.innerHTML = '<div id="valeRetro"></div><div id="valeGerar"></div><div id="valeAssinaturas"></div>';
      painelRetroativo($('valeRetro'), ctx);
      painelVales($('valeGerar'), ctx);
      painelAssinaturas($('valeAssinaturas'), ctx);
    },

    /* ---- Administradores ---- */
    administradores(p) {
      const lst = dados.usuarios.filter(u => u.perfil === 'admin').sort((a, b) => a.nome.localeCompare(b.nome));
      p.innerHTML = `
      <section class="card">
        <h2>Administradores</h2>
        <p class="muted small" style="margin-top:-.3rem">Administradores têm acesso a todas as funções administrativas do sistema: setores e limites, usuários, itens e estoque, solicitações e históricos. As permissões são verificadas pelo Firebase.</p>
        <div class="acoes"><button class="btn primario" id="btnNovoAdmin">Cadastrar Administrador</button></div>
        <form id="fAdmin" novalidate hidden style="margin-top:1rem">
          <div class="grade">
            <label>Nome completo<input name="nome" autocomplete="off"></label>
            <label>E-mail<input type="email" name="email" autocomplete="off"></label>
            <label>Senha<input type="password" name="senha" autocomplete="new-password" placeholder="Mínimo de 6 caracteres"></label>
            <label>Confirmação de senha<input type="password" name="senha2" autocomplete="new-password"></label>
          </div>
          <div class="erro" id="erroAdmin"></div>
          <div class="acoes">
            <button class="btn primario" type="submit" id="btnAdmin">Cadastrar</button>
            <button class="btn secundario" type="button" id="btnCancelarAdmin">Cancelar</button>
          </div>
        </form>
      </section>
      <section class="card">
        <h2>Administradores cadastrados</h2>
        ${lst.length ? `<div class="tabela-wrap"><table>
          <thead><tr><th>Nome</th><th>E-mail</th><th>Perfil</th><th></th></tr></thead>
          <tbody>${lst.map(u => `<tr>
            <td><strong>${esc(u.nome)}</strong>${u.id === perfil.uid ? ' <span class="status ativo">você</span>' : ''}</td><td>${esc(u.email || '—')}</td><td>Administrador</td>
            <td class="num">${u.id === perfil.uid
              ? '<button class="btn perigo pequeno" disabled title="Você não pode excluir a própria conta">Excluir</button>'
              : lst.length <= 1 ? '<button class="btn perigo pequeno" disabled title="Última conta administrativa">Excluir</button>'
              : botaoExcluir(u.id)}</td>
          </tr>`).join('')}</tbody></table></div>` : '<p class="muted">Nenhum administrador cadastrado.</p>'}
        <p class="muted small" style="margin-top:.6rem">Não é possível excluir a própria conta nem a última conta administrativa. Os históricos e registros feitos por administradores excluídos são preservados.</p>
      </section>`;

      $('btnNovoAdmin').onclick = () => { $('fAdmin').hidden = false; $('btnNovoAdmin').hidden = true; };
      $('btnCancelarAdmin').onclick = () => PAINEIS.administradores(p);
      ligarExclusaoUsuarios(p, 'administradores');
      $('fAdmin').onsubmit = e => {
        e.preventDefault();
        const f = new FormData(e.target);
        const erro = msg => { $('erroAdmin').textContent = msg; };
        const nome = String(f.get('nome')).trim();
        const email = String(f.get('email')).trim();
        const senha = String(f.get('senha')), senha2 = String(f.get('senha2'));
        if (nome.length < 3) return erro('Informe o nome completo.');
        if (!/^\S+@\S+\.\S+$/.test(email)) return erro('Informe um e-mail válido.');
        if (dados.usuarios.some(u => (u.email || '').toLowerCase() === email.toLowerCase())) return erro('Este e-mail já está cadastrado no sistema.');
        if (senha.length < 6) return erro('A senha deve ter pelo menos 6 caracteres.');
        if (senha !== senha2) return erro('A confirmação de senha não confere.');
        comBotao($('btnAdmin'), async () => {
          try {
            const uid = await criarAcesso(email, senha);
            try {
              await setDoc(doc(db, 'usuarios', uid), { nome, email, perfil: 'admin' });
            } catch (err) {
              return erro('O login foi criado, mas o perfil de administrador não foi salvo (' + msgErro(err) + '). Remova o login em Firebase → Authentication → Usuários e tente novamente.');
            }
            salvo('administradores', `Administrador ${nome} cadastrado. Ele já pode entrar com o e-mail ${email}.`);
          } catch (err) { erro(msgErro(err)); }
        });
      };
    },

    /* ---- Paioleiros ---- */
    paioleiros(p, editId) {
      const lst = dados.usuarios.filter(ehPerfilPaioleiro).sort((a, b) => a.nome.localeCompare(b.nome));
      const ed = editId ? dados.usuarios.find(u => u.id === editId) : null;
      p.innerHTML = `
      <section class="card">
        <h2>${ed ? 'Editar paioleiro' : 'Cadastrar paioleiro'}</h2>
        <p class="muted small" style="margin-top:-.3rem">O paioleiro vê apenas as solicitações autorizadas ("Pedido Recebido") e só pode marcá-las como "Fornecido", podendo manter ou reduzir a quantidade de cada item. Não acessa itens, estoque, limites, eventos nem cadastros.</p>
        <form id="fCat" novalidate>
          <div class="grade">
            <label>Nome<input name="nome" value="${esc(ed?.nome)}"></label>
            <label>Usuário/e-mail<input type="email" name="email" value="${esc(ed?.email)}" autocomplete="off" ${ed ? 'readonly' : ''}></label>
            ${ed ? '' : '<label>Senha inicial<input type="password" name="senha" autocomplete="new-password" placeholder="Mínimo de 6 caracteres"></label>'}
          </div>
          ${ed ? '<p class="muted small" style="margin-top:-.4rem">O e-mail de acesso não pode ser alterado. Para trocar a senha, envie o e-mail de redefinição.</p>' : ''}
          <div class="erro" id="erroCat"></div>
          <div class="acoes">
            ${botaoSalvar(ed, 'btnCat')}
            ${ed ? '<button class="btn secundario" type="button" id="btnRedefinir">Enviar e-mail de redefinição de senha</button>' : ''}
            ${botaoCancelar(ed)}
          </div>
        </form>
      </section>
      <section class="card">
        <h2>Paioleiros cadastrados</h2>
        ${lst.length ? `<div class="tabela-wrap"><table>
          <thead><tr>${cabecalhoSelecao()}<th>Nome</th><th>Usuário/e-mail</th><th>Perfil</th><th></th></tr></thead>
          <tbody>${lst.map(u => `<tr>
            ${caixaUsuario(u)}<td>${esc(u.nome)}</td><td>${esc(u.email)}</td><td>Paioleiro</td>
            <td class="num" style="white-space:nowrap"><button class="btn secundario pequeno" data-edit="${u.id}">Editar</button> ${botaoExcluir(u.id)}</td>
          </tr>`).join('')}</tbody></table></div>${barraLote()}` : '<p class="muted">Nenhum paioleiro cadastrado.</p>'}
      </section>`;

      p.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => PAINEIS.paioleiros(p, b.dataset.edit));
      ligarExclusaoUsuarios(p, 'paioleiros');
      const erro = msg => { $('erroCat').textContent = msg; };
      if (ed) {
        $('btnCancelar').onclick = () => PAINEIS.paioleiros(p);
        $('btnRedefinir').onclick = () => comBotao($('btnRedefinir'), async () => {
          try {
            await sendPasswordResetEmail(auth, ed.email);
            erro('');
            p.insertAdjacentHTML('afterbegin', `<div class="aviso">E-mail de redefinição enviado para ${esc(ed.email)}.</div>`);
          } catch (err) { erro(msgErro(err)); }
        });
      }

      $('fCat').onsubmit = e => {
        e.preventDefault();
        const f = new FormData(e.target);
        const nome = String(f.get('nome')).trim();
        const email = ed ? ed.email : String(f.get('email')).trim();
        const senha = ed ? '' : String(f.get('senha'));
        if (!nome) return erro('Informe o nome.');
        if (!ed && !/^\S+@\S+\.\S+$/.test(email)) return erro('Informe um e-mail válido.');
        if (!ed && senha.length < 6) return erro('A senha inicial deve ter pelo menos 6 caracteres.');
        comBotao($('btnCat'), async () => {
          try {
            if (ed) {
              await updateDoc(doc(db, 'usuarios', ed.id), { nome });
              return salvo('paioleiros', 'Paioleiro atualizado.');
            }
            const uid = await criarAcesso(email, senha);
            try {
              await setDoc(doc(db, 'usuarios', uid), { nome, email, perfil: 'paioleiro' });
            } catch (err) {
              return erro('O acesso foi criado, mas o perfil não foi salvo (' + msgErro(err) + ').');
            }
            salvo('paioleiros', 'Paioleiro cadastrado.');
          } catch (err) { erro(msgErro(err)); }
        });
      };
    },

    /* ---- Responsáveis ---- */
    responsaveis(p, editId) {
      const resp = dados.usuarios.filter(u => u.perfil === 'responsavel').sort((a, b) => a.nome.localeCompare(b.nome));
      const ed = editId ? dados.usuarios.find(u => u.id === editId) : null;
      p.innerHTML = `
      <section class="card">
        <h2>${ed ? 'Editar responsável' : 'Cadastrar responsável'}</h2>
        <form id="fResp" novalidate>
          <div class="grade">
            <label>Nome<input name="nome" value="${esc(ed?.nome)}"></label>
            <label>Usuário/e-mail<input type="email" name="email" value="${esc(ed?.email)}" autocomplete="off" ${ed ? 'readonly' : ''}></label>
            ${ed ? '' : '<label>Senha inicial<input type="password" name="senha" autocomplete="new-password" placeholder="Mínimo de 6 caracteres"></label>'}
            <label>Setor
              <select name="modalidade">
                <option value="">Selecione</option>
                ${dados.modalidades.map(m => `<option value="${m.id}" ${ed?.modalidadeId === m.id ? 'selected' : ''}>${esc(m.nome)}</option>`).join('')}
              </select>
            </label>
          </div>
          ${ed ? '<p class="muted small" style="margin-top:-.4rem">O e-mail de acesso não pode ser alterado. Para trocar a senha, envie o e-mail de redefinição ao responsável.</p>' : ''}
          <div class="erro" id="erroResp"></div>
          <div class="acoes">
            ${botaoSalvar(ed, 'btnResp')}
            ${ed ? '<button class="btn secundario" type="button" id="btnRedefinir">Enviar e-mail de redefinição de senha</button>' : ''}
            ${botaoCancelar(ed)}
          </div>
        </form>
      </section>
      <section class="card">
        <h2>Responsáveis cadastrados</h2>
        ${resp.length ? `<div class="tabela-wrap"><table>
          <thead><tr>${cabecalhoSelecao()}<th>Nome</th><th>Usuário/e-mail</th><th>Perfil</th><th>Setor</th><th></th></tr></thead>
          <tbody>${resp.map(u => `<tr>
            ${caixaUsuario(u)}<td>${esc(u.nome)}</td><td>${esc(u.email)}</td><td>Responsável</td><td>${esc(nomeSetor(u.modalidadeId))}</td>
            <td class="num" style="white-space:nowrap"><button class="btn secundario pequeno" data-edit="${u.id}">Editar</button> ${botaoExcluir(u.id)}</td>
          </tr>`).join('')}</tbody></table></div>${barraLote()}` : '<p class="muted">Nenhum responsável cadastrado.</p>'}
      </section>`;

      p.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => PAINEIS.responsaveis(p, b.dataset.edit));
      ligarExclusaoUsuarios(p, 'responsaveis');
      const erro = msg => { $('erroResp').textContent = msg; };

      if (ed) {
        $('btnCancelar').onclick = () => PAINEIS.responsaveis(p);
        $('btnRedefinir').onclick = () => comBotao($('btnRedefinir'), async () => {
          try {
            await sendPasswordResetEmail(auth, ed.email);
            erro('');
            p.insertAdjacentHTML('afterbegin', `<div class="aviso">E-mail de redefinição enviado para ${esc(ed.email)}.</div>`);
          } catch (err) { erro(msgErro(err)); }
        });
      }

      $('fResp').onsubmit = e => {
        e.preventDefault();
        const f = new FormData(e.target);
        const nome = String(f.get('nome')).trim();
        const email = ed ? ed.email : String(f.get('email')).trim();
        const senha = ed ? '' : String(f.get('senha'));
        const modId = String(f.get('modalidade'));
        if (!nome) return erro('Informe o nome.');
        if (!ed && !/^\S+@\S+\.\S+$/.test(email)) return erro('Informe um e-mail válido.');
        if (!ed && senha.length < 6) return erro('A senha inicial deve ter pelo menos 6 caracteres.');
        if (!modId) return erro('Selecione o setor.');
        const ocupante = dados.usuarios.find(u => u.modalidadeId === modId && u.id !== ed?.id);
        if (ocupante) return erro(`O setor selecionado já possui o responsável ${ocupante.nome}.`);

        comBotao($('btnResp'), async () => {
          try {
            if (ed) {
              await updateDoc(doc(db, 'usuarios', ed.id), { nome, modalidadeId: modId });
              return salvo('responsaveis', 'Responsável atualizado.');
            }
            const uid = await criarAcesso(email, senha);
            try {
              await setDoc(doc(db, 'usuarios', uid), { nome, email, perfil: 'responsavel', modalidadeId: modId });
            } catch (err) {
              return erro('O acesso foi criado, mas o perfil não foi salvo (' + msgErro(err) + ').');
            }
            salvo('responsaveis', 'Responsável cadastrado.');
          } catch (err) { erro(msgErro(err)); }
        });
      };
    }

  };
})();
