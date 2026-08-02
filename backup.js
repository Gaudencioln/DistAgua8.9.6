// ============================================================
// backup.js — AutoBackup Inteligente v4.8
// Módulo independente de segurança de dados
// Carregado ANTES do app.js
// Comentários em português |// Marcado com // === v4.8 ALTERAÇÃO ===/ ============================================================

// === v4.7 ALTERAÇÃO ===
(function () {
  'use strict';

  // ─────────────────────────────────────────────
  // CONSTANTES DE CONFIGURAÇÃO
  // ─────────────────────────────────────────────

  /** Nome do banco IndexedDB compartilhado com o app principal */
  const DB_NAME = 'aguaLirios_clientes_db';

  /** Versão do banco — v4.9.1 CORREÇÃO: atualizado para 3 para incluir store fechamentos */
  const DB_VERSION = 3;

  /** Máximo de dias de backup diário a manter (rotação automática) */
  const MAX_DIAS_BACKUP = 10;

  /** Máximo de snapshots críticos a manter na store backup_snapshots */
  const MAX_SNAPSHOTS = 50;

  /** Horários (horas) para snapshots automáticos ao longo do dia */
  const HORARIOS_AUTO = [9, 12, 15, 18];

  /** Referência ao banco IndexedDB após abertura */
  let backupDb = null;

  /** Flag para evitar múltiplos backups simultâneos */
  let _backupEmAndamento = false;

  // ─────────────────────────────────────────────
  // ABERTURA / UPGRADE DO BANCO
  // ─────────────────────────────────────────────

  /**
   * Abre o banco IndexedDB compartilhado e adiciona as stores de backup
   * sem remover as stores existentes (clientes, vales_pendentes).
   * @returns {Promise<IDBDatabase>}
   */
  function abrirBancoBackup() {
    return new Promise((resolve, reject) => {
      // Solicita abertura na versão 2 para acionar onupgradeneeded
      const req = indexedDB.open(DB_NAME, DB_VERSION);

      req.onupgradeneeded = (event) => {
        const db = event.target.result;

        // Preserva stores existentes — cria apenas as novas
        if (!db.objectStoreNames.contains('clientes')) {
          db.createObjectStore('clientes', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('vales_pendentes')) {
          db.createObjectStore('vales_pendentes', { keyPath: 'id' });
        }

        // === v4.7 ALTERAÇÃO === Nova store: snapshots críticos e automáticos
        if (!db.objectStoreNames.contains('backup_snapshots')) {
          const snapStore = db.createObjectStore('backup_snapshots', { keyPath: 'id' });
          snapStore.createIndex('por_data', 'ts', { unique: false });
        }

        // === v4.7 ALTERAÇÃO === Nova store: backup completo diário
        if (!db.objectStoreNames.contains('backup_diarios')) {
          const diariosStore = db.createObjectStore('backup_diarios', { keyPath: 'id' });
          diariosStore.createIndex('por_data', 'data', { unique: false });
        }

        // === v4.9.1 CORREÇÃO === Nova store: fechamentos diários (sincronizado com app.js v3)
        if (!db.objectStoreNames.contains('fechamentos')) {
          const fStore = db.createObjectStore('fechamentos', { keyPath: 'id' });
          fStore.createIndex('por_data', 'data', { unique: true });
        }
      };

      req.onsuccess = (event) => {
        backupDb = event.target.result;
        resolve(backupDb);
      };

      req.onerror = () => reject(req.error);
    });
  }

  // ─────────────────────────────────────────────
  // HELPERS INTERNOS
  // ─────────────────────────────────────────────

  /**
   * Retorna a data atual no formato YYYY-MM-DD
   * @returns {string}
   */
  function dataHoje() {
    return new Date().toISOString().slice(0, 10);
  }

  /**
   * Retorna a hora atual no formato HH-MM
   * @returns {string}
   */
  function horaAgora() {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}-${mm}`;
  }

  /**
   * Coleta todos os dados do localStorage de forma segura
   * @returns {Object}
   */
  function coletarLocalStorage() {
    const keys = [
      'aguaLirios_produtos',
      'aguaLirios_movs',
      'aguaLirios_custos',
      'aguaLirios_telegram_config',
      'aguaLirios_telegram_queue'
    ];
    const dados = {};
    keys.forEach((k) => {
      try {
        const raw = localStorage.getItem(k);
        dados[k] = raw ? JSON.parse(raw) : null;
      } catch (e) {
        dados[k] = null;
      }
    });
    return dados;
  }

  /**
   * Coleta todos os registros de uma store do IndexedDB
   * @param {string} storeName
   * @returns {Promise<Array>}
   */
  function idbGetAllBackup(storeName) {
    return new Promise((resolve) => {
      if (!backupDb || !backupDb.objectStoreNames.contains(storeName)) {
        resolve([]);
        return;
      }
      try {
        const tx = backupDb.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      } catch (e) {
        resolve([]);
      }
    });
  }

  /**
   * Insere ou atualiza um registro em uma store do IndexedDB
   * @param {string} storeName
   * @param {Object} value
   * @returns {Promise<void>}
   */
  function idbPutBackup(storeName, value) {
    return new Promise((resolve, reject) => {
      if (!backupDb) { resolve(); return; }
      try {
        const tx = backupDb.transaction(storeName, 'readwrite');
        const req = tx.objectStore(storeName).put(value);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      } catch (e) {
        reject(e);
      }
    });
  }

  /**
   * Exclui um registro de uma store pelo id
   * @param {string} storeName
   * @param {string} id
   * @returns {Promise<void>}
   */
  function idbDeleteBackup(storeName, id) {
    return new Promise((resolve) => {
      if (!backupDb) { resolve(); return; }
      try {
        const tx = backupDb.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (e) {
        resolve();
      }
    });
  }

  /**
   * Coleta snapshot leve dos dados principais (localStorage + IDB clientes/vales)
   * Operação assíncrona e não bloqueante
   * @returns {Promise<Object>}
   */
  async function coletarSnapshotCompleto() {
    const ls = coletarLocalStorage();
    const clientes = await idbGetAllBackup('clientes');
    const vales = await idbGetAllBackup('vales_pendentes');
    return {
      versao: 'v4.8',
      ts: new Date().toISOString(),
      localStorage: ls,
      clientes,
      vales_pendentes: vales
    };
  }

  // ─────────────────────────────────────────────
  // FUNÇÕES PÚBLICAS OBRIGATÓRIAS
  // ─────────────────────────────────────────────

  /**
   * === v4.7 ALTERAÇÃO ===
   * Inicializa o módulo de AutoBackup:
   * - Abre/atualiza o banco IndexedDB com as novas stores
   * - Agenda snapshots automáticos ao longo do dia
   * - Registra o evento beforeunload para snapshot de saída
   */
  async function initAutoBackup() {
    try {
      await abrirBancoBackup();
      console.log('[Backup v4.8] Banco inicializado com sucesso.');

      // Agenda snapshots automáticos nos horários configurados
      _agendarSnapshotsAutomaticos();

      // Snapshot ao sair da página
      window.addEventListener('beforeunload', () => {
        gerarSnapshotSaida();
      });

      console.log('[Backup v4.8] AutoBackup inicializado.');
    } catch (e) {
      console.warn('[Backup v4.8] Falha ao inicializar backup:', e);
    }
  }

  /**
   * === v4.7 ALTERAÇÃO ===
   * Gera um snapshot leve disparado por evento crítico do sistema.
   * Não bloqueia a UI — executa em background via setTimeout.
   * @param {string} origem - Identificador do evento (ex: "venda", "estoque")
   */
  function gerarSnapshotCritico(origem) {
    // Executa de forma assíncrona para não bloquear a UI
    setTimeout(async () => {
      if (!backupDb) return;
      try {
        const dados = await coletarSnapshotCompleto();
        const id = `critico_${origem}_${Date.now()}`;
        const snapshot = {
          id,
          tipo: 'critico',
          origem,
          ts: dados.ts,
          data: dataHoje(),
          dados
        };
        await idbPutBackup('backup_snapshots', snapshot);
        await _limitarSnapshots();
        console.log(`[Backup v4.8] Snapshot crítico salvo: ${id}`);
      } catch (e) {
        console.warn('[Backup v4.8] Falha no snapshot crítico:', e);
      }
    }, 0);
  }

  /**
   * === v4.7 ALTERAÇÃO ===
   * Gera snapshot ao sair da página (beforeunload).
   * Usa abordagem síncrona/leve para garantir execução antes do fechamento.
   */
  function gerarSnapshotSaida() {
    // Tenta salvar snapshot leve de saída (apenas localStorage, sem async IDB)
    try {
      const ls = coletarLocalStorage();
      const id = `saida_${Date.now()}`;
      const snapshot = {
        id,
        tipo: 'saida',
        origem: 'beforeunload',
        ts: new Date().toISOString(),
        data: dataHoje(),
        dados: { versao: 'v4.8', ts: new Date().toISOString(), localStorage: ls }
      };
      // Tenta salvar via IDB (pode não completar, mas é a melhor tentativa)
      if (backupDb) {
        const tx = backupDb.transaction('backup_snapshots', 'readwrite');
        tx.objectStore('backup_snapshots').put(snapshot);
      }
    } catch (e) {
      // Silencia erros no beforeunload para não impedir o fechamento
    }
  }

  /**
   * === v4.7 ALTERAÇÃO ===
   * Gera backup completo do dia e salva na store backup_diarios.
   * Deve ser chamado no fechamento do dia / conferência de caixa.
   * @returns {Promise<void>}
   */
  async function gerarBackupCompletoDia() {
    if (_backupEmAndamento) {
      console.log('[Backup v4.8] Backup já em andamento, aguardando...');
      return;
    }
    _backupEmAndamento = true;
    try {
      const dados = await coletarSnapshotCompleto();
      const hoje = dataHoje();
      const id = `backup_completo_${hoje}`;

      const backup = {
        id,
        tipo: 'diario',
        nome: `backup_completo_${hoje}.json`,
        data: hoje,
        ts: new Date().toISOString(),
        dados
      };

      await idbPutBackup('backup_diarios', backup);
      await aplicarRotacaoBackups();
      console.log(`[Backup v4.8] Backup diário salvo: ${id}`);
    } catch (e) {
      console.warn('[Backup v4.8] Falha no backup diário:', e);
    } finally {
      _backupEmAndamento = false;
    }
  }

  /**
   * === v4.7 ALTERAÇÃO ===
   * Aplica rotação automática: mantém apenas os últimos MAX_DIAS_BACKUP dias.
   * Remove os backups diários mais antigos automaticamente.
   * @returns {Promise<void>}
   */
  async function aplicarRotacaoBackups() {
    try {
      const todos = await idbGetAllBackup('backup_diarios');
      if (todos.length <= MAX_DIAS_BACKUP) return;

      // Ordena por data (mais antigo primeiro)
      todos.sort((a, b) => (a.data < b.data ? -1 : 1));

      // Remove os mais antigos além do limite
      const paraRemover = todos.slice(0, todos.length - MAX_DIAS_BACKUP);
      for (const item of paraRemover) {
        await idbDeleteBackup('backup_diarios', item.id);
        console.log(`[Backup v4.8] Backup antigo removido: ${item.id}`);
      }
    } catch (e) {
      console.warn('[Backup v4.8] Falha na rotação de backups:', e);
    }
  }

  /**
   * === v4.7 ALTERAÇÃO ===
   * Lista todos os backups disponíveis (snapshots + diários).
   * @returns {Promise<{snapshots: Array, diarios: Array}>}
   */
  async function listarBackups() {
    try {
      const snapshots = await idbGetAllBackup('backup_snapshots');
      const diarios = await idbGetAllBackup('backup_diarios');

      // Ordena por data decrescente (mais recente primeiro)
      snapshots.sort((a, b) => (a.ts > b.ts ? -1 : 1));
      diarios.sort((a, b) => (a.data > b.data ? -1 : 1));

      return { snapshots, diarios };
    } catch (e) {
      console.warn('[Backup v4.8] Falha ao listar backups:', e);
      return { snapshots: [], diarios: [] };
    }
  }

  /**
   * === v4.7 ALTERAÇÃO ===
   * Restaura dados a partir de um snapshot ou backup diário pelo id.
   * Restaura apenas localStorage (produtos, movimentos, custos, telegram).
   * NÃO sobrescreve clientes/vales sem confirmação explícita do usuário.
   * @param {string} id - ID do backup a restaurar
   * @returns {Promise<boolean>} - true se restaurado com sucesso
   */
  async function restaurarBackup(id) {
    try {
      // Busca nas duas stores
      let backup = null;
      const snapshots = await idbGetAllBackup('backup_snapshots');
      const diarios = await idbGetAllBackup('backup_diarios');
      const todos = [...snapshots, ...diarios];
      backup = todos.find((b) => b.id === id);

      if (!backup || !backup.dados) {
        console.warn('[Backup v4.8] Backup não encontrado:', id);
        return false;
      }

      const dados = backup.dados.localStorage || backup.dados;

      // Restaura localStorage
      const mapa = {
        aguaLirios_produtos: 'aguaLirios_produtos',
        aguaLirios_movs: 'aguaLirios_movs',
        aguaLirios_custos: 'aguaLirios_custos',
        aguaLirios_telegram_config: 'aguaLirios_telegram_config',
        aguaLirios_telegram_queue: 'aguaLirios_telegram_queue'
      };

      Object.keys(mapa).forEach((k) => {
        if (dados[k] !== undefined && dados[k] !== null) {
          localStorage.setItem(k, JSON.stringify(dados[k]));
        }
      });

      console.log(`[Backup v4.8] Backup restaurado: ${id}`);
      return true;
    } catch (e) {
      console.warn('[Backup v4.8] Falha ao restaurar backup:', e);
      return false;
    }
  }

  /**
   * === v4.7 ALTERAÇÃO ===
   * Exporta o backup mais recente como arquivo .json para download.
   * Se não houver backup diário, gera um completo na hora.
   * @returns {Promise<void>}
   */
  async function exportarBackupCompleto() {
    try {
      // Tenta pegar o backup diário mais recente
      const diarios = await idbGetAllBackup('backup_diarios');
      diarios.sort((a, b) => (a.data > b.data ? -1 : 1));

      let payload;
      let nomeArquivo;

      if (diarios.length > 0) {
        payload = diarios[0].dados;
        nomeArquivo = diarios[0].nome || `backup_completo_${dataHoje()}.json`;
      } else {
        // Gera snapshot completo na hora
        payload = await coletarSnapshotCompleto();
        nomeArquivo = `backup_completo_${dataHoje()}.json`;
      }

      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: 'application/json'
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = nomeArquivo;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);

      console.log(`[Backup v4.8] Backup exportado: ${nomeArquivo}`);
    } catch (e) {
      console.warn('[Backup v4.8] Falha ao exportar backup:', e);
    }
  }

  // ─────────────────────────────────────────────
  // FUNÇÕES INTERNAS AUXILIARES
  // ─────────────────────────────────────────────

  /**
   * Limita o número de snapshots críticos/automáticos a MAX_SNAPSHOTS.
   * Remove os mais antigos quando o limite é atingido.
   * @returns {Promise<void>}
   */
  async function _limitarSnapshots() {
    try {
      const todos = await idbGetAllBackup('backup_snapshots');
      if (todos.length <= MAX_SNAPSHOTS) return;

      todos.sort((a, b) => (a.ts < b.ts ? -1 : 1));
      const paraRemover = todos.slice(0, todos.length - MAX_SNAPSHOTS);
      for (const item of paraRemover) {
        await idbDeleteBackup('backup_snapshots', item.id);
      }
    } catch (e) {
      // Silencia erros internos de limpeza
    }
  }

  /**
   * Agenda snapshots automáticos nos horários definidos em HORARIOS_AUTO.
   * Verifica a cada minuto se é hora de gerar um snapshot.
   * Exemplo de id gerado: auto_bkp_2026-04-13_09-00
   */
  function _agendarSnapshotsAutomaticos() {
    // Verifica imediatamente e depois a cada minuto
    _verificarHorarioAuto();
    setInterval(_verificarHorarioAuto, 60 * 1000);
  }

  /**
   * Verifica se o horário atual corresponde a um dos horários automáticos
   * e gera o snapshot se ainda não foi gerado nesta hora.
   */
  async function _verificarHorarioAuto() {
    if (!backupDb) return;
    const agora = new Date();
    const hora = agora.getHours();
    const minuto = agora.getMinutes();

    // Só dispara no minuto 0 de cada hora configurada
    if (minuto !== 0) return;
    if (!HORARIOS_AUTO.includes(hora)) return;

    const horaFormatada = String(hora).padStart(2, '0') + '-00';
    const id = `auto_bkp_${dataHoje()}_${horaFormatada}`;

    // Verifica se já existe snapshot para este horário
    const existentes = await idbGetAllBackup('backup_snapshots');
    if (existentes.find((s) => s.id === id)) return;

    try {
      const dados = await coletarSnapshotCompleto();
      const snapshot = {
        id,
        tipo: 'automatico',
        origem: `auto_${horaFormatada}`,
        ts: dados.ts,
        data: dataHoje(),
        dados
      };
      await idbPutBackup('backup_snapshots', snapshot);
      await _limitarSnapshots();
      console.log(`[Backup v4.8] Snapshot automático salvo: ${id}`);
    } catch (e) {
      console.warn('[Backup v4.8] Falha no snapshot automático:', e);
    }
  }

  // ─────────────────────────────────────────────
  // EXPOSIÇÃO GLOBAL
  // Todas as funções são expostas no objeto window.AutoBackup
  // para uso pelo app.js e pela interface de configurações
  // ─────────────────────────────────────────────

  // === v4.7 ALTERAÇÃO ===
  window.AutoBackup = {
    initAutoBackup,
    gerarSnapshotCritico,
    gerarSnapshotSaida,
    gerarBackupCompletoDia,
    aplicarRotacaoBackups,
    listarBackups,
    restaurarBackup,
    exportarBackupCompleto
  };

  // Atalhos globais para chamada direta no app.js
  window.gerarSnapshotCritico = gerarSnapshotCritico;
  window.gerarSnapshotSaida = gerarSnapshotSaida;
  window.gerarBackupCompletoDia = gerarBackupCompletoDia;
  window.exportarBackupCompleto = exportarBackupCompleto;
  window.listarBackups = listarBackups;
  window.restaurarBackup = restaurarBackup;

  console.log('[Backup v4.8] backup.js carregado.');
})();
