// URL da planilha do Google Sheets publicada como CSV
const CSV_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vTwMkf7LbwKuzddFgZCu0aFeV5rhA9DgRiIMGfG9oGFo6DcLKRDZoscpMzHELn0rmrqvCbq_SMPJzn2/pub?gid=0&single=true&output=csv";

// URL do Web App do Google Apps Script para salvar retiradas diretamente na planilha
const SCRIPT_URL = "https://script.google.com/macros/s/AKfycbw2kh2TjukkucopLdLQTINnFdYrUGEns2UonGz8tt7g4KkxakUt0TBXYXQBeML59G39/exec";

// --- MIGRAÇÃO SUPABASE (FASE 2) ---
//
// Enquanto USE_SUPABASE for false, o app continua 100% no Google
// Sheets/Apps Script, exatamente como sempre — nada muda pra quem usa o
// site hoje. Quando virar true, os dados passam a vir/ir do Supabase (ver
// supabase-migracao/001_schema.sql, 002_rls.sql, 003_funcoes.sql); só o
// upload/exclusão do PDF da Liberação e o envio de e-mail do Pedido de
// Obtenção continuam passando pelo SCRIPT_URL (o Postgres não fala com
// Google Drive nem envia e-mail). Essa é a chave que "corta" pra produção
// de verdade, só depois de validar em paralelo.
const USE_SUPABASE = true;
const SUPABASE_URL = "https://hrcafrtvajsinttvcjgh.supabase.co";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhyY2FmcnR2YWpzaW50dHZjamdoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODkyMTg3MTEsImV4cCI6MjEwNDc5NDcxMX0.JqdmjdkZou3KApwzhKq3VSYIC2b3W3xe0Pzs2vyDgI8";
const supabaseClient = (USE_SUPABASE && window.supabase)
  ? window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
  : null;

/**
 * O PostgREST (API do Supabase) devolve no máximo 1000 linhas por consulta,
 * por padrão — um .select('*') comum em qualquer tabela com mais de 1000
 * linhas (ex.: estoque, com quase 2000 produtos, ou registro, com o
 * histórico completo) vinha cortando o restante SEM erro nenhum, só
 * devolvendo menos linhas. Esta função busca em páginas de 1000 até a
 * página vir mais curta que o pedido (sinal de que chegou ao fim).
 */
async function supabaseSelectAll(table, columns) {
  const PAGE_SIZE = 1000;
  let all = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabaseClient
      .from(table)
      .select(columns || '*')
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    all = all.concat(data || []);
    if (!data || data.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return all;
}

/**
 * "dd/MM/yy HH:mm" (mesmo formato do formatLiberacaoTimestamp no Code.gs) a
 * partir de um timestamp ISO do Postgres — pra tudo que já exibe/compara
 * datas de Liberação (parseLiberacaoTimestamp, a tabela de Histórico etc.)
 * continuar funcionando sem precisar saber de onde o dado veio.
 */
function formatSupabaseTimestampBR(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${String(d.getFullYear()).slice(-2)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "dd/MM/yy" a partir de uma data (string "YYYY-MM-DD" do Postgres ou Date). */
function formatSupabaseDateBR(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : isoDateStrToLocalDate(value);
  if (!d) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${String(d.getFullYear()).slice(-2)}`;
}

/** "YYYY-MM-DD" (data local, sem componente de hora) a partir de um objeto Date. */
function dateToISODateStr(date) {
  if (!(date instanceof Date) || isNaN(date.getTime())) return null;
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** "YYYY-MM-DD" a partir de uma string "dd/MM/yy" ou "dd/MM/yyyy". */
function brDateStrToISODateStr(str) {
  if (!str) return null;
  const parts = String(str).trim().split('/');
  if (parts.length !== 3) return null;
  let [d, m, y] = parts;
  if (y.length === 2) y = '20' + y;
  return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
}

/** Date local (meia-noite) a partir de uma string "YYYY-MM-DD" do Postgres. */
function isoDateStrToLocalDate(isoStr) {
  if (!isoStr) return null;
  const parts = String(isoStr).split('-').map(Number);
  if (parts.length !== 3 || parts.some(n => Number.isNaN(n))) return null;
  const [y, m, d] = parts;
  const date = new Date(y, m - 1, d);
  return isNaN(date.getTime()) ? null : date;
}

/**
 * Linha da tabela `estoque` do Supabase -> mesmo formato que o Code.gs
 * sempre devolveu. Não lê ponto_pedido: esse valor não é mais um conceito do
 * Estoque — mora só na aba Demanda (ver aplicarPontoPedidoDaDemanda), que é
 * quem preenche item.pontoPedido quando existir.
 */
function mapEstoqueRowToItem(row) {
  return {
    id: row.id,
    produto: row.produto,
    un: row.un || '',
    categoria: row.categoria || '',
    codigoBarras: row.codigo_barras || '',
    // true | false | null (null = ainda não informado)
    ata: row.ata === true || row.ata === false ? row.ata : null,
    // Preço unitário da ATA — independente do campo `ata` acima, pode estar preenchido pra qualquer item
    precoAta: (row.preco_ata !== null && row.preco_ata !== undefined) ? Number(row.preco_ata) : null,
    total: Number(row.saldo) || 0
  };
}

/** Linha da tabela `demanda` do Supabase -> mesmo formato que o Code.gs sempre devolveu. */
function mapDemandaRowToItem(row) {
  return {
    material: row.material,
    pontoPedido: Number(row.ponto_pedido) || 0,
    unidade: row.unidade || '',
    categoria: row.categoria || '',
    descricaoFornecedor: row.descricao_fornecedor || '',
    qtdMinima: Number(row.qtd_minima) || 0,
    multiplicador: Number(row.multiplicador) || 0,
    valorUnitario: Number(row.valor_unitario) || 0
  };
}

/** Linha da tabela `liberacao` do Supabase -> mesmo formato que liberacaoRowToCard no Code.gs sempre devolveu. */
function mapLiberacaoRowToCard(row) {
  return {
    id: row.id,
    setor: row.setor,
    titulo: row.titulo,
    setorRequisitante: row.setor_requisitante,
    nomeArquivo: row.nome_arquivo,
    urlArquivo: row.url_arquivo,
    status: row.status,
    criadoEm: formatSupabaseTimestampBR(row.criado_em),
    transmitidoEm: formatSupabaseTimestampBR(row.transmitido_em),
    aprovadoEncarregadoEm: formatSupabaseTimestampBR(row.aprovado_encarregado_em),
    aprovadoImediatoEm: formatSupabaseTimestampBR(row.aprovado_imediato_em),
    ultimaAcao: row.ultima_acao,
    itens: Array.isArray(row.itens) ? row.itens : [],
    itensOriginais: Array.isArray(row.itens_originais) ? row.itens_originais : [],
    registradoNoEstoqueEm: formatSupabaseTimestampBR(row.registrado_no_estoque_em)
  };
}

/**
 * Compara os itens atuais do PIM com os itens originais (extraídos do PDF na
 * criação, nunca mais sobrescritos — ver itens_originais em
 * 003_funcoes.sql/liberacao_criar) pra saber se o Encarregado alterou alguma
 * quantidade, adicionou ou removeu um item antes de aprovar. Cards sem
 * itensOriginais gravado (criados antes dessa coluna existir) não têm como
 * saber se houve alteração — não marca nesse caso.
 */
function pimTeveQuantidadeAlterada(card) {
  const originais = Array.isArray(card.itensOriginais) ? card.itensOriginais : [];
  const atuais = Array.isArray(card.itens) ? card.itens : [];
  if (originais.length === 0) return false;

  const normalizar = (lista) => lista
    .map(i => `${String((i && i.produto) || '').trim().toLowerCase()}::${Number(i && i.qtd) || 0}`)
    .sort();
  const a = normalizar(originais);
  const b = normalizar(atuais);
  return a.length !== b.length || a.some((v, idx) => v !== b[idx]);
}

/** Selo de aviso "quantidades alteradas" usado no card do Kanban e no Histórico. */
function pimAlteradoBadgeHtml() {
  return `
    <span class="pim-alterado-badge" title="As quantidades deste PIM foram alteradas em relação ao pedido original enviado">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 20h9"></path>
        <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
      </svg>
    </span>
  `;
}

/** Linha da tabela `registro` do Supabase -> mesmo formato que fetchDashboardData sempre montou a partir do CSV. */
function mapRegistroRowToRawItem(row) {
  const dateObj = isoDateStrToLocalDate(row.data);
  const pagoEmDateObj = isoDateStrToLocalDate(row.pago_em);
  return {
    produto: row.produto,
    qtd: Number(row.qtd) || 0,
    un: row.un || '',
    data: dateObj,
    dataStr: formatSupabaseDateBR(dateObj),
    filterDate: pagoEmDateObj || dateObj,
    setor: row.setor || 'Não Especificado',
    pedido: row.pedido || 'Sem Pedido',
    observacao: row.observacao || '',
    pagoEm: formatSupabaseDateBR(pagoEmDateObj),
    mes: Number(row.mes) || (dateObj ? dateObj.getMonth() + 1 : 0),
    categoria: row.categoria || 'Outros',
    precoMedio: Number(row.preco_medio) || 0,
    tempoRetiradaMinutos: Number(row.tempo_retirada_min) || 0
  };
}

/**
 * Normaliza um item de retirada/entrada (como já são montados em
 * submitWithdrawalForm/submitEntradaForm) pro formato jsonb que
 * retirar_material/registrar_entrada esperam — mesmos nomes de campo do
 * Code.gs, só convertendo datas pra "YYYY-MM-DD" (o Postgres não entende
 * "dd/MM/yy" de forma confiável).
 */
function mapItemParaRpc(item) {
  return {
    produto: item.produto || '',
    qtd: item.qtd != null ? item.qtd : 0,
    un: item.un || '',
    data: item.data instanceof Date ? dateToISODateStr(item.data) : brDateStrToISODateStr(item.dataStr || item.data),
    setor: item.setor || '',
    pedido: item.pedido || '',
    observacao: item.observacao || '',
    pagoEm: brDateStrToISODateStr(item.pagoEm),
    mes: item.mes || '',
    categoria: item.categoria || '',
    tempoRetiradaMinutos: (item.tempoRetiradaMinutos !== undefined && item.tempoRetiradaMinutos !== null && item.tempoRetiradaMinutos !== '')
      ? item.tempoRetiradaMinutos
      : ''
  };
}

/**
 * Traduz o resultado de uma chamada supabase.rpc() pro MESMO formato de
 * resposta que o Apps Script sempre devolveu ({status, message, type,
 * details}) — assim o código que já trata essa resposta (em cada tela) não
 * precisa saber se veio do Supabase ou do Code.gs.
 */
function rpcResultParaRespostaLegada(result, extra) {
  const { data, error } = result;
  if (error) {
    const resp = { status: 'error', message: error.message };
    if (error.message === 'Quantidade solicitada excede o estoque disponível.' && error.details) {
      try {
        resp.type = 'estoque_insuficiente';
        resp.details = JSON.parse(error.details);
      } catch (e) { /* mantém sem details se não for o JSON esperado */ }
    }
    return resp;
  }
  return Object.assign({ status: 'success' }, extra ? extra(data) : null, { data });
}

/**
 * Um "call*" por operação de escrita/leitura estruturada — cada um decide
 * sozinho se fala com o Supabase ou com o Apps Script (USE_SUPABASE), mas
 * sempre devolve a MESMA forma de resposta que o Code.gs sempre devolveu
 * ({status, message, type?, details?, card?}). Assim, o código de cada tela
 * (validação de formulário, mensagens de erro, toasts) não muda nada —
 * só troca de onde o dado vem.
 */
async function callRetirarMaterial(items) {
  if (USE_SUPABASE) {
    return rpcResultParaRespostaLegada(
      await supabaseClient.rpc('retirar_material', { items: items.map(mapItemParaRpc) })
    );
  }
  const response = await fetch(SCRIPT_URL, {
    method: 'POST',
    mode: 'cors',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ tipo: 'retirada', items })
  });
  return await response.json();
}

/**
 * Edição direta de um produto do Estoque (nome, unidade, quantidade e Ponto
 * de Pedido) — só existe no Supabase (ver estoque_editar em 003_funcoes.sql).
 * Enquanto USE_SUPABASE for false, a planilha do Google Sheets continua
 * sendo a única forma de editar essas células, como sempre foi; por isso
 * esta função não tem um caminho pelo SCRIPT_URL.
 */
async function callEstoqueEditar({ id, produto, un, saldo, categoria, ata, precoAta, senha }) {
  if (!USE_SUPABASE) {
    return { status: 'error', message: 'Edição de estoque só está disponível com o Supabase ativado.' };
  }
  return rpcResultParaRespostaLegada(
    await supabaseClient.rpc('estoque_editar', {
      p_id: id,
      p_produto: produto,
      p_un: un,
      p_saldo: saldo,
      p_categoria: categoria,
      p_ata: (ata === true || ata === false) ? ata : null,
      p_preco_ata: (precoAta === null || precoAta === undefined || precoAta === '') ? null : Number(precoAta),
      p_senha: senha
    }),
    data => ({ item: mapEstoqueRowToItem(data) })
  );
}

/**
 * Cria/atualiza só o Ponto de Pedido de um material na Demanda (casando pelo
 * nome) — única fonte de Ponto de Pedido do sistema (ver
 * demanda_editar_ponto_pedido em 003_funcoes.sql). Também só existe no
 * Supabase, como callEstoqueEditar.
 */
async function callDemandaEditarPontoPedido({ material, pontoPedido, senha }) {
  if (!USE_SUPABASE) {
    return { status: 'error', message: 'Edição do Ponto de Pedido só está disponível com o Supabase ativado.' };
  }
  return rpcResultParaRespostaLegada(
    await supabaseClient.rpc('demanda_editar_ponto_pedido', {
      p_material: material,
      p_ponto_pedido: (pontoPedido !== undefined && pontoPedido !== null && pontoPedido !== '') ? pontoPedido : null,
      p_senha: senha
    }),
    data => ({ item: mapDemandaRowToItem(data) })
  );
}

async function callRegistrarEntrada(items) {
  if (USE_SUPABASE) {
    return rpcResultParaRespostaLegada(
      await supabaseClient.rpc('registrar_entrada', { items })
    );
  }
  const response = await fetch(SCRIPT_URL, {
    method: 'POST',
    mode: 'cors',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ tipo: 'entrada', items })
  });
  return await response.json();
}

/** Upload do PDF no Drive — sempre via Apps Script, mesmo com USE_SUPABASE=true (Postgres não fala com o Drive). */
async function callLiberacaoUploadArquivo(arquivo) {
  const response = await fetch(SCRIPT_URL, {
    method: 'POST',
    mode: 'cors',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ tipo: 'liberacao_upload_arquivo', arquivo })
  });
  return await response.json();
}

/** Exclusão do PDF no Drive — mesmo motivo do upload acima. */
async function callLiberacaoTrashArquivo(urlArquivo) {
  if (!urlArquivo) return { status: 'success' };
  const response = await fetch(SCRIPT_URL, {
    method: 'POST',
    mode: 'cors',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ tipo: 'liberacao_trash_arquivo', urlArquivo })
  });
  return await response.json();
}

async function callLiberacaoCriar({ setor, titulo, setorRequisitante, itens, arquivo }) {
  if (USE_SUPABASE) {
    const uploadData = await callLiberacaoUploadArquivo(arquivo);
    if (!uploadData || uploadData.status !== 'success') {
      return { status: 'error', message: (uploadData && uploadData.message) || 'Erro ao enviar o documento para o Drive.' };
    }
    return rpcResultParaRespostaLegada(
      await supabaseClient.rpc('liberacao_criar', {
        p_setor: setor,
        p_titulo: titulo,
        p_setor_requisitante: setorRequisitante,
        p_nome_arquivo: uploadData.nomeArquivo,
        p_url_arquivo: uploadData.urlArquivo,
        p_itens: itens
      }),
      data => ({ card: mapLiberacaoRowToCard(data) })
    );
  }
  const response = await fetch(SCRIPT_URL, {
    method: 'POST',
    mode: 'cors',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ tipo: 'liberacao_criar', setor, titulo, setorRequisitante, itens, arquivo })
  });
  return await response.json();
}

async function callLiberacaoAvancar({ id, senha, itens }) {
  if (USE_SUPABASE) {
    return rpcResultParaRespostaLegada(
      await supabaseClient.rpc('liberacao_avancar', { p_id: id, p_senha: senha || null, p_itens: itens || null }),
      data => ({ card: mapLiberacaoRowToCard(data) })
    );
  }
  const response = await fetch(SCRIPT_URL, {
    method: 'POST',
    mode: 'cors',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ tipo: 'liberacao_avancar', id, senha, itens })
  });
  return await response.json();
}

async function callLiberacaoRecusar({ id }) {
  if (USE_SUPABASE) {
    return rpcResultParaRespostaLegada(
      await supabaseClient.rpc('liberacao_recusar', { p_id: id }),
      data => ({ card: mapLiberacaoRowToCard(data) })
    );
  }
  const response = await fetch(SCRIPT_URL, {
    method: 'POST',
    mode: 'cors',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ tipo: 'liberacao_recusar', id })
  });
  return await response.json();
}

async function callLiberacaoExcluir({ id }) {
  if (USE_SUPABASE) {
    const resp = rpcResultParaRespostaLegada(await supabaseClient.rpc('liberacao_excluir', { p_id: id }));
    if (resp.status === 'success') {
      // O Postgres não sabe nada sobre o Drive — a exclusão do arquivo
      // acontece à parte, depois que a linha já saiu do banco.
      await callLiberacaoTrashArquivo(resp.data && resp.data.url_arquivo);
    }
    return resp;
  }
  const response = await fetch(SCRIPT_URL, {
    method: 'POST',
    mode: 'cors',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ tipo: 'liberacao_excluir', id })
  });
  return await response.json();
}

/**
 * Único caso onde a resposta "de sucesso" pode trazer um aviso que precisa
 * virar mensagem de erro na tela (ver comentário grande em
 * liberacao_registrar_retirada, no 003_funcoes.sql, sobre por que a função
 * devolve {registrado, aviso} em vez de lançar exceção nesses casos).
 */
async function callLiberacaoRegistrarRetirada({ id, setor, categoria, tempoRetiradaMinutos, senha, correspondencias }) {
  if (USE_SUPABASE) {
    const { data, error } = await supabaseClient.rpc('liberacao_registrar_retirada', {
      p_id: id,
      p_senha: senha,
      p_setor: setor,
      p_categoria: categoria,
      p_tempo: (tempoRetiradaMinutos !== undefined && tempoRetiradaMinutos !== '') ? tempoRetiradaMinutos : null,
      p_correspondencias: correspondencias || {}
    });
    if (error) return { status: 'error', message: error.message };
    if (data && data.registrado === false) return { status: 'error', message: data.aviso };
    return { status: 'success', aviso: data ? data.aviso : null };
  }
  const response = await fetch(SCRIPT_URL, {
    method: 'POST',
    mode: 'cors',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ tipo: 'liberacao_registrar_retirada', id, setor, categoria, tempoRetiradaMinutos, senha })
  });
  return await response.json();
}

// Chave para armazenamento de retiradas locais
const LOCAL_STORAGE_KEY = "almoxarifado_retiradas_locais";

// Chave para persistir a preferência de menu lateral recolhido
const SIDEBAR_COLLAPSE_KEY = "almoxarifado_sidebar_collapsed";

// Senha de liberação exigida para confirmar o envio de retiradas e entradas à planilha
const RELEASE_PASSWORD = "almoxarife";

// Variáveis de Estado Global
let rawData = [];
let currentFilteredData = [];
let chartInstances = {};

// Papel do usuário logado nesta sessão: 'admin' (acesso completo) ou 'visitante'
// (consulta de estoque + anexo de documentos na Liberação). Definido em initAccessGate().
let currentUserRole = 'admin';

// Estado da Aba de Retirada
let selectedCategory = "";
let uniqueProductNamesForCategory = [];
let selectedItemsDetails = new Map(); // Armazena { nomeProduto => { qtd: X, un: Y } }

// Estado da Leitura por Código de Barras (dentro da tela de Retirada)
let scannedItemsMap = new Map(); // Armazena { codigo => { codigo, quantidade, matched, produto, un } }
let barcodeToProductMap = new Map(); // Armazena { codigoBarras => item do estoque }

// Estado do cronômetro de Tempo de Retirada
let withdrawalTimerState = 'idle'; // idle | running | paused | finished
let withdrawalTimerStartTimestamp = null; // Date.now() do último (re)início
let withdrawalTimerAccumulatedMs = 0; // ms acumulados entre pausas/retomadas
let withdrawalTimerIntervalId = null;
let withdrawalElapsedMinutes = null; // valor final capturado (cronômetro ou manual), null = ainda não registrado

// Estado da Aba de Entrada de Material
let uniqueProductNamesForEntrada = [];
let selectedEntradaItemsDetails = new Map(); // Armazena { nomeProduto => { qtd: X, un: Y, categoria?: Z } }
let entradaCustomCategories = {}; // Lembra a categoria escolhida para materiais novos, mesmo se desmarcados e remarcados
let pendingCustomEntradaProductName = '';

// Estado da Aba de Consulta de Estoque
let stockData = []; // Armazena [{ produto, un, categoria, codigoBarras, pontoPedido, total }] vindo da aba "Estoque"
let currentEstoqueCategory = "";
let estoqueSearchQuery = "";
let stockLevelsFetchPromise = null; // Promise da busca de estoque em andamento, para a tela de categoria poder aguardá-la
let stockLevelsLoadFailed = false; // true quando a última busca de estoque falhou (para não confundir com "categoria vazia")

// Estado do Pedido de Obtenção (aba Ponto de Pedido)
let demandaData = []; // [{ material, pontoPedido, unidade, categoria, descricaoFornecedor, qtdMinima, multiplicador, valorUnitario }] vindo da aba "Demanda"
let pedidoObtencaoItems = []; // Itens candidatos ao pedido atual: { produto, estoqueAtual, pontoPedido, demanda, selecionado }

// Estado da Aba de Liberação de Documentos
const LIBERACAO_COLUMNS = ['Setor', 'Encarregado', 'Imediato', 'Liberados'];
// Depois de aprovado pelo Imediato, um PIM fica no máximo esse tanto de dias
// visível no card do Kanban (coluna "Liberados") — depois disso, passa a
// aparecer só na tabela de Histórico logo abaixo do quadro, pra a coluna não
// virar uma lista enorme de rolar com o passar do tempo.
const LIBERACAO_HISTORICO_DIAS = 3;
// Quantos PIMs a tabela de Histórico mostra por página — o resto só aparece
// ao trocar de página na paginação abaixo da tabela.
const LIBERACAO_HISTORICO_PAGE_SIZE = 15;
let liberacaoCards = [];
let liberacaoHistoricoSearchQuery = '';
let liberacaoHistoricoPage = 1;
let currentLiberacaoCardId = null;
let currentLiberacaoItems = []; // Itens (Produto/Quantidade) do card aberto no momento, editável só na etapa Encarregado
let liberacaoRegistrarRetiradaCardId = null; // Card sendo registrado no modal de Setor/Categoria/Tempo

// Histórico de Retiradas (aba Retirada) — mesmo padrão de paginação do
// Histórico de PIMs Liberados, só que a fonte é rawData (Registro) em vez
// de liberacaoCards.
const RETIRADA_HISTORICO_PAGE_SIZE = 15;
let retiradaHistoricoSearchQuery = '';
let retiradaHistoricoMesFiltro = ''; // "YYYY-MM", vazio = todos os meses
let retiradaHistoricoPage = 1;

// Lista de colunas obrigatórias
const REQUIRED_HEADERS = ['produto', 'qtd', 'un', 'data', 'setor', 'pedido', 'mes', 'categoria', 'precomedio'];

// Nomes dos meses em português para exibição
const MONTH_NAMES = {
  1: 'Janeiro', 2: 'Fevereiro', 3: 'Março', 4: 'Abril',
  5: 'Maio', 6: 'Junho', 7: 'Julho', 8: 'Agosto',
  9: 'Setembro', 10: 'Outubro', 11: 'Novembro', 12: 'Dezembro'
};

// Opções padrão para unidades de medida
const UNIT_OPTIONS = ['un', 'rolo', 'resma', 'pacote', 'litro', 'balde', 'caixa', 'metro', 'unidade'];

// --- FUNÇÕES DE SUPORTE ---

function normalizeHeader(str) {
  return str.toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function detectSeparator(headerLine) {
  const commas = (headerLine.match(/,/g) || []).length;
  const semicolons = (headerLine.match(/;/g) || []).length;
  return semicolons > commas ? ';' : ',';
}

function parseCSVLine(line, separator) {
  const result = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === separator && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current.trim());
  return result;
}

function parseDate(dateStr) {
  if (!dateStr) return null;
  const parts = dateStr.split('/');
  if (parts.length !== 3) return null;
  const day = parseInt(parts[0], 10);
  const month = parseInt(parts[1], 10) - 1;
  let year = parseInt(parts[2], 10);
  if (year < 100) year += 2000;
  const date = new Date(year, month, day);
  return isNaN(date.getTime()) ? null : date;
}

function parseNumber(numStr) {
  if (!numStr) return 0;
  let clean = numStr.trim().replace(/\s/g, '');
  if (clean.includes(',') && !clean.includes('.')) {
    clean = clean.replace(',', '.');
  } else if (clean.includes('.') && clean.includes(',')) {
    clean = clean.replace(/\./g, '').replace(',', '.');
  }
  const val = parseFloat(clean);
  return isNaN(val) ? 0 : val;
}

// --- PERSISTÊNCIA LOCAL (LOCAL STORAGE) ---

function getLocalWithdrawals() {
  const data = localStorage.getItem(LOCAL_STORAGE_KEY);
  if (!data) return [];
  try {
    const parsed = JSON.parse(data);

    // Descarta automaticamente qualquer retirada local mais antiga que 48h.
    // Isso evita que um registro que nunca bateu com o CSV (por falha de rede,
    // formatação diferente, etc.) fique preso no navegador para sempre — em
    // 48h o CSV publicado já teve tempo de sobra para sincronizar de verdade.
    const maxAgeMs = 48 * 60 * 60 * 1000;
    const now = Date.now();
    const stillValid = parsed.filter(item => (now - new Date(item.data).getTime()) <= maxAgeMs);

    if (stillValid.length !== parsed.length) {
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(stillValid));
    }

    // Converte a string de data de volta para objeto Date
    return stillValid.map(item => {
      item.data = new Date(item.data);
      const pagoEmDateObj = parseDate(item.pagoEm);
      item.filterDate = pagoEmDateObj || item.data;
      return item;
    });
  } catch (e) {
    console.error("Erro ao carregar retiradas locais do LocalStorage:", e);
    return [];
  }
}

function saveLocalWithdrawal(items) {
  const localList = getLocalWithdrawals();
  const updatedList = [...localList, ...items];
  localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(updatedList));
}

// --- CARREGAMENTO E SINCRO DE DADOS ---

async function fetchDashboardData() {
  showLoading(true);
  hideError();

  try {
    if (USE_SUPABASE) {
      // Lê a tabela registro inteira direto do Supabase — substitui o
      // parsing do CSV publicado (sem cabeçalho pra detectar, sem separador
      // pra adivinhar: os nomes de coluna já vêm certos).
      const data = await supabaseSelectAll('registro');

      rawData = (data || [])
        .map(mapRegistroRowToRawItem)
        .filter(item => item.produto && item.data && item.qtd > 0);
    } else {
      const cacheBuster = `&t=${new Date().getTime()}`;
      const response = await fetch(`${CSV_URL}${cacheBuster}`, {
        cache: "no-store",
        headers: {
          'pragma': 'no-cache',
          'cache-control': 'no-cache'
        }
      });

      if (!response.ok) {
        throw new Error(`Falha na requisição HTTP: ${response.status} ${response.statusText}`);
      }

      const csvText = await response.text();
      const lines = csvText.split(/\r?\n/);

      if (lines.length < 2) {
        throw new Error("O arquivo CSV está vazio ou não possui registros válidos.");
      }

      const separator = detectSeparator(lines[0]);
      const headers = parseCSVLine(lines[0], separator);

      const headerIndexes = {};
      headers.forEach((header, index) => {
        const norm = normalizeHeader(header);
        headerIndexes[norm] = index;
      });

      const missingHeaders = REQUIRED_HEADERS.filter(h => headerIndexes[h] === undefined);
      if (missingHeaders.length > 0) {
        throw new Error(`Colunas obrigatórias ausentes na planilha: ${missingHeaders.join(', ')}`);
      }

      rawData = [];
      for (let i = 1; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;

        const cells = parseCSVLine(line, separator);
        const produtoVal = cells[headerIndexes['produto']];
        const dataVal = cells[headerIndexes['data']];
        const qtdVal = cells[headerIndexes['qtd']];

        if (!produtoVal || !dataVal || !qtdVal) continue;

        const dateObj = parseDate(dataVal);
        if (!dateObj) continue;

        const qtdNum = parseNumber(qtdVal);
        if (qtdNum <= 0) continue;

        const pagoEmVal = cells[headerIndexes['pagoem']] || '';
        const pagoEmDateObj = parseDate(pagoEmVal);

        rawData.push({
          produto: produtoVal,
          qtd: qtdNum,
          un: cells[headerIndexes['un']] || '',
          data: dateObj,
          dataStr: dataVal,
          // Data usada pelos filtros/KPIs/gráficos do Dashboard: prioriza "Pago em"
          // (quando o pedido foi de fato processado) e cai para "Data" só quando
          // ainda não há "Pago em" preenchido (pedido pendente).
          filterDate: pagoEmDateObj || dateObj,
          setor: cells[headerIndexes['setor']] || 'Não Especificado',
          pedido: cells[headerIndexes['pedido']] || 'Sem Pedido',
          observacao: cells[headerIndexes['observacao']] || '',
          pagoEm: pagoEmVal,
          mes: parseInt(cells[headerIndexes['mes']], 10) || (dateObj.getMonth() + 1),
          categoria: cells[headerIndexes['categoria']] || 'Outros',
          precoMedio: parseNumber(cells[headerIndexes['precomedio']]),
          // Coluna L ("Tempo"): minutos gastos na retirada, preenchido só na
          // primeira linha de cada lote de itens de um mesmo pedido.
          tempoRetiradaMinutos: headerIndexes['tempo'] !== undefined ? parseNumber(cells[headerIndexes['tempo']]) : 0
        });
      }
    }

    // --- SINCRO: Mescla dados do LocalStorage ---
    let localWithdrawals = getLocalWithdrawals();
    if (localWithdrawals.length > 0) {
      // Filtra itens do localStorage que ainda NÃO foram publicados no CSV
      const newLocalWithdrawals = localWithdrawals.filter(localItem => {
        const alreadyInCsv = rawData.some(csvItem =>
          csvItem.produto === localItem.produto &&
          csvItem.qtd === localItem.qtd &&
          csvItem.pedido === localItem.pedido &&
          csvItem.setor === localItem.setor &&
          csvItem.dataStr === localItem.dataStr
        );
        return !alreadyInCsv;
      });

      // Se alguns itens já foram publicados no CSV, atualiza o localStorage limpando-os
      if (newLocalWithdrawals.length !== localWithdrawals.length) {
        localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(newLocalWithdrawals));
      }

      rawData = [...rawData, ...newLocalWithdrawals];
    }

    if (rawData.length === 0) {
      throw new Error("Nenhum registro foi processado corretamente.");
    }

    // Renderiza a interface
    populateFilters();
    applyFilters();
    updateLastUpdatedTime();
    populateFormSectors();
    populateConsumoLimiteSetorFilter();
    renderConsumoLimiteSetor();
    refreshPimsKpis();

  } catch (error) {
    console.error("Erro no processamento dos dados do Dashboard:", error);
    showError(error.message);
  } finally {
    showLoading(false);
  }
}

// --- INTERFACE DE NAVEGAÇÃO E NAVEGAÇÃO ---

function switchTab(tabName) {
  // Reforço de segurança: visitante não tem acesso às abas de Retirada e Entrada,
  // nem à de Ponto de Pedido/Mapeamento CATMAT (só o perfil administrador), mesmo
  // que algo tente disparar switchTab diretamente para elas.
  if (currentUserRole === 'visitante' && (tabName === 'retirada' || tabName === 'entrada' || tabName === 'pontopedido' || tabName === 'catmatmapeamento' || tabName === 'relatorios')) {
    tabName = 'dashboard';
  }

  const menuDashboard = document.getElementById('menuDashboard');
  const menuRetirada = document.getElementById('menuRetirada');
  const menuEntrada = document.getElementById('menuEntrada');
  const menuEstoque = document.getElementById('menuEstoque');
  const menuLiberacao = document.getElementById('menuLiberacao');
  const menuPontoPedido = document.getElementById('menuPontoPedido');
  const menuCatmatMapeamento = document.getElementById('menuCatmatMapeamento');
  const menuRelatorios = document.getElementById('menuRelatorios');
  const viewDashboard = document.getElementById('viewDashboard');
  const viewRetirada = document.getElementById('viewRetirada');
  const viewEntrada = document.getElementById('viewEntrada');
  const viewEstoque = document.getElementById('viewEstoque');
  const viewLiberacao = document.getElementById('viewLiberacao');
  const viewPontoPedido = document.getElementById('viewPontoPedido');
  const viewCatmatMapeamento = document.getElementById('viewCatmatMapeamento');
  const viewRelatorios = document.getElementById('viewRelatorios');

  menuDashboard.classList.remove('active');
  menuRetirada.classList.remove('active');
  menuEntrada.classList.remove('active');
  menuEstoque.classList.remove('active');
  menuLiberacao.classList.remove('active');
  menuPontoPedido.classList.remove('active');
  menuCatmatMapeamento.classList.remove('active');
  menuRelatorios.classList.remove('active');
  viewDashboard.classList.add('hidden');
  viewRetirada.classList.add('hidden');
  viewEntrada.classList.add('hidden');
  viewEstoque.classList.add('hidden');
  viewLiberacao.classList.add('hidden');
  viewPontoPedido.classList.add('hidden');
  viewCatmatMapeamento.classList.add('hidden');
  viewRelatorios.classList.add('hidden');

  if (tabName === 'dashboard') {
    menuDashboard.classList.add('active');
    viewDashboard.classList.remove('hidden');

    // Força redibujo dos gráficos ao abrir
    updateCharts();
    carregarAlertaPontoPedidoDashboard();
  } else if (tabName === 'retirada') {
    menuRetirada.classList.add('active');
    viewRetirada.classList.remove('hidden');
    resetWithdrawalForm();
    showRetiradaScreen('categories');
    stockLevelsFetchPromise = fetchStockLevels();
    renderRetiradaHistorico();
  } else if (tabName === 'entrada') {
    menuEntrada.classList.add('active');
    viewEntrada.classList.remove('hidden');
    openEntradaForm();
  } else if (tabName === 'estoque') {
    menuEstoque.classList.add('active');
    viewEstoque.classList.remove('hidden');
    showEstoqueScreen('categories');
    stockLevelsFetchPromise = fetchStockLevels();
  } else if (tabName === 'liberacao') {
    menuLiberacao.classList.add('active');
    viewLiberacao.classList.remove('hidden');
    fetchLiberacaoCards();
  } else if (tabName === 'pontopedido') {
    menuPontoPedido.classList.add('active');
    viewPontoPedido.classList.remove('hidden');
    carregarPontoPedidoDados();
  } else if (tabName === 'catmatmapeamento') {
    menuCatmatMapeamento.classList.add('active');
    viewCatmatMapeamento.classList.remove('hidden');
    stockLevelsFetchPromise = fetchStockLevels();
    carregarFilaRevisaoCatmat();
  } else if (tabName === 'relatorios') {
    menuRelatorios.classList.add('active');
    viewRelatorios.classList.remove('hidden');
    populateRelatorioFilters();
    applyRelatorioFilters();
  }
}

function setSidebarCollapsed(collapsed) {
  document.body.classList.toggle('sidebar-collapsed', collapsed);
  localStorage.setItem(SIDEBAR_COLLAPSE_KEY, collapsed ? '1' : '0');

  const btn = document.getElementById('btnToggleSidebar');
  if (btn) {
    const label = collapsed ? 'Expandir menu' : 'Recolher menu';
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
}

function initSidebarToggle() {
  const btn = document.getElementById('btnToggleSidebar');
  if (!btn) return;

  setSidebarCollapsed(localStorage.getItem(SIDEBAR_COLLAPSE_KEY) === '1');

  btn.addEventListener('click', () => {
    setSidebarCollapsed(!document.body.classList.contains('sidebar-collapsed'));
  });
}

function showRetiradaScreen(screen) {
  const categorySelection = document.getElementById('retiradaCategorySelection');
  const formSection = document.getElementById('retiradaFormSection');

  if (screen === 'categories') {
    categorySelection.classList.remove('hidden');
    formSection.classList.add('hidden');
  } else if (screen === 'form') {
    categorySelection.classList.add('hidden');
    formSection.classList.remove('hidden');
  }
}

// --- FILTROS DE DASHBOARD ---

function populateFilters() {
  const monthSelect = document.getElementById('filterMonth');
  const sectorSelect = document.getElementById('filterSector');
  const categorySelect = document.getElementById('filterCategory');

  monthSelect.innerHTML = '<option value="all">Todos os Meses</option>';
  sectorSelect.innerHTML = '<option value="all">Todos os Setores</option>';
  categorySelect.innerHTML = '<option value="all">Todas as Categorias</option>';

  const uniqueMonths = [...new Set(rawData.map(item => item.mes))].sort((a, b) => a - b);
  uniqueMonths.forEach(m => {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = MONTH_NAMES[m] || `Mês ${m}`;
    monthSelect.appendChild(opt);
  });

  const uniqueSectors = [...new Set(rawData.map(item => item.setor))].sort();
  uniqueSectors.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s;
    opt.textContent = s;
    sectorSelect.appendChild(opt);
  });

  const uniqueCategories = [...new Set(rawData.map(item => item.categoria))].sort();
  uniqueCategories.forEach(c => {
    const opt = document.createElement('option');
    opt.value = c;
    opt.textContent = c;
    categorySelect.appendChild(opt);
  });

  const dates = rawData.map(item => item.filterDate);
  if (dates.length > 0) {
    const minDate = new Date(Math.min(...dates));
    const maxDate = new Date(Math.max(...dates));

    const toISODate = (d) => {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    };

    document.getElementById('filterDateStart').value = toISODate(minDate);
    document.getElementById('filterDateEnd').value = toISODate(maxDate);
  }
}

function applyFilters() {
  const dateStartVal = document.getElementById('filterDateStart').value;
  const dateEndVal = document.getElementById('filterDateEnd').value;
  const monthVal = document.getElementById('filterMonth').value;
  const sectorVal = document.getElementById('filterSector').value;
  const categoryVal = document.getElementById('filterCategory').value;

  const start = dateStartVal ? new Date(dateStartVal + 'T00:00:00') : null;
  const end = dateEndVal ? new Date(dateEndVal + 'T23:59:59') : null;

  currentFilteredData = rawData.filter(item => {
    if (start && item.filterDate < start) return false;
    if (end && item.filterDate > end) return false;
    if (monthVal !== 'all' && item.mes.toString() !== monthVal) return false;
    if (sectorVal !== 'all' && item.setor !== sectorVal) return false;
    if (categoryVal !== 'all' && item.categoria !== categoryVal) return false;
    return true;
  });

  updateKPIs();
  updateCharts();
}

// --- ABA RELATÓRIOS: mesmos filtros do Dashboard, numa lista exportável em PDF ---

let currentRelatorioFilteredData = [];

/** Igual a populateFilters, mas pros campos próprios da aba Relatórios — preserva a seleção ao reabrir a aba (não reseta pra "Todos" toda vez). */
function populateRelatorioFilters() {
  const monthSelect = document.getElementById('relatorioFilterMonth');
  const sectorSelect = document.getElementById('relatorioFilterSector');
  const categorySelect = document.getElementById('relatorioFilterCategory');

  const prevMonth = monthSelect.value;
  const prevSector = sectorSelect.value;
  const prevCategory = categorySelect.value;

  monthSelect.innerHTML = '<option value="all">Todos os Meses</option>';
  sectorSelect.innerHTML = '<option value="all">Todos os Setores</option>';
  categorySelect.innerHTML = '<option value="all">Todas as Categorias</option>';

  const uniqueMonths = [...new Set(rawData.map(item => item.mes))].sort((a, b) => a - b);
  uniqueMonths.forEach(m => {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = MONTH_NAMES[m] || `Mês ${m}`;
    monthSelect.appendChild(opt);
  });

  const uniqueSectors = [...new Set(rawData.map(item => item.setor))].sort();
  uniqueSectors.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s;
    opt.textContent = s;
    sectorSelect.appendChild(opt);
  });

  const uniqueCategories = [...new Set(rawData.map(item => item.categoria))].sort();
  uniqueCategories.forEach(c => {
    const opt = document.createElement('option');
    opt.value = c;
    opt.textContent = c;
    categorySelect.appendChild(opt);
  });

  monthSelect.value = [...monthSelect.options].some(o => o.value === prevMonth) ? prevMonth : 'all';
  sectorSelect.value = [...sectorSelect.options].some(o => o.value === prevSector) ? prevSector : 'all';
  categorySelect.value = [...categorySelect.options].some(o => o.value === prevCategory) ? prevCategory : 'all';

  // Data inicial/final só é preenchida na primeira vez que a aba abre nesta sessão.
  if (!document.getElementById('relatorioFilterDateStart').value) {
    const dates = rawData.map(item => item.filterDate);
    if (dates.length > 0) {
      const minDate = new Date(Math.min(...dates));
      const maxDate = new Date(Math.max(...dates));
      const toISODate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      document.getElementById('relatorioFilterDateStart').value = toISODate(minDate);
      document.getElementById('relatorioFilterDateEnd').value = toISODate(maxDate);
    }
  }
}

/** Igual a applyFilters, só que lê os campos da aba Relatórios e alimenta a lista/PDF em vez dos KPIs/gráficos do Dashboard. */
function applyRelatorioFilters() {
  const dateStartVal = document.getElementById('relatorioFilterDateStart').value;
  const dateEndVal = document.getElementById('relatorioFilterDateEnd').value;
  const monthVal = document.getElementById('relatorioFilterMonth').value;
  const sectorVal = document.getElementById('relatorioFilterSector').value;
  const categoryVal = document.getElementById('relatorioFilterCategory').value;

  const start = dateStartVal ? new Date(dateStartVal + 'T00:00:00') : null;
  const end = dateEndVal ? new Date(dateEndVal + 'T23:59:59') : null;

  currentRelatorioFilteredData = rawData.filter(item => {
    if (start && item.filterDate < start) return false;
    if (end && item.filterDate > end) return false;
    if (monthVal !== 'all' && item.mes.toString() !== monthVal) return false;
    if (sectorVal !== 'all' && item.setor !== sectorVal) return false;
    if (categoryVal !== 'all' && item.categoria !== categoryVal) return false;
    return true;
  });

  renderRelatorioTable();
}

function renderRelatorioTable() {
  const tbody = document.getElementById('relatorioTableBody');
  const contador = document.getElementById('relatorioContador');

  const rows = currentRelatorioFilteredData.slice()
    .sort((a, b) => b.filterDate - a.filterDate || a.produto.localeCompare(b.produto));

  contador.textContent = `${rows.length.toLocaleString('pt-BR')} ${rows.length === 1 ? 'item' : 'itens'}`;

  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: var(--text-secondary); padding: 2rem;">Nenhum item encontrado para esses filtros</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map(item => `
    <tr>
      <td>${item.dataStr || '—'}</td>
      <td style="font-weight: 600; color: var(--text-primary);">${item.produto}</td>
      <td style="text-align: center;">${formatDataLabelValue(item.qtd)}</td>
      <td>${item.un || '—'}</td>
      <td>${item.setor || '—'}</td>
      <td>${item.categoria || '—'}</td>
      <td>${item.pedido || '—'}</td>
    </tr>
  `).join('');
}

function exportRelatorioPDF() {
  if (currentRelatorioFilteredData.length === 0) {
    showToast("Nenhum item para exportar com esses filtros.", "warning");
    return;
  }

  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();

  const now = new Date();
  const generatedAt = `${now.toLocaleDateString('pt-BR')} ${now.toLocaleTimeString('pt-BR')}`;

  const monthVal = document.getElementById('relatorioFilterMonth').value;
  const sectorVal = document.getElementById('relatorioFilterSector').value;
  const categoryVal = document.getElementById('relatorioFilterCategory').value;
  const dateStartVal = document.getElementById('relatorioFilterDateStart').value;
  const dateEndVal = document.getElementById('relatorioFilterDateEnd').value;

  doc.setFontSize(16);
  doc.setTextColor(15, 23, 42);
  doc.text('Relatório de Itens Retirados do Estoque', 14, 18);

  doc.setFontSize(9.5);
  doc.setTextColor(71, 85, 105);
  const periodo = `Período: ${dateStartVal ? formatSupabaseDateBR(dateStartVal) : '—'} a ${dateEndVal ? formatSupabaseDateBR(dateEndVal) : '—'}`;
  const filtros = `Mês: ${monthVal === 'all' ? 'Todos' : (MONTH_NAMES[monthVal] || monthVal)}  •  Setor: ${sectorVal === 'all' ? 'Todos' : sectorVal}  •  Categoria: ${categoryVal === 'all' ? 'Todas' : categoryVal}`;
  doc.text(periodo, 14, 25);
  doc.text(filtros, 14, 30.5);
  doc.text(`Gerado em: ${generatedAt}`, 14, 36);

  const rows = currentRelatorioFilteredData.slice()
    .sort((a, b) => b.filterDate - a.filterDate || a.produto.localeCompare(b.produto));

  const tableBody = rows.map(item => [
    item.dataStr || '—',
    item.produto,
    formatDataLabelValue(item.qtd),
    item.un || '—',
    item.setor || '—',
    item.categoria || '—',
    item.pedido || '—'
  ]);

  doc.autoTable({
    startY: 41,
    head: [['Data', 'Produto', 'Qtd', 'Unidade', 'Setor', 'Categoria', 'Pedido']],
    body: tableBody,
    styles: { font: 'helvetica', fontSize: 8, cellPadding: 2.5 },
    headStyles: { fillColor: [37, 99, 235], textColor: 255, fontStyle: 'bold' },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    columnStyles: { 2: { halign: 'center' } }
  });

  const fileDate = now.toISOString().split('T')[0];
  doc.save(`Relatorio_Retiradas_${fileDate}.pdf`);
}

/** Mesma lista/filtros do exportRelatorioPDF, só que em .xlsx (SheetJS, window.XLSX) em vez de PDF — mesmo padrão já usado no Apêndice II do Ponto de Compra. */
function exportRelatorioXlsx() {
  if (currentRelatorioFilteredData.length === 0) {
    showToast("Nenhum item para exportar com esses filtros.", "warning");
    return;
  }

  const now = new Date();
  const generatedAt = `${now.toLocaleDateString('pt-BR')} ${now.toLocaleTimeString('pt-BR')}`;

  const monthVal = document.getElementById('relatorioFilterMonth').value;
  const sectorVal = document.getElementById('relatorioFilterSector').value;
  const categoryVal = document.getElementById('relatorioFilterCategory').value;
  const dateStartVal = document.getElementById('relatorioFilterDateStart').value;
  const dateEndVal = document.getElementById('relatorioFilterDateEnd').value;

  const rows = currentRelatorioFilteredData.slice()
    .sort((a, b) => b.filterDate - a.filterDate || a.produto.localeCompare(b.produto));

  const linhas = [];
  linhas.push(['Relatório de Itens Retirados do Estoque']);
  linhas.push([`Período: ${dateStartVal ? formatSupabaseDateBR(dateStartVal) : '—'} a ${dateEndVal ? formatSupabaseDateBR(dateEndVal) : '—'}`]);
  linhas.push([`Mês: ${monthVal === 'all' ? 'Todos' : (MONTH_NAMES[monthVal] || monthVal)}  •  Setor: ${sectorVal === 'all' ? 'Todos' : sectorVal}  •  Categoria: ${categoryVal === 'all' ? 'Todas' : categoryVal}`]);
  linhas.push([`Gerado em: ${generatedAt}`]);
  linhas.push([]);
  linhas.push(['Data', 'Produto', 'Qtd', 'Unidade', 'Setor', 'Categoria', 'Pedido']);
  rows.forEach(item => {
    linhas.push([
      item.dataStr || '—',
      item.produto,
      Number(item.qtd) || 0,
      item.un || '—',
      item.setor || '—',
      item.categoria || '—',
      item.pedido || '—'
    ]);
  });

  const ws = XLSX.utils.aoa_to_sheet(linhas);
  ws['!cols'] = [{ wch: 10 }, { wch: 45 }, { wch: 10 }, { wch: 10 }, { wch: 22 }, { wch: 18 }, { wch: 16 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Relatório');
  const arrayBuffer = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  const blob = new Blob([arrayBuffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });

  const fileDate = now.toISOString().split('T')[0];
  baixarBlobComoArquivo(blob, `Relatorio_Retiradas_${fileDate}.xlsx`);
}

function populateFormSectors() {
  const formSector = document.getElementById('formSector');
  formSector.innerHTML = '<option value="">Selecione o setor...</option>';

  const uniqueSectors = [...new Set(rawData.map(item => item.setor))].sort();
  uniqueSectors.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s;
    opt.textContent = s;
    formSector.appendChild(opt);
  });
}

// --- RENDERIZAÇÃO DE INDICADORES (KPIs) ---

function updateKPIs() {
  const totalItems = currentFilteredData.reduce((acc, item) => acc + item.qtd, 0);
  document.getElementById('kpiTotalItems').textContent = formatDataLabelValue(totalItems);

  const uniqueOrders = new Set(currentFilteredData.map(item => item.pedido).filter(p => p && p !== 'Sem Pedido'));
  document.getElementById('kpiTotalOrders').textContent = uniqueOrders.size.toLocaleString('pt-BR');

  const uniqueSectors = new Set(currentFilteredData.map(item => item.setor));
  document.getElementById('kpiTotalSectors').textContent = uniqueSectors.size.toLocaleString('pt-BR');

  const uniqueCategories = new Set(currentFilteredData.map(item => item.categoria));
  document.getElementById('kpiTotalCategories').textContent = uniqueCategories.size.toLocaleString('pt-BR');

  const totalMinutos = currentFilteredData.reduce((acc, item) => acc + (Number(item.tempoRetiradaMinutos) || 0), 0);
  const totalHoras = totalMinutos / 60;
  document.getElementById('kpiTempoAlocado').textContent =
    totalHoras.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + ' h';

  // Retiradas lançadas manualmente na aba Retirada (observacao = "Retirada
  // manual", gravada por submitWithdrawalForm) em vez de aprovadas via
  // Liberação — mesmo critério de "pedido distinto" de Total de Pedidos,
  // acima, só que restrito a essas. Pedido é campo obrigatório no
  // formulário de Retirada, então serve como identificador de "uma
  // operação de retirada" sem precisar de outra coluna.
  const retrabalhoPedidos = new Set(
    currentFilteredData
      .filter(item => item.observacao === 'Retirada manual')
      .map(item => item.pedido)
      .filter(p => p && p !== 'Sem Pedido')
  );
  document.getElementById('kpiRetrabalho').textContent = retrabalhoPedidos.size.toLocaleString('pt-BR');
}

/**
 * KPIs dos PIMs (card "PIMs Pendentes de Registro"/"...de Aprovação") —
 * lêem liberacaoCards, mesmo array usado pelo Kanban de Liberação
 * (fetchLiberacaoCards). "Pendente de registro" = já Liberados mas a
 * retirada ainda não foi registrada no Estoque (registradoNoEstoqueEm
 * vazio); "pendente de aprovação" = qualquer etapa antes de Liberados
 * (Setor/Encarregado/Imediato). Função pura, só lê o array — quem muda
 * liberacaoCards (fetchLiberacaoCards) chama isso de novo pra atualizar
 * os cards.
 */
function renderPimsKpis() {
  const elRegistro = document.getElementById('kpiPimsPendentesRegistro');
  const elAprovacao = document.getElementById('kpiPimsPendentesAprovacao');
  if (!elRegistro || !elAprovacao) return;

  const pendentesRegistro = liberacaoCards.filter(c => c.status === 'Liberados' && !c.registradoNoEstoqueEm).length;
  const pendentesAprovacao = liberacaoCards.filter(c => c.status !== 'Liberados').length;

  elRegistro.textContent = pendentesRegistro.toLocaleString('pt-BR');
  elAprovacao.textContent = pendentesAprovacao.toLocaleString('pt-BR');
}

/**
 * Busca liberacaoCards especificamente pro Dashboard — ao contrário de
 * fetchLiberacaoCards (que só roda quando a aba Liberação é aberta), os
 * cards de PIM do Dashboard precisam de dado mesmo que o usuário nunca
 * tenha visitado aquela aba na sessão. Silenciosa (sem showLoading nem
 * toast de erro) pra não competir com o carregamento principal do
 * Dashboard — é um indicador a mais, não o dado principal da tela.
 */
async function refreshPimsKpis() {
  try {
    const data = await supabaseSelectAll('liberacao');
    liberacaoCards = (data || []).map(mapLiberacaoRowToCard);
  } catch (error) {
    console.error("Erro ao buscar PIMs para os indicadores do Dashboard:", error);
  }
  renderPimsKpis();
}

// --- INTEGRAÇÃO COM CHART.JS ---

if (typeof ChartDataLabels !== 'undefined') {
  Chart.register(ChartDataLabels);
}

function formatDataLabelValue(value) {
  return Math.ceil(Number(value) || 0).toLocaleString('pt-BR');
}

/**
 * Quebra um rótulo longo (nome de produto/setor) em várias linhas, em vez de
 * deixar o Chart.js cortá-lo com "..." quando não cabe no espaço do eixo —
 * o mesmo problema que já resolvemos nas tabelas (quebrar em vez de cortar),
 * só que aqui a "quebra" vira múltiplas linhas de rótulo, já que um gráfico
 * não tem como rolar texto. Usado via ticks.callback nos eixos de categoria
 * (nomes de produto/setor); eixos numéricos/de data não precisam disso.
 */
function wrapChartLabel(label, maxLineLength = 16, maxLines = 3) {
  const text = String(label == null ? '' : label).trim();
  if (!text || text.length <= maxLineLength) return text;

  const words = text.split(/\s+/);
  const lines = [];
  let currentLine = '';

  words.forEach(word => {
    const candidate = currentLine ? `${currentLine} ${word}` : word;
    if (candidate.length > maxLineLength && currentLine && lines.length < maxLines - 1) {
      lines.push(currentLine);
      currentLine = word;
    } else {
      currentLine = candidate;
    }
  });
  if (currentLine) lines.push(currentLine);

  return lines;
}

/**
 * Callback padrão de ticks.callback para eixos de categoria (nomes de
 * produto/setor) — usa wrapChartLabel() em cima do rótulo real do tick.
 */
function wrappedTickLabel(value) {
  return wrapChartLabel(this.getLabelForValue(value));
}

function updateChart(canvasId, type, labels, datasets, options = {}) {
  if (chartInstances[canvasId]) {
    chartInstances[canvasId].destroy();
  }

  const canvas = document.getElementById(canvasId);
  if (!canvas) return;

  const ctx = canvas.getContext('2d');

  const defaultPlugins = {
    legend: {
      display: type === 'doughnut',
      labels: { font: { family: 'Inter', size: 11, weight: '500' } }
    },
    tooltip: {
      titleFont: { family: 'Inter', size: 12, weight: 'bold' },
      bodyFont: { family: 'Inter', size: 12 }
    },
    datalabels: {
      display: false
    }
  };

  const mergedOptions = Object.assign({
    responsive: true,
    maintainAspectRatio: false
  }, options);
  mergedOptions.plugins = Object.assign({}, defaultPlugins, options.plugins);

  chartInstances[canvasId] = new Chart(ctx, {
    type: type,
    data: {
      labels: labels,
      datasets: datasets
    },
    options: mergedOptions
  });
}

function updateCharts() {
  // 1. Linha do Tempo
  const timelineData = {};
  currentFilteredData.forEach(item => {
    const key = item.data.toISOString().split('T')[0];
    timelineData[key] = (timelineData[key] || 0) + item.qtd;
  });
  const sortedDates = Object.keys(timelineData).sort();
  const timelineLabels = sortedDates.map(dStr => {
    const d = new Date(dStr + 'T00:00:00');
    return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  });
  const timelineValues = sortedDates.map(d => timelineData[d]);

  updateChart('chartTimeline', 'line', timelineLabels, [{
    label: 'Volume de Itens',
    data: timelineValues,
    borderColor: '#2563eb',
    backgroundColor: 'rgba(37, 99, 235, 0.05)',
    fill: true,
    tension: 0.3,
    borderWidth: 2,
    pointRadius: timelineValues.length > 30 ? 0 : 3,
    pointHoverRadius: 6
  }], {
    layout: {
      padding: { top: 20 }
    },
    scales: {
      y: { grid: { color: 'rgba(226, 232, 240, 0.4)' }, ticks: { font: { family: 'Inter' } } },
      x: { grid: { display: false }, ticks: { font: { family: 'Inter' } } }
    },
    plugins: {
      datalabels: {
        display: timelineValues.length <= 30,
        align: 'top',
        anchor: 'end',
        offset: 4,
        clamp: true,
        color: '#2563eb',
        font: { family: 'Inter', size: 10, weight: '600' },
        formatter: formatDataLabelValue
      }
    }
  });

  // 2. Top 10 Produtos
  const productQuantities = {};
  currentFilteredData.forEach(item => {
    productQuantities[item.produto] = (productQuantities[item.produto] || 0) + item.qtd;
  });
  const topProducts = Object.entries(productQuantities)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);
  const prodLabels = topProducts.map(p => p[0]);
  const prodValues = topProducts.map(p => p[1]);

  updateChart('chartTopProducts', 'bar', prodLabels, [{
    label: 'Itens Solicitados',
    data: prodValues,
    backgroundColor: '#0d9488',
    borderRadius: 4,
    barThickness: 14
  }], {
    indexAxis: 'y',
    layout: {
      padding: { right: 32 }
    },
    scales: {
      x: { grid: { color: 'rgba(226, 232, 240, 0.4)' }, ticks: { font: { family: 'Inter' } } },
      y: { grid: { display: false }, ticks: { font: { family: 'Inter' }, callback: wrappedTickLabel } }
    },
    plugins: {
      datalabels: {
        display: true,
        align: 'end',
        anchor: 'end',
        offset: 4,
        clamp: true,
        color: '#0d9488',
        font: { family: 'Inter', size: 11, weight: '600' },
        formatter: formatDataLabelValue
      }
    }
  });

  // 3. Distribuição por Categoria
  const categoryData = {};
  currentFilteredData.forEach(item => {
    categoryData[item.categoria] = (categoryData[item.categoria] || 0) + item.qtd;
  });
  const sortedCategories = Object.entries(categoryData).sort((a, b) => b[1] - a[1]);
  const catLabels = sortedCategories.map(c => c[0]);
  const catValues = sortedCategories.map(c => c[1]);

  updateChart('chartCategories', 'doughnut', catLabels, [{
    data: catValues,
    backgroundColor: ['#2563eb', '#8b5cf6', '#10b981', '#f59e0b', '#ec4899', '#64748b', '#0d9488', '#f43f5e'],
    borderWidth: 2,
    borderColor: '#ffffff'
  }], {
    layout: {
      padding: 16
    },
    plugins: {
      legend: {
        position: 'right',
        labels: { font: { family: 'Inter', size: 10 } }
      },
      datalabels: {
        display: true,
        clamp: true,
        color: '#ffffff',
        font: { family: 'Inter', size: 11, weight: '700' },
        formatter: formatDataLabelValue
      }
    }
  });

  // 4. Consumo por Setor
  const sectorData = {};
  currentFilteredData.forEach(item => {
    sectorData[item.setor] = (sectorData[item.setor] || 0) + item.qtd;
  });
  const topSectors = Object.entries(sectorData)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);
  const secLabels = topSectors.map(s => s[0]);
  const secValues = topSectors.map(s => s[1]);

  updateChart('chartSectors', 'bar', secLabels, [{
    label: 'Itens por Setor',
    data: secValues,
    backgroundColor: '#8b5cf6',
    borderRadius: 4,
    barThickness: 16
  }], {
    layout: {
      padding: { top: 20 }
    },
    scales: {
      y: { grid: { color: 'rgba(226, 232, 240, 0.4)' }, ticks: { font: { family: 'Inter' } } },
      x: { grid: { display: false }, ticks: { font: { family: 'Inter' }, callback: wrappedTickLabel } }
    },
    plugins: {
      datalabels: {
        display: true,
        align: 'end',
        anchor: 'end',
        offset: 4,
        clamp: true,
        color: '#8b5cf6',
        font: { family: 'Inter', size: 11, weight: '600' },
        formatter: formatDataLabelValue
      }
    }
  });

  // 5. Pedidos por Setor (quantidade de pedidos distintos, não de itens),
  // respeitando os mesmos filtros ativos do Dashboard, em ordem decrescente.
  const ordersBySector = {};
  currentFilteredData.forEach(item => {
    if (!item.pedido || item.pedido === 'Sem Pedido') return;
    if (!ordersBySector[item.setor]) {
      ordersBySector[item.setor] = new Set();
    }
    ordersBySector[item.setor].add(item.pedido);
  });
  const sortedOrdersBySector = Object.entries(ordersBySector)
    .map(([setor, pedidos]) => [setor, pedidos.size])
    .sort((a, b) => b[1] - a[1]);
  const orderSecLabels = sortedOrdersBySector.map(s => s[0]);
  const orderSecValues = sortedOrdersBySector.map(s => s[1]);

  updateChart('chartOrdersBySector', 'bar', orderSecLabels, [{
    label: 'Pedidos por Setor',
    data: orderSecValues,
    backgroundColor: '#f59e0b',
    borderRadius: 4,
    barThickness: 16
  }], {
    layout: {
      padding: { top: 20 }
    },
    scales: {
      y: { grid: { color: 'rgba(226, 232, 240, 0.4)' }, ticks: { font: { family: 'Inter' }, precision: 0 } },
      x: { grid: { display: false }, ticks: { font: { family: 'Inter' }, callback: wrappedTickLabel } }
    },
    plugins: {
      datalabels: {
        display: true,
        align: 'end',
        anchor: 'end',
        offset: 4,
        clamp: true,
        color: '#f59e0b',
        font: { family: 'Inter', size: 11, weight: '600' },
        formatter: formatDataLabelValue
      }
    }
  });
}

// --- PAINEL DE CONSUMO LIMITE POR SETOR ---

function populateConsumoLimiteSetorFilter() {
  const select = document.getElementById('consumoLimiteSetorFilter');
  const previousValue = select.value;
  select.innerHTML = '<option value="">Selecione um setor...</option>';

  const uniqueSectors = [...new Set(rawData.map(item => item.setor))].sort();
  uniqueSectors.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s;
    opt.textContent = s;
    select.appendChild(opt);
  });

  if (uniqueSectors.includes(previousValue)) {
    select.value = previousValue;
  }
}

/**
 * Calcula, para cada produto já consumido por um setor, a média mensal dos
 * últimos meses anteriores ao atual (com dados na base, até 3), o quanto já
 * foi retirado no mês atual, e o quanto ainda resta dentro dessa média.
 * Retorna um objeto { produto: { average, consumedThisMonth, remaining } }.
 */
function computeConsumoLimiteForSector(setor) {
  if (!setor) return {};

  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth(); // 0-11

  // Últimos 3 meses anteriores ao mês presente (sem incluir o mês presente)
  const priorMonths = [1, 2, 3].map(offset => {
    const d = new Date(currentYear, currentMonth - offset, 1);
    return { year: d.getFullYear(), month: d.getMonth() };
  });

  const sectorItems = rawData.filter(item => item.setor === setor);

  const priorMonthsSumByProduct = {};
  const currentMonthSumByProduct = {};

  sectorItems.forEach(item => {
    const itemYear = item.data.getFullYear();
    const itemMonth = item.data.getMonth();

    if (itemYear === currentYear && itemMonth === currentMonth) {
      currentMonthSumByProduct[item.produto] = (currentMonthSumByProduct[item.produto] || 0) + item.qtd;
    } else if (priorMonths.some(m => m.year === itemYear && m.month === itemMonth)) {
      priorMonthsSumByProduct[item.produto] = (priorMonthsSumByProduct[item.produto] || 0) + item.qtd;
    }
  });

  // A média divide pela quantidade de meses anteriores que realmente têm dados
  // na base para este setor (até 3), não sempre por 3.
  const monthsWithData = priorMonths.filter(m =>
    sectorItems.some(item => item.data.getFullYear() === m.year && item.data.getMonth() === m.month)
  ).length;
  const averageDivisor = monthsWithData > 0 ? monthsWithData : 1;

  const allProducts = new Set([
    ...Object.keys(priorMonthsSumByProduct),
    ...Object.keys(currentMonthSumByProduct)
  ]);

  const result = {};
  allProducts.forEach(produto => {
    const average = (priorMonthsSumByProduct[produto] || 0) / averageDivisor;
    const consumedThisMonth = currentMonthSumByProduct[produto] || 0;
    const remaining = Math.max(average - consumedThisMonth, 0);
    result[produto] = { average, consumedThisMonth, remaining };
  });

  return result;
}

function renderConsumoLimiteSetor() {
  const setor = document.getElementById('consumoLimiteSetorFilter').value;
  const tbody = document.getElementById('consumoLimiteSetorTableBody');
  tbody.innerHTML = '';

  if (!setor) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: var(--text-secondary); padding: 2rem;">Selecione um setor para consultar</td></tr>`;
    return;
  }

  const limiteInfo = computeConsumoLimiteForSector(setor);
  const rows = Object.keys(limiteInfo)
    .map(produto => ({ produto, ...limiteInfo[produto] }))
    .sort((a, b) => a.produto.localeCompare(b.produto));

  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: var(--text-secondary); padding: 2rem;">Nenhum consumo encontrado para este setor</td></tr>`;
    return;
  }

  rows.forEach(row => {
    const tr = document.createElement('tr');
    const limitReached = row.consumedThisMonth >= row.average;
    const weeklyAverage = row.average / 4;

    tr.innerHTML = `
      <td style="font-weight: 600; color: var(--text-primary);">${row.produto}</td>
      <td style="text-align: center;">${formatDataLabelValue(row.average)}</td>
      <td style="text-align: center;">${formatDataLabelValue(weeklyAverage)}</td>
      <td style="text-align: center;">${formatDataLabelValue(row.consumedThisMonth)}</td>
      <td style="text-align: center; font-weight: 600; color: ${limitReached ? 'var(--color-danger)' : 'var(--color-success)'};">${formatDataLabelValue(row.remaining)}</td>
    `;
    tbody.appendChild(tr);
  });
}

function exportConsumoLimiteSetorPDF() {
  const setor = document.getElementById('consumoLimiteSetorFilter').value;

  if (!setor) {
    showToast("Selecione um setor antes de extrair o PDF.", "error");
    return;
  }

  const limiteInfo = computeConsumoLimiteForSector(setor);
  const rows = Object.keys(limiteInfo)
    .map(produto => ({ produto, ...limiteInfo[produto] }))
    .sort((a, b) => a.produto.localeCompare(b.produto));

  if (rows.length === 0) {
    showToast("Nenhum consumo encontrado para este setor.", "warning");
    return;
  }

  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();

  const now = new Date();
  const generatedAt = `${now.toLocaleDateString('pt-BR')} ${now.toLocaleTimeString('pt-BR')}`;

  doc.setFontSize(16);
  doc.setTextColor(15, 23, 42);
  doc.text('Consumo Médio do Setor / Limite para Retirada', 14, 18);

  doc.setFontSize(11);
  doc.setTextColor(71, 85, 105);
  doc.text(`Setor: ${setor}`, 14, 26);
  doc.text(`Gerado em: ${generatedAt}`, 14, 32);

  const tableBody = rows.map(row => [
    row.produto,
    formatDataLabelValue(row.average),
    formatDataLabelValue(row.average / 4),
    formatDataLabelValue(row.consumedThisMonth),
    formatDataLabelValue(row.remaining)
  ]);

  doc.autoTable({
    startY: 38,
    head: [['Produto', 'Média Mensal (3 meses anteriores)', 'Média Semanal', 'Retirado no Mês Atual', 'Disponível para Retirar']],
    body: tableBody,
    styles: { font: 'helvetica', fontSize: 9, cellPadding: 3, halign: 'center' },
    columnStyles: { 0: { halign: 'left' } },
    headStyles: { fillColor: [37, 99, 235], textColor: 255, fontStyle: 'bold' },
    alternateRowStyles: { fillColor: [248, 250, 252] }
  });

  const fileSafeSetor = setor.replace(/[^a-zA-Z0-9]+/g, '_');
  const fileDate = now.toISOString().split('T')[0];
  doc.save(`Consumo_Limite_${fileSafeSetor}_${fileDate}.pdf`);
}

// --- MÓDULO DE RETIRADA (FORMULÁRIO E LÓGICA) ---

function initializeWithdrawalModule() {
  // Click nos Cards de Categoria
  document.querySelectorAll('#retiradaCategorySelection .category-card').forEach(card => {
    card.addEventListener('click', () => {
      const category = card.getAttribute('data-category');
      openWithdrawalForm(category);
    });
  });

  // Botão Voltar
  document.getElementById('btnGoBackCategories').addEventListener('click', () => {
    showRetiradaScreen('categories');
  });

  // Histórico de Retiradas (busca por pedido + filtro de mês + modal de itens)
  document.getElementById('retiradaHistoricoSearch').addEventListener('input', (e) => {
    retiradaHistoricoSearchQuery = e.target.value;
    retiradaHistoricoPage = 1; // Novo filtro sempre volta pra primeira página
    renderRetiradaHistorico();
  });
  document.getElementById('retiradaHistoricoMesFilter').addEventListener('input', (e) => {
    retiradaHistoricoMesFiltro = e.target.value;
    retiradaHistoricoPage = 1;
    renderRetiradaHistorico();
  });
  document.getElementById('btnFecharRetiradaHistoricoItens').addEventListener('click', fecharRetiradaHistoricoItensModal);
  document.getElementById('retiradaHistoricoItensModal').addEventListener('click', (e) => {
    if (e.target.id === 'retiradaHistoricoItensModal') {
      fecharRetiradaHistoricoItensModal();
    }
  });

  // Botão dropdown multiselect
  const btnSelect = document.getElementById('btnSelectItems');
  const dropdown = document.getElementById('itemsDropdown');

  btnSelect.addEventListener('click', (e) => {
    e.stopPropagation();
    dropdown.classList.toggle('open');
  });

  // Fecha dropdown ao clicar fora
  document.addEventListener('click', (e) => {
    if (!dropdown.contains(e.target) && e.target !== btnSelect && !btnSelect.contains(e.target)) {
      dropdown.classList.remove('open');
    }
  });

  // Input de Busca no dropdown
  document.getElementById('itemsDropdownSearch').addEventListener('input', (e) => {
    renderMultiselectOptions(e.target.value);
  });

  // Botões de Cancelar/Confirmar
  document.getElementById('btnCancelWithdrawal').addEventListener('click', () => {
    showRetiradaScreen('categories');
  });

  document.getElementById('btnSubmitWithdrawal').addEventListener('click', handleWithdrawalFormSubmit);

  // Modal de confirmação (data de pagamento + senha de liberação)
  document.getElementById('btnCancelConfirmModal').addEventListener('click', closeConfirmationModal);
  document.getElementById('btnConfirmWithdrawalPassword').addEventListener('click', handleConfirmWithdrawalPassword);

  document.getElementById('confirmPassword').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleConfirmWithdrawalPassword();
    }
  });

  // Fecha o modal ao clicar fora do card
  document.getElementById('confirmWithdrawalModal').addEventListener('click', (e) => {
    if (e.target.id === 'confirmWithdrawalModal') {
      closeConfirmationModal();
    }
  });

  // Modal de aviso de estoque insuficiente
  document.getElementById('btnCloseInsufficientStockModal').addEventListener('click', closeInsufficientStockModal);
  document.getElementById('insufficientStockModal').addEventListener('click', (e) => {
    if (e.target.id === 'insufficientStockModal') {
      closeInsufficientStockModal();
    }
  });

  // Cronômetro de Tempo de Retirada
  document.getElementById('btnTimerStart').addEventListener('click', handleTimerStart);
  document.getElementById('btnTimerPause').addEventListener('click', handleTimerPause);
  document.getElementById('btnTimerResume').addEventListener('click', handleTimerResume);
  document.getElementById('btnTimerFinish').addEventListener('click', handleTimerFinish);
  document.getElementById('btnTimerReset').addEventListener('click', handleTimerReset);
  document.getElementById('formManualTime').addEventListener('input', handleManualTimeInput);

  // Leitura por Código de Barras
  document.getElementById('btnUseBarcodeScanner').addEventListener('click', openBarcodeScannerModal);
  document.getElementById('btnCancelBarcodeScan').addEventListener('click', closeBarcodeScannerModal);
  document.getElementById('barcodeScannerModal').addEventListener('click', (e) => {
    if (e.target.id === 'barcodeScannerModal') {
      closeBarcodeScannerModal();
    }
  });
  document.getElementById('barcodeScannerInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      processBarcodeScan(e.target.value);
      e.target.value = '';
    }
  });
  document.getElementById('btnConfirmBarcodeScan').addEventListener('click', handleConfirmBarcodeScan);
}

async function openWithdrawalForm(category) {
  selectedCategory = category;
  document.getElementById('selectedCategoryTitle').textContent = category;

  // Limpa estado anterior do formulário
  selectedItemsDetails.clear();
  document.getElementById('itemsDropdownSearch').value = '';
  document.getElementById('formOrderNumber').value = '';
  document.getElementById('formSector').value = '';
  resetWithdrawalTimer();
  updateMultiselectLabel();
  renderSelectedItemsRows();

  showRetiradaScreen('form');

  // Espera a busca de estoque (referência atual de produtos/categorias)
  // terminar, caso ainda esteja em andamento, para não popular a lista de
  // seleção com dados vazios — mesma proteção contra corrida usada na aba
  // de Consulta de Estoque.
  if (stockLevelsFetchPromise) {
    await stockLevelsFetchPromise;
  }

  rebuildWithdrawalProductOptions(category);
}

/**
 * Monta a lista de produtos selecionáveis no formulário de Retirada a
 * partir da aba "Estoque" (fonte de verdade de produtos/categorias),
 * filtrando pela categoria escolhida.
 */
function rebuildWithdrawalProductOptions(category) {
  let items = stockData.filter(item => (item.categoria || '').toLowerCase() === category.toLowerCase());

  // Se a categoria não tiver produtos correspondentes cadastrados no Estoque, listamos todos como fallback
  if (items.length === 0) {
    items = stockData;
  }

  // Lista única ordenada dos produtos
  uniqueProductNamesForCategory = [...new Set(items.map(item => item.produto))].sort();

  // Renderiza opções no checklist
  renderMultiselectOptions();
}

function renderMultiselectOptions(searchQuery = '') {
  const container = document.getElementById('itemsOptionsContainer');
  container.innerHTML = '';

  const filtered = uniqueProductNamesForCategory.filter(name =>
    name.toLowerCase().includes(searchQuery.toLowerCase())
  );

  if (filtered.length === 0) {
    container.innerHTML = `<div style="padding: 0.5rem 1rem; color: var(--text-muted); font-size: 0.875rem;">Nenhum produto encontrado</div>`;
    return;
  }

  filtered.forEach(name => {
    const div = document.createElement('div');
    div.className = 'multiselect-option';

    const isChecked = selectedItemsDetails.has(name);
    const safeId = `chk-${name.replace(/[^a-zA-Z0-9]/g, '_')}`;

    // O <label> envolve todo o conteúdo da linha, garantindo que o clique
    // em qualquer ponto (texto ou caixa) alterne o checkbox exatamente uma vez.
    div.innerHTML = `
      <label style="display:flex;align-items:center;gap:0.5rem;width:100%;cursor:pointer;user-select:none;" for="${safeId}">
        <input type="checkbox" id="${safeId}" ${isChecked ? 'checked' : ''}>
        <span style="flex-grow:1;">${name}</span>
      </label>
    `;

    div.querySelector('input').addEventListener('change', (e) => {
      toggleItemSelection(name, e.target.checked);
    });

    container.appendChild(div);
  });
}

function toggleItemSelection(name, isChecked) {
  if (isChecked) {
    // Busca a unidade cadastrada na aba "Estoque" para sugerir por padrão;
    // se o produto ainda não tiver unidade lá, cai para o histórico de retiradas.
    const stockMatch = stockData.find(item => item.produto === name);
    const rawMatch = rawData.find(item => item.produto === name);
    const defaultUnit = (stockMatch && stockMatch.un) || (rawMatch && rawMatch.un) || 'un';

    selectedItemsDetails.set(name, {
      qtd: 1,
      un: defaultUnit
    });
  } else {
    selectedItemsDetails.delete(name);
  }

  updateMultiselectLabel();
  renderSelectedItemsRows();
}

function updateMultiselectLabel() {
  const label = document.getElementById('multiselectLabel');
  const count = selectedItemsDetails.size;

  if (count === 0) {
    label.textContent = "Selecione os produtos...";
    label.style.color = 'var(--text-muted)';
  } else if (count === 1) {
    label.textContent = `${count} produto selecionado`;
    label.style.color = 'var(--text-primary)';
  } else {
    label.textContent = `${count} produtos selecionados`;
    label.style.color = 'var(--text-primary)';
  }
}

function renderSelectedItemsRows() {
  const container = document.getElementById('selectedItemsRowsContainer');
  container.innerHTML = '';

  if (selectedItemsDetails.size === 0) {
    container.classList.add('hidden');
    return;
  }

  container.classList.remove('hidden');

  selectedItemsDetails.forEach((details, name) => {
    const row = document.createElement('div');
    row.className = 'selected-item-row selected-item-row--with-delete';

    // Coluna 1: Nome do produto
    const nameEl = document.createElement('div');
    nameEl.className = 'selected-item-name';
    nameEl.textContent = name;
    nameEl.title = name;
    row.appendChild(nameEl);

    // Coluna 2: Seletor de Quantidade (+ e -)
    const qtyControl = document.createElement('div');
    qtyControl.className = 'quantity-control';

    const btnMinus = document.createElement('button');
    btnMinus.className = 'quantity-btn';
    btnMinus.textContent = '−';
    btnMinus.onclick = () => {
      const input = qtyControl.querySelector('input');
      let val = parseInt(input.value, 10) || 1;
      if (val > 1) {
        val--;
        input.value = val;
        updateItemQty(name, val);
      }
    };

    const inputQty = document.createElement('input');
    inputQty.type = 'number';
    inputQty.className = 'quantity-input';
    inputQty.value = details.qtd;
    inputQty.min = 1;
    inputQty.onchange = (e) => {
      let val = parseInt(e.target.value, 10);
      if (isNaN(val) || val < 1) val = 1;
      e.target.value = val;
      updateItemQty(name, val);
    };

    const btnPlus = document.createElement('button');
    btnPlus.className = 'quantity-btn';
    btnPlus.textContent = '+';
    btnPlus.onclick = () => {
      const input = qtyControl.querySelector('input');
      let val = parseInt(input.value, 10) || 1;
      val++;
      input.value = val;
      updateItemQty(name, val);
    };

    qtyControl.appendChild(btnMinus);
    qtyControl.appendChild(inputQty);
    qtyControl.appendChild(btnPlus);
    row.appendChild(qtyControl);

    // Coluna 3: Seletor de Unidade (Dropdown)
    const unitSelect = document.createElement('select');
    unitSelect.style.width = '100%';
    unitSelect.style.padding = '0.4rem';
    unitSelect.style.fontSize = '0.875rem';
    unitSelect.style.borderRadius = 'var(--radius-sm)';
    unitSelect.style.border = '1px solid var(--border-color)';
    unitSelect.style.fontFamily = 'var(--font-family)';

    UNIT_OPTIONS.forEach(unit => {
      const opt = document.createElement('option');
      opt.value = unit;
      opt.textContent = unit;
      if (unit === details.un) opt.selected = true;
      unitSelect.appendChild(opt);
    });

    unitSelect.onchange = (e) => {
      updateItemUnit(name, e.target.value);
    };

    row.appendChild(unitSelect);

    const btnDelete = document.createElement('button');
    btnDelete.type = 'button';
    btnDelete.className = 'selected-item-delete-btn';
    btnDelete.title = 'Remover item';
    btnDelete.innerHTML = `
      <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path>
      </svg>
    `;
    btnDelete.addEventListener('click', () => {
      removeWithdrawalItem(name);
    });
    row.appendChild(btnDelete);

    container.appendChild(row);
  });
}

function removeWithdrawalItem(name) {
  selectedItemsDetails.delete(name);
  updateMultiselectLabel();
  renderSelectedItemsRows();
  renderMultiselectOptions(document.getElementById('itemsDropdownSearch').value);
}

function updateItemQty(name, qty) {
  if (selectedItemsDetails.has(name)) {
    selectedItemsDetails.get(name).qtd = qty;
  }
}

function updateItemUnit(name, unit) {
  if (selectedItemsDetails.has(name)) {
    selectedItemsDetails.get(name).un = unit;
  }
}

// --- LEITURA POR CÓDIGO DE BARRAS (TELA DE RETIRADA) ---

/**
 * Abre a tela de leitura, busca os níveis de estoque atualizados (que
 * incluem o código de barras de cada produto) e libera o campo de leitura
 * assim que o mapeamento código -> produto estiver pronto.
 */
async function openBarcodeScannerModal() {
  scannedItemsMap.clear();
  renderBarcodeScannerList();

  const modal = document.getElementById('barcodeScannerModal');
  const input = document.getElementById('barcodeScannerInput');
  modal.classList.remove('hidden');
  input.value = '';
  input.disabled = true;
  input.placeholder = 'Carregando produtos cadastrados...';

  await fetchStockLevels();
  buildBarcodeLookupMap();

  input.disabled = false;
  input.placeholder = 'Aponte o leitor aqui e escaneie...';
  input.focus();
}

function closeBarcodeScannerModal() {
  document.getElementById('barcodeScannerModal').classList.add('hidden');
  scannedItemsMap.clear();
}

function buildBarcodeLookupMap() {
  barcodeToProductMap = new Map();
  stockData.forEach(item => {
    if (item.codigoBarras) {
      barcodeToProductMap.set(String(item.codigoBarras).trim(), item);
    }
  });
}

/**
 * Processa uma leitura: se o código já foi lido nesta sessão, soma 1 à
 * quantidade; caso contrário, tenta identificar o produto correspondente
 * pelo código de barras cadastrado na aba "Estoque". Se não encontrar,
 * mantém o próprio código como identificador do item (fica a cargo do
 * usuário depois vincular esse código a um produto na planilha).
 */
function processBarcodeScan(rawCode) {
  const code = rawCode.trim();
  if (!code) return;

  const existing = scannedItemsMap.get(code);
  if (existing) {
    existing.quantidade++;
  } else {
    const match = barcodeToProductMap.get(code);
    scannedItemsMap.set(code, {
      codigo: code,
      quantidade: 1,
      matched: !!match,
      produto: match ? match.produto : code,
      un: match ? (match.un || 'un') : 'un'
    });
  }

  renderBarcodeScannerList();
}

function renderBarcodeScannerList() {
  const container = document.getElementById('barcodeScannerList');
  const emptyMsg = document.getElementById('barcodeScannerEmpty');
  container.innerHTML = '';

  const hasItems = scannedItemsMap.size > 0;
  container.classList.toggle('hidden', !hasItems);
  emptyMsg.classList.toggle('hidden', hasItems);
  document.getElementById('btnConfirmBarcodeScan').disabled = !hasItems;

  scannedItemsMap.forEach((entry, code) => {
    const row = document.createElement('div');
    row.className = 'selected-item-row selected-item-row--barcode';

    const nameEl = document.createElement('div');
    nameEl.className = 'selected-item-name';
    if (entry.matched) {
      nameEl.textContent = entry.produto;
      nameEl.title = `Código: ${code}`;
    } else {
      nameEl.innerHTML = `${code} <span class="barcode-unmatched-tag">não cadastrado</span>`;
      nameEl.title = 'Código não vinculado a nenhum produto no Estoque';
    }
    row.appendChild(nameEl);

    const qtyControl = document.createElement('div');
    qtyControl.className = 'quantity-control';

    const btnMinus = document.createElement('button');
    btnMinus.type = 'button';
    btnMinus.className = 'quantity-btn';
    btnMinus.textContent = '−';
    btnMinus.onclick = () => {
      if (entry.quantidade > 1) {
        entry.quantidade--;
        renderBarcodeScannerList();
      }
    };

    const inputQty = document.createElement('input');
    inputQty.type = 'number';
    inputQty.className = 'quantity-input';
    inputQty.value = entry.quantidade;
    inputQty.min = 1;
    inputQty.onchange = (e) => {
      let val = parseInt(e.target.value, 10);
      if (isNaN(val) || val < 1) val = 1;
      entry.quantidade = val;
      renderBarcodeScannerList();
    };

    const btnPlus = document.createElement('button');
    btnPlus.type = 'button';
    btnPlus.className = 'quantity-btn';
    btnPlus.textContent = '+';
    btnPlus.onclick = () => {
      entry.quantidade++;
      renderBarcodeScannerList();
    };

    qtyControl.appendChild(btnMinus);
    qtyControl.appendChild(inputQty);
    qtyControl.appendChild(btnPlus);
    row.appendChild(qtyControl);

    const btnDelete = document.createElement('button');
    btnDelete.type = 'button';
    btnDelete.className = 'selected-item-delete-btn';
    btnDelete.title = 'Remover leitura';
    btnDelete.innerHTML = `
      <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path>
      </svg>
    `;
    btnDelete.addEventListener('click', () => {
      scannedItemsMap.delete(code);
      renderBarcodeScannerList();
    });
    row.appendChild(btnDelete);

    container.appendChild(row);
  });
}

/**
 * Transfere os itens lidos para a lista normal de itens selecionados da
 * retirada (somando à quantidade já existente, se o produto já tiver sido
 * selecionado manualmente) e segue o fluxo padrão do formulário.
 */
function handleConfirmBarcodeScan() {
  if (scannedItemsMap.size === 0) {
    showToast("Nenhum código foi lido.", "error");
    return;
  }

  scannedItemsMap.forEach(entry => {
    if (selectedItemsDetails.has(entry.produto)) {
      selectedItemsDetails.get(entry.produto).qtd += entry.quantidade;
    } else {
      selectedItemsDetails.set(entry.produto, { qtd: entry.quantidade, un: entry.un });
    }
  });

  const count = scannedItemsMap.size;
  closeBarcodeScannerModal();
  updateMultiselectLabel();
  renderSelectedItemsRows();
  showToast(`${count} código(s) processado(s) e adicionados à retirada.`, "success");
}

function handleWithdrawalFormSubmit() {
  const sector = document.getElementById('formSector').value;
  const orderNumber = document.getElementById('formOrderNumber').value.trim();

  // Validações
  if (selectedItemsDetails.size === 0) {
    showToast("Por favor, selecione pelo menos um produto.", "error");
    return;
  }
  if (!sector) {
    showToast("Por favor, selecione o setor solicitante.", "error");
    return;
  }
  if (!orderNumber) {
    showToast("Por favor, digite o número do pedido.", "error");
    return;
  }

  openConfirmationModal();
}

function openConfirmationModal() {
  const modal = document.getElementById('confirmWithdrawalModal');
  const dateInput = document.getElementById('confirmPagoEm');
  const passwordInput = document.getElementById('confirmPassword');
  const errorMsg = document.getElementById('confirmPasswordError');

  const today = new Date();
  const y = today.getFullYear();
  const m = String(today.getMonth() + 1).padStart(2, '0');
  const d = String(today.getDate()).padStart(2, '0');
  dateInput.value = `${y}-${m}-${d}`;

  passwordInput.value = '';
  errorMsg.classList.add('hidden');
  renderConfirmWithdrawalItemsList();
  modal.classList.remove('hidden');
  passwordInput.focus();
}

function closeConfirmationModal() {
  document.getElementById('confirmWithdrawalModal').classList.add('hidden');
}

/**
 * Renderiza, dentro do modal de confirmação, a lista de itens da retirada
 * junto com o quanto o setor ainda tem disponível para retirar dentro da
 * média mensal — permitindo ao responsável pela aprovação diminuir, aumentar
 * ou remover itens antes de liberar com a senha.
 */
function renderConfirmWithdrawalItemsList() {
  const container = document.getElementById('confirmWithdrawalItemsList');
  container.innerHTML = '';

  const setor = document.getElementById('formSector').value;
  const limiteInfo = computeConsumoLimiteForSector(setor);

  selectedItemsDetails.forEach((details, name) => {
    const row = document.createElement('div');
    row.className = 'confirm-item-row';

    const nameEl = document.createElement('div');
    nameEl.className = 'confirm-item-name';
    nameEl.textContent = name;
    nameEl.title = name;
    row.appendChild(nameEl);

    const qtyWrapper = document.createElement('div');
    qtyWrapper.className = 'confirm-item-qty-wrapper';

    const qtyControl = document.createElement('div');
    qtyControl.className = 'quantity-control';

    const btnMinus = document.createElement('button');
    btnMinus.type = 'button';
    btnMinus.className = 'quantity-btn';
    btnMinus.textContent = '−';
    btnMinus.onclick = () => {
      const input = qtyControl.querySelector('input');
      let val = parseInt(input.value, 10) || 1;
      if (val > 1) {
        val--;
        input.value = val;
        updateItemQty(name, val);
        renderSelectedItemsRows();
      }
    };

    const inputQty = document.createElement('input');
    inputQty.type = 'number';
    inputQty.className = 'quantity-input';
    inputQty.value = details.qtd;
    inputQty.min = 1;
    inputQty.onchange = (e) => {
      let val = parseInt(e.target.value, 10);
      if (isNaN(val) || val < 1) val = 1;
      e.target.value = val;
      updateItemQty(name, val);
      renderSelectedItemsRows();
    };

    const btnPlus = document.createElement('button');
    btnPlus.type = 'button';
    btnPlus.className = 'quantity-btn';
    btnPlus.textContent = '+';
    btnPlus.onclick = () => {
      const input = qtyControl.querySelector('input');
      let val = parseInt(input.value, 10) || 1;
      val++;
      input.value = val;
      updateItemQty(name, val);
      renderSelectedItemsRows();
    };

    qtyControl.appendChild(btnMinus);
    qtyControl.appendChild(inputQty);
    qtyControl.appendChild(btnPlus);
    qtyWrapper.appendChild(qtyControl);

    const unitLabel = document.createElement('span');
    unitLabel.className = 'confirm-item-qty-unit';
    unitLabel.textContent = details.un;
    qtyWrapper.appendChild(unitLabel);

    row.appendChild(qtyWrapper);

    const availableCell = document.createElement('div');
    availableCell.className = 'confirm-item-available';
    const info = limiteInfo[name];
    if (info) {
      const exceeds = details.qtd > info.remaining;
      availableCell.style.color = exceeds ? 'var(--color-danger)' : 'var(--color-success)';
      availableCell.textContent = formatDataLabelValue(info.remaining);
    } else {
      availableCell.style.color = 'var(--text-muted)';
      availableCell.textContent = 'Sem histórico';
    }
    row.appendChild(availableCell);

    const btnDelete = document.createElement('button');
    btnDelete.type = 'button';
    btnDelete.className = 'selected-item-delete-btn';
    btnDelete.title = 'Remover item';
    btnDelete.innerHTML = `
      <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path>
      </svg>
    `;
    btnDelete.addEventListener('click', () => {
      removeWithdrawalItem(name);

      if (selectedItemsDetails.size === 0) {
        closeConfirmationModal();
        showToast("Todos os itens foram removidos. Retirada cancelada.", "warning");
        return;
      }

      renderConfirmWithdrawalItemsList();
    });
    row.appendChild(btnDelete);

    container.appendChild(row);
  });
}

function handleConfirmWithdrawalPassword() {
  const dateInput = document.getElementById('confirmPagoEm');
  const passwordInput = document.getElementById('confirmPassword');
  const errorMsg = document.getElementById('confirmPasswordError');

  if (selectedItemsDetails.size === 0) {
    closeConfirmationModal();
    return;
  }

  if (!dateInput.value) {
    showToast("Por favor, informe a data de pagamento.", "error");
    return;
  }

  if (passwordInput.value !== RELEASE_PASSWORD) {
    errorMsg.classList.remove('hidden');
    passwordInput.value = '';
    passwordInput.focus();
    return;
  }

  errorMsg.classList.add('hidden');

  // Converte a data do input (YYYY-MM-DD) para o formato DD/MM/YY usado na planilha
  const [year, month, day] = dateInput.value.split('-');
  const pagoEmStr = `${day}/${month}/${year.substring(2)}`;

  closeConfirmationModal();
  submitWithdrawalForm(pagoEmStr);
}

async function submitWithdrawalForm(pagoEmStr) {
  const sector = document.getElementById('formSector').value;
  const orderNumber = document.getElementById('formOrderNumber').value.trim();

  // Prepara registros para salvar
  const newWithdrawals = [];
  const today = new Date();

  // Formata data como DD/MM/YY
  const day = String(today.getDate()).padStart(2, '0');
  const month = String(today.getMonth() + 1).padStart(2, '0');
  const yearShort = String(today.getFullYear()).substring(2);
  const formattedDataStr = `${day}/${month}/${yearShort}`;

  [...selectedItemsDetails.entries()].forEach(([name, details], index) => {
    // Procura por preço médio no histórico para herdar
    const match = rawData.find(item => item.produto === name);
    const avgPrice = match ? match.precoMedio : 0;

    newWithdrawals.push({
      produto: name,
      qtd: details.qtd,
      un: details.un,
      data: today,
      dataStr: formattedDataStr,
      setor: sector,
      pedido: orderNumber,
      observacao: "Retirada manual",
      pagoEm: pagoEmStr,
      mes: today.getMonth() + 1,
      categoria: selectedCategory,
      precoMedio: avgPrice,
      // O tempo de retirada só vai na primeira linha do pedido (coluna L na planilha)
      tempoRetiradaMinutos: index === 0 ? withdrawalElapsedMinutes : ''
    });
  });

  // Se SCRIPT_URL estiver configurada (ou já estamos no Supabase), tenta enviar
  if (USE_SUPABASE || (SCRIPT_URL && SCRIPT_URL.trim() !== "")) {
    showLoading(true);
    let insufficientStock = false;
    try {
      const resData = await callRetirarMaterial(newWithdrawals);
      if (resData && resData.status === 'success') {
        // Salva no LocalStorage como cache local temporário até o CSV atualizar
        saveLocalWithdrawal(newWithdrawals);
        showToast(`${newWithdrawals.length} itens registrados com sucesso no Google Sheets!`, "success");
      } else if (resData && resData.type === 'estoque_insuficiente') {
        // Quantidade solicitada excede o estoque: não salva nada, mantém o formulário aberto
        insufficientStock = true;
        showInsufficientStockModal(resData.details || []);
      } else {
        throw new Error(resData.message || "Erro desconhecido retornado pelo script.");
      }
    } catch (error) {
      console.error("Erro ao salvar no Google Sheets:", error);
      // Em caso de erro, salva localmente e avisa o usuário
      saveLocalWithdrawal(newWithdrawals);
      showToast("Erro ao conectar com Google Sheets. A retirada foi salva localmente.", "warning");
    } finally {
      showLoading(false);
    }

    if (insufficientStock) {
      // Mantém o usuário na tela do formulário para ajustar as quantidades
      return;
    }
  } else {
    // Sem URL configurada: salva localmente com aviso
    saveLocalWithdrawal(newWithdrawals);
    showToast("Salvo localmente! (Configure a SCRIPT_URL para enviar à planilha automaticamente)", "warning");
  }

  // Atualiza os dados locais (mesclando novos dados)
  fetchDashboardData();

  // Redireciona para o Dashboard
  switchTab('dashboard');
}

function resetWithdrawalForm() {
  selectedItemsDetails.clear();
  document.getElementById('itemsDropdownSearch').value = '';
  document.getElementById('formOrderNumber').value = '';
  document.getElementById('formSector').value = '';
  document.getElementById('selectedItemsRowsContainer').classList.add('hidden');
  updateMultiselectLabel();
  resetWithdrawalTimer();
}

// --- HISTÓRICO DE RETIRADAS (aba Retirada) ---

/**
 * Agrupa rawData por "pedido", só as linhas de retirada manual
 * (observacao === "Retirada manual" — mesmo critério que updateKPIs já usa
 * pra distinguir esse caminho do de Liberação, ver kpiRetrabalho). Pedido é
 * campo obrigatório no formulário de Retirada, então serve de identificador
 * de uma operação inteira sem precisar de outra coluna de "lote".
 */
function agruparRetiradasManuaisPorPedido() {
  const porPedido = new Map();
  rawData.forEach(item => {
    if (item.observacao !== 'Retirada manual') return;
    const pedido = item.pedido;
    if (!pedido || pedido === 'Sem Pedido') return;

    if (!porPedido.has(pedido)) {
      porPedido.set(pedido, {
        pedido,
        data: item.data,
        dataStr: item.dataStr,
        setor: item.setor,
        categoria: item.categoria,
        itens: []
      });
    }
    porPedido.get(pedido).itens.push({ produto: item.produto, qtd: item.qtd, un: item.un });
  });
  return [...porPedido.values()];
}

/**
 * Tabela de Histórico de Retiradas, na tela de categorias da aba Retirada —
 * mesmo padrão de busca (por número do pedido) + paginação do Histórico de
 * PIMs Liberados, só que listando pedidos em vez de cards.
 */
function renderRetiradaHistorico() {
  const tbody = document.getElementById('retiradaHistoricoTableBody');
  if (!tbody) return;

  let grupos = agruparRetiradasManuaisPorPedido();

  const query = retiradaHistoricoSearchQuery.trim().toLowerCase();
  if (query) {
    grupos = grupos.filter(g => String(g.pedido || '').toLowerCase().includes(query));
  }

  if (retiradaHistoricoMesFiltro) {
    const [anoFiltro, mesFiltro] = retiradaHistoricoMesFiltro.split('-').map(Number);
    grupos = grupos.filter(g =>
      g.data instanceof Date && g.data.getFullYear() === anoFiltro && (g.data.getMonth() + 1) === mesFiltro
    );
  }

  // Mais recentes primeiro
  grupos = grupos.slice().sort((a, b) => {
    const da = a.data instanceof Date ? a.data.getTime() : 0;
    const db = b.data instanceof Date ? b.data.getTime() : 0;
    return db - da;
  });

  tbody.innerHTML = '';

  if (grupos.length === 0) {
    const message = (query || retiradaHistoricoMesFiltro)
      ? 'Nenhum pedido encontrado para esse filtro'
      : 'Nenhuma retirada no histórico ainda';
    tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: var(--text-secondary); padding: 2rem;">${message}</td></tr>`;
    renderRetiradaHistoricoPagination(0);
    return;
  }

  const totalPages = Math.max(1, Math.ceil(grupos.length / RETIRADA_HISTORICO_PAGE_SIZE));
  if (retiradaHistoricoPage > totalPages) {
    retiradaHistoricoPage = totalPages;
  }

  const startIndex = (retiradaHistoricoPage - 1) * RETIRADA_HISTORICO_PAGE_SIZE;
  const pageItems = grupos.slice(startIndex, startIndex + RETIRADA_HISTORICO_PAGE_SIZE);

  pageItems.forEach(grupo => {
    const tr = document.createElement('tr');

    const pedidoCell = document.createElement('td');
    pedidoCell.textContent = grupo.pedido;
    tr.appendChild(pedidoCell);

    const dataCell = document.createElement('td');
    dataCell.textContent = grupo.dataStr || '—';
    tr.appendChild(dataCell);

    const setorCell = document.createElement('td');
    setorCell.textContent = grupo.setor;
    tr.appendChild(setorCell);

    const categoriaCell = document.createElement('td');
    categoriaCell.textContent = grupo.categoria;
    tr.appendChild(categoriaCell);

    const itensCell = document.createElement('td');
    itensCell.style.textAlign = 'center';
    const btnVer = document.createElement('button');
    btnVer.type = 'button';
    btnVer.className = 'btn btn-secondary';
    btnVer.textContent = `Ver itens (${grupo.itens.length})`;
    btnVer.addEventListener('click', () => abrirRetiradaHistoricoItensModal(grupo));
    itensCell.appendChild(btnVer);
    tr.appendChild(itensCell);

    tbody.appendChild(tr);
  });

  renderRetiradaHistoricoPagination(grupos.length);
}

function renderRetiradaHistoricoPagination(totalItems) {
  const container = document.getElementById('retiradaHistoricoPagination');
  if (!container) return;

  container.innerHTML = '';

  const totalPages = Math.ceil(totalItems / RETIRADA_HISTORICO_PAGE_SIZE);
  if (totalPages <= 1) return;

  const goToPage = (page) => {
    retiradaHistoricoPage = page;
    renderRetiradaHistorico();
  };

  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'pagination-btn pagination-nav';
  prevBtn.textContent = 'Anterior';
  prevBtn.disabled = retiradaHistoricoPage === 1;
  prevBtn.addEventListener('click', () => goToPage(retiradaHistoricoPage - 1));
  container.appendChild(prevBtn);

  for (let page = 1; page <= totalPages; page++) {
    const pageBtn = document.createElement('button');
    pageBtn.type = 'button';
    pageBtn.className = 'pagination-btn' + (page === retiradaHistoricoPage ? ' active' : '');
    pageBtn.textContent = String(page);
    pageBtn.addEventListener('click', () => goToPage(page));
    container.appendChild(pageBtn);
  }

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'pagination-btn pagination-nav';
  nextBtn.textContent = 'Próxima';
  nextBtn.disabled = retiradaHistoricoPage === totalPages;
  nextBtn.addEventListener('click', () => goToPage(retiradaHistoricoPage + 1));
  container.appendChild(nextBtn);
}

/** Lista os itens de um pedido do Histórico, reaproveitando createLiberacaoItemRow (modo somente leitura). */
function abrirRetiradaHistoricoItensModal(grupo) {
  document.getElementById('retiradaHistoricoItensPedido').textContent = grupo.pedido;
  document.getElementById('retiradaHistoricoItensMeta').textContent = `${grupo.setor} · ${grupo.categoria} · ${grupo.dataStr || '—'}`;

  const lista = document.getElementById('retiradaHistoricoItensLista');
  lista.innerHTML = '';
  grupo.itens.forEach((item, index) => {
    lista.appendChild(createLiberacaoItemRow({ produto: `${item.produto} (${item.un || 'un'})`, qtd: item.qtd }, index, false));
  });

  document.getElementById('retiradaHistoricoItensModal').classList.remove('hidden');
}

function fecharRetiradaHistoricoItensModal() {
  document.getElementById('retiradaHistoricoItensModal').classList.add('hidden');
}

// --- CRONÔMETRO DE TEMPO DE RETIRADA ---

function formatElapsedTime(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

function getWithdrawalTimerElapsedMs() {
  let elapsed = withdrawalTimerAccumulatedMs;
  if (withdrawalTimerState === 'running' && withdrawalTimerStartTimestamp) {
    elapsed += Date.now() - withdrawalTimerStartTimestamp;
  }
  return elapsed;
}

function updateWithdrawalTimerDisplay() {
  document.getElementById('withdrawalTimerDisplay').textContent = formatElapsedTime(getWithdrawalTimerElapsedMs());
}

function startWithdrawalTimerTick() {
  stopWithdrawalTimerTick();
  withdrawalTimerIntervalId = setInterval(updateWithdrawalTimerDisplay, 1000);
}

function stopWithdrawalTimerTick() {
  if (withdrawalTimerIntervalId) {
    clearInterval(withdrawalTimerIntervalId);
    withdrawalTimerIntervalId = null;
  }
}

function updateTimerButtonsVisibility() {
  document.getElementById('btnTimerStart').classList.toggle('hidden', withdrawalTimerState !== 'idle');
  document.getElementById('btnTimerPause').classList.toggle('hidden', withdrawalTimerState !== 'running');
  document.getElementById('btnTimerResume').classList.toggle('hidden', withdrawalTimerState !== 'paused');
  document.getElementById('btnTimerFinish').classList.toggle('hidden', !(withdrawalTimerState === 'running' || withdrawalTimerState === 'paused'));
  document.getElementById('btnTimerReset').classList.toggle('hidden', withdrawalTimerState !== 'finished');
}

function isWithdrawalTimeCaptured() {
  return withdrawalElapsedMinutes !== null && withdrawalElapsedMinutes !== undefined;
}

function updateWithdrawalFormLockState() {
  const captured = isWithdrawalTimeCaptured();

  document.getElementById('withdrawalLockableSection').classList.toggle('form-locked', !captured);
  document.getElementById('btnSelectItems').disabled = !captured;
  document.getElementById('formSector').disabled = !captured;
  document.getElementById('formOrderNumber').disabled = !captured;
  document.getElementById('btnSubmitWithdrawal').disabled = !captured;
  document.getElementById('btnUseBarcodeScanner').disabled = !captured;

  const statusEl = document.getElementById('withdrawalTimerStatus');
  const statusValueEl = document.getElementById('withdrawalTimerStatusValue');
  if (captured) {
    statusValueEl.textContent = `${withdrawalElapsedMinutes} min`;
    statusEl.classList.remove('hidden');
  } else {
    statusEl.classList.add('hidden');
  }
}

// Trava o outro método de registro de tempo para não haver conflito entre os dois
function syncTimerAndManualExclusivity() {
  const manualInput = document.getElementById('formManualTime');
  const manualHasValue = manualInput.value.trim() !== '';
  const timerInUse = withdrawalTimerState !== 'idle';

  manualInput.disabled = timerInUse;

  ['btnTimerStart', 'btnTimerPause', 'btnTimerResume', 'btnTimerFinish', 'btnTimerReset'].forEach(id => {
    document.getElementById(id).disabled = manualHasValue;
  });
}

function handleTimerStart() {
  withdrawalTimerState = 'running';
  withdrawalTimerStartTimestamp = Date.now();
  startWithdrawalTimerTick();
  updateWithdrawalTimerDisplay();
  updateTimerButtonsVisibility();
  syncTimerAndManualExclusivity();
}

function handleTimerPause() {
  withdrawalTimerAccumulatedMs = getWithdrawalTimerElapsedMs();
  withdrawalTimerStartTimestamp = null;
  withdrawalTimerState = 'paused';
  stopWithdrawalTimerTick();
  updateWithdrawalTimerDisplay();
  updateTimerButtonsVisibility();
}

function handleTimerResume() {
  withdrawalTimerState = 'running';
  withdrawalTimerStartTimestamp = Date.now();
  startWithdrawalTimerTick();
  updateTimerButtonsVisibility();
}

function handleTimerFinish() {
  withdrawalTimerAccumulatedMs = getWithdrawalTimerElapsedMs();
  withdrawalTimerStartTimestamp = null;
  withdrawalTimerState = 'finished';
  stopWithdrawalTimerTick();
  updateWithdrawalTimerDisplay();

  withdrawalElapsedMinutes = Math.max(Math.round(withdrawalTimerAccumulatedMs / 60000), 0);

  updateTimerButtonsVisibility();
  updateWithdrawalFormLockState();
}

function handleTimerReset() {
  withdrawalTimerState = 'idle';
  withdrawalTimerAccumulatedMs = 0;
  withdrawalTimerStartTimestamp = null;
  withdrawalElapsedMinutes = null;
  stopWithdrawalTimerTick();
  updateWithdrawalTimerDisplay();
  updateTimerButtonsVisibility();
  syncTimerAndManualExclusivity();
  updateWithdrawalFormLockState();
}

function handleManualTimeInput(e) {
  const raw = e.target.value.trim();
  const val = parseInt(raw, 10);

  if (raw !== '' && !isNaN(val) && val >= 0) {
    withdrawalElapsedMinutes = val;
  } else if (withdrawalTimerState !== 'finished') {
    withdrawalElapsedMinutes = null;
  }

  syncTimerAndManualExclusivity();
  updateWithdrawalFormLockState();
}

function resetWithdrawalTimer() {
  stopWithdrawalTimerTick();
  withdrawalTimerState = 'idle';
  withdrawalTimerStartTimestamp = null;
  withdrawalTimerAccumulatedMs = 0;
  withdrawalElapsedMinutes = null;

  document.getElementById('withdrawalTimerDisplay').textContent = '00:00:00';
  document.getElementById('formManualTime').value = '';
  document.getElementById('formManualTime').disabled = false;

  updateTimerButtonsVisibility();
  syncTimerAndManualExclusivity();
  updateWithdrawalFormLockState();
}

function showInsufficientStockModal(details) {
  const modal = document.getElementById('insufficientStockModal');
  const list = document.getElementById('insufficientStockList');
  list.innerHTML = '';

  (details || []).forEach(item => {
    const row = document.createElement('div');
    row.className = 'insufficient-stock-item';
    row.innerHTML = `
      <strong>${item.produto}</strong>
      <span>Disponível: ${formatDataLabelValue(item.disponivel)} · Solicitado: ${formatDataLabelValue(item.solicitado)}</span>
    `;
    list.appendChild(row);
  });

  modal.classList.remove('hidden');
}

function closeInsufficientStockModal() {
  document.getElementById('insufficientStockModal').classList.add('hidden');
}

// --- MÓDULO DE ENTRADA DE MATERIAL (FORMULÁRIO E LÓGICA) ---

function initializeEntradaModule() {
  const btnSelect = document.getElementById('btnSelectItemsEntrada');
  const dropdown = document.getElementById('itemsDropdownEntrada');

  btnSelect.addEventListener('click', (e) => {
    e.stopPropagation();
    dropdown.classList.toggle('open');
  });

  // Fecha dropdown ao clicar fora
  document.addEventListener('click', (e) => {
    if (!dropdown.contains(e.target) && e.target !== btnSelect && !btnSelect.contains(e.target)) {
      dropdown.classList.remove('open');
    }
  });

  // Input de Busca no dropdown
  document.getElementById('itemsDropdownSearchEntrada').addEventListener('input', (e) => {
    renderMultiselectOptionsEntrada(e.target.value);
  });

  // Botões de Cancelar/Confirmar
  document.getElementById('btnCancelEntrada').addEventListener('click', () => {
    switchTab('dashboard');
  });

  document.getElementById('btnSubmitEntrada').addEventListener('click', handleEntradaFormSubmit);

  // Modal de confirmação (senha de liberação)
  document.getElementById('btnCancelConfirmEntradaModal').addEventListener('click', closeEntradaConfirmationModal);
  document.getElementById('btnConfirmEntradaPassword').addEventListener('click', handleConfirmEntradaPassword);

  document.getElementById('confirmEntradaPassword').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleConfirmEntradaPassword();
    }
  });

  // Fecha o modal ao clicar fora do card
  document.getElementById('confirmEntradaModal').addEventListener('click', (e) => {
    if (e.target.id === 'confirmEntradaModal') {
      closeEntradaConfirmationModal();
    }
  });

  // Modal de categoria para material novo
  document.getElementById('btnCancelNewMaterialCategory').addEventListener('click', closeNewMaterialCategoryModal);
  document.getElementById('btnConfirmNewMaterialCategory').addEventListener('click', confirmNewMaterialCategory);
  document.getElementById('newMaterialCategoryModal').addEventListener('click', (e) => {
    if (e.target.id === 'newMaterialCategoryModal') {
      closeNewMaterialCategoryModal();
    }
  });
}

async function openEntradaForm() {
  selectedEntradaItemsDetails.clear();
  entradaCustomCategories = {};
  document.getElementById('itemsDropdownSearchEntrada').value = '';

  // Busca os materiais já cadastrados na aba "Estoque" (inclusive os que
  // nunca foram retirados, então não apareceriam só com os dados do Registro)
  // para que materiais novos cadastrados numa entrada anterior já apareçam
  // na lista suspensa.
  await fetchStockLevels();

  const registroProducts = rawData.map(item => item.produto);
  const estoqueProducts = stockData.map(item => item.produto);
  uniqueProductNamesForEntrada = [...new Set([...registroProducts, ...estoqueProducts])].sort();

  renderMultiselectOptionsEntrada();
  updateMultiselectLabelEntrada();
  renderSelectedItemsRowsEntrada();
}

function renderMultiselectOptionsEntrada(searchQuery = '') {
  const container = document.getElementById('itemsOptionsContainerEntrada');
  container.innerHTML = '';

  const trimmedQuery = searchQuery.trim();
  const filtered = uniqueProductNamesForEntrada.filter(name =>
    name.toLowerCase().includes(trimmedQuery.toLowerCase())
  );

  // Se o texto digitado não corresponder exatamente a nenhum produto já
  // existente, oferece a opção de cadastrar esse material como novo.
  const exactMatchExists = uniqueProductNamesForEntrada.some(name =>
    name.toLowerCase() === trimmedQuery.toLowerCase()
  );

  if (trimmedQuery && !exactMatchExists) {
    const addDiv = document.createElement('div');
    addDiv.className = 'multiselect-option multiselect-option-add';
    addDiv.innerHTML = `<span>+ Adicionar novo material: "${trimmedQuery}"</span>`;
    addDiv.addEventListener('click', () => {
      openNewMaterialCategoryModal(trimmedQuery);
    });
    container.appendChild(addDiv);
  }

  if (filtered.length === 0) {
    if (!trimmedQuery) {
      container.innerHTML += `<div style="padding: 0.5rem 1rem; color: var(--text-muted); font-size: 0.875rem;">Nenhum produto encontrado</div>`;
    }
    return;
  }

  filtered.forEach(name => {
    const div = document.createElement('div');
    div.className = 'multiselect-option';

    const isChecked = selectedEntradaItemsDetails.has(name);
    const safeId = `chk-entrada-${name.replace(/[^a-zA-Z0-9]/g, '_')}`;

    div.innerHTML = `
      <label style="display:flex;align-items:center;gap:0.5rem;width:100%;cursor:pointer;user-select:none;" for="${safeId}">
        <input type="checkbox" id="${safeId}" ${isChecked ? 'checked' : ''}>
        <span style="flex-grow:1;">${name}</span>
      </label>
    `;

    div.querySelector('input').addEventListener('change', (e) => {
      toggleItemSelectionEntrada(name, e.target.checked);
    });

    container.appendChild(div);
  });
}

function openNewMaterialCategoryModal(name) {
  pendingCustomEntradaProductName = name;
  document.getElementById('newMaterialCategoryProductName').textContent = name;
  document.getElementById('newMaterialCategorySelect').value = '';
  document.getElementById('newMaterialCategoryModal').classList.remove('hidden');
}

function closeNewMaterialCategoryModal() {
  pendingCustomEntradaProductName = '';
  document.getElementById('newMaterialCategoryModal').classList.add('hidden');
}

function confirmNewMaterialCategory() {
  const categoria = document.getElementById('newMaterialCategorySelect').value;
  const name = pendingCustomEntradaProductName;
  closeNewMaterialCategoryModal();
  addCustomEntradaProduct(name, categoria);
}

function addCustomEntradaProduct(name, categoria) {
  const trimmedName = name.trim();
  if (!trimmedName) return;

  const alreadyExists = uniqueProductNamesForEntrada.some(existing =>
    existing.toLowerCase() === trimmedName.toLowerCase()
  );

  if (!alreadyExists) {
    uniqueProductNamesForEntrada.push(trimmedName);
    uniqueProductNamesForEntrada.sort();
  }

  if (categoria) {
    entradaCustomCategories[trimmedName] = categoria;
  }

  toggleItemSelectionEntrada(trimmedName, true);

  const searchInput = document.getElementById('itemsDropdownSearchEntrada');
  searchInput.value = '';
  renderMultiselectOptionsEntrada();
}

function toggleItemSelectionEntrada(name, isChecked) {
  if (isChecked) {
    // Busca a última unidade usada desse produto para sugerir por padrão
    const match = rawData.find(item => item.produto === name);
    const defaultUnit = match ? match.un : 'un';

    selectedEntradaItemsDetails.set(name, {
      qtd: 1,
      un: defaultUnit,
      categoria: entradaCustomCategories[name] || ''
    });
  } else {
    selectedEntradaItemsDetails.delete(name);
  }

  updateMultiselectLabelEntrada();
  renderSelectedItemsRowsEntrada();
}

function updateMultiselectLabelEntrada() {
  const label = document.getElementById('multiselectLabelEntrada');
  const count = selectedEntradaItemsDetails.size;

  if (count === 0) {
    label.textContent = "Selecione os produtos...";
    label.style.color = 'var(--text-muted)';
  } else if (count === 1) {
    label.textContent = `${count} produto selecionado`;
    label.style.color = 'var(--text-primary)';
  } else {
    label.textContent = `${count} produtos selecionados`;
    label.style.color = 'var(--text-primary)';
  }
}

function renderSelectedItemsRowsEntrada() {
  const container = document.getElementById('selectedItemsRowsContainerEntrada');
  container.innerHTML = '';

  if (selectedEntradaItemsDetails.size === 0) {
    container.classList.add('hidden');
    return;
  }

  container.classList.remove('hidden');

  selectedEntradaItemsDetails.forEach((details, name) => {
    const row = document.createElement('div');
    row.className = 'selected-item-row selected-item-row--with-delete';

    const nameEl = document.createElement('div');
    nameEl.className = 'selected-item-name';
    nameEl.textContent = name;
    nameEl.title = name;
    row.appendChild(nameEl);

    const qtyControl = document.createElement('div');
    qtyControl.className = 'quantity-control';

    const btnMinus = document.createElement('button');
    btnMinus.className = 'quantity-btn';
    btnMinus.textContent = '−';
    btnMinus.onclick = () => {
      const input = qtyControl.querySelector('input');
      let val = parseInt(input.value, 10) || 1;
      if (val > 1) {
        val--;
        input.value = val;
        updateEntradaItemQty(name, val);
      }
    };

    const inputQty = document.createElement('input');
    inputQty.type = 'number';
    inputQty.className = 'quantity-input';
    inputQty.value = details.qtd;
    inputQty.min = 1;
    inputQty.onchange = (e) => {
      let val = parseInt(e.target.value, 10);
      if (isNaN(val) || val < 1) val = 1;
      e.target.value = val;
      updateEntradaItemQty(name, val);
    };

    const btnPlus = document.createElement('button');
    btnPlus.className = 'quantity-btn';
    btnPlus.textContent = '+';
    btnPlus.onclick = () => {
      const input = qtyControl.querySelector('input');
      let val = parseInt(input.value, 10) || 1;
      val++;
      input.value = val;
      updateEntradaItemQty(name, val);
    };

    qtyControl.appendChild(btnMinus);
    qtyControl.appendChild(inputQty);
    qtyControl.appendChild(btnPlus);
    row.appendChild(qtyControl);

    const unitSelect = document.createElement('select');
    unitSelect.style.width = '100%';
    unitSelect.style.padding = '0.4rem';
    unitSelect.style.fontSize = '0.875rem';
    unitSelect.style.borderRadius = 'var(--radius-sm)';
    unitSelect.style.border = '1px solid var(--border-color)';
    unitSelect.style.fontFamily = 'var(--font-family)';

    UNIT_OPTIONS.forEach(unit => {
      const opt = document.createElement('option');
      opt.value = unit;
      opt.textContent = unit;
      if (unit === details.un) opt.selected = true;
      unitSelect.appendChild(opt);
    });

    unitSelect.onchange = (e) => {
      updateEntradaItemUnit(name, e.target.value);
    };

    row.appendChild(unitSelect);

    const btnDelete = document.createElement('button');
    btnDelete.type = 'button';
    btnDelete.className = 'selected-item-delete-btn';
    btnDelete.title = 'Remover item';
    btnDelete.innerHTML = `
      <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path>
      </svg>
    `;
    btnDelete.addEventListener('click', () => {
      removeEntradaItem(name);
    });
    row.appendChild(btnDelete);

    container.appendChild(row);
  });
}

function removeEntradaItem(name) {
  selectedEntradaItemsDetails.delete(name);
  updateMultiselectLabelEntrada();
  renderSelectedItemsRowsEntrada();
  renderMultiselectOptionsEntrada(document.getElementById('itemsDropdownSearchEntrada').value);
}

function updateEntradaItemQty(name, qty) {
  if (selectedEntradaItemsDetails.has(name)) {
    selectedEntradaItemsDetails.get(name).qtd = qty;
  }
}

function updateEntradaItemUnit(name, unit) {
  if (selectedEntradaItemsDetails.has(name)) {
    selectedEntradaItemsDetails.get(name).un = unit;
  }
}

function handleEntradaFormSubmit() {
  if (selectedEntradaItemsDetails.size === 0) {
    showToast("Por favor, selecione pelo menos um produto.", "error");
    return;
  }

  openEntradaConfirmationModal();
}

function openEntradaConfirmationModal() {
  const modal = document.getElementById('confirmEntradaModal');
  const passwordInput = document.getElementById('confirmEntradaPassword');
  const errorMsg = document.getElementById('confirmEntradaPasswordError');

  passwordInput.value = '';
  errorMsg.classList.add('hidden');
  modal.classList.remove('hidden');
  passwordInput.focus();
}

function closeEntradaConfirmationModal() {
  document.getElementById('confirmEntradaModal').classList.add('hidden');
}

function handleConfirmEntradaPassword() {
  const passwordInput = document.getElementById('confirmEntradaPassword');
  const errorMsg = document.getElementById('confirmEntradaPasswordError');

  if (passwordInput.value !== RELEASE_PASSWORD) {
    errorMsg.classList.remove('hidden');
    passwordInput.value = '';
    passwordInput.focus();
    return;
  }

  errorMsg.classList.add('hidden');
  closeEntradaConfirmationModal();
  submitEntradaForm();
}

async function submitEntradaForm() {
  const newEntries = [];

  selectedEntradaItemsDetails.forEach((details, name) => {
    newEntries.push({
      produto: name,
      qtd: details.qtd,
      un: details.un,
      categoria: details.categoria || ''
    });
  });

  if (!USE_SUPABASE && (!SCRIPT_URL || SCRIPT_URL.trim() === "")) {
    showToast("Configure a SCRIPT_URL para enviar a entrada à planilha.", "warning");
    return;
  }

  showLoading(true);
  try {
    const resData = await callRegistrarEntrada(newEntries);
    if (resData && resData.status === 'success') {
      showToast(`${newEntries.length} itens registrados com sucesso no estoque!`, "success");
    } else {
      throw new Error(resData.message || "Erro desconhecido retornado pelo script.");
    }
  } catch (error) {
    console.error("Erro ao salvar entrada no Google Sheets:", error);
    showToast("Erro ao conectar com Google Sheets. A entrada não foi registrada.", "error");
    showLoading(false);
    return;
  } finally {
    showLoading(false);
  }

  resetEntradaForm();
  switchTab('dashboard');
}

function resetEntradaForm() {
  selectedEntradaItemsDetails.clear();
  document.getElementById('itemsDropdownSearchEntrada').value = '';
  document.getElementById('selectedItemsRowsContainerEntrada').classList.add('hidden');
  updateMultiselectLabelEntrada();
}

// --- MÓDULO DE CONSULTA DE ESTOQUE ---

function initializeEstoqueModule() {
  document.querySelectorAll('#estoqueCategorySelection .category-card').forEach(card => {
    card.addEventListener('click', () => {
      const category = card.getAttribute('data-category');
      openEstoqueCategory(category);
    });
  });

  document.getElementById('btnGoBackEstoqueCategories').addEventListener('click', () => {
    showEstoqueScreen('categories');
  });

  document.getElementById('btnAbrirHistoricoEstoque').addEventListener('click', () => {
    showEstoqueScreen('historico');
  });
  document.getElementById('btnVoltarHistoricoEstoque').addEventListener('click', () => {
    showEstoqueScreen('categories');
  });
  document.getElementById('btnExportHistoricoEstoquePDF').addEventListener('click', exportHistoricoEstoquePDF);
  ['historicoEstoqueFilterDateStart', 'historicoEstoqueFilterDateEnd', 'historicoEstoqueFilterCategory'].forEach(id => {
    document.getElementById(id).addEventListener('change', applyHistoricoEstoqueFilters);
  });
  document.getElementById('historicoEstoqueFilterSearch').addEventListener('input', applyHistoricoEstoqueFilters);

  document.getElementById('estoqueSearchInput').addEventListener('input', (e) => {
    estoqueSearchQuery = e.target.value;
    renderEstoqueTable();
  });

  document.getElementById('btnCancelEditarEstoque').addEventListener('click', closeEditarEstoqueItemModal);
  document.getElementById('btnConfirmEditarEstoque').addEventListener('click', handleConfirmEditarEstoqueItem);
  document.getElementById('editarEstoqueItemModal').addEventListener('click', (e) => {
    if (e.target.id === 'editarEstoqueItemModal') {
      closeEditarEstoqueItemModal();
    }
  });
}

function showEstoqueScreen(screen) {
  const categorySelection = document.getElementById('estoqueCategorySelection');
  const listSection = document.getElementById('estoqueListSection');
  const historicoSection = document.getElementById('estoqueHistoricoSection');

  categorySelection.classList.add('hidden');
  listSection.classList.add('hidden');
  historicoSection.classList.add('hidden');

  if (screen === 'categories') {
    categorySelection.classList.remove('hidden');
    currentEstoqueCategory = "";
    estoqueSearchQuery = "";
    document.getElementById('estoqueSearchInput').value = '';
  } else if (screen === 'list') {
    listSection.classList.remove('hidden');
  } else if (screen === 'historico') {
    historicoSection.classList.remove('hidden');
    carregarHistoricoEstoque();
  }
}

async function openEstoqueCategory(category) {
  currentEstoqueCategory = category;
  document.getElementById('selectedEstoqueCategoryTitle').textContent = category;
  estoqueSearchQuery = '';
  document.getElementById('estoqueSearchInput').value = '';

  showEstoqueScreen('list');

  // Se a busca de estoque disparada ao abrir a aba ainda estiver em andamento,
  // espera ela terminar antes de renderizar — evita mostrar "Nenhum produto
  // encontrado" só porque o usuário clicou na categoria rápido demais.
  if (stockLevelsFetchPromise) {
    renderEstoqueLoadingState();
    await stockLevelsFetchPromise;
  }

  renderEstoqueTable();
}

// --- HISTÓRICO DE EDIÇÕES DO ESTOQUE ---

let historicoEstoqueRawData = [];
let historicoEstoqueFilteredData = [];

/** Carrega estoque_historico (RLS pública, só leitura) e popula filtros + tabela. */
async function carregarHistoricoEstoque() {
  const tbody = document.getElementById('historicoEstoqueTableBody');
  tbody.innerHTML = `<tr><td colspan="4" style="text-align: center; color: var(--text-secondary); padding: 2rem;">Carregando histórico...</td></tr>`;
  try {
    const data = await supabaseSelectAll('estoque_historico');
    historicoEstoqueRawData = (data || [])
      .map(item => ({ ...item, criadoEmDate: new Date(item.criado_em) }))
      .sort((a, b) => b.criadoEmDate - a.criadoEmDate);
    populateHistoricoEstoqueFilters();
    applyHistoricoEstoqueFilters();
  } catch (e) {
    console.error('Erro ao carregar histórico do estoque:', e);
    tbody.innerHTML = `<tr><td colspan="4" style="text-align: center; color: var(--color-danger); padding: 2rem;">Erro ao carregar histórico: ${e.message}</td></tr>`;
  }
}

/** Mesmo padrão de populateRelatorioFilters: preserva seleção ao recarregar. */
function populateHistoricoEstoqueFilters() {
  const categorySelect = document.getElementById('historicoEstoqueFilterCategory');
  const prevCategory = categorySelect.value;
  categorySelect.innerHTML = '<option value="all">Todas as Categorias</option>';

  const categoriasConhecidas = [...document.querySelectorAll('#estoqueCategorySelection .category-card')]
    .map(card => card.getAttribute('data-category'));
  const categoriasHistorico = historicoEstoqueRawData.map(item => item.categoria).filter(Boolean);
  const categorias = [...new Set([...categoriasConhecidas, ...categoriasHistorico])].sort();

  categorias.forEach(c => {
    const opt = document.createElement('option');
    opt.value = c;
    opt.textContent = c;
    categorySelect.appendChild(opt);
  });

  categorySelect.value = [...categorySelect.options].some(o => o.value === prevCategory) ? prevCategory : 'all';

  if (!document.getElementById('historicoEstoqueFilterDateStart').value && historicoEstoqueRawData.length > 0) {
    const dates = historicoEstoqueRawData.map(item => item.criadoEmDate);
    const minDate = new Date(Math.min(...dates));
    const maxDate = new Date(Math.max(...dates));
    const toISODate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    document.getElementById('historicoEstoqueFilterDateStart').value = toISODate(minDate);
    document.getElementById('historicoEstoqueFilterDateEnd').value = toISODate(maxDate);
  }
}

function applyHistoricoEstoqueFilters() {
  const dateStartVal = document.getElementById('historicoEstoqueFilterDateStart').value;
  const dateEndVal = document.getElementById('historicoEstoqueFilterDateEnd').value;
  const categoryVal = document.getElementById('historicoEstoqueFilterCategory').value;
  const searchVal = document.getElementById('historicoEstoqueFilterSearch').value.trim().toLowerCase();

  const start = dateStartVal ? new Date(dateStartVal + 'T00:00:00') : null;
  const end = dateEndVal ? new Date(dateEndVal + 'T23:59:59') : null;

  historicoEstoqueFilteredData = historicoEstoqueRawData.filter(item => {
    if (start && item.criadoEmDate < start) return false;
    if (end && item.criadoEmDate > end) return false;
    if (categoryVal !== 'all' && item.categoria !== categoryVal) return false;
    if (searchVal && !item.produto.toLowerCase().includes(searchVal)) return false;
    return true;
  });

  renderHistoricoEstoqueTable();
}

/** Converte o jsonb {campo: {de, para}} salvo pela RPC estoque_editar num texto "Campo: de → para". */
function formatHistoricoEstoqueDetalhe(detalhes) {
  if (!detalhes || typeof detalhes !== 'object' || Object.keys(detalhes).length === 0) return '—';
  const labels = { produto: 'Produto', un: 'Unidade', saldo: 'Saldo', categoria: 'Categoria', ata: 'ATA', preco_ata: 'Preço ATA' };
  const formatValor = (campo, valor) => {
    if (valor === null || valor === undefined || valor === '') return '—';
    if (campo === 'preco_ata') return formatCurrencyBRL(valor);
    if (campo === 'saldo') return formatDataLabelValue(valor);
    if (campo === 'ata') return valor ? 'Sim' : 'Não';
    return String(valor);
  };
  return Object.entries(detalhes)
    .map(([campo, { de, para }]) => `${labels[campo] || campo}: ${formatValor(campo, de)} → ${formatValor(campo, para)}`)
    .join(' · ');
}

function renderHistoricoEstoqueTable() {
  const tbody = document.getElementById('historicoEstoqueTableBody');
  document.getElementById('historicoEstoqueContador').textContent = `${historicoEstoqueFilteredData.length} registro(s)`;

  if (historicoEstoqueFilteredData.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" style="text-align: center; color: var(--text-secondary); padding: 2rem;">Nenhuma edição encontrada para esses filtros</td></tr>`;
    return;
  }

  tbody.innerHTML = historicoEstoqueFilteredData.map(item => `
    <tr>
      <td>${formatSupabaseTimestampBR(item.criado_em)}</td>
      <td>${item.produto}</td>
      <td>${item.categoria || '—'}</td>
      <td>${formatHistoricoEstoqueDetalhe(item.detalhes)}</td>
    </tr>
  `).join('');
}

/** Clone de exportRelatorioPDF (jsPDF + autoTable), mesmo cabeçalho/estilo, pro Histórico do Estoque. */
function exportHistoricoEstoquePDF() {
  if (historicoEstoqueFilteredData.length === 0) {
    showToast('Nenhum registro para exportar com esses filtros.', 'warning');
    return;
  }

  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();

  const now = new Date();
  const generatedAt = `${now.toLocaleDateString('pt-BR')} ${now.toLocaleTimeString('pt-BR')}`;

  const dateStartVal = document.getElementById('historicoEstoqueFilterDateStart').value;
  const dateEndVal = document.getElementById('historicoEstoqueFilterDateEnd').value;
  const categoryVal = document.getElementById('historicoEstoqueFilterCategory').value;

  doc.setFontSize(16);
  doc.setTextColor(15, 23, 42);
  doc.text('Histórico de Edições do Estoque', 14, 18);

  doc.setFontSize(9.5);
  doc.setTextColor(71, 85, 105);
  const periodo = `Período: ${dateStartVal ? formatSupabaseDateBR(dateStartVal) : '—'} a ${dateEndVal ? formatSupabaseDateBR(dateEndVal) : '—'}`;
  const filtros = `Categoria: ${categoryVal === 'all' ? 'Todas' : categoryVal}`;
  doc.text(periodo, 14, 25);
  doc.text(filtros, 14, 30.5);
  doc.text(`Gerado em: ${generatedAt}`, 14, 36);

  const tableBody = historicoEstoqueFilteredData.map(item => [
    formatSupabaseTimestampBR(item.criado_em),
    item.produto,
    item.categoria || '—',
    formatHistoricoEstoqueDetalhe(item.detalhes)
  ]);

  doc.autoTable({
    startY: 41,
    head: [['Data/Hora', 'Produto', 'Categoria', 'Alterações']],
    body: tableBody,
    styles: { font: 'helvetica', fontSize: 8, cellPadding: 2.5 },
    headStyles: { fillColor: [37, 99, 235], textColor: 255, fontStyle: 'bold' },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    columnStyles: { 3: { cellWidth: 90 } }
  });

  const fileDate = now.toISOString().split('T')[0];
  doc.save(`Historico_Estoque_${fileDate}.pdf`);
}

function renderEstoqueLoadingState() {
  const tbody = document.getElementById('estoqueTableBody');
  tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: var(--text-secondary); padding: 2rem;">Carregando itens do estoque...</td></tr>`;
}

function getCategoryForProduct(productName) {
  const stockMatch = stockData.find(item => item.produto === productName);
  if (stockMatch && stockMatch.categoria) return stockMatch.categoria;

  const match = rawData.find(item => item.produto === productName);
  return match ? match.categoria : '';
}

/**
 * A edição direta de produto (lápis na Consulta de Estoque) só existe com o
 * Supabase ligado (ver callEstoqueEditar) — enquanto USE_SUPABASE for false,
 * a planilha continua sendo a única forma de editar, como sempre foi. Também
 * fica fora do alcance do perfil visitante, que já nem vê a quantidade real.
 */
function podeEditarEstoque() {
  return USE_SUPABASE && currentUserRole !== 'visitante';
}

function renderEstoqueTable() {
  const tbody = document.getElementById('estoqueTableBody');
  const actionsHeader = document.getElementById('estoqueActionsHeader');
  tbody.innerHTML = '';

  const canEdit = podeEditarEstoque();
  if (actionsHeader) actionsHeader.classList.toggle('hidden', !canEdit);

  let items = stockData.filter(item =>
    getCategoryForProduct(item.produto).toLowerCase() === currentEstoqueCategory.toLowerCase()
  );

  if (estoqueSearchQuery) {
    const q = estoqueSearchQuery.toLowerCase();
    items = items.filter(item => item.produto.toLowerCase().includes(q));
  }

  items = items.slice().sort((a, b) => a.produto.localeCompare(b.produto));

  if (items.length === 0) {
    const message = stockLevelsLoadFailed
      ? 'Não foi possível carregar os dados do estoque. Verifique sua conexão e tente novamente.'
      : 'Nenhum produto encontrado nesta categoria';
    const colspan = canEdit ? 5 : 4;
    tbody.innerHTML = `<tr><td colspan="${colspan}" style="text-align: center; color: ${stockLevelsLoadFailed ? 'var(--color-danger)' : 'var(--text-secondary)'}; padding: 2rem;">${message}</td></tr>`;
    return;
  }

  items.forEach(item => {
    const tr = document.createElement('tr');
    const qtyCellHtml = currentUserRole === 'visitante'
      ? (Number(item.total) > 0
          ? '<span class="badge badge-success">Disponível</span>'
          : '<span class="badge badge-danger">Esgotado</span>')
      : formatDataLabelValue(item.total);
    const ataCellHtml = item.ata === true
      ? '<span class="badge badge-success">Sim</span>'
      : (item.ata === false ? '<span class="badge badge-pending">Não</span>' : '<span style="color: var(--text-muted);">—</span>');
    tr.innerHTML = `
      <td style="font-weight: 600; color: var(--text-primary);">${item.produto}</td>
      <td style="color: var(--text-secondary); text-align: center;">${item.un}</td>
      <td style="font-weight: 500; text-align: center;">${qtyCellHtml}</td>
      <td style="text-align: center;">${ataCellHtml}</td>
      ${canEdit ? `
      <td style="text-align: center;">
        <button type="button" class="estoque-edit-btn" title="Editar produto" aria-label="Editar produto">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 20h9"></path>
            <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
          </svg>
        </button>
      </td>` : ''}
    `;
    if (canEdit) {
      tr.querySelector('.estoque-edit-btn').addEventListener('click', () => openEditarEstoqueItemModal(item));
    }
    tbody.appendChild(tr);
  });
}

let editarEstoqueItemAtual = null;

function openEditarEstoqueItemModal(item) {
  editarEstoqueItemAtual = item;
  document.getElementById('editarEstoqueProduto').value = item.produto;
  document.getElementById('editarEstoqueUnidade').value = item.un || '';
  document.getElementById('editarEstoqueQuantidade').value = item.total;
  document.getElementById('editarEstoqueCategoria').value = item.categoria || '';
  document.getElementById('editarEstoqueAta').value = item.ata === true ? 'true' : (item.ata === false ? 'false' : '');
  document.getElementById('editarEstoquePrecoAta').value = (item.precoAta !== null && item.precoAta !== undefined) ? item.precoAta : '';
  document.getElementById('editarEstoqueSenha').value = '';
  document.getElementById('editarEstoqueError').classList.add('hidden');
  document.getElementById('editarEstoqueItemModal').classList.remove('hidden');
  carregarEditarEstoqueCatmatInfo();
}

function closeEditarEstoqueItemModal() {
  document.getElementById('editarEstoqueItemModal').classList.add('hidden');
  editarEstoqueItemAtual = null;
}

/** Senha da Diretoria já digitada no próprio modal "Editar Produto" — reaproveitada pelo "Trocar" do box de CATMAT, sem pedir de novo. */
function obterSenhaEditarEstoqueSessao() {
  const senha = document.getElementById('editarEstoqueSenha').value;
  if (!senha) {
    showToast("Informe a senha da Diretoria para trocar o CATMAT.", "warning");
    return null;
  }
  return senha;
}

const CATMAT_STATUS_LABEL = { aprovado: 'Aprovado', pendente: 'Pendente', sem_correspondencia: 'Sem correspondência' };

/** Busca (de novo, do banco) e redesenha o box de Grupo/Classe/PDM/CATMAT/Descrição do item sendo editado. */
async function carregarEditarEstoqueCatmatInfo() {
  const item = editarEstoqueItemAtual;
  const box = document.getElementById('editarEstoqueCatmatInfo');
  if (!item || !box) return;

  box.innerHTML = '<p class="catmat-info-loading">Carregando...</p>';
  try {
    const linha = await buscarCatmatMapeamentoPorEstoqueId(item.id);
    renderEditarEstoqueCatmatInfo(item, linha);
  } catch (error) {
    console.error("Erro ao buscar mapeamento CATMAT do item:", error);
    box.innerHTML = `<p class="catmat-info-empty">Erro ao buscar informações de CATMAT: ${error.message}</p>`;
  }
}

function renderEditarEstoqueCatmatInfo(item, linha) {
  const box = document.getElementById('editarEstoqueCatmatInfo');
  const abrirTrocar = () => abrirTrocarCatmatModal(
    { estoqueId: item.id, produto: item.produto },
    { obterSenha: obterSenhaEditarEstoqueSessao, aoConcluir: carregarEditarEstoqueCatmatInfo }
  );

  if (!linha) {
    box.innerHTML = `
      <p class="catmat-info-empty">Nenhuma informação de CATMAT vinculada a este item ainda.</p>
      <button type="button" class="btn-link-warning" id="btnTrocarCatmatEstoque">✎ Buscar CATMAT</button>
    `;
    box.querySelector('#btnTrocarCatmatEstoque').addEventListener('click', abrirTrocar);
    return;
  }

  const statusLabel = CATMAT_STATUS_LABEL[linha.status] || linha.status;
  const info = linha.codigoItem ? `
    <div class="catmat-info-rows">
      <div><strong>CATMAT:</strong> ${linha.codigoItem}</div>
      <div><strong>Grupo:</strong> ${linha.nomeGrupo || '—'} (${linha.codigoGrupo ?? '—'})</div>
      <div><strong>Classe:</strong> ${linha.nomeClasse || '—'} (${linha.codigoClasse ?? '—'})</div>
      <div><strong>PDM:</strong> ${linha.nomePdm || '—'} (${linha.codigoPdm ?? '—'})</div>
    </div>
    <p class="catmat-info-desc">${linha.descricaoItem || ''}</p>
  ` : `<p class="catmat-info-empty">Sem correspondência encontrada no catálogo do CATMAT.</p>`;

  box.innerHTML = `
    <div class="catmat-info-header">
      <span class="catmat-info-status catmat-info-status--${linha.status}">${statusLabel}</span>
      <button type="button" class="btn-link-warning" id="btnTrocarCatmatEstoque">✎ Trocar</button>
    </div>
    ${info}
  `;
  box.querySelector('#btnTrocarCatmatEstoque').addEventListener('click', abrirTrocar);
}

async function handleConfirmEditarEstoqueItem() {
  if (!editarEstoqueItemAtual) return;

  const errorEl = document.getElementById('editarEstoqueError');
  errorEl.classList.add('hidden');

  const produto = document.getElementById('editarEstoqueProduto').value.trim();
  const un = document.getElementById('editarEstoqueUnidade').value.trim();
  const quantidadeStr = document.getElementById('editarEstoqueQuantidade').value;
  const categoria = document.getElementById('editarEstoqueCategoria').value;
  const ataStr = document.getElementById('editarEstoqueAta').value;
  const precoAtaStr = document.getElementById('editarEstoquePrecoAta').value;
  const senha = document.getElementById('editarEstoqueSenha').value;

  if (!produto) {
    errorEl.textContent = 'Informe o nome do produto.';
    errorEl.classList.remove('hidden');
    return;
  }
  if (quantidadeStr === '' || Number(quantidadeStr) < 0) {
    errorEl.textContent = 'Informe uma quantidade válida (zero ou mais).';
    errorEl.classList.remove('hidden');
    return;
  }
  if (precoAtaStr !== '' && Number(precoAtaStr) < 0) {
    errorEl.textContent = 'O preço de ATA não pode ser negativo.';
    errorEl.classList.remove('hidden');
    return;
  }
  if (!senha) {
    errorEl.textContent = 'Informe a senha da Diretoria.';
    errorEl.classList.remove('hidden');
    return;
  }

  const confirmBtn = document.getElementById('btnConfirmEditarEstoque');
  setButtonProcessing(confirmBtn, 'Salvando...');

  try {
    const resData = await callEstoqueEditar({
      id: editarEstoqueItemAtual.id,
      produto,
      un,
      saldo: Number(quantidadeStr),
      categoria,
      ata: ataStr === '' ? null : (ataStr === 'true'),
      precoAta: precoAtaStr === '' ? null : Number(precoAtaStr),
      senha
    });

    if (resData && resData.status === 'success') {
      showToast("Produto atualizado!", "success");
      closeEditarEstoqueItemModal();
      await fetchStockLevels();
      renderEstoqueTable();
    } else {
      throw new Error(resData.message || "Erro ao atualizar o produto.");
    }
  } catch (error) {
    console.error("Erro ao editar produto do estoque:", error);
    errorEl.textContent = error.message || "Erro ao atualizar o produto. Tente novamente.";
    errorEl.classList.remove('hidden');
    document.getElementById('editarEstoqueSenha').value = '';
  } finally {
    clearButtonProcessing(confirmBtn);
  }
}

// --- MÓDULO DE PONTO DE PEDIDO (ACESSO RESTRITO AO PERFIL ADMINISTRADOR) ---

const PONTO_PEDIDO_YELLOW_MARGIN = 0.3; // 30% acima do Ponto de Pedido = status "Amarelo"

function initializePontoPedidoModule() {
  document.getElementById('pontoPedidoCategoryFilter').addEventListener('change', renderPontoPedidoTable);
  document.getElementById('pontoPedidoPontoPedidoFilter').addEventListener('change', renderPontoPedidoTable);
  document.getElementById('pontoPedidoAtaFilter').addEventListener('change', renderPontoPedidoTable);
  document.getElementById('btnGerarPontoCompra').addEventListener('click', handleGerarPontoCompra);
  document.getElementById('btnCancelarPontoCompraSelecionavel').addEventListener('click', handleCancelarPontoCompraSelecionavel);
  document.getElementById('btnSeguintePontoCompraSelecionavel').addEventListener('click', handleSeguintePontoCompraSelecionavel);
  document.getElementById('btnCancelarPontoCompraFinalizar').addEventListener('click', handleCancelarPontoCompraFinalizar);
  document.getElementById('btnBaixarManifestacaoInteresse').addEventListener('click', handleBaixarManifestacaoInteresse);
  document.getElementById('btnBaixarApendiceII').addEventListener('click', handleBaixarApendiceIIPdf);
  document.getElementById('btnBaixarPoEditavelAtaNao').addEventListener('click', handleBaixarPoEditavelAtaNao);

  document.getElementById('btnAbrirListaPropriaAta').addEventListener('click', abrirListaPropriaAtaModal);
  document.getElementById('btnAbrirNovoProduto').addEventListener('click', abrirNovoProdutoModal);
  document.getElementById('btnCancelarNovoProduto').addEventListener('click', fecharNovoProdutoModal);
  document.getElementById('btnBuscarNovoProduto').addEventListener('click', handleBuscarNovoProduto);
  document.getElementById('novoProdutoNome').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); handleBuscarNovoProduto(); }
  });
  document.getElementById('btnCancelarListaPropriaAta').addEventListener('click', fecharListaPropriaAtaModal);
  document.getElementById('btnExtrairListaPropriaAta').addEventListener('click', handleExtrairListaPropriaAta);
  document.getElementById('btnCancelPedidoObtencao').addEventListener('click', fecharPedidoObtencaoModal);
  document.getElementById('pedidoObtencaoModal').addEventListener('click', (e) => {
    if (e.target.id === 'pedidoObtencaoModal') {
      fecharPedidoObtencaoModal();
    }
  });
  document.getElementById('btnBaixarPedidoObtencaoPDF').addEventListener('click', handleBaixarPedidoObtencaoPDF);
  document.getElementById('btnBaixarPedidoObtencaoDocx').addEventListener('click', handleBaixarPedidoObtencaoDocx);
  document.getElementById('btnEnviarPedidoObtencaoEmail').addEventListener('click', handleEnviarPedidoObtencaoEmail);

  document.getElementById('btnCancelEditarPontoPedido').addEventListener('click', closeEditarPontoPedidoModal);
  document.getElementById('btnConfirmEditarPontoPedido').addEventListener('click', handleConfirmEditarPontoPedido);
  document.getElementById('editarPontoPedidoModal').addEventListener('click', (e) => {
    if (e.target.id === 'editarPontoPedidoModal') {
      closeEditarPontoPedidoModal();
    }
  });
}

/**
 * Calcula o status de reposição de um produto a partir do estoque atual e
 * do Ponto de Pedido (preenchido manualmente na aba "Estoque", coluna F):
 *   - "vermelho": estoque já está no Ponto de Pedido ou abaixo — hora de encomendar
 *   - "amarelo": estoque está até 30% acima do Ponto de Pedido — perto de precisar pedir
 *   - "verde": estoque está confortavelmente acima do Ponto de Pedido
 *   - null: produto ainda não tem Ponto de Pedido definido na planilha
 */
function getPontoPedidoStatus(total, pontoPedido) {
  if (!pontoPedido || pontoPedido <= 0) return null;
  if (total <= pontoPedido) return 'vermelho';
  if (total <= pontoPedido * (1 + PONTO_PEDIDO_YELLOW_MARGIN)) return 'amarelo';
  return 'verde';
}

/**
 * Busca em paralelo os níveis de estoque (aba "Estoque") e os dados de
 * fornecedor (aba "Demanda"), aplica o Ponto de Pedido da Demanda em cima
 * do estoque, e então desenha a tabela — usado ao abrir a aba Ponto de Pedido.
 */
async function carregarPontoPedidoDados() {
  stockLevelsFetchPromise = fetchStockLevels();
  await Promise.all([stockLevelsFetchPromise, fetchDemandaData()]);
  aplicarPontoPedidoDaDemanda();
  renderPontoPedidoTable();
}

/**
 * Mesmo carregamento de carregarPontoPedidoDados(), só que alimenta os KPIs
 * "Itens a Encomendar"/"Itens Status Próximo" e o gráfico de barras por
 * categoria do Dashboard, em vez da tabela da aba Ponto de Pedido. É uma
 * foto do estado ATUAL do estoque — por isso não participa de
 * applyFilters()/updateKPIs() (que filtram rawData por período/setor), e
 * precisa do próprio fetch porque o Dashboard é a aba inicial e pode abrir
 * antes de qualquer aba que já carregue stockData/demandaData sozinha.
 */
async function carregarAlertaPontoPedidoDashboard() {
  stockLevelsFetchPromise = fetchStockLevels();
  await Promise.all([stockLevelsFetchPromise, fetchDemandaData()]);
  aplicarPontoPedidoDaDemanda();
  renderAlertaPontoPedidoDashboard();
}

function renderAlertaPontoPedidoDashboard() {
  const porCategoria = {}; // { categoria: { vermelho: n, amarelo: n } }
  let totalVermelho = 0;
  let totalAmarelo = 0;

  stockData.forEach(item => {
    const status = getPontoPedidoStatus(item.total, item.pontoPedido);
    if (status !== 'vermelho' && status !== 'amarelo') return;

    const categoria = getCategoryForProduct(item.produto) || 'Sem categoria';
    if (!porCategoria[categoria]) porCategoria[categoria] = { vermelho: 0, amarelo: 0 };
    porCategoria[categoria][status]++;

    if (status === 'vermelho') totalVermelho++;
    else totalAmarelo++;
  });

  document.getElementById('kpiItensEncomendar').textContent = formatDataLabelValue(totalVermelho);
  document.getElementById('kpiItensProximo').textContent = formatDataLabelValue(totalAmarelo);

  const categorias = Object.keys(porCategoria).sort((a, b) =>
    (porCategoria[b].vermelho + porCategoria[b].amarelo) - (porCategoria[a].vermelho + porCategoria[a].amarelo)
  );

  updateChart('chartPontoPedidoAlertas', 'bar', categorias, [
    {
      label: 'Encomendar',
      data: categorias.map(c => porCategoria[c].vermelho),
      backgroundColor: '#ef4444'
    },
    {
      label: 'Próximo',
      data: categorias.map(c => porCategoria[c].amarelo),
      backgroundColor: '#f59e0b'
    }
  ], {
    plugins: {
      legend: { display: true },
      datalabels: {
        display: (context) => context.dataset.data[context.dataIndex] > 0,
        align: 'center',
        anchor: 'center',
        color: '#ffffff',
        font: { family: 'Inter', size: 12, weight: '700' },
        formatter: formatDataLabelValue
      }
    },
    scales: {
      x: { ticks: { callback: wrappedTickLabel } },
      y: { beginAtZero: true, ticks: { precision: 0 } }
    }
  });
}

/**
 * Sobrepõe em stockData o Ponto de Pedido cadastrado na coluna B da aba
 * "Demanda" (casando pelo nome do produto), quando existir. Isso permite
 * cadastrar o Ponto de Pedido só na aba Demanda — sem precisar duplicar o
 * mesmo valor manualmente na coluna F da aba Estoque. Quando o produto não
 * tem uma linha correspondente na Demanda, o valor da aba Estoque (se
 * houver) continua valendo normalmente.
 */
function aplicarPontoPedidoDaDemanda() {
  if (!Array.isArray(demandaData) || demandaData.length === 0) return;

  const pontoPedidoPorNome = {};
  demandaData.forEach(d => {
    if (d.material && d.pontoPedido > 0) {
      pontoPedidoPorNome[d.material.toLowerCase()] = d.pontoPedido;
    }
  });

  stockData.forEach(item => {
    const pontoDaDemanda = pontoPedidoPorNome[item.produto.toLowerCase()];
    if (pontoDaDemanda) {
      item.pontoPedido = pontoDaDemanda;
    }
  });
}

/**
 * Lê os 3 filtros da tela Ponto de Compra e devolve { categoria,
 * pontoPedido ('todos'|'sim'|'nao'), ata ('' |'sim'|'nao') }.
 */
function lerFiltrosPontoCompra() {
  const categoriaEl = document.getElementById('pontoPedidoCategoryFilter');
  const pontoPedidoEl = document.getElementById('pontoPedidoPontoPedidoFilter');
  const ataEl = document.getElementById('pontoPedidoAtaFilter');
  return {
    categoria: categoriaEl ? categoriaEl.value : '',
    pontoPedido: pontoPedidoEl ? pontoPedidoEl.value : 'todos',
    ata: ataEl ? ataEl.value : ''
  };
}

/**
 * Aplica os 3 filtros (Categoria, Ponto de Pedido, ATA) sobre stockData.
 * Devolve null se a Categoria ou a ATA ainda não foram escolhidas (os dois
 * filtros obrigatórios pra ter uma lista — Ponto de Pedido sozinho não
 * define o suficiente, e a ATA decide qual fluxo o GERAR vai abrir).
 */
function getItensFiltradosPontoCompra() {
  const { categoria, pontoPedido, ata } = lerFiltrosPontoCompra();
  if (!categoria || !ata) return null;

  let items = stockData.filter(item =>
    getCategoryForProduct(item.produto).toLowerCase() === categoria.toLowerCase()
  );

  if (pontoPedido === 'sim') {
    // "Precisa de atenção": status Encomendar (vermelho) ou Próximo (amarelo).
    items = items.filter(item => {
      const status = getPontoPedidoStatus(item.total, item.pontoPedido);
      return status === 'vermelho' || status === 'amarelo';
    });
  } else if (pontoPedido === 'nao') {
    // Status Ok (verde) — estoque confortavelmente acima do Ponto de Pedido.
    items = items.filter(item => getPontoPedidoStatus(item.total, item.pontoPedido) === 'verde');
  }

  items = items.filter(item => ata === 'sim' ? item.ata === true : item.ata !== true);

  return items.slice().sort((a, b) => a.produto.localeCompare(b.produto));
}

function atualizarBotaoGerarPontoCompra() {
  const btn = document.getElementById('btnGerarPontoCompra');
  if (!btn) return;
  const { categoria, ata } = lerFiltrosPontoCompra();
  btn.disabled = !(categoria && ata);
}

function renderPontoPedidoTable() {
  const tbody = document.getElementById('pontoPedidoTableBody');
  const actionsHeader = document.getElementById('pontoPedidoActionsHeader');
  tbody.innerHTML = '';

  atualizarBotaoGerarPontoCompra();

  const canEdit = podeEditarEstoque();
  if (actionsHeader) actionsHeader.classList.toggle('hidden', !canEdit);
  const colspan = canEdit ? 6 : 5;

  const items = getItensFiltradosPontoCompra();

  if (items === null) {
    tbody.innerHTML = `<tr><td colspan="${colspan}" style="text-align: center; color: var(--text-secondary); padding: 2rem;">Selecione ao menos a Categoria e a ATA para consultar</td></tr>`;
    return;
  }

  if (items.length === 0) {
    const message = stockLevelsLoadFailed
      ? 'Não foi possível carregar os dados do estoque. Verifique sua conexão e tente novamente.'
      : 'Nenhum produto encontrado para esses filtros';
    tbody.innerHTML = `<tr><td colspan="${colspan}" style="text-align: center; color: ${stockLevelsLoadFailed ? 'var(--color-danger)' : 'var(--text-secondary)'}; padding: 2rem;">${message}</td></tr>`;
    return;
  }

  items.forEach(item => {
    const tr = document.createElement('tr');
    const status = getPontoPedidoStatus(item.total, item.pontoPedido);

    let statusHtml;
    if (status === 'vermelho') {
      statusHtml = '<span class="badge badge-danger">Encomendar</span>';
    } else if (status === 'amarelo') {
      statusHtml = '<span class="badge badge-pending">Próximo</span>';
    } else if (status === 'verde') {
      statusHtml = '<span class="badge badge-success">Ok</span>';
    } else {
      statusHtml = '<span style="color: var(--text-muted); font-size: 0.8125rem;">Sem ponto definido</span>';
    }

    const ataHtml = item.ata === true
      ? '<span class="badge badge-success">Sim</span>'
      : (item.ata === false ? '<span class="badge badge-pending">Não</span>' : '<span style="color: var(--text-muted);">—</span>');

    tr.innerHTML = `
      <td style="font-weight: 600; color: var(--text-primary);">${item.produto}</td>
      <td style="font-weight: 500;">${formatDataLabelValue(item.total)}</td>
      <td style="color: var(--text-secondary);">${item.pontoPedido ? formatDataLabelValue(item.pontoPedido) : '—'}</td>
      <td style="text-align: center;">${ataHtml}</td>
      <td>${statusHtml}</td>
      ${canEdit ? `
      <td style="text-align: center;">
        <button type="button" class="estoque-edit-btn" title="Editar Ponto de Pedido" aria-label="Editar Ponto de Pedido">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 20h9"></path>
            <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
          </svg>
        </button>
      </td>` : ''}
    `;
    if (canEdit) {
      tr.querySelector('.estoque-edit-btn').addEventListener('click', () => openEditarPontoPedidoModal(item));
    }
    tbody.appendChild(tr);
  });
}

/**
 * Botão GERAR da tela Ponto de Compra. Com ATA=Sim, reaproveita 100% o
 * fluxo já existente do Pedido de Obtenção (mesmo modal, mesma geração de
 * PDF/e-mail). Com ATA=Não, o fluxo de casamento com o CATMAT/Pesquisa de
 * Preços ainda está em construção (próxima etapa combinada) — por ora só
 * avisa.
 */
function handleGerarPontoCompra() {
  const items = getItensFiltradosPontoCompra();
  if (items === null) return;

  if (items.length === 0) {
    showToast("Nenhum produto encontrado para esses filtros.", "warning");
    return;
  }

  const { categoria, ata } = lerFiltrosPontoCompra();
  if (ata === 'sim') {
    abrirPedidoObtencaoModalComItens(items, { usarDescricaoCatmat: true });
  } else {
    iniciarFluxoCatmat(items, categoria);
  }
}

// =====================================================================
// GERAR com ATA = Não: casamento por descrição com o catálogo do CATMAT
// (PDM + Item) + Pesquisa de Preços do Compras.gov. A API oficial
// (dadosabertos.compras.gov.br) não tem busca por palavra-chave de
// verdade, só por código exato — por isso o casamento por texto é feito
// aqui: compara o nome do produto contra um cache local dos ~15 mil PDMs
// (tabela catmat_pdms) e, depois de escolhido o PDM, contra os itens reais
// daquele PDM, buscados ao vivo (ver supabase-migracao/004_catmat.sql).
// =====================================================================

/** Maiúsculas, sem acento, só letras/números, quebrado em palavras. */
function normalizarTextoBusca(s) {
  return String(s || '')
    .toUpperCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Semelhança de Jaccard entre as palavras da consulta e as do candidato
 * (tamanho da interseção / tamanho da união). Testado ao vivo contra o
 * catálogo real: uma fração simples "quantas palavras da consulta
 * aparecem no candidato" empatava candidatos claramente diferentes (ex.:
 * "PROPELENTE LIQUIDO A GRANEL...") com o candidato certo (ex.: só
 * "DETERGENTE") sempre que os dois compartilhavam uma palavra comum tipo
 * "LIQUIDO" — o Jaccard penaliza candidatos com muita palavra extra
 * irrelevante, então "DETERGENTE" sozinho pontua mais que textos longos
 * que só colidem numa palavra genérica.
 */
function pontuarSemelhancaTexto(tokensConsulta, textoCandidato) {
  const setConsulta = new Set(tokensConsulta);
  const setCandidato = new Set(tokensSignificativos(textoCandidato));
  if (setConsulta.size === 0 || setCandidato.size === 0) return 0;
  let intersecao = 0;
  setConsulta.forEach(t => { if (setCandidato.has(t)) intersecao++; });
  const uniao = setConsulta.size + setCandidato.size - intersecao;
  return uniao === 0 ? 0 : intersecao / uniao;
}

// Números (medidas como "500"/"200" quase nunca aparecem no nome de uma
// família/PDM do CATMAT) e preposições/conectivos comuns (ex.: "LUVA DE
// LATEX" — "DE" não identifica nada) — removidos tanto da pontuação quanto
// da escolha de palavra de referência, pra não inflar à toa a semelhança de
// candidatos que só compartilham uma palavra genérica com o produto.
const PALAVRAS_IRRELEVANTES_BUSCA = new Set([
  'DE', 'DA', 'DO', 'DAS', 'DOS', 'E', 'PARA', 'COM', 'SEM', 'EM', 'A', 'O', 'AS', 'OS'
]);

function tokensSignificativos(texto) {
  return normalizarTextoBusca(texto).filter(t => !/^[0-9]+$/.test(t) && !PALAVRAS_IRRELEVANTES_BUSCA.has(t));
}

/** As até 2 palavras que realmente identificam o produto (ver tokensSignificativos). */
function extrairPalavrasReferencia(nomeProduto) {
  return tokensSignificativos(nomeProduto).slice(0, 2);
}

/**
 * Filtra `lista` exigindo que o candidato contenha as palavras de
 * referência do produto (ver extrairPalavrasReferencia) — tenta primeiro
 * com as duas (primeira + segunda palavra), e só cai pra exigir só a
 * primeira se isso não achar nada. Corrige um problema visto ao testar com
 * produtos reais: pontuar por semelhança geral (Jaccard) deixava uma
 * palavra genérica compartilhada (tipo "LÍQUIDO") valer quase o mesmo que a
 * palavra que de fato identifica o produto, trazendo materiais sem nada a
 * ver no meio dos resultados. Exigir a palavra de referência primeiro, e só
 * DEPOIS ordenar por semelhança entre quem sobrou, resolve isso.
 */
function filtrarPorPalavrasReferencia(lista, extrairTexto, palavrasReferencia) {
  if (palavrasReferencia.length === 0) return lista;

  const contemTodas = (item, palavras) => {
    const tokens = new Set(normalizarTextoBusca(extrairTexto(item)));
    return palavras.every(p => tokens.has(p));
  };

  if (palavrasReferencia.length >= 2) {
    const comAsDuas = lista.filter(item => contemTodas(item, palavrasReferencia.slice(0, 2)));
    if (comAsDuas.length > 0) return comAsDuas;
  }
  return lista.filter(item => contemTodas(item, [palavrasReferencia[0]]));
}

let catmatPdmsCache = null;

/** Carrega (uma vez só, fica em memória) os ~15 mil PDMs ativos do cache local. */
async function carregarCatmatPdmsCache() {
  if (catmatPdmsCache) return catmatPdmsCache;
  const rows = await supabaseSelectAll('catmat_pdms');
  catmatPdmsCache = rows.map(r => ({
    codigoPdm: r.codigo_pdm,
    nomePdm: r.nome_pdm,
    codigoGrupo: r.codigo_grupo,
    nomeGrupo: r.nome_grupo,
    codigoClasse: r.codigo_classe,
    nomeClasse: r.nome_classe
  }));
  return catmatPdmsCache;
}

/** Até 20 PDMs que contêm a(s) palavra(s) de referência, mais parecido primeiro. */
async function buscarPdmsParecidos(nomeProduto) {
  const pdms = await carregarCatmatPdmsCache();
  const tokens = tokensSignificativos(nomeProduto);
  const referencia = extrairPalavrasReferencia(nomeProduto);
  const candidatos = filtrarPorPalavrasReferencia(pdms, p => p.nomePdm, referencia);

  return candidatos
    .map(p => Object.assign({}, p, { score: pontuarSemelhancaTexto(tokens, p.nomePdm) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 20);
}

/**
 * Busca ao vivo até 500 itens de um PDM escolhido. Passa pelo Apps Script
 * (SCRIPT_URL, ?action=catmat_itens_pdm) em vez de chamar a API do CATMAT
 * direto — ela bloqueia com 403 qualquer requisição que chegue com cabeçalho
 * Origin, ou seja, qualquer chamada direta do navegador (confirmado ao vivo:
 * sem Origin funciona, com Origin não). O Apps Script já faz esse mesmo
 * papel de ponte pro Drive e pro e-mail.
 */
async function buscarItensCatmatDoPdm(codigoPdm) {
  const url = `${SCRIPT_URL}?action=catmat_itens_pdm&codigoPdm=${encodeURIComponent(codigoPdm)}`;
  const response = await fetch(url, { method: 'GET', cache: 'no-store' });
  if (!response.ok) throw new Error(`Falha ao consultar itens do CATMAT (HTTP ${response.status}).`);
  const data = await response.json();
  return (data.resultado || []).map(it => ({
    codigoItem: it.codigoItem,
    descricaoItem: it.descricaoItem
  }));
}

/** Até 20 itens do PDM escolhido que contêm a(s) palavra(s) de referência, mais parecido primeiro. */
function buscarItensParecidosNoPdm(nomeProduto, itensDoPdm) {
  const tokens = tokensSignificativos(nomeProduto);
  const referencia = extrairPalavrasReferencia(nomeProduto);
  const candidatos = filtrarPorPalavrasReferencia(itensDoPdm, it => it.descricaoItem, referencia);

  return candidatos
    .map(it => Object.assign({}, it, { score: pontuarSemelhancaTexto(tokens, it.descricaoItem) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 20);
}

/**
 * Pesquisa de Preços de um item do CATMAT (últimas compras no governo).
 * Também passa pelo Apps Script (mesmo motivo de buscarItensCatmatDoPdm) —
 * o fallback "sem filtro de data se o último ano vier vazio" agora mora no
 * Code.gs (proxyCatmatPesquisaPreco), já que quem faz a chamada de verdade
 * é ele.
 */
async function buscarPesquisaDePrecos(codigoItem) {
  const url = `${SCRIPT_URL}?action=catmat_pesquisa_preco&codigoItem=${encodeURIComponent(codigoItem)}`;
  const response = await fetch(url, { method: 'GET', cache: 'no-store' });
  if (!response.ok) throw new Error(`Falha ao consultar a Pesquisa de Preços (HTTP ${response.status}).`);
  const data = await response.json();
  const resultados = data.resultado || [];

  return resultados
    .slice()
    .sort((a, b) => new Date(b.dataCompra) - new Date(a.dataCompra))
    .slice(0, 5)
    .map(r => ({
      dataCompra: r.dataCompra,
      precoUnitario: Number(r.precoUnitario) || 0,
      nomeFornecedor: r.nomeFornecedor || '',
      // CNPJ do fornecedor ("número de identificação") — a API do
      // Compras.gov já devolve esse campo, só não era usado até agora;
      // vira a coluna de CNPJ no Apêndice II em PDF.
      niFornecedor: r.niFornecedor || '',
      nomeUasg: r.nomeUasg || '',
      estado: r.estado || ''
    }));
}

/** Cria/atualiza os dados de fornecedor de um material na Demanda. */
async function callDemandaEditarFornecedor({ material, descricaoFornecedor, unidade, quantidade, valorUnitario, catmat, senha }) {
  if (!USE_SUPABASE) {
    return { status: 'error', message: 'Essa funcionalidade só está disponível com o Supabase ativado.' };
  }
  return rpcResultParaRespostaLegada(
    await supabaseClient.rpc('demanda_editar_fornecedor', {
      p_material: material,
      p_descricao_fornecedor: descricaoFornecedor,
      p_unidade: unidade,
      p_quantidade: quantidade,
      p_valor_unitario: (valorUnitario !== undefined && valorUnitario !== null && valorUnitario !== '') ? valorUnitario : null,
      p_catmat: catmat,
      p_senha: senha
    }),
    data => ({ item: mapDemandaRowToItem(data) })
  );
}

// --- Etapa A: revisão em lote (Descrição/CATMAT já vêm do Mapeamento CATMAT) ---
//
// Antes, o GERAR com ATA=Não buscava a família CATMAT (PDM) e o item de
// cada produto um por um, do zero. Agora que o Mapeamento CATMAT
// (estoque_catmat_mapeamento) já cobre quase todo o Estoque, esse
// casamento é só carregado de uma vez pra toda a lista — só quando a
// sugestão salva estiver errada é que se usa o "Trocar" (reaproveita o
// MESMO modal de 2 etapas — PDM -> Item — já construído pro lápis
// "Editar Produto" do Estoque, abrirTrocarCatmatModal).

let catmatFlowItens = [];        // [{estoqueId, produto, estoqueAtual, pontoPedido, un}]
let catmatFlowSelecionados = []; // paralelo a catmatFlowItens: boolean
let catmatFlowMapeamento = [];   // paralelo a catmatFlowItens: linha de estoque_catmat_mapeamento | null
let catmatFlowRevisado = [];     // paralelo a catmatFlowItens: boolean (só visual — Manter/Trocar já usado)

// --- Etapa B: Pesquisa de Preços (até 3) + Unidade/Quantidades, item por item ---

let catmatFlowIndex = 0;
let catmatFlowResultados = [];        // paralelo aos itens selecionados: null (pulado) ou {codigoItem, descricaoItem, unidade, qtdMinima, qtdMaxima, qtdTotal}
let catmatFlowPrecosDisponiveis = []; // compras devolvidas pela Pesquisa de Preços do item atual
let catmatFlowPrecosMarcados = [];    // índices (em catmatFlowPrecosDisponiveis) marcados, no máximo 3

// --- Etapa C: cabeçalho + download da Manifestação de Interesse (.docx) ---

let catmatFlowItensFinais = []; // itens resolvidos na Etapa B, prontos pra entrar no docx
let catmatFlowCategoria = ''; // categoria do filtro usado no GERAR — decide se os 4 documentos fixos aparecem na Etapa C
let catmatFlowModoNovoProduto = false; // true = veio do botão "Novo Produto" (1 item avulso, fora do Estoque) — Etapa C mostra só o PO editável

function mostrarPontoCompraScreen(screen) {
  document.getElementById('pontoCompraFiltrosSection').classList.toggle('hidden', screen !== 'filtros');
  document.getElementById('pontoCompraSelecionavelSection').classList.toggle('hidden', screen !== 'selecionavel');
  document.getElementById('pontoCompraCasamentoSection').classList.toggle('hidden', screen !== 'casamento');
  document.getElementById('pontoCompraFinalizarSection').classList.toggle('hidden', screen !== 'finalizar');
}

/** Senha digitada no topo da Etapa A — reaproveitada no Trocar e ao salvar os preços da Etapa B, sem pedir de novo por item. */
function obterSenhaPontoCompraSessao() {
  const senha = document.getElementById('pontoCompraSenha').value;
  if (!senha) {
    showToast("Informe a senha da Diretoria no topo da tela primeiro.", "warning");
    return null;
  }
  return senha;
}

// =====================================================================
// "Gerar lista própria para ATA" — ponto de entrada alternativo ao GERAR
// normal: em vez de filtrar o Estoque por Ponto de Pedido, o usuário sobe
// um PDF simples (uma coluna "Item", um produto por linha — mesma lógica
// de agrupar texto por linha visual já usada em
// extractProductQuantityFromPdf, pro PIM) com a lista exata de produtos
// que ele quer nessa ATA. Cada linha extraída é casada com o produto mais
// parecido do Estoque DENTRO da categoria escolhida (mesmo algoritmo de
// pontuação por palavra de referência usado em todo canto do Ponto de
// Compra) — os itens encontrados entram no EXATO MESMO fluxo de sempre
// (iniciarFluxoCatmat: revisão Manter/Trocar -> preço -> documentos).
// =====================================================================

function abrirListaPropriaAtaModal() {
  document.getElementById('listaPropriaAtaCategoria').value = '';
  document.getElementById('listaPropriaAtaArquivo').value = '';
  document.getElementById('listaPropriaAtaError').classList.add('hidden');
  document.getElementById('listaPropriaAtaModal').classList.remove('hidden');
}

function fecharListaPropriaAtaModal() {
  document.getElementById('listaPropriaAtaModal').classList.add('hidden');
}

/**
 * Extrai uma lista simples de itens de um PDF (uma coluna "Item", uma
 * linha por produto) — reaproveita o agrupamento de texto por linha
 * visual (posição Y) de extractProductQuantityFromPdf, só que aqui cada
 * linha não vazia já é um item (sem colunas de quantidade/situação pra
 * separar). Descarta uma eventual linha de cabeçalho ("ITEM"/"ITENS").
 */
async function extractSimpleItemListFromPdf(file) {
  if (!window.pdfjsLib) return [];
  if (!pdfjsLib.GlobalWorkerOptions.workerSrc) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
  }

  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;

  const rawItems = [];
  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const textContent = await page.getTextContent();
    textContent.items.forEach(item => {
      const str = (item.str || '').trim();
      if (!str) return;
      rawItems.push({ str, x: item.transform[4], y: item.transform[5] });
    });
  }

  const lineTolerance = 3;
  const lines = [];
  rawItems
    .sort((a, b) => b.y - a.y || a.x - b.x)
    .forEach(item => {
      let line = lines.find(l => Math.abs(l.y - item.y) <= lineTolerance);
      if (!line) { line = { y: item.y, items: [] }; lines.push(line); }
      line.items.push(item);
    });

  const HEADER_REGEX = /^itens?$/i;
  return lines
    .map(line => {
      line.items.sort((a, b) => a.x - b.x);
      return line.items.map(i => i.str).join(' ').replace(/\s+/g, ' ').trim();
    })
    .filter(texto => texto && !HEADER_REGEX.test(texto));
}

/** Melhor produto do Estoque (dentro de `candidatos`) parecido com `texto`, ou null se nenhum passar no filtro de palavra de referência. */
function encontrarMelhorItemEstoque(texto, candidatos) {
  const referencia = extrairPalavrasReferencia(texto);
  const filtrados = filtrarPorPalavrasReferencia(candidatos, c => c.produto, referencia);
  if (filtrados.length === 0) return null;

  const tokens = tokensSignificativos(texto);
  let melhor = null;
  let melhorScore = -1;
  filtrados.forEach(c => {
    const score = pontuarSemelhancaTexto(tokens, c.produto);
    if (score > melhorScore) {
      melhorScore = score;
      melhor = c;
    }
  });
  return melhor;
}

async function handleExtrairListaPropriaAta() {
  const errorEl = document.getElementById('listaPropriaAtaError');
  errorEl.classList.add('hidden');

  const categoria = document.getElementById('listaPropriaAtaCategoria').value;
  const arquivo = document.getElementById('listaPropriaAtaArquivo').files[0];

  if (!categoria) {
    errorEl.textContent = 'Selecione a categoria.';
    errorEl.classList.remove('hidden');
    return;
  }
  if (!arquivo) {
    errorEl.textContent = 'Selecione o arquivo PDF.';
    errorEl.classList.remove('hidden');
    return;
  }

  const btn = document.getElementById('btnExtrairListaPropriaAta');
  setButtonProcessing(btn, 'Extraindo...');
  try {
    if (stockLevelsFetchPromise) await stockLevelsFetchPromise;

    const linhas = await extractSimpleItemListFromPdf(arquivo);
    if (linhas.length === 0) {
      errorEl.textContent = 'Não foi possível extrair nenhum item desse PDF.';
      errorEl.classList.remove('hidden');
      return;
    }

    const candidatos = stockData.filter(item => getCategoryForProduct(item.produto).toLowerCase() === categoria.toLowerCase());
    const encontrados = [];
    const naoEncontrados = [];
    linhas.forEach(linha => {
      const melhor = encontrarMelhorItemEstoque(linha, candidatos);
      if (!melhor) {
        naoEncontrados.push(linha);
        return;
      }
      if (!encontrados.some(e => e.id === melhor.id)) {
        encontrados.push(melhor);
      }
    });

    // Itens sem correspondência no Estoque entram na lista do mesmo jeito
    // (como "item novo", sem estoque_id) — assim dá pra ao menos buscar uma
    // classificação parecida no catálogo do CATMAT via "Trocar", mesmo sem
    // o produto existir no Almoxarifado ainda.
    const itensNovos = naoEncontrados.map(linha => ({ id: null, produto: linha, total: null, pontoPedido: null, un: '' }));
    const todosItens = [...encontrados, ...itensNovos];

    fecharListaPropriaAtaModal();
    if (naoEncontrados.length > 0) {
      showToast(`${encontrados.length} de ${linhas.length} itens do PDF encontrados no Estoque — ${naoEncontrados.length} sem correspondência entraram na lista como item novo.`, "warning");
    } else {
      showToast(`${encontrados.length} itens do PDF encontrados no Estoque.`, "success");
    }
    iniciarFluxoCatmat(todosItens, categoria);
  } catch (error) {
    console.error("Erro ao extrair a lista própria para ATA:", error);
    errorEl.textContent = 'Erro ao processar o PDF. Tente novamente.';
    errorEl.classList.remove('hidden');
  } finally {
    clearButtonProcessing(btn);
  }
}

// =====================================================================
// "Novo Produto" — ponto de entrada pra um ÚNICO item avulso, fora do
// Estoque: a pessoa digita o nome, busca a classificação no CATMAT
// (reaproveita o MESMO assistente PDM->Item do "Trocar", em modo local —
// sem estoque_id, não grava nada em catmat_mapeamento_salvar) e segue pra
// pesquisa de preço. No final (finalizarFluxoCatmat), só o PO editável
// fica disponível — não faz sentido gerar Manifestação de Interesse,
// Apêndice II nem os documentos fixos pra um item avulso fora de uma
// ATA/SRP.
// =====================================================================

function abrirNovoProdutoModal() {
  document.getElementById('novoProdutoNome').value = '';
  document.getElementById('novoProdutoSenha').value = '';
  document.getElementById('novoProdutoError').classList.add('hidden');
  document.getElementById('novoProdutoModal').classList.remove('hidden');
}

function fecharNovoProdutoModal() {
  document.getElementById('novoProdutoModal').classList.add('hidden');
}

function handleBuscarNovoProduto() {
  const nome = document.getElementById('novoProdutoNome').value.trim();
  const senha = document.getElementById('novoProdutoSenha').value;
  const errorEl = document.getElementById('novoProdutoError');
  errorEl.classList.add('hidden');

  if (!nome) {
    errorEl.textContent = 'Informe o nome do produto.';
    errorEl.classList.remove('hidden');
    return;
  }
  if (!senha) {
    errorEl.textContent = 'Informe a senha da Diretoria.';
    errorEl.classList.remove('hidden');
    return;
  }

  // Reaproveita o mesmo campo de senha de sessão do resto do Ponto de
  // Compra (pontoCompraSenha) — assim Trocar/Confirmar item, mais adiante
  // nesse fluxo, não precisam pedir a senha de novo.
  document.getElementById('pontoCompraSenha').value = senha;

  fecharNovoProdutoModal();
  iniciarFluxoNovoProduto(nome);
}

function iniciarFluxoNovoProduto(nome) {
  catmatFlowModoNovoProduto = true;
  catmatFlowItens = [{ estoqueId: null, produto: nome, estoqueAtual: null, pontoPedido: null, un: '' }];
  catmatFlowMapeamento = [null];
  catmatFlowResultados = [null];
  catmatFlowIndex = 0;
  catmatFlowCategoria = '';

  mostrarPontoCompraScreen('casamento');
  document.getElementById('pontoCompraCasamentoTitulo').textContent = `Novo Produto — ${nome}`;
  renderNovoProdutoBuscaInicial();
  abrirBuscaNovoProduto();
}

/** Abre o mesmo assistente PDM->Item do "Trocar", em modo local (sem estoque_id, sem gravar no banco) — reaproveitado pra achar a classificação do produto avulso. */
function abrirBuscaNovoProduto() {
  const item = catmatFlowItens[0];
  abrirTrocarCatmatModal(
    { estoqueId: null, produto: item.produto },
    {
      salvarLocal: true,
      aoConcluir: (escolhido) => {
        catmatFlowMapeamento[0] = escolhido;
        renderNovoProdutoBuscaInicial();
      }
    }
  );
}

/** Tela intermediária do "Novo Produto": mostra o CATMAT já escolhido (ou avisa que ainda não escolheu) e deixa buscar de novo, trocar ou continuar. */
function renderNovoProdutoBuscaInicial() {
  const conteudo = document.getElementById('pontoCompraCasamentoConteudo');
  const mapeamento = catmatFlowMapeamento[0];
  const temCorrespondencia = mapeamento && mapeamento.codigoItem;

  conteudo.innerHTML = temCorrespondencia
    ? `<div class="pedido-obtencao-item-meta" style="margin-bottom: 1rem;">CATMAT ${mapeamento.codigoItem} — ${mapeamento.descricaoItem}</div>`
    : '<p style="color: var(--color-danger); margin-bottom: 1rem;">Nenhuma classificação do CATMAT escolhida ainda — clique em "Buscar no CATMAT".</p>';

  const nav = document.createElement('div');
  nav.className = 'form-actions';

  const btnCancelar = document.createElement('button');
  btnCancelar.type = 'button';
  btnCancelar.className = 'btn btn-secondary';
  btnCancelar.textContent = 'Cancelar';
  btnCancelar.addEventListener('click', () => mostrarPontoCompraScreen('filtros'));
  nav.appendChild(btnCancelar);

  const btnBuscar = document.createElement('button');
  btnBuscar.type = 'button';
  btnBuscar.className = 'btn btn-secondary';
  btnBuscar.textContent = temCorrespondencia ? '✎ Trocar' : 'Buscar no CATMAT';
  btnBuscar.addEventListener('click', abrirBuscaNovoProduto);
  nav.appendChild(btnBuscar);

  if (temCorrespondencia) {
    const btnContinuar = document.createElement('button');
    btnContinuar.type = 'button';
    btnContinuar.className = 'btn btn-submit';
    btnContinuar.textContent = 'Continuar para a pesquisa de preço';
    btnContinuar.addEventListener('click', () => iniciarEtapaPrecoDoItemAtual());
    nav.appendChild(btnContinuar);
  }

  conteudo.appendChild(nav);
}

async function iniciarFluxoCatmat(items, categoria) {
  catmatFlowModoNovoProduto = false;
  catmatFlowItens = items.map(item => ({ estoqueId: item.id, produto: item.produto, estoqueAtual: item.total, pontoPedido: item.pontoPedido, un: item.un }));
  catmatFlowSelecionados = catmatFlowItens.map(() => true);
  catmatFlowRevisado = catmatFlowItens.map(() => false);
  catmatFlowMapeamento = catmatFlowItens.map(() => null);
  catmatFlowCategoria = categoria;

  mostrarPontoCompraScreen('selecionavel');
  document.getElementById('pontoCompraSenha').value = '';
  document.getElementById('pontoCompraSelecionavelLista').innerHTML = '<p style="color: var(--text-secondary);">Carregando descrição/CATMAT de cada item...</p>';

  try {
    const mapeamentoCompleto = await carregarMapeamentoCatmatCompleto();
    const porEstoqueId = new Map(mapeamentoCompleto.map(m => [m.estoqueId, m]));
    catmatFlowMapeamento = catmatFlowItens.map(item => porEstoqueId.get(item.estoqueId) || null);
  } catch (error) {
    console.error("Erro ao buscar o Mapeamento CATMAT:", error);
    showToast("Não foi possível carregar o Mapeamento CATMAT — revise manualmente com o Trocar.", "warning");
  }

  renderPontoCompraSelecionavelLista();
}

function renderPontoCompraSelecionavelLista() {
  const container = document.getElementById('pontoCompraSelecionavelLista');
  container.innerHTML = '';

  catmatFlowItens.forEach((item, index) => {
    const mapeamento = catmatFlowMapeamento[index];
    const temCorrespondencia = mapeamento && mapeamento.codigoItem && mapeamento.status !== 'sem_correspondencia';
    const itemNovo = !item.estoqueId; // veio de "Gerar lista própria para ATA" sem achar nada parecido no Estoque

    const row = document.createElement('div');
    row.className = 'pedido-obtencao-item-row';
    if (catmatFlowRevisado[index]) row.classList.add('catmat-revisao-lote-row--revisado');

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = catmatFlowSelecionados[index];
    checkbox.addEventListener('change', (e) => {
      catmatFlowSelecionados[index] = e.target.checked;
    });
    row.appendChild(checkbox);

    const info = document.createElement('div');
    info.style.flex = '1';
    info.innerHTML = `
      <div class="pedido-obtencao-item-name">${item.produto}${itemNovo ? ' <span class="badge badge-pending" style="margin-left: 0.4rem;">item novo — fora do Estoque</span>' : ''}</div>
      <div class="pedido-obtencao-item-meta">
        ${temCorrespondencia
          ? `CATMAT ${mapeamento.codigoItem} — ${mapeamento.descricaoItem}`
          : '<span style="color: var(--color-danger);">— sem correspondência no Mapeamento CATMAT —</span>'}
      </div>
    `;
    row.appendChild(info);

    const acoes = document.createElement('div');
    acoes.style.cssText = 'display: flex; gap: 0.5rem; white-space: nowrap; align-items: center;';

    if (!itemNovo) {
      const btnManter = document.createElement('button');
      btnManter.type = 'button';
      btnManter.className = 'btn-link-success';
      btnManter.textContent = '✓ Manter';
      btnManter.addEventListener('click', () => {
        catmatFlowRevisado[index] = true;
        renderPontoCompraSelecionavelLista();
      });
      acoes.appendChild(btnManter);
    }

    const btnTrocar = document.createElement('button');
    btnTrocar.type = 'button';
    btnTrocar.className = 'btn-link-warning';
    btnTrocar.textContent = '✎ Trocar';
    btnTrocar.addEventListener('click', () => {
      if (itemNovo) {
        // Sem estoque_id — a escolha feita no Trocar fica só na memória do
        // fluxo (não tenta gravar em catmat_mapeamento_salvar).
        abrirTrocarCatmatModal(
          { estoqueId: null, produto: item.produto },
          {
            salvarLocal: true,
            aoConcluir: (escolhido) => {
              catmatFlowMapeamento[index] = escolhido;
              catmatFlowRevisado[index] = true;
              renderPontoCompraSelecionavelLista();
            }
          }
        );
        return;
      }
      abrirTrocarCatmatModal(
        { estoqueId: item.estoqueId, produto: item.produto },
        {
          obterSenha: obterSenhaPontoCompraSessao,
          aoConcluir: async () => {
            catmatFlowMapeamento[index] = await buscarCatmatMapeamentoPorEstoqueId(item.estoqueId);
            catmatFlowRevisado[index] = true;
            renderPontoCompraSelecionavelLista();
          }
        }
      );
    });
    acoes.appendChild(btnTrocar);

    row.appendChild(acoes);
    container.appendChild(row);
  });
}

function handleCancelarPontoCompraSelecionavel() {
  mostrarPontoCompraScreen('filtros');
}

function handleSeguintePontoCompraSelecionavel() {
  const indices = catmatFlowItens.map((_, idx) => idx).filter(idx => catmatFlowSelecionados[idx]);
  if (indices.length === 0) {
    showToast("Selecione pelo menos um item.", "warning");
    return;
  }

  // Senha obrigatória antes de sair da Etapa A — sem ela, nada depois
  // (Trocar, Confirmar item) consegue gravar nada mesmo, então é melhor
  // travar aqui do que deixar a pessoa passar pela pesquisa de preço
  // inteira pra só então descobrir isso.
  if (!obterSenhaPontoCompraSessao()) return;

  catmatFlowItens = indices.map(idx => catmatFlowItens[idx]);
  catmatFlowMapeamento = indices.map(idx => catmatFlowMapeamento[idx]);
  catmatFlowResultados = catmatFlowItens.map(() => null);
  catmatFlowIndex = 0;
  mostrarPontoCompraScreen('casamento');
  iniciarEtapaPrecoDoItemAtual();
}

function itemAtualDoFluxoCatmat() {
  return catmatFlowItens[catmatFlowIndex];
}

function mapeamentoAtualDoFluxoCatmat() {
  return catmatFlowMapeamento[catmatFlowIndex];
}

function atualizarTituloCasamentoCatmat() {
  const item = itemAtualDoFluxoCatmat();
  document.getElementById('pontoCompraCasamentoTitulo').textContent = `Item ${catmatFlowIndex + 1} de ${catmatFlowItens.length} — ${item.produto}`;
}

async function iniciarEtapaPrecoDoItemAtual() {
  catmatFlowPrecosDisponiveis = [];
  catmatFlowPrecosMarcados = [];
  atualizarTituloCasamentoCatmat();

  const mapeamento = mapeamentoAtualDoFluxoCatmat();
  const conteudo = document.getElementById('pontoCompraCasamentoConteudo');

  if (!mapeamento || !mapeamento.codigoItem) {
    renderCatmatEtapaPreco([]);
    return;
  }

  conteudo.innerHTML = '<p style="color: var(--text-secondary);">Consultando a Pesquisa de Preços...</p>';
  try {
    const precos = await buscarPesquisaDePrecos(mapeamento.codigoItem);
    catmatFlowPrecosDisponiveis = precos;
    renderCatmatEtapaPreco(precos);
  } catch (error) {
    console.error("Erro ao buscar a Pesquisa de Preços:", error);
    renderCatmatEtapaPreco([]);
    showToast("Não foi possível consultar a Pesquisa de Preços — você pode seguir sem selecionar nenhuma.", "warning");
  }
}

function formatarDataBR(isoDate) {
  if (!isoDate) return '—';
  const d = isoDateStrToLocalDate(isoDate);
  return d ? d.toLocaleDateString('pt-BR') : isoDate;
}

function renderCatmatEtapaPreco(precos) {
  const conteudo = document.getElementById('pontoCompraCasamentoConteudo');
  conteudo.innerHTML = '';

  const intro = document.createElement('p');
  intro.style.cssText = 'color: var(--text-secondary); margin-bottom: 1rem;';
  intro.textContent = precos.length > 0
    ? 'Marque até 3 compras recentes do governo pra usar como referência de preço:'
    : 'Nenhuma compra recente foi encontrada pra esse item na Pesquisa de Preços — você pode seguir sem selecionar nenhuma.';
  conteudo.appendChild(intro);

  if (precos.length > 0) {
    const lista = document.createElement('div');
    lista.className = 'liberacao-items-list';
    lista.style.maxHeight = '280px';

    precos.forEach((p, idx) => {
      const row = document.createElement('label');
      row.className = 'pedido-obtencao-item-row catmat-candidato-row';
      row.style.cursor = 'pointer';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = catmatFlowPrecosMarcados.includes(idx);
      checkbox.addEventListener('change', (e) => {
        if (e.target.checked) {
          if (catmatFlowPrecosMarcados.length >= 3) {
            e.target.checked = false;
            showToast("Já tem 3 preços marcados — desmarque um pra trocar.", "warning");
            return;
          }
          catmatFlowPrecosMarcados.push(idx);
        } else {
          catmatFlowPrecosMarcados = catmatFlowPrecosMarcados.filter(i => i !== idx);
        }
      });
      row.appendChild(checkbox);

      const info = document.createElement('div');
      info.style.flex = '1';
      info.innerHTML = `
        <div class="pedido-obtencao-item-name">${formatCurrencyBRL(p.precoUnitario)}</div>
        <div class="pedido-obtencao-item-meta">${p.nomeFornecedor} · ${formatarDataBR(p.dataCompra)} · ${p.nomeUasg}${p.estado ? ' (' + p.estado + ')' : ''}</div>
      `;
      row.appendChild(info);

      lista.appendChild(row);
    });

    conteudo.appendChild(lista);
  }

  const item = itemAtualDoFluxoCatmat();
  const campos = document.createElement('div');
  campos.style.marginTop = '1.25rem';
  campos.innerHTML = `
    <div class="filter-group" style="margin-bottom: 1rem;">
      <label for="catmatFinalUnidade">Unidade de Medida</label>
      <input type="text" id="catmatFinalUnidade" value="${item.un || ''}" placeholder="Ex: Garrafa 5 Litros">
    </div>
    <div class="form-footer-inputs">
      <div class="filter-group">
        <label for="catmatFinalQtdMinima">QTD mín. a adquirir</label>
        <input type="number" id="catmatFinalQtdMinima" min="0" step="1">
      </div>
      <div class="filter-group">
        <label for="catmatFinalQtdMaxima">QTD máx. a adquirir</label>
        <input type="number" id="catmatFinalQtdMaxima" min="0" step="1">
      </div>
      <div class="filter-group">
        <label for="catmatFinalQtdTotal">QTD Total</label>
        <input type="number" id="catmatFinalQtdTotal" min="0" step="1">
      </div>
    </div>
    <p id="catmatFinalError" class="modal-error-text hidden" style="margin-top: 0.75rem;"></p>
  `;
  conteudo.appendChild(campos);

  renderCatmatBotoesNavegacao({ permitirCancelar: true, permitirVoltar: true, permitirPular: true, permitirConfirmar: true });
}

/**
 * Monta os botões de navegação do rodapé da Etapa B — Cancelar e Voltar
 * sempre aparecem (Voltar no 1º item volta pra Etapa A, a lista de
 * revisão, em vez de tentar um item -1).
 */
function renderCatmatBotoesNavegacao({ permitirCancelar = false, permitirVoltar = false, permitirPular = false, permitirConfirmar = false } = {}) {
  const conteudo = document.getElementById('pontoCompraCasamentoConteudo');

  const nav = document.createElement('div');
  nav.className = 'form-actions';
  nav.style.marginTop = '1.5rem';

  if (permitirCancelar) {
    const btnCancelar = document.createElement('button');
    btnCancelar.type = 'button';
    btnCancelar.className = 'btn btn-secondary';
    btnCancelar.textContent = 'Cancelar';
    btnCancelar.addEventListener('click', () => mostrarPontoCompraScreen('filtros'));
    nav.appendChild(btnCancelar);
  }

  if (permitirVoltar) {
    const btnVoltar = document.createElement('button');
    btnVoltar.type = 'button';
    btnVoltar.className = 'btn btn-secondary';
    btnVoltar.textContent = 'Voltar';
    btnVoltar.addEventListener('click', handleVoltarItemCatmat);
    nav.appendChild(btnVoltar);
  }

  if (permitirPular) {
    const btnPular = document.createElement('button');
    btnPular.type = 'button';
    btnPular.className = 'btn btn-secondary';
    btnPular.textContent = 'Pular este item';
    btnPular.addEventListener('click', handlePularItemCatmat);
    nav.appendChild(btnPular);
  }

  if (permitirConfirmar) {
    const btnConfirmar = document.createElement('button');
    btnConfirmar.type = 'button';
    btnConfirmar.id = 'btnConfirmarItemCatmat';
    btnConfirmar.className = 'btn btn-submit';
    btnConfirmar.textContent = 'Confirmar item';
    btnConfirmar.addEventListener('click', handleConfirmarItemCatmat);
    nav.appendChild(btnConfirmar);
  }

  conteudo.appendChild(nav);
}

function handleVoltarItemCatmat() {
  if (catmatFlowIndex === 0) {
    if (catmatFlowModoNovoProduto) {
      renderNovoProdutoBuscaInicial();
    } else {
      mostrarPontoCompraScreen('selecionavel');
      renderPontoCompraSelecionavelLista();
    }
    return;
  }
  catmatFlowIndex--;
  iniciarEtapaPrecoDoItemAtual();
}

function avancarParaProximoItemCatmat() {
  catmatFlowIndex++;
  if (catmatFlowIndex < catmatFlowItens.length) {
    iniciarEtapaPrecoDoItemAtual();
  } else {
    finalizarFluxoCatmat();
  }
}

function handlePularItemCatmat() {
  catmatFlowResultados[catmatFlowIndex] = null;
  avancarParaProximoItemCatmat();
}

async function callEstoquePesquisaPrecosSalvar({ estoqueId, produto, codigoItem, descricaoItem, unidade, qtdMinima, qtdMaxima, qtdTotal, precos, senha }) {
  if (!USE_SUPABASE) {
    return { status: 'error', message: 'Essa funcionalidade só está disponível com o Supabase ativado.' };
  }
  return rpcResultParaRespostaLegada(
    await supabaseClient.rpc('estoque_pesquisa_precos_salvar', {
      p_estoque_id: estoqueId,
      p_produto: produto,
      p_codigo_item: codigoItem || null,
      p_descricao_item: descricaoItem || null,
      p_unidade: unidade || null,
      p_qtd_minima: qtdMinima,
      p_qtd_maxima: qtdMaxima,
      p_qtd_total: qtdTotal,
      p_precos: precos,
      p_senha: senha
    }),
    data => ({ item: data })
  );
}

async function handleConfirmarItemCatmat() {
  const errorEl = document.getElementById('catmatFinalError');
  errorEl.classList.add('hidden');

  const unidade = document.getElementById('catmatFinalUnidade').value.trim();
  const qtdMinimaStr = document.getElementById('catmatFinalQtdMinima').value;
  const qtdMaximaStr = document.getElementById('catmatFinalQtdMaxima').value;
  const qtdTotalStr = document.getElementById('catmatFinalQtdTotal').value;

  const senha = obterSenhaPontoCompraSessao();
  if (!senha) return;

  const item = itemAtualDoFluxoCatmat();
  const mapeamento = mapeamentoAtualDoFluxoCatmat();
  const precosEscolhidos = catmatFlowPrecosMarcados.map(idx => {
    const p = catmatFlowPrecosDisponiveis[idx];
    return {
      precoUnitario: p.precoUnitario,
      nomeFornecedor: p.nomeFornecedor,
      niFornecedor: p.niFornecedor,
      dataCompra: p.dataCompra,
      nomeUasg: p.nomeUasg,
      estado: p.estado
    };
  });

  const resultado = {
    codigoItem: mapeamento ? mapeamento.codigoItem : null,
    codigoPdm: mapeamento ? mapeamento.codigoPdm : null,
    descricaoItem: mapeamento ? mapeamento.descricaoItem : item.produto,
    unidade,
    qtdMinima: qtdMinimaStr === '' ? null : Number(qtdMinimaStr),
    qtdMaxima: qtdMaximaStr === '' ? null : Number(qtdMaximaStr),
    qtdTotal: qtdTotalStr === '' ? null : Number(qtdTotalStr),
    precos: precosEscolhidos
  };

  const confirmBtn = document.getElementById('btnConfirmarItemCatmat');
  setButtonProcessing(confirmBtn, 'Salvando...');
  try {
    // Item novo (sem estoque_id, veio de "Gerar lista própria para ATA" sem
    // correspondência no Estoque) — não dá pra gravar em
    // estoque_pesquisa_precos (exige estoque_id real); os preços ficam só
    // na memória do fluxo, pra entrar na Manifestação/Apêndice II mesmo
    // assim.
    if (item.estoqueId) {
      const resData = await callEstoquePesquisaPrecosSalvar({
        estoqueId: item.estoqueId,
        produto: item.produto,
        codigoItem: resultado.codigoItem,
        descricaoItem: resultado.descricaoItem,
        unidade: resultado.unidade,
        qtdMinima: resultado.qtdMinima,
        qtdMaxima: resultado.qtdMaxima,
        qtdTotal: resultado.qtdTotal,
        precos: precosEscolhidos,
        senha
      });
      if (!resData || resData.status !== 'success') {
        throw new Error(resData.message || 'Erro ao salvar os preços.');
      }
    }
  } catch (error) {
    console.error("Erro ao salvar a Pesquisa de Preços do item:", error);
    errorEl.textContent = error.message || 'Erro ao salvar. Tente novamente.';
    errorEl.classList.remove('hidden');
    clearButtonProcessing(confirmBtn);
    return;
  }
  clearButtonProcessing(confirmBtn);

  catmatFlowResultados[catmatFlowIndex] = resultado;
  avancarParaProximoItemCatmat();
}

function finalizarFluxoCatmat() {
  const itensFinais = catmatFlowItens
    .map((item, idx) => ({ item, resultado: catmatFlowResultados[idx] }))
    .filter(({ resultado }) => resultado)
    .map(({ item, resultado }) => ({
      produto: item.produto,
      descricaoItem: resultado.descricaoItem,
      codigoItem: resultado.codigoItem,
      codigoPdm: resultado.codigoPdm,
      unidade: resultado.unidade,
      qtdMinima: resultado.qtdMinima,
      qtdMaxima: resultado.qtdMaxima,
      qtdTotal: resultado.qtdTotal,
      precos: resultado.precos || []
    }));

  if (itensFinais.length === 0) {
    mostrarPontoCompraScreen('filtros');
    showToast("Nenhum item foi resolvido — nenhum documento foi gerado.", "warning");
    return;
  }

  catmatFlowItensFinais = itensFinais;
  mostrarPontoCompraScreen('finalizar');
  document.getElementById('manifestacaoAno').value = new Date().getFullYear();
  document.getElementById('manifestacaoTitulo').value = '';
  document.getElementById('manifestacaoNup').value = '';
  document.getElementById('poEditavelNumero').value = '';
  document.getElementById('pontoCompraFinalizarError').classList.add('hidden');

  // "Novo Produto": item avulso fora de uma ATA/SRP — só o PO editável faz
  // sentido aqui, então os campos de IRP/NUP/UASG e os botões de
  // Manifestação/Apêndice/documentos fixos somem.
  document.getElementById('pontoCompraFinalizarTitulo').textContent =
    catmatFlowModoNovoProduto ? 'Baixar PO Editável (.docx)' : 'Gerar documentos de interesse (.docx)';
  document.getElementById('pontoCompraFinalizarManifestacaoCampos').classList.toggle('hidden', catmatFlowModoNovoProduto);
  document.getElementById('btnBaixarManifestacaoInteresse').classList.toggle('hidden', catmatFlowModoNovoProduto);
  document.getElementById('btnBaixarApendiceII').classList.toggle('hidden', catmatFlowModoNovoProduto);
  if (catmatFlowModoNovoProduto) {
    document.getElementById('pontoCompraDocumentosFixos').innerHTML = '';
  } else {
    renderDocumentosFixosPontoCompra();
  }
}

function handleCancelarPontoCompraFinalizar() {
  mostrarPontoCompraScreen('filtros');
}

/**
 * Converte uma string base64 (como guardada em pontocompra_documentos_fixos)
 * num Blob de .docx e dispara o download. O ETP e o TR têm, no lugar do
 * valor estimado, os placeholders {{VALOR_ESTIMADO}}/{{VALOR_EXTENSO}} —
 * aqui eles são trocados pelo valor calculado (mesma estimativa do
 * Apêndice II: preço médio × QTD mínima, somado) antes do download, abrindo
 * o .docx com JSZip (é um .zip por baixo). Documentos sem placeholder (DFD,
 * Declaração) caem direto no fallback e baixam o blob original, sem abrir
 * o zip à toa.
 */
async function baixarDocumentoFixoBase64(base64, nomeArquivo) {
  const binario = atob(base64);
  const bytes = new Uint8Array(binario.length);
  for (let i = 0; i < binario.length; i++) bytes[i] = binario.charCodeAt(i);

  try {
    const zip = await JSZip.loadAsync(bytes);
    const documentXmlPath = 'word/document.xml';
    const arquivoXml = zip.file(documentXmlPath);
    if (arquivoXml) {
      let xml = await arquivoXml.async('string');
      if (xml.includes('{{VALOR_ESTIMADO}}') || xml.includes('{{VALOR_EXTENSO}}')) {
        const totalGeral = calcularTotalGeralPontoCompra(catmatFlowItensFinais);
        const valorFormatado = totalGeral.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const valorExtenso = valorPorExtensoReais(totalGeral);
        xml = xml.split('{{VALOR_ESTIMADO}}').join(valorFormatado).split('{{VALOR_EXTENSO}}').join(valorExtenso);
        zip.file(documentXmlPath, xml);
        const blobAtualizado = await zip.generateAsync({ type: 'blob', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
        baixarBlobComoArquivo(blobAtualizado, nomeArquivo);
        return;
      }
    }
  } catch (error) {
    console.error('Erro ao resolver placeholders do documento fixo, baixando o original:', error);
  }

  const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
  baixarBlobComoArquivo(blob, nomeArquivo);
}

/**
 * Os 4 documentos fixos (ETP, TR, Declaração de Planejamento Estratégico,
 * DFD) só existem hoje pra Produto de limpeza — mesmo conteúdo sempre,
 * por isso ficam guardados prontos em pontocompra_documentos_fixos em vez
 * de remontados a cada download (ver 003_funcoes.sql,
 * pontocompra_documento_fixo_salvar).
 */
async function renderDocumentosFixosPontoCompra() {
  const container = document.getElementById('pontoCompraDocumentosFixos');
  container.innerHTML = '';
  if (catmatFlowCategoria !== 'Produto de limpeza') return;

  container.innerHTML = '<p style="color: var(--text-secondary); margin-bottom: 0.75rem;">Carregando documentos fixos da categoria...</p>';
  try {
    const documentos = await supabaseSelectAll('pontocompra_documentos_fixos');
    if (documentos.length === 0) {
      container.innerHTML = '';
      return;
    }
    container.innerHTML = '<p style="color: var(--text-secondary); margin-bottom: 0.75rem;">Documentos Gerados</p>';
    const lista = document.createElement('div');
    lista.style.cssText = 'display: flex; flex-wrap: wrap; gap: 0.5rem;';
    documentos.forEach(doc => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-secondary';
      btn.textContent = `Baixar ${doc.nome_arquivo.replace(/\.docx$/i, '')} (.docx)`;
      btn.addEventListener('click', () => baixarDocumentoFixoBase64(doc.conteudo_base64, doc.nome_arquivo));
      lista.appendChild(btn);
    });
    container.appendChild(lista);
  } catch (error) {
    console.error("Erro ao buscar os documentos fixos do Ponto de Compra:", error);
    container.innerHTML = '';
  }
}

/**
 * Monta a "Manifestação de Interesse de Participação na IRP" (modelo do
 * CIM Ladário, anexado pelo usuário) como .docx editável — mesma
 * biblioteca docx (window.docx) e padrão de gerarPedidoObtencaoDocx. Os
 * até 3 preços escolhidos na Etapa B NÃO entram aqui (ficam só
 * guardados em estoque_pesquisa_precos pra uso futuro).
 */
async function gerarManifestacaoInteresseDocx(itens, cabecalho) {
  const {
    Document, Paragraph, TextRun, Table, TableRow, TableCell, AlignmentType,
    WidthType, BorderStyle, VerticalAlign, Packer, convertMillimetersToTwip
  } = docx;

  const bordaFina = { style: BorderStyle.SINGLE, size: 2, color: '999999' };
  const bordasTabela = { top: bordaFina, bottom: bordaFina, left: bordaFina, right: bordaFina, insideHorizontal: bordaFina, insideVertical: bordaFina };

  function textoCentrado(texto, { bold = false, size = 19 } = {}) {
    return new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 80 }, children: [new TextRun({ text: texto, bold, size })] });
  }

  function celula(texto, { header = false, align = AlignmentType.LEFT, width } = {}) {
    return new TableCell({
      width: width ? { size: width, type: WidthType.PERCENTAGE } : undefined,
      shading: header ? { fill: '2563EB' } : undefined,
      verticalAlign: VerticalAlign.CENTER,
      children: [new Paragraph({
        alignment: align,
        children: [new TextRun({ text: String(texto ?? ''), bold: header, color: header ? 'FFFFFF' : undefined, size: 16 })]
      })]
    });
  }

  // Quantidade opcional — fica em branco (não "0") quando não foi preenchida.
  function formatarQtdOpcional(valor) {
    return (valor === null || valor === undefined || valor === '') ? '' : formatDataLabelValue(valor);
  }

  const larguras = [6, 40, 10, 15, 10, 10, 9];
  const linhasTabela = itens.map((item, i) => new TableRow({
    children: [
      celula(String(i + 1), { align: AlignmentType.CENTER, width: larguras[0] }),
      celula(item.descricaoItem || item.produto, { width: larguras[1] }),
      celula(item.codigoItem || '—', { align: AlignmentType.CENTER, width: larguras[2] }),
      celula(item.unidade || '', { align: AlignmentType.CENTER, width: larguras[3] }),
      celula(formatarQtdOpcional(item.qtdMinima), { align: AlignmentType.CENTER, width: larguras[4] }),
      celula(formatarQtdOpcional(item.qtdMaxima), { align: AlignmentType.CENTER, width: larguras[5] }),
      celula(formatarQtdOpcional(item.qtdTotal), { align: AlignmentType.CENTER, width: larguras[6] })
    ]
  }));

  const tabela = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: bordasTabela,
    rows: [
      new TableRow({
        tableHeader: true,
        children: ['ITEM', 'ESPECIFICAÇÃO', 'CATMAT', 'UNIDADE DE MEDIDA', 'QTD MÍN. A SER ADQUIRIDA', 'QTD MÁX. A SER ADQUIRIDA', 'QTD TOTAL'].map((t, i) =>
          celula(t, { header: true, align: i === 1 ? AlignmentType.LEFT : AlignmentType.CENTER, width: larguras[i] })
        )
      }),
      ...linhasTabela
    ]
  });

  const doc = new Document({
    sections: [{
      properties: {
        page: {
          margin: {
            top: convertMillimetersToTwip(15), bottom: convertMillimetersToTwip(15),
            left: convertMillimetersToTwip(14), right: convertMillimetersToTwip(14)
          }
        }
      },
      children: [
        textoCentrado('MARINHA DO BRASIL', { bold: true, size: 24 }),
        textoCentrado('CENTRO DE INTENDÊNCIA DA MARINHA EM LADÁRIO', { bold: true, size: 20 }),
        textoCentrado(`MANIFESTAÇÃO DE INTERESSE DE PARTICIPAÇÃO NA IRP ${cabecalho.ano}`, { bold: true, size: 21 }),
        textoCentrado(cabecalho.titulo, { bold: true, size: 19 }),
        textoCentrado(`NUP: ${cabecalho.nup || ''}`),
        textoCentrado(`NOME DA OM: ${cabecalho.nomeOm}`),
        textoCentrado(`UASG: ${cabecalho.uasg}`),
        new Paragraph({ spacing: { after: 150 }, children: [] }),
        tabela,
        new Paragraph({ spacing: { before: 300, after: 150 }, children: [] }),
        textoCentrado(`Ladário, MS, _____ de _________________ de ${cabecalho.ano}.`),
        new Paragraph({ spacing: { before: 400 }, children: [] }),
        textoCentrado('_____________________________________'),
        textoCentrado('RAMON FERREIRA RODRIGUES', { bold: true }),
        textoCentrado('Capitão de Mar e Guerra'),
        textoCentrado('Ordenador de Despesa')
      ]
    }]
  });

  return await Packer.toBlob(doc);
}

/** Lê e valida os campos de cabeçalho da Etapa C — reaproveitados pela Manifestação de Interesse E pelo Apêndice II, mesmo cabeçalho pros dois. */
function lerCabecalhoPontoCompraFinalizar() {
  const errorEl = document.getElementById('pontoCompraFinalizarError');
  errorEl.classList.add('hidden');

  const ano = document.getElementById('manifestacaoAno').value.trim();
  const titulo = document.getElementById('manifestacaoTitulo').value.trim();
  const nup = document.getElementById('manifestacaoNup').value.trim();
  const nomeOm = document.getElementById('manifestacaoNomeOm').value.trim();
  const uasg = document.getElementById('manifestacaoUasg').value.trim();

  if (!ano || !titulo || !nomeOm || !uasg) {
    errorEl.textContent = 'Preencha ano, título da categoria, nome da OM e UASG.';
    errorEl.classList.remove('hidden');
    return null;
  }

  return { ano, titulo, nup, nomeOm, uasg };
}

async function handleBaixarManifestacaoInteresse() {
  const cabecalho = lerCabecalhoPontoCompraFinalizar();
  if (!cabecalho) return;

  const errorEl = document.getElementById('pontoCompraFinalizarError');
  const btn = document.getElementById('btnBaixarManifestacaoInteresse');
  setButtonProcessing(btn, 'Gerando...');
  try {
    const blob = await gerarManifestacaoInteresseDocx(catmatFlowItensFinais, cabecalho);
    const tituloSeguro = (cabecalho.titulo.replace(/[^a-zA-Z0-9]+/g, '_') || 'Manifestacao_de_Interesse');
    baixarBlobComoArquivo(blob, `Manifestacao_de_Interesse_${tituloSeguro}.docx`);
  } catch (error) {
    console.error("Erro ao gerar a Manifestação de Interesse:", error);
    errorEl.textContent = 'Erro ao gerar o documento Word. Tente novamente.';
    errorEl.classList.remove('hidden');
  } finally {
    clearButtonProcessing(btn);
  }
}

/**
 * Preço médio (até 3 cotações escolhidas na Pesquisa de Preços) × QTD
 * mínima, somado por todos os itens — "a estimativa das etapas anteriores
 * de pesquisa de preço e média" usada tanto no Apêndice II quanto nos
 * valores dinâmicos do ETP/TR (ver valorPorExtensoReais/baixarDocumentoFixoBase64).
 */
function calcularTotalGeralPontoCompra(itens) {
  let totalGeral = 0;
  (itens || []).forEach(item => {
    const precos = (item.precos || []).map(p => Number(p.precoUnitario)).filter(v => !isNaN(v));
    const precoMedio = precos.length > 0 ? precos.reduce((a, b) => a + b, 0) / precos.length : null;
    const total = (precoMedio !== null && item.qtdMinima) ? precoMedio * item.qtdMinima : null;
    if (total !== null) totalGeral += total;
  });
  return totalGeral;
}

/** CNPJ cru (só dígitos, ex.: "59536886000135") -> "59.536.886/0001-35". */
function formatarCnpj(ni) {
  const digitos = String(ni || '').replace(/\D/g, '');
  if (digitos.length !== 14) return ni || '';
  return digitos.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
}

/**
 * Monta o Apêndice II - Relação de Itens em PDF, no modelo do "Mapa
 * Comparativo de Preços" (anexo do usuário): cabeçalho da BFLa, tabela
 * ITEM/DESCRIÇÃO/PDM/CATMAT/UF/QTD/COTAÇÃO-1/2/3/P.MÉDIO/P.TOTAL (cada
 * célula de cotação com preço + fornecedor + CNPJ empilhados), linha TOTAL
 * GLOBAL, observação legal e bloco de assinatura — mesmo padrão jsPDF +
 * autoTable já usado em exportRelatorioPDF/exportHistoricoEstoquePDF.
 */
function gerarApendiceIIPdf(itens, cabecalho) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ orientation: 'landscape' });
  const larguraPagina = doc.internal.pageSize.getWidth();
  const meio = larguraPagina / 2;

  doc.setFontSize(13);
  doc.setFont(undefined, 'bold');
  doc.text('BASE FLUVIAL DE LADÁRIO', meio, 14, { align: 'center' });
  doc.text('DEPARTAMENTO DE INTENDÊNCIA', meio, 20, { align: 'center' });
  doc.setFontSize(12);
  doc.text('MAPA COMPARATIVO DE PREÇOS', meio, 28, { align: 'center' });
  doc.setFontSize(10);
  doc.setFont(undefined, 'normal');
  doc.text(cabecalho.titulo || '', meio, 34, { align: 'center' });

  const celulaCotacao = (preco) => {
    if (preco === undefined || preco === null) return '—';
    const linhas = [formatCurrencyBRL(preco.precoUnitario)];
    if (preco.nomeFornecedor) linhas.push(preco.nomeFornecedor);
    if (preco.niFornecedor) linhas.push(`CNPJ: ${formatarCnpj(preco.niFornecedor)}`);
    return linhas.join('\n');
  };

  const corpo = itens.map((item, i) => {
    const precos = item.precos || [];
    const valoresPreco = precos.map(p => Number(p.precoUnitario)).filter(v => !isNaN(v));
    const precoMedio = valoresPreco.length > 0 ? valoresPreco.reduce((a, b) => a + b, 0) / valoresPreco.length : null;
    const total = (precoMedio !== null && item.qtdMinima) ? precoMedio * item.qtdMinima : null;

    return [
      i + 1,
      item.descricaoItem || item.produto,
      item.codigoPdm || '—',
      item.codigoItem || '—',
      item.unidade || '—',
      item.qtdMinima ?? '—',
      celulaCotacao(precos[0]),
      celulaCotacao(precos[1]),
      celulaCotacao(precos[2]),
      precoMedio !== null ? formatCurrencyBRL(precoMedio) : '—',
      total !== null ? formatCurrencyBRL(total) : '—'
    ];
  });

  const totalGeral = calcularTotalGeralPontoCompra(itens);

  doc.autoTable({
    startY: 40,
    margin: { left: 10, right: 10 },
    head: [['ITEM', 'DESCRIÇÃO DO SERVIÇO', 'PDM', 'CATMAT', 'UF', 'QTD', 'COTAÇÃO – 1', 'COTAÇÃO – 2', 'COTAÇÃO – 3', 'P. MÉDIO', 'P. TOTAL']],
    body: corpo,
    foot: [['', '', '', '', '', '', '', '', '', 'TOTAL GLOBAL', formatCurrencyBRL(totalGeral)]],
    styles: { font: 'helvetica', fontSize: 7.5, cellPadding: 2, valign: 'middle' },
    headStyles: { fillColor: [120, 20, 20], textColor: 255, fontStyle: 'bold', halign: 'center' },
    footStyles: { fillColor: [255, 217, 102], textColor: [30, 30, 30], fontStyle: 'bold' },
    columnStyles: {
      0: { halign: 'center', cellWidth: 10 },
      1: { cellWidth: 48 },
      2: { halign: 'center', cellWidth: 14 },
      3: { halign: 'center', cellWidth: 14 },
      4: { halign: 'center', cellWidth: 10 },
      5: { halign: 'center', cellWidth: 12 },
      6: { cellWidth: 36 },
      7: { cellWidth: 36 },
      8: { cellWidth: 36 },
      // P. MÉDIO/P. TOTAL são só um valor em R$ (ex.: "R$ 3.923,33") sem
      // espaço nenhum pra quebrar a linha — precisam de largura de sobra
      // pra não forçar a quebra no meio do número (era exatamente o bug
      // visto no print: "R$ 3.923" numa linha e ",33" na outra).
      9: { cellWidth: 22, halign: 'right' },
      10: { cellWidth: 24, halign: 'right' }
    }
  });

  const finalY = doc.lastAutoTable.finalY + 8;
  doc.setFontSize(8);
  doc.text('OBS: A PESQUISA DE PREÇOS FOI REALIZADA COM BASE NOS PARÂMETROS CONSTANTE NO ART. 5º, DA IN SEGES 65/2021', 14, finalY);

  doc.setFontSize(10);
  doc.text('Ladário/MS, na data da assinatura.', meio, finalY + 16, { align: 'center' });
  doc.text('HUGO LEONARDO MOREIRA PIMENTEL', meio, finalY + 30, { align: 'center' });
  doc.text('Segundo-Tenente (RM2-EN)', meio, finalY + 36, { align: 'center' });
  doc.text('Gestor de Material', meio, finalY + 42, { align: 'center' });

  return doc.output('blob');
}

function handleBaixarApendiceIIPdf() {
  const cabecalho = lerCabecalhoPontoCompraFinalizar();
  if (!cabecalho) return;

  try {
    const blob = gerarApendiceIIPdf(catmatFlowItensFinais, cabecalho);
    const tituloSeguro = (cabecalho.titulo.replace(/[^a-zA-Z0-9]+/g, '_') || 'Apendice_II');
    baixarBlobComoArquivo(blob, `Apendice_II_Relacao_de_Itens_${tituloSeguro}.pdf`);
  } catch (error) {
    console.error("Erro ao gerar o Apêndice II:", error);
    const errorEl = document.getElementById('pontoCompraFinalizarError');
    errorEl.textContent = 'Erro ao gerar o PDF. Tente novamente.';
    errorEl.classList.remove('hidden');
  }
}

/**
 * Adapta catmatFlowItensFinais (produto/descricaoItem/codigoItem/unidade/
 * qtdMinima/qtdMaxima/qtdTotal/precos) pro formato que
 * gerarPedidoObtencaoDocx já espera (produto/descricaoCatmat/demanda com
 * qtdMinima+multiplicador+valorUnitario+unidade) — mesmo gerador usado no
 * Pedido de Obtenção do ATA=Sim, reaproveitado aqui sem duplicar a lógica
 * do documento. O valor unitário usado é a média dos até 3 preços
 * escolhidos na Etapa B (mesmo critério do Apêndice II); a quantidade é a
 * QTD Total informada (cai pra QTD mín. quando a Total não foi
 * preenchida).
 */
function catmatFlowItensFinaisParaPedidoObtencao() {
  return catmatFlowItensFinais.map(item => {
    const precosValidos = (item.precos || []).map(p => Number(p.precoUnitario)).filter(v => !isNaN(v));
    const precoMedio = precosValidos.length > 0 ? precosValidos.reduce((a, b) => a + b, 0) / precosValidos.length : 0;
    return {
      produto: item.produto,
      descricaoCatmat: item.descricaoItem,
      demanda: {
        qtdMinima: item.qtdTotal || item.qtdMinima || 0,
        multiplicador: 1,
        valorUnitario: precoMedio,
        unidade: item.unidade || '',
        descricaoFornecedor: ''
      }
    };
  });
}

async function handleBaixarPoEditavelAtaNao() {
  const errorEl = document.getElementById('pontoCompraFinalizarError');
  errorEl.classList.add('hidden');

  const numero = document.getElementById('poEditavelNumero').value.trim();
  if (!numero) {
    errorEl.textContent = 'Informe o número do Pedido de Obtenção.';
    errorEl.classList.remove('hidden');
    return;
  }

  const btn = document.getElementById('btnBaixarPoEditavelAtaNao');
  setButtonProcessing(btn, 'Gerando...');
  try {
    const itensAdaptados = catmatFlowItensFinaisParaPedidoObtencao();
    const { blob } = await gerarPedidoObtencaoDocx(itensAdaptados, numero);
    const numeroSeguro = numero.replace(/[^a-zA-Z0-9]+/g, '_');
    baixarBlobComoArquivo(blob, `Pedido_de_Obtencao_${numeroSeguro}.docx`);
  } catch (error) {
    console.error("Erro ao gerar o PO editável:", error);
    errorEl.textContent = 'Erro ao gerar o documento Word. Tente novamente.';
    errorEl.classList.remove('hidden');
  } finally {
    clearButtonProcessing(btn);
  }
}

// =====================================================================
// Mapeamento em lote com o CATMAT (tela "Mapeamento CATMAT" do menu,
// acesso restrito ao perfil administrador) — liga cada produto do Estoque
// ao Grupo/Classe/PDM/descrição mais parecida no catálogo oficial, base
// pra uma futura ATA de Registro de Preços. Reaproveita 100% as buscas já
// construídas na Parte 2 do Ponto de Compra (buscarPdmsParecidos,
// buscarItensCatmatDoPdm, buscarItensParecidosNoPdm) — este bloco só
// orquestra em lote (com retomada, pra poder fechar a aba no meio de um
// processamento de ~1.900 itens e continuar depois) e monta a fila de
// revisão por cima.
// =====================================================================

function mapCatmatMapeamentoRow(row) {
  return {
    id: row.id,
    estoqueId: row.estoque_id,
    produto: row.produto,
    codigoGrupo: row.codigo_grupo,
    nomeGrupo: row.nome_grupo,
    codigoClasse: row.codigo_classe,
    nomeClasse: row.nome_classe,
    codigoPdm: row.codigo_pdm,
    nomePdm: row.nome_pdm,
    codigoItem: row.codigo_item,
    descricaoItem: row.descricao_item,
    score: row.score,
    status: row.status
  };
}

async function callCatmatMapeamentoSalvar({ estoqueId, produto, codigoGrupo, nomeGrupo, codigoClasse, nomeClasse, codigoPdm, nomePdm, codigoItem, descricaoItem, score, status, senha }) {
  if (!USE_SUPABASE) {
    return { status: 'error', message: 'Essa funcionalidade só está disponível com o Supabase ativado.' };
  }
  return rpcResultParaRespostaLegada(
    await supabaseClient.rpc('catmat_mapeamento_salvar', {
      p_estoque_id: estoqueId,
      p_produto: produto,
      p_codigo_grupo: codigoGrupo || null,
      p_nome_grupo: nomeGrupo || null,
      p_codigo_classe: codigoClasse || null,
      p_nome_classe: nomeClasse || null,
      p_codigo_pdm: codigoPdm || null,
      p_nome_pdm: nomePdm || null,
      p_codigo_item: codigoItem || null,
      p_descricao_item: descricaoItem || null,
      p_score: (score !== undefined && score !== null) ? score : null,
      p_status: status,
      p_senha: senha
    }),
    data => ({ item: mapCatmatMapeamentoRow(data) })
  );
}

async function carregarMapeamentoCatmatCompleto() {
  const rows = await supabaseSelectAll('estoque_catmat_mapeamento');
  return rows.map(mapCatmatMapeamentoRow);
}

/** O mapeamento CATMAT de um único produto do Estoque (ou null se nunca foi mapeado) — usado pelo lápis "Editar Produto". */
async function buscarCatmatMapeamentoPorEstoqueId(estoqueId) {
  const { data, error } = await supabaseClient
    .from('estoque_catmat_mapeamento')
    .select('*')
    .eq('estoque_id', estoqueId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? mapCatmatMapeamentoRow(data) : null;
}

function esperarMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// --- Geração em lote (automática, retomável) ---

let catmatMapeamentoDevePausar = false;
let catmatMapeamentoRodando = false;

function initializeCatmatMapeamentoModule() {
  document.getElementById('btnIniciarMapeamentoCatmat').addEventListener('click', handleIniciarMapeamentoCatmat);
  document.getElementById('btnPararMapeamentoCatmat').addEventListener('click', () => {
    catmatMapeamentoDevePausar = true;
  });

  document.getElementById('catmatTrocarModal').addEventListener('click', (e) => {
    if (e.target.id === 'catmatTrocarModal') {
      fecharTrocarCatmatModal();
    }
  });
}

async function handleIniciarMapeamentoCatmat() {
  const errorEl = document.getElementById('catmatGeracaoError');
  errorEl.classList.add('hidden');

  const categorias = Array.from(document.querySelectorAll('.catmat-geracao-categoria:checked')).map(el => el.value);
  const senha = document.getElementById('catmatGeracaoSenha').value;

  if (categorias.length === 0) {
    errorEl.textContent = 'Escolha pelo menos uma categoria.';
    errorEl.classList.remove('hidden');
    return;
  }
  if (!senha) {
    errorEl.textContent = 'Informe a senha da Diretoria.';
    errorEl.classList.remove('hidden');
    return;
  }

  if (stockLevelsFetchPromise) {
    await stockLevelsFetchPromise;
  }

  const btnIniciar = document.getElementById('btnIniciarMapeamentoCatmat');
  const btnParar = document.getElementById('btnPararMapeamentoCatmat');
  const progresso = document.getElementById('catmatGeracaoProgresso');
  const progressoTexto = document.getElementById('catmatGeracaoProgressoTexto');
  const progressoBarra = document.getElementById('catmatGeracaoProgressoBarra');

  btnIniciar.classList.add('hidden');
  btnParar.classList.remove('hidden');
  progresso.classList.remove('hidden');
  catmatMapeamentoDevePausar = false;
  catmatMapeamentoRodando = true;

  try {
    const itens = stockData.filter(item => categorias.includes(item.categoria));
    const jaMapeados = await carregarMapeamentoCatmatCompleto();
    const idsJaMapeados = new Set(jaMapeados.map(m => m.estoqueId));
    const pendentes = itens.filter(item => !idsJaMapeados.has(item.id));

    const total = itens.length;
    let processados = total - pendentes.length;
    atualizarProgressoCatmat(processados, total, progressoTexto, progressoBarra);

    for (const item of pendentes) {
      if (catmatMapeamentoDevePausar) break;

      try {
        const pdmCandidatos = await buscarPdmsParecidos(item.produto);
        const melhorPdm = pdmCandidatos[0] || null;

        if (!melhorPdm) {
          await callCatmatMapeamentoSalvar({
            estoqueId: item.id, produto: item.produto, status: 'sem_correspondencia', senha
          });
        } else {
          const itensDoPdm = await buscarItensCatmatDoPdm(melhorPdm.codigoPdm);
          const itemCandidatos = buscarItensParecidosNoPdm(item.produto, itensDoPdm);
          const melhorItem = itemCandidatos[0] || null;

          await callCatmatMapeamentoSalvar({
            estoqueId: item.id,
            produto: item.produto,
            codigoGrupo: melhorPdm.codigoGrupo,
            nomeGrupo: melhorPdm.nomeGrupo,
            codigoClasse: melhorPdm.codigoClasse,
            nomeClasse: melhorPdm.nomeClasse,
            codigoPdm: melhorPdm.codigoPdm,
            nomePdm: melhorPdm.nomePdm,
            codigoItem: melhorItem ? melhorItem.codigoItem : null,
            descricaoItem: melhorItem ? melhorItem.descricaoItem : null,
            score: melhorItem ? melhorItem.score : melhorPdm.score,
            status: 'pendente',
            senha
          });
        }
      } catch (itemError) {
        console.error(`Erro ao mapear "${item.produto}":`, itemError);
        // Não trava o lote inteiro por causa de um item — segue pro próximo
        // (esse item simplesmente não terá linha salva e será tentado de
        // novo na próxima vez que o lote rodar, já que a retomada pula só
        // quem já tem registro).
      }

      processados++;
      atualizarProgressoCatmat(processados, total, progressoTexto, progressoBarra);
      await esperarMs(350);
    }

    if (catmatMapeamentoDevePausar) {
      showToast("Geração pausada — pode continuar depois de onde parou.", "warning");
    } else {
      showToast("Geração de sugestões concluída!", "success");
    }
  } catch (error) {
    console.error("Erro na geração em lote do Mapeamento CATMAT:", error);
    errorEl.textContent = error.message || "Erro inesperado durante a geração. Tente novamente.";
    errorEl.classList.remove('hidden');
  } finally {
    catmatMapeamentoRodando = false;
    btnIniciar.classList.remove('hidden');
    btnParar.classList.add('hidden');
    await carregarFilaRevisaoCatmat();
  }
}

function atualizarProgressoCatmat(processados, total, progressoTextoEl, progressoBarraEl) {
  progressoTextoEl.textContent = `${processados} de ${total} processados`;
  progressoBarraEl.style.width = total > 0 ? `${Math.round((processados / total) * 100)}%` : '0%';
}

// --- Fila de revisão ---

let catmatFilaRevisao = [];

async function carregarFilaRevisaoCatmat() {
  const tbody = document.getElementById('catmatRevisaoTableBody');
  tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: var(--text-secondary); padding: 2rem;">Carregando...</td></tr>`;

  try {
    const todos = await carregarMapeamentoCatmatCompleto();
    const contadores = document.getElementById('catmatRevisaoContadores');
    const aprovados = todos.filter(m => m.status === 'aprovado').length;
    const pendentes = todos.filter(m => m.status === 'pendente');
    const semCorrespondencia = todos.filter(m => m.status === 'sem_correspondencia').length;
    contadores.textContent = `${aprovados} aprovados · ${pendentes.length} pendentes · ${semCorrespondencia} sem correspondência`;

    catmatFilaRevisao = pendentes.sort((a, b) => a.produto.localeCompare(b.produto));
    renderFilaRevisaoCatmat();
  } catch (error) {
    console.error("Erro ao carregar a fila de revisão do Mapeamento CATMAT:", error);
    tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: var(--color-danger); padding: 2rem;">Erro ao carregar a fila de revisão.</td></tr>`;
  }
}

function renderFilaRevisaoCatmat() {
  const tbody = document.getElementById('catmatRevisaoTableBody');
  tbody.innerHTML = '';

  if (catmatFilaRevisao.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: var(--text-secondary); padding: 2rem;">Nenhum item pendente de revisão no momento</td></tr>`;
    return;
  }

  catmatFilaRevisao.forEach(linha => {
    const tr = document.createElement('tr');

    const score = Number(linha.score) || 0;
    const confiancaCor = score >= 0.5 ? 'var(--color-success)' : (score >= 0.25 ? 'var(--color-warning)' : 'var(--color-danger)');
    const confiancaHtml = linha.codigoItem
      ? `<span style="display:inline-block; width:10px; height:10px; border-radius:999px; background:${confiancaCor};" title="Pontuação: ${score.toFixed(2)}"></span>`
      : '<span style="color: var(--text-muted);">—</span>';

    tr.innerHTML = `
      <td style="font-weight: 600; color: var(--text-primary);">${linha.produto}</td>
      <td style="color: var(--text-secondary);">${linha.nomeGrupo || '—'}</td>
      <td style="color: var(--text-secondary);">${linha.nomeClasse || '—'}</td>
      <td style="color: var(--text-secondary);">${linha.nomePdm || '—'}</td>
      <td style="color: var(--text-secondary); max-width: 320px;">${linha.descricaoItem || 'Nenhum candidato encontrado'}</td>
      <td style="text-align: center;">${confiancaHtml}</td>
      <td style="text-align: center; white-space: nowrap;">
        ${linha.codigoItem ? '<button type="button" class="btn-link-success catmat-revisao-aprovar" title="Aprovar">✓ Aprovar</button>' : ''}
        <button type="button" class="btn-link-warning catmat-revisao-trocar" title="Trocar" style="margin-left: 0.5rem;">✎ Trocar</button>
        <button type="button" class="btn-link-danger catmat-revisao-sem-correspondencia" title="Sem correspondência" style="margin-left: 0.5rem;">⨯ Sem correspondência</button>
      </td>
    `;

    if (linha.codigoItem) {
      tr.querySelector('.catmat-revisao-aprovar').addEventListener('click', () => handleAprovarCatmatMapeamento(linha));
    }
    tr.querySelector('.catmat-revisao-trocar').addEventListener('click', () => abrirTrocarCatmatModal(linha));
    tr.querySelector('.catmat-revisao-sem-correspondencia').addEventListener('click', () => handleSemCorrespondenciaCatmatMapeamento(linha));

    tbody.appendChild(tr);
  });
}

/**
 * Pega a senha digitada no card "Gerar sugestões" — reaproveitada pelas
 * ações da fila de revisão (Aprovar/Trocar/Sem correspondência) pra não
 * pedir a senha nem mais uma vez pra cada um dos itens da fila.
 */
function obterSenhaCatmatSessao() {
  const senha = document.getElementById('catmatGeracaoSenha').value;
  if (!senha) {
    showToast("Informe a senha da Diretoria no campo do topo da página primeiro.", "warning");
    return null;
  }
  return senha;
}

async function handleAprovarCatmatMapeamento(linha) {
  const senha = obterSenhaCatmatSessao();
  if (!senha) return;

  try {
    const resData = await callCatmatMapeamentoSalvar({
      estoqueId: linha.estoqueId,
      produto: linha.produto,
      codigoGrupo: linha.codigoGrupo,
      nomeGrupo: linha.nomeGrupo,
      codigoClasse: linha.codigoClasse,
      nomeClasse: linha.nomeClasse,
      codigoPdm: linha.codigoPdm,
      nomePdm: linha.nomePdm,
      codigoItem: linha.codigoItem,
      descricaoItem: linha.descricaoItem,
      score: linha.score,
      status: 'aprovado',
      senha
    });
    if (!resData || resData.status !== 'success') {
      throw new Error(resData.message || 'Erro ao aprovar.');
    }
    showToast("Aprovado!", "success");
    await carregarFilaRevisaoCatmat();
  } catch (error) {
    console.error("Erro ao aprovar mapeamento CATMAT:", error);
    showToast(error.message || "Erro ao aprovar. Tente novamente.", "error");
  }
}

async function handleSemCorrespondenciaCatmatMapeamento(linha) {
  const senha = obterSenhaCatmatSessao();
  if (!senha) return;

  try {
    const resData = await callCatmatMapeamentoSalvar({
      estoqueId: linha.estoqueId,
      produto: linha.produto,
      status: 'sem_correspondencia',
      senha
    });
    if (!resData || resData.status !== 'success') {
      throw new Error(resData.message || 'Erro ao marcar como sem correspondência.');
    }
    showToast("Marcado como sem correspondência.", "success");
    await carregarFilaRevisaoCatmat();
  } catch (error) {
    console.error("Erro ao marcar mapeamento CATMAT como sem correspondência:", error);
    showToast(error.message || "Erro ao salvar. Tente novamente.", "error");
  }
}

// --- Modal "Trocar" (escolha manual: PDM -> Item) ---
//
// Reaproveitado em 2 lugares: a fila de revisão do Mapeamento CATMAT (senha
// da sessão da própria página, recarrega a fila ao concluir) e o lápis
// "Editar Produto" da Consulta de Estoque (senha já digitada no próprio
// modal de edição, recarrega só o box de informações CATMAT). `opcoes`
// deixa cada chamador dizer de onde vem a senha e o que fazer ao concluir.

let catmatTrocarLinhaAtual = null;
let catmatTrocarPdmEscolhido = null;
let catmatTrocarItensCatmat = [];
let catmatTrocarObterSenha = obterSenhaCatmatSessao;
let catmatTrocarAoConcluir = carregarFilaRevisaoCatmat;
// Termo usado nas buscas (PDM e, dentro dele, item) — começa igual ao nome
// do produto no Estoque, mas pode ser reescrito na etapa de PDM (campo
// "Buscar com outro termo") pra melhorar a precisão quando o nome
// cadastrado é vago ou abreviado demais pro casamento automático.
let catmatTrocarTermoBusca = '';
// Quando true, a escolha final NÃO é salva no banco (catmat_mapeamento_salvar
// exige um estoque_id real) — usado pra itens de "Gerar lista própria para
// ATA" que vieram do PDF mas não têm correspondência nenhuma no Estoque.
// Nesse caso `aoConcluir` recebe o objeto escolhido direto (em vez de
// recarregar do banco) pra quem chamou guardar só na memória do fluxo.
let catmatTrocarSalvarLocal = false;

function abrirTrocarCatmatModal(linha, opcoes) {
  catmatTrocarLinhaAtual = linha;
  catmatTrocarPdmEscolhido = null;
  catmatTrocarItensCatmat = [];
  catmatTrocarTermoBusca = linha.produto;
  catmatTrocarObterSenha = (opcoes && opcoes.obterSenha) || obterSenhaCatmatSessao;
  catmatTrocarAoConcluir = (opcoes && opcoes.aoConcluir) || carregarFilaRevisaoCatmat;
  catmatTrocarSalvarLocal = !!(opcoes && opcoes.salvarLocal);
  document.getElementById('catmatTrocarTitulo').textContent = `Trocar casamento — ${linha.produto}`;
  document.getElementById('catmatTrocarModal').classList.remove('hidden');
  buscarEtapaPdmTrocar();
}

/** Busca os PDMs parecidos com catmatTrocarTermoBusca (editável) e redesenha a etapa 1. */
function buscarEtapaPdmTrocar() {
  renderTrocarCatmatCarregando();
  buscarPdmsParecidos(catmatTrocarTermoBusca).then(renderTrocarCatmatEtapaPdm);
}

function fecharTrocarCatmatModal() {
  document.getElementById('catmatTrocarModal').classList.add('hidden');
  catmatTrocarLinhaAtual = null;
}

function renderTrocarCatmatCarregando() {
  document.getElementById('catmatTrocarConteudo').innerHTML = '<p style="color: var(--text-secondary);">Buscando candidatos...</p>';
}

function renderTrocarCatmatEtapaPdm(candidatos) {
  const conteudo = document.getElementById('catmatTrocarConteudo');
  conteudo.innerHTML = '';

  const intro = document.createElement('p');
  intro.style.cssText = 'color: var(--text-secondary); margin-bottom: 1rem;';
  intro.textContent = 'Escolha a família de material (PDM) mais parecida:';
  conteudo.appendChild(intro);

  const buscaGroup = document.createElement('div');
  buscaGroup.className = 'filter-group';
  buscaGroup.style.marginBottom = '1rem';
  buscaGroup.innerHTML = `
    <label for="catmatTrocarTermoInput">Buscar com outro termo (melhora a precisão quando o nome do produto é vago)</label>
    <div style="display: flex; gap: 0.5rem;">
      <input type="text" id="catmatTrocarTermoInput" value="${catmatTrocarTermoBusca}" style="flex: 1;">
      <button type="button" id="btnCatmatTrocarBuscarNovamente" class="btn btn-secondary">Buscar</button>
    </div>
  `;
  conteudo.appendChild(buscaGroup);
  const inputTermo = buscaGroup.querySelector('#catmatTrocarTermoInput');
  const refazerBusca = () => {
    const termo = inputTermo.value.trim();
    if (!termo) {
      showToast("Informe um termo pra buscar.", "warning");
      return;
    }
    catmatTrocarTermoBusca = termo;
    buscarEtapaPdmTrocar();
  };
  buscaGroup.querySelector('#btnCatmatTrocarBuscarNovamente').addEventListener('click', refazerBusca);
  inputTermo.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); refazerBusca(); }
  });

  const lista = document.createElement('div');
  lista.className = 'liberacao-items-list';
  lista.style.maxHeight = '320px';

  if (candidatos.length === 0) {
    lista.innerHTML = '<p style="color: var(--text-secondary);">Nenhuma família de material parecida foi encontrada.</p>';
  } else {
    candidatos.forEach(pdm => {
      const row = document.createElement('div');
      row.className = 'pedido-obtencao-item-row catmat-candidato-row';
      row.innerHTML = `
        <div style="flex: 1;">
          <div class="pedido-obtencao-item-name">${pdm.nomePdm}</div>
          <div class="pedido-obtencao-item-meta">${pdm.nomeGrupo || ''}${pdm.nomeClasse ? ' › ' + pdm.nomeClasse : ''}</div>
        </div>
        <span class="catmat-score-badge">${Math.round(pdm.score * 100)}%</span>
      `;
      row.addEventListener('click', () => handleEscolherPdmTrocar(pdm));
      lista.appendChild(row);
    });
  }

  conteudo.appendChild(lista);

  const nav = document.createElement('div');
  nav.className = 'form-actions';
  nav.style.marginTop = '1.5rem';
  const btnCancelar = document.createElement('button');
  btnCancelar.type = 'button';
  btnCancelar.className = 'btn btn-secondary';
  btnCancelar.textContent = 'Cancelar';
  btnCancelar.addEventListener('click', fecharTrocarCatmatModal);
  nav.appendChild(btnCancelar);
  conteudo.appendChild(nav);
}

async function handleEscolherPdmTrocar(pdm) {
  catmatTrocarPdmEscolhido = pdm;
  renderTrocarCatmatCarregando();

  try {
    const itensDoPdm = await buscarItensCatmatDoPdm(pdm.codigoPdm);
    catmatTrocarItensCatmat = itensDoPdm;
    const candidatos = buscarItensParecidosNoPdm(catmatTrocarTermoBusca, itensDoPdm);
    renderTrocarCatmatEtapaItem(candidatos);
  } catch (error) {
    console.error("Erro ao buscar itens do CATMAT (Trocar):", error);
    document.getElementById('catmatTrocarConteudo').innerHTML = `<p style="color: var(--color-danger);">Erro ao consultar os itens dessa família: ${error.message}</p>`;
  }
}

function renderTrocarCatmatEtapaItem(candidatos) {
  const conteudo = document.getElementById('catmatTrocarConteudo');
  conteudo.innerHTML = '';

  const intro = document.createElement('p');
  intro.style.cssText = 'color: var(--text-secondary); margin-bottom: 1rem;';
  intro.textContent = `Família escolhida: ${catmatTrocarPdmEscolhido.nomePdm}. Agora escolha o item:`;
  conteudo.appendChild(intro);

  const lista = document.createElement('div');
  lista.className = 'liberacao-items-list';
  lista.style.maxHeight = '320px';

  if (candidatos.length === 0) {
    lista.innerHTML = '<p style="color: var(--text-secondary);">Nenhum item foi encontrado nessa família.</p>';
  } else {
    candidatos.forEach(it => {
      const row = document.createElement('div');
      row.className = 'pedido-obtencao-item-row catmat-candidato-row';
      row.innerHTML = `
        <div style="flex: 1;">
          <div class="pedido-obtencao-item-name">${it.descricaoItem}</div>
          <div class="pedido-obtencao-item-meta">CATMAT ${it.codigoItem}</div>
        </div>
        <span class="catmat-score-badge">${Math.round(it.score * 100)}%</span>
      `;
      row.addEventListener('click', () => handleEscolherItemTrocar(it));
      lista.appendChild(row);
    });
  }

  conteudo.appendChild(lista);

  const nav = document.createElement('div');
  nav.className = 'form-actions';
  nav.style.marginTop = '1.5rem';
  const btnVoltar = document.createElement('button');
  btnVoltar.type = 'button';
  btnVoltar.className = 'btn btn-secondary';
  btnVoltar.textContent = 'Voltar';
  btnVoltar.addEventListener('click', buscarEtapaPdmTrocar);
  nav.appendChild(btnVoltar);
  const btnCancelar = document.createElement('button');
  btnCancelar.type = 'button';
  btnCancelar.className = 'btn btn-secondary';
  btnCancelar.textContent = 'Cancelar';
  btnCancelar.addEventListener('click', fecharTrocarCatmatModal);
  nav.appendChild(btnCancelar);
  conteudo.appendChild(nav);
}

async function handleEscolherItemTrocar(it) {
  const linha = catmatTrocarLinhaAtual;
  const pdm = catmatTrocarPdmEscolhido;
  const aoConcluir = catmatTrocarAoConcluir;

  if (catmatTrocarSalvarLocal) {
    // Item sem estoque_id (veio de "Gerar lista própria para ATA" e não
    // tinha correspondência no Estoque) — não dá pra gravar em
    // catmat_mapeamento_salvar (exige estoque_id real), então a escolha
    // fica só na memória do fluxo; quem chamou decide o que fazer com ela.
    fecharTrocarCatmatModal();
    showToast("Casamento escolhido!", "success");
    aoConcluir({
      codigoGrupo: pdm.codigoGrupo,
      nomeGrupo: pdm.nomeGrupo,
      codigoClasse: pdm.codigoClasse,
      nomeClasse: pdm.nomeClasse,
      codigoPdm: pdm.codigoPdm,
      nomePdm: pdm.nomePdm,
      codigoItem: it.codigoItem,
      descricaoItem: it.descricaoItem,
      score: it.score,
      status: 'aprovado'
    });
    return;
  }

  const senha = catmatTrocarObterSenha();
  if (!senha) return;

  try {
    const resData = await callCatmatMapeamentoSalvar({
      estoqueId: linha.estoqueId,
      produto: linha.produto,
      codigoGrupo: pdm.codigoGrupo,
      nomeGrupo: pdm.nomeGrupo,
      codigoClasse: pdm.codigoClasse,
      nomeClasse: pdm.nomeClasse,
      codigoPdm: pdm.codigoPdm,
      nomePdm: pdm.nomePdm,
      codigoItem: it.codigoItem,
      descricaoItem: it.descricaoItem,
      score: it.score,
      status: 'aprovado',
      senha
    });
    if (!resData || resData.status !== 'success') {
      throw new Error(resData.message || 'Erro ao salvar a troca.');
    }
    showToast("Casamento atualizado e aprovado!", "success");
    fecharTrocarCatmatModal();
    await aoConcluir();
  } catch (error) {
    console.error("Erro ao salvar troca do Mapeamento CATMAT:", error);
    showToast(error.message || "Erro ao salvar. Tente novamente.", "error");
  }
}

let editarPontoPedidoItemAtual = null;

function openEditarPontoPedidoModal(item) {
  editarPontoPedidoItemAtual = item;
  document.getElementById('editarPontoPedidoProdutoNome').textContent = item.produto;
  document.getElementById('editarPontoPedidoValor').value = item.pontoPedido || '';
  document.getElementById('editarPontoPedidoSenha').value = '';
  document.getElementById('editarPontoPedidoError').classList.add('hidden');
  document.getElementById('editarPontoPedidoModal').classList.remove('hidden');
}

function closeEditarPontoPedidoModal() {
  document.getElementById('editarPontoPedidoModal').classList.add('hidden');
  editarPontoPedidoItemAtual = null;
}

async function handleConfirmEditarPontoPedido() {
  if (!editarPontoPedidoItemAtual) return;

  const errorEl = document.getElementById('editarPontoPedidoError');
  errorEl.classList.add('hidden');

  const valorStr = document.getElementById('editarPontoPedidoValor').value;
  const senha = document.getElementById('editarPontoPedidoSenha').value;

  if (valorStr !== '' && Number(valorStr) < 0) {
    errorEl.textContent = 'O Ponto de Pedido não pode ser negativo.';
    errorEl.classList.remove('hidden');
    return;
  }
  if (!senha) {
    errorEl.textContent = 'Informe a senha da Diretoria.';
    errorEl.classList.remove('hidden');
    return;
  }

  const confirmBtn = document.getElementById('btnConfirmEditarPontoPedido');
  setButtonProcessing(confirmBtn, 'Salvando...');

  try {
    const resData = await callDemandaEditarPontoPedido({
      material: editarPontoPedidoItemAtual.produto,
      pontoPedido: valorStr === '' ? null : Number(valorStr),
      senha
    });

    if (resData && resData.status === 'success') {
      showToast("Ponto de Pedido atualizado!", "success");
      closeEditarPontoPedidoModal();
      await carregarPontoPedidoDados();
    } else {
      throw new Error(resData.message || "Erro ao atualizar o Ponto de Pedido.");
    }
  } catch (error) {
    console.error("Erro ao editar Ponto de Pedido:", error);
    errorEl.textContent = error.message || "Erro ao atualizar o Ponto de Pedido. Tente novamente.";
    errorEl.classList.remove('hidden');
    document.getElementById('editarPontoPedidoSenha').value = '';
  } finally {
    clearButtonProcessing(confirmBtn);
  }
}

// --- PEDIDO DE OBTENÇÃO (produtos que atingiram o Ponto de Pedido) ---

/**
 * Busca a aba "Demanda" (dados de fornecedor usados para montar o Pedido de
 * Obtenção). Se a aba ainda não existir ou a busca falhar, fica com uma
 * lista vazia — os produtos aparecem na lista de seleção marcados como
 * "sem dados de fornecedor", sem travar o resto da funcionalidade.
 */
async function fetchDemandaData() {
  if (!USE_SUPABASE && (!SCRIPT_URL || SCRIPT_URL.trim() === "")) {
    demandaData = [];
    return;
  }

  try {
    if (USE_SUPABASE) {
      const data = await supabaseSelectAll('demanda');
      demandaData = (data || []).map(mapDemandaRowToItem);
      return;
    }

    const response = await fetch(`${SCRIPT_URL}?action=demanda&t=${new Date().getTime()}`, {
      method: 'GET',
      cache: 'no-store'
    });

    if (!response.ok) {
      throw new Error(`Falha na requisição HTTP: ${response.status} ${response.statusText}`);
    }

    const resData = await response.json();
    if (resData && resData.status === 'success' && Array.isArray(resData.items)) {
      demandaData = resData.items;
    } else {
      throw new Error(resData.message || "Erro desconhecido ao consultar a aba Demanda.");
    }
  } catch (error) {
    console.error("Erro ao consultar dados de Demanda:", error);
    demandaData = [];
  }
}

/**
 * Abre o modal de Pedido de Obtenção: junta todos os produtos com status
 * "vermelho" (em QUALQUER categoria, não só a filtrada na tela) com os
 * dados de fornecedor da aba "Demanda", casando pelo nome do produto.
 */
/**
 * Miolo de abrirPedidoObtencaoModal, extraído pra poder ser chamado também
 * pelo botão GERAR da tela Ponto de Compra (ATA = Sim) — ambos os pontos de
 * entrada só diferem na lista de produtos que alimenta o modal; o modal, a
 * validação e a geração do PDF/e-mail são exatamente os mesmos de sempre.
 * `items` é uma lista de produtos do Estoque (formato de stockData).
 *
 * `opcoes.usarDescricaoCatmat` (só ligado pelo GERAR de ATA = Sim): busca o
 * Mapeamento CATMAT de cada item e, quando houver uma correspondência
 * (status diferente de 'sem_correspondencia'), usa a descrição oficial do
 * CATMAT no PDF em vez da descrição do fornecedor da aba Demanda — já que
 * agora que o mapeamento existe pra quase todo o Estoque, essa é a
 * descrição que deve ir pro documento de licitação/SRP.
 */
async function abrirPedidoObtencaoModalComItens(items, opcoes) {
  let catmatPorEstoqueId = null;
  if (opcoes && opcoes.usarDescricaoCatmat) {
    showLoading(true);
    try {
      const mapeamento = await carregarMapeamentoCatmatCompleto();
      catmatPorEstoqueId = new Map(mapeamento.map(m => [m.estoqueId, m]));
    } catch (error) {
      console.error("Erro ao buscar Mapeamento CATMAT para o Pedido de Obtenção:", error);
    } finally {
      showLoading(false);
    }
  }

  pedidoObtencaoItems = items
    .map(item => {
      const demanda = demandaData.find(d => d.material.toLowerCase() === item.produto.toLowerCase()) || null;
      const catmat = catmatPorEstoqueId ? catmatPorEstoqueId.get(item.id) : null;
      const descricaoCatmat = (catmat && catmat.status !== 'sem_correspondencia' && catmat.descricaoItem) ? catmat.descricaoItem : null;
      return {
        produto: item.produto,
        estoqueAtual: item.total,
        pontoPedido: item.pontoPedido,
        demanda: demanda,
        descricaoCatmat,
        selecionado: !!demanda
      };
    })
    .sort((a, b) => a.produto.localeCompare(b.produto));

  document.getElementById('pedidoObtencaoNumero').value = '';
  document.getElementById('pedidoObtencaoEmails').value = '';
  document.getElementById('pedidoObtencaoError').classList.add('hidden');

  renderPedidoObtencaoItemsList();
  document.getElementById('pedidoObtencaoModal').classList.remove('hidden');
}

function fecharPedidoObtencaoModal() {
  document.getElementById('pedidoObtencaoModal').classList.add('hidden');
  pedidoObtencaoItems = [];
}

function renderPedidoObtencaoItemsList() {
  const container = document.getElementById('pedidoObtencaoItemsList');
  container.innerHTML = '';

  pedidoObtencaoItems.forEach((item, index) => {
    const row = document.createElement('div');
    row.className = 'pedido-obtencao-item-row' + (item.demanda ? '' : ' pedido-obtencao-item-row--disabled');

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = item.selecionado;
    checkbox.disabled = !item.demanda;
    checkbox.addEventListener('change', (e) => {
      pedidoObtencaoItems[index].selecionado = e.target.checked;
    });
    row.appendChild(checkbox);

    const info = document.createElement('div');
    let metaHtml = `Estoque atual: ${formatDataLabelValue(item.estoqueAtual)} · Ponto de Pedido: ${formatDataLabelValue(item.pontoPedido)}`;
    if (item.demanda) {
      metaHtml += ` · Fornecedor: ${item.demanda.descricaoFornecedor || '—'}`;
    }
    if (item.descricaoCatmat) {
      metaHtml += ` · <strong>Descrição no documento (CATMAT):</strong> ${item.descricaoCatmat}`;
    }
    info.innerHTML = `
      <div class="pedido-obtencao-item-name">${item.produto}</div>
      <div class="pedido-obtencao-item-meta">${metaHtml}</div>
      ${!item.demanda ? '<div class="pedido-obtencao-item-warning">Sem dados de fornecedor cadastrados na aba Demanda — não pode entrar no pedido</div>' : ''}
    `;
    row.appendChild(info);

    container.appendChild(row);
  });
}

function formatCurrencyBRL(value) {
  return (Number(value) || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

// --- VALOR POR EXTENSO (ETP item 8 / TR item 10.1, Ponto de Compra) ---

const EXTENSO_UNIDADES = ['', 'um', 'dois', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove'];
const EXTENSO_DEZ_A_DEZENOVE = ['dez', 'onze', 'doze', 'treze', 'quatorze', 'quinze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove'];
const EXTENSO_DEZENAS = ['', '', 'vinte', 'trinta', 'quarenta', 'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa'];
const EXTENSO_CENTENAS = ['', 'cento', 'duzentos', 'trezentos', 'quatrocentos', 'quinhentos', 'seiscentos', 'setecentos', 'oitocentos', 'novecentos'];
const EXTENSO_ESCALAS = [
  { singular: '', plural: '' },
  { singular: 'mil', plural: 'mil' },
  { singular: 'milhão', plural: 'milhões' },
  { singular: 'bilhão', plural: 'bilhões' }
];

function extensoBlocoAte999(n) {
  if (n === 0) return '';
  if (n === 100) return 'cem';
  const partes = [];
  const centena = Math.floor(n / 100);
  const resto = n % 100;
  if (centena > 0) partes.push(EXTENSO_CENTENAS[centena]);
  if (resto > 0) {
    if (resto < 10) partes.push(EXTENSO_UNIDADES[resto]);
    else if (resto < 20) partes.push(EXTENSO_DEZ_A_DEZENOVE[resto - 10]);
    else {
      const dezena = Math.floor(resto / 10);
      const unidade = resto % 10;
      partes.push(unidade === 0 ? EXTENSO_DEZENAS[dezena] : `${EXTENSO_DEZENAS[dezena]} e ${EXTENSO_UNIDADES[unidade]}`);
    }
  }
  return partes.join(' e ');
}

/** Número inteiro (0 a 999.999.999.999) por extenso, sem unidade monetária. */
function extensoInteiro(n) {
  if (n === 0) return 'zero';

  const grupos = [];
  let resto = n;
  let escala = 0;
  while (resto > 0) {
    const grupo = resto % 1000;
    if (grupo > 0) grupos.unshift({ valor: grupo, escala });
    resto = Math.floor(resto / 1000);
    escala++;
  }

  const partes = grupos.map((g, i) => {
    if (g.escala === 0) return extensoBlocoAte999(g.valor);

    // "mil" sozinho não leva "um" na frente (1.000 = "mil", não "um mil"),
    // mas milhão/bilhão levam ("um milhão") — só essas escalas maiores
    // seguem a concordância normal.
    const bloco = (g.escala === 1 && g.valor === 1) ? '' : extensoBlocoAte999(g.valor);
    const nomeEscala = g.valor === 1 ? EXTENSO_ESCALAS[g.escala].singular : EXTENSO_ESCALAS[g.escala].plural;

    // "de" só aparece quando milhão/bilhão é a ÚLTIMA parte do número (nada
    // de escala menor depois) — é aí que ele fica colado direto na unidade
    // monetária: "um milhão DE reais", mas "um milhão e quinhentos mil
    // reais" (sem "de", porque tem "e quinhentos mil" no meio).
    const precisaDe = g.escala >= 2 && i === grupos.length - 1;

    return [bloco, nomeEscala, precisaDe ? 'de' : ''].filter(Boolean).join(' ');
  });

  if (partes.length === 1) return partes[0];
  return partes.slice(0, -1).join(', ') + ' e ' + partes[partes.length - 1];
}

/**
 * Converte um valor em reais (ex.: 588378.85) no texto por extenso usado
 * nos documentos do Ponto de Compra (ETP item 8 / TR item 10.1), ex.:
 * "quinhentos e oitenta e oito mil e trezentos e setenta e oito reais e
 * oitenta e cinco centavos".
 */
function valorPorExtensoReais(valor) {
  const valorArredondado = Math.round((Number(valor) || 0) * 100) / 100;
  const reaisInt = Math.floor(valorArredondado);
  const centavos = Math.round((valorArredondado - reaisInt) * 100);

  const textoReais = `${extensoInteiro(reaisInt)} ${reaisInt === 1 ? 'real' : 'reais'}`;
  if (centavos === 0) return textoReais;

  const textoCentavos = `${extensoInteiro(centavos)} ${centavos === 1 ? 'centavo' : 'centavos'}`;
  return `${textoReais} e ${textoCentavos}`;
}

/**
 * Valida os campos do modal (número do pedido + ao menos 1 item
 * selecionado com dados de fornecedor) antes de gerar o PDF.
 * Retorna a lista de itens selecionados, ou null se inválido (já mostra o erro).
 */
function validarESelecionarItensPedidoObtencao() {
  const errorEl = document.getElementById('pedidoObtencaoError');
  errorEl.classList.add('hidden');

  const numero = document.getElementById('pedidoObtencaoNumero').value.trim();
  if (!numero) {
    errorEl.textContent = 'Informe o número do Pedido de Obtenção.';
    errorEl.classList.remove('hidden');
    return null;
  }

  const itensSelecionados = pedidoObtencaoItems.filter(item => item.selecionado && item.demanda);
  if (itensSelecionados.length === 0) {
    errorEl.textContent = 'Selecione pelo menos um produto com dados de fornecedor cadastrados.';
    errorEl.classList.remove('hidden');
    return null;
  }

  return { numero, itensSelecionados };
}

/**
 * Monta o PDF do Pedido de Obtenção, replicando o modelo padrão da BFLa:
 * cabeçalho, seção 1 (contratação), seção 2 (tabela de materiais, a única
 * parte com dados dinâmicos), e as seções 3 a 7 como texto fixo (o mesmo
 * documento em branco que já é usado hoje, pra não precisar anexar à mão).
 */
function gerarPedidoObtencaoDoc(itensSelecionados, numero) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 14;
  const anoAtual = new Date().getFullYear();

  function drawCheckbox(x, y, size = 4) {
    doc.rect(x, y - size + 1, size, size);
  }

  function centeredText(text, y, size = 11, bold = false) {
    doc.setFontSize(size);
    doc.setFont('helvetica', bold ? 'bold' : 'normal');
    doc.text(text, pageWidth / 2, y, { align: 'center' });
  }

  function sectionLabel(text, y) {
    doc.setFontSize(10);
    doc.setFont('helvetica', 'bold');
    doc.text(text, marginX, y);
  }

  function normalText(text, x, y, size = 9.5) {
    doc.setFontSize(size);
    doc.setFont('helvetica', 'normal');
    doc.text(text, x, y);
  }

  function pageFooter(label) {
    doc.setFontSize(8);
    doc.setTextColor(100);
    doc.text(label, pageWidth / 2, pageHeight - 10, { align: 'center' });
    doc.setTextColor(0);
  }

  // ===== PÁGINA 1 =====
  centeredText('MARINHA DO BRASIL', 15, 12, true);
  centeredText('BASE FLUVIAL DE LADÁRIO', 21, 10, true);
  centeredText(`Pedido de Obtenção n° ${numero}`, 30, 11, true);

  let y = 40;
  sectionLabel('1. CONTRATAÇÃO (MATERIAL/SERVIÇO)', y);
  y += 7;
  normalText('JUSTIFICATIVA/APLICAÇÃO: Aquisição de material para o almoxarifado da BFLa.', marginX, y);
  y += 8;

  sectionLabel('2. DESCRIÇÃO DOS MATERIAIS/SERVIÇOS E CUSTO ESTIMADO', y);
  y += 4;

  let totalGeral = 0;
  const tableBody = itensSelecionados.map((item, i) => {
    const d = item.demanda;
    const qtd = (d.qtdMinima || 0) * (d.multiplicador || 0);
    const total = qtd * (d.valorUnitario || 0);
    totalGeral += total;
    return [
      String(i + 1),
      item.descricaoCatmat || d.descricaoFornecedor || item.produto,
      d.unidade || '',
      formatDataLabelValue(qtd),
      formatCurrencyBRL(d.valorUnitario || 0),
      formatCurrencyBRL(total)
    ];
  });

  doc.autoTable({
    startY: y,
    head: [['ITEM', 'DESCRIÇÃO', 'UF', 'QTD', 'VALOR (UN)', 'TOTAL']],
    body: tableBody,
    styles: { font: 'helvetica', fontSize: 8.5, cellPadding: 2, valign: 'middle' },
    headStyles: { fillColor: [37, 99, 235], textColor: 255, fontStyle: 'bold', halign: 'center' },
    columnStyles: {
      0: { cellWidth: 12, halign: 'center' },
      2: { cellWidth: 14, halign: 'center' },
      3: { cellWidth: 18, halign: 'center' },
      4: { cellWidth: 26, halign: 'right' },
      5: { cellWidth: 28, halign: 'right' }
    },
    foot: [['', '', '', '', 'TOTAL', formatCurrencyBRL(totalGeral)]],
    footStyles: { fillColor: [241, 245, 249], textColor: [15, 23, 42], fontStyle: 'bold', halign: 'right' }
  });

  y = doc.lastAutoTable.finalY + 10;

  sectionLabel('3. LICITADO', y);
  y += 7;
  drawCheckbox(marginX, y);
  normalText('SIM: Pregão Eletrônico ____________________', marginX + 6, y);
  y += 7;
  drawCheckbox(marginX, y);
  normalText('NÃO:', marginX + 6, y);
  y += 10;
  normalText(`Data:____/_____/${anoAtual}.`, pageWidth - marginX - 40, y);
  y += 16;

  centeredText('_______________________', y, 9.5, false);
  y += 5;
  centeredText('ASSINATURA E CARIMBO DO RESPONSÁVEL', y, 9.5, false);
  y += 4.5;
  centeredText('SETOR REQUISITANTE', y, 9.5, false);
  y += 12;

  centeredText('______________________', y, 9.5, false);
  y += 5;
  centeredText('ASSINATURA E CARIMBO DO RESPONSÁVEL', y, 9.5, false);
  y += 4.5;
  centeredText('DIVISÃO DE OBTENÇÃO', y, 9.5, false);
  y += 10;

  normalText('Enquadramento: (Somente nas hipóteses de dispensa/inexigibilidade)', marginX, y, 8.5);
  pageFooter('1 - 3');

  // ===== PÁGINA 2 =====
  doc.addPage();
  y = 20;

  sectionLabel('4. ESTOQUE (SOMENTE EM CASO DE MATERIAIS)', y);
  y += 12;
  drawCheckbox(marginX, y);
  normalText('SIM – Justificativa: ________________________________________________', marginX + 6, y);
  y += 7;
  drawCheckbox(marginX, y);
  normalText('NÃO', marginX + 6, y);
  y += 10;
  normalText(`Data:____/_____/${anoAtual}.`, pageWidth - marginX - 40, y);
  y += 16;
  centeredText('_________________________________________', y, 9.5, false);
  y += 5;
  centeredText('ASSINATURA E CARIMBO DO RESPONSÁVEL', y, 9.5, false);
  y += 4.5;
  centeredText('DIVISÃO DE MATERIAL', y, 9.5, false);
  y += 10;

  sectionLabel('5. DISPONIBILIDADE DE RECURSOS', y);
  y += 4;
  doc.autoTable({
    startY: y,
    head: [['Gestão', 'Fonte', 'Prog. Trab.', 'E.D DISP.', 'E.D APLIC.', 'PI']],
    body: [['7', '', '', '', '', '']],
    styles: { font: 'helvetica', fontSize: 9, cellPadding: 3, halign: 'center' },
    headStyles: { fillColor: [37, 99, 235], textColor: 255, fontStyle: 'bold' }
  });
  y = doc.lastAutoTable.finalY + 8;

  drawCheckbox(marginX, y);
  normalText('NÃO: ___________________________________________________________', marginX + 6, y);
  y += 12;
  normalText(`Data:____/_____/${anoAtual}.`, pageWidth - marginX - 40, y);
  y += 16;

  centeredText('_________________________________________', y, 9.5, false);
  y += 5;
  centeredText('ALLEX CAMPOS CARDIANO', y, 9.5, true);
  y += 4.5;
  centeredText('Capitão-Tenente (IM)', y, 9.5, false);
  y += 4.5;
  centeredText('Agente Financeiro', y, 9.5, false);
  y += 10;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.text('Ratificação:', marginX, y);
  y += 10;
  normalText(`Data:____/_____/${anoAtual}.`, pageWidth - marginX - 40, y);
  y += 16;

  centeredText('_________________________________________', y, 9.5, false);
  y += 5;
  centeredText('JOÃO PAULO DE TARSO FERREIRA', y, 9.5, true);
  y += 4.5;
  centeredText('Capitão de Fragata', y, 9.5, false);
  y += 4.5;
  centeredText('Agente Fiscal', y, 9.5, false);
  y += 10;

  sectionLabel('6. AUTORIZAÇÃO', y);
  y += 8;
  ['DISPENSA ELETRÔNICA', 'LICITAR/ADERIR (ARP)', 'OUTRAS HIPÓTESES:___________________', 'CONFECCIONAR SOLEMP (Itens licitados)', 'NÃO AUTORIZO'].forEach(op => {
    drawCheckbox(marginX, y);
    normalText(op, marginX + 6, y);
    y += 7;
  });
  y += 3;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.text('Despacho:', marginX, y);
  y += 6;
  drawCheckbox(marginX, y);
  const despachoLines = doc.splitTextToSize(
    'Determino a Seção de Finanças reservar o recurso (item 5) para custear a demanda apresentada.',
    pageWidth - marginX * 2 - 8
  );
  normalText(despachoLines, marginX + 6, y);
  y += despachoLines.length * 4.5 + 6;
  normalText(`Data:____/_____/${anoAtual}.`, pageWidth - marginX - 40, y);
  y += 16;
  centeredText('________________________________', y, 9.5, false);

  pageFooter('2 - 3');

  // ===== PÁGINA 3 =====
  doc.addPage();
  y = 20;
  centeredText('LEONARDO ASSÁ GALLEGO SOARES', y, 10, true);
  y += 5;
  centeredText('Capitão de Mar e Guerra (EN)', y, 9.5, false);
  y += 5;
  centeredText('Comandante', y, 9.5, false);
  y += 10;

  sectionLabel('7. RESERVA DE RECURSOS', y);
  y += 8;
  const reservaLines = doc.splitTextToSize(
    'Após determinação do Ordenador de Despesas o recurso será reservado conforme dados constantes no item 5.',
    pageWidth - marginX * 2
  );
  normalText(reservaLines, marginX, y);
  y += reservaLines.length * 4.5 + 10;
  normalText(`Data:____/_____/${anoAtual}.`, pageWidth - marginX - 40, y);
  y += 16;

  centeredText('_________________________________________', y, 9.5, false);
  y += 5;
  centeredText('ALLEX CAMPOS CARDIANO', y, 9.5, true);
  y += 4.5;
  centeredText('Capitão-Tenente (IM)', y, 9.5, false);
  y += 4.5;
  centeredText('Agente Financeiro', y, 9.5, false);

  pageFooter('3 - 3');

  return { doc, totalGeral };
}

function handleBaixarPedidoObtencaoPDF() {
  const validado = validarESelecionarItensPedidoObtencao();
  if (!validado) return;

  const { doc } = gerarPedidoObtencaoDoc(validado.itensSelecionados, validado.numero);
  const numeroSeguro = validado.numero.replace(/[^a-zA-Z0-9]+/g, '_');
  doc.save(`Pedido_de_Obtencao_${numeroSeguro}.pdf`);
}

/** Dispara o download de um Blob no navegador — mesmo padrão pra qualquer arquivo gerado no cliente (PDF já usa doc.save do jsPDF; .docx não tem equivalente, então é feito manualmente aqui). */
function baixarBlobComoArquivo(blob, nomeArquivo) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = nomeArquivo;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Monta o mesmo Pedido de Obtenção da BFLa (gerarPedidoObtencaoDoc, acima),
 * só que como um .docx editável no Word em vez de um PDF — pedido explícito
 * pra poder ajustar o texto fixo (datas, nomes, justificativas) sem
 * depender de programação. Usa a biblioteca docx (window.docx, carregada
 * via CDN no index.html), que gera o arquivo 100% no navegador.
 */
async function gerarPedidoObtencaoDocx(itensSelecionados, numero) {
  const {
    Document, Paragraph, TextRun, Table, TableRow, TableCell, AlignmentType,
    WidthType, BorderStyle, VerticalAlign, Footer, Packer, PageNumber, convertMillimetersToTwip
  } = docx;

  const anoAtual = new Date().getFullYear();
  const bordaFina = { style: BorderStyle.SINGLE, size: 2, color: '999999' };
  const bordasTabela = { top: bordaFina, bottom: bordaFina, left: bordaFina, right: bordaFina, insideHorizontal: bordaFina, insideVertical: bordaFina };

  // Espaçamento enxuto (em vigésimos de ponto) — texto de formulário, não
  // de leitura corrida, então as linhas podem ficar mais próximas umas das
  // outras sem perder legibilidade.
  function textoCentrado(texto, { bold = false, size = 19 } = {}) {
    return new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 40 }, children: [new TextRun({ text: texto, bold, size })] });
  }

  function textoNormal(texto, { bold = false, size = 19, alignment = AlignmentType.LEFT } = {}) {
    return new Paragraph({ alignment, spacing: { after: 60 }, children: [new TextRun({ text: texto, bold, size })] });
  }

  function linhaCheckbox(texto) {
    return textoNormal(`☐  ${texto}`);
  }

  function linhaData() {
    return textoNormal(`Data:____/_____/${anoAtual}.`, { alignment: AlignmentType.RIGHT });
  }

  function blocoAssinatura(linhas) {
    return [
      textoCentrado('_______________________________'),
      ...linhas.map((l, i) => textoCentrado(l.texto, { bold: !!l.bold })),
    ];
  }

  function celula(texto, { header = false, align = AlignmentType.LEFT, width } = {}) {
    return new TableCell({
      width: width ? { size: width, type: WidthType.PERCENTAGE } : undefined,
      shading: header ? { fill: '2563EB' } : undefined,
      verticalAlign: VerticalAlign.CENTER,
      children: [new Paragraph({
        alignment: align,
        children: [new TextRun({ text: String(texto ?? ''), bold: header, color: header ? 'FFFFFF' : undefined, size: 17 })]
      })]
    });
  }

  // ===== Tabela da seção 2 (DESCRIÇÃO DOS MATERIAIS/SERVIÇOS) =====
  let totalGeral = 0;
  const linhasTabela = itensSelecionados.map((item, i) => {
    const d = item.demanda;
    const qtd = (d.qtdMinima || 0) * (d.multiplicador || 0);
    const total = qtd * (d.valorUnitario || 0);
    totalGeral += total;
    const descricao = item.descricaoCatmat || d.descricaoFornecedor || item.produto;
    return new TableRow({
      children: [
        celula(String(i + 1), { align: AlignmentType.CENTER, width: 6 }),
        celula(descricao, { width: 42 }),
        celula(d.unidade || '', { align: AlignmentType.CENTER, width: 8 }),
        celula(formatDataLabelValue(qtd), { align: AlignmentType.CENTER, width: 12 }),
        celula(formatCurrencyBRL(d.valorUnitario || 0), { align: AlignmentType.RIGHT, width: 16 }),
        celula(formatCurrencyBRL(total), { align: AlignmentType.RIGHT, width: 16 })
      ]
    });
  });

  const tabelaMateriais = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: bordasTabela,
    rows: [
      new TableRow({
        tableHeader: true,
        children: ['ITEM', 'DESCRIÇÃO', 'UF', 'QTD', 'VALOR (UN)', 'TOTAL'].map((t, i) =>
          celula(t, { header: true, align: i === 1 ? AlignmentType.LEFT : AlignmentType.CENTER, width: [6, 42, 8, 12, 16, 16][i] })
        )
      }),
      ...linhasTabela,
      new TableRow({
        children: [
          celula('', { width: 6 }), celula('', { width: 42 }), celula('', { width: 8 }), celula('', { width: 12 }),
          celula('TOTAL', { align: AlignmentType.RIGHT, width: 16 }),
          celula(formatCurrencyBRL(totalGeral), { align: AlignmentType.RIGHT, width: 16 })
        ]
      })
    ]
  });

  // ===== Tabela da seção 5 (DISPONIBILIDADE DE RECURSOS) =====
  const tabelaRecursos = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: bordasTabela,
    rows: [
      new TableRow({
        tableHeader: true,
        children: ['Gestão', 'Fonte', 'Prog. Trab.', 'E.D DISP.', 'E.D APLIC.', 'PI'].map(t =>
          celula(t, { header: true, align: AlignmentType.CENTER, width: 100 / 6 })
        )
      }),
      new TableRow({
        children: ['7', '', '', '', '', ''].map(t => celula(t, { align: AlignmentType.CENTER, width: 100 / 6 }))
      })
    ]
  });

  // Rodapé único, com campo dinâmico "Página X de Y" do próprio Word — se
  // ajusta sozinho a quantas páginas o conteúdo realmente ocupar, em vez de
  // "1 - 3"/"2 - 3" fixos que ficavam errados sempre que o texto encolhia
  // ou crescia.
  const rodape = new Footer({
    children: [new Paragraph({
      alignment: AlignmentType.CENTER,
      children: [new TextRun({ children: ['Página ', PageNumber.CURRENT, ' de ', PageNumber.TOTAL_PAGES], size: 15, color: '666666' })]
    })]
  });

  const margemPagina = {
    top: convertMillimetersToTwip(12), bottom: convertMillimetersToTwip(12),
    left: convertMillimetersToTwip(14), right: convertMillimetersToTwip(14)
  };

  // Uma seção só, com TODO o conteúdo em sequência — antes eram 3 seções
  // (uma por "página"), e cada seção força uma quebra de página no
  // Word/docx mesmo que o conteúdo da anterior termine bem antes do fim da
  // folha. Isso deixava espaço em branco sobrando e, quando o conteúdo de
  // uma "página" estourava pro meio da próxima, surgia uma página extra
  // quase vazia entre elas. Numa seção só, o texto flui naturalmente e o
  // Word decide sozinho onde quebrar — sem gaps.
  const doc = new Document({
    sections: [
      {
        properties: { page: { margin: margemPagina } },
        footers: { default: rodape },
        children: [
          textoCentrado('MARINHA DO BRASIL', { bold: true, size: 24 }),
          textoCentrado('BASE FLUVIAL DE LADÁRIO', { bold: true, size: 20 }),
          textoCentrado(`Pedido de Obtenção n° ${numero}`, { bold: true, size: 22 }),
          textoNormal('1. CONTRATAÇÃO (MATERIAL/SERVIÇO)', { bold: true }),
          textoNormal('JUSTIFICATIVA/APLICAÇÃO: Aquisição de material para o almoxarifado da BFLa.'),
          textoNormal('2. DESCRIÇÃO DOS MATERIAIS/SERVIÇOS E CUSTO ESTIMADO', { bold: true }),
          tabelaMateriais,
          textoNormal('3. LICITADO', { bold: true }),
          linhaCheckbox('SIM: Pregão Eletrônico ____________________'),
          linhaCheckbox('NÃO:'),
          linhaData(),
          ...blocoAssinatura([{ texto: 'ASSINATURA E CARIMBO DO RESPONSÁVEL' }, { texto: 'SETOR REQUISITANTE' }]),
          ...blocoAssinatura([{ texto: 'ASSINATURA E CARIMBO DO RESPONSÁVEL' }, { texto: 'DIVISÃO DE OBTENÇÃO' }]),
          textoNormal('Enquadramento: (Somente nas hipóteses de dispensa/inexigibilidade)'),
          textoNormal('4. ESTOQUE (SOMENTE EM CASO DE MATERIAIS)', { bold: true }),
          linhaCheckbox('SIM – Justificativa: ________________________________________________'),
          linhaCheckbox('NÃO'),
          linhaData(),
          ...blocoAssinatura([{ texto: 'ASSINATURA E CARIMBO DO RESPONSÁVEL' }, { texto: 'DIVISÃO DE MATERIAL' }]),
          textoNormal('5. DISPONIBILIDADE DE RECURSOS', { bold: true }),
          tabelaRecursos,
          linhaCheckbox('NÃO: ___________________________________________________________'),
          linhaData(),
          ...blocoAssinatura([{ texto: 'ALLEX CAMPOS CARDIANO', bold: true }, { texto: 'Capitão-Tenente (IM)' }, { texto: 'Agente Financeiro' }]),
          textoNormal('Ratificação:', { bold: true }),
          linhaData(),
          ...blocoAssinatura([{ texto: 'JOÃO PAULO DE TARSO FERREIRA', bold: true }, { texto: 'Capitão de Fragata' }, { texto: 'Agente Fiscal' }]),
          textoNormal('6. AUTORIZAÇÃO', { bold: true }),
          linhaCheckbox('DISPENSA ELETRÔNICA'),
          linhaCheckbox('LICITAR/ADERIR (ARP)'),
          linhaCheckbox('OUTRAS HIPÓTESES:___________________'),
          linhaCheckbox('CONFECCIONAR SOLEMP (Itens licitados)'),
          linhaCheckbox('NÃO AUTORIZO'),
          textoNormal('Despacho:', { bold: true }),
          linhaCheckbox('Determino a Seção de Finanças reservar o recurso (item 5) para custear a demanda apresentada.'),
          linhaData(),
          textoCentrado('________________________________'),
          textoCentrado('LEONARDO ASSÁ GALLEGO SOARES', { bold: true, size: 20 }),
          textoCentrado('Capitão de Mar e Guerra (EN)'),
          textoCentrado('Comandante'),
          textoNormal('7. RESERVA DE RECURSOS', { bold: true }),
          textoNormal('Após determinação do Ordenador de Despesas o recurso será reservado conforme dados constantes no item 5.'),
          linhaData(),
          ...blocoAssinatura([{ texto: 'ALLEX CAMPOS CARDIANO', bold: true }, { texto: 'Capitão-Tenente (IM)' }, { texto: 'Agente Financeiro' }])
        ]
      }
    ]
  });

  const blob = await Packer.toBlob(doc);
  return { blob, totalGeral };
}

async function handleBaixarPedidoObtencaoDocx() {
  const validado = validarESelecionarItensPedidoObtencao();
  if (!validado) return;

  const btn = document.getElementById('btnBaixarPedidoObtencaoDocx');
  setButtonProcessing(btn, 'Gerando...');
  try {
    const { blob } = await gerarPedidoObtencaoDocx(validado.itensSelecionados, validado.numero);
    const numeroSeguro = validado.numero.replace(/[^a-zA-Z0-9]+/g, '_');
    baixarBlobComoArquivo(blob, `Pedido_de_Obtencao_${numeroSeguro}.docx`);
  } catch (error) {
    console.error("Erro ao gerar o .docx do Pedido de Obtenção:", error);
    showToast("Erro ao gerar o documento Word. Tente novamente.", "error");
  } finally {
    clearButtonProcessing(btn);
  }
}

async function handleEnviarPedidoObtencaoEmail() {
  const validado = validarESelecionarItensPedidoObtencao();
  if (!validado) return;

  const errorEl = document.getElementById('pedidoObtencaoError');
  const emailsRaw = document.getElementById('pedidoObtencaoEmails').value.trim();
  const destinatarios = emailsRaw.split(',').map(e => e.trim()).filter(e => e);

  if (destinatarios.length === 0) {
    errorEl.textContent = 'Informe pelo menos um e-mail de destinatário.';
    errorEl.classList.remove('hidden');
    return;
  }

  if (!SCRIPT_URL || SCRIPT_URL.trim() === "") {
    showToast("Configure a SCRIPT_URL para enviar o e-mail.", "warning");
    return;
  }

  const { doc } = gerarPedidoObtencaoDoc(validado.itensSelecionados, validado.numero);
  const base64 = doc.output('datauristring').split(',')[1];
  const numeroSeguro = validado.numero.replace(/[^a-zA-Z0-9]+/g, '_');

  const btnEnviar = document.getElementById('btnEnviarPedidoObtencaoEmail');
  setButtonProcessing(btnEnviar, 'Enviando...');

  try {
    const response = await fetch(SCRIPT_URL, {
      method: 'POST',
      mode: 'cors',
      headers: {
        'Content-Type': 'text/plain',
      },
      body: JSON.stringify({
        tipo: 'enviar_pedido_obtencao',
        destinatarios: destinatarios,
        assunto: `Pedido de Obtenção ${validado.numero} — Reposição de Estoque`,
        corpo: `Segue em anexo o Pedido de Obtenção nº ${validado.numero} para reposição dos itens que atingiram o Ponto de Pedido no Almoxarifado.`,
        arquivo: {
          nome: `Pedido_de_Obtencao_${numeroSeguro}.pdf`,
          mimeType: 'application/pdf',
          base64: base64
        }
      })
    });

    const resData = await response.json();
    if (resData && resData.status === 'success') {
      showToast("Pedido de Obtenção enviado por e-mail!", "success");
      fecharPedidoObtencaoModal();
    } else {
      throw new Error(resData.message || "Erro desconhecido ao enviar o e-mail.");
    }
  } catch (error) {
    console.error("Erro ao enviar Pedido de Obtenção por e-mail:", error);
    errorEl.textContent = error.message || "Erro ao enviar o e-mail. Tente novamente.";
    errorEl.classList.remove('hidden');
  } finally {
    clearButtonProcessing(btnEnviar);
  }
}

async function fetchStockLevels() {
  if (!USE_SUPABASE && (!SCRIPT_URL || SCRIPT_URL.trim() === "")) {
    showToast("Configure a SCRIPT_URL para consultar o estoque.", "warning");
    return;
  }

  showLoading(true);
  stockLevelsLoadFailed = false;
  try {
    if (USE_SUPABASE) {
      const data = await supabaseSelectAll('estoque');
      stockData = (data || []).map(mapEstoqueRowToItem);
      return;
    }

    const response = await fetch(`${SCRIPT_URL}?action=estoque&t=${new Date().getTime()}`, {
      method: 'GET',
      cache: 'no-store'
    });

    if (!response.ok) {
      throw new Error(`Falha na requisição HTTP: ${response.status} ${response.statusText}`);
    }

    const resData = await response.json();
    if (resData && resData.status === 'success' && Array.isArray(resData.items)) {
      stockData = resData.items;
    } else {
      throw new Error(resData.message || "Erro desconhecido ao consultar o estoque.");
    }
  } catch (error) {
    console.error("Erro ao consultar níveis de estoque:", error);
    showToast("Erro ao consultar o estoque na planilha.", "error");
    stockData = [];
    stockLevelsLoadFailed = true;
  } finally {
    showLoading(false);
  }

  // Se já houver uma categoria aberta, atualiza a tabela com os dados recém-carregados
  if (currentEstoqueCategory) {
    renderEstoqueTable();
  }
  const pontoPedidoCategoryEl = document.getElementById('pontoPedidoCategoryFilter');
  if (pontoPedidoCategoryEl && pontoPedidoCategoryEl.value) {
    aplicarPontoPedidoDaDemanda();
    renderPontoPedidoTable();
  }
}

// --- MÓDULO DE LIBERAÇÃO DE DOCUMENTOS (KANBAN) ---

function initializeLiberacaoModule() {
  document.getElementById('btnNewLiberacaoCard').addEventListener('click', openNewLiberacaoCardModal);
  document.getElementById('btnCancelNewLiberacaoCard').addEventListener('click', closeNewLiberacaoCardModal);
  document.getElementById('btnConfirmNewLiberacaoCard').addEventListener('click', handleCreateLiberacaoCard);
  document.getElementById('newLiberacaoCardModal').addEventListener('click', (e) => {
    if (e.target.id === 'newLiberacaoCardModal') {
      closeNewLiberacaoCardModal();
    }
  });

  document.getElementById('btnCloseLiberacaoDetail').addEventListener('click', closeLiberacaoCardDetail);
  document.getElementById('btnLiberacaoAdvance').addEventListener('click', handleLiberacaoAdvance);
  document.getElementById('btnLiberacaoReject').addEventListener('click', handleLiberacaoReject);
  document.getElementById('btnLiberacaoRegistrarRetirada').addEventListener('click', handleRegistrarRetiradaDeLiberacao);
  document.getElementById('btnAddLiberacaoItem').addEventListener('click', handleAddLiberacaoItem);
  document.getElementById('liberacaoCardDetailModal').addEventListener('click', (e) => {
    if (e.target.id === 'liberacaoCardDetailModal') {
      closeLiberacaoCardDetail();
    }
  });

  document.getElementById('btnCancelRegistrarRetiradaLiberacao').addEventListener('click', closeRegistrarRetiradaLiberacaoModal);
  document.getElementById('btnConfirmRegistrarRetiradaLiberacao').addEventListener('click', handleConfirmRegistrarRetiradaLiberacao);
  document.getElementById('registrarRetiradaLiberacaoModal').addEventListener('click', (e) => {
    if (e.target.id === 'registrarRetiradaLiberacaoModal') {
      closeRegistrarRetiradaLiberacaoModal();
    }
  });

  document.getElementById('btnCancelResolverItensRetirada').addEventListener('click', fecharResolverItensRetiradaModal);
  document.getElementById('btnConfirmResolverItensRetirada').addEventListener('click', handleConfirmarResolverItensRetirada);
  document.getElementById('resolverItensRetiradaModal').addEventListener('click', (e) => {
    if (e.target.id === 'resolverItensRetiradaModal') {
      fecharResolverItensRetiradaModal();
    }
  });

  document.getElementById('liberacaoActionPassword').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleLiberacaoAdvance();
    }
  });

  document.getElementById('liberacaoHistoricoSearch').addEventListener('input', (e) => {
    liberacaoHistoricoSearchQuery = e.target.value;
    liberacaoHistoricoPage = 1; // Nova busca sempre volta pra primeira página
    renderLiberacaoHistorico();
  });
}

async function fetchLiberacaoCards() {
  if (!USE_SUPABASE && (!SCRIPT_URL || SCRIPT_URL.trim() === "")) {
    showToast("Configure a SCRIPT_URL para consultar a esteira de liberação.", "warning");
    return;
  }

  showLoading(true);
  try {
    if (USE_SUPABASE) {
      const data = await supabaseSelectAll('liberacao');
      liberacaoCards = (data || []).map(mapLiberacaoRowToCard);
    } else {
      const response = await fetch(`${SCRIPT_URL}?action=liberacao&t=${new Date().getTime()}`, {
        method: 'GET',
        cache: 'no-store'
      });

      if (!response.ok) {
        throw new Error(`Falha na requisição HTTP: ${response.status} ${response.statusText}`);
      }

      const resData = await response.json();
      if (resData && resData.status === 'success' && Array.isArray(resData.cards)) {
        liberacaoCards = resData.cards;
      } else {
        throw new Error(resData.message || "Erro desconhecido ao consultar a esteira de liberação.");
      }
    }
  } catch (error) {
    console.error("Erro ao consultar esteira de liberação:", error);
    showToast("Erro ao consultar a esteira de liberação.", "error");
    liberacaoCards = [];
  } finally {
    showLoading(false);
  }

  renderLiberacaoBoard();
  renderPimsKpis();
}

/**
 * Converte o timestamp "dd/MM/yy HH:mm" gravado pelo backend (ver
 * formatLiberacaoTimestamp no Code.gs) para um objeto Date, incluindo a
 * hora. É uma função separada da parseDate() genérica (usada nos dados da
 * planilha Registro) porque aquela ignora a hora — o que não serviria aqui,
 * já que a janela de "N dias no Kanban" precisa ser precisa (relativa ao
 * momento exato da liberação, não só ao dia).
 */
function parseLiberacaoTimestamp(str) {
  if (!str) return null;
  const match = String(str).trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+(\d{1,2}):(\d{2})$/);
  if (!match) return null;

  const day = parseInt(match[1], 10);
  const month = parseInt(match[2], 10) - 1;
  let year = parseInt(match[3], 10);
  if (year < 100) year += 2000;
  const hour = parseInt(match[4], 10);
  const minute = parseInt(match[5], 10);

  const date = new Date(year, month, day, hour, minute);
  return isNaN(date.getTime()) ? null : date;
}

/**
 * true quando um card "Liberados" deve sair do Kanban e passar a aparecer só
 * na tabela de Histórico (ver renderLiberacaoHistorico), por um destes dois
 * motivos:
 *   1. A retirada dos itens já foi registrada na aba Registro (botão
 *      "Registrar Retirada no Estoque") — nesse caso não faz sentido esperar
 *      os LIBERACAO_HISTORICO_DIAS dias, o card já "concluiu o ciclo".
 *   2. Já passou de LIBERACAO_HISTORICO_DIAS dias desde a aprovação do
 *      Imediato, mesmo que a retirada ainda não tenha sido registrada — pra
 *      não deixar o Kanban acumulando PIMs aprovados indefinidamente.
 * Se a data não puder ser lida por algum motivo, o card É MANTIDO no Kanban
 * por segurança — melhor aparecer ali do que sumir sem explicação nos dois
 * lugares.
 */
function isLiberacaoHistorico(card) {
  if (card.registradoNoEstoqueEm) return true;

  const liberadoEm = parseLiberacaoTimestamp(card.aprovadoImediatoEm);
  if (!liberadoEm) return false;
  const limiteMs = LIBERACAO_HISTORICO_DIAS * 24 * 60 * 60 * 1000;
  return (Date.now() - liberadoEm.getTime()) > limiteMs;
}

/**
 * Tabela de PIMs liberados há mais de LIBERACAO_HISTORICO_DIAS dias, com
 * filtro por número do PIM, paginação de LIBERACAO_HISTORICO_PAGE_SIZE PIMs
 * por página, e um link que abre o PDF original (mesmo arquivo do Google
 * Drive já usado no "Abrir Documento" do modal de detalhe).
 */
function renderLiberacaoHistorico() {
  const tbody = document.getElementById('liberacaoHistoricoTableBody');
  if (!tbody) return;

  const liberados = liberacaoCards.filter(c => c.status === 'Liberados');
  let items = liberados.filter(isLiberacaoHistorico);

  const query = liberacaoHistoricoSearchQuery.trim().toLowerCase();
  if (query) {
    items = items.filter(c => String(c.titulo || '').toLowerCase().includes(query));
  }

  // Mais recentes primeiro
  items = items.slice().sort((a, b) => {
    const da = parseLiberacaoTimestamp(a.aprovadoImediatoEm);
    const db = parseLiberacaoTimestamp(b.aprovadoImediatoEm);
    return (db ? db.getTime() : 0) - (da ? da.getTime() : 0);
  });

  tbody.innerHTML = '';

  if (items.length === 0) {
    const message = query
      ? 'Nenhum PIM encontrado para essa busca'
      : 'Nenhum PIM no histórico ainda';
    tbody.innerHTML = `<tr><td colspan="4" style="text-align: center; color: var(--text-secondary); padding: 2rem;">${message}</td></tr>`;
    renderLiberacaoHistoricoPagination(0);
    return;
  }

  // Garante que a página atual ainda existe (ex.: filtro/exclusão reduziu o
  // total de páginas enquanto o usuário estava numa página mais adiante).
  const totalPages = Math.max(1, Math.ceil(items.length / LIBERACAO_HISTORICO_PAGE_SIZE));
  if (liberacaoHistoricoPage > totalPages) {
    liberacaoHistoricoPage = totalPages;
  }

  const startIndex = (liberacaoHistoricoPage - 1) * LIBERACAO_HISTORICO_PAGE_SIZE;
  const pageItems = items.slice(startIndex, startIndex + LIBERACAO_HISTORICO_PAGE_SIZE);

  pageItems.forEach(card => {
    const tr = document.createElement('tr');

    const pimCell = document.createElement('td');
    if (card.urlArquivo) {
      const link = document.createElement('a');
      link.href = card.urlArquivo;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = card.titulo;
      link.title = 'Abrir/baixar o PDF deste PIM';
      link.style.color = 'var(--color-primary)';
      link.style.fontWeight = '600';
      pimCell.appendChild(link);
    } else {
      pimCell.textContent = card.titulo;
      pimCell.title = 'Sem documento anexado';
    }
    if (pimTeveQuantidadeAlterada(card)) {
      pimCell.style.display = 'flex';
      pimCell.style.alignItems = 'center';
      pimCell.style.gap = '0.4rem';
      pimCell.insertAdjacentHTML('beforeend', pimAlteradoBadgeHtml());
    }
    tr.appendChild(pimCell);

    const setorCell = document.createElement('td');
    setorCell.textContent = card.setor;
    tr.appendChild(setorCell);

    const dataCell = document.createElement('td');
    dataCell.textContent = card.aprovadoImediatoEm || '—';
    tr.appendChild(dataCell);

    tr.appendChild(createLiberacaoRetiradaStatusCell(card));

    tbody.appendChild(tr);
  });

  renderLiberacaoHistoricoPagination(items.length);
}

/**
 * Renderiza os botões de página (1, 2, 3...) abaixo da tabela de Histórico,
 * a partir do total de PIMs já filtrados pela busca (totalItems). Some
 * inteiramente quando cabe tudo numa página só.
 */
function renderLiberacaoHistoricoPagination(totalItems) {
  const container = document.getElementById('liberacaoHistoricoPagination');
  if (!container) return;

  container.innerHTML = '';

  const totalPages = Math.ceil(totalItems / LIBERACAO_HISTORICO_PAGE_SIZE);
  if (totalPages <= 1) return;

  const goToPage = (page) => {
    liberacaoHistoricoPage = page;
    renderLiberacaoHistorico();
  };

  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'pagination-btn pagination-nav';
  prevBtn.textContent = 'Anterior';
  prevBtn.disabled = liberacaoHistoricoPage === 1;
  prevBtn.addEventListener('click', () => goToPage(liberacaoHistoricoPage - 1));
  container.appendChild(prevBtn);

  for (let page = 1; page <= totalPages; page++) {
    const pageBtn = document.createElement('button');
    pageBtn.type = 'button';
    pageBtn.className = 'pagination-btn' + (page === liberacaoHistoricoPage ? ' active' : '');
    pageBtn.textContent = String(page);
    pageBtn.addEventListener('click', () => goToPage(page));
    container.appendChild(pageBtn);
  }

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'pagination-btn pagination-nav';
  nextBtn.textContent = 'Próxima';
  nextBtn.disabled = liberacaoHistoricoPage === totalPages;
  nextBtn.addEventListener('click', () => goToPage(liberacaoHistoricoPage + 1));
  container.appendChild(nextBtn);
}

/**
 * Célula de status da retirada na tabela de Histórico — mesmo par de estados
 * já usado no card do Kanban (ver createLiberacaoCardElement): "Registrado em
 * planilha" (verde) quando já foi lançado, ou "Registrar retirada" (âmbar,
 * clicável) quando ainda não foi. Isso existe porque muitos PIMs vão passar
 * dos 3 dias e cair no histórico sem que ninguém tenha clicado em "Registrar
 * Retirada no Estoque" no card antes disso — sem essa coluna, o único jeito
 * de perceber e registrar seria abrir o card, e ele nem aparece mais aqui.
 */
function createLiberacaoRetiradaStatusCell(card) {
  const td = document.createElement('td');

  if (card.registradoNoEstoqueEm) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-link-success';
    btn.title = 'Ver os itens lançados na aba Registro a partir deste PIM.';
    btn.innerHTML = `
      <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" width="16" height="16">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"></path>
      </svg>
      Registrado em planilha
    `;
    btn.addEventListener('click', () => {
      liberacaoRegistrarRetiradaCardId = card.id;
      openRegistrarRetiradaLiberacaoModal(card);
    });
    td.appendChild(btn);
    return td;
  }

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-link-warning';
  btn.title = 'Este PIM ainda não teve a retirada lançada na aba Registro — clique para registrar agora.';
  btn.innerHTML = `
    <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" width="16" height="16">
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"></path>
    </svg>
    Registrar retirada
  `;
  btn.addEventListener('click', () => {
    liberacaoRegistrarRetiradaCardId = card.id;
    openRegistrarRetiradaLiberacaoModal(card);
  });

  td.appendChild(btn);
  return td;
}

function renderLiberacaoBoard() {
  LIBERACAO_COLUMNS.forEach(status => {
    const container = document.getElementById(`kanbanColumn${status}`);
    const countEl = document.getElementById(`kanbanCount${status}`);
    if (!container) return;

    container.innerHTML = '';
    let cardsInColumn = liberacaoCards.filter(c => c.status === status);
    if (status === 'Liberados') {
      // Os que já passaram do prazo saem do Kanban e vão pro Histórico abaixo.
      cardsInColumn = cardsInColumn.filter(c => !isLiberacaoHistorico(c));
    }
    countEl.textContent = cardsInColumn.length;

    if (cardsInColumn.length === 0) {
      container.innerHTML = `<div class="kanban-column-empty">Nenhum documento aqui</div>`;
      return;
    }

    cardsInColumn.forEach(card => {
      container.appendChild(createLiberacaoCardElement(card));
    });
  });

  renderLiberacaoHistorico();
}

function createLiberacaoCardElement(card) {
  const el = document.createElement('div');
  el.className = 'kanban-card';

  const canDelete = card.status === 'Setor';

  const alterado = pimTeveQuantidadeAlterada(card);

  el.innerHTML = `
    <div class="kanban-card-top-row">
      <span class="kanban-card-sector">${card.setor}</span>
      <div class="kanban-card-top-row-actions">
        ${alterado ? pimAlteradoBadgeHtml() : ''}
        ${canDelete ? `
          <button type="button" class="kanban-card-delete" title="Excluir documento">
            <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path>
            </svg>
          </button>
        ` : ''}
      </div>
    </div>
    <div class="kanban-card-title" title="${card.titulo}">${card.titulo}</div>
    <div class="kanban-card-meta">
      <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"></path>
      </svg>
      <span>${card.nomeArquivo || 'Sem anexo'}</span>
    </div>
    ${card.status === 'Liberados' ? (card.registradoNoEstoqueEm ? `
      <div class="kanban-card-meta">
        <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" style="color: var(--color-success);">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"></path>
        </svg>
        <span style="color: var(--color-success); font-weight: 700;">Registrado em planilha</span>
      </div>
    ` : `
      <div class="kanban-card-meta">
        <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" style="color: var(--color-warning);">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"></path>
        </svg>
        <span style="color: var(--color-warning); font-weight: 700;">Retirada não registrada</span>
      </div>
    `) : ''}
  `;

  if (canDelete) {
    el.querySelector('.kanban-card-delete').addEventListener('click', (e) => {
      e.stopPropagation();
      handleDeleteLiberacaoCard(card.id, card.titulo);
    });
  }

  el.addEventListener('click', () => openLiberacaoCardDetail(card.id));
  return el;
}

async function handleDeleteLiberacaoCard(id, titulo) {
  const confirmed = window.confirm(`Excluir o documento "${titulo}"? Essa ação não pode ser desfeita.`);
  if (!confirmed) return;

  if (!USE_SUPABASE && (!SCRIPT_URL || SCRIPT_URL.trim() === "")) {
    showToast("Configure a SCRIPT_URL para excluir o documento.", "warning");
    return;
  }

  showLoading(true);
  try {
    const resData = await callLiberacaoExcluir({ id });
    if (resData && resData.status === 'success') {
      showToast("Documento excluído.", "success");
      await fetchLiberacaoCards();
    } else {
      throw new Error(resData.message || "Erro ao excluir o documento.");
    }
  } catch (error) {
    console.error("Erro ao excluir card de liberação:", error);
    showToast("Erro ao excluir o documento. Tente novamente.", "error");
  } finally {
    showLoading(false);
  }
}

function openNewLiberacaoCardModal() {
  document.getElementById('newCardSetor').value = '';
  document.getElementById('newCardTitulo').value = '';
  populateSetorRequisitanteOptions(document.getElementById('newCardSetorRequisitante'));
  document.getElementById('newCardSetorRequisitante').value = '';
  document.getElementById('newCardFile').value = '';
  document.getElementById('newCardError').classList.add('hidden');
  document.getElementById('newLiberacaoCardModal').classList.remove('hidden');
}

function closeNewLiberacaoCardModal() {
  document.getElementById('newLiberacaoCardModal').classList.add('hidden');
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(new Error("Não foi possível ler o arquivo."));
    reader.readAsDataURL(file);
  });
}

/**
 * Extrai pares Produto/Quantidade de um PDF de Pedido Interno de Material
 * (PIM) no modelo padrão do SISTOQUE (Marinha do Brasil), lendo o texto com
 * posição (x, y) via PDF.js e agrupando em linhas visuais (mesma altura).
 *
 * Cada item da tabela "ITENS DO PEDIDO" começa com um código (ex.:
 * "PI0000607", ou um código numérico puro de 6 a 10 dígitos como
 * "190018026"), seguido da DESCRIÇÃO do material — que pode quebrar em mais
 * de uma linha visual — e termina com as colunas SITUAÇÃO / QTD SOL. / QTD /
 * INCUMB. (ex.: "CAD 1,00 -- 310"). A quantidade extraída é sempre a coluna
 * QTD SOL. (a quantidade solicitada) — nunca o código de INCUMB. no final da
 * linha, que não é uma quantidade.
 */
async function extractProductQuantityFromPdf(file) {
  try {
    if (!window.pdfjsLib) return [];
    if (!pdfjsLib.GlobalWorkerOptions.workerSrc) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
    }

    const arrayBuffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;

    const rawItems = [];
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      const page = await pdf.getPage(pageNum);
      const textContent = await page.getTextContent();
      textContent.items.forEach(item => {
        const str = (item.str || '').trim();
        if (!str) return;
        rawItems.push({ str, x: item.transform[4], y: item.transform[5] });
      });
    }

    // Agrupa por linha visual (mesma altura Y, com tolerância)
    const lineTolerance = 3;
    const lines = [];
    rawItems
      .sort((a, b) => b.y - a.y || a.x - b.x)
      .forEach(item => {
        let line = lines.find(l => Math.abs(l.y - item.y) <= lineTolerance);
        if (!line) {
          line = { y: item.y, items: [] };
          lines.push(line);
        }
        line.items.push(item);
      });

    const lineTexts = lines.map(line => {
      line.items.sort((a, b) => a.x - b.x);
      return line.items.map(i => i.str).join(' ').replace(/\s+/g, ' ').trim();
    });

    // Início de uma linha de item: código com prefixo de 2-3 letras + dígitos
    // (ex.: "PI0002689", ou "BR3127981" — série usada por itens como
    // DETERGENTE LIQUIDO NEUTRO, que até aqui não era reconhecida e fazia a
    // linha inteira ser descartada na extração) ou um código numérico puro
    // de 6 a 10 dígitos (ex.: "190018026").
    const ROW_START_REGEX = /^(?:[A-Z]{2,3}\d{4,10}|\d{6,10})\s*(.*)$/;
    // Fechamento de uma linha de item: "<descrição> <SITUAÇÃO> <QTD SOL.> <QTD> <INCUMB.>".
    // Captura a descrição (grupo 1) e a quantidade solicitada / QTD SOL. (grupo 2);
    // a SITUAÇÃO (ex.: "CAD"), a QTD já incumbida (ex.: "--") e o código de
    // INCUMB. no final (ex.: "310") são apenas exigidos no formato, não usados.
    const ROW_END_REGEX = /^(.*?)\s+[A-ZÇÃÕÁÉÍÓÚÂÊÔÀ]{2,10}\s+(\d+(?:[.,]\d+)?)\s+\S+\s+\d+\s*$/u;

    // Alguns PIMs trazem, antes do nome do material propriamente dito, uma
    // observação fixa do tipo "NÃO DEVE SER ..." (nota de especificação do
    // SISTOQUE, ex.: "NÃO DEVE SER SIMILAR - DETERGENTE LIQUIDO NEUTRO") que
    // fica na mesma linha visual da descrição e acaba grudada no início dela.
    // Remove esse prefixo pra sobrar só o nome real do produto.
    const NOISE_PRODUCT_PREFIX_REGEX = /^n[ãa]o\s+deve\s+ser\b[^a-zà-ú0-9]*/iu;

    const parsedItems = [];
    let pendingDescription = null;

    const tryCloseRow = () => {
      if (pendingDescription === null) return;
      const endMatch = pendingDescription.match(ROW_END_REGEX);
      if (!endMatch) return;

      const produto = endMatch[1].trim().replace(NOISE_PRODUCT_PREFIX_REGEX, '').trim();
      const qtd = Math.round(parseFloat(endMatch[2].replace(',', '.')));
      if (produto && qtd > 0) {
        parsedItems.push({ produto, qtd });
      }
      pendingDescription = null;
    };

    lineTexts.forEach(lineText => {
      if (!lineText) return;

      const startMatch = lineText.match(ROW_START_REGEX);
      if (startMatch) {
        // Início de um novo item — descarta qualquer item anterior que não
        // tenha fechado corretamente (linha incompleta/inesperada).
        pendingDescription = startMatch[1].trim();
        tryCloseRow();
        return;
      }

      if (pendingDescription !== null) {
        // Continuação da descrição de um item cujo texto quebrou em mais de
        // uma linha visual (ou a própria linha de fechamento, com SITUAÇÃO/
        // QTD SOL./QTD/INCUMB.).
        pendingDescription = pendingDescription ? `${pendingDescription} ${lineText}` : lineText;
        tryCloseRow();
      }
    });

    return parsedItems;
  } catch (error) {
    console.error("Erro ao extrair itens do PDF:", error);
    return [];
  }
}

async function handleCreateLiberacaoCard() {
  const setor = document.getElementById('newCardSetor').value;
  const titulo = document.getElementById('newCardTitulo').value.trim();
  const setorRequisitante = document.getElementById('newCardSetorRequisitante').value;
  const fileInput = document.getElementById('newCardFile');
  const file = fileInput.files[0];
  const errorEl = document.getElementById('newCardError');
  errorEl.classList.add('hidden');

  if (!setor) {
    showToast("Selecione o setor.", "error");
    return;
  }
  if (!titulo) {
    showToast("Informe o título do documento.", "error");
    return;
  }
  if (!setorRequisitante) {
    showToast("Selecione o setor requisitante.", "error");
    return;
  }
  if (!file) {
    showToast("Anexe o documento.", "error");
    return;
  }

  const MAX_FILE_SIZE = 8 * 1024 * 1024; // 8MB
  if (file.size > MAX_FILE_SIZE) {
    errorEl.textContent = "Arquivo muito grande. O limite é 8MB.";
    errorEl.classList.remove('hidden');
    return;
  }

  if (!USE_SUPABASE && (!SCRIPT_URL || SCRIPT_URL.trim() === "")) {
    showToast("Configure a SCRIPT_URL para enviar o documento.", "warning");
    return;
  }

  const confirmBtn = document.getElementById('btnConfirmNewLiberacaoCard');
  setButtonProcessing(confirmBtn, 'Enviando...');
  try {
    // Leitura do arquivo (base64) e extração dos itens do PDF são
    // independentes uma da outra — rodam em paralelo em vez de em série.
    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    const [base64, itens] = await Promise.all([
      readFileAsBase64(file),
      isPdf ? extractProductQuantityFromPdf(file) : Promise.resolve([])
    ]);

    const resData = await callLiberacaoCriar({
      setor,
      titulo,
      setorRequisitante,
      itens,
      arquivo: {
        nome: file.name,
        mimeType: file.type || 'application/octet-stream',
        base64: base64
      }
    });
    if (resData && resData.status === 'success') {
      showToast("Documento enviado para o setor!", "success");
      closeNewLiberacaoCardModal();
      await fetchLiberacaoCards();
    } else {
      throw new Error(resData.message || "Erro desconhecido ao criar o card.");
    }
  } catch (error) {
    console.error("Erro ao criar card de liberação:", error);
    errorEl.textContent = error.message || "Erro ao enviar o documento. Tente novamente.";
    errorEl.classList.remove('hidden');
  } finally {
    clearButtonProcessing(confirmBtn);
  }
}

function openLiberacaoCardDetail(id) {
  const card = liberacaoCards.find(c => c.id === id);
  if (!card) return;

  currentLiberacaoCardId = id;

  document.getElementById('liberacaoDetailTitulo').textContent = card.titulo;
  document.getElementById('liberacaoDetailSetor').textContent = card.setor;
  document.getElementById('liberacaoDetailStatus').textContent = card.status;
  document.getElementById('liberacaoDetailDescricao').textContent = card.setorRequisitante
    ? `Setor Requisitante: ${card.setorRequisitante}`
    : 'Setor Requisitante não informado.';

  const fileLink = document.getElementById('liberacaoDetailFileLink');
  const fileNameEl = document.getElementById('liberacaoDetailFileName');
  if (card.urlArquivo) {
    fileLink.href = card.urlArquivo;
    fileLink.classList.remove('hidden');
    fileNameEl.textContent = card.nomeArquivo || 'Abrir Documento';
  } else {
    fileLink.classList.add('hidden');
  }

  const timeline = document.getElementById('liberacaoDetailTimeline');
  const steps = [
    { label: 'Criado em', value: card.criadoEm },
    { label: 'Transmitido em', value: card.transmitidoEm },
    { label: 'Aprovado (Encarregado) em', value: card.aprovadoEncarregadoEm },
    { label: 'Aprovado (Imediato) em', value: card.aprovadoImediatoEm },
    { label: 'Retirada registrada no Estoque em', value: card.registradoNoEstoqueEm }
  ].filter(s => s.value);

  let timelineHtml = steps.map(s => `
    <div class="liberacao-timeline-item">
      <span class="liberacao-timeline-label">${s.label}</span>
      <span class="liberacao-timeline-value">${s.value}</span>
    </div>
  `).join('');

  if (card.ultimaAcao) {
    timelineHtml += `
      <div class="liberacao-timeline-item">
        <span class="liberacao-timeline-label">Última ação</span>
        <span class="liberacao-timeline-value">${card.ultimaAcao}</span>
      </div>
    `;
  }
  timeline.innerHTML = timelineHtml;

  const passwordSection = document.getElementById('liberacaoDetailPasswordSection');
  const passwordInput = document.getElementById('liberacaoActionPassword');
  const errorEl = document.getElementById('liberacaoDetailError');
  const advanceBtn = document.getElementById('btnLiberacaoAdvance');
  const rejectBtn = document.getElementById('btnLiberacaoReject');
  const registrarRetiradaBtn = document.getElementById('btnLiberacaoRegistrarRetirada');
  const registradoBadge = document.getElementById('liberacaoRegistradoBadge');

  passwordInput.value = '';
  errorEl.classList.add('hidden');
  registrarRetiradaBtn.classList.add('hidden');
  registradoBadge.classList.add('hidden');

  if (card.status === 'Setor') {
    passwordSection.classList.add('hidden');
    advanceBtn.textContent = 'Transmitir';
    advanceBtn.classList.remove('hidden');
    rejectBtn.classList.add('hidden');
  } else if (card.status === 'Encarregado' || card.status === 'Imediato') {
    passwordSection.classList.remove('hidden');
    advanceBtn.textContent = 'Aprovado';
    advanceBtn.classList.remove('hidden');
    rejectBtn.classList.remove('hidden');
  } else {
    passwordSection.classList.add('hidden');
    advanceBtn.classList.add('hidden');
    rejectBtn.classList.add('hidden');

    // "Liberados": ou já foi registrado na planilha (mostra o selo verde),
    // ou ainda não (mostra o botão pra registrar agora) — nunca os dois.
    if (card.status === 'Liberados') {
      if (card.registradoNoEstoqueEm) {
        registradoBadge.classList.remove('hidden');
      } else if (Array.isArray(card.itens) && card.itens.length > 0) {
        registrarRetiradaBtn.classList.remove('hidden');
      }
    }
  }

  renderLiberacaoItemsSection(card);

  document.getElementById('liberacaoCardDetailModal').classList.remove('hidden');
}

function closeLiberacaoCardDetail() {
  document.getElementById('liberacaoCardDetailModal').classList.add('hidden');
  currentLiberacaoCardId = null;
  currentLiberacaoItems = [];
}

/**
 * Mostra a lista de Produto/Quantidade extraída do documento, apenas nas
 * etapas Encarregado (editável) e Imediato/Liberados (somente visualização,
 * mostrando o que o Encarregado alterou ou manteve).
 */
function renderLiberacaoItemsSection(card) {
  const section = document.getElementById('liberacaoItemsSection');
  const addBtn = document.getElementById('btnAddLiberacaoItem');

  if (card.status !== 'Encarregado' && card.status !== 'Imediato' && card.status !== 'Liberados') {
    section.classList.add('hidden');
    currentLiberacaoItems = [];
    return;
  }

  section.classList.remove('hidden');

  const editable = card.status === 'Encarregado';
  addBtn.classList.toggle('hidden', !editable);

  currentLiberacaoItems = (card.itens || []).map(item => ({ produto: item.produto, qtd: item.qtd }));
  renderLiberacaoItemsList(editable);
}

function renderLiberacaoItemsList(editable) {
  const listContainer = document.getElementById('liberacaoItemsList');
  listContainer.innerHTML = '';

  if (currentLiberacaoItems.length === 0) {
    listContainer.innerHTML = `<div class="kanban-column-empty">Nenhum item identificado automaticamente${editable ? ' — adicione manualmente se necessário' : ''}</div>`;
    return;
  }

  currentLiberacaoItems.forEach((item, index) => {
    listContainer.appendChild(createLiberacaoItemRow(item, index, editable));
  });
}

function createLiberacaoItemRow(item, index, editable) {
  const row = document.createElement('div');
  row.className = editable ? 'liberacao-item-row' : 'liberacao-item-row liberacao-item-row--readonly';

  const nameEl = document.createElement('div');
  nameEl.className = 'selected-item-name';
  nameEl.textContent = item.produto;
  nameEl.title = item.produto;
  row.appendChild(nameEl);

  if (editable) {
    const qtyControl = document.createElement('div');
    qtyControl.className = 'quantity-control';

    const btnMinus = document.createElement('button');
    btnMinus.type = 'button';
    btnMinus.className = 'quantity-btn';
    btnMinus.textContent = '−';
    btnMinus.onclick = () => {
      const input = qtyControl.querySelector('input');
      let val = parseInt(input.value, 10) || 1;
      if (val > 1) {
        val--;
        input.value = val;
        currentLiberacaoItems[index].qtd = val;
      }
    };

    const inputQty = document.createElement('input');
    inputQty.type = 'number';
    inputQty.className = 'quantity-input';
    inputQty.value = item.qtd;
    inputQty.min = 1;
    inputQty.onchange = (e) => {
      let val = parseInt(e.target.value, 10);
      if (isNaN(val) || val < 1) val = 1;
      e.target.value = val;
      currentLiberacaoItems[index].qtd = val;
    };

    const btnPlus = document.createElement('button');
    btnPlus.type = 'button';
    btnPlus.className = 'quantity-btn';
    btnPlus.textContent = '+';
    btnPlus.onclick = () => {
      const input = qtyControl.querySelector('input');
      let val = parseInt(input.value, 10) || 1;
      val++;
      input.value = val;
      currentLiberacaoItems[index].qtd = val;
    };

    qtyControl.appendChild(btnMinus);
    qtyControl.appendChild(inputQty);
    qtyControl.appendChild(btnPlus);
    row.appendChild(qtyControl);

    const btnDelete = document.createElement('button');
    btnDelete.type = 'button';
    btnDelete.className = 'selected-item-delete-btn';
    btnDelete.title = 'Remover item';
    btnDelete.innerHTML = `
      <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path>
      </svg>
    `;
    btnDelete.addEventListener('click', () => {
      currentLiberacaoItems.splice(index, 1);
      renderLiberacaoItemsList(true);
    });
    row.appendChild(btnDelete);

  } else {
    const qtyEl = document.createElement('div');
    qtyEl.className = 'liberacao-item-qty-readonly';
    qtyEl.textContent = item.qtd;
    row.appendChild(qtyEl);
  }

  return row;
}

function handleAddLiberacaoItem() {
  const nome = window.prompt('Nome do produto:');
  if (!nome || !nome.trim()) return;

  const qtdStr = window.prompt('Quantidade:', '1');
  const qtd = parseInt(qtdStr, 10);
  if (!qtd || qtd <= 0) {
    showToast("Quantidade inválida.", "error");
    return;
  }

  currentLiberacaoItems.push({ produto: nome.trim(), qtd: qtd });
  renderLiberacaoItemsList(true);
}

/**
 * Mostra um estado "Processando..." dentro do próprio botão (spinner +
 * texto), desabilitando-o. Usado nas ações de Liberação em vez do overlay
 * global de carregamento, que fica escondido atrás do modal do card (o
 * modal tem z-index maior que o overlay) e por isso parecia que nada
 * estava acontecendo ao clicar em Transmitir/Aprovado/Recusar.
 */
function setButtonProcessing(button, label) {
  if (!button || button.dataset.processing === '1') return;
  button.dataset.processing = '1';
  button.dataset.originalLabel = button.textContent;
  button.disabled = true;
  button.innerHTML = `<span class="btn-spinner"></span>${label}`;
}

function clearButtonProcessing(button) {
  if (!button || button.dataset.processing !== '1') return;
  button.textContent = button.dataset.originalLabel || button.textContent;
  button.disabled = false;
  delete button.dataset.processing;
  delete button.dataset.originalLabel;
}

async function handleLiberacaoAdvance() {
  const card = liberacaoCards.find(c => c.id === currentLiberacaoCardId);
  if (!card) return;

  const errorEl = document.getElementById('liberacaoDetailError');
  errorEl.classList.add('hidden');

  let senha = '';
  if (card.status === 'Encarregado' || card.status === 'Imediato') {
    senha = document.getElementById('liberacaoActionPassword').value;
    if (!senha) {
      errorEl.textContent = 'Informe a senha de aprovação.';
      errorEl.classList.remove('hidden');
      return;
    }
  }

  const advanceBtn = document.getElementById('btnLiberacaoAdvance');
  const rejectBtn = document.getElementById('btnLiberacaoReject');
  setButtonProcessing(advanceBtn, 'Processando...');
  rejectBtn.disabled = true;

  try {
    const resData = await callLiberacaoAvancar({ id: card.id, senha, itens: currentLiberacaoItems });
    if (resData && resData.status === 'success') {
      showToast("Documento avançou para a próxima etapa!", "success");
      closeLiberacaoCardDetail();
      await fetchLiberacaoCards();
    } else {
      throw new Error(resData.message || "Erro ao avançar o documento.");
    }
  } catch (error) {
    console.error("Erro ao avançar card de liberação:", error);
    errorEl.textContent = error.message || "Senha incorreta ou erro ao processar.";
    errorEl.classList.remove('hidden');
  } finally {
    clearButtonProcessing(advanceBtn);
    rejectBtn.disabled = false;
  }
}

/**
 * Clicado no modal de detalhe do card ("Registrar Retirada no Estoque") —
 * é o ÚNICO jeito de lançar os itens de um PIM "Liberados" na aba Registro
 * (não existe lançamento automático). Em vez de lançar direto, abre um
 * modal pedindo Setor/Categoria/Tempo — mesmos dados coletados na aba
 * Retirada — que só são gravados depois de confirmados.
 */
function handleRegistrarRetiradaDeLiberacao() {
  const card = liberacaoCards.find(c => c.id === currentLiberacaoCardId);
  if (!card) return;

  liberacaoRegistrarRetiradaCardId = card.id;
  closeLiberacaoCardDetail();
  openRegistrarRetiradaLiberacaoModal(card);
}

/**
 * Preenche um <select> de Setor Requisitante com os mesmos setores já
 * usados na aba Retirada (extraídos do histórico em rawData) — em vez de
 * uma lista fixa, pra sempre bater com o que já existe na planilha.
 * Compartilhada pelo modal de "Registrar Retirada no Estoque" (Liberação) e
 * pelo modal de "Novo Documento para Liberação".
 */
function populateSetorRequisitanteOptions(selectEl) {
  selectEl.innerHTML = '<option value="">Selecione o setor...</option>';

  // "Almoxarifado" sempre aparece, mesmo que ainda não tenha nenhuma
  // retirada registrada com esse setor — ele também retira material pra
  // sua própria rotina de limpeza, não é só quem já apareceu no histórico.
  const uniqueSectors = [...new Set([...rawData.map(item => item.setor), 'Almoxarifado'])].filter(Boolean).sort();
  uniqueSectors.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s;
    opt.textContent = s;
    selectEl.appendChild(opt);
  });
}

function populateRegistrarRetiradaSetorOptions() {
  populateSetorRequisitanteOptions(document.getElementById('registrarRetiradaSetor'));
}

/**
 * Mostra, em forma de lista (mesmo componente somente-leitura do modal de
 * detalhe do card — ver createLiberacaoItemRow), os itens (produto/
 * quantidade) do PIM sendo registrado ou já registrado. Existe pra dar uma
 * ideia do que foi (ou será) retirado do Estoque antes de confirmar — ou
 * simplesmente pra consultar depois, num PIM já registrado.
 */
function renderRegistrarRetiradaItemsList(itens) {
  const container = document.getElementById('registrarRetiradaItemsList');
  container.innerHTML = '';

  const items = Array.isArray(itens) ? itens : [];
  if (items.length === 0) {
    container.innerHTML = `<div class="kanban-column-empty">Nenhum item identificado neste PIM</div>`;
    return;
  }

  items.forEach((item, index) => {
    container.appendChild(createLiberacaoItemRow(item, index, false));
  });
}

/**
 * Abre o modal de registro de retirada de um PIM liberado. Funciona em dois
 * modos, dependendo se o PIM já teve a retirada registrada (card.registradoNoEstoqueEm):
 *   - Ainda não registrado: mostra o formulário de Setor/Categoria/Tempo,
 *     junto com a lista de itens que serão lançados (pra dar uma ideia do
 *     que vai ser retirado do Estoque antes de confirmar).
 *   - Já registrado: modo somente-leitura — some o formulário, e mostra só a
 *     lista de itens já lançados e a data do registro. Usado quando se
 *     clica no badge "Registrado em planilha" na tabela de Histórico, pra
 *     consultar o que já foi retirado.
 */
function openRegistrarRetiradaLiberacaoModal(card) {
  const isReadOnly = !!card.registradoNoEstoqueEm;

  document.getElementById('registrarRetiradaLiberacaoTitulo').textContent = card.titulo;
  renderRegistrarRetiradaItemsList(card.itens);

  document.getElementById('registrarRetiradaLiberacaoSubtitlePrefix').textContent = isReadOnly
    ? 'Itens já lançados na aba Registro a partir do PIM'
    : 'Informe os dados abaixo para lançar os itens do PIM';
  document.getElementById('registrarRetiradaLiberacaoSubtitleSuffix').textContent = isReadOnly
    ? `como uma retirada na aba Registro — registrada em ${card.registradoNoEstoqueEm}.`
    : 'como uma retirada na aba Registro.';

  document.getElementById('registrarRetiradaFormFields').classList.toggle('hidden', isReadOnly);
  document.getElementById('btnConfirmRegistrarRetiradaLiberacao').classList.toggle('hidden', isReadOnly);
  document.getElementById('btnCancelRegistrarRetiradaLiberacao').textContent = isReadOnly ? 'Fechar' : 'Cancelar';

  populateRegistrarRetiradaSetorOptions();
  document.getElementById('registrarRetiradaSetor').value = '';
  document.getElementById('registrarRetiradaCategoria').value = '';
  document.getElementById('registrarRetiradaTempo').value = '';
  document.getElementById('registrarRetiradaSenha').value = '';
  document.getElementById('registrarRetiradaError').classList.add('hidden');
  document.getElementById('registrarRetiradaLiberacaoModal').classList.remove('hidden');

  // A aba Liberação não carrega stockData sozinha (só Retirada/Estoque/etc.
  // fazem isso ao abrir) — sem isso, handleConfirmRegistrarRetiradaLiberacao
  // não acharia NENHUM candidato pra resolver itens sem nome exato. Dispara
  // aqui (ao abrir o modal) pra já estar pronto quando o usuário confirmar.
  if (!isReadOnly) {
    stockLevelsFetchPromise = fetchStockLevels();
  }
}

function closeRegistrarRetiradaLiberacaoModal() {
  document.getElementById('registrarRetiradaLiberacaoModal').classList.add('hidden');
  liberacaoRegistrarRetiradaCardId = null;
}

/**
 * Confirma o modal de Setor/Categoria/Tempo e só ENTÃO lança o PIM como
 * retirada na aba Registro (POST liberacao_registrar_retirada).
 */
async function handleConfirmRegistrarRetiradaLiberacao() {
  const card = liberacaoCards.find(c => c.id === liberacaoRegistrarRetiradaCardId);
  if (!card) return;

  const errorEl = document.getElementById('registrarRetiradaError');
  errorEl.classList.add('hidden');

  const setor = document.getElementById('registrarRetiradaSetor').value;
  const categoria = document.getElementById('registrarRetiradaCategoria').value;
  const tempoStr = document.getElementById('registrarRetiradaTempo').value.trim();
  const senha = document.getElementById('registrarRetiradaSenha').value;

  if (!setor) {
    errorEl.textContent = 'Selecione o setor.';
    errorEl.classList.remove('hidden');
    return;
  }
  if (!categoria) {
    errorEl.textContent = 'Selecione a categoria dos itens.';
    errorEl.classList.remove('hidden');
    return;
  }
  if (!senha) {
    errorEl.textContent = 'Informe a senha da Diretoria.';
    errorEl.classList.remove('hidden');
    return;
  }

  const dadosRetirada = { card, setor, categoria, tempoStr, senha };

  // Garante que stockData (carregado ao abrir o modal, ver
  // openRegistrarRetiradaLiberacaoModal) já chegou antes de resolver os
  // itens — sem isso, todo item pareceria "sem correspondência" e a lista
  // de candidatos apareceria vazia.
  const confirmBtnAguardando = document.getElementById('btnConfirmRegistrarRetiradaLiberacao');
  if (stockLevelsFetchPromise) {
    setButtonProcessing(confirmBtnAguardando, 'Carregando estoque...');
    await stockLevelsFetchPromise;
    clearButtonProcessing(confirmBtnAguardando);
  }

  // Itens do PIM sem nome EXATO na aba Estoque (mesma regra que a RPC já
  // aplica) — pergunta pro usuário a qual produto da categoria escolhida
  // cada um corresponde, em vez de só avisar depois que a retirada já foi
  // lançada sem baixa de estoque pra eles.
  const itensValidos = (card.itens || []).filter(it => (it.produto || '').trim() !== '' && Number(it.qtd) > 0);
  const candidatosCategoria = stockData.filter(s => getCategoryForProduct(s.produto).toLowerCase() === categoria.toLowerCase());

  const pendentesPorChave = new Map();
  itensValidos.forEach(it => {
    const produtoOriginal = it.produto.trim();
    const chave = produtoOriginal.toLowerCase();
    if (pendentesPorChave.has(chave)) return;

    // "Papel higiênico" é ambíguo de propósito (pode ser Folha Dupla, vendido
    // por rolo, ou o pacote com 4 rolos) — pergunta SEMPRE qual dos dois,
    // mesmo quando o texto do PIM já bate exato com um produto do Estoque,
    // pra nunca descontar do item errado por engano.
    if (ehPapelHigienico(produtoOriginal)) {
      pendentesPorChave.set(chave, { produtoOriginal, papelHigienico: true });
      return;
    }

    const temMatchExato = stockData.some(s => s.produto.toLowerCase() === chave);
    if (temMatchExato) return;
    pendentesPorChave.set(chave, {
      produtoOriginal,
      sugestao: encontrarMelhorItemEstoque(produtoOriginal, candidatosCategoria)
    });
  });
  const pendentes = [...pendentesPorChave.values()];

  if (pendentes.length > 0) {
    abrirResolverItensRetiradaModal(pendentes, candidatosCategoria, dadosRetirada);
    return;
  }

  await finalizarRegistrarRetiradaLiberacao(dadosRetirada, {});
}

/**
 * Última etapa de "Registrar Retirada": confirmação + chamada da RPC. Vira
 * uma função separada porque pode ser disparada direto por
 * handleConfirmRegistrarRetiradaLiberacao (quando todo item bate exato com
 * a aba Estoque) ou só depois, por handleConfirmarResolverItensRetirada
 * (quando o usuário precisou resolver manualmente algum item primeiro).
 */
async function finalizarRegistrarRetiradaLiberacao({ card, setor, categoria, tempoStr, senha }, correspondencias) {
  const errorEl = document.getElementById('registrarRetiradaError');

  const confirmed = window.confirm(
    `Lançar os itens do PIM "${card.titulo}" como uma retirada na aba Registro (descontando do Estoque)? Essa ação não pode ser desfeita.`
  );
  if (!confirmed) return;

  const confirmBtn = document.getElementById('btnConfirmRegistrarRetiradaLiberacao');
  setButtonProcessing(confirmBtn, 'Registrando...');

  try {
    const resData = await callLiberacaoRegistrarRetirada({
      id: card.id,
      setor,
      categoria,
      tempoRetiradaMinutos: tempoStr === '' ? '' : (parseInt(tempoStr, 10) || 0),
      senha,
      correspondencias
    });
    if (resData && resData.status === 'success') {
      showToast(resData.aviso ? `Retirada registrada, mas: ${resData.aviso}` : "Retirada registrada na aba Registro!", resData.aviso ? "warning" : "success");
      closeRegistrarRetiradaLiberacaoModal();
      await fetchLiberacaoCards();
    } else {
      throw new Error(resData.message || "Erro ao registrar a retirada.");
    }
  } catch (error) {
    console.error("Erro ao registrar retirada de liberação:", error);
    errorEl.textContent = error.message || "Erro ao registrar a retirada. Tente novamente.";
    errorEl.classList.remove('hidden');
    document.getElementById('registrarRetiradaSenha').value = '';
  } finally {
    clearButtonProcessing(confirmBtn);
  }
}

// --- RESOLUÇÃO MANUAL DE ITENS SEM CORRESPONDÊNCIA EXATA NO ESTOQUE ---

let resolverItensRetiradaDados = null;

// "Papel higiênico" é vendido em duas unidades bem diferentes (rolo avulso
// ou pacote com 4 rolos) e o nome no PIM quase nunca deixa claro qual —
// descontar do item errado por engano é um erro real de estoque (ver pedido
// do usuário). Em vez do <select> genérico de categoria, essas duas linhas
// abaixo mapeiam direto a pergunta "rolo ou pacote?" pro nome exato correto.
const PAPEL_HIGIENICO_PRODUTO_ROLO = 'PAPEL HIGIÊNICO FOLHA DUPLA';
const PAPEL_HIGIENICO_PRODUTO_PACOTE = 'PAPEL HIGIÊNICO (PACOTE C/ 04 ROLOS)';

function ehPapelHigienico(produto) {
  const tokens = new Set(normalizarTextoBusca(produto));
  return tokens.has('PAPEL') && (tokens.has('HIGIENICO') || tokens.has('HIGIENE'));
}

/**
 * Lista, pra cada item do PIM sem nome exato na aba Estoque, um <select>
 * com os produtos da categoria escolhida — pré-selecionado na sugestão do
 * mesmo matcher de texto usado no Mapeamento CATMAT
 * (encontrarMelhorItemEstoque, app.js), quando ele achar alguma. A escolha
 * final é sempre do usuário: a opção "Não descontar..." fica disponível
 * pra quem preferir manter o comportamento de hoje pra aquele item.
 *
 * Itens de papel higiênico (pendente.papelHigienico) são um caso especial:
 * em vez do <select> genérico, mostram a pergunta fixa "rolo ou pacote?"
 * com só essas duas opções, pra nunca descontar do item errado.
 */
function abrirResolverItensRetiradaModal(pendentes, candidatos, dadosRetirada) {
  resolverItensRetiradaDados = dadosRetirada;

  const lista = document.getElementById('resolverItensRetiradaLista');
  lista.innerHTML = '';

  pendentes.forEach(pendente => {
    const row = document.createElement('div');
    row.className = 'resolver-item-row';

    const nomeEl = document.createElement('div');
    nomeEl.className = 'resolver-item-nome';
    nomeEl.textContent = pendente.produtoOriginal;
    row.appendChild(nomeEl);

    const select = document.createElement('select');
    select.dataset.produtoOriginal = pendente.produtoOriginal;

    const optNaoDescontar = document.createElement('option');
    optNaoDescontar.value = '';

    if (pendente.papelHigienico) {
      const perguntaEl = document.createElement('div');
      perguntaEl.className = 'resolver-item-pergunta';
      perguntaEl.textContent = 'A quantidade a ser retirada se trata de unidade(s) de rolo ou pacote?';
      row.appendChild(perguntaEl);

      optNaoDescontar.textContent = 'Selecione...';
      select.appendChild(optNaoDescontar);

      const optRolo = document.createElement('option');
      optRolo.value = PAPEL_HIGIENICO_PRODUTO_ROLO;
      const estoqueRolo = stockData.find(s => s.produto === PAPEL_HIGIENICO_PRODUTO_ROLO);
      optRolo.textContent = `Rolo — ${PAPEL_HIGIENICO_PRODUTO_ROLO}${estoqueRolo ? ` (saldo atual: ${formatDataLabelValue(estoqueRolo.total)})` : ''}`;
      select.appendChild(optRolo);

      const optPacote = document.createElement('option');
      optPacote.value = PAPEL_HIGIENICO_PRODUTO_PACOTE;
      const estoquePacote = stockData.find(s => s.produto === PAPEL_HIGIENICO_PRODUTO_PACOTE);
      optPacote.textContent = `Pacote — ${PAPEL_HIGIENICO_PRODUTO_PACOTE}${estoquePacote ? ` (saldo atual: ${formatDataLabelValue(estoquePacote.total)})` : ''}`;
      select.appendChild(optPacote);

      select.value = '';
      row.appendChild(select);
      lista.appendChild(row);
      return;
    }

    const perguntaEl = document.createElement('div');
    perguntaEl.className = 'resolver-item-pergunta';
    perguntaEl.textContent = 'Esse item não bate com nenhum nome exato cadastrado na categoria escolhida. Selecione a qual produto do Estoque ele corresponde, ou deixe como "Não descontar".';
    row.appendChild(perguntaEl);

    optNaoDescontar.textContent = 'Não descontar do estoque (manter como está hoje)';
    select.appendChild(optNaoDescontar);

    candidatos.forEach(c => {
      const opt = document.createElement('option');
      opt.value = c.produto;
      opt.textContent = `${c.produto} (saldo atual: ${formatDataLabelValue(c.total)})`;
      select.appendChild(opt);
    });

    select.value = pendente.sugestao ? pendente.sugestao.produto : '';
    row.appendChild(select);
    lista.appendChild(row);
  });

  document.getElementById('resolverItensRetiradaModal').classList.remove('hidden');
}

function fecharResolverItensRetiradaModal() {
  document.getElementById('resolverItensRetiradaModal').classList.add('hidden');
  resolverItensRetiradaDados = null;
}

function handleConfirmarResolverItensRetirada() {
  const correspondencias = {};
  document.querySelectorAll('#resolverItensRetiradaLista select').forEach(select => {
    if (select.value) correspondencias[select.dataset.produtoOriginal] = select.value;
  });

  const dados = resolverItensRetiradaDados;
  fecharResolverItensRetiradaModal();
  finalizarRegistrarRetiradaLiberacao(dados, correspondencias);
}

async function handleLiberacaoReject() {
  const card = liberacaoCards.find(c => c.id === currentLiberacaoCardId);
  if (!card) return;

  const advanceBtn = document.getElementById('btnLiberacaoAdvance');
  const rejectBtn = document.getElementById('btnLiberacaoReject');
  setButtonProcessing(rejectBtn, 'Processando...');
  advanceBtn.disabled = true;

  try {
    const resData = await callLiberacaoRecusar({ id: card.id });
    if (resData && resData.status === 'success') {
      showToast("Documento recusado e devolvido para a etapa anterior.", "warning");
      closeLiberacaoCardDetail();
      await fetchLiberacaoCards();
    } else {
      throw new Error(resData.message || "Erro ao recusar o documento.");
    }
  } catch (error) {
    console.error("Erro ao recusar card de liberação:", error);
    showToast("Erro ao recusar o documento. Tente novamente.", "error");
  } finally {
    clearButtonProcessing(rejectBtn);
    advanceBtn.disabled = false;
  }
}

// --- UTILS DE ELEMENTOS DA UI ---

function showLoading(show) {
  const overlay = document.getElementById('loadingOverlay');
  const btn = document.getElementById('btnRefresh');

  if (show) {
    overlay.classList.remove('hidden');
    if (btn) btn.classList.add('loading');
    if (btn) btn.disabled = true;
  } else {
    overlay.classList.add('hidden');
    if (btn) btn.classList.remove('loading');
    if (btn) btn.disabled = false;
  }
}

function showError(message) {
  const banner = document.getElementById('errorBanner');
  const msgEl = document.getElementById('errorMessage');
  if (msgEl) msgEl.textContent = message;
  if (banner) banner.style.display = 'flex';
}

function hideError() {
  const banner = document.getElementById('errorBanner');
  if (banner) banner.style.display = 'none';
}

function updateLastUpdatedTime() {
  const now = new Date();
  const timeStr = now.toLocaleTimeString('pt-BR');
  const lastUpdateContainer = document.getElementById('lastUpdateContainer');
  if (lastUpdateContainer) lastUpdateContainer.textContent = `Última atualização: ${timeStr}`;
}

function showToast(message, type = "success") {
  const toast = document.getElementById('toastNotification');
  const icon = document.getElementById('toastIcon');
  const text = document.getElementById('toastText');

  text.textContent = message;
  toast.className = `toast toast-${type} show`;

  if (type === 'success') {
    icon.innerHTML = `
      <svg style="width:20px;height:20px;color:#10b981" fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"></path>
      </svg>
    `;
  } else if (type === 'warning') {
    icon.innerHTML = `
      <svg style="width:20px;height:20px;color:#f59e0b" fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"></path>
      </svg>
    `;
  } else {
    icon.innerHTML = `
      <svg style="width:20px;height:20px;color:#ef4444" fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z"></path>
      </svg>
    `;
  }

  // Remove o toast após 4 segundos
  setTimeout(() => {
    toast.classList.remove('show');
  }, 4000);
}

// --- CONFIGURAÇÃO DE LISTENERS ---

function initEventListeners() {
  // Listeners do menu lateral
  document.getElementById('menuDashboard').addEventListener('click', () => switchTab('dashboard'));
  document.getElementById('menuRetirada').addEventListener('click', () => switchTab('retirada'));
  document.getElementById('menuEntrada').addEventListener('click', () => switchTab('entrada'));
  document.getElementById('menuEstoque').addEventListener('click', () => switchTab('estoque'));
  document.getElementById('menuLiberacao').addEventListener('click', () => switchTab('liberacao'));
  document.getElementById('menuPontoPedido').addEventListener('click', () => switchTab('pontopedido'));
  document.getElementById('menuCatmatMapeamento').addEventListener('click', () => switchTab('catmatmapeamento'));
  document.getElementById('menuRelatorios').addEventListener('click', () => switchTab('relatorios'));
  document.getElementById('relatorioFilterDateStart').addEventListener('change', applyRelatorioFilters);
  document.getElementById('relatorioFilterDateEnd').addEventListener('change', applyRelatorioFilters);
  document.getElementById('relatorioFilterMonth').addEventListener('change', applyRelatorioFilters);
  document.getElementById('relatorioFilterSector').addEventListener('change', applyRelatorioFilters);
  document.getElementById('relatorioFilterCategory').addEventListener('change', applyRelatorioFilters);
  document.getElementById('btnExportRelatorioPDF').addEventListener('click', exportRelatorioPDF);
  document.getElementById('btnExportRelatorioXlsx').addEventListener('click', exportRelatorioXlsx);

  // Botão de Sair: revoga o acesso liberado neste navegador e volta para a tela de senha
  document.getElementById('btnLogout').addEventListener('click', handleLogout);

  // Listener do botão de Atualizar
  const btnRefresh = document.getElementById('btnRefresh');
  if (btnRefresh) {
    btnRefresh.addEventListener('click', fetchDashboardData);
  }

  // Listener do botão de Limpar Cache Local
  const btnClearLocalCache = document.getElementById('btnClearLocalCache');
  if (btnClearLocalCache) {
    btnClearLocalCache.addEventListener('click', () => {
      localStorage.removeItem(LOCAL_STORAGE_KEY);
      showToast("Cache local limpo! Recarregando os dados da planilha...", "success");
      fetchDashboardData();
    });
  }

  // Listeners dos filtros
  document.getElementById('filterDateStart').addEventListener('change', applyFilters);
  document.getElementById('filterDateEnd').addEventListener('change', applyFilters);
  document.getElementById('filterMonth').addEventListener('change', applyFilters);
  document.getElementById('filterSector').addEventListener('change', applyFilters);
  document.getElementById('filterCategory').addEventListener('change', applyFilters);

  // Listener do filtro de Consumo Limite por Setor
  document.getElementById('consumoLimiteSetorFilter').addEventListener('change', renderConsumoLimiteSetor);
  document.getElementById('btnExportConsumoLimitePDF').addEventListener('click', exportConsumoLimiteSetorPDF);
}

// --- TELA DE ACESSO (SENHA) ---

const ACCESS_GATE_PASSWORD = "diretoria321"; // acesso completo (admin)
const ACCESS_GATE_VISITOR_PASSWORD = "visitante321"; // acesso restrito (visitante)
const ACCESS_GATE_GRANTED_KEY = "almoxarifado_access_granted";
const ACCESS_GATE_ROLE_KEY = "almoxarifado_access_role";

function initAccessGate() {
  const gate = document.getElementById('accessGateScreen');
  const card = gate.querySelector('.access-gate-card');
  const passwordInput = document.getElementById('accessGatePassword');
  const errorMsg = document.getElementById('accessGateError');
  const submitBtn = document.getElementById('btnAccessGateSubmit');
  const toggleBtn = document.getElementById('btnToggleAccessGatePassword');

  // Se o acesso já foi liberado antes neste navegador, pula direto para o app.
  if (localStorage.getItem(ACCESS_GATE_GRANTED_KEY) === '1') {
    currentUserRole = localStorage.getItem(ACCESS_GATE_ROLE_KEY) || 'admin';
    gate.remove();
    initApp();
    return;
  }

  function attemptAccess() {
    const typedPassword = passwordInput.value;
    let role = null;
    if (typedPassword === ACCESS_GATE_PASSWORD) {
      role = 'admin';
    } else if (typedPassword === ACCESS_GATE_VISITOR_PASSWORD) {
      role = 'visitante';
    }

    if (role) {
      errorMsg.classList.add('hidden');
      currentUserRole = role;
      localStorage.setItem(ACCESS_GATE_GRANTED_KEY, '1');
      localStorage.setItem(ACCESS_GATE_ROLE_KEY, role);
      gate.classList.add('access-gate-unlocked');
      setTimeout(() => gate.remove(), 400);
      initApp();
    } else {
      errorMsg.classList.remove('hidden');
      passwordInput.value = '';
      passwordInput.focus();
      card.classList.remove('shake');
      // Força o reinício da animação mesmo se disparada duas vezes seguidas
      void card.offsetWidth;
      card.classList.add('shake');
    }
  }

  submitBtn.addEventListener('click', attemptAccess);

  passwordInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      attemptAccess();
    }
  });

  toggleBtn.addEventListener('click', () => {
    passwordInput.type = passwordInput.type === 'password' ? 'text' : 'password';
    passwordInput.focus();
  });

  passwordInput.focus();
}

/**
 * Aplica as restrições de visualização do papel "visitante": some com as
 * abas de Retirada, Entrada e Ponto de Pedido no menu lateral, esconde o
 * painel de Consumo Limite por Setor no Dashboard, e troca o cabeçalho da
 * coluna de quantidade na Consulta de Estoque (a própria renderEstoqueTable
 * troca o valor de cada linha por um status Disponível/Esgotado).
 */
function applyRoleRestrictions() {
  const isVisitor = currentUserRole === 'visitante';

  document.getElementById('menuRetirada').closest('li').classList.toggle('hidden', isVisitor);
  document.getElementById('menuEntrada').closest('li').classList.toggle('hidden', isVisitor);
  document.getElementById('menuPontoPedido').closest('li').classList.toggle('hidden', isVisitor);
  document.getElementById('menuCatmatMapeamento').closest('li').classList.toggle('hidden', isVisitor);
  document.getElementById('menuRelatorios').closest('li').classList.toggle('hidden', isVisitor);

  const consumoSection = document.getElementById('consumoLimiteSetorSection');
  if (consumoSection) {
    consumoSection.classList.toggle('hidden', isVisitor);
  }

  const qtyHeader = document.getElementById('estoqueQuantityHeader');
  if (qtyHeader) {
    qtyHeader.textContent = isVisitor ? 'Status' : 'Quantidade em Estoque';
  }
}

/**
 * Revoga o acesso liberado neste navegador (remove a flag e o papel salvos)
 * e recarrega a página, o que faz initAccessGate() mostrar a tela de senha
 * novamente do zero.
 */
function handleLogout() {
  localStorage.removeItem(ACCESS_GATE_GRANTED_KEY);
  localStorage.removeItem(ACCESS_GATE_ROLE_KEY);
  window.location.reload();
}

// --- INICIALIZAÇÃO ---

function initApp() {
  applyRoleRestrictions();
  initEventListeners();
  initializeWithdrawalModule();
  initializeEntradaModule();
  initializeEstoqueModule();
  initializeLiberacaoModule();
  initializePontoPedidoModule();
  initializeCatmatMapeamentoModule();
  initSidebarToggle();
  fetchDashboardData();
  carregarAlertaPontoPedidoDashboard();
}

document.addEventListener('DOMContentLoaded', () => {
  initAccessGate();
});
