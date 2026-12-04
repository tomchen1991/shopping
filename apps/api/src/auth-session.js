import { authProvider } from './auth-provider.js';
import { ApiError } from './input.js';

export const idleMs = 24 * 60 * 60 * 1000;
const verifyCacheMs = 30_000;
const unavailable = () => new ApiError(503, 'auth_unavailable');
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function encryptionKey(env) {
  const secret = env.AUTH_SESSION_KEY;
  if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/i.test(secret)) {
    console.error('Auth misconfigured: invalid AUTH_SESSION_KEY');
    throw unavailable();
  }
  return crypto.subtle.importKey('raw', Uint8Array.from(secret.match(/../g), pair => parseInt(pair, 16)), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export class AuthSession {
  constructor(state, env) {
    this.state = state;
    this.storage = state.storage;
    this.aad = encoder.encode(state.id.toString());
    this.env = env;
    this.tail = Promise.resolve();
    this.verifiedUntil = 0;
  }

  serial(operation) {
    const result = this.tail.then(operation);
    this.tail = result.then(() => {}, () => {});
    this.state.waitUntil(this.tail);
    return result;
  }

  async save(key, tokens) {
    const deadline = Date.now() + idleMs;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: this.aad }, key,
      encoder.encode(JSON.stringify({ tokens, deadline })));
    // Set the alarm first so a persisted session always has an expiry cleanup.
    await this.storage.setAlarm(deadline);
    await this.storage.put('session', { iv, ciphertext });
    this.verifiedUntil = Math.min(Date.now() + verifyCacheMs, deadline);
  }

  async load(key) {
    const encrypted = await this.storage.get('session');
    if (!encrypted) return null;
    let payload;
    try {
      payload = JSON.parse(decoder.decode(await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: encrypted.iv, additionalData: this.aad,
      }, key, encrypted.ciphertext)));
    } catch (error) {
      // Key rotated or corrupted ciphertext: drop cleanly so user gets 401 instead of permanent 503.
      console.warn('AuthSession decrypt failed, dropping unreadable session', error?.name);
      this.verifiedUntil = 0;
      await this.storage.delete('session');
      return null;
    }
    const { tokens, deadline } = payload;
    if (Date.now() < deadline) return tokens;
    this.verifiedUntil = 0;
    await this.storage.delete('session');
    return null;
  }

  alarm() {
    return this.serial(async () => {
      try {
        await this.load(await encryptionKey(this.env));
      } catch (error) {
        console.warn('AuthSession alarm cleanup failed', error?.name);
      }
    });
  }

  async handle(action, request) {
    try {
      if (action === '/logout') {
        this.verifiedUntil = 0;
        let tokens;
        try { tokens = await this.load(await encryptionKey(this.env)); } catch {
          await this.storage.delete('session');
          return { remoteRevoked: false };
        }
        if (!tokens) return { remoteRevoked: null };
        await this.storage.delete('session');
        try {
          await authProvider(this.env).revoke(tokens.refresh);
          return { remoteRevoked: true };
        } catch {
          return { remoteRevoked: false };
        }
      }
      const key = await encryptionKey(this.env);
      const auth = authProvider(this.env);
      if (action === '/login') {
        const { code } = await request.json();
        const tokens = await auth.login(code);
        try {
          await auth.userinfo(tokens.access);
          await this.save(key, tokens);
        } catch (error) {
          await auth.revoke(tokens.refresh).catch(() => {});
          throw error;
        }
        return { subject: 'owner' };
      }
      const tokens = await this.load(key);
      if (!tokens) throw new ApiError(401, 'session_invalid');
      if (action === '/activity') {
        let next;
        try {
          next = await auth.refresh(tokens.refresh);
        } catch (error) {
          // Only drop local session when upstream explicitly rejected the refresh token (401).
          // Transient 5xx/timeouts/429 keep the existing session intact instead of logging the user out.
          if (error instanceof ApiError && error.status === 401) {
            this.verifiedUntil = 0;
            await this.storage.delete('session');
          }
          throw error;
        }
        // Persist rotated tokens immediately before userinfo so a transient userinfo blip cannot lose the new RT.
        await this.save(key, next);
        try {
          await auth.userinfo(next.access);
        } catch (error) {
          if (error instanceof ApiError && error.status === 401) {
            this.verifiedUntil = 0;
            await this.storage.delete('session');
            await auth.revoke(next.refresh).catch(() => {});
            throw error;
          }
          console.warn('AuthSession userinfo check after refresh transiently failed; keeping rotated session');
        }
      } else if (action === '/check') {
        try {
          await auth.check(tokens);
          this.verifiedUntil = Date.now() + verifyCacheMs;
        } catch (error) {
          this.verifiedUntil = 0;
          if (error instanceof ApiError && error.status === 401) await this.storage.delete('session');
          throw error;
        }
      } else {
        throw new ApiError(404, 'not_found');
      }
      return { subject: 'owner' };
    } catch (error) {
      if (!(error instanceof ApiError)) {
        console.error('AuthSession unexpected error', action, error?.name, error?.message);
      }
      const safe = error instanceof ApiError ? error : unavailable();
      return { error: safe.message, status: safe.status, retryAfter: safe.retryAfter };
    }
  }

  async fetch(request) {
    const action = new URL(request.url).pathname;
    if (action === '/logout') {
      this.activity = undefined;
      this.checking = undefined;
      this.verifiedUntil = 0;
    }
    if (action === '/activity') {
      if (!this.activity) {
        const job = this.serial(() => this.handle(action, request));
        this.activity = job;
        job.then(() => { if (this.activity === job) this.activity = undefined; });
      }
      return Response.json(await this.activity);
    }
    if (action === '/check' || action === '/verify') {
      if (action === '/verify' && Date.now() < this.verifiedUntil && !this.activity && !this.checking) {
        return Response.json({ subject: 'owner' });
      }
      if (!this.checking) {
        const job = this.serial(() => this.handle('/check', request));
        this.checking = job;
        job.then(() => { if (this.checking === job) this.checking = undefined; });
      }
      return Response.json(await this.checking);
    }
    return Response.json(await this.serial(() => this.handle(action, request)));
  }
}
