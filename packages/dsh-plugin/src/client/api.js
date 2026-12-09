/**
 * HTTP client for the local gateway control API. Behaviour-identical
 * extraction of the fetch calls previously inlined in the React panel.
 */

const DEFAULT_API_BASE = 'http://127.0.0.1:18765';

async function fetchGatewayStatus() {
  const res = await fetch(DEFAULT_API_BASE + '/api/status', { cache: 'no-store' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

async function launchSessionRequest(siteId, sessionId) {
  const res = await fetch(DEFAULT_API_BASE + '/api/launch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ site: siteId, newTab: true, targetSessionId: sessionId }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
  return data;
}
