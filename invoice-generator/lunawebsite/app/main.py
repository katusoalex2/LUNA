import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import uuid
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, ROUND_CEILING
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import Depends, FastAPI, File, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.mpesa import initiate_stk_push, parse_callback
from app.slicer import calculate_quote, slice_model

ROOT = Path(__file__).resolve().parent.parent
DATA = Path(os.environ.get("LUNA_DATA_DIR", str(ROOT / "data"))).resolve()
PROFILES = Path(os.environ.get("LUNA_PROFILE_DIR", str(ROOT / "profiles"))).resolve()
DB = DATA / "luna.sqlite3"
UPLOADS = DATA / "uploads"
MAX_UPLOAD = int(os.environ.get("LUNA_MAX_UPLOAD_BYTES", "20971520"))
STAGES = [
    "order_received", "payment_confirmed", "technical_review", "approved",
    "printing", "finishing", "quality_inspection", "ready", "out_for_delivery",
    "delivered",
]

@asynccontextmanager
async def lifespan(application):
    startup()
    yield


app = FastAPI(title="Luna 3D Printing API", version="1.0.0", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=ROOT / "frontend"), name="static")
origins = [x.strip() for x in os.environ.get("LUNA_CORS_ORIGINS", "").split(",") if x.strip()]
if origins:
    app.add_middleware(CORSMiddleware, allow_origins=origins, allow_methods=["*"], allow_headers=["*"])


@contextmanager
def db():
    DATA.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DB, timeout=30)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys = ON")
    try:
        yield con
        con.commit()
    except Exception:
        con.rollback()
        raise
    finally:
        con.close()


def now():
    return datetime.now(timezone.utc).isoformat()


def password_hash(password: str, salt: str | None = None):
    salt = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), 600_000).hex()
    return f"{salt}${digest}"


def verify_password(password: str, encoded: str):
    salt, _ = encoded.split("$", 1)
    return hmac.compare_digest(password_hash(password, salt), encoded)


def token_hash(token: str):
    return hashlib.sha256(token.encode()).hexdigest()


def issue_token(con, user_id):
    token = secrets.token_urlsafe(32)
    expires = (datetime.now(timezone.utc) + timedelta(days=7)).isoformat()
    con.execute("INSERT INTO sessions VALUES (?, ?, ?)", (token_hash(token), user_id, expires))
    return token


def fail(status, message):
    raise HTTPException(status_code=status, detail=message)


def startup():
    DATA.mkdir(parents=True, exist_ok=True)
    UPLOADS.mkdir(parents=True, exist_ok=True)
    PROFILES.mkdir(parents=True, exist_ok=True)
    with db() as con:
        con.executescript("""
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY, email TEXT UNIQUE, password TEXT, name TEXT NOT NULL,
          is_admin INTEGER NOT NULL DEFAULT 0, is_guest INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS models (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), filename TEXT NOT NULL,
          extension TEXT NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS profiles (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, material TEXT NOT NULL, colour TEXT NOT NULL,
          quality TEXT NOT NULL, infill INTEGER NOT NULL, profile_file TEXT NOT NULL,
          rates TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS delivery_options (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, zone TEXT NOT NULL,
          charge TEXT NOT NULL, timeframe TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS quotes (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
          model_id TEXT NOT NULL REFERENCES models(id), profile_id TEXT NOT NULL REFERENCES profiles(id),
          delivery_id TEXT NOT NULL REFERENCES delivery_options(id), details TEXT NOT NULL,
          amount INTEGER NOT NULL, deposit INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS orders (
          id TEXT PRIMARY KEY, tracking_number TEXT UNIQUE NOT NULL, user_id TEXT NOT NULL REFERENCES users(id),
          quote_id TEXT UNIQUE NOT NULL REFERENCES quotes(id), status TEXT NOT NULL, total INTEGER NOT NULL,
          deposit INTEGER NOT NULL, paid INTEGER NOT NULL DEFAULT 0, delivery_address TEXT NOT NULL,
          contact_phone TEXT NOT NULL, notes TEXT NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS order_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL REFERENCES orders(id),
          status TEXT NOT NULL, message TEXT NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS payments (
          id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), amount INTEGER NOT NULL,
          phone TEXT NOT NULL, state TEXT NOT NULL, checkout_id TEXT UNIQUE, receipt TEXT UNIQUE,
          description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS early_callbacks (
          checkout_id TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS notifications (
          id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL REFERENCES users(id),
          order_id TEXT REFERENCES orders(id), message TEXT NOT NULL, created_at TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL REFERENCES users(id),
          order_id TEXT REFERENCES orders(id), body TEXT NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS addresses (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), label TEXT NOT NULL,
          address TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS saved_configs (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL,
          profile_id TEXT NOT NULL REFERENCES profiles(id)
        );
        CREATE TABLE IF NOT EXISTS inquiries (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, kind TEXT NOT NULL,
          message TEXT NOT NULL, created_at TEXT NOT NULL
        );
        """)
        email = os.environ.get("LUNA_ADMIN_EMAIL", "").strip().lower()
        password = os.environ.get("LUNA_ADMIN_PASSWORD", "")
        if email and password:
            if len(password) < 12:
                raise RuntimeError("LUNA_ADMIN_PASSWORD must contain at least 12 characters")
            existing = con.execute("SELECT id, is_admin FROM users WHERE email = ?", (email,)).fetchone()
            if not existing:
                con.execute("INSERT INTO users VALUES (?, ?, ?, ?, 1, 0, ?)",
                            (str(uuid.uuid4()), email, password_hash(password), "Administrator", now()))
            elif not existing["is_admin"]:
                raise RuntimeError("LUNA_ADMIN_EMAIL belongs to an existing non-admin user")


def current_user(authorization: Annotated[str | None, Header()] = None):
    if not authorization or not authorization.startswith("Bearer "):
        fail(401, "Bearer token required")
    with db() as con:
        row = con.execute("""SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id
                             WHERE sessions.token_hash = ? AND sessions.expires > ?""",
                          (token_hash(authorization[7:]), now())).fetchone()
    if not row:
        fail(401, "Invalid or expired token")
    return dict(row)


def admin(user=Depends(current_user)):
    if not user["is_admin"]:
        fail(403, "Administrator access required")
    return user


def owned_order(con, order_id, user):
    row = con.execute("SELECT * FROM orders WHERE id = ?", (order_id,)).fetchone()
    if not row or (row["user_id"] != user["id"] and not user["is_admin"]):
        fail(404, "Order not found")
    return row


def notify(con, order, message):
    con.execute("INSERT INTO notifications (user_id, order_id, message, created_at) VALUES (?, ?, ?, ?)",
                (order["user_id"], order["id"], message, now()))


def event(con, order, status, message):
    con.execute("INSERT INTO order_events (order_id, status, message, created_at) VALUES (?, ?, ?, ?)",
                (order["id"], status, message, now()))
    notify(con, order, message)


class Register(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    email: str = Field(min_length=3, max_length=254)
    password: str = Field(min_length=12, max_length=256)


class Login(BaseModel):
    email: str
    password: str


class Guest(BaseModel):
    name: str = Field(min_length=1, max_length=100)


def normalized_email(value):
    email = value.strip().lower()
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        fail(422, "Invalid email address")
    return email


@app.get("/health")
def health():
    return {"status": "ok"}


@app.get("/", include_in_schema=False)
def website():
    return FileResponse(ROOT / "frontend" / "index.html")


@app.post("/auth/register", status_code=201)
def register(body: Register):
    email = normalized_email(body.email)
    with db() as con:
        if con.execute("SELECT 1 FROM users WHERE email = ?", (email,)).fetchone():
            fail(409, "Email already registered")
        uid = str(uuid.uuid4())
        con.execute("INSERT INTO users VALUES (?, ?, ?, ?, 0, 0, ?)",
                    (uid, email, password_hash(body.password), body.name.strip(), now()))
        return {"token": issue_token(con, uid), "user_id": uid}


@app.post("/auth/guest", status_code=201)
def guest(body: Guest):
    with db() as con:
        uid = str(uuid.uuid4())
        con.execute("INSERT INTO users VALUES (?, NULL, NULL, ?, 0, 1, ?)", (uid, body.name.strip(), now()))
        return {"token": issue_token(con, uid), "user_id": uid}


@app.post("/auth/login")
def login(body: Login):
    with db() as con:
        user = con.execute("SELECT * FROM users WHERE email = ?", (body.email.strip().lower(),)).fetchone()
        if not user or not user["password"] or not verify_password(body.password, user["password"]):
            fail(401, "Invalid credentials")
        return {"token": issue_token(con, user["id"]), "user_id": user["id"], "is_admin": bool(user["is_admin"])}


@app.post("/auth/logout")
def logout(authorization: Annotated[str, Header()], user=Depends(current_user)):
    with db() as con:
        con.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash(authorization[7:]),))
    return {"message": "Logged out"}


@app.get("/me")
def me(user=Depends(current_user)):
    return {k: user[k] for k in ("id", "email", "name", "is_admin", "is_guest", "created_at")}


@app.post("/models", status_code=201)
def upload_model(file: UploadFile = File(...), user=Depends(current_user)):
    filename = Path((file.filename or "").replace("\\", "/")).name
    ext = Path(filename).suffix.lower()
    if ext not in (".stl", ".obj", ".3mf"):
        fail(422, "Only STL, OBJ and 3MF files are supported")
    model_id = str(uuid.uuid4())
    path = UPLOADS / f"{model_id}{ext}"
    size = 0
    try:
        with path.open("xb") as target:
            while True:
                chunk = file.file.read(1024 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > MAX_UPLOAD:
                    fail(413, "File exceeds upload limit")
                target.write(chunk)
        if not size:
            fail(422, "File is empty")
        with db() as con:
            con.execute("INSERT INTO models VALUES (?, ?, ?, ?, ?)", (model_id, user["id"], filename, ext, now()))
    except Exception:
        path.unlink(missing_ok=True)
        raise
    finally:
        file.file.close()
    return {"id": model_id, "filename": filename, "size": size}


@app.get("/models")
def list_models(user=Depends(current_user)):
    with db() as con:
        return [dict(row) for row in con.execute("SELECT id, filename, created_at FROM models WHERE user_id = ? ORDER BY created_at DESC", (user["id"],))]


@app.get("/models/{model_id}")
def get_model(model_id: str, user=Depends(current_user)):
    with db() as con:
        row = con.execute("SELECT * FROM models WHERE id = ?", (model_id,)).fetchone()
        if not row or (row["user_id"] != user["id"] and not user["is_admin"]):
            fail(404, "Model not found")
    path = UPLOADS / (row["id"] + row["extension"])
    if not path.is_file():
        fail(404, "Model file is unavailable")
    return FileResponse(path, filename=row["filename"], media_type="application/octet-stream")


class Profile(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    material: str = Field(min_length=1, max_length=50)
    colour: str = Field(min_length=1, max_length=50)
    quality: str = Field(min_length=1, max_length=50)
    infill: int = Field(ge=0, le=100)
    profile_file: str = Field(min_length=1)
    rates: dict[str, str]
    enabled: bool = True


class Delivery(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    zone: str = Field(min_length=1, max_length=100)
    charge: Decimal = Field(ge=0, max_digits=12, decimal_places=2)
    timeframe: str = Field(min_length=1, max_length=200)
    enabled: bool = True


@app.get("/catalog")
def catalog():
    with db() as con:
        profiles = [dict(r) for r in con.execute("SELECT id, name, material, colour, quality, infill FROM profiles WHERE enabled = 1")]
        deliveries = [dict(r) for r in con.execute("SELECT id, name, zone, charge, timeframe FROM delivery_options WHERE enabled = 1")]
    return {"profiles": profiles, "delivery_options": deliveries, "currency": "KES"}


@app.put("/admin/profiles/{profile_id}")
def put_profile(profile_id: str, body: Profile, user=Depends(admin)):
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", profile_id):
        fail(422, "Invalid profile id")
    path = (PROFILES / body.profile_file).resolve()
    if path.parent != PROFILES or path.suffix.lower() != ".ini" or not path.is_file():
        fail(422, "Profile file must be an existing .ini directly in the profiles directory")
    # Validate all rates before accepting a profile, including prices not selected by a customer.
    try:
        rates = dict(body.rates)
        rates["delivery"] = "0"
        calculate_quote({"grams": 1, "filament_mm": 1, "seconds": 1}, rates)
    except (ValueError, KeyError, TypeError, InvalidOperation) as exc:
        fail(422, f"Invalid rates: {exc}")
    with db() as con:
        con.execute("""INSERT INTO profiles VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, material=excluded.material, colour=excluded.colour,
        quality=excluded.quality, infill=excluded.infill, profile_file=excluded.profile_file,
        rates=excluded.rates, enabled=excluded.enabled""",
                    (profile_id, body.name, body.material, body.colour, body.quality, body.infill,
                     path.name, json.dumps(body.rates), int(body.enabled)))
    return {"id": profile_id}


@app.put("/admin/delivery-options/{delivery_id}")
def put_delivery(delivery_id: str, body: Delivery, user=Depends(admin)):
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", delivery_id):
        fail(422, "Invalid delivery id")
    with db() as con:
        con.execute("""INSERT INTO delivery_options VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, zone=excluded.zone, charge=excluded.charge,
        timeframe=excluded.timeframe, enabled=excluded.enabled""",
                    (delivery_id, body.name, body.zone, str(body.charge), body.timeframe, int(body.enabled)))
    return {"id": delivery_id}


class QuoteRequest(BaseModel):
    model_id: str
    profile_id: str
    delivery_id: str


@app.post("/quotes", status_code=201)
def quote(body: QuoteRequest, user=Depends(current_user)):
    with db() as con:
        model = con.execute("SELECT * FROM models WHERE id = ? AND user_id = ?", (body.model_id, user["id"])).fetchone()
        profile = con.execute("SELECT * FROM profiles WHERE id = ? AND enabled = 1", (body.profile_id,)).fetchone()
        delivery = con.execute("SELECT * FROM delivery_options WHERE id = ? AND enabled = 1", (body.delivery_id,)).fetchone()
    if not model or not profile or not delivery:
        fail(404, "Model, print profile, or delivery option not found")
    slicer = os.environ.get("LUNA_SLICER_EXECUTABLE", "")
    if not slicer:
        fail(503, "Slicer is not configured")
    profile_path = (PROFILES / profile["profile_file"]).resolve()
    if profile_path.parent != PROFILES or not profile_path.is_file():
        fail(503, "Print profile is unavailable")
    try:
        estimates = slice_model(UPLOADS / (model["id"] + model["extension"]), profile_path, slicer)
        rates = json.loads(profile["rates"])
        rates["delivery"] = delivery["charge"]
        details = calculate_quote(estimates, rates)
        unrounded_total = Decimal(str(details["total"]))
        total = int(unrounded_total.to_integral_value(rounding=ROUND_CEILING))
    except (ValueError, RuntimeError, OSError, KeyError, InvalidOperation) as exc:
        fail(422, f"Could not calculate quotation: {exc}")
    if not 2 <= total <= 2**63 - 1:
        fail(422, "Quote total is outside the supported range")
    deposit = (total + 1) // 2
    details.update({"estimates": estimates,
                    "profile": {key: profile[key] for key in ("id", "name", "material", "colour", "quality", "infill")},
                    "delivery_option": {key: delivery[key] for key in ("id", "name", "zone", "timeframe")},
                    "currency": "KES", "total": str(total),
                    "deposit": str(deposit), "remaining": str(total - deposit),
                    "rounding_adjustment": str(Decimal(total) - unrounded_total),
                    "rounding": "M-Pesa amounts are rounded up to whole KES"})
    quote_id = str(uuid.uuid4())
    created = now()
    expires = (datetime.now(timezone.utc) + timedelta(hours=24)).isoformat()
    with db() as con:
        con.execute("INSERT INTO quotes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (quote_id, user["id"], model["id"], profile["id"], delivery["id"],
                     json.dumps(details), total, deposit, created, expires))
    return {"id": quote_id, "expires_at": expires, "details": details}


@app.get("/quotes/{quote_id}")
def get_quote(quote_id: str, user=Depends(current_user)):
    with db() as con:
        row = con.execute("SELECT * FROM quotes WHERE id = ? AND user_id = ?", (quote_id, user["id"])).fetchone()
        if not row:
            fail(404, "Quote not found")
        return {**dict(row), "details": json.loads(row["details"])}


class OrderRequest(BaseModel):
    quote_id: str
    delivery_address: str = Field(max_length=1000)
    contact_phone: str = Field(min_length=9, max_length=20)
    notes: str = Field(default="", max_length=2000)


@app.post("/orders", status_code=201)
def create_order(body: OrderRequest, user=Depends(current_user)):
    with db() as con:
        q = con.execute("SELECT * FROM quotes WHERE id = ? AND user_id = ?", (body.quote_id, user["id"])).fetchone()
        if not q:
            fail(404, "Quote not found")
        if q["expires_at"] <= now():
            fail(409, "Quote has expired; request a new quote")
        if con.execute("SELECT 1 FROM orders WHERE quote_id = ?", (q["id"],)).fetchone():
            fail(409, "Quote has already been used")
        oid = str(uuid.uuid4())
        tracking = "L" + secrets.token_hex(6).upper()[:11]
        con.execute("INSERT INTO orders VALUES (?, ?, ?, ?, 'order_received', ?, ?, 0, ?, ?, ?, ?)",
                    (oid, tracking, user["id"], q["id"], q["amount"], q["deposit"], body.delivery_address,
                     body.contact_phone, body.notes, now()))
        order = con.execute("SELECT * FROM orders WHERE id = ?", (oid,)).fetchone()
        event(con, order, "order_received", f"Order {tracking} received; deposit required.")
        return dict(order)


@app.get("/orders")
def list_orders(user=Depends(current_user)):
    with db() as con:
        return [dict(r) for r in con.execute("SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC", (user["id"],))]


@app.get("/orders/{order_id}")
def get_order(order_id: str, user=Depends(current_user)):
    with db() as con:
        row = owned_order(con, order_id, user)
        events = [dict(r) for r in con.execute("SELECT status, message, created_at FROM order_events WHERE order_id = ? ORDER BY id", (order_id,))]
        payments = [dict(r) for r in con.execute("SELECT id, amount, state, receipt, description, created_at FROM payments WHERE order_id = ? ORDER BY created_at", (order_id,))]
        quote_row = con.execute("SELECT details FROM quotes WHERE id = ?", (row["quote_id"],)).fetchone()
        return {**dict(row), "balance": row["total"] - row["paid"], "events": events,
                "payments": payments, "quotation": json.loads(quote_row["details"])}


class PaymentRequest(BaseModel):
    phone: str = Field(min_length=9, max_length=20)


@app.post("/orders/{order_id}/payments/mpesa", status_code=202)
def mpesa_payment(order_id: str, body: PaymentRequest, user=Depends(current_user)):
    settings = {key: os.environ.get("MPESA_" + key, "") for key in
                ("CONSUMER_KEY", "CONSUMER_SECRET", "SHORTCODE", "PASSKEY", "CALLBACK_URL", "CALLBACK_TOKEN")}
    if not all(settings.values()):
        fail(503, "M-Pesa is not configured")
    if not settings["CALLBACK_URL"].startswith("https://") or not re.fullmatch(r"[A-Za-z0-9_-]{32,}", settings["CALLBACK_TOKEN"]):
        fail(503, "M-Pesa callback URL or token is invalid")
    payment_id = str(uuid.uuid4())
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        order = owned_order(con, order_id, user)
        if order["status"] in ("delivered", "rejected"):
            fail(409, "Order is complete or rejected")
        if con.execute("SELECT 1 FROM payments WHERE order_id = ? AND state IN ('initiating', 'pending', 'unknown')", (order_id,)).fetchone():
            fail(409, "A payment is pending or requires reconciliation")
        amount = order["deposit"] - order["paid"] if order["paid"] < order["deposit"] else order["total"] - order["paid"]
        if amount <= 0:
            fail(409, "Order is already paid")
        con.execute("INSERT INTO payments (id, order_id, amount, phone, state, created_at) VALUES (?, ?, ?, ?, 'initiating', ?)",
                    (payment_id, order_id, amount, body.phone, now()))
    try:
        response = initiate_stk_push(
            consumer_key=settings["CONSUMER_KEY"], consumer_secret=settings["CONSUMER_SECRET"],
            shortcode=settings["SHORTCODE"], passkey=settings["PASSKEY"],
            callback_url=settings["CALLBACK_URL"].rstrip("/") + "/payments/mpesa/callback/" + settings["CALLBACK_TOKEN"],
            phone=body.phone, amount_kes=amount, account_reference=order["tracking_number"],
            transaction_desc="Luna printing order", base_url=os.environ.get("MPESA_BASE_URL", "https://sandbox.safaricom.co.ke"))
        checkout = response["CheckoutRequestID"]
    except ValueError as exc:
        with db() as con:
            con.execute("UPDATE payments SET state = 'failed', description = ? WHERE id = ?", (str(exc), payment_id))
        fail(422, f"Invalid M-Pesa request: {exc}")
    except (RuntimeError, OSError, KeyError) as exc:
        with db() as con:
            con.execute("UPDATE payments SET state = 'unknown', description = ? WHERE id = ?",
                        ("Initiation outcome uncertain; reconcile with M-Pesa", payment_id))
        fail(502, f"M-Pesa initiation outcome uncertain; contact support: {exc}")
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        con.execute("UPDATE payments SET checkout_id = ?, state = 'pending' WHERE id = ?", (checkout, payment_id))
        early = con.execute("SELECT payload FROM early_callbacks WHERE checkout_id = ?", (checkout,)).fetchone()
    if early:
        mpesa_callback(settings["CALLBACK_TOKEN"], json.loads(early["payload"]))
        with db() as con:
            con.execute("DELETE FROM early_callbacks WHERE checkout_id = ?", (checkout,))
    return {"payment_id": payment_id, "amount": amount, "currency": "KES", "state": "submitted"}


def kenya_phone(phone):
    digits = re.sub(r"[\s+-]", "", str(phone))
    if digits.startswith("0"):
        digits = "254" + digits[1:]
    return digits


@app.post("/payments/mpesa/callback/{callback_token}")
def mpesa_callback(callback_token: str, payload: dict[str, Any]):
    expected = os.environ.get("MPESA_CALLBACK_TOKEN", "")
    if not expected or not hmac.compare_digest(callback_token, expected):
        fail(403, "Invalid callback token")
    try:
        result = parse_callback(payload)
    except (ValueError, KeyError, TypeError) as exc:
        fail(400, f"Invalid callback: {exc}")
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        payment = con.execute("SELECT * FROM payments WHERE checkout_id = ?", (result["checkout_request_id"],)).fetchone()
        if not payment:
            raw = json.dumps(payload)
            if len(raw) > 65536:
                fail(413, "Callback too large")
            con.execute("INSERT OR IGNORE INTO early_callbacks VALUES (?, ?, ?)",
                        (result["checkout_request_id"], raw, now()))
            return {"message": "Callback queued for reconciliation"}
        if payment["state"] == "completed" and not result["success"]:
            fail(409, "Conflicting callback; manual reconciliation required")
        if payment["state"] == "failed" and result["success"]:
            fail(409, "Payment was marked failed but callback reports success; manual reconciliation required")
        if payment["state"] in ("completed", "failed"):
            return {"message": "Callback already processed"}
        order = con.execute("SELECT * FROM orders WHERE id = ?", (payment["order_id"],)).fetchone()
        if not result["success"]:
            con.execute("UPDATE payments SET state = 'failed', description = ? WHERE id = ?", (result["description"], payment["id"]))
            notify(con, order, "M-Pesa payment failed or was cancelled.")
            return {"message": "Failure recorded"}
        try:
            amount = Decimal(str(result["amount"]))
        except InvalidOperation:
            fail(400, "Invalid payment amount")
        if amount != payment["amount"] or kenya_phone(result["phone"]) != kenya_phone(payment["phone"]):
            fail(400, "Payment amount or phone does not match the request")
        if order["paid"] + payment["amount"] > order["total"]:
            fail(409, "Payment exceeds order balance; manual reconciliation required")
        if con.execute("SELECT 1 FROM payments WHERE receipt = ?", (result["receipt"],)).fetchone():
            fail(409, "Receipt already recorded")
        con.execute("UPDATE payments SET state = 'completed', receipt = ?, description = ? WHERE id = ?",
                    (result["receipt"], result["description"], payment["id"]))
        paid = order["paid"] + payment["amount"]
        status = "payment_confirmed" if order["status"] == "order_received" and paid >= order["deposit"] else order["status"]
        con.execute("UPDATE orders SET paid = ?, status = ? WHERE id = ?", (paid, status, order["id"]))
        event(con, order, status, f"Payment of KES {payment['amount']} confirmed; receipt {result['receipt']}.")
    return {"message": "Payment recorded"}


class StatusUpdate(BaseModel):
    status: Literal["technical_review", "approved", "rejected", "printing", "finishing", "quality_inspection", "ready", "out_for_delivery", "delivered"]
    message: str = Field(default="", max_length=1000)


@app.patch("/admin/orders/{order_id}/status")
def update_status(order_id: str, body: StatusUpdate, user=Depends(admin)):
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        order = owned_order(con, order_id, user)
        is_collection = order["status"] == "ready" and body.status == "delivered"
        is_rejection = order["status"] == "technical_review" and body.status == "rejected"
        if order["status"] == "rejected":
            fail(409, "Rejected orders cannot progress")
        if body.status == "rejected" and not is_rejection:
            fail(409, "Orders can only be rejected during technical review")
        if not is_collection and not is_rejection and STAGES.index(body.status) != STAGES.index(order["status"]) + 1:
            fail(409, "Statuses must follow the production sequence")
        if is_rejection and not body.message.strip():
            fail(422, "A rejection reason is required")
        if order["paid"] < order["deposit"]:
            fail(409, "Deposit must be confirmed before technical review")
        if body.status in ("out_for_delivery", "delivered") and order["paid"] < order["total"]:
            fail(409, "Full payment required before dispatch or collection")
        con.execute("UPDATE orders SET status = ? WHERE id = ?", (body.status, order_id))
        event(con, order, body.status, body.message or f"Order status changed to {body.status.replace('_', ' ')}.")
    return {"status": body.status}


class ManualPayment(BaseModel):
    amount: int = Field(gt=0)
    reference: str = Field(min_length=1, max_length=100)
    method: Literal["cash", "bank_transfer", "other"]


@app.post("/admin/orders/{order_id}/payments", status_code=201)
def record_manual_payment(order_id: str, body: ManualPayment, user=Depends(admin)):
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        order = owned_order(con, order_id, user)
        if con.execute("SELECT 1 FROM payments WHERE order_id = ? AND state IN ('initiating', 'pending', 'unknown')", (order_id,)).fetchone():
            fail(409, "Reconcile the existing M-Pesa request before recording another payment")
        if body.amount > order["total"] - order["paid"]:
            fail(409, "Payment exceeds order balance")
        if con.execute("SELECT 1 FROM payments WHERE receipt = ?", (body.reference,)).fetchone():
            fail(409, "Receipt already recorded")
        payment_id = str(uuid.uuid4())
        con.execute("""INSERT INTO payments (id, order_id, amount, phone, state, receipt, description, created_at)
                       VALUES (?, ?, ?, ?, 'completed', ?, ?, ?)""",
                    (payment_id, order_id, body.amount, order["contact_phone"], body.reference, body.method, now()))
        paid = order["paid"] + body.amount
        status = "payment_confirmed" if order["status"] == "order_received" and paid >= order["deposit"] else order["status"]
        con.execute("UPDATE orders SET paid = ?, status = ? WHERE id = ?", (paid, status, order_id))
        event(con, order, status, f"Payment of KES {body.amount} recorded; reference {body.reference}.")
    return {"id": payment_id, "state": "completed", "paid": paid}


class PaymentReconciliation(BaseModel):
    reason: str = Field(min_length=10, max_length=1000)


@app.post("/admin/payments/{payment_id}/mark-not-paid")
def mark_payment_not_paid(payment_id: str, body: PaymentReconciliation, user=Depends(admin)):
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        payment = con.execute("SELECT * FROM payments WHERE id = ?", (payment_id,)).fetchone()
        if not payment:
            fail(404, "Payment not found")
        if payment["state"] not in ("unknown", "pending", "initiating"):
            fail(409, "Payment is not awaiting reconciliation")
        con.execute("UPDATE payments SET state = 'failed', description = ? WHERE id = ?",
                    ("Manually reconciled as unpaid: " + body.reason, payment_id))
        order = con.execute("SELECT * FROM orders WHERE id = ?", (payment["order_id"],)).fetchone()
        notify(con, order, "A payment request was reconciled as unpaid.")
    return {"state": "failed"}


@app.get("/admin/orders")
def admin_orders(user=Depends(admin)):
    with db() as con:
        return [dict(r) for r in con.execute("SELECT * FROM orders ORDER BY created_at DESC")]


@app.get("/admin/analytics")
def analytics(user=Depends(admin)):
    with db() as con:
        totals = dict(con.execute("""SELECT COUNT(*) AS order_count, COALESCE(SUM(total),0) AS quoted_kes,
           COALESCE(SUM(paid),0) AS received_kes, COALESCE(SUM(total-paid),0) AS outstanding_kes FROM orders""").fetchone())
        materials = [dict(r) for r in con.execute("""SELECT p.material, COUNT(*) AS orders FROM orders o
          JOIN quotes q ON q.id=o.quote_id JOIN profiles p ON p.id=q.profile_id
          GROUP BY p.material ORDER BY orders DESC""")]
        return {**totals, "materials": materials}


@app.get("/notifications")
def notifications(user=Depends(current_user)):
    with db() as con:
        return [dict(r) for r in con.execute("SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC", (user["id"],))]


@app.post("/notifications/{notification_id}/read")
def read_notification(notification_id: int, user=Depends(current_user)):
    with db() as con:
        result = con.execute("UPDATE notifications SET read = 1 WHERE id = ? AND user_id = ?", (notification_id, user["id"]))
        if not result.rowcount:
            fail(404, "Notification not found")
    return {"read": True}


class Message(BaseModel):
    body: str = Field(min_length=1, max_length=5000)
    order_id: str | None = None


@app.post("/messages", status_code=201)
def send_message(body: Message, user=Depends(current_user)):
    with db() as con:
        if body.order_id:
            owned_order(con, body.order_id, user)
        result = con.execute("INSERT INTO messages (user_id, order_id, body, created_at) VALUES (?, ?, ?, ?)",
                             (user["id"], body.order_id, body.body, now()))
        return {"id": result.lastrowid}


@app.get("/messages")
def list_messages(user=Depends(current_user)):
    with db() as con:
        if user["is_admin"]:
            rows = con.execute("SELECT * FROM messages ORDER BY id DESC")
        else:
            rows = con.execute("SELECT * FROM messages WHERE user_id = ? ORDER BY id DESC", (user["id"],))
        return [dict(r) for r in rows]


class AdminReply(BaseModel):
    body: str = Field(min_length=1, max_length=5000)


@app.post("/admin/messages/{message_id}/reply", status_code=201)
def reply_to_message(message_id: int, body: AdminReply, user=Depends(admin)):
    with db() as con:
        original = con.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone()
        if not original:
            fail(404, "Message not found")
        result = con.execute("INSERT INTO messages (user_id, order_id, body, created_at) VALUES (?, ?, ?, ?)",
                             (original["user_id"], original["order_id"], "Luna support: " + body.body, now()))
        con.execute("INSERT INTO notifications (user_id, order_id, message, created_at) VALUES (?, ?, ?, ?)",
                    (original["user_id"], original["order_id"], "Luna support replied to your message.", now()))
    return {"id": result.lastrowid}


class Address(BaseModel):
    label: str = Field(min_length=1, max_length=100)
    address: str = Field(min_length=1, max_length=1000)


@app.post("/addresses", status_code=201)
def add_address(body: Address, user=Depends(current_user)):
    aid = str(uuid.uuid4())
    with db() as con:
        con.execute("INSERT INTO addresses VALUES (?, ?, ?, ?)", (aid, user["id"], body.label, body.address))
    return {"id": aid}


@app.get("/addresses")
def list_addresses(user=Depends(current_user)):
    with db() as con:
        return [dict(r) for r in con.execute("SELECT id, label, address FROM addresses WHERE user_id = ?", (user["id"],))]


class SavedConfig(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    profile_id: str


@app.post("/saved-configurations", status_code=201)
def save_config(body: SavedConfig, user=Depends(current_user)):
    cid = str(uuid.uuid4())
    with db() as con:
        if not con.execute("SELECT 1 FROM profiles WHERE id = ? AND enabled = 1", (body.profile_id,)).fetchone():
            fail(404, "Profile not found")
        con.execute("INSERT INTO saved_configs VALUES (?, ?, ?, ?)", (cid, user["id"], body.name, body.profile_id))
    return {"id": cid}


@app.get("/saved-configurations")
def configs(user=Depends(current_user)):
    with db() as con:
        return [dict(r) for r in con.execute("SELECT id, name, profile_id FROM saved_configs WHERE user_id = ?", (user["id"],))]


class Inquiry(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    email: str = Field(min_length=3, max_length=254)
    kind: Literal["contact", "custom_design", "quotation"]
    message: str = Field(min_length=1, max_length=5000)


@app.post("/inquiries", status_code=201)
def create_inquiry(body: Inquiry):
    iid = str(uuid.uuid4())
    with db() as con:
        con.execute("INSERT INTO inquiries VALUES (?, ?, ?, ?, ?, ?)",
                    (iid, body.name, normalized_email(body.email), body.kind, body.message, now()))
    return {"id": iid}


@app.get("/admin/inquiries")
def list_inquiries(user=Depends(admin)):
    with db() as con:
        return [dict(r) for r in con.execute("SELECT * FROM inquiries ORDER BY created_at DESC")]
