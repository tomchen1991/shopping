import { ApiError } from './input.js';

const unavailable = () => new ApiError(503, 'auth_unavailable');
const invalid = () => new ApiError(401, 'session_invalid');
const formEncode = value => new URLSearchParams({ _: value }).toString().slice(2);
const keys = ['token_endpoint', 'userinfo_endpoint', 'introspection_endpoint', 'revocation_endpoint'];
const upstreamTimeoutMs = 10_000;
const retryableStatuses = new Set([502, 503, 504]);
let discovery;

function isLoopback(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

async function request(url, options, { retry = false } = {}) {
  for (let attempt = 0; ; ++attempt) {
    try {
      const response = await fetch(url, { ...options, redirect: 'manual', signal: AbortSignal.timeout(upstreamTimeoutMs) });
      if (retry && attempt === 0 && retryableStatuses.has(response.status)) {
        await response.body?.cancel?.().catch(() => {});
        continue;
      }
      return response;
    } catch (error) {
      if (retry && attempt === 0) continue;
      console.error('Auth upstream fetch failed', new URL(url).pathname, error?.name, error?.message);
      throw unavailable();
    }
  }
}

async function json(response) {
  try { return await response.json(); } catch (error) {
    console.error('Auth upstream invalid JSON', response.status, error?.name);
    throw unavailable();
  }
}

export function authProvider(env) {
  const { OIDC_ISSUER: issuer, OIDC_CLIENT_ID: client, OIDC_CLIENT_SECRET: secret } = env;
  let origin;
  try { origin = new URL(issuer); } catch {
    console.error('Auth misconfigured: invalid OIDC_ISSUER');
    throw unavailable();
  }
  const allowedProtocol = origin.protocol === 'https:' || (origin.protocol === 'http:' && isLoopback(origin.hostname));
  if (!allowedProtocol || origin.origin !== issuer || !client || !secret) {
    console.error('Auth misconfigured: OIDC env bindings incomplete');
    throw unavailable();
  }
  const basic = `Basic ${btoa(`${formEncode(client)}:${formEncode(secret)}`)}`;
  async function discover() {
    const res = await request(`${issuer}/.well-known/openid-configuration`, {}, { retry: true });
    if (!res.ok) {
      console.error('Auth discovery failed', res.status);
      throw unavailable();
    }
    const config = await json(res);
    if (config?.issuer !== issuer) {
      console.error('Auth discovery issuer mismatch');
      throw unavailable();
    }
    try {
      for (const key of keys) {
        const endpoint = new URL(config[key]);
        if (endpoint.origin !== issuer || endpoint.username || endpoint.password || endpoint.hash) throw unavailable();
      }
    } catch {
      console.error('Auth discovery endpoint validation failed');
      throw unavailable();
    }
    return config;
  }
  async function endpoint(key) {
    if (discovery?.issuer !== issuer || discovery.until <= Date.now()) {
      try {
        discovery = { issuer, until: Date.now() + 300_000, config: await discover() };
      } catch (error) {
        // Fall back to last known good discovery document on transient upstream blips.
        if (discovery?.issuer === issuer && discovery.config?.[key]) {
          console.warn('Auth discovery refresh failed, reusing cached config');
          discovery.until = Date.now() + 30_000;
          return discovery.config[key];
        }
        throw error;
      }
    }
    return discovery.config[key];
  }
  async function post(key, fields, options) {
    return request(await endpoint(key), {
      method: 'POST', headers: { Authorization: basic, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
    }, options);
  }
  async function userinfo(access) {
    const res = await request(await endpoint('userinfo_endpoint'), { headers: { Authorization: `Bearer ${access}` } }, { retry: true });
    if (res.status === 401 || res.status === 403) throw invalid();
    if (!res.ok) {
      console.error('Auth userinfo failed', res.status);
      throw unavailable();
    }
    if ((await json(res))?.sub !== 'owner') throw invalid();
  }
  async function token(fields, login) {
    const res = await post('token_endpoint', fields);
    if (res.status === 429) {
      const retry = res.headers.get('Retry-After');
      const error = new ApiError(429, 'auth_rate_limited');
      error.retryAfter = retry && (/^\d{1,10}$/.test(retry) || Number.isFinite(Date.parse(retry))) ? retry : '60';
      throw error;
    }
    if (!res.ok) {
      const errBody = res.status === 400 ? await res.json().catch(() => null) : null;
      if (res.status === 400 && errBody?.error === 'invalid_grant') {
        throw login ? new ApiError(401, 'invalid_code') : invalid();
      }
      console.error('Auth token endpoint failed', res.status, errBody?.error ?? '');
      throw unavailable();
    }
    const data = await json(res);
    const nextRefresh = typeof data.refresh_token === 'string' && data.refresh_token
      ? data.refresh_token
      : (!login && fields.refresh_token ? fields.refresh_token : '');
    if (data?.token_type?.toLowerCase?.() !== 'bearer' || typeof data.access_token !== 'string' || !data.access_token ||
        !nextRefresh || !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0) {
      console.error('Auth token response malformed');
      throw unavailable();
    }
    return { access: data.access_token, refresh: nextRefresh, expires: Date.now() + data.expires_in * 1000 };
  }
  return {
    login: code => token({ grant_type: 'urn:falsita:params:oauth:grant-type:totp', code, scope: 'openid profile' }, true),
    refresh: refresh_token => token({ grant_type: 'refresh_token', refresh_token }, false),
    userinfo,
    async check(tokens) {
      if (Date.now() < tokens.expires) return userinfo(tokens.access);
      const res = await post('introspection_endpoint', { token: tokens.refresh, token_type_hint: 'refresh_token' }, { retry: true });
      if (!res.ok) {
        console.error('Auth introspection failed', res.status);
        throw unavailable();
      }
      const data = await json(res);
      if (data?.active !== true || data.client_id !== client || data.sub !== 'owner') throw invalid();
    },
    async revoke(refresh) {
      const res = await post('revocation_endpoint', { token: refresh, token_type_hint: 'refresh_token' });
      if (!res.ok) {
        console.error('Auth revocation failed', res.status);
        throw unavailable();
      }
    },
  };
}
