const moment = require('moment-timezone');

const SESSION_START_HOUR = 6;
const TIMEZONE = 'America/Santiago';

/**
 * Devuelve el inicio de la sesión actual como objeto moment.
 * La sesión comienza todos los días a las 06:00 AM hora de Chile.
 * Si la hora actual es anterior a las 06:00 AM, la sesión aún pertenece al día anterior.
 */
const getSessionStart = (now = new Date()) => {
  const m = moment(now).tz(TIMEZONE);
  const start = m
    .clone()
    .startOf('day')
    .hour(SESSION_START_HOUR)
    .minute(0)
    .second(0)
    .millisecond(0);

  if (m.isBefore(start)) {
    start.subtract(1, 'day');
  }

  return start;
};

module.exports = { getSessionStart };