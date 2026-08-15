require('dotenv').config();
const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mongoose = require('mongoose');

const Player = require('./models/Player');
const { getSessionStart } = require('./utils/session');
const { getPremierPoints } = require('./services/cs2ApiService');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const processedSignatures = new Set();
const lastSeen = new Map();
const MAX_MATCHES = 50;
const ALLOWED_MODES = ['competitive', 'premier'];
let devTestEnabled = process.env.DEVTEST === 'true';
const ALLOWED_STREAMER_IDS = process.env.ALLOWED_STREAMER_IDS
  ? new Set(process.env.ALLOWED_STREAMER_IDS.split(',').map(s => s.trim()))
  : null;

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.get('/devtest', (req, res) => {
  res.json({ devTestEnabled });
});

app.post('/devtest', (req, res) => {
  const enabled = req.body?.enabled;
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ error: 'enabled debe ser un booleano' });
  }
  devTestEnabled = enabled;
  console.log(`[DevTest] Modo devtest ${devTestEnabled ? 'ACTIVADO' : 'DESACTIVADO'}`);
  res.json({ devTestEnabled });
});

app.get('/players', async (req, res) => {
  try {
    const players = await Player.find({}, { steamId64: 1, nick: 1, alias: 1, matches: 1 }).lean();
    const summary = players.map(p => ({
      steamId64: p.steamId64,
      nick: p.nick,
      alias: p.alias,
      totalMatches: p.matches?.length || 0,
      lastMatchAt: p.matches?.[p.matches.length - 1]?.playedAt || null
    }));
    res.json(summary);
  } catch (err) {
    console.error('[Admin] Error listando players:', err);
    res.status(500).json({ error: 'Error listando players' });
  }
});

app.get('/players/:steamId', async (req, res) => {
  try {
    const state = await getStreamerState(req.params.steamId);
    res.json(state);
  } catch (err) {
    console.error('[Admin] Error obteniendo player:', err);
    res.status(500).json({ error: 'Error obteniendo player' });
  }
});

app.post('/players', async (req, res) => {
  try {
    const { steamId64, nick, alias } = req.body;
    if (!steamId64 || typeof steamId64 !== 'string') {
      return res.status(400).json({ error: 'steamId64 es requerido' });
    }

    let player = await Player.findOne({ steamId64 });
    if (!player) {
      player = await Player.create({ steamId64, nick: nick || '', alias: alias || '' });
    } else {
      if (nick !== undefined) player.nick = nick;
      if (alias !== undefined) player.alias = alias;
      await player.save();
    }

    const state = await getStreamerState(steamId64);
    io.to(steamId64).emit('initialState', state);
    res.json({ ok: true, state });
  } catch (err) {
    console.error('[Admin] Error creando/actualizando player:', err);
    res.status(500).json({ error: 'Error creando/actualizando player' });
  }
});

app.post('/players/:steamId64/matches', async (req, res) => {
  try {
    const { steamId64 } = req.params;
    const input = Array.isArray(req.body) ? req.body : [req.body];

    const validResults = ['victoria', 'empate', 'derrota'];
    const matches = [];
    for (const m of input) {
      if (!m || typeof m.mapName !== 'string' || !validResults.includes(m.result) ||
          typeof m.playerTeamRounds !== 'number' || typeof m.enemyTeamRounds !== 'number') {
        return res.status(400).json({
          error: 'Cada match requiere mapName (string), playerTeamRounds (number), enemyTeamRounds (number) y result (victoria|empate|derrota)'
        });
      }
      const playedAt = m.playedAt && !Number.isNaN(new Date(m.playedAt).getTime())
        ? new Date(m.playedAt)
        : new Date();
      matches.push({
        mapName: m.mapName,
        mode: m.mode || '',
        playerTeamRounds: m.playerTeamRounds,
        enemyTeamRounds: m.enemyTeamRounds,
        result: m.result,
        currentPremierPoints: m.currentPremierPoints ?? null,
        pointsChange: m.pointsChange ?? null,
        playedAt
      });
    }

    let player = await Player.findOne({ steamId64 });
    if (!player) {
      player = await Player.create({ steamId64, nick: '', alias: '' });
    }

    player.matches.push(...matches);
    if (player.matches.length > MAX_MATCHES) {
      player.matches = player.matches.slice(-MAX_MATCHES);
    }
    await player.save();

    const state = await getStreamerState(steamId64);
    io.to(steamId64).emit('initialState', state);
    res.json({ ok: true, added: matches.length, state });
  } catch (err) {
    console.error('[Admin] Error agregando matches:', err);
    res.status(500).json({ error: 'Error agregando matches' });
  }
});

app.delete('/players/:steamId64/matches', async (req, res) => {
  try {
    const { steamId64 } = req.params;
    const player = await Player.findOne({ steamId64 });
    if (!player) {
      return res.status(404).json({ error: 'Player no encontrado' });
    }
    player.matches = [];
    await player.save();

    const state = await getStreamerState(steamId64);
    io.to(steamId64).emit('initialState', state);
    res.json({ ok: true, state });
  } catch (err) {
    console.error('[Admin] Error limpiando matches:', err);
    res.status(500).json({ error: 'Error limpiando matches' });
  }
});

app.put('/players/:steamId64', async (req, res) => {
  try {
    const { steamId64 } = req.params;
    const { nick, alias } = req.body;

    let player = await Player.findOne({ steamId64 });
    if (!player) {
      return res.status(404).json({ error: 'Player no encontrado' });
    }

    if (nick !== undefined) player.nick = nick;
    if (alias !== undefined) player.alias = alias;
    await player.save();

    const state = await getStreamerState(steamId64);
    io.to(steamId64).emit('initialState', state);
    res.json({ ok: true, state });
  } catch (err) {
    console.error('[Admin] Error actualizando player:', err);
    res.status(500).json({ error: 'Error actualizando player' });
  }
});

function extractStreamerId(payload) {
  // provider.steamid = cuenta que corre el juego (siempre el streamer local).
  // player.steamid = jugador observado (varia al spectatear). Usamos provider como fuente de verdad.
  return payload?.provider?.steamid || payload?.player?.steamid || null;
}

function extractRounds(payload) {
  const map = payload?.map || {};
  const ct = map?.team_ct?.score ?? map?.teamct?.score ?? map?.team_ct_score;
  const t = map?.team_t?.score ?? map?.teamt?.score ?? map?.team_t_score;
  return { ct, t };
}

function calculateResult(playerTeamRounds, enemyTeamRounds) {
  if (playerTeamRounds > enemyTeamRounds) return 'victoria';
  if (playerTeamRounds === enemyTeamRounds) return 'empate';
  return 'derrota';
}

function buildSignature(streamerId, mapName, playerTeamRounds, enemyTeamRounds) {
  return `${streamerId}:${mapName}:${playerTeamRounds}:${enemyTeamRounds}`;
}

async function getStreamerState(streamerId) {
  const player = await Player.findOne({ steamId64: streamerId });

  if (!player) {
    return { streamerId, nick: streamerId, currentPoints: null, previousSessionPoints: null, pointsStale: false, sessionDelta: 0, matches: [] };
  }

  const all = player.matches || [];
  const sessionStartMs = getSessionStart().toDate().getTime();

  const sessionMatches = all.filter(m => m.playedAt && new Date(m.playedAt).getTime() >= sessionStartMs);
  const previousSessionMatches = all.filter(m => m.playedAt && new Date(m.playedAt).getTime() < sessionStartMs);

  const sessionDelta = sessionMatches.reduce((sum, m) => sum + (m.pointsChange || 0), 0);

  const latest = all[all.length - 1];
  const currentPoints = latest?.currentPremierPoints ?? null;
  const pointsStale = latest?.currentPremierPoints === null;

  const lastPreviousMatch = previousSessionMatches[previousSessionMatches.length - 1];
  const previousSessionPoints = lastPreviousMatch?.currentPremierPoints ?? null;

  const last5 = all.slice(-5).reverse();

  return { streamerId, nick: player.alias || player.nick || streamerId, currentPoints, previousSessionPoints, pointsStale, sessionDelta, matches: last5 };
}

async function processGsiPayload(payload) {
  const streamerId = extractStreamerId(payload);
  if (!streamerId) {
    console.warn('[GSI] Payload sin steamid identificable');
    return;
  }

  const playerSteamId = payload?.player?.steamid;
  const playerName = payload?.player?.name;
  const mapPhase = payload?.map?.phase;
  const mapName = payload?.map?.name;

  if (ALLOWED_STREAMER_IDS && !ALLOWED_STREAMER_IDS.has(streamerId)) {
    console.warn(`[GSI] SteamID ${streamerId}${playerName ? ` (${playerName})` : ''} no está en ALLOWED_STREAMER_IDS. fase=${mapPhase || '?'} mapa=${mapName || '?'}. Payload ignorado.`);
    return;
  }

  // player refleja al jugador observado. Solo confiamos en team/name cuando el player es el streamer local (esta vivo).
  const isLocalPlayer = !!playerSteamId && playerSteamId === streamerId;
  if (playerSteamId && !isLocalPlayer) {
    console.log(`[GSI] Spectating detectado para ${streamerId}: observando a ${playerName || playerSteamId}`);
  }

  const playerTeam = isLocalPlayer ? payload?.player?.team : null;
  const mode = payload?.map?.mode;
  const { ct, t } = extractRounds(payload);

  if (mapName && playerTeam && mode && ct !== undefined && t !== undefined) {
    lastSeen.set(streamerId, { mapName, playerTeam, mode, ct, t });
  }

  if (isLocalPlayer && playerName) {
    const seen = lastSeen.get(streamerId) || {};
    lastSeen.set(streamerId, { ...seen, playerName });
  }

  const phase = payload?.map?.phase;
  if (phase !== 'gameover') return;

  const cached = lastSeen.get(streamerId) || {};

  const finalMapName = mapName || cached.mapName;
  const finalPlayerTeam = playerTeam || cached.playerTeam;
  const finalMode = mode || cached.mode;
  const finalCt = ct ?? cached.ct;
  const finalT = t ?? cached.t;

  const normalizedMode = finalMode?.toLowerCase?.();
  if (!ALLOWED_MODES.includes(normalizedMode)) {
    if (!devTestEnabled) {
      console.warn(`[GSI] gameover ignorado: modo '${finalMode}' no permitido (solo ${ALLOWED_MODES.join('/')})`);
      return;
    }
    console.log(`[GSI] DevTest activo: capturando modo '${finalMode}' que normalmente se ignoraría`);
  }

  if (!finalMapName || !finalPlayerTeam) {
    console.warn('[GSI] gameover sin mapName o player.team (incluso con cache)');
    console.warn('[GSI] Payload rechazado:', JSON.stringify({ map: payload?.map, player: payload?.player }));
    return;
  }

  if (finalCt === undefined || finalT === undefined) {
    console.warn('[GSI] gameover sin scores de equipos (incluso con cache)');
    return;
  }

  const playerTeamRounds = finalPlayerTeam === 'CT' ? finalCt : finalT;
  const enemyTeamRounds = finalPlayerTeam === 'CT' ? finalT : finalCt;
  const result = calculateResult(playerTeamRounds, enemyTeamRounds);

  const signature = buildSignature(streamerId, finalMapName, playerTeamRounds, enemyTeamRounds);
  if (processedSignatures.has(signature)) return;

  const resolvedNick = payload?.player?.name || cached.playerName;

  let player = await Player.findOne({ steamId64: streamerId });
  if (!player) {
    player = await Player.create({
      steamId64: streamerId,
      nick: resolvedNick || streamerId
    });
  } else if (resolvedNick && player.nick === streamerId) {
    player.nick = resolvedNick;
    await player.save();
  }

  const last = player.matches[player.matches.length - 1];
  if (last &&
      last.mapName === finalMapName &&
      last.playerTeamRounds === playerTeamRounds &&
      last.enemyTeamRounds === enemyTeamRounds) {
    processedSignatures.add(signature);
    return;
  }

  processedSignatures.add(signature);

  // DEBUG: dump del map crudo para verificar el valor exacto de map.mode en CS2 (Premier vs Competitive)
  console.log(`[GSI][DEBUG] map crudo para ${streamerId}:`, JSON.stringify(payload?.map || {}));
  console.log(`[GSI] Partida finalizada detectada para ${streamerId}: ${finalMapName} ${playerTeamRounds}-${enemyTeamRounds} (${result})`);

  await new Promise(resolve => setTimeout(resolve, 45000));

  const currentPremierPoints = await getPremierPoints(streamerId);
  let pointsChange = null;
  let pointsStale = false;

  if (currentPremierPoints !== null) {
    const previousMatch = [...player.matches].reverse().find(m => m.currentPremierPoints !== null);
    const previousPoints = previousMatch?.currentPremierPoints;
    pointsChange = previousPoints !== undefined && previousPoints !== null
      ? currentPremierPoints - previousPoints
      : 0;
  } else {
    pointsStale = true;
  }

  player.matches.push({
    mapName: finalMapName,
    mode: normalizedMode || finalMode || '',
    playerTeamRounds,
    enemyTeamRounds,
    result,
    currentPremierPoints,
    pointsChange
  });
  if (player.matches.length > MAX_MATCHES) {
    player.matches = player.matches.slice(-MAX_MATCHES);
  }
  await player.save();

  console.log(`[GSI] Partida guardada para ${streamerId}. pointsStale=${pointsStale}`);

  const state = await getStreamerState(streamerId);
  io.to(streamerId).emit('matchUpdate', { ...state, pointsStale });
}

app.post('/gsi', async (req, res) => {
  res.status(200).send('ok');

  try {
    await processGsiPayload(req.body);
  } catch (err) {
    console.error('[GSI] Error procesando payload:', err);
  }
});

io.on('connection', (socket) => {
  console.log('[Socket] Cliente conectado');

  socket.on('subscribe', async (streamerId) => {
    try {
      if (!streamerId || typeof streamerId !== 'string') {
        socket.emit('error', { error: 'streamerId inválido' });
        return;
      }

      socket.join(streamerId);
      console.log(`[Socket] Cliente suscrito a room ${streamerId}`);

      const state = await getStreamerState(streamerId);
      socket.emit('initialState', state);
    } catch (err) {
      console.error('[Socket] Error en subscribe:', err);
      socket.emit('error', { error: 'Error cargando estado inicial' });
    }
  });

  socket.on('disconnect', () => {
    console.log('[Socket] Cliente desconectado');
  });
});

app.use((err, req, res, next) => {
  console.error('[Express] Error:', err);
  res.status(500).json({ error: err.message || 'Error interno del servidor' });
});

async function connectDB() {
  await mongoose.connect(process.env.MONGODB_URI);
  console.log('[DB] MongoDB conectado');
}

connectDB()
  .then(() => {
    server.listen(PORT, () => {
      console.log(`[Server] Escuchando en http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('[DB] Error conectando a MongoDB:', err.message);
    process.exit(1);
  });