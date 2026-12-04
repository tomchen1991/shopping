import { ApiError, readBytes } from './input.js';
import { availableTools, runTool } from './mcp-tools.js';

// Stateless Streamable HTTP: one JSON-RPC message per POST, JSON responses, no SSE stream/session.
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const encoder = new TextEncoder();
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = id => id === null || typeof id === 'string' || Number.isSafeInteger(id);

async function matches(token, secret) {
  if (!token || !secret) return false;
  // Hash both sides to fixed 32-byte digests so comparison stays constant-time for any token format.
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(token)),
    crypto.subtle.digest('SHA-256', encoder.encode(secret)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; ++i) diff |= x[i] ^ y[i];
  return diff === 0;
}

function acceptsJson(acceptHeader) {
  if (!acceptHeader || !acceptHeader.trim()) return true;
  const types = acceptHeader.toLowerCase().split(',').map(v => v.split(';')[0].trim());
  return types.includes('application/json') || types.includes('*/*') || types.includes('application/*');
}

export async function handleMcp(request, env, headers) {
  headers.set('Vary', 'Origin, Authorization, Accept, MCP-Protocol-Version');
  const origin = request.headers.get('Origin');
  if (origin) headers.set('Access-Control-Allow-Origin', origin);

  if (request.method === 'OPTIONS') {
    headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, MCP-Protocol-Version');
    return new Response(null, { headers, status: 204 });
  }

  const fail = (id, code, message, status = 200) => Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { headers, status });
  const accepted = () => new Response(null, { headers, status: 202 });

  const read = env.MCP_READ_TOKEN?.trim() || '';
  const write = env.MCP_WRITE_TOKEN?.trim() || '';
  if (!read && !write) {
    return fail(null, -32000, 'MCP credentials not configured', 503);
  }
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
  const canWrite = !!token && await matches(token, write);
  const canRead = canWrite || (!!token && await matches(token, read));
  if (!canRead) {
    headers.set('WWW-Authenticate', 'Bearer realm="order-room-mcp"');
    return fail(null, -32000, 'Bearer credential required', 401);
  }
  if (request.method !== 'POST') {
    headers.set('Allow', 'POST, OPTIONS');
    return fail(null, -32000, 'Use POST (no standalone SSE stream)', 405);
  }
  if (!acceptsJson(request.headers.get('Accept'))) {
    return fail(null, -32000, 'Accept must allow application/json', 406);
  }
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return fail(null, -32000, 'Content-Type must be application/json', 415);
  }

  let msg;
  try {
    const bytes = await readBytes(request, 32 * 1024);
    msg = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    if (error instanceof ApiError && error.status === 413) return fail(null, -32600, 'Payload too large', 413);
    return fail(null, -32700, 'Parse error', 400);
  }
  if (!object(msg) || msg.jsonrpc !== '2.0' || ('id' in msg && !validId(msg.id))) return fail(null, -32600, 'Invalid request', 400);
  const { id, method, params = {} } = msg;
  if ('result' in msg || 'error' in msg) {
    if (method !== undefined || id === undefined || ('result' in msg) === ('error' in msg) ||
        ('result' in msg ? !object(msg.result) : !object(msg.error) || !Number.isInteger(msg.error.code) || typeof msg.error.message !== 'string')) {
      return fail(null, -32600, 'Invalid response', 400);
    }
    return accepted();
  }
  if (typeof method !== 'string') return fail(null, -32600, 'Invalid request', 400);
  if (id === undefined) return accepted(); // Notifications (including initialized) never execute tools.
  if (!object(params)) return fail(id, -32602, 'Expected named parameters');
  const ok = result => Response.json({ jsonrpc: '2.0', id, result }, { headers });

  switch (method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : versions[0];
      return ok({
        protocolVersion: versions.includes(requested) ? requested : versions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'order-room', version: '1.0.0' },
      });
    }
    case 'ping': return ok({});
    case 'tools/list':
      if (params.cursor !== undefined) return fail(id, -32602, 'Unknown cursor');
      return ok({ tools: availableTools(canWrite).map(tool => tool.info) });
    case 'tools/call': {
      if (typeof params.name !== 'string' || (params.arguments !== undefined && !object(params.arguments))) return fail(id, -32602, 'Invalid tool call');
      const tool = availableTools(canWrite).find(tool => tool.info.name === params.name);
      if (!tool) return fail(id, -32602, 'Unknown or unavailable tool');
      try {
        const data = await runTool(tool, env.DB, params.arguments ?? {});
        return ok({ structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] });
      } catch (error) {
        if (error instanceof ApiError) {
          const data = { error: error.message, ...(error.field && { field: error.field }) };
          return ok({ isError: true, content: [{ type: 'text', text: JSON.stringify(data) }] });
        }
        console.error('MCP tool failed', tool.info.name, error?.name, error?.message);
        return fail(id, -32603, 'Internal error');
      }
    }
    default: return fail(id, -32601, 'Method not found');
  }
}
