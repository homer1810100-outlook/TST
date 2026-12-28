import { t } from '../ui/dom.js?v=vf20261226f';

const DEFAULT_ORIGIN = 'http://127.0.0.1:8090';
const REQUIRED = ['media_stream', 'range', 'resolve'];

export function localAgentOrigin() {
  const configured = typeof window !== 'undefined' && window.__VF_AGENT_ORIGIN;
  return String(configured || DEFAULT_ORIGIN).replace(/\/$/, '');
}
export function localAgentToken() {
  return typeof window !== 'undefined' ? String(window.__VF_TOKEN || '') : '';
}

async function request(path, { token = true, ...options } = {}) {
  const headers = new Headers(options.headers || {});
  if (token) {
    const value = localAgentToken();
    if (!value) throw new Error(t('Локальный агент не подключён: отсутствует __VF_TOKEN.'));
    headers.set('Authorization', `Bearer ${value}`);
  }
  let response;
  try { response = await fetch(`${localAgentOrigin()}${path}`, { ...options, headers }); }
  catch (error) { throw new Error(`${t('Локальный агент недоступен')}: ${error.message}`); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = data.code || `http_${response.status}`;
    const error = new Error(`${code}: ${data.error || `HTTP ${response.status}`}`);
    error.code = code;
    error.status = response.status;
    error.endpoint = path.split('?')[0];
    throw error;
  }
  return data;
}

export async function checkLocalAgent() {
  const data = await request('/videoflow/v1/capabilities', { token: false });
  const major = String(data.api_version || '').split('.')[0];
  if (major !== '1' || !REQUIRED.every((feature) => data.features?.includes(feature))) {
    throw new Error(t('Версия локального агента несовместима с VideoFlow. Обновите агент.'));
  }
  return data;
}
export async function listRoots() { return request('/fs/roots'); }
export async function listDirectory(path) {
  return request(`/fs/list?${new URLSearchParams({ path })}`);
}
export async function resolveMedia(path) {
  const data = await request('/videoflow/v1/media/resolve', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }),
  });
  return { ...data, media_url: new URL(data.media_url, localAgentOrigin()).href };
}
