/*
 * Finds how long each test chirp took to travel speaker > air > mic.
 * Returns the median in ms, or null when the chirps were not clearly heard.
 */
function analyseDelay(m) {
  var maxLag = Math.round(0.7 * m.sampleRate), n = m.chirp.length, found = [];
  var chirpEnergy = 0;
  for (var i = 0; i < n; i++) chirpEnergy += m.chirp[i] * m.chirp[i];

  m.starts.forEach(function (start) {
    var best = 0, bestLag = -1;
    for (var lag = 0; lag < maxLag; lag++) {
      var dot = 0, energy = 0, base = start + lag;
      for (var j = 0; j < n; j++) {
        var s = m.rec[base + j] || 0;
        dot += s * m.chirp[j];
        energy += s * s;
      }
      // 0..1 similarity, ignoring near-silence
      var score = energy > 1e-7 ? Math.abs(dot) / Math.sqrt(energy * chirpEnergy) : 0;
      if (score > best) { best = score; bestLag = lag; }
    }
    if (best > 0.35) found.push(bestLag);
  });

  if (found.length < 2) return null;
  found.sort(function (a, b) { return a - b; });
  // The chirps must agree with each other, or it was noise.
  var tolerance = 0.015 * m.sampleRate;
  for (var k = 1; k < found.length; k++) {
    if (found[k] - found[k - 1] <= tolerance) {
      return (found[k] + found[k - 1]) / 2 / m.sampleRate * 1000;
    }
  }
  return null;
}
if (typeof module !== 'undefined') module.exports = { analyseDelay: analyseDelay };
