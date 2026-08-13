const axios = require('axios');

const RETRY_DELAY_MS = 10000;
const REQUEST_TIMEOUT_MS = 10000;

/**
 * Construye la URL del proveedor para un streamer específico.
 * Proveedor por defecto: Leetify public API.
 */
const buildUrl = (streamerId) => {
  const base = process.env.CS2_API_URL;
  if (!base) throw new Error('CS2_API_URL no está configurada');
  return `${base}/${streamerId}`;
};

/**
 * Extrae el Premier CS Rating de la respuesta de Leetify.
 * En Leetify, rankType === 11 indica partidas Premier; skillLevel son los puntos.
 * Ignoramos skillLevel === 0 porque significa que Leetify aún no sincronizó el rating.
 */
const extractRating = (responseData) => {
  const games = responseData?.games || [];
  const premierGames = games.filter(
    (game) => game.rankType === 11 && game.skillLevel > 0
  );
  return premierGames.length ? Number(premierGames[0].skillLevel) : null;
};

const fetchRating = async (streamerId) => {
  const url = buildUrl(streamerId);
  const headers = {};

  // Opcional: clave pública de Leetify para rate limits más altos.
  // Sin ella, la API pública funciona igual para uso personal.
  if (process.env.LEETIFY_API_KEY) {
    headers['_leetify_key'] = process.env.LEETIFY_API_KEY;
  }

  const response = await axios.get(url, { headers, timeout: REQUEST_TIMEOUT_MS });
  const rating = extractRating(response.data);

  if (rating === null || rating === undefined) {
    throw new Error('cs_rating no encontrado en la respuesta');
  }

  return Number(rating);
};

/**
 * Consulta los puntos Premier actuales de un streamer.
 * Reintenta una vez tras 10 segundos; si falla, devuelve null.
 */
const getPremierPoints = async (streamerId) => {
  try {
    return await fetchRating(streamerId);
  } catch (error) {
    console.error(`[cs2ApiService] Error consultando puntos para ${streamerId}:`, error.message);

    await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));

    try {
      return await fetchRating(streamerId);
    } catch (retryError) {
      console.error(`[cs2ApiService] Reintento fallido para ${streamerId}:`, retryError.message);
      return null;
    }
  }
};

module.exports = { getPremierPoints, buildUrl, extractRating };