"""Standalone Daraja STK Push client.

Daraja callbacks are not cryptographically signed. Secure the callback endpoint
with a random URL token and verify its amount, phone and checkout request ID
against the stored transaction before treating a payment as complete.
"""

import base64
import json
import math
import re
from datetime import datetime, timedelta, timezone
from urllib import error, parse, request


class MpesaAPIError(RuntimeError):
    """A Daraja request failed or returned an invalid response."""


def _phone_number(phone):
    if not isinstance(phone, str):
        raise ValueError("phone must be a Kenyan mobile number")
    match = re.fullmatch(r"(?:0|254|\+254)([17][0-9]{8})", phone.strip())
    if not match:
        raise ValueError("phone must be in 07, 01, or 254 format")
    return "254" + match.group(1)


def _request_json(req, timeout):
    try:
        with request.urlopen(req, timeout=timeout) as response:
            data = json.loads(response.read().decode("utf-8"))
    except error.HTTPError as exc:
        raise MpesaAPIError(f"Daraja HTTP error {exc.code}") from exc
    except (error.URLError, TimeoutError, OSError) as exc:
        raise MpesaAPIError(f"Daraja connection failed: {exc.reason if isinstance(exc, error.URLError) else exc}") from exc
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise MpesaAPIError("Daraja returned invalid JSON") from exc
    if not isinstance(data, dict):
        raise MpesaAPIError("Daraja returned a non-object response")
    return data


def initiate_stk_push(
    *,
    consumer_key: str,
    consumer_secret: str,
    shortcode: str,
    passkey: str,
    callback_url: str,
    phone: str,
    amount_kes: int,
    account_reference: str,
    transaction_desc: str,
    base_url: str = "https://sandbox.safaricom.co.ke",
    timeout: int = 20,
) -> dict:
    """Authenticate and send an STK Push, returning Daraja's JSON response.

    An accepted request is not confirmation of payment. Validate the eventual
    callback against the stored request as described in this module's docstring.
    """
    normalized_phone = _phone_number(phone)
    if isinstance(amount_kes, bool) or not isinstance(amount_kes, int) or amount_kes <= 0:
        raise ValueError("amount_kes must be a positive integer")
    for name, value in (
        ("consumer_key", consumer_key), ("consumer_secret", consumer_secret),
        ("shortcode", shortcode), ("passkey", passkey),
        ("callback_url", callback_url), ("account_reference", account_reference),
        ("transaction_desc", transaction_desc),
    ):
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"{name} must be a non-empty string")
    if not isinstance(base_url, str):
        raise ValueError("base_url must be an HTTPS URL")
    url = parse.urlsplit(base_url)
    if url.scheme != "https" or not url.netloc or url.username or url.password or url.query or url.fragment:
        raise ValueError("base_url must be an HTTPS URL without credentials, query or fragment")
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("timeout must be positive")

    root = base_url.rstrip("/")
    credentials = base64.b64encode(f"{consumer_key}:{consumer_secret}".encode("utf-8")).decode("ascii")
    auth_request = request.Request(
        root + "/oauth/v1/generate?grant_type=client_credentials",
        headers={"Authorization": "Basic " + credentials, "Accept": "application/json"},
    )
    auth = _request_json(auth_request, timeout)
    token = auth.get("access_token")
    if not isinstance(token, str) or not token.strip():
        raise MpesaAPIError("Daraja OAuth response did not contain an access token")

    timestamp = datetime.now(timezone(timedelta(hours=3))).strftime("%Y%m%d%H%M%S")
    password = base64.b64encode(f"{shortcode}{passkey}{timestamp}".encode("utf-8")).decode("ascii")
    body = {
        "BusinessShortCode": shortcode,
        "Password": password,
        "Timestamp": timestamp,
        "TransactionType": "CustomerPayBillOnline",
        "Amount": amount_kes,
        "PartyA": normalized_phone,
        "PartyB": shortcode,
        "PhoneNumber": normalized_phone,
        "CallBackURL": callback_url,
        "AccountReference": account_reference,
        "TransactionDesc": transaction_desc,
    }
    push_request = request.Request(
        root + "/mpesa/stkpush/v1/processrequest",
        data=json.dumps(body).encode("utf-8"),
        headers={"Authorization": "Bearer " + token, "Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    result = _request_json(push_request, timeout)
    if str(result.get("ResponseCode")) != "0":
        code = result.get("ResponseCode", result.get("errorCode", "unknown"))
        message = result.get("ResponseDescription", result.get("errorMessage", "request rejected"))
        raise MpesaAPIError(f"Daraja STK Push failed ({code}): {message}")
    if not isinstance(result.get("CheckoutRequestID"), str) or not result["CheckoutRequestID"].strip():
        raise MpesaAPIError("Daraja STK Push response did not contain a checkout request ID")
    return result


def parse_callback(payload: dict) -> dict:
    """Parse an unauthenticated Daraja callback; this does not verify payment."""
    if not isinstance(payload, dict) or not isinstance(payload.get("Body"), dict):
        raise ValueError("callback must contain a Body object")
    callback = payload["Body"].get("stkCallback")
    if not isinstance(callback, dict):
        raise ValueError("callback must contain an stkCallback object")
    checkout_id = callback.get("CheckoutRequestID")
    code = callback.get("ResultCode")
    description = callback.get("ResultDesc")
    if not isinstance(checkout_id, str) or not checkout_id.strip():
        raise ValueError("callback must contain a checkout request ID")
    if isinstance(code, bool) or not isinstance(code, int):
        raise ValueError("callback result code must be an integer")
    if not isinstance(description, str) or not description.strip():
        raise ValueError("callback must contain a result description")
    result = {
        "checkout_request_id": checkout_id,
        "success": code == 0,
        "result_code": code,
        "description": description,
        "amount": None,
        "receipt": None,
        "phone": None,
    }
    if code != 0:
        return result
    metadata = callback.get("CallbackMetadata")
    if not isinstance(metadata, dict) or not isinstance(metadata.get("Item"), list):
        raise ValueError("successful callback must contain metadata items")
    values = {}
    for item in metadata["Item"]:
        if not isinstance(item, dict) or not isinstance(item.get("Name"), str):
            raise ValueError("callback metadata item must have a name")
        name = item["Name"]
        if name in values:
            raise ValueError(f"duplicate callback metadata item: {name}")
        values[name] = item.get("Value")
    amount = values.get("Amount")
    receipt = values.get("MpesaReceiptNumber")
    phone = values.get("PhoneNumber")
    if isinstance(amount, bool) or not isinstance(amount, (int, float)) or not math.isfinite(amount) or amount <= 0:
        raise ValueError("successful callback must contain a positive amount")
    if not isinstance(receipt, str) or not receipt.strip():
        raise ValueError("successful callback must contain a receipt")
    if isinstance(phone, int) and not isinstance(phone, bool):
        phone = str(phone)
    normalized_phone = _phone_number(phone)
    result.update(amount=amount, receipt=receipt, phone=normalized_phone)
    return result
