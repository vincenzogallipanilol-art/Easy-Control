// ================================================================
// DB helpers — wraps Supabase queries
// ================================================================
const DB = (() => {

  // ── LETTURA A PAGINE ────────────────────────────────────────────
  // Paginazione "keyset" (WHERE chiave > ultima): ogni pagina costa quanto se stessa.
  // L'OFFSET invece rilegge e rivaluta le regole RLS di tutte le righe saltate:
  // con migliaia di righe il tempo cresce col quadrato del numero di pagine.
  const PAGE = 1000;

  async function pageBy(build, key, { gt = null, gte = null, lt = null } = {}) {
    let q = build().order(key).limit(PAGE);
    if (gt != null)  q = q.gt(key, gt);
    if (gte != null) q = q.gte(key, gte);
    if (lt != null)  q = q.lt(key, lt);
    const { data, error } = await q;
    if (error) throw error;
    return data;
  }

  // Sequenziale su una chiave ordinabile (unica)
  async function fetchKeyset(build, key, bounds = {}) {
    const out = [];
    let cur = { ...bounds };
    while (true) {
      const data = await pageBy(build, key, cur);
      for (const r of data) out.push(r);
      if (data.length < PAGE) return out;
      cur = { gt: data[data.length - 1][key], lt: bounds.lt ?? null };
    }
  }

  // Chiave UUID (distribuita in modo uniforme): dopo la prima pagina il resto
  // viene letto in parallelo, un intervallo di prefissi per volta.
  const UUID_BUCKETS = 8;
  const uuidBound = i => i >= UUID_BUCKETS ? null : (i * (16 / UUID_BUCKETS)).toString(16) + '0000000-0000-0000-0000-000000000000';

  async function fetchAll(build, key = 'id') {
    const first = await pageBy(build, key);
    if (first.length < PAGE) return first;
    const last = first[first.length - 1][key];
    const jobs = [];
    for (let i = 0; i < UUID_BUCKETS; i++) {
      const lo = uuidBound(i), hi = uuidBound(i + 1);
      if (hi && hi <= last) continue;                       // gia' tutto nella prima pagina
      jobs.push(fetchKeyset(build, key, lo <= last ? { gt: last, lt: hi } : { gte: lo, lt: hi }));
    }
    const out = first.slice();
    for (const part of await Promise.all(jobs)) for (const r of part) out.push(r);
    return out;
  }

  // Tabella/colonna/funzione non ancora creata (migration SQL non eseguita)?
  function isMissingSchema(error) {
    const code = (error && error.code) || '';
    const msg  = ((error && error.message) || '').toLowerCase();
    return ['42P01', '42703', '42883', 'PGRST202', 'PGRST204', 'PGRST205'].includes(code)
      || msg.includes('does not exist') || msg.includes('could not find');
  }

  // ── CONFIG ──────────────────────────────────────────── */
  async function getConfig() {
    const { data, error } = await db.from('app_config').select('key,value');
    if (error) throw error;
    return Object.fromEntries(data.map(r => [r.key, r.value]));
  }
  async function setConfig(key, value) {
    const { data: { user } } = await db.auth.getUser();
    const { error } = await db.from('app_config')
      .upsert({ key, value, updated_at: new Date().toISOString(), updated_by: user.id });
    if (error) throw error;
  }

  // ── STATE FILTERS ──────────────────────────────────── */
  async function getStateFilters() {
    const { data, error } = await db.from('state_filters').select('*').order('stato');
    if (error) throw error;
    return data;
  }
  async function upsertStateFilter(filter) {
    const { error } = await db.from('state_filters')
      .upsert({ ...filter, updated_at: new Date().toISOString() });
    if (error) throw error;
  }

  // ── COLLEAGUES ────────────────────────────────────── */
  async function getColleagues() {
    const { data, error } = await db.from('colleagues')
      .select('*').order('sort_order');
    if (error) throw error;
    return data;
  }
  async function upsertColleague(col) {
    let { error } = await db.from('colleagues').upsert(col);
    if (error && isMissingSchema(error) && 'excluded_agents' in col) {
      // colonna excluded_agents non ancora creata: salva il resto
      const { excluded_agents, ...rest } = col;
      ({ error } = await db.from('colleagues').upsert(rest));
      if (!error) return { partial: true };
    }
    if (error) throw error;
    return { partial: false };
  }
  async function deleteColleague(id) {
    const { error } = await db.from('colleagues').delete().eq('id', id);
    if (error) throw error;
  }

  // ── REPORTS ──────────────────────────────────────── */
  async function getActiveReport() {
    const { data, error } = await db.from('daily_reports')
      .select('*').eq('active', true).maybeSingle();
    if (error) throw error;
    return data;
  }
  async function createReport(filename, rowCount) {
    const { data: { user } } = await db.auth.getUser();
    // Disattiva tutti i report precedenti
    await db.from('daily_reports').update({ active: false }).eq('active', true);
    const { data, error } = await db.from('daily_reports').insert({
      filename,
      row_count: rowCount,
      active: true,
      uploaded_by: user.id,
    }).select().single();
    if (error) throw error;
    return data;
  }

  // ── PRACTICES ────────────────────────────────────── */
  // Esegue fn su blocchi di una lista, con piu' richieste in parallelo
  async function inChunks(items, size, concurrency, fn) {
    const chunks = [];
    for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
    let next = 0;
    const worker = async () => { while (next < chunks.length) await fn(chunks[next++]); };
    await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker));
  }
  async function insertPractices(practices, onProgress) {
    let done = 0;
    await inChunks(practices, 1000, 4, async part => {
      let { error } = await db.from('practices').insert(part);
      // colonna "importo" non ancora creata (migration non eseguita): si carica comunque senza importo
      if (error && /importo/i.test(error.message || '')) {
        ({ error } = await db.from('practices').insert(part.map(({ importo, ...r }) => r)));
      }
      if (error) throw error;
      done += part.length;
      if (onProgress) onProgress(done, practices.length);
    });
  }
  async function getPractices(reportId) {
    return fetchAll(() => db.from('practices').select('*').eq('report_id', reportId));
  }

  // ── ASSIGNMENTS ───────────────────────────────────── */
  async function getAssignments(reportId) {
    return fetchAll(() => db.from('assignments').select('*').eq('report_id', reportId));
  }
  // Pratiche libere adatte a un collega (anche per utenti semplici, che per RLS non vedono il pool)
  async function getPoolCandidates(reportId, tipologie, agents) {
    const out = [];
    for (let from = 0; from < 1000000; from += 1000) {
      const { data, error } = await db.rpc('pool_candidates', {
        p_report_id: reportId, p_tipologie: tipologie, p_agents: agents, p_from: from, p_to: from + 999,
      });
      if (error) throw error;
      out.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    return out;
  }
  // Assegna solo le pratiche ancora libere: non sovrascrive mai un'assegnazione esistente
  async function claimPractices(colleagueId, reportId, practiceIds) {
    const { data, error } = await db.rpc('claim_practices', {
      p_colleague_id: colleagueId, p_report_id: reportId, p_practice_ids: practiceIds,
    });
    if (error) throw error;
    return data || [];
  }
  async function upsertAssignment(assignment) {
    const { error } = await db.from('assignments')
      .upsert(assignment, { onConflict: 'practice_id' });
    if (error) throw error;
  }
  async function bulkUpsertAssignments(assignments) {
    await inChunks(assignments, 1000, 4, async part => {
      const { error } = await db.from('assignments').upsert(part, { onConflict: 'practice_id' });
      if (error) throw error;
    });
  }
  // Toglie le assegnazioni di piu' pratiche; ritorna gli id davvero rimossi (la RLS puo' escluderne alcune)
  async function deleteAssignmentsByPractice(practiceIds) {
    const done = [];
    await inChunks(practiceIds, 200, 3, async part => {
      const { data, error } = await db.from('assignments').delete().in('practice_id', part).select('practice_id');
      if (error) throw error;
      done.push(...(data || []).map(r => r.practice_id));
    });
    return done;
  }
  async function deleteAutoAssignments(reportId) {
    const { error } = await db.from('assignments')
      .delete().eq('report_id', reportId).eq('is_manual', false);
    if (error) throw error;
  }

  // ── AGENT EXCLUSIONS ──────────────────────────────── */
  async function getAgentExclusions() {
    const { data, error } = await db.from('agent_exclusions').select('*').order('agent_name');
    if (error) throw error;
    return data;
  }
  // Ultimo controllo "chiuso" (Conforme / Richiesta integrazioni) di ciascuna pratica, dal log practice_checks
  async function getLastChecks(pids) {
    const out = {};
    const chunks = [];
    for (let i = 0; i < pids.length; i += 100) chunks.push(pids.slice(i, i + 100));
    let next = 0;
    const worker = async () => {
      while (next < chunks.length) {
        const c = chunks[next++];
        const { data, error } = await db.from('practice_checks')
          .select('pratica_id,check_day,status,user_id,colleague_id')
          .in('pratica_id', c).in('status', ['conforme', 'integrazioni'])
          .order('check_day', { ascending: false }).limit(1000);
        if (error) throw error;
        for (const r of data) if (!out[r.pratica_id]) out[r.pratica_id] = r;
      }
    };
    await Promise.all(Array.from({ length: Math.min(5, chunks.length) }, worker));
    return out;
  }

  // Registro pratiche gia' controllate su Sally (solo Admin)
  async function sallySync(agents, colleagues) {
    const { data, error } = await db.rpc('sally_sync', { p_agents: agents, p_colleagues: colleagues });
    if (error) throw error;
    return data || 0;
  }
  async function getSallyChecked() {
    return fetchKeyset(() => db.from('sally_checked').select('*'), 'pratica_id');
  }
  async function addSallyChecked(rows) {
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await db.from('sally_checked').upsert(rows.slice(i, i + 500), { onConflict: 'pratica_id' });
      if (error) throw error;
    }
  }
  async function deleteSallyChecked(ids) {
    for (let i = 0; i < ids.length; i += 200) {
      const { error } = await db.from('sally_checked').delete().in('pratica_id', ids.slice(i, i + 200));
      if (error) throw error;
    }
  }

  // ── VALORI DISTINTI dal report attivo (per il modal collega) ──────
  // Valori distinti per tipologia/agente: un solo scarico per report, poi in cache
  let _distinctCache = null; // { reportId, promise }
  async function getDistinct(column) {
    // Pratiche gia' in memoria nell'app: nessuno scarico
    let rows = window.App && window.App.getPractices ? window.App.getPractices() : null;
    if (!rows || !rows.length) {
      const report = await getActiveReport();
      if (!report) return [];
      if (!_distinctCache || _distinctCache.reportId !== report.id) {
        const promise = fetchAll(() => db.from('practices').select('id,tipologia,agente_attuale').eq('report_id', report.id))
          .catch(e => { _distinctCache = null; throw e; });
        _distinctCache = { reportId: report.id, promise };
      }
      rows = await _distinctCache.promise;
    }
    const set = new Set();
    for (const r of rows) {
      const t = (r[column] || '').trim();
      if (t) set.add(t);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'it'));
  }
  const getDistinctTipologie = () => getDistinct('tipologia');
  const getDistinctAgenti    = () => getDistinct('agente_attuale');

  // ── FILTRI STATO PER COLLEGA ─────────────────────────── */
  async function getAllColleagueStateFilters() {
    const { data, error } = await db.from('colleague_state_filters').select('*');
    if (error) throw error;
    return data;
  }
  async function getColleagueStateFilters(colleagueId) {
    const { data, error } = await db.from('colleague_state_filters').select('*').eq('colleague_id', colleagueId);
    if (error) throw error;
    return data;
  }
  async function saveColleagueStateFilters(colleagueId, rows) {
    // rows: [{ stato, included, note_mode, conf_mode }]
    const payload = rows.map(r => ({ colleague_id: colleagueId, ...r, updated_at: new Date().toISOString() }));
    const { error } = await db.from('colleague_state_filters')
      .upsert(payload, { onConflict: 'colleague_id,stato' });
    if (error) throw error;
  }

  // ── USERS (admin) ────────────────────────────────── */
  async function getUsers() {
    const { data, error } = await db.from('profiles').select('*').order('email');
    if (error) throw error;
    return data;
  }
  async function setUserRole(userId, role) {
    const { error } = await db.from('profiles').update({ role }).eq('id', userId);
    if (error) throw error;
  }
  async function setUserColleague(userId, colleagueId) {
    const { error } = await db.from('profiles').update({ colleague_id: colleagueId || null }).eq('id', userId);
    if (error) throw error;
  }
  async function approveUser(userId, colleagueId) {
    const { error } = await db.from('profiles')
      .update({ status: 'approved', colleague_id: colleagueId || null })
      .eq('id', userId);
    if (error) throw error;
  }
  // Solo admin (funzione SQL admin_set_password): imposta la password di un utente
  async function adminSetPassword(userId, password) {
    const { error } = await db.rpc('admin_set_password', { target_user: userId, new_password: password });
    if (error) throw error;
  }
  async function rejectUser(userId) {
    // Riporta l'utente a 'pending' (nessuna cancellazione dell'account)
    const { error } = await db.from('profiles').update({ status: 'pending' }).eq('id', userId);
    if (error) throw error;
  }

  // ── PIANO DI LAVORO: stato/nota per pratica (chiave = pratica_id) ──
  // Carica solo le righe che servono: stati di oggi, pratiche nei pool,
  // note senza stato e chiusure del report attivo.
  async function getOpenWork(reportId, sinceIso) {
    const parts = [
      'status.is.null',
      'status.in.(audit,help,xflat)',
      'status.eq.da_chiamare',
      `set_at.gte.${sinceIso}`,
    ];
    if (reportId) parts.push(`report_id.eq.${reportId}`);
    return fetchKeyset(() => db.from('practice_work').select('*')
      .is('closed_at', null).or(parts.join(',')), 'pratica_id');
  }

  // Imposta stato + nota. Ritorna la riga aggiornata, o null se rimossa.
  async function setPracticeWork({ praticaId, status, note, reportId, colleagueId, practice }) {
    const p = practice || {};
    const args = {
      p_pratica_id:   praticaId,
      p_status:       status || '',
      p_note:         note || '',
      p_report_id:    reportId || null,
      p_colleague_id: colleagueId || null,
      p_cognome:      p.cognome || '',
      p_nome:         p.nome || '',
      p_tipologia:    p.tipologia || '',
      p_istituto:     p.istituto_finanziario || '',
      p_agente:       p.agente_attuale || '',
    };
    const imp = p.importo != null && p.importo !== '' && isFinite(Number(p.importo)) ? Number(p.importo) : null;
    let { data, error } = await db.rpc('set_practice_work', imp != null ? { ...args, p_importo: imp } : args);
    // funzione non ancora aggiornata (migration non eseguita): si riprova senza importo
    if (error && imp != null && (error.code === 'PGRST202' || /p_importo/.test(error.message || ''))) {
      ({ data, error } = await db.rpc('set_practice_work', args));
    }
    if (error) throw error;
    return (data && data[0]) || null;
  }

  // Aggiornamenti nei pool (Chiamato, note chiamata/gestione, chiusura)
  async function updateWork(praticaId, patch) {
    const { data, error } = await db.from('practice_work')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('pratica_id', praticaId).select();
    if (error) throw error;
    return (data && data[0]) || null;
  }
  // Stesso aggiornamento su piu' pratiche (es. segna chiamate tutte le pratiche di un agente); ritorna le righe aggiornate
  async function updateWorkMany(praticaIds, patch) {
    const out = [];
    await inChunks(praticaIds, 200, 3, async part => {
      const { data, error } = await db.from('practice_work')
        .update({ ...patch, updated_at: new Date().toISOString() })
        .in('pratica_id', part).select();
      if (error) throw error;
      out.push(...(data || []));
    });
    return out;
  }
  // Trasferisce piu' pratiche (pool "Da chiamare") a un altro collega; ritorna le righe aggiornate
  async function moveWork(praticaIds, colleagueId) {
    const out = [];
    await inChunks(praticaIds, 200, 3, async part => {
      const { data, error } = await db.from('practice_work')
        .update({ colleague_id: colleagueId, updated_at: new Date().toISOString() })
        .in('pratica_id', part).select();
      if (error) throw error;
      out.push(...(data || []));
    });
    return out;
  }
  async function closeWork(praticaId) {
    const { data: { user } } = await db.auth.getUser();
    return updateWork(praticaId, { closed_at: new Date().toISOString(), closed_by: user.id });
  }

  // Conteggi delle pratiche controllate: per collega/stato, oggi/settimana/mese/totale
  // Serie giornaliera (ultimi N giorni): una riga per giorno / collega / utente / stato
  async function getCheckSeries(days) {
    const { data, error } = await db.rpc('check_series', { p_days: days });
    if (error) throw error;
    return data || [];
  }
  async function getCheckStats() {
    const { data, error } = await db.rpc('check_stats');
    if (error) throw error;
    return data || [];
  }

  // Notifica gli utenti taggati (@nome) in una nota
  async function notifyMentions(userIds, { title, body, praticaId }) {
    if (!userIds || !userIds.length) return;
    const rows = userIds.map(uid => ({
      user_id: uid, type: 'mention', title, body: (body || '').slice(0, 200), pratica_id: praticaId,
    }));
    const { error } = await db.from('notifications').insert(rows);
    if (error) throw error;
  }

  // ── NOTIFICATIONS ─────────────────────────────────────── */
  async function getNotifications() {
    const { data, error } = await db.from('notifications')
      .select('*').order('created_at', { ascending: false }).limit(50);
    if (error) throw error;
    return data;
  }
  async function markNotificationRead(id) {
    const { error } = await db.from('notifications').update({ read: true }).eq('id', id);
    if (error) throw error;
  }

  // ── CHAT (stanza unica) ───────────────────────────────── */
  async function getChatMessages() {
    // ultimi messaggi (gruppo + privati miei); author:profiles!author_id evita l'ambiguita' con recipient_id
    const { data, error } = await db.from('chat_messages')
      .select('*, author:profiles!author_id(full_name,email)')
      .order('created_at', { ascending: false }).limit(800);
    if (error) throw error;
    return data.reverse();
  }
  async function sendChatMessage(body, recipientId, replyTo, file) {
    const { data: { user } } = await db.auth.getUser();
    const row = { author_id: user.id, body };
    if (recipientId) row.recipient_id = recipientId;   // messaggio privato (richiede la migration chat privata)
    if (replyTo) row.reply_to = replyTo;               // risposta a un messaggio (richiede la migration chat risposte)
    if (file) Object.assign(row, { file_path: file.path, file_name: file.name, file_type: file.type, file_size: file.size });   // allegato (migration chat file)
    const { error } = await db.from('chat_messages').insert(row);
    if (error) throw error;
  }
  // Allegati: file nel bucket privato 'chat-files' (percorso = cartella conversazione + nome)
  async function uploadChatFile(path, blob, contentType) {
    const { error } = await db.storage.from('chat-files').upload(path, blob, { contentType, upsert: false, cacheControl: '31536000' });
    if (error) throw error;
  }
  // Indirizzi temporanei (1 ora) per mostrare/scaricare i file: { percorso: url }
  async function chatFileUrls(paths) {
    if (!paths.length) return {};
    const { data, error } = await db.storage.from('chat-files').createSignedUrls(paths, 3600);
    if (error) throw error;
    return Object.fromEntries((data || []).filter(r => r.signedUrl).map(r => [r.path, r.signedUrl]));
  }
  // Archivio: tutti i messaggi con allegato che posso vedere (gruppo + miei privati)
  async function getChatFiles() {
    const { data, error } = await db.from('chat_messages')
      .select('id,author_id,recipient_id,file_path,file_name,file_type,file_size,created_at,author:profiles!author_id(full_name,email)')
      .not('file_path', 'is', null).order('created_at', { ascending: false }).limit(1000);
    if (error) throw error;
    return data || [];
  }
  // Ultima lettura per conversazione ({ conv: iso }); null se la tabella non esiste ancora
  async function getChatReads() {
    const { data: { user } } = await db.auth.getUser();
    const { data, error } = await db.from('chat_reads').select('conv,last_read_at').eq('user_id', user.id);
    if (error) return null;
    return Object.fromEntries(data.map(r => [r.conv, r.last_read_at]));
  }
  async function markChatRead(conv, iso) {
    const { data: { user } } = await db.auth.getUser();
    const { error } = await db.from('chat_reads').upsert({ user_id: user.id, conv, last_read_at: iso }, { onConflict: 'user_id,conv' });
    return !error;
  }

  return {
    getConfig, setConfig,
    getStateFilters, upsertStateFilter,
    getColleagues, upsertColleague, deleteColleague,
    getActiveReport, createReport,
    insertPractices, getPractices,
    getAssignments, getPoolCandidates, claimPractices, upsertAssignment, bulkUpsertAssignments, deleteAssignmentsByPractice, moveWork, deleteAutoAssignments,
    getDistinctTipologie, getDistinctAgenti,
    getAllColleagueStateFilters, getColleagueStateFilters, saveColleagueStateFilters,
    getUsers, setUserRole, setUserColleague, approveUser, rejectUser, adminSetPassword,
    getAgentExclusions,
    getLastChecks, sallySync, getSallyChecked, addSallyChecked, deleteSallyChecked,
    getOpenWork, setPracticeWork, updateWork, updateWorkMany, closeWork, getCheckStats, getCheckSeries, notifyMentions,
    isMissingSchema,
    getNotifications, markNotificationRead,
    getChatMessages, sendChatMessage, uploadChatFile, chatFileUrls, getChatFiles, getChatReads, markChatRead,
  };
})();
