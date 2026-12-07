const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Sync-Pin',
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS },
  });
}

function isValidPin(pin) {
  return typeof pin === 'string' && /^[a-zA-Z0-9]{4,32}$/.test(pin);
}

function isValidDate(date) {
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function isValidReport(data) {
  return [data.name, data.s1, data.s3].every((value) => typeof value === 'string') &&
    [data.s2, data.s4].every((items) => Array.isArray(items) && items.every((item) => typeof item === 'string'));
}

async function handleSync(request, env, search) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: CORS_HEADERS });
  }

  const pin = request.headers.get('X-Sync-Pin');
  if (!isValidPin(pin)) {
    return jsonResponse({ error: 'invalid_pin' }, 400);
  }

  const legacyKey = `user:${pin}`;
  const prefix = `report:${pin}:`;
  const date = search.get('date');
  if (date !== null && !isValidDate(date)) return jsonResponse({ error: 'invalid_date' }, 400);

  if (search.has('history')) {
    if (request.method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
    const cursor = search.get('cursor') || undefined;
    const page = await env.SYNC_KV.list({ prefix, cursor });
    const dates = Object.fromEntries(page.keys.map(({ name, metadata }) => [name.slice(prefix.length), metadata?.updatedAt]));
    const legacy = !cursor && page.list_complete && page.keys.length === 0
      ? await env.SYNC_KV.get(legacyKey, 'json')
      : null;
    return jsonResponse({ dates, legacy, cursor: page.list_complete ? null : page.cursor });
  }

  const key = date ? prefix + date : legacyKey;

  if (request.method === 'GET') {
    const raw = await env.SYNC_KV.get(key);
    if (!raw) return jsonResponse({ data: null, updatedAt: null });
    const record = JSON.parse(raw);
    return jsonResponse({ data: record.data, updatedAt: record.updatedAt });
  }

  if (request.method === 'PUT') {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'invalid_json' }, 400);
    }

    const { data, updatedAt } = body || {};
    if (!data || typeof updatedAt !== 'string') {
      return jsonResponse({ error: 'missing_fields' }, 400);
    }
    if (date && (!isValidReport(data) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(updatedAt) || !Number.isFinite(Date.parse(updatedAt)))) {
      return jsonResponse({ error: 'invalid_report' }, 400);
    }

    const existingRaw = await env.SYNC_KV.get(key);
    if (existingRaw) {
      const existing = JSON.parse(existingRaw);
      if (date && existing.updatedAt === updatedAt && JSON.stringify(existing.data) === JSON.stringify(data)) {
        return jsonResponse({ ok: true, updatedAt });
      }
      if (existing.updatedAt > updatedAt || (date && existing.updatedAt === updatedAt)) {
        return jsonResponse(
          { error: 'conflict', data: existing.data, updatedAt: existing.updatedAt },
          409,
        );
      }
    }

    await env.SYNC_KV.put(key, JSON.stringify({ data, updatedAt }), date ? { metadata: { updatedAt } } : undefined);
    return jsonResponse({ ok: true, updatedAt });
  }

  return jsonResponse({ error: 'method_not_allowed' }, 405);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/sync') {
      return handleSync(request, env, url.searchParams);
    }
    return env.ASSETS.fetch(request);
  },
};
