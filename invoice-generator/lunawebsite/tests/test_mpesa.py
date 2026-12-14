import base64
import json
import unittest
from datetime import datetime
from io import BytesIO
from unittest.mock import patch
from urllib.error import HTTPError, URLError

from app.mpesa import MpesaAPIError, initiate_stk_push, parse_callback


PARAMS = {
    "consumer_key": "key",
    "consumer_secret": "secret",
    "shortcode": "174379",
    "passkey": "passkey",
    "callback_url": "https://example.test/callback/random-token",
    "phone": "0712345678",
    "amount_kes": 25,
    "account_reference": "order",
    "transaction_desc": "Purchase",
}


def response(value):
    return BytesIO(json.dumps(value).encode("utf-8"))


def callback(code=0):
    data = {
        "CheckoutRequestID": "checkout-1",
        "ResultCode": code,
        "ResultDesc": "Success" if code == 0 else "Cancelled",
    }
    if code == 0:
        data["CallbackMetadata"] = {
            "Item": [
                {"Name": "Amount", "Value": 25.0},
                {"Name": "MpesaReceiptNumber", "Value": "ABC123"},
                {"Name": "PhoneNumber", "Value": 254712345678},
                {"Name": "Balance"},
            ]
        }
    return {"Body": {"stkCallback": data}}


class InitiateTests(unittest.TestCase):
    @patch("app.mpesa.datetime")
    @patch("app.mpesa.request.urlopen")
    def test_request_authentication_and_payload(self, urlopen, clock):
        clock.now.return_value = datetime(2026, 11, 24, 21, 54, 49)
        expected = {"ResponseCode": "0", "CheckoutRequestID": "checkout-1"}
        urlopen.side_effect = [response({"access_token": "token"}), response(expected)]
        self.assertEqual(initiate_stk_push(**PARAMS), expected)
        self.assertEqual(clock.now.call_args.args[0].utcoffset(None).total_seconds(), 10800)
        auth, push = [call.args[0] for call in urlopen.call_args_list]
        self.assertEqual(auth.full_url, "https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials")
        self.assertEqual(auth.get_method(), "GET")
        self.assertEqual(auth.get_header("Authorization"), "Basic " + base64.b64encode(b"key:secret").decode())
        self.assertEqual(push.full_url, "https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest")
        self.assertEqual(push.get_method(), "POST")
        self.assertEqual(push.get_header("Authorization"), "Bearer token")
        self.assertEqual(push.get_header("Content-type"), "application/json")
        payload = json.loads(push.data)
        self.assertEqual(payload, {
            "BusinessShortCode": "174379",
            "Password": base64.b64encode(b"174379passkey20261124215449").decode(),
            "Timestamp": "20261124215449",
            "TransactionType": "CustomerPayBillOnline",
            "Amount": 25,
            "PartyA": "254712345678",
            "PartyB": "174379",
            "PhoneNumber": "254712345678",
            "CallBackURL": PARAMS["callback_url"],
            "AccountReference": "order",
            "TransactionDesc": "Purchase",
        })
        self.assertTrue(all(call.kwargs["timeout"] == 20 for call in urlopen.call_args_list))

    @patch("app.mpesa.request.urlopen")
    def test_phone_formats(self, urlopen):
        for phone, normalized in [
            ("0712345678", "254712345678"),
            ("0112345678", "254112345678"),
            ("254712345678", "254712345678"),
            ("254112345678", "254112345678"),
            ("+254712345678", "254712345678"),
        ]:
            with self.subTest(phone=phone):
                urlopen.side_effect = [response({"access_token": "token"}), response({"ResponseCode": "0", "CheckoutRequestID": "id"})]
                initiate_stk_push(**dict(PARAMS, phone=phone, base_url="https://api.example.test/", timeout=3))
                req = urlopen.call_args.args[0]
                self.assertEqual(json.loads(req.data)["PhoneNumber"], normalized)
                self.assertEqual(req.full_url, "https://api.example.test/mpesa/stkpush/v1/processrequest")
                self.assertEqual(urlopen.call_args.kwargs["timeout"], 3)

    @patch("app.mpesa.request.urlopen")
    def test_invalid_inputs_never_call_network(self, urlopen):
        cases = [
            ("phone", "071234567"), ("phone", "0212345678"),
            ("phone", "254812345678"), ("phone", 254712345678),
            ("amount_kes", 0), ("amount_kes", -1), ("amount_kes", 1.5),
            ("amount_kes", True), ("consumer_key", ""), ("shortcode", 123),
            ("base_url", "http://example.test"), ("base_url", "https://user:pass@example.test"),
            ("timeout", 0),
        ]
        for key, value in cases:
            with self.subTest(key=key, value=value):
                with self.assertRaises(ValueError):
                    initiate_stk_push(**dict(PARAMS, **{key: value}))
        urlopen.assert_not_called()

    @patch("app.mpesa.request.urlopen")
    def test_network_and_api_failures(self, urlopen):
        cases = [
            ([HTTPError("https://example.test", 401, "Unauthorized", {}, None)], "HTTP error 401"),
            ([URLError("offline")], "connection failed"),
            ([BytesIO(b"not json")], "invalid JSON"),
            ([response([])], "non-object"),
            ([response({"error": "bad credentials"})], "access token"),
            ([response({"access_token": "token"}), response({"ResponseCode": "1", "ResponseDescription": "rejected"})], "rejected"),
            ([response({"access_token": "token"}), response({"errorCode": "bad", "errorMessage": "failure"})], "failure"),
            ([response({"access_token": "token"}), response({"ResponseCode": "0"})], "checkout request ID"),
        ]
        for responses, message in cases:
            with self.subTest(message=message):
                urlopen.side_effect = responses
                with self.assertRaisesRegex(MpesaAPIError, message):
                    initiate_stk_push(**PARAMS)


class CallbackTests(unittest.TestCase):
    def test_success_and_failure(self):
        self.assertEqual(parse_callback(callback()), {
            "checkout_request_id": "checkout-1",
            "success": True,
            "result_code": 0,
            "description": "Success",
            "amount": 25.0,
            "receipt": "ABC123",
            "phone": "254712345678",
        })
        self.assertEqual(parse_callback(callback(1032)), {
            "checkout_request_id": "checkout-1",
            "success": False,
            "result_code": 1032,
            "description": "Cancelled",
            "amount": None,
            "receipt": None,
            "phone": None,
        })

    def test_invalid_structure(self):
        for payload in [None, {}, {"Body": []}, {"Body": {}}, {"Body": {"stkCallback": []}}]:
            with self.subTest(payload=payload):
                with self.assertRaises(ValueError):
                    parse_callback(payload)
        for field, value in [("CheckoutRequestID", ""), ("ResultCode", "0"), ("ResultCode", True), ("ResultDesc", None)]:
            with self.subTest(field=field, value=value):
                data = callback()
                data["Body"]["stkCallback"][field] = value
                with self.assertRaises(ValueError):
                    parse_callback(data)

    def test_success_requires_valid_unique_metadata(self):
        for name, value in [
            ("Amount", None), ("Amount", 0), ("Amount", True), ("Amount", float("nan")),
            ("MpesaReceiptNumber", ""), ("PhoneNumber", "0212345678"),
            ("PhoneNumber", True),
        ]:
            with self.subTest(name=name, value=value):
                data = callback()
                items = data["Body"]["stkCallback"]["CallbackMetadata"]["Item"]
                next(item for item in items if item["Name"] == name)["Value"] = value
                with self.assertRaises(ValueError):
                    parse_callback(data)
        for metadata in [None, {}, {"Item": {}}, {"Item": [None]}, {"Item": [{"Name": "Amount", "Value": 1}, {"Name": "Amount", "Value": 2}]}]:
            with self.subTest(metadata=metadata):
                data = callback()
                data["Body"]["stkCallback"]["CallbackMetadata"] = metadata
                with self.assertRaises(ValueError):
                    parse_callback(data)
        data = callback()
        del data["Body"]["stkCallback"]["CallbackMetadata"]["Item"][1]
        with self.assertRaises(ValueError):
            parse_callback(data)

    def test_string_phone_normalized(self):
        data = callback()
        items = data["Body"]["stkCallback"]["CallbackMetadata"]["Item"]
        next(item for item in items if item["Name"] == "PhoneNumber")["Value"] = "0112345678"
        self.assertEqual(parse_callback(data)["phone"], "254112345678")


if __name__ == "__main__":
    unittest.main()
