# mock-sdp

A small stand-in for the [Stellar Disbursement Platform](https://stellar.org/sdp) (SDP)
API. It lets you develop and test [Harambee](https://github.com/harambee-aid) without a
real SDP, without a Stellar network and without moving any money.

It keeps everything in memory and is meant for development and tests only.

## Run it

Needs Node 22 or newer and pnpm.

```sh
pnpm install
pnpm build
pnpm start
```

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8000` | Port to listen on |
| `MOCK_SDP_API_KEY` | unset | If set, only this key is accepted. If unset, any key starting with `SDP_` is accepted. |

Requests authenticate like the real SDP: `Authorization: Bearer SDP_...`.

## What it implements

| Method and path | What it does |
|---|---|
| `POST /disbursements` | Create a disbursement in `DRAFT`. Same required fields and allowed values as SDP. |
| `GET /disbursements` | List disbursements, paginated |
| `GET /disbursements/{id}` | Read one disbursement |
| `POST /disbursements/{id}/instructions` | Upload the instruction CSV as multipart field `file`. Moves the disbursement to `READY` and creates the payments. |
| `PATCH /disbursements/{id}/status` | `STARTED`, `PAUSED` or `CANCELED`, following the real state machine |
| `GET /payments` | List payments, paginated, optional `status` filter |
| `GET /health` | Open health check |
| `POST /__mock/settle` | Mock only. Settles pending payments as `SUCCESS` or `FAILED`. |

The instruction CSV uses the columns SDP expects: `phone` or `email`, `id`, `amount`,
`verification` (when the disbursement has a verification field) and an optional
`paymentID`, which comes back as `external_payment_id` on each payment.

Lists return `{ "pagination": { "next", "prev", "pages", "total" }, "data": [...] }`.

## Try it

This walks one disbursement from creation to paid. It needs `curl` and `jq`.

```sh
SDP=http://localhost:8000
AUTH="Authorization: Bearer SDP_mock"

ID=$(curl -s -X POST $SDP/disbursements -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"name":"Nov payout","wallet_id":"w1","asset_id":"a1","registration_contact_type":"PHONE_NUMBER","verification_field":"DATE_OF_BIRTH"}' | jq -r .id)

printf 'phone,id,amount,verification,paymentID\n+254712345678,101,12.5,1990-01-02,sub-101\n' > people.csv
curl -s -X POST $SDP/disbursements/$ID/instructions -H "$AUTH" -F file=@people.csv

curl -s -X PATCH $SDP/disbursements/$ID/status -H "$AUTH" -H 'Content-Type: application/json' -d '{"status":"STARTED"}'
curl -s -X POST $SDP/__mock/settle -H "$AUTH" -H 'Content-Type: application/json' -d '{}'
curl -s $SDP/payments -H "$AUTH" | jq '.data[] | {status, external_payment_id}'
```

To make chosen payments fail, send their `paymentID` values:
`{"fail": ["sub-101"]}`. To fail all of them, send `{"outcome": "FAILED"}`.

## How it differs from the real SDP

- State lives in memory and disappears when the process stops.
- No tenants, receiver registration, OTP, SEP-24 or Stellar network.
- Error bodies are simplified, and responses carry only the fields Harambee reads.
- Payments can be filtered by `status` only.
- API key permissions and wallet scoping are not modeled.

Use the mock for fast, repeatable tests. Check anything that matters against the real
SDP before relying on it.

## Running against the real SDP

The SDP ships its own Docker setup. Clone
[stellar-disbursement-platform-backend](https://github.com/stellar/stellar-disbursement-platform-backend)
and follow its [Quick Start](https://github.com/stellar/stellar-disbursement-platform-backend/blob/develop/dev/README.md),
which runs `make setup`. It needs Docker and Go.

The real SDP is multi-tenant and picks the tenant from the subdomain of the request
URL, so your `baseUrl` will look like `http://<tenant>.stellar.local`, not
`http://localhost`. The setup guide explains the host entries to add.

## Tests

```sh
pnpm test
```

## Contributing and safety

Pull requests touching `.github/`, `.vscode/`, lockfiles, package scripts, or binaries need a maintainer's review. The safety check blocks risky changes for review; passing it does not replace reading the changes.

## License

Apache-2.0
