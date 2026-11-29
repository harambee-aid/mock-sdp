import { randomBytes, randomUUID } from 'node:crypto';

export type DisbursementStatus =
  | 'DRAFT'
  | 'READY'
  | 'STARTED'
  | 'PAUSED'
  | 'COMPLETED'
  | 'CANCELED';

export type PaymentStatus =
  | 'DRAFT'
  | 'READY'
  | 'PENDING'
  | 'PAUSED'
  | 'SUCCESS'
  | 'FAILED'
  | 'CANCELED';

export const CONTACT_TYPES = ['PHONE_NUMBER', 'EMAIL'] as const;
export const VERIFICATION_FIELDS = [
  'DATE_OF_BIRTH',
  'YEAR_MONTH',
  'PIN',
  'NATIONAL_ID_NUMBER',
] as const;

export interface Disbursement {
  id: string;
  name: string;
  status: DisbursementStatus;
  wallet: { id: string };
  asset: { id: string };
  registration_contact_type: string;
  verification_field?: string;
  file_name?: string;
  total_payments: number;
  status_history: { timestamp: string; status: DisbursementStatus }[];
  created_at: string;
  updated_at: string;
}

export interface Payment {
  id: string;
  amount: string;
  status: PaymentStatus;
  type: 'DISBURSEMENT';
  external_payment_id?: string;
  stellar_transaction_id: string;
  disbursement: { id: string; name: string; status: DisbursementStatus };
  receiver_wallet: {
    receiver: { id: string; external_id: string; phone_number?: string; email?: string };
  };
  created_at: string;
  updated_at: string;
}

// the transitions the real platform allows
const TRANSITIONS: Record<DisbursementStatus, DisbursementStatus[]> = {
  DRAFT: ['READY', 'CANCELED'],
  READY: ['READY', 'STARTED', 'CANCELED'],
  STARTED: ['PAUSED', 'COMPLETED'],
  PAUSED: ['STARTED'],
  COMPLETED: [],
  CANCELED: [],
};

export function canTransition(from: DisbursementStatus, to: DisbursementStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export class Store {
  readonly disbursements = new Map<string, Disbursement>();
  readonly payments: Payment[] = [];

  createDisbursement(input: {
    name: string;
    walletId: string;
    assetId: string;
    contactType: string;
    verificationField?: string;
  }): Disbursement {
    const now = new Date().toISOString();
    const d: Disbursement = {
      id: randomUUID(),
      name: input.name,
      status: 'DRAFT',
      wallet: { id: input.walletId },
      asset: { id: input.assetId },
      registration_contact_type: input.contactType,
      total_payments: 0,
      status_history: [{ timestamp: now, status: 'DRAFT' }],
      created_at: now,
      updated_at: now,
    };
    if (input.verificationField) d.verification_field = input.verificationField;
    this.disbursements.set(d.id, d);
    return d;
  }

  hasName(name: string): boolean {
    return [...this.disbursements.values()].some((d) => d.name === name);
  }

  setStatus(d: Disbursement, status: DisbursementStatus): void {
    const now = new Date().toISOString();
    d.status = status;
    d.updated_at = now;
    d.status_history.push({ timestamp: now, status });
    for (const p of this.payments) {
      if (p.disbursement.id === d.id) p.disbursement.status = status;
    }
  }

  // settles every pending payment, the way the stellar network would eventually
  settle(opts: { fail?: ReadonlySet<string>; outcome?: 'SUCCESS' | 'FAILED' }): {
    succeeded: number;
    failed: number;
  } {
    const now = new Date().toISOString();
    let succeeded = 0;
    let failed = 0;

    for (const p of this.payments) {
      if (p.status !== 'PENDING') continue;
      const fails =
        (p.external_payment_id !== undefined && opts.fail?.has(p.external_payment_id)) ||
        opts.outcome === 'FAILED';
      p.status = fails ? 'FAILED' : 'SUCCESS';
      p.updated_at = now;
      if (fails) {
        failed += 1;
      } else {
        p.stellar_transaction_id = randomBytes(32).toString('hex');
        succeeded += 1;
      }
    }

    for (const d of this.disbursements.values()) {
      if (d.status !== 'STARTED') continue;
      const open = this.payments.some(
        (p) => p.disbursement.id === d.id && ['DRAFT', 'READY', 'PENDING', 'PAUSED'].includes(p.status),
      );
      if (!open) this.setStatus(d, 'COMPLETED');
    }
    return { succeeded, failed };
  }

  setPaymentStatuses(disbursementId: string, from: PaymentStatus, to: PaymentStatus): void {
    const now = new Date().toISOString();
    for (const p of this.payments) {
      if (p.disbursement.id === disbursementId && p.status === from) {
        p.status = to;
        p.updated_at = now;
      }
    }
  }
}
