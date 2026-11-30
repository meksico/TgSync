const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function normalizeLsAddress(lsAddress) {
  return String(lsAddress ?? '').trim().replace(/^http:\/\//i, '').replace(/\/+$/, '');
}

export function isLoopbackAddress(lsAddress) {
  const clean = normalizeLsAddress(lsAddress);
  if (!clean || /^https:/i.test(clean) || clean.includes('/') || clean.includes('@')) {
    return false;
  }
  try {
    const parsed = new URL(`http://${clean}`);
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      return false;
    }
    const port = Number.parseInt(parsed.port, 10);
    return Number.isInteger(port) && port >= 1 && port <= 65535;
  } catch {
    return false;
  }
}

export function createConversationClient({
  lsAddress,
  csrfToken,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanAddress = normalizeLsAddress(lsAddress);
  if (!isLoopbackAddress(cleanAddress)) {
    throw new Error(`Refusing non-loopback Antigravity LS address: ${cleanAddress || '(empty)'}`);
  }
  const token = String(csrfToken ?? '').trim();
  if (!token) {
    throw new Error('ANTIGRAVITY_CSRF_TOKEN is missing');
  }

  async function callService(method, body = {}, timeoutMs = 15_000) {
    const url = `http://${cleanAddress}/product.v1.ConversationService/${method}`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': token,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const rawText = await res.text();
    let payload = {};
    if (rawText) {
      try {
        payload = JSON.parse(rawText);
      } catch {
        throw new Error(`ConversationService.${method} returned non-JSON (HTTP ${res.status})`);
      }
    }

    if (!res.ok) {
      const msg = payload?.message || payload?.error || `ConversationService.${method} failed (HTTP ${res.status})`;
      const err = new Error(msg);
      err.statusCode = res.status;
      throw err;
    }

    return payload;
  }

  return {
    createConversation({ projectId, title, model = 'flash', tags = ['tgsync'], promptText } = {}) {
      return callService('CreateConversation', {
        ...(projectId ? { projectId } : {}),
        ...(title ? { title } : {}),
        model,
        tags,
        ...(promptText ? { prompt: [{ text: promptText }] } : {}),
      });
    },

    listConversations({ projectId, pageSize = 20, tags } = {}) {
      return callService('ListConversations', {
        pageSize,
        includeArchived: false,
        ...(projectId ? { projectId } : {}),
        ...(Array.isArray(tags) && tags.length > 0 ? { tags } : {}),
      });
    },

    getConversation({ conversationId }) {
      return callService('GetConversation', { conversationId });
    },
  };
}
