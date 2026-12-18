import { describe, expect, it } from 'vitest';
import {
  decodeMcpHeaderValue, mcpHttpStatus, requestEra, validateModernHeaders,
} from '../mcp-protocol';

const META = 'io.modelcontextprotocol/protocolVersion';
const body = (method: string, params: Record<string, unknown> = {}, version: string | null = '2026-07-28') => ({
  jsonrpc: '2.0', id: 3, method, params: version === null ? params : { ...params, _meta: { [META]: version } },
});
const headers = (values: Record<string, string>) => (name: string) => values[name.toLowerCase()];

describe('requestEra', () => {
  it('reads the era from _meta, with initialize always legacy', () => {
    expect(requestEra(body('tools/list'))).toEqual({ era: 'modern', version: '2026-07-28' });
    expect(requestEra(body('tools/list', {}, null))).toEqual({ era: 'legacy' });
    expect(requestEra(body('initialize'))).toEqual({ era: 'legacy' });
    expect(requestEra(body('tools/list', {}, '2025-06-18'))).toEqual({ era: 'unsupported', requested: '2025-06-18' });
    expect(requestEra(undefined)).toEqual({ era: 'legacy' });
  });
});

describe('validateModernHeaders', () => {
  const ok = { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'listItems' };

  it('passes when every mirrored header equals the body', () => {
    expect(validateModernHeaders(body('tools/call', { name: 'listItems' }), headers(ok))).toBeNull();
  });

  it('leaves legacy requests alone', () => {
    expect(validateModernHeaders(body('tools/call', { name: 'x' }, null), headers({}))).toBeNull();
    expect(validateModernHeaders(body('tools/call', { name: 'x' }, null), headers({ 'mcp-protocol-version': '2025-06-18' }))).toBeNull();
  });

  it.each([
    ['a missing version header', body('tools/call', { name: 'listItems' }), { ...ok, 'mcp-protocol-version': undefined }],
    ['a different version header', body('tools/call', { name: 'listItems' }), { ...ok, 'mcp-protocol-version': '2026-01-01' }],
    ['a modern header on a body without _meta', body('tools/call', { name: 'listItems' }, null), ok],
    ['a missing Mcp-Method', body('tools/call', { name: 'listItems' }), { ...ok, 'mcp-method': undefined }],
    ['a different Mcp-Method', body('tools/call', { name: 'listItems' }), { ...ok, 'mcp-method': 'tools/list' }],
    ['a missing Mcp-Name', body('tools/call', { name: 'listItems' }), { ...ok, 'mcp-name': undefined }],
    ['a different Mcp-Name', body('tools/call', { name: 'listItems' }), { ...ok, 'mcp-name': 'deleteItem' }],
    ['a malformed Base64 Mcp-Name', body('tools/call', { name: 'listItems' }), { ...ok, 'mcp-name': '=?base64?***?=' }],
  ])('rejects %s with -32020', (_label, payload, values) => {
    const result = validateModernHeaders(payload, headers(values as Record<string, string>));
    expect(result?.error?.code).toBe(-32020);
    expect(result?.id).toBe(3);
  });

  it('matches Mcp-Name against params.uri for resources/read', () => {
    const uri = 'lumibase://s/items/posts/1';
    const values = { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'resources/read', 'mcp-name': uri };
    expect(validateModernHeaders(body('resources/read', { uri }), headers(values))).toBeNull();
  });
});

describe('decodeMcpHeaderValue', () => {
  it('decodes the sentinel and refuses unsafe plain values', () => {
    expect(decodeMcpHeaderValue(`=?base64?${btoa(unescape(encodeURIComponent('Xin chào')))}?=`)).toBe('Xin chào');
    expect(decodeMcpHeaderValue('plain-name')).toBe('plain-name');
    expect(decodeMcpHeaderValue(' padded')).toBeNull();
    expect(decodeMcpHeaderValue('=?base64?not closed')).toBeNull();
  });
});

describe('mcpHttpStatus', () => {
  const err = (code: number) => ({ jsonrpc: '2.0' as const, id: 1, error: { code, message: 'x' } });
  it('maps modern protocol errors to 400/404 and keeps legacy at 200', () => {
    expect(mcpHttpStatus(err(-32020), 'modern')).toBe(400);
    expect(mcpHttpStatus(err(-32022), 'unsupported')).toBe(400);
    expect(mcpHttpStatus(err(-32601), 'modern')).toBe(404);
    expect(mcpHttpStatus(err(-32601), 'legacy')).toBe(200);
    expect(mcpHttpStatus(err(-32602), 'modern')).toBe(200);
    expect(mcpHttpStatus({ jsonrpc: '2.0', id: 1, result: {} }, 'modern')).toBe(200);
  });
});
