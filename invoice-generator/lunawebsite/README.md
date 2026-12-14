# Luna 3D Printing website

A Python/FastAPI backend prototype for quoting and managing 3D printing orders in
Kenyan shillings. It includes customer and guest sessions, private model uploads,
PrusaSlicer-based quotations, delivery zones, orders, M-Pesa STK Push, manual
payments, production tracking, in-app notifications, support messages, saved
configurations, addresses, contact/custom-design requests, and administrative
endpoints. Interactive API documentation is provided at `/docs`.

The same app also serves a responsive customer website at `/`. It supports
account or guest sign-in, model upload and local preview, print and delivery
selection, quotes, order placement, M-Pesa requests, order tracking, and
contact/custom-design inquiries. Saved models can be selected again. STL and
OBJ can be previewed; 3MF uploads are supported but cannot be previewed.

**This is not yet a production-ready or complete implementation of every feature
in the proposal.** See "Limitations and launch checklist" below.

## Run locally on Windows

1. Install Python 3.13 and PrusaSlicer, including its command-line executable.
2. In PowerShell:

   ```powershell
   Set-Location "$HOME\Desktop\lunawebsite"
   python -m venv .venv
   .\.venv\Scripts\python.exe -m pip install -r requirements.txt
   $env:LUNA_ADMIN_EMAIL = "admin@example.com"
   $env:LUNA_ADMIN_PASSWORD = "replace-with-a-long-unique-password"
   $env:LUNA_SLICER_EXECUTABLE = "C:\path\to\prusa-slicer-console.exe"
   .\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000
   ```

3. Open `http://127.0.0.1:8000/` for the website, `/docs` to explore the API, or `/health` to
   check the server. The first startup creates the admin account, database,
   upload directory, and profiles directory. The environment variables above
   apply only to the current PowerShell session. Set them again when restarting.
   The password is only used to create the account; changing the environment
   variable later does not change an existing account's password.

The database and uploaded files are stored in `data\` by default. Back up
both together. `LUNA_DATA_DIR`, `LUNA_PROFILE_DIR`, `LUNA_MAX_UPLOAD_BYTES`
(default 20 MiB), and `LUNA_CORS_ORIGINS` (comma-separated trusted frontend
origins) are optional environment settings. Do not expose the development
server directly to the internet.

## Configure printing and delivery

No material prices, printer settings, stock levels, tax, or delivery fees are
invented. Until configured, the public catalog is empty and no quote can be
created. Export a complete, tested PrusaSlicer `.ini` profile for each
combination of printer, material, colour, quality, infill, support, wall and
other settings that Luna offers. Put each file directly in `profiles\`.
The profile must be usable by PrusaSlicer to export G-code with filament
weight, filament length and estimated printing time. This implementation
supports FDM G-code estimates, not resin SLA slicing.

Log in with `POST /auth/login`, supply `Bearer <token>` in the Authorization
header field for each protected operation in `/docs`, and call
`PUT /admin/profiles/{profile_id}`.
The advertised metadata must match the actual INI file: the API does not
change slicer settings from these fields. Replace every example rate below
with Luna's approved rates, and use an actual profile filename:

```json
{
  "name": "PLA black standard 15%",
  "material": "PLA",
  "colour": "black",
  "quality": "standard",
  "infill": 15,
  "profile_file": "pla-black-standard-15.ini",
  "rates": {
    "material_per_gram": "2.00",
    "machine_per_hour": "10.00",
    "electricity_per_kwh": "20.00",
    "power_kw": "0.10",
    "labour": "5.00",
    "quality_charge": "0.00",
    "finishing_charge": "0.00",
    "tax_percent": "16"
  },
  "enabled": true
}
```

These are **illustrative values, not verified prices or tax advice**. Rates
are KES, power is in kW, and tax is a percentage. The estimate uses slicer
material weight and duration, rounds each cost component to cents, applies
tax, then rounds the total **up** to whole KES for STK Push. The rounding
adjustment appears in the breakdown. The deposit is half the whole-shilling
total rounded up; the remainder is the total less the deposit.

Call `PUT /admin/delivery-options/pickup` with, for example:

```json
{"name":"Pickup","zone":"Collection point","charge":"0","timeframe":"Confirm with Luna","enabled":true}
```

Create separate options for each delivery provider and service zone using
Luna's actual charges and timeframes. Fees are fixed per configured zone:
this backend does not calculate distances or integrate live courier pricing.
The customer must select a valid zone; an operator should verify addresses.

## M-Pesa setup

Obtain Safaricom Daraja credentials and an STK Push-enabled shortcode.
Set the following environment variables before starting the server:

```powershell
$env:MPESA_CONSUMER_KEY = "..."
$env:MPESA_CONSUMER_SECRET = "..."
$env:MPESA_SHORTCODE = "..."
$env:MPESA_PASSKEY = "..."
$env:MPESA_CALLBACK_URL = "https://your-public-api-domain"
$env:MPESA_CALLBACK_TOKEN = "<long-random-url-safe-secret-at-least-32-characters>"
$env:MPESA_BASE_URL = "https://sandbox.safaricom.co.ke"
```

Generate a secret with
`python -c "import secrets; print(secrets.token_urlsafe(48))"`.
Do not commit credentials or secrets. Use the Safaricom production base URL
and production credentials only after sandbox testing and provider approval.
The callback URL must be publicly reachable over HTTPS; the backend appends
`/payments/mpesa/callback/{secret}` to the configured base URL. Configure
reverse proxies and monitoring **not to log this secret URL**. STK Push uses
the `CustomerPayBillOnline` transaction type; a till or other payment setup
may require changes and provider confirmation.

An accepted STK request is not a payment confirmation. The callback is checked
against the stored checkout ID, amount, and phone, and a receipt cannot be
counted twice. Daraja callbacks are not cryptographically signed; the secret
callback URL alone is not strong payment authentication. Before accepting
real money, add provider-supported transaction verification/reconciliation,
network restrictions, callback security, durable processing, and monitoring.
Keep the callback secret private and rotate it if exposed. Confirm every
transaction in the provider portal until independent verification is in place.

If initiation times out or returns an uncertain error, retries are blocked to
avoid double charging. An administrator must inspect the order's payment ID
and verify its actual outcome with M-Pesa. Only when confirmed unpaid, use
`POST /admin/payments/{payment_id}/mark-not-paid` with a reason. To record a
confirmed cash or bank payment, use `POST /admin/orders/{order_id}/payments`
with `amount` (whole KES), `method` (`cash`, `bank_transfer`, or `other`), and
a unique `reference`. Manual entries require independent verification; refunds
and disputed or unmatched transactions must be handled outside this API.
Never mark an actually paid/pending transaction as unpaid.

## Customer flow

1. `POST /auth/register`, or `POST /auth/guest`; save the returned bearer
   token. Guest tokens expire after seven days and have no recovery mechanism;
   customers needing long-term access should register.
2. Upload STL, OBJ, or 3MF with `POST /models`. `GET /models/{id}` returns the
   original model for authenticated downloads. The website previews newly
   selected STL and OBJ files locally in the browser; it does not preview
   saved files or 3MF.
3. Read `/catalog`; request `/quotes` with model, profile, and delivery IDs.
   Quotes expire after 24 hours and each quote can be used once.
4. Place `/orders`, then request `/orders/{id}/payments/mpesa` with a Kenyan
   phone number. Only a confirmed deposit permits technical review.
5. Staff progress orders through technical review, approval, printing,
   finishing, inspection, and readiness using the admin status endpoint.
   A design can be rejected during review with a reason. The full balance must
   be recorded before dispatch or marking a collection delivered.
6. Customers can view order events, JSON payment receipt details, and in-app
   notifications. A saved model/profile can be used to request a new quote
   when reordering; old quotes are not reused.

All private endpoints use `Authorization: Bearer <token>`; `/docs` provides
an Authorization header field for protected operations. Tokens
expire after seven days. Logout revokes the current token. Protect bearer
tokens as credentials.

## Tests

```powershell
Set-Location "$HOME\Desktop\lunawebsite"
.\.venv\Scripts\python.exe -m pip install -r requirements-dev.txt
.\.venv\Scripts\python.exe -m pytest -q
```

Tests simulate PrusaSlicer and M-Pesa; they do not prove compatibility with
the installed slicer, real printer profiles, or Safaricom's live service.

## Limitations and launch checklist

- There is no administrative dashboard UI; administration is through the API.
- The frontend stores the bearer token in browser local storage. This is
  accessible to scripts on the site; before production, implement secure
  session cookies, a strict content security policy, and XSS protections.
- Email, SMS and WhatsApp delivery, external courier rates, distance lookup,
  invoices/PDF receipts, printer scheduling/utilisation, material stock
  tracking, failure/reprint management, promotions, marketing CMS, reviews,
  password recovery, account management and automatic refunds are not built.
  Delivery options and profiles do not reserve or track stock.
- A production deployment needs independent M-Pesa verification and durable
  recovery of ambiguous transactions/callbacks, plus a procedure for refunds,
  fraud, outages, expired/unmatched callback records, and reconciliation.
- Customer model files are untrusted. Run slicing in an isolated, resource-
  limited worker/container, protect against malicious files and decompression
  bombs, limit file sizes at the reverse proxy, and add queueing, rate limits,
  logging, alerting, virus scanning and retention policies before launch.
  The current local slicer process is not sandboxed.
- Add HTTPS, strong secret management, admin MFA, login and API rate limiting,
  stronger session/account recovery, secure storage and backups, database
  migrations, a production database where appropriate, concurrency testing,
  privacy/consent controls, and legal/tax review.
- Quotes are based on the configured slicer profile and estimates, not a
  guarantee of printability, dimensional accuracy, stock, delivery, or final
  cost. Have Luna test its actual profiles and approve its pricing.
