/* ============================================================
   CLOUD DATABASE ADAPTER — Supabase Realtime & PostgreSQL
   ============================================================
   Provides real-time cloud synchronization across all players'
   phones with automatic local storage fallback.
   ============================================================ */
const DB = (() => {
    let client = null;
    let isInitialized = false;
    let realtimeChannel = null;

    /** Initialize Supabase if configured */
    async function init() {
        if (typeof window.isSupabaseConfigured === 'function' && window.isSupabaseConfigured()) {
            try {
                if (typeof window.supabase === 'undefined') {
                    console.warn('Supabase SDK script not loaded yet.');
                    return;
                }

                client = window.supabase.createClient(
                    window.supabaseConfig.url,
                    window.supabaseConfig.anonKey
                );

                isInitialized = true;
                console.log('⚡ Supabase Client Connected & Synchronized');

                // Initial fetch & sync
                await fetchAndSyncMatches();
                await fetchAndSyncPlayers();

                // Setup realtime channel subscriptions
                setupRealtime();

                // Ensure current user is synced to cloud if missing
                if (typeof Auth !== 'undefined' && Auth.getCurrentUser) {
                    const cur = Auth.getCurrentUser();
                    if (cur && cur.id) {
                        savePlayer(cur).catch(() => {});
                    }
                }
            } catch (err) {
                console.error('Supabase initialization error, using local fallback:', err);
                isInitialized = false;
            }
        } else {
            console.log('ℹ️ Supabase not configured yet. Running in offline LocalStorage mode.');
        }
    }

    let _syncMatchesTimer = null;
    function debouncedFetchAndSyncMatches() {
        if (_syncMatchesTimer) clearTimeout(_syncMatchesTimer);
        _syncMatchesTimer = setTimeout(() => {
            fetchAndSyncMatches();
        }, 150);
    }

    let _syncPlayersTimer = null;
    function debouncedFetchAndSyncPlayers() {
        if (_syncPlayersTimer) clearTimeout(_syncPlayersTimer);
        _syncPlayersTimer = setTimeout(() => {
            fetchAndSyncPlayers();
        }, 150);
    }

    /** Setup Supabase Realtime Channel */
    function setupRealtime() {
        if (!isLive()) return;

        // Clean up any stale subscription before reconnecting
        if (realtimeChannel) {
            try { client.removeChannel(realtimeChannel); } catch (e) {}
            realtimeChannel = null;
        }

        try {
            realtimeChannel = client
                .channel('ccc-realtime-channel')
                .on(
                    'postgres_changes',
                    { event: '*', schema: 'public', table: 'matches' },
                    (payload) => {
                        handleRealtimeMatchEvent(payload);
                    }
                )
                .on(
                    'postgres_changes',
                    { event: '*', schema: 'public', table: 'players' },
                    () => {
                        debouncedFetchAndSyncPlayers();
                    }
                )
                .subscribe((status) => {
                    if (status === 'SUBSCRIBED') {
                        console.log('🟢 Realtime Live Subscribed: Matches & Players sync active');
                    }
                });
        } catch (e) {
            console.warn('Could not bind Supabase realtime channel:', e);
        }
    }

    // Track in-flight draft writes per match so stale realtime echoes do not flicker optimistic UI
    const _inFlightDraftSaves = new Map();

    /** Handle targeted single-match Realtime update without re-downloading all historical matches */
    async function handleRealtimeMatchEvent(payload) {
        if (!payload || payload.eventType === 'DELETE') {
            debouncedFetchAndSyncMatches();
            return;
        }

        const newRow = payload.new;
        if (!newRow || !newRow.id) {
            debouncedFetchAndSyncMatches();
            return;
        }

        // If this phone has an active draft write in flight for this match, skip intermediate echo;
        // once our write completes (or conflicts), local state/UI syncs directly.
        if ((_inFlightDraftSaves.get(newRow.id) || 0) > 0) {
            return;
        }

        // Check if payload has full match fields including draft & playing
        const hasFullRow = ('playing' in newRow) && ('draft' in newRow || hasDraftColumn === false);
        let updatedMatch = null;

        if (hasFullRow) {
            updatedMatch = dbToMatch(newRow);
            if (typeof Matches !== 'undefined' && Matches.upsertLocal) {
                Matches.upsertLocal(updatedMatch);
            }
        } else {
            // Fallback: fetch ONLY this single match row (much lighter than SELECT *)
            updatedMatch = await fetchSingleMatch(newRow.id);
        }

        if (updatedMatch) {
            refreshUiAfterMatchesSync(updatedMatch.id);
        } else {
            debouncedFetchAndSyncMatches();
        }
    }

    /** Fetch a single match by ID from Supabase and update local cache */
    async function fetchSingleMatch(matchId) {
        if (!isLive() || !matchId) return null;
        try {
            const { data, error } = await client
                .from('matches')
                .select('*')
                .eq('id', matchId)
                .single();
            if (error || !data) return null;
            const match = dbToMatch(data);
            if (typeof Matches !== 'undefined' && Matches.upsertLocal) {
                Matches.upsertLocal(match);
            }
            return match;
        } catch (err) {
            console.warn('Error fetching single match:', err);
            return null;
        }
    }

    /** Refresh only the visible screen so active War Room is never lagged by hidden DOM rebuilds */
    function refreshUiAfterMatchesSync(changedMatchId = null) {
        if (typeof document === 'undefined') return;

        const draftScreen = document.getElementById('draft-screen');
        const isDraftActive = Boolean(draftScreen && draftScreen.classList.contains('active'));

        if (isDraftActive) {
            const activeDraftMatchId = (window.Draft && Draft.getCurrentMatchId) ? Draft.getCurrentMatchId() : null;
            if (activeDraftMatchId && (!changedMatchId || changedMatchId === activeDraftMatchId)) {
                Draft.renderDraftScreen(activeDraftMatchId);
            }
            return;
        }

        if (window.App) {
            if (App.renderTicker) App.renderTicker();
            if (App.renderMatchCards) App.renderMatchCards();
            if (App.renderDateStrip) App.renderDateStrip();
            if (App.checkAndNotifyPersonalPromotion) App.checkAndNotifyPersonalPromotion();

            const detailScreen = document.getElementById('match-detail-screen');
            if (detailScreen && detailScreen.classList.contains('active')) {
                const matchIdInput = document.getElementById('add-player-match-id');
                const activeMatchId = matchIdInput ? matchIdInput.value : null;
                const allMatches = (typeof Matches !== 'undefined' && Matches.getAll) ? Matches.getAll() : [];
                if (activeMatchId && (!changedMatchId || changedMatchId === activeMatchId)) {
                    if (allMatches.find(m => m.id === activeMatchId)) {
                        if (App.renderMatchDetail) {
                            App.renderMatchDetail(activeMatchId);
                        } else {
                            App.showMatchDetail(activeMatchId);
                        }
                    } else {
                        App.showToast('This match has been removed.');
                        App.showScreen('home');
                    }
                }
            }
        }

        const adminScreen = document.getElementById('admin-screen');
        if (adminScreen && adminScreen.classList.contains('active') && window.Admin && Admin.renderAdminPanel) {
            Admin.renderAdminPanel();
        }
    }

    /** Check if live cloud sync is active */
    function isLive() {
        return isInitialized && client !== null;
    }

    let hasFormatColumn = false; // Auto-detected: format embedded in turf string (turf • format)
    let hasDraftColumn = true;   // Auto-detected: draft JSONB column exists
    let hasOpensAtColumn = false; // Auto-detected: opensAt stored resiliently inside draft.opensAt JSONB

    /* ----------------------------------------------------------
       HELPERS: MAP BETWEEN JS CAMELCASE & SQL SNAKE_CASE
    ---------------------------------------------------------- */
    function matchToDb(m) {
        const obj = {
            id: m.id,
            date: m.date,
            start_time: m.startTime || m.time || '',
            end_time: m.endTime || '',
            turf: m.turf,
            max_players: parseInt(m.maxPlayers, 10) || 22,
            playing: Array.isArray(m.playing) ? m.playing : [],
            waiting: Array.isArray(m.waiting) ? m.waiting : [],
            locked: Boolean(m.locked),
            created_at: m.createdAt || new Date().toISOString()
        };
        if (hasFormatColumn !== false) {
            obj.format = m.format || 'Turf Match';
        }
        if (hasDraftColumn !== false && typeof m.draft !== 'undefined') {
            obj.draft = m.draft;
        }

        const canonicalOpensAt = (typeof Matches !== 'undefined' && Matches.normalizeOpensAt)
            ? Matches.normalizeOpensAt(m.opensAt)
            : m.opensAt;

        if (hasOpensAtColumn !== false) {
            obj.opens_at = canonicalOpensAt || null;
        }

        // Also persist opensAt in draft JSONB so it is 100% resilient across Supabase schema variants
        if (canonicalOpensAt) {
            if (!obj.draft || typeof obj.draft !== 'object') {
                obj.draft = {};
            }
            obj.draft.opensAt = canonicalOpensAt;
        } else if (obj.draft && typeof obj.draft === 'object') {
            delete obj.draft.opensAt;
            if (Object.keys(obj.draft).length === 0) {
                obj.draft = null;
            }
        }
        return obj;
    }

    function dbToMatch(r) {
        let turf = r.turf || '';
        let format = r.format || '';
        if (!format && turf.includes(' • ')) {
            const parts = turf.split(' • ');
            turf = parts[0];
            format = parts.slice(1).join(' • ');
        }
        if (!format) {
            format = 'Turf Match';
        }
        const localMatch = (typeof Matches !== 'undefined' && Matches.getById) ? Matches.getById(r.id) : null;
        let resolvedDraft = null;
        if (r && 'draft' in r) {
            resolvedDraft = r.draft;
        } else if (localMatch && localMatch.draft) {
            resolvedDraft = localMatch.draft;
        }
        if (resolvedDraft && typeof resolvedDraft === 'object' && Object.keys(resolvedDraft).length === 0) {
            resolvedDraft = null;
        }

        let rawOpensAt = r.opens_at || null;
        if (!rawOpensAt && resolvedDraft) {
            if (typeof resolvedDraft === 'object' && resolvedDraft.opensAt) {
                rawOpensAt = resolvedDraft.opensAt;
            } else if (typeof resolvedDraft === 'string') {
                try {
                    const parsedDraft = JSON.parse(resolvedDraft);
                    if (parsedDraft && parsedDraft.opensAt) rawOpensAt = parsedDraft.opensAt;
                } catch (e) {}
            }
        }
        if (!rawOpensAt && localMatch && localMatch.opensAt) {
            rawOpensAt = localMatch.opensAt;
        }

        const opensAt = (typeof Matches !== 'undefined' && Matches.normalizeOpensAt)
            ? Matches.normalizeOpensAt(rawOpensAt)
            : rawOpensAt;

        return {
            id: r.id,
            date: r.date,
            startTime: r.start_time || '',
            endTime: r.end_time || '',
            time: r.start_time || '',
            turf: turf,
            format: format,
            maxPlayers: parseInt(r.max_players, 10) || 22,
            playing: Array.isArray(r.playing) ? r.playing : [],
            waiting: Array.isArray(r.waiting) ? r.waiting : [],
            locked: Boolean(r.locked),
            opensAt: opensAt,
            draft: resolvedDraft,
            createdAt: r.created_at
        };
    }

    function playerToDb(p) {
        return {
            id: p.id,
            name: p.name,
            mobile: p.mobile || '',
            is_admin: Boolean(p.isAdmin),
            is_guest: Boolean(p.isGuest),
            joined_at: p.joinedAt || new Date().toISOString()
        };
    }

    function dbToPlayer(r) {
        return {
            id: r.id,
            name: r.name,
            mobile: r.mobile || '',
            isAdmin: Boolean(r.is_admin),
            isGuest: Boolean(r.is_guest),
            joinedAt: r.joined_at
        };
    }

    /* ----------------------------------------------------------
       FETCH & SYNC CACHE
    ---------------------------------------------------------- */
    async function fetchAndSyncMatches() {
        if (!isLive()) return;
        try {
            const { data, error } = await client
                .from('matches')
                .select('*');

            if (error) throw error;

            if (Array.isArray(data)) {
                if (data.length > 0) {
                    hasDraftColumn = ('draft' in data[0]);
                    hasFormatColumn = ('format' in data[0]);
                    hasOpensAtColumn = ('opens_at' in data[0]);
                }
                const matches = data.map(dbToMatch);

                // Preserve recently created local matches if not yet reflected in cloud snapshot
                const localMatches = (typeof Matches !== 'undefined' && Matches.getAll) ? Matches.getAll() : [];
                const cloudIds = new Set(matches.map(m => m.id));
                const pendingSyncMatches = localMatches.filter(m => {
                    if (!m || !m.id || cloudIds.has(m.id)) return false;
                    const createdMs = m.createdAt ? new Date(m.createdAt).getTime() : 0;
                    // If created in the last 15 minutes, preserve and sync to cloud
                    return (Date.now() - createdMs) < 15 * 60 * 1000;
                });

                for (const pending of pendingSyncMatches) {
                    matches.push(pending);
                    saveMatch(pending).catch(e => console.warn('Syncing pending match to cloud:', e));
                }

                if (typeof Matches !== 'undefined' && Matches.save) {
                    Matches.save(matches);
                } else {
                    localStorage.setItem('ccc_matches', JSON.stringify(matches));
                }

                // Trigger UI refresh for currently visible screen
                refreshUiAfterMatchesSync();
            }
        } catch (err) {
            console.warn('Error syncing matches from Supabase:', err);
        }
    }

    async function fetchAndSyncPlayers() {
        if (!isLive()) return;
        try {
            const { data, error } = await client
                .from('players')
                .select('*');

            if (error) throw error;

            if (Array.isArray(data)) {
                const players = data.map(dbToPlayer);
                if (typeof Auth !== 'undefined' && Auth.savePlayers) {
                    Auth.savePlayers(players);
                } else {
                    localStorage.setItem('ccc_players', JSON.stringify(players));
                }
                if (typeof Auth !== 'undefined' && Auth.deduplicatePlayersAndMatches) {
                    Auth.deduplicatePlayersAndMatches();
                }
                if (typeof window.Admin !== 'undefined' && Admin.renderPlayersDirectory) {
                    Admin.renderPlayersDirectory();
                }
            }
        } catch (err) {
            console.warn('Error syncing players from Supabase:', err);
        }
    }

    /** Fetch a single player from Supabase on demand if missing from local cache */
    async function fetchSinglePlayer(id) {
        if (!isLive() || !id) return null;
        try {
            let query = client.from('players').select('*');
            if (id.startsWith('p_')) {
                const phone = id.slice(2);
                query = query.or(`id.eq.${id},mobile.eq.${phone}`);
            } else {
                query = query.eq('id', id);
            }
            const { data, error } = await query.limit(1);
            if (error || !data || data.length === 0) return null;
            const player = dbToPlayer(data[0]);
            if (typeof Auth !== 'undefined' && Auth.getPlayers && Auth.savePlayers) {
                const players = Auth.getPlayers();
                const idx = players.findIndex(p => p.id === player.id || (player.mobile && p.mobile === player.mobile));
                if (idx !== -1) {
                    players[idx] = player;
                } else {
                    players.push(player);
                }
                Auth.savePlayers(players);
            }
            return player;
        } catch (e) {
            return null;
        }
    }

    /* ----------------------------------------------------------
       MATCHES CRUD
    ---------------------------------------------------------- */

    /** Save / Upsert match to Supabase */
    async function saveMatch(match) {
        if (!isLive()) return match;
        try {
            const payload = matchToDb(match);
            if (hasFormatColumn === false) {
                delete payload.format;
                if (match.format && !payload.turf.includes(' • ')) {
                    payload.turf = `${match.turf} • ${match.format}`;
                }
            }
            if (hasDraftColumn === false) {
                delete payload.draft;
            }
            if (hasOpensAtColumn === false) {
                delete payload.opens_at;
            }

            // Retry loop up to 4 attempts adapting dynamically to Supabase column differences
            let lastError = null;
            for (let attempt = 0; attempt < 4; attempt++) {
                const { error } = await client.from('matches').upsert(payload);
                if (!error) {
                    return match;
                }
                lastError = error;
                const msg = ((error.message || '') + ' ' + (error.details || '')).toLowerCase();
                const code = error.code;

                if (code === 'PGRST204' || code === '42703' || msg.includes('column')) {
                    if (msg.includes('opens_at') || ('opens_at' in payload)) {
                        hasOpensAtColumn = false;
                        delete payload.opens_at;
                        continue;
                    }
                    if (msg.includes('format') || ('format' in payload)) {
                        hasFormatColumn = false;
                        delete payload.format;
                        if (match.format && !payload.turf.includes(' • ')) {
                            payload.turf = `${match.turf} • ${match.format}`;
                        }
                        continue;
                    }
                    if (msg.includes('draft') || ('draft' in payload)) {
                        hasDraftColumn = false;
                        delete payload.draft;
                        continue;
                    }
                }
                break;
            }
            if (lastError) throw lastError;
            return match;
        } catch (err) {
            console.error('Error saving match to Supabase:', err);
            throw err;
        }
    }

    /** Delete match from Supabase */
    async function deleteMatch(matchId) {
        if (!isLive()) return true;
        try {
            const { error } = await client.from('matches').delete().eq('id', matchId);
            if (error) throw error;
            return true;
        } catch (err) {
            console.error('Error deleting match from Supabase:', err);
            throw err;
        }
    }

    /** Save / Upsert player to Supabase */
    async function savePlayer(player) {
        if (!isLive()) return player;
        try {
            const payload = playerToDb(player);
            const { error } = await client.from('players').upsert(payload);
            if (error) throw error;
            return player;
        } catch (err) {
            console.error('Error saving player to Supabase:', err);
            throw err;
        }
    }

    /* ----------------------------------------------------------
       SQUAD ACTIONS (JOIN, LEAVE, PROMOTE, REMOVE, LOCK)
    ---------------------------------------------------------- */

    /** Check if player (by ID or mobile) is already present in a squad list */
    function isPlayerInList(list, playerId) {
        if (!Array.isArray(list) || !playerId) return false;
        if (list.includes(playerId)) return true;

        const candidate = (typeof Auth !== 'undefined' && Auth.getPlayerById) ? Auth.getPlayerById(playerId) : null;
        let candPhone = candidate && Auth.normalizePhone ? Auth.normalizePhone(candidate.mobile) : '';
        if (!candPhone && typeof playerId === 'string' && playerId.startsWith('p_')) {
            candPhone = playerId.slice(2);
        }

        return list.some(id => {
            if (id === playerId) return true;
            if (!candPhone) return false;
            let idPhone = typeof id === 'string' && id.startsWith('p_') ? id.slice(2) : '';
            if (!idPhone && typeof Auth !== 'undefined' && Auth.getPlayerById) {
                const p = Auth.getPlayerById(id);
                idPhone = p && Auth.normalizePhone ? Auth.normalizePhone(p.mobile) : '';
            }
            return idPhone && idPhone === candPhone;
        });
    }

    /** Join a match */
    async function joinMatch(matchId, playerId) {
        if (!isLive()) {
            return Squad.joinMatch(matchId, playerId);
        }

        try {
            // Guard: ensure player is synced to Supabase players table before joining match
            if (typeof Auth !== 'undefined') {
                const curUser = Auth.getCurrentUser ? Auth.getCurrentUser() : null;
                if (curUser && curUser.id === playerId) {
                    await savePlayer(curUser).catch(() => {});
                } else if (Auth.getPlayerById) {
                    const p = Auth.getPlayerById(playerId);
                    if (p) await savePlayer(p).catch(() => {});
                }
            }

            const { data: row, error } = await client
                .from('matches')
                .select('*')
                .eq('id', matchId)
                .single();

            if (error || !row) {
                return Squad.joinMatch(matchId, playerId);
            }

            const match = dbToMatch(row);
            if (match.locked) {
                return { success: false, message: 'Squad is locked by admin' };
            }
            const isTeaser = (typeof Matches !== 'undefined' && Matches.isTeaser)
                ? Matches.isTeaser(match)
                : (match.opensAt && (new Date(match.opensAt).getTime() > Date.now()));
            if (isTeaser) {
                return { success: false, reason: 'teaser_mode', message: 'Registration has not opened yet!' };
            }

            const playing = match.playing || [];
            const waiting = match.waiting || [];
            const maxPlayers = match.maxPlayers || 22;

            if (isPlayerInList(playing, playerId)) {
                return { success: false, message: "You're already in the playing squad" };
            }
            if (isPlayerInList(waiting, playerId)) {
                return { success: false, message: "You're already on the waiting list" };
            }

            let resultStatus = 'playing';
            let resultMessage = "You're in! 🏏";

            if (playing.length < maxPlayers) {
                playing.push(playerId);
            } else {
                waiting.push(playerId);
                resultStatus = 'waiting';
                resultMessage = `Added to waiting list (#${waiting.length})`;
            }

            const { error: updateErr } = await client
                .from('matches')
                .update({ playing, waiting })
                .eq('id', matchId);

            if (updateErr) throw updateErr;

            // Sync locally immediately (skip duplicate cloud write)
            match.playing = playing;
            match.waiting = waiting;
            Matches.update(matchId, { playing, waiting }, { skipCloudSync: true });

            return { success: true, message: resultMessage, status: resultStatus };
        } catch (err) {
            console.error('Supabase joinMatch error:', err);
            return Squad.joinMatch(matchId, playerId);
        }
    }

    /** Leave a match */
    async function leaveMatch(matchId, playerId) {
        if (!isLive()) {
            return Squad.leaveMatch(matchId, playerId);
        }

        try {
            const { data: row, error } = await client
                .from('matches')
                .select('*')
                .eq('id', matchId)
                .single();

            if (error || !row) {
                return Squad.leaveMatch(matchId, playerId);
            }

            const match = dbToMatch(row);
            if (match.locked) {
                return { success: false, message: 'Squad is locked — contact admin' };
            }

            let playing = match.playing || [];
            let waiting = match.waiting || [];
            const maxPlayers = match.maxPlayers || 22;

            const candidate = (typeof Auth !== 'undefined' && Auth.getPlayerById) ? Auth.getPlayerById(playerId) : null;
            let candPhone = candidate && Auth.normalizePhone ? Auth.normalizePhone(candidate.mobile) : '';
            if (!candPhone && typeof playerId === 'string' && playerId.startsWith('p_')) {
                candPhone = playerId.slice(2);
            }

            const matchesPlayer = (id) => {
                if (id === playerId) return true;
                if (!candPhone) return false;
                let idPhone = typeof id === 'string' && id.startsWith('p_') ? id.slice(2) : '';
                if (!idPhone && typeof Auth !== 'undefined' && Auth.getPlayerById) {
                    const p = Auth.getPlayerById(id);
                    idPhone = p && Auth.normalizePhone ? Auth.normalizePhone(p.mobile) : '';
                }
                return idPhone && idPhone === candPhone;
            };

            const wasPlaying = playing.some(matchesPlayer);
            const wasWaiting = waiting.some(matchesPlayer);

            if (!wasPlaying && !wasWaiting) {
                return { success: false, message: 'You are not in this match' };
            }

            playing = playing.filter(id => !matchesPlayer(id));
            waiting = waiting.filter(id => !matchesPlayer(id));

            let promoted = null;
            if (wasPlaying && playing.length < maxPlayers && waiting.length > 0) {
                promoted = waiting.shift();
                playing.push(promoted);
            }

            const { error: updateErr } = await client
                .from('matches')
                .update({ playing, waiting })
                .eq('id', matchId);

            if (updateErr) throw updateErr;

            // Sync locally immediately (skip duplicate cloud write)
            Matches.update(matchId, { playing, waiting }, { skipCloudSync: true });

            return {
                success: true,
                message: wasPlaying ? "You've left the squad" : "Removed from waiting list",
                promoted
            };
        } catch (err) {
            console.error('Supabase leaveMatch error:', err);
            return Squad.leaveMatch(matchId, playerId);
        }
    }

    /** Admin: manually add player */
    async function adminAddPlayer(matchId, { name, mobile, target = 'playing' }) {
        const player = Auth.getOrCreateGuestPlayer(name, mobile);
        const playerId = player.id;

        if (isLive()) {
            try {
                await savePlayer(player);

                const { data: row } = await client
                    .from('matches')
                    .select('*')
                    .eq('id', matchId)
                    .single();

                if (row) {
                    const match = dbToMatch(row);
                    let playing = match.playing || [];
                    let waiting = match.waiting || [];

                    if (isPlayerInList(playing, playerId)) {
                        return { success: false, message: `${player.name} is already in the playing squad` };
                    }
                    if (isPlayerInList(waiting, playerId)) {
                        return { success: false, message: `${player.name} is already on the waiting list` };
                    }

                    if (target === 'waiting') {
                        waiting.push(playerId);
                    } else {
                        playing.push(playerId);
                    }

                    await client.from('matches').update({ playing, waiting }).eq('id', matchId);
                    Matches.update(matchId, { playing, waiting }, { skipCloudSync: true });

                    return {
                        success: true,
                        message: target === 'waiting'
                            ? `Added ${player.name} to waiting list (#${waiting.length})`
                            : `Added ${player.name} to playing squad! 🏏`,
                        player
                    };
                }
            } catch (err) {
                console.error('Supabase adminAddPlayer error:', err);
            }
        }

        return Squad.adminAddPlayer(matchId, { name, mobile, target });
    }

    /** Admin: remove player */
    async function removePlayer(matchId, playerId) {
        if (!isLive()) {
            return Squad.removePlayer(matchId, playerId);
        }

        try {
            const { data: row } = await client
                .from('matches')
                .select('*')
                .eq('id', matchId)
                .single();

            if (row) {
                const match = dbToMatch(row);
                let playing = match.playing || [];
                let waiting = match.waiting || [];
                const maxPlayers = match.maxPlayers || 22;

                const candidate = (typeof Auth !== 'undefined' && Auth.getPlayerById) ? Auth.getPlayerById(playerId) : null;
                let candPhone = candidate && Auth.normalizePhone ? Auth.normalizePhone(candidate.mobile) : '';
                if (!candPhone && typeof playerId === 'string' && playerId.startsWith('p_')) {
                    candPhone = playerId.slice(2);
                }

                const matchesPlayer = (id) => {
                    if (id === playerId) return true;
                    if (!candPhone) return false;
                    let idPhone = typeof id === 'string' && id.startsWith('p_') ? id.slice(2) : '';
                    if (!idPhone && typeof Auth !== 'undefined' && Auth.getPlayerById) {
                        const p = Auth.getPlayerById(id);
                        idPhone = p && Auth.normalizePhone ? Auth.normalizePhone(p.mobile) : '';
                    }
                    return idPhone && idPhone === candPhone;
                };

                const wasPlaying = playing.some(matchesPlayer);
                const wasWaiting = waiting.some(matchesPlayer);

                if (!wasPlaying && !wasWaiting) {
                    return { success: false, message: 'Player is not in this match' };
                }

                playing = playing.filter(id => !matchesPlayer(id));
                waiting = waiting.filter(id => !matchesPlayer(id));

                let promoted = null;
                if (wasPlaying && playing.length < maxPlayers && waiting.length > 0) {
                    promoted = waiting.shift();
                    playing.push(promoted);
                }

                await client.from('matches').update({ playing, waiting }).eq('id', matchId);
                Matches.update(matchId, { playing, waiting }, { skipCloudSync: true });

                return { success: true, message: 'Removed player', promoted };
            }
        } catch (err) {
            console.error('Supabase removePlayer error:', err);
        }

        return Squad.removePlayer(matchId, playerId);
    }

    /** Admin: toggle lock */
    async function toggleLock(matchId) {
        if (!isLive()) {
            return Squad.toggleLock(matchId);
        }

        try {
            const { data: row } = await client
                .from('matches')
                .select('*')
                .eq('id', matchId)
                .single();

            if (row) {
                const newLocked = !row.locked;
                await client.from('matches').update({ locked: newLocked }).eq('id', matchId);
                Matches.update(matchId, { locked: newLocked }, { skipCloudSync: true });
                return { ...dbToMatch(row), locked: newLocked };
            }
        } catch (err) {
            console.error('Supabase toggleLock error:', err);
        }

        return Squad.toggleLock(matchId);
    }

    // Per-match sequential save queue so rapid proxy picks never execute out-of-order
    const _draftSaveQueues = new Map();

    /** Save draft state for a match (supports optional atomic expectedPickIndex guard) */
    function saveMatchDraft(matchId, draft, expectedPickIndex = null) {
        Matches.update(matchId, { draft }, { skipCloudSync: true });

        if (!isLive()) {
            return Promise.resolve({ ok: true, draft });
        }

        const draftSnapshot = draft ? JSON.parse(JSON.stringify(draft)) : null;

        const prevChain = _draftSaveQueues.get(matchId) || Promise.resolve();
        const nextTask = prevChain.catch(() => {}).then(async () => {
            _inFlightDraftSaves.set(matchId, (_inFlightDraftSaves.get(matchId) || 0) + 1);
            try {
                if (draftSnapshot !== null && expectedPickIndex !== null && expectedPickIndex !== undefined) {
                    const { data: updatedRows, error } = await client
                        .from('matches')
                        .update({ draft: draftSnapshot })
                        .eq('id', matchId)
                        .filter('draft->>currentPickIndex', 'eq', String(expectedPickIndex))
                        .select('id');

                    if (error) {
                        console.error('Supabase saveMatchDraft error:', error);
                        if (error.code === 'PGRST204' || (error.message && error.message.toLowerCase().includes('draft'))) {
                            hasDraftColumn = false;
                            console.warn('⚠️ Supabase matches table is missing "draft" column. Captains on mobiles will not see the War Room until the column is added in Supabase SQL Editor.');
                            return { ok: false, error };
                        }
                        // Fallback unconditional update if filter syntax unsupported
                        const retry = await client.from('matches').update({ draft: draftSnapshot }).eq('id', matchId);
                        if (!retry.error) hasDraftColumn = true;
                        return { ok: !retry.error, draft: draftSnapshot };
                    }

                    hasDraftColumn = true;

                    // 0 rows updated -> either remote pick index moved ahead (conflict!) or row lacked key
                    if (!updatedRows || updatedRows.length === 0) {
                        const latest = await fetchSingleMatch(matchId);
                        const remoteDraft = latest ? latest.draft : null;
                        if (remoteDraft && remoteDraft.currentPickIndex !== expectedPickIndex) {
                            return { ok: false, conflict: true, draft: remoteDraft };
                        }
                        // Remote still had same state or lacked JSON key -> safe unconditional update
                        const fallback = await client.from('matches').update({ draft: draftSnapshot }).eq('id', matchId);
                        return { ok: !fallback.error, draft: draftSnapshot };
                    }

                    return { ok: true, draft: draftSnapshot };
                }

                // Unconditional update (setup, toss, undo, redraw, delete)
                const { error } = await client.from('matches').update({ draft: draftSnapshot }).eq('id', matchId);
                if (error) {
                    console.error('Supabase saveMatchDraft error:', error);
                    if (error.code === 'PGRST204' || (error.message && error.message.toLowerCase().includes('draft'))) {
                        hasDraftColumn = false;
                        console.warn('⚠️ Supabase matches table is missing "draft" column. Captains on mobiles will not see the War Room until the column is added in Supabase SQL Editor.');
                    }
                    return { ok: false, error };
                }
                hasDraftColumn = true;
                return { ok: true, draft: draftSnapshot };
            } catch (e) {
                console.warn('Draft saved locally (Supabase column may be pending):', e);
                return { ok: false, error: e };
            } finally {
                const count = (_inFlightDraftSaves.get(matchId) || 1) - 1;
                if (count <= 0) _inFlightDraftSaves.delete(matchId);
                else _inFlightDraftSaves.set(matchId, count);
            }
        });

        _draftSaveQueues.set(matchId, nextTask);
        return nextTask;
    }

    function isDraftColumnMissing() {
        return isLive() && hasDraftColumn === false;
    }

    return {
        init,
        isLive,
        isDraftColumnMissing,
        saveMatch,
        deleteMatch,
        savePlayer,
        fetchSinglePlayer,
        joinMatch,
        leaveMatch,
        adminAddPlayer,
        removePlayer,
        toggleLock,
        saveMatchDraft
    };
})();

// Auto-boot DB on script load
if (typeof window !== 'undefined') {
    window.DB = DB;
}
