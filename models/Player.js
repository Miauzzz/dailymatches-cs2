const mongoose = require('mongoose');

const matchSchema = new mongoose.Schema({
  mapName: { type: String, required: true },
  mode: { type: String, default: '' },
  playerTeamRounds: { type: Number, required: true },
  enemyTeamRounds: { type: Number, required: true },
  result: { type: String, enum: ['victoria', 'empate', 'derrota'], required: true },
  currentPremierPoints: { type: Number, default: null },
  pointsChange: { type: Number, default: null },
  playedAt: { type: Date, default: Date.now }
}, { _id: true });

const playerSchema = new mongoose.Schema({
  steamId64: { type: String, required: true, unique: true, index: true },
  nick: { type: String, default: '' },
  alias: { type: String, default: '' },
  matches: { type: [matchSchema], default: [] }
}, { timestamps: true });

module.exports = mongoose.model('Player', playerSchema);