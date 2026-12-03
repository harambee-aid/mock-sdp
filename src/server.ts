import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { parseInstructions } from './csv.js';
import {
  CONTACT_TYPES,
  Store,
  VERIFICATION_FIELDS,
  canTransition,
  type DisbursementStatus,
  type Payment,
} from './state.js';

export interface MockSdpOptions {
  apiKey?: string;
  store?: Store;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extras?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const USER_STATUSES: DisbursementStatus[] = ['STARTED', 'PAUSED', 'CANCELED'];

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(text);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'request body is not valid json');
  }
}

function toHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
    else if (value !== undefined) headers.set(key, value);
  }
  return headers;
}

async function readUpload(req: IncomingMessage): Promise<{ name: string; text: string }> {
  const web = new Request('http://mock.local/upload', {
    method: 'POST',
    headers: toHeaders(req),
    body: Readable.toWeb(req) as ReadableStream,
    duplex: 'half',
  } as RequestInit);

  let form: FormData;
  try {
    form = await web.formData();
  } catch {
    throw new HttpError(400, 'could not parse multipart form data');
  }
  const file = form.get('file');
  if (!(file instanceof File)) throw new HttpError(400, 'file is required');
  if (!file.name.endsWith('.csv')) throw new HttpError(400, 'file must be a .csv');
  return { name: file.name, text: await file.text() };
}

function authenticate(req: IncomingMessage, apiKey: string | undefined): void {
  const header = req.headers.authorization ?? '';
  const parts = header.split(' ');
  const token = parts.length === 2 ? parts[1] : header;
  if (!token?.startsWith('SDP_') || (apiKey !== undefined && token !== apiKey)) {
    throw new HttpError(401, 'Invalid API key');
  }
}

function paginate<T>(items: T[], url: URL): { pagination: Record<string, unknown>; data: T[] } {
  const limit = Math.min(Math.max(Number(url.searchParams.get('page_limit')) || 20, 1), 100);
  const page = Math.max(Number(url.searchParams.get('page')) || 1, 1);
  const pages = Math.max(Math.ceil(items.length / limit), 1);

  const link = (p: number): string => {
    const q = new URLSearchParams(url.searchParams);
    q.set('page', String(p));
    q.set('page_limit', String(limit));
    return `${url.pathname}?${q.toString()}`;
  };

  const pagination: Record<string, unknown> = { pages, total: items.length };
  if (page < pages) pagination['next'] = link(page + 1);
  if (page > 1) pagination['prev'] = link(page - 1);
  return { pagination, data: items.slice((page - 1) * limit, page * limit) };
}

export function createMockSdp(opts: MockSdpOptions = {}): { server: Server; store: Store } {
  const store = opts.store ?? new Store();

  const find = (id: string) => {
    const d = store.disbursements.get(id);
    if (!d) throw new HttpError(404, 'Not found');
    return d;
  };

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://mock.local');
    const method = req.method ?? 'GET';
    const path = url.pathname;

    if (method === 'GET' && path === '/health') return send(res, 200, { status: 'pass' });
    authenticate(req, opts.apiKey);

    if (method === 'POST' && path === '/disbursements') {
      const body = await readJson(req);
      const str = (k: string): string => (typeof body[k] === 'string' ? (body[k] as string) : '');
      const problems: Record<string, string> = {};

      if (!str('name')) problems['name'] = 'name is required';
      if (!str('asset_id')) problems['asset_id'] = 'asset_id is required';
      if (!str('wallet_id')) problems['wallet_id'] = 'wallet_id is required';
      const contactType = str('registration_contact_type');
      if (!(CONTACT_TYPES as readonly string[]).includes(contactType)) {
        problems['registration_contact_type'] = `must be one of ${CONTACT_TYPES.join(', ')}`;
      }
      const verification = str('verification_field');
      if (verification && !(VERIFICATION_FIELDS as readonly string[]).includes(verification)) {
        problems['verification_field'] = `must be one of ${VERIFICATION_FIELDS.join(', ')}`;
      }
      if (Object.keys(problems).length > 0) {
        throw new HttpError(400, 'Request invalid', { validation_errors: problems });
      }
      if (store.hasName(str('name'))) throw new HttpError(409, 'disbursement already exists');

      const input = {
        name: str('name'),
        walletId: str('wallet_id'),
        assetId: str('asset_id'),
        contactType,
        ...(verification ? { verificationField: verification } : {}),
      };
      return send(res, 201, store.createDisbursement(input));
    }

    if (method === 'GET' && path === '/disbursements') {
      return send(res, 200, paginate([...store.disbursements.values()], url));
    }

    const one = /^\/disbursements\/([^/]+)(?:\/(instructions|status))?$/.exec(path);
    if (one) {
      const d = find(decodeURIComponent(one[1]!));
      const sub = one[2];

      if (method === 'GET' && !sub) return send(res, 200, d);

      if (method === 'POST' && sub === 'instructions') {
        if (d.status !== 'DRAFT' && d.status !== 'READY') {
          throw new HttpError(400, `cannot upload instructions while ${d.status}`);
        }
        const file = await readUpload(req);
        const parsed = parseInstructions(
          file.text,
          d.registration_contact_type,
          d.verification_field !== undefined,
        );
        if (parsed.errors.length > 0) {
          throw new HttpError(400, 'could not process file', { csv_errors: parsed.errors });
        }

        for (let i = store.payments.length - 1; i >= 0; i--) {
          if (store.payments[i]?.disbursement.id === d.id) store.payments.splice(i, 1);
        }
        const now = new Date().toISOString();
        for (const row of parsed.rows) {
          const receiver: Payment['receiver_wallet']['receiver'] = {
            id: `receiver-${row.id}`,
            external_id: row.id,
          };
          if (d.registration_contact_type === 'EMAIL') receiver.email = row.contact;
          else receiver.phone_number = row.contact;

          const payment: Payment = {
            id: randomUUID(),
            amount: row.amount,
            status: 'READY',
            type: 'DISBURSEMENT',
            stellar_transaction_id: '',
            disbursement: { id: d.id, name: d.name, status: 'READY' },
            receiver_wallet: { receiver },
            created_at: now,
            updated_at: now,
          };
          if (row.paymentId) payment.external_payment_id = row.paymentId;
          store.payments.push(payment);
        }
        d.file_name = file.name;
        d.total_payments = parsed.rows.length;
        store.setStatus(d, 'READY');
        return send(res, 201, { message: 'File uploaded successfully' });
      }

      if (method === 'PATCH' && sub === 'status') {
        const body = await readJson(req);
        const target = body['status'] as DisbursementStatus;
        if (!USER_STATUSES.includes(target)) {
          throw new HttpError(400, `status must be one of ${USER_STATUSES.join(', ')}`);
        }
        if (!canTransition(d.status, target)) {
          throw new HttpError(400, `cannot move a ${d.status} disbursement to ${target}`);
        }
        const wasPaused = d.status === 'PAUSED';
        store.setStatus(d, target);
        if (target === 'STARTED') {
          store.setPaymentStatuses(d.id, wasPaused ? 'PAUSED' : 'READY', 'PENDING');
        }
        if (target === 'PAUSED') store.setPaymentStatuses(d.id, 'PENDING', 'PAUSED');
        if (target === 'CANCELED') store.setPaymentStatuses(d.id, 'READY', 'CANCELED');
        return send(res, 200, { message: `Disbursement status was updated to ${target}` });
      }
    }

    // not part of the real api: lets a test or demo decide how payments end
    if (method === 'POST' && path === '/__mock/settle') {
      const body = await readJson(req);
      const fail = Array.isArray(body['fail'])
        ? new Set((body['fail'] as unknown[]).filter((v): v is string => typeof v === 'string'))
        : new Set<string>();
      const outcome = body['outcome'] === 'FAILED' ? 'FAILED' : 'SUCCESS';
      return send(res, 200, store.settle({ fail, outcome }));
    }

    if (method === 'GET' && path === '/payments') {
      // the real platform only takes a calendar date in the created_at filters
      for (const key of ['created_at_after', 'created_at_before']) {
        const value = url.searchParams.get(key);
        if (value !== null && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
          throw new HttpError(400, 'request invalid', {
            [key]: "invalid date format. valid format is 'YYYY-MM-DD'",
          });
        }
      }
      const status = url.searchParams.get('status');
      const items = status ? store.payments.filter((p) => p.status === status) : store.payments;
      return send(res, 200, paginate(items, url));
    }

    throw new HttpError(404, 'Not found');
  }

  const server = createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      if (err instanceof HttpError) {
        send(res, err.status, { error: err.message, ...(err.extras ? { extras: err.extras } : {}) });
      } else {
        send(res, 500, { error: 'internal error' });
      }
    });
  });

  return { server, store };
}
