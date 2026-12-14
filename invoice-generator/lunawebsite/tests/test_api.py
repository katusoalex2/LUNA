import importlib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient


@pytest.fixture
def api(tmp_path, monkeypatch):
    monkeypatch.setenv("LUNA_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("LUNA_PROFILE_DIR", str(tmp_path / "profiles"))
    monkeypatch.setenv("LUNA_ADMIN_EMAIL", "admin@example.com")
    monkeypatch.setenv("LUNA_ADMIN_PASSWORD", "long-enough-password")
    monkeypatch.setenv("LUNA_SLICER_EXECUTABLE", "slicer")
    for key in ("CONSUMER_KEY", "CONSUMER_SECRET", "SHORTCODE", "PASSKEY"):
        monkeypatch.setenv("MPESA_" + key, "test")
    monkeypatch.setenv("MPESA_CALLBACK_URL", "https://example.com")
    monkeypatch.setenv("MPESA_CALLBACK_TOKEN", "a" * 40)
    import app.main as module
    module = importlib.reload(module)
    monkeypatch.setattr(module, "slice_model", lambda *args: {"grams": 10, "filament_mm": 500, "seconds": 3600})
    monkeypatch.setattr(module, "initiate_stk_push", lambda **kwargs: {"CheckoutRequestID": "checkout-1"})
    with TestClient(module.app) as client:
        (Path(module.PROFILES) / "pla.ini").write_text("profile")
        yield client, module


def headers(token):
    return {"Authorization": "Bearer " + token}


def test_website_and_frontend_assets_are_served(api):
    client, _ = api
    response = client.get("/")
    assert response.status_code == 200
    assert "Luna 3D Printing" in response.text
    for path in ("/static/style.css", "/static/app.js", "/static/viewer.js"):
        assert client.get(path).status_code == 200
    assert client.get("/health").json() == {"status": "ok"}


def setup_order(client):
    admin = client.post("/auth/login", json={"email": "admin@example.com", "password": "long-enough-password"}).json()["token"]
    user = client.post("/auth/register", json={"name": "Jane", "email": "jane@example.com", "password": "long-enough-password"}).json()["token"]
    rates = {"material_per_gram": "2", "machine_per_hour": "10", "electricity_per_kwh": "20",
             "power_kw": "0.1", "labour": "5", "quality_charge": "0", "finishing_charge": "0", "tax_percent": "16"}
    response = client.put("/admin/profiles/pla", headers=headers(admin), json={
        "name": "PLA 15%", "material": "PLA", "colour": "black", "quality": "standard",
        "infill": 15, "profile_file": "pla.ini", "rates": rates})
    assert response.status_code == 200, response.text
    assert client.put("/admin/delivery-options/pickup", headers=headers(admin), json={
        "name": "Pickup", "zone": "collection", "charge": "0", "timeframe": "2 days"}).status_code == 200
    model = client.post("/models", headers=headers(user), files={"file": ("model.stl", b"solid model\nendsolid model", "application/octet-stream")})
    assert model.status_code == 201
    quote = client.post("/quotes", headers=headers(user), json={"model_id": model.json()["id"], "profile_id": "pla", "delivery_id": "pickup"})
    assert quote.status_code == 201, quote.text
    data = quote.json()["details"]
    assert data["total"] == "43" and data["deposit"] == "22" and data["remaining"] == "21"
    assert data["rounding_adjustment"] == "0.08"
    order = client.post("/orders", headers=headers(user), json={
        "quote_id": quote.json()["id"], "delivery_address": "Pickup", "contact_phone": "0712345678"})
    assert order.status_code == 201, order.text
    return admin, user, order.json(), quote.json()["id"], model.json()["id"]


def callback(amount=22, phone=254712345678, receipt="ABC123"):
    return {"Body": {"stkCallback": {"CheckoutRequestID": "checkout-1", "ResultCode": 0,
            "ResultDesc": "Success", "CallbackMetadata": {"Item": [
                {"Name": "Amount", "Value": amount}, {"Name": "PhoneNumber", "Value": phone},
                {"Name": "MpesaReceiptNumber", "Value": receipt}]}}}}


def test_order_payment_and_production(api):
    client, module = api
    admin, user, order, quote, model = setup_order(client)
    oid = order["id"]
    assert client.post("/orders", headers=headers(user), json={"quote_id": quote, "delivery_address": "", "contact_phone": "0712345678"}).status_code == 409
    assert client.patch(f"/admin/orders/{oid}/status", headers=headers(admin), json={"status": "technical_review"}).status_code == 409
    assert client.post(f"/orders/{oid}/payments/mpesa", headers=headers(user), json={"phone": "0712345678"}).status_code == 202
    assert client.post(f"/orders/{oid}/payments/mpesa", headers=headers(user), json={"phone": "0712345678"}).status_code == 409
    url = "/payments/mpesa/callback/" + "a" * 40
    assert client.post("/payments/mpesa/callback/wrong", json=callback()).status_code == 403
    assert client.post(url, json=callback(amount=21)).status_code == 400
    assert client.post(url, json=callback(phone=254711111111)).status_code == 400
    assert client.post(url, json=callback()).status_code == 200
    assert client.post(url, json=callback()).status_code == 200
    failure = {"Body": {"stkCallback": {"CheckoutRequestID": "checkout-1",
                "ResultCode": 1032, "ResultDesc": "Cancelled"}}}
    assert client.post(url, json=failure).status_code == 409
    order_data = client.get(f"/orders/{oid}", headers=headers(user)).json()
    assert order_data["paid"] == 22 and order_data["status"] == "payment_confirmed"
    for stage in ("technical_review", "approved", "printing", "finishing", "quality_inspection", "ready"):
        assert client.patch(f"/admin/orders/{oid}/status", headers=headers(admin), json={"status": stage}).status_code == 200
    assert client.patch(f"/admin/orders/{oid}/status", headers=headers(admin), json={"status": "delivered"}).status_code == 409
    assert client.post(f"/admin/orders/{oid}/payments", headers=headers(admin), json={
        "amount": 21, "method": "cash", "reference": "CASH-1"}).status_code == 201
    assert client.patch(f"/admin/orders/{oid}/status", headers=headers(admin), json={"status": "delivered"}).status_code == 200
    assert client.get(f"/orders/{oid}", headers=headers(user)).json()["balance"] == 0
    assert client.get("/admin/analytics", headers=headers(admin)).json()["received_kes"] == 43


def test_authorization_and_private_models(api):
    client, _ = api
    admin, user, order, quote, model = setup_order(client)
    guest = client.post("/auth/guest", json={"name": "Guest"}).json()["token"]
    assert client.get(f"/models/{model}", headers=headers(guest)).status_code == 404
    assert client.get(f"/orders/{order['id']}", headers=headers(guest)).status_code == 404
    assert client.get("/admin/orders", headers=headers(user)).status_code == 403
    assert client.get(f"/models/{model}", headers=headers(admin)).status_code == 200
    assert client.get("/orders").status_code == 401


def test_uncertain_payment_blocks_retry_until_reconciled(api, monkeypatch):
    client, module = api
    admin, user, order, _, _ = setup_order(client)
    def failure(**kwargs):
        raise RuntimeError("network timeout")
    monkeypatch.setattr(module, "initiate_stk_push", failure)
    url = f"/orders/{order['id']}/payments/mpesa"
    assert client.post(url, headers=headers(user), json={"phone": "0712345678"}).status_code == 502
    assert client.post(url, headers=headers(user), json={"phone": "0712345678"}).status_code == 409
    payment = client.get(f"/orders/{order['id']}", headers=headers(admin)).json()["payments"][0]
    assert payment["state"] == "unknown"
    assert client.post(f"/admin/payments/{payment['id']}/mark-not-paid", headers=headers(admin),
                       json={"reason": "Confirmed unpaid with provider"}).status_code == 200
    assert client.post(f"/admin/orders/{order['id']}/payments", headers=headers(admin),
                       json={"amount": 22, "method": "bank_transfer", "reference": "BANK-1"}).status_code == 201


def test_early_callback_and_rejection(api, monkeypatch):
    client, module = api
    admin, user, order, _, _ = setup_order(client)
    def early_callback(**kwargs):
        response = client.post("/payments/mpesa/callback/" + "a" * 40, json=callback())
        assert response.json()["message"] == "Callback queued for reconciliation"
        return {"CheckoutRequestID": "checkout-1"}
    monkeypatch.setattr(module, "initiate_stk_push", early_callback)
    oid = order["id"]
    assert client.post(f"/orders/{oid}/payments/mpesa", headers=headers(user), json={"phone": "0712345678"}).status_code == 202
    assert client.get(f"/orders/{oid}", headers=headers(user)).json()["paid"] == 22
    status_url = f"/admin/orders/{oid}/status"
    assert client.patch(status_url, headers=headers(admin), json={"status": "rejected", "message": "Problem"}).status_code == 409
    assert client.patch(status_url, headers=headers(admin), json={"status": "technical_review"}).status_code == 200
    assert client.patch(status_url, headers=headers(admin), json={"status": "rejected"}).status_code == 422
    assert client.patch(status_url, headers=headers(admin), json={"status": "rejected", "message": "Model is not printable"}).status_code == 200
    assert client.patch(status_url, headers=headers(admin), json={"status": "approved"}).status_code == 409
