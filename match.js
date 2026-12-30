// api/match.js — Maid Me a Favor
// Vercel serverless function: ranks helpers against a free-text request with Gemini.
// The API key lives only here, in process.env.GEMINI_API_KEY. The browser never sees it.

const MODEL = 'gemini-3.5-flash-lite';
const ALLOWED_ORIGIN = 'https://bassammostafa1.github.io';
const TIMEOUT_MS = 10000;
const MAX_HELPERS = 40;
const MAX_MATCHES = 8;
const MAX_QUERY_CHARS = 500;
const MAX_ABOUT_CHARS = 400;

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    matches: {
      type: 'array',
      description: 'Best fitting helpers first. At most 8.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'One of the given helper ids.' },
          score: { type: 'number', description: 'Fit score, 0 to 100.' },
          reason: { type: 'string', description: 'One short sentence in the language of the request.' }
        },
        required: ['id', 'score', 'reason']
      }
    }
  },
  required: ['matches']
};

function setCors(req, res) {
  const origin = req.headers.origin || '';
  if (origin === ALLOWED_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function asText(value, max) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function asList(value) {
  if (Array.isArray(value)) return value.map((v) => asText(v, 40)).filter(Boolean).slice(0, 8);
  const text = asText(value, 120);
  return text ? [text] : [];
}

// Keep only what ranking needs: no names, phones or addresses leave the browser.
function slimHelpers(helpers) {
  return helpers.map((h) => ({
    id: asText(h && h.id, 64),
    about: asText(h && h.about, MAX_ABOUT_CHARS),
    rating: Number.isFinite(Number(h && h.rating)) ? Number(h.rating) : null,
    distanceKm: Number.isFinite(Number(h && h.distanceKm)) ? Number(h.distanceKm) : null,
    languages: asList(h && h.languages),
    services: asList(h && h.services)
  })).filter((h) => h.id);
}

function buildPrompt(query, helpers) {
  return [
    'You rank domestic helpers for one client request.',
    'Use only the facts given below. Never invent a helper, a fact, a rating or a distance.',
    '',
    'Rules:',
    '1. Choose ids only from the provided list. Never invent an id.',
    '2. Rank by fit: the requested service first, then day/time, language, area, budget, then rating and distance.',
    '3. score is 0-100: 90+ when the helper clearly matches every stated need, 60-89 when a small part is missing, below 60 when it is a stretch. Leave out anyone who cannot do the requested service.',
    '4. reason is one short sentence in the same language as the request (Arabic for Arabic), at most 120 characters, naming the concrete facts that earned the score: language, distance, rating, service.',
    '5. Return at most ' + MAX_MATCHES + ' helpers, best first. If nothing fits, return an empty list.',
    '6. Never mention names, phone numbers or addresses.',
    '',
    'Client request:',
    '"""',
    query,
    '"""',
    '',
    'Helpers (JSON):',
    JSON.stringify(helpers)
  ].join('\n');
}

module.exports = async function handler(req, res) {
  setCors(req, res);

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    res.status(503).json({ error: 'not_configured', message: 'GEMINI_API_KEY is not set on the server.' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (err) {
      body = null;
    }
  }
  if (!body || typeof body !== 'object') {
    res.status(400).json({ error: 'bad_request', message: 'Send a JSON body.' });
    return;
  }

  const query = asText(body.query, MAX_QUERY_CHARS);
  if (!query) {
    res.status(400).json({ error: 'bad_request', message: 'query is required.' });
    return;
  }
  if (!Array.isArray(body.helpers) || body.helpers.length === 0) {
    res.status(400).json({ error: 'bad_request', message: 'helpers must be a non-empty array.' });
    return;
  }

  const helpers = slimHelpers(body.helpers.slice(0, MAX_HELPERS));
  if (helpers.length === 0) {
    res.status(400).json({ error: 'bad_request', message: 'No helper with an id.' });
    return;
  }

  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' + MODEL + ':generateContent';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  let upstream;
  let data = null;
  try {
    upstream = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: buildPrompt(query, helpers) }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
          responseSchema: RESPONSE_SCHEMA
        }
      })
    });
    data = await upstream.json().catch(() => null);
  } catch (err) {
    const timedOut = err && err.name === 'AbortError';
    res.status(timedOut ? 504 : 502).json({ error: timedOut ? 'timeout' : 'upstream_unreachable' });
    return;
  } finally {
    clearTimeout(timer);
  }

  if (!upstream.ok) {
    const quota = upstream.status === 429;
    const keyProblem = upstream.status === 400 || upstream.status === 401 || upstream.status === 403;
    res.status(quota ? 429 : 502).json({
      error: quota ? 'quota_exceeded' : keyProblem ? 'key_rejected' : 'upstream_error',
      upstreamStatus: upstream.status
    });
    return;
  }

  const candidate = data && data.candidates && data.candidates[0];
  const parts = (candidate && candidate.content && candidate.content.parts) || [];
  const text = parts.map((p) => (p && p.text) || '').join('');
  if (!text) {
    res.status(502).json({ error: 'empty_response' });
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    res.status(502).json({ error: 'bad_json' });
    return;
  }

  const allowed = new Set(helpers.map((h) => h.id));
  const seen = new Set();
  const matches = [];
  const raw = Array.isArray(parsed && parsed.matches) ? parsed.matches : [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = asText(item.id, 64);
    if (!allowed.has(id) || seen.has(id)) continue;
    seen.add(id);
    const score = Number(item.score);
    matches.push({
      id: id,
      score: Number.isFinite(score) ? Math.max(0, Math.min(100, Math.round(score))) : 0,
      reason: asText(item.reason, 160)
    });
    if (matches.length >= MAX_MATCHES) break;
  }

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json(matches);
};
