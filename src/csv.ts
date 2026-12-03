import { parse } from 'csv-parse/sync';

export interface InstructionRow {
  contact: string;
  id: string;
  amount: string;
  verification?: string;
  paymentId?: string;
}

export interface ParsedInstructions {
  rows: InstructionRow[];
  // keyed like the real platform does it: "line 3 - phone" and a message
  errors: Record<string, string>;
}

const MAX_ERRORS = 20;

export function parseInstructions(
  csv: string,
  contactType: string,
  needsVerification: boolean,
): ParsedInstructions {
  const contactColumn = contactType === 'EMAIL' ? 'email' : 'phone';

  let records: Record<string, string>[];
  try {
    records = parse(csv, {
      columns: true,
      bom: true,
      trim: true,
      skip_empty_lines: true,
    }) as Record<string, string>[];
  } catch (err) {
    return { rows: [], errors: { file: `csv could not be parsed: ${(err as Error).message}` } };
  }

  const header = records[0] ? Object.keys(records[0]) : [];
  const required = [contactColumn, 'id', 'amount', ...(needsVerification ? ['verification'] : [])];
  const missing = required.filter((c) => !header.includes(c));
  if (records.length === 0) return { rows: [], errors: { file: 'csv has no rows' } };
  if (missing.length > 0) {
    return { rows: [], errors: { file: `missing columns: ${missing.join(', ')}` } };
  }

  const rows: InstructionRow[] = [];
  const errors: Record<string, string> = {};
  const seen = new Set<string>();

  records.forEach((rec, i) => {
    const line = i + 2;
    const problem = (field: string, msg: string): void => {
      if (Object.keys(errors).length < MAX_ERRORS) errors[`line ${line} - ${field}`] = msg;
    };

    const contact = rec[contactColumn] ?? '';
    const id = rec['id'] ?? '';
    const amount = rec['amount'] ?? '';
    const verification = rec['verification'] ?? '';

    if (!contact) problem(contactColumn, `${contactColumn} cannot be empty`);
    if (!id) problem('id', 'id cannot be empty');
    else if (seen.has(id)) problem('id', 'id is repeated');
    seen.add(id);
    if (!/^\d+(\.\d+)?$/.test(amount) || Number(amount) <= 0) {
      problem('amount', 'amount is not a positive number');
    }
    if (needsVerification && !verification) problem('verification', 'verification cannot be empty');

    const row: InstructionRow = { contact, id, amount };
    if (verification) row.verification = verification;
    if (rec['paymentID']) row.paymentId = rec['paymentID'];
    rows.push(row);
  });

  return { rows: Object.keys(errors).length > 0 ? [] : rows, errors };
}
