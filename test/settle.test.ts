import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMockSdp } from '../src/index.js';

const KEY = 'SDP_test_key';
const CSV =
  'phone,id,amount,verification,paymentID\n' +
  '+254712345678,101,10,1990-01-02,sub-101\n' +
  '+254712345679,102,10,1991-03-04,sub-102\n' +
  '+254712345670,103,10,1992-05-06,sub-103\n';

let server: Server;
let base: string;

beforeEach(async () => {
  ({ server } = createMockSdp({ apiKey: KEY }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function call(method: string, path: string, body?: unknown, auth = true): Promise<Json> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (auth) headers['authorization'] = `Bearer ${KEY}`;
  const res = await fetch(base + path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: await res.json() };
}

async function startedDisbursement(): Promise<string> {
  const { json: d } = await call('POST', '/disbursements', {
    name: 'Nov payout',
    wallet_id: 'w1',
    asset_id: 'a1',
    registration_contact_type: 'PHONE_NUMBER',
    verification_field: 'DATE_OF_BIRTH',
  });
  const form = new FormData();
  form.set('file', new Blob([CSV], { type: 'text/csv' }), 'people.csv');
  await fetch(`${base}/disbursements/${d.id}/instructions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}` },
    body: form,
  });
  await call('PATCH', `/disbursements/${d.id}/status`, { status: 'STARTED' });
  return d.id as string;
}

describe('POST /__mock/settle', () => {
  it('settles pending payments and completes the disbursement', async () => {
    const id = await startedDisbursement();
    const res = await call('POST', '/__mock/settle', {});
    expect(res.json).toEqual({ succeeded: 3, failed: 0 });

    const payments = (await call('GET', '/payments')).json.data;
    expect(payments.every((p: Json) => p.status === 'SUCCESS')).toBe(true);
    expect(payments[0].stellar_transaction_id).toMatch(/^[0-9a-f]{64}$/);
    expect((await call('GET', `/disbursements/${id}`)).json.status).toBe('COMPLETED');
  });

  it('fails the payments it is told to fail', async () => {
    await startedDisbursement();
    const res = await call('POST', '/__mock/settle', { fail: ['sub-102'] });
    expect(res.json).toEqual({ succeeded: 2, failed: 1 });

    const failed = (await call('GET', '/payments?status=FAILED')).json.data;
    expect(failed).toHaveLength(1);
    expect(failed[0].external_payment_id).toBe('sub-102');
    expect(failed[0].stellar_transaction_id).toBe('');
  });

  it('can fail everything at once', async () => {
    await startedDisbursement();
    const res = await call('POST', '/__mock/settle', { outcome: 'FAILED' });
    expect(res.json).toEqual({ succeeded: 0, failed: 3 });
  });

  it('leaves payments alone until the disbursement is started', async () => {
    const { json: d } = await call('POST', '/disbursements', {
      name: 'Idle',
      wallet_id: 'w1',
      asset_id: 'a1',
      registration_contact_type: 'PHONE_NUMBER',
    });
    const res = await call('POST', '/__mock/settle', {});
    expect(res.json).toEqual({ succeeded: 0, failed: 0 });
    expect((await call('GET', `/disbursements/${d.id}`)).json.status).toBe('DRAFT');
  });

  it('needs the api key like everything else', async () => {
    expect((await call('POST', '/__mock/settle', {}, false)).status).toBe(401);
  });
});

describe('GET /payments date filters', () => {
  it('accepts a calendar date', async () => {
    expect((await call('GET', '/payments?created_at_after=2026-12-01')).status).toBe(200);
  });

  it('rejects a full timestamp the way the real platform does', async () => {
    const res = await call('GET', '/payments?created_at_after=2026-12-01T00:00:00.000Z');
    expect(res.status).toBe(400);
    expect(res.json.extras.created_at_after).toContain('YYYY-MM-DD');
  });
});
