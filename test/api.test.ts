import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMockSdp } from '../src/index.js';
import type { Server } from 'node:http';

const KEY = 'SDP_test_key';
const CSV =
  'phone,id,amount,verification,paymentID\n' +
  '+254712345678,101,12.5,1990-01-02,sub-101\n' +
  '+254712345679,102,12.5,1991-03-04,sub-102\n';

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

async function call(
  method: string,
  path: string,
  body?: unknown,
  key: string | null = KEY,
): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (key) headers['authorization'] = `Bearer ${key}`;
  const res = await fetch(base + path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: await res.json() };
}

async function upload(id: string, csv: string, filename = 'people.csv'): Promise<Response> {
  const form = new FormData();
  form.set('file', new Blob([csv], { type: 'text/csv' }), filename);
  return fetch(`${base}/disbursements/${id}/instructions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}` },
    body: form,
  });
}

async function create(name = 'Nov payout'): Promise<Json> {
  const res = await call('POST', '/disbursements', {
    name,
    wallet_id: 'w1',
    asset_id: 'a1',
    registration_contact_type: 'PHONE_NUMBER',
    verification_field: 'DATE_OF_BIRTH',
  });
  expect(res.status).toBe(201);
  return res.json;
}

describe('auth', () => {
  it('rejects a missing, malformed or wrong key', async () => {
    expect((await call('GET', '/payments', undefined, null)).status).toBe(401);
    expect((await call('GET', '/payments', undefined, 'not-an-sdp-key')).status).toBe(401);
    expect((await call('GET', '/payments', undefined, 'SDP_other')).status).toBe(401);
    expect((await call('GET', '/payments')).status).toBe(200);
  });

  it('leaves the health check open', async () => {
    const res = await call('GET', '/health', undefined, null);
    expect(res.status).toBe(200);
  });
});

describe('disbursements', () => {
  it('creates a draft disbursement', async () => {
    const d = await create();
    expect(d.status).toBe('DRAFT');
    expect(d.registration_contact_type).toBe('PHONE_NUMBER');
    expect((await call('GET', `/disbursements/${d.id}`)).json.name).toBe('Nov payout');
  });

  it('validates the request and refuses duplicate names', async () => {
    const bad = await call('POST', '/disbursements', {
      name: '',
      registration_contact_type: 'FAX',
      verification_field: 'SHOE_SIZE',
    });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.json.extras.validation_errors).sort()).toEqual([
      'asset_id',
      'name',
      'registration_contact_type',
      'verification_field',
      'wallet_id',
    ]);

    await create();
    const again = await call('POST', '/disbursements', {
      name: 'Nov payout',
      wallet_id: 'w1',
      asset_id: 'a1',
      registration_contact_type: 'EMAIL',
    });
    expect(again.status).toBe(409);
  });

  it('returns 404 for an unknown disbursement', async () => {
    expect((await call('GET', '/disbursements/nope')).status).toBe(404);
  });
});

describe('instructions', () => {
  it('moves the disbursement to READY and creates payments', async () => {
    const d = await create();
    const res = await upload(d.id, CSV);
    expect(res.status).toBe(201);

    const after = (await call('GET', `/disbursements/${d.id}`)).json;
    expect(after.status).toBe('READY');
    expect(after.total_payments).toBe(2);

    const payments = (await call('GET', '/payments')).json;
    expect(payments.pagination.total).toBe(2);
    expect(payments.data[0]).toMatchObject({
      status: 'READY',
      amount: '12.5',
      external_payment_id: 'sub-101',
    });
    expect(payments.data[0].receiver_wallet.receiver.phone_number).toBe('+254712345678');
  });

  it('replaces payments when instructions are uploaded again', async () => {
    const d = await create();
    await upload(d.id, CSV);
    await upload(d.id, CSV.split('\n').slice(0, 2).join('\n') + '\n');
    expect((await call('GET', '/payments')).json.pagination.total).toBe(1);
  });

  it('rejects bad files with line numbers', async () => {
    const d = await create();

    const noColumn = await upload(d.id, 'phone,id,amount\n+254712345678,1,5\n');
    expect(noColumn.status).toBe(400);
    expect(((await noColumn.json()) as Json).extras.file).toMatch(/verification/);

    const bad = await upload(
      d.id,
      'phone,id,amount,verification\n,1,abc,1990-01-02\n+254712345678,1,5,1990-01-02\n',
    );
    const errors = ((await bad.json()) as Json).extras as Record<string, string>;
    expect(errors['line 2 - phone']).toBe('phone cannot be empty');
    expect(errors['line 2 - amount']).toBe('amount is not a positive number');
    expect(errors['line 3 - id']).toBe('id is repeated');

    expect((await upload(d.id, CSV, 'people.txt')).status).toBe(400);
    expect((await call('GET', `/disbursements/${d.id}`)).json.status).toBe('DRAFT');
  });
});

describe('status', () => {
  it('starts a ready disbursement and sets payments pending', async () => {
    const d = await create();
    await upload(d.id, CSV);
    const res = await call('PATCH', `/disbursements/${d.id}/status`, { status: 'STARTED' });
    expect(res.status).toBe(200);
    expect((await call('GET', `/disbursements/${d.id}`)).json.status).toBe('STARTED');
    const pending = (await call('GET', '/payments?status=PENDING')).json;
    expect(pending.pagination.total).toBe(2);
  });

  it('refuses moves the platform would refuse', async () => {
    const d = await create();
    const early = await call('PATCH', `/disbursements/${d.id}/status`, { status: 'STARTED' });
    expect(early.status).toBe(400);
    const odd = await call('PATCH', `/disbursements/${d.id}/status`, { status: 'COMPLETED' });
    expect(odd.status).toBe(400);
  });

  it('cancels a ready disbursement and its payments', async () => {
    const d = await create();
    await upload(d.id, CSV);
    await call('PATCH', `/disbursements/${d.id}/status`, { status: 'CANCELED' });
    expect((await call('GET', '/payments?status=CANCELED')).json.pagination.total).toBe(2);
  });
});

describe('pagination', () => {
  it('pages through payments with next and prev links', async () => {
    const d = await create();
    const rows = Array.from({ length: 5 }, (_, i) => `+25471234567${i},${i + 1},3,1990-01-02,s${i}`);
    await upload(d.id, `phone,id,amount,verification,paymentID\n${rows.join('\n')}\n`);

    const first = (await call('GET', '/payments?page_limit=2')).json;
    expect(first.data).toHaveLength(2);
    expect(first.pagination).toMatchObject({ total: 5, pages: 3 });
    expect(first.pagination.prev).toBeUndefined();

    const last = (await call('GET', first.pagination.next.replace('page=2', 'page=3'))).json;
    expect(last.data).toHaveLength(1);
    expect(last.pagination.next).toBeUndefined();
    expect(last.pagination.prev).toContain('page=2');
  });
});
