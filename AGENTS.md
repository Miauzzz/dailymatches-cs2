# AGENTS.md

## Estado actual
Spec refactorizado a **matches embebidas dentro de cada Player** (colección `players`). El esquema anterior de colección `matches` separada quedó descartado. No hay `models/Match.js`. Estructura modular: `server.js`, `services/`, `models/`, `utils/`, `public/`.

## Objetivo
Widget para OBS que muestra en tiempo real las estadísticas de mis partidas de Counter-Strike 2 en formato Premier: puntos actuales, delta de sesión y últimas 5 partidas.

## Stack
- Backend: Node.js, Express, Socket.io, Axios, Moment-Timezone
- Base de datos: MongoDB Atlas con Mongoose
- Frontend widget: HTML, CSS (fondo transparente), JavaScript puro + cliente Socket.io
- Infraestructura: Azure App Service con WebSockets habilitados, CI desde GitHub

## Arquitectura (enfoque híbrido)

### Ingesta vía GSI
- `POST /gsi` recibe el JSON de CS2 en cada actualización de estado.
- Ignorar el spam de payloads y reaccionar **solo** cuando `map.phase` cambie a `gameover`.
- Filtrar por modo de juego: solo persistir partidas cuyo `map.mode` sea `competitive` o `premier` (insensible a mayúsculas). Descartar casual, deathmatch, wingman, etc.
- Modo `devtest`: activable mediante `POST /devtest` con `{ "enabled": true }` para capturar cualquier modo durante pruebas. Con `devtest` desactivado (default) se respeta el filtro de `competitive`/`premier`.
- Extraer `streamerId` (SteamID64) del payload con estrategia tolerante: preferir `provider.steamid` (cuenta que corre el juego), con fallback a `player.steamid`. `player` puede reflejar al jugador observado al spectatear, por lo que `provider` es la fuente confiable de identidad del streamer.
- Opcionalmente restringir por SteamID: si existe la variable de entorno `ALLOWED_STREAMER_IDS` (lista separada por comas), solo se procesan payloads de esos steamids. Esto evita que terceros usen la URL pública y contaminen la base de datos.
- Si no existe un documento `Player` para ese `streamerId`, se auto-crea con `nick = player.name` (o `streamerId` si no llega nombre). Así nunca se pierde una partida por falta de registro previo.
- Deduplicación por firma de partida `streamerId + mapName + playerTeamRounds + enemyTeamRounds`:
  - Caché en memoria (Set) para descartar repetidos en caliente.
  - Validar además contra la última partida guardada en MongoDB, de modo que un reinicio del backend no reprocese una partida ya persistida.
- Al detectar gameover calcular:
  - rondas del jugador
  - rondas del equipo enemigo
  - resultado (victoria / empate / derrota) según si el jugador jugó como T o CT

### API externa (solo Premier points)
- Tras gameover, **esperar 45 segundos** antes de consultar (tiempo para que el proveedor actualice el perfil).
- Servicio aislado en `services/cs2ApiService.js` basado en Axios.
- La URL del proveedor sale de la variable de entorno `CS2_API_URL`.
- La función expuesta es `getPremierPoints(streamerId)`; la construcción de la URL está centralizada en el servicio para ajustarla al proveedor real sin tocar el resto.
- Extraer únicamente el `cs_rating` (puntos Premier) actual del jugador.
- Toda la lógica encapsulada y aislada del resto del backend: cambiar de proveedor sin tocar el resto del código.
- Fallback ante fallo o ausencia de `cs_rating`:
  - Reintentar una vez tras 10 segundos; si sigue fallando, no abortar el flujo.
  - Guardar la partida con `currentPremierPoints` y `pointsChange` en `null` (partida válida pero puntos pendientes).
  - Emitir igual el evento por Socket.io, marcando `pointsStale: true` para que el widget mantenga los puntos anteriores e indique que los puntos están pendientes de actualización.

### Cálculo y persistencia
- Comparar el `cs_rating` recién obtenido contra el `currentPremierPoints` de la última partida con puntos no nulos dentro del array `matches` del Player.
- Calcular `pointsChange` como la diferencia.
- Hacer push del nuevo subdocumento `Match` al array `matches` del Player y, si supera **50** entradas, recortar a las últimas 50 (mantiene el balance de sesión correcto: nunca se pierden partidas del día actual).
- Guardar el documento `Player`.

### Endpoints auxiliares (admin/debug, sin auth)
- `GET /health` — estado de la app.
- `GET|POST /devtest` — ver/activar el modo devtest.
- `GET /players` — listado de players (steamId64, nick, alias, totalMatches).
- `GET /players/:steamId64` — estado completo de un player.
- `POST /players` — crear/actualizar player (steamId64, nick, alias).
- `PUT /players/:steamId64` — actualizar nick/alias.
- `POST /players/:steamId64/matches` — insertar partidas manualmente (una o un array). Útil para pruebas sin jugar.
- `DELETE /players/:steamId64/matches` — vaciar las partidas de un player.

### Emisión en tiempo real
- Emitir un evento por WebSockets (Socket.io) inmediatamente después de guardar la partida.
- El payload debe incluir los datos necesarios para actualizar el widget sin recargar la página.
- Aislamiento por usuario: usar rooms de Socket.io identificadas por `streamerId`; cada widget se suscribe únicamente a la room del streamer que quiere ver.
- Estado inicial al conectar: cuando un cliente se conecta (o se reconecta), el backend debe emitirle un evento con el estado actual — puntos actuales, últimas 5 partidas y balance de sesión — para que el widget renderice de inmediato sin esperar al próximo `gameover`.

## Lógica de sesión (reset diario)
- La sesión de puntos se reinicia todos los días a las **06:00 AM hora de Chile** (`America/Santiago`).
- Usar `moment-timezone` para calcular el inicio de sesión.
- Partidas jugadas antes de las 06:00 AM pertenecen a la sesión del día anterior.
- Cálculo aislado en `utils/session.js`.

## Esquema de datos — colección `players` (matches embebidas)
Player
- `steamId64`: String (SteamID64), requerido, único, indexado
- `nick`: String (resuelto desde GSI `player.name` o el `streamerId` si no llega)
- `alias`: String (opcional, override manual del nick; tiene prioridad sobre `nick`)
- `matches`: array de subdocumentos Match (máximo 50 entradas, se conservan las más recientes)

Match (subdocumento dentro de `matches`)
- `mapName`: String
- `mode`: String (modo de juego, ej. `competitive`, `premier`)
- `playerTeamRounds`: Number
- `enemyTeamRounds`: Number
- `result`: String, enum `['victoria', 'empate', 'derrota']`
- `currentPremierPoints`: Number (puede ser `null` si la API externa falló)
- `pointsChange`: Number (puede ser `null`)
- `playedAt`: Date, default `Date.now`

## Requisitos del widget (frontend OBS)
- Conectarse por Socket.io al backend.
- Recibir el `streamerId` a través de un parámetro de URL (ej. `?streamerId=...`) para suscribirse a la room de ese usuario y mostrar solo sus datos.
- Mostrar el `nick` del jugador (enviado por el backend; fallback al `streamerId` si no existe).
- Mostrar los puntos de Premier actuales.
- Mostrar el historial de las últimas 5 partidas: mapa, resultado en rondas (ej. `13-11`) y si fue victoria, empate o derrota.
- Mostrar el balance neto de puntos de la sesión actual, sumando `pointsChange` desde las 06:00 AM hora Chile de hoy.
- Fondo transparente, pensado para overlay en OBS.
- Verse bien y actualizarse sin parpadeos ni recargas de página.

## Reglas de trabajo
- Planear primero, implementar después.
- Arquitectura simple y modular: `server.js`, `services/`, `models/`, `utils/`, `public/`.
- No agregar autenticación, no usar frameworks de testing todavía.
- No sobre-diseñar: solo lo necesario para que esta fase funcione end-to-end.
- Toda dependencia de proveedor externo debe estar aislada en `services/cs2ApiService.js`.

## Archivos esperados
1. `server.js` — Express, Socket.io, endpoint `/gsi`, orquestación general.
2. `services/cs2ApiService.js` — llamada aislada con Axios a la API externa de Premier points (Leetify).
3. `models/Player.js` — esquema de Mongoose con matches embebidas (subdocumento Match).
4. `utils/session.js` — cálculo del inicio de sesión (06:00 AM America/Santiago) con moment-timezone.
5. `public/index.html` — widget OBS con conexión Socket.io y estilos de overlay.

## Entorno
Variables requeridas (cargar con `dotenv`):
- `MONGODB_URI`
- `PORT` (default `3000`)
- `CS2_API_URL`

## Comandos (reverificar contra `package.json`)
- Instalar: `npm install`
- Dev: `npm run dev` (espera `nodemon`)
- Start: `npm start`