import copy
import json
import os
import unittest
from contextlib import contextmanager
from datetime import date, datetime
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import uuid4

from fastapi import HTTPException
from fastapi.testclient import TestClient
import psycopg

from backend.app import (
    COOKIE, PostgresCursor, app, check_broker_claim_assignment,
    claim_response, claim_scope, configured_database_url, database, get_claim,
    deactivate_account, email_configuration, httpx, password_hash,
)
from backend.workflow import ORIGINAL, apply_action, settlement_deadline, settlement_window, visible

HEADERS = {"X-RKA-Request": "1"}
BROKER = SimpleNamespace(role="broker", username="broker")
CLIENT = SimpleNamespace(role="client", username="owner")
INSURER = SimpleNamespace(role="insurer", username="contact", insurer="AXA Mansard")


class DatabaseAdapterTests(unittest.TestCase):
    def test_postgres_cursor_translates_qmark_parameters(self):
        cursor = MagicMock()
        db = PostgresCursor(cursor)
        result = db.execute("SELECT * FROM dbo.RkaUsers WHERE username = ? AND role = ?", "user", "broker")

        cursor.execute.assert_called_once_with(
            "SELECT * FROM dbo.RkaUsers WHERE username = %s AND role = %s",
            ("user", "broker"),
        )
        self.assertIs(result, cursor)

    def test_database_url_supports_hosting_and_legacy_prefixed_names(self):
        with patch.dict(os.environ, {"DATABASE_URL": "postgresql://db/app"}, clear=True):
            self.assertEqual(configured_database_url(), "postgresql://db/app")
        with patch.dict(os.environ, {"POSTGRES_URL": "postgresql://db/provider"}, clear=True):
            self.assertEqual(configured_database_url(), "postgresql://db/provider")
        with patch.dict(os.environ, {"RKA_DATABASE_URL": "postgresql://db/legacy"}, clear=True):
            self.assertEqual(configured_database_url(), "postgresql://db/legacy")

    def test_deadline_cron_requires_secret_and_runs_when_authorized(self):
        browser = TestClient(app, headers=HEADERS)
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(
                browser.get("/internal/cron/deadline-reminders").status_code, 503
            )
        with patch.dict(os.environ, {"CRON_SECRET": "expected"}, clear=True), \
                patch("backend.app.send_daily_deadline_notifications") as send_reminders:
            denied = browser.get(
                "/internal/cron/deadline-reminders",
                headers={"Authorization": "Bearer wrong"},
            )
            accepted = browser.get(
                "/internal/cron/deadline-reminders",
                headers={"Authorization": "Bearer expected"},
            )
        self.assertEqual(denied.status_code, 401)
        self.assertEqual(accepted.status_code, 200)
        self.assertEqual(accepted.json(), {"processed": True})
        send_reminders.assert_called_once_with()


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        self.claim = {
            "stage": 0, "amount": 1000, "loss": "Water damage from a pipe leak.",
            "docs": ["Evidence.jpg"], "log": [], "messages": [],
        }

    def apply(self, user, action, **data):
        apply_action(self.claim, user, action, data)

    def test_lifecycle_and_edited_approval(self):
        self.apply(BROKER, "verify")
        self.assertEqual(self.claim["policyVerificationStatus"], "verified")
        self.assertEqual(self.claim["policyVerifiedBy"], BROKER.username)
        self.assertIn("Policy verified by broker", self.claim["log"][0])
        verify_message = self.claim["messages"][-1]
        self.assertEqual(
            verify_message["text"],
            "We are sorry to hear about your loss. Please upload photographs, "
            "an incident report, policy schedule and repair estimate.",
        )
        self.assertTrue(verify_message["editable"])
        self.assertEqual(verify_message["senderUsername"], BROKER.username)
        self.assertIn("sentAt", verify_message)
        with self.assertRaises(HTTPException):
            self.apply(CLIENT, "submit")
        self.apply(CLIENT, "submit", documentsComplete=True)
        self.assertFalse(visible(INSURER, CLIENT.username, INSURER.insurer, self.claim))
        self.apply(BROKER, "approve_suggested", correction="Edited by broker")
        self.assertEqual(self.claim["review"]["approved"], "Edited by broker")
        self.assertEqual(self.claim["review"]["suggestion"], "Edited by broker")
        self.assertEqual(self.claim["review"]["original"], self.claim["loss"])
        self.assertTrue(visible(INSURER, CLIENT.username, INSURER.insurer, self.claim))
        self.assertFalse(visible(INSURER, CLIENT.username, "Other insurer", self.claim))
        self.assertFalse(visible(CLIENT, "another_client", INSURER.insurer, self.claim))
        self.apply(INSURER, "propose", amount=900, note="Assessment")
        with self.assertRaises(HTTPException):
            self.apply(INSURER, "issue")
        self.apply(CLIENT, "client_agree", message="I approve the offer.")
        self.apply(BROKER, "broker_agree", message="Approved and forwarded for processing.")
        self.apply(INSURER, "issue", message="Please review and sign the attached voucher.")
        self.apply(CLIENT, "sign", signature="Client", accepted=True,
                   message="Signed copy attached for your processing.")
        self.apply(BROKER, "send_voucher", message="Please proceed with settlement.")
        self.apply(INSURER, "payment", amount=900, reference="REF", date="2026-11-19")
        self.claim["eopIndex"] = 0
        with self.assertRaises(HTTPException):
            self.apply(CLIENT, "confirm")
        self.apply(BROKER, "forward")
        with self.assertRaises(HTTPException):
            self.apply(BROKER, "complete")
        self.apply(CLIENT, "confirm")
        self.assertEqual(self.claim["stage"], 7)
        self.assertTrue(self.claim["clientConfirmed"])
        self.assertNotIn("completedAt", self.claim)
        self.apply(BROKER, "complete")
        self.assertEqual(self.claim["stage"], 8)
        self.assertIn("completedAt", self.claim)
        self.assertNotIn("Settlement proposal.pdf", self.claim["docs"])
        self.assertNotIn("Discharge voucher.pdf", self.claim["docs"])
        self.assertNotIn("Executed discharge voucher.pdf", self.claim["docs"])
        self.assertNotIn("Evidence of payment.pdf", self.claim["docs"])

    def test_original_approval_and_role_gate(self):
        self.claim["stage"] = 2
        original = copy.deepcopy(self.claim)
        with self.assertRaises(HTTPException) as error:
            self.apply(CLIENT, "approve_original")
        self.assertEqual(error.exception.status_code, 403)
        self.assertEqual(self.claim, original)
        self.apply(BROKER, "approve_original", correction="ignored")
        self.assertEqual(self.claim["review"]["original"], self.claim["loss"])
        self.assertEqual(self.claim["review"]["approved"], self.claim["loss"])
        self.assertEqual(self.claim["review"]["choice"], "original")

    def test_authorized_broker_can_complete_client_steps_without_impersonation(self):
        broker = SimpleNamespace(
            role="broker", username="broker", display_name="Broker Representative"
        )
        self.claim.update(
            stage=1,
            _clientUsername="owner",
            brokerRepresentation={
                "authorized": True,
                "method": "broker_attestation",
                "brokerUsername": broker.username,
                "brokerName": broker.display_name,
                "clientUsername": "owner",
                "authorizedAt": "2026-12-01T10:00:00+00:00",
            },
        )
        self.apply(broker, "submit", documentsComplete=True)
        self.assertEqual(self.claim["stage"], 2)

        self.claim.update(stage=4, clientAgreed=False, brokerAgreed=True)
        self.apply(broker, "client_agree", message="The settlement is acceptable.")
        approval = self.claim["messages"][-1]
        self.assertEqual(approval["by"], "Broker")
        self.assertEqual(approval["recipient"], "Client")
        self.assertIn("on behalf of the client", approval["text"])
        self.assertEqual(self.claim["clientAgreedBy"], broker.username)
        self.assertEqual(self.claim["clientAgreedByRole"], "broker")

        self.claim["stage"] = 5
        with self.assertRaises(HTTPException) as error:
            self.apply(
                broker, "sign", signature="Client", accepted=True, message="Voucher signed."
            )
        self.assertEqual(error.exception.status_code, 422)
        self.assertNotIn("signed", self.claim)
        self.apply(
            broker, "sign", signature=broker.display_name, accepted=True,
            message="Voucher signed as the client's representative.",
        )
        self.assertEqual(self.claim["signature"], broker.display_name)
        self.assertEqual(self.claim["signedBy"], broker.username)
        self.assertEqual(self.claim["signedByRole"], "broker")
        self.assertTrue(self.claim["signedOnBehalfOfClient"])
        self.assertEqual(self.claim["messages"][-1]["recipient"], "Client")

        self.claim.update(stage=7, forwarded=True)
        self.apply(broker, "confirm")
        self.assertEqual(self.claim["clientConfirmedBy"], broker.username)
        self.assertEqual(self.claim["clientConfirmedByRole"], "broker")
        self.assertEqual(
            [entry["action"] for entry in self.claim["brokerClientActions"]],
            ["submit", "client_agree", "sign", "confirm"],
        )
        self.assertTrue(all(
            entry["brokerUsername"] == broker.username
            and entry["clientUsername"] == "owner"
            for entry in self.claim["brokerClientActions"]
        ))
        self.assertIn("on behalf of client", self.claim["log"][0])

    def test_broker_cannot_complete_client_step_without_matching_authorization(self):
        broker = SimpleNamespace(
            role="broker", username="broker", display_name="Broker Representative"
        )
        self.claim.update(stage=1, _clientUsername="owner")
        with self.assertRaises(HTTPException) as error:
            self.apply(broker, "submit", documentsComplete=True)
        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(self.claim["stage"], 1)

        self.claim["brokerRepresentation"] = {
            "authorized": True,
            "method": "broker_attestation",
            "brokerUsername": "different-broker",
            "clientUsername": "owner",
        }
        with self.assertRaises(HTTPException) as error:
            self.apply(broker, "submit", documentsComplete=True)
        self.assertEqual(error.exception.status_code, 409)

    def test_manual_approval_preserves_original_and_records_manual_wording(self):
        self.claim["stage"] = 2
        original = self.claim["loss"]
        with self.assertRaises(HTTPException) as error:
            self.apply(CLIENT, "approve_manual", correction="Edited manually")
        self.assertEqual(error.exception.status_code, 403)
        self.assertEqual(self.claim["loss"], original)

        self.apply(BROKER, "approve_manual", correction="Edited manually")
        self.assertEqual(self.claim["review"]["choice"], "manual")
        self.assertEqual(self.claim["review"]["original"], original)
        self.assertEqual(self.claim["review"]["approved"], "Edited manually")
        self.assertEqual(self.claim["review"]["suggestion"], "")

    def test_messages_include_sender_recipient_and_utc_timestamp(self):
        self.claim["stage"] = 3
        self.apply(CLIENT, "message", recipient="Broker", text="Please share an update.")
        message = self.claim["messages"][-1]
        self.assertEqual(message["by"], "Client")
        self.assertEqual(message["recipient"], "Broker")
        self.assertEqual(message["text"], "Please share an update.")
        self.assertTrue(message["editable"])
        self.assertEqual(message["senderUsername"], CLIENT.username)
        self.assertTrue(message["id"])
        self.assertTrue(message["sentAt"].endswith("+00:00"))
        datetime.fromisoformat(message["sentAt"])

    def test_verify_message_can_be_customized_before_sending(self):
        custom_message = "I am sorry about the damage. Please upload clear photos of the affected area."
        self.apply(BROKER, "verify", message=custom_message)
        self.assertEqual(self.claim["messages"][-1]["text"], custom_message)
        self.assertEqual(self.claim["messages"][-1]["senderUsername"], BROKER.username)
        self.assertTrue(self.claim["messages"][-1]["editable"])

    def test_workflow_handoffs_record_required_messages_for_next_participant(self):
        self.claim["stage"] = 4
        self.claim.update(clientAgreed=False, brokerAgreed=False)
        with self.assertRaises(HTTPException):
            self.apply(CLIENT, "client_agree")
        self.assertFalse(self.claim["clientAgreed"])
        self.apply(CLIENT, "client_agree", message="I accept the amount.")
        self.assertEqual(self.claim["messages"][-1]["recipient"], "Broker")
        self.apply(BROKER, "broker_agree", message="Reviewed and approved.")
        self.assertEqual(self.claim["messages"][-1]["recipient"], "Insurer contact")
        self.apply(INSURER, "issue", message="Please review the voucher.")
        self.assertEqual(self.claim["messages"][-1]["recipient"], "Broker")

        self.claim["stage"] = 5
        with self.assertRaises(HTTPException):
            self.apply(CLIENT, "sign", signature="Client", accepted=True)
        self.assertNotIn("signed", self.claim)
        self.apply(CLIENT, "sign", signature="Client", accepted=True,
                   message="Signed voucher attached.")
        self.assertEqual(self.claim["messages"][-1]["recipient"], "Broker")
        self.apply(BROKER, "send_voucher", message="Forwarding signed voucher.")
        self.assertEqual(self.claim["messages"][-1]["recipient"], "Insurer contact")

    def test_legacy_claim_without_loss_keeps_original_template_fallback(self):
        self.claim.pop("loss")
        self.claim["stage"] = 2
        self.apply(BROKER, "approve_original")
        self.assertEqual(self.claim["review"]["original"], ORIGINAL)
        self.assertEqual(self.claim["review"]["approved"], ORIGINAL)

    def test_settlement_deadlines_use_claim_category_and_working_days(self):
        submitted = "2026-11-27T12:00:00+00:00"
        lagos_motor = {
            "claimCategory": "motor", "location": "Lagos",
            "documentsSubmittedAt": submitted,
        }
        outside_motor = {**lagos_motor, "location": "Oyo"}
        adjusted_non_motor = {
            "claimCategory": "non_motor", "lossAdjusterInvolved": True,
            "documentsSubmittedAt": submitted,
        }
        non_motor = {**adjusted_non_motor, "lossAdjusterInvolved": False}
        group_life = {"claimCategory": "group_life", "documentsSubmittedAt": submitted}

        self.assertEqual(settlement_window(lagos_motor), 3)
        self.assertEqual(settlement_deadline(lagos_motor, date(2026, 11, 30))["dueDate"], "2026-12-02")
        self.assertEqual(settlement_deadline(lagos_motor, date(2026, 11, 30))["workingDaysRemaining"], 3)
        self.assertEqual(settlement_deadline(outside_motor, date(2026, 11, 30))["daysAllowed"], 5)
        self.assertEqual(settlement_deadline(adjusted_non_motor, date(2026, 11, 30))["daysAllowed"], 7)
        self.assertEqual(settlement_deadline(non_motor, date(2026, 11, 30))["daysAllowed"], 5)
        self.assertEqual(settlement_deadline(group_life, date(2026, 11, 30))["dueDate"], "2026-12-01")
        weekend = settlement_deadline(outside_motor, date(2026, 12, 5))
        self.assertEqual(weekend["overdueWorkingDays"], 0)
        self.assertIn("Overdue", weekend["label"])


class UnreadMessageTests(unittest.TestCase):
    def setUp(self):
        self.user = SimpleNamespace(role="client", username="owner")
        self.claim = {
            "id": "CLM-UNREAD",
            "messages": [
                {
                    "id": "incoming",
                    "by": "Broker",
                    "recipient": "Client",
                    "senderUsername": "broker",
                    "readBy": [],
                },
                {
                    "id": "outgoing",
                    "by": "Client",
                    "recipient": "Broker",
                    "senderUsername": "owner",
                    "readBy": [],
                },
                {
                    "id": "already-read",
                    "by": "Broker",
                    "recipient": "Client",
                    "senderUsername": "broker",
                    "readBy": ["owner"],
                },
                {
                    "id": "legacy",
                    "by": "Broker",
                    "recipient": "Client",
                    "senderUsername": "broker",
                },
            ],
            "_clientUsername": "owner",
            "_assignedBroker": "broker",
        }

    def test_claim_response_counts_only_new_unread_messages_for_current_user(self):
        result = claim_response(self.claim, self.user)

        self.assertEqual(result["unreadMessageCount"], 1)
        self.assertTrue(all("readBy" not in message for message in result["messages"]))
        self.assertTrue(all("senderUsername" not in message for message in result["messages"]))

    def test_opening_conversation_marks_only_incoming_new_messages_as_read(self):
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)

        with patch("backend.app.session", return_value=self.user), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=self.claim), \
                patch("backend.app.save_claim") as save_claim:
            response = browser.post(
                "/api/client/claims/CLM-UNREAD/messages/read", json={}
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["unreadMessageCount"], 0)
        self.assertEqual(self.claim["messages"][0]["readBy"], ["owner"])
        self.assertEqual(self.claim["messages"][1]["readBy"], [])
        self.assertEqual(self.claim["messages"][2]["readBy"], ["owner"])
        self.assertNotIn("readBy", self.claim["messages"][3])
        save_claim.assert_called_once()


class PortalTests(unittest.TestCase):
    def test_anonymous_portal_and_api(self):
        browser = TestClient(app, follow_redirects=False)
        shared_login = browser.get("/")
        self.assertEqual(shared_login.status_code, 200)
        self.assertIn('id="login"', shared_login.text)
        self.assertNotIn("data-portal=", shared_login.text)
        self.assertIn("/client/register", shared_login.text)
        for role in ("broker", "client", "insurer"):
            with self.subTest(role=role):
                self.assertEqual(browser.get(f"/{role}").headers["location"], "/")
                response = browser.get(f"/{role}/login")
                self.assertEqual(response.status_code, 307)
                self.assertEqual(response.headers["location"], "/")
                self.assertEqual(browser.get(f"/api/{role}/claims").status_code, 401)
        self.assertEqual(browser.get("/api/broker/admin/policy-categories").status_code, 401)
        self.assertEqual(browser.post("/api/broker/logout").status_code, 403)
        self.assertEqual(browser.get("/rka.previous.html").status_code, 404)

    def test_shared_login_identifies_role_and_redirects_to_workspace(self):
        test_password = "A secure test password!"
        for role in ("broker", "client", "insurer"):
            with self.subTest(role=role):
                account = SimpleNamespace(
                    username="shared-user",
                    role=role,
                    password_hash=password_hash(test_password),
                    is_active=True,
                    password_setup_required=False,
                )
                db_context = MagicMock()
                db_cursor = MagicMock()
                db_cursor.execute.return_value.fetchone.return_value = account
                db_context.__enter__ = MagicMock(return_value=db_cursor)
                db_context.__exit__ = MagicMock(return_value=False)
                browser = TestClient(app, headers=HEADERS, follow_redirects=False)
                with patch("backend.app.session", return_value=None), \
                        patch("backend.app.database", return_value=db_context):
                    response = browser.post("/api/login", json={
                        "username": "shared-user",
                        "password": test_password,
                    })

                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json(), {"portal": role})
                self.assertIn(COOKIE, response.cookies)
                with patch("backend.app.session", return_value=SimpleNamespace(role=role)):
                    landing = browser.get("/")
                self.assertEqual(landing.status_code, 307)
                self.assertEqual(landing.headers["location"], f"/{role}")

    def test_signed_in_user_cannot_cross_portals(self):
        browser = TestClient(app, follow_redirects=False)
        with patch("backend.app.session", return_value=CLIENT):
            self.assertEqual(browser.get("/client").status_code, 200)
            self.assertEqual(browser.get("/broker").status_code, 403)
            self.assertEqual(browser.get("/insurer/login").status_code, 403)
            self.assertEqual(browser.get("/api/insurer/claims").status_code, 403)

    def test_claim_responses_isolate_conversations_by_participant_pair(self):
        messages = [
            {"by": "Client", "recipient": "Broker", "text": "client-to-broker"},
            {"by": "Broker", "recipient": "Client", "text": "broker-to-client"},
            {"by": "Broker", "recipient": "Insurer contact", "text": "broker-to-insurer"},
            {"by": "Insurer contact", "recipient": "Broker", "text": "insurer-to-broker"},
            {"by": "Insurer contact", "recipient": "Client and Broker", "text": "three-party"},
            {"by": "Broker", "text": "legacy-broker-client"},
            {"by": "Insurer contact", "text": "legacy-insurer-broker"},
        ]
        claim = {"stage": 2, "messages": messages}
        client = SimpleNamespace(role="client", username="owner")
        broker = SimpleNamespace(role="broker", username="broker")
        insurer = SimpleNamespace(role="insurer", username="contact")

        client_messages = [message["text"] for message in claim_response(claim, client)["messages"]]
        broker_messages = [message["text"] for message in claim_response(claim, broker)["messages"]]
        insurer_messages = [message["text"] for message in claim_response(claim, insurer)["messages"]]

        self.assertEqual(
            client_messages,
            ["client-to-broker", "broker-to-client", "legacy-broker-client"],
        )
        self.assertEqual(broker_messages, [message["text"] for message in messages])
        self.assertEqual(
            insurer_messages,
            ["broker-to-insurer", "insurer-to-broker", "legacy-insurer-broker"],
        )
        self.assertEqual(claim_response(claim)["messages"], [])

    def test_broker_ai_review_uses_gemini_and_synthetic_test_attestation(self):
        broker = SimpleNamespace(role="broker", username="broker", display_name="Broker")
        claim = {
            "id": "CLM-AI-REVIEW", "stage": 2,
            "loss": "A pipe burst and damaged the kitchen floor yesterday.",
            "policyCategory": "Residential property", "assetName": "Family home",
            "location": "Lagos", "_assignedBroker": "broker",
        }
        requests = []

        class GeminiResponse:
            def raise_for_status(self):
                return None

            def json(self):
                return {"candidates": [{"content": {"parts": [{"text": json.dumps({
                    "suggested_report": "A pipe burst and damaged the kitchen floor yesterday.",
                    "review_notes": ["Confirm the exact incident date."],
                    "missing_information": ["When was the damage first discovered?"],
                })}]}}]}

        class GeminiClient:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return False

            async def post(self, url, headers, json):
                requests.append((url, headers, json))
                return GeminiResponse()

        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=broker), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim), \
                patch.dict("os.environ", {
                    "RKA_GEMINI_API_KEY": "test-key",
                    "RKA_GEMINI_MODEL": "gemini-3.5-flash-lite",
                    "RKA_GEMINI_MODE": "free_test",
                }), \
                patch("backend.app.httpx.AsyncClient", return_value=GeminiClient()):
            response = browser.post(
                "/api/broker/claims/CLM-AI-REVIEW/ai-review",
                json={"synthetic_data_confirmed": True},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["suggested_report"], claim["loss"])
        self.assertEqual(response.json()["review_notes"], ["Confirm the exact incident date."])
        self.assertEqual(response.json()["model"], "gemini-3.5-flash-lite")
        self.assertEqual(
            requests[0][0],
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
        )
        self.assertEqual(requests[0][1]["x-goog-api-key"], "test-key")
        self.assertEqual(requests[0][2]["generationConfig"]["maxOutputTokens"], 300)
        self.assertEqual(requests[0][2]["generationConfig"]["responseMimeType"], "application/json")
        prompt = requests[0][2]["contents"][0]["parts"][0]["text"]
        self.assertIn(claim["loss"], prompt)
        self.assertIn("Residential property", prompt)
        self.assertIn("three sentences", prompt)
        self.assertNotIn("broker", prompt)

    def test_free_gemini_requires_synthetic_attestation_before_network_call(self):
        broker = SimpleNamespace(role="broker", username="broker", display_name="Broker")
        claim = {"stage": 2, "loss": "A report.", "_assignedBroker": "broker"}
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=broker), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim), \
                patch.dict("os.environ", {
                    "RKA_GEMINI_API_KEY": "test-key",
                    "RKA_GEMINI_MODE": "free_test",
                }), \
                patch("backend.app.httpx.AsyncClient") as gemini_client:
            response = browser.post(
                "/api/broker/claims/CLM-AI-REVIEW/ai-review",
                json={"synthetic_data_confirmed": False},
            )
        self.assertEqual(response.status_code, 422)
        self.assertIn("synthetic test claims", response.json()["detail"])
        gemini_client.assert_not_called()

    def test_paid_gemini_mode_does_not_require_synthetic_data_attestation(self):
        broker = SimpleNamespace(role="broker", username="broker", display_name="Broker")
        claim = {"stage": 2, "loss": "A report.", "_assignedBroker": "broker"}

        class GeminiResponse:
            def raise_for_status(self):
                return None

            def json(self):
                return {"candidates": [{"content": {"parts": [{"text": json.dumps({
                    "suggested_report": "A reviewed report.",
                    "review_notes": [],
                    "missing_information": [],
                })}]}}]}

        class GeminiClient:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return False

            async def post(self, *_args, **_kwargs):
                return GeminiResponse()

        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=broker), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim), \
                patch.dict("os.environ", {
                    "RKA_GEMINI_API_KEY": "paid-project-key",
                    "RKA_GEMINI_MODE": "paid",
                }), \
                patch("backend.app.httpx.AsyncClient", return_value=GeminiClient()):
            response = browser.post(
                "/api/broker/claims/CLM-AI-REVIEW/ai-review", json={}
            )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["model"], "gemini-3.5-flash-lite")

    def test_non_broker_cannot_request_ai_review(self):
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=CLIENT):
            response = browser.post("/api/client/claims/CLM-AI-REVIEW/ai-review", json={})
        self.assertEqual(response.status_code, 403)

    def test_ai_review_requires_claim_ownership(self):
        broker = SimpleNamespace(role="broker", username="broker", display_name="Broker")
        claim = {"stage": 2, "loss": "A loss report.", "_assignedBroker": None}
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=broker), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim), \
                patch("backend.app.httpx.AsyncClient") as gemini_client:
            response = browser.post("/api/broker/claims/CLM-AI-REVIEW/ai-review", json={})
        self.assertEqual(response.status_code, 409)
        gemini_client.assert_not_called()

    def test_unassigned_claim_requires_ownership_before_broker_actions(self):
        broker = SimpleNamespace(role="broker", username="broker", display_name="Broker")
        admin = SimpleNamespace(
            role="broker", username="admin", display_name="Admin", is_super_admin=True
        )
        claim = {"id": "CLM-OWNERSHIP", "stage": 0, "docs": [], "messages": [], "log": []}
        row = SimpleNamespace(
            client_username="owner",
            insurer="AXA Mansard",
            payload=json.dumps(claim),
            assigned_broker=None,
            assigned_broker_name=None,
        )
        db = MagicMock()
        db.execute.return_value.fetchone.return_value = row
        db.execute.return_value.rowcount = 1
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=db)
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)

        for account in (broker, admin):
            with self.subTest(account=account.username):
                self.assertIsNone(get_claim(db, claim["id"], account)["_assignedBroker"])
                with self.assertRaises(HTTPException) as error:
                    get_claim(db, claim["id"], account, write=True)
                self.assertEqual(error.exception.status_code, 409)

                for action, data in (
                    ("verify", {}),
                    ("message", {"recipient": "Client", "text": "Please review this."}),
                ):
                    with patch("backend.app.session", return_value=account), \
                            patch("backend.app.database", return_value=db_context), \
                            patch("backend.app.apply_action") as apply_action:
                        response = browser.post(
                            f"/api/broker/claims/{claim['id']}/actions/{action}", json=data
                        )
                    self.assertEqual(response.status_code, 409, response.text)
                    apply_action.assert_not_called()

        with patch("backend.app.session", return_value=broker), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.add_notifications", return_value=[]), \
                patch("backend.app.send_notifications"):
            response = browser.post(f"/api/broker/claims/{claim['id']}/assignment")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["assignedBroker"], broker.username)

    def test_write_claim_lock_clause_follows_joins_and_filter(self):
        broker = SimpleNamespace(role="broker", username="broker")
        row = SimpleNamespace(
            client_username="owner",
            insurer="AXA Mansard",
            payload=json.dumps({"stage": 0}),
            assigned_broker=None,
            assigned_broker_name=None,
        )
        db = MagicMock()
        db.execute.return_value.fetchone.return_value = row

        get_claim(db, "CLM-LOCK", broker, write=True, allow_unassigned=True)

        query = db.execute.call_args.args[0]
        self.assertLess(query.index("LEFT JOIN"), query.index("WHERE"))
        self.assertLess(query.index("WHERE"), query.index("FOR UPDATE OF c"))

    def test_ai_review_requires_gemini_api_key(self):
        broker = SimpleNamespace(role="broker", username="broker", display_name="Broker")
        claim = {"stage": 2, "loss": "A loss report.", "_assignedBroker": "broker"}
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)

        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=broker), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim), \
                patch.dict("os.environ", {"RKA_GEMINI_API_KEY": ""}), \
                patch("backend.app.httpx.AsyncClient") as gemini_client:
            response = browser.post(
                "/api/broker/claims/CLM-AI-REVIEW/ai-review",
                json={"synthetic_data_confirmed": True},
            )
        self.assertEqual(response.status_code, 503)
        self.assertIn("RKA_GEMINI_API_KEY", response.json()["detail"])
        gemini_client.assert_not_called()

    def test_ai_review_timeout_returns_original_report_fallback_message(self):
        broker = SimpleNamespace(role="broker", username="broker", display_name="Broker")
        claim = {"stage": 2, "loss": "A loss report.", "_assignedBroker": "broker"}
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)

        class SlowGeminiClient:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return False

            async def post(self, url, headers, json):
                raise httpx.ReadTimeout("Model generation timed out", request=httpx.Request("POST", url))

        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=broker), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim), \
                patch.dict("os.environ", {
                    "RKA_GEMINI_API_KEY": "test-key",
                    "RKA_GEMINI_MODE": "free_test",
                }), \
                patch("backend.app.httpx.AsyncClient", return_value=SlowGeminiClient()):
            response = browser.post(
                "/api/broker/claims/CLM-AI-REVIEW/ai-review",
                json={"synthetic_data_confirmed": True},
            )
        self.assertEqual(response.status_code, 504)
        self.assertIn("approve the original report", response.json()["detail"])

    def test_claim_creation_rejects_non_nigerian_location(self):
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=BROKER):
            response = browser.post("/api/broker/claims", json={
                "insurer": "AXA Mansard",
                "location": "Nairobi",
                "claimCategory": "motor",
            })
        self.assertEqual(response.status_code, 422, response.text)
        self.assertIn("Nigerian state", response.json()["detail"])

    def test_claim_creation_rejects_inactive_policy_category(self):
        class Cursor:
            def execute(self, query, *parameters):
                if "dbo.RkaInsurers" in query:
                    return SimpleNamespace(fetchone=lambda: SimpleNamespace(name="AXA Mansard"))
                if "dbo.RkaPolicyCategories" in query:
                    return SimpleNamespace(fetchone=lambda: None)
                self.fail("Unexpected SQL query")

        @contextmanager
        def fake_database():
            yield Cursor()

        browser = TestClient(app, headers=HEADERS)
        broker = SimpleNamespace(role="broker", username="broker", display_name="Broker")
        with patch("backend.app.session", return_value=broker), patch("backend.app.database", fake_database):
            response = browser.post("/api/broker/claims", json={
                "insurer": "AXA Mansard",
                "location": "Lagos",
                "claimCategory": "motor",
                "policyCategory": "Inactive category",
            })
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.json()["detail"], "Select an active policy category.")

    def test_claim_creation_ignores_client_policy_status_and_waits_for_broker(self):
        created_claim = {}

        class Cursor:
            def execute(self, query, *parameters):
                if "dbo.RkaInsurers" in query:
                    return SimpleNamespace(fetchone=lambda: SimpleNamespace(name="AXA Mansard"))
                if "dbo.RkaPolicyCategories" in query:
                    return SimpleNamespace(fetchone=lambda: SimpleNamespace(name="Motor vehicle"))
                if "INSERT INTO dbo.RkaClaims" in query:
                    created_claim.update(copy.deepcopy(json.loads(parameters[3])))
                    return SimpleNamespace()
                self.fail(f"Unexpected SQL query: {query}")

        @contextmanager
        def fake_database():
            yield Cursor()

        client = SimpleNamespace(role="client", username="owner", display_name="Client")
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=client), \
                patch("backend.app.database", fake_database), \
                patch("backend.app.super_admin_usernames", return_value=[]), \
                patch("backend.app.add_notifications", return_value=[]), \
                patch("backend.app.send_notifications"):
            response = browser.post("/api/client/claims", json={
                "insurer": "AXA Mansard",
                "location": "Lagos",
                "claimCategory": "motor",
                "policyCategory": "Motor vehicle",
                "policy": "POL-1",
                "assetName": "Motor policy",
                "assetIdentifier": "ABC-123",
                "amount": 1000,
                "loss": "Collision damage",
                "policyStatus": "expired",
            })

        self.assertEqual(response.status_code, 201, response.text)
        self.assertEqual(created_claim["policyVerificationStatus"], "pending")
        self.assertNotIn("expired", created_claim)

    def test_broker_created_claim_records_required_client_authorization(self):
        created_claim = {}

        class Cursor:
            def execute(self, query, *parameters):
                if "dbo.RkaInsurers" in query:
                    return SimpleNamespace(fetchone=lambda: SimpleNamespace(name="AXA Mansard"))
                if "dbo.RkaPolicyCategories" in query:
                    return SimpleNamespace(fetchone=lambda: SimpleNamespace(name="Motor vehicle"))
                if "dbo.RkaUsers" in query:
                    return SimpleNamespace(fetchone=lambda: SimpleNamespace(
                        username="owner", display_name="Client"
                    ))
                if "INSERT INTO dbo.RkaClaims" in query:
                    created_claim.update(json.loads(parameters[3]))
                    return SimpleNamespace()
                self.fail(f"Unexpected SQL query: {query}")

        @contextmanager
        def fake_database():
            yield Cursor()

        broker = SimpleNamespace(role="broker", username="broker", display_name="Broker")
        browser = TestClient(app, headers=HEADERS)
        payload = {
            "clientUsername": "owner",
            "insurer": "AXA Mansard",
            "location": "Lagos",
            "claimCategory": "motor",
            "policyCategory": "Motor vehicle",
            "policy": "POL-1",
            "assetName": "Car",
            "assetIdentifier": "ABC-123",
            "amount": 1000,
            "loss": "Collision damage",
        }
        with patch("backend.app.session", return_value=broker), patch("backend.app.database", fake_database):
            without_attestation = browser.post("/api/broker/claims", json=payload)
        self.assertEqual(without_attestation.status_code, 422)

        with patch("backend.app.session", return_value=broker), \
                patch("backend.app.database", fake_database), \
                patch("backend.app.add_notifications", return_value=[]), \
                patch("backend.app.send_notifications"):
            response = browser.post(
                "/api/broker/claims",
                json={**payload, "clientAuthorizationConfirmed": True},
            )

        self.assertEqual(response.status_code, 201, response.text)
        self.assertTrue(response.json()["brokerManaged"])
        self.assertEqual(
            created_claim["brokerRepresentation"]["method"], "broker_attestation"
        )
        self.assertEqual(created_claim["brokerRepresentation"]["brokerUsername"], "broker")
        self.assertEqual(created_claim["brokerRepresentation"]["clientUsername"], "owner")

    def test_assigned_broker_can_record_authorization_for_client_created_claim(self):
        broker = SimpleNamespace(role="broker", username="broker", display_name="Broker")
        claim = {
            "id": "CLM-REPRESENTATION", "stage": 1, "docs": [], "messages": [], "log": [],
            "_clientUsername": "owner", "_assignedBroker": "broker",
        }
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=broker), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim), \
                patch("backend.app.save_claim"):
            response = browser.post(
                "/api/broker/claims/CLM-REPRESENTATION/client-authorization",
                json={"confirmed": True},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["brokerManaged"])
        self.assertEqual(claim["brokerRepresentation"]["brokerUsername"], "broker")
        self.assertEqual(claim["brokerRepresentation"]["clientUsername"], "owner")
        self.assertIn("full claim management", claim["log"][0])

    def test_broker_representative_signature_is_recorded_and_client_notified(self):
        broker = SimpleNamespace(
            role="broker", username="broker", display_name="Broker Representative"
        )
        claim = {
            "id": "CLM-REPRESENTATIVE-SIGN", "stage": 5, "docs": [],
            "messages": [], "log": [], "_clientUsername": "owner",
            "_assignedBroker": "broker",
            "brokerRepresentation": {
                "authorized": True,
                "method": "broker_attestation",
                "brokerUsername": "broker",
                "brokerName": broker.display_name,
                "clientUsername": "owner",
                "authorizedAt": "2026-12-01T10:00:00+00:00",
            },
        }
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=broker), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim), \
                patch("backend.app.save_claim"), \
                patch("backend.app.add_notifications", return_value=[]) as add_notifications, \
                patch("backend.app.send_notifications"):
            response = browser.post(
                "/api/broker/claims/CLM-REPRESENTATIVE-SIGN/actions/sign",
                json={
                    "signature": broker.display_name,
                    "accepted": True,
                    "message": "Signed as the client's representative.",
                },
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(claim["signature"], broker.display_name)
        self.assertEqual(claim["signedBy"], broker.username)
        self.assertTrue(claim["signedOnBehalfOfClient"])
        notification = add_notifications.call_args.args
        self.assertEqual(notification[1], ["owner"])
        self.assertEqual(notification[3], "Broker signed discharge voucher on your behalf")

    def test_super_admin_can_list_add_and_deactivate_policy_categories(self):
        statements = []

        class Cursor:
            def execute(self, query, *parameters):
                statements.append((query, parameters))
                if query.lstrip().startswith("SELECT"):
                    return SimpleNamespace(fetchall=lambda: [
                        SimpleNamespace(name="Motor vehicle", is_active=True)
                    ])
                return SimpleNamespace(rowcount=1)

        @contextmanager
        def fake_database():
            yield Cursor()

        admin = SimpleNamespace(role="broker", username="admin", is_super_admin=True)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=admin), patch("backend.app.database", fake_database):
            listed = browser.get("/api/broker/admin/policy-categories")
            added = browser.post("/api/broker/admin/policy-categories", json={"name": "Marine"})
            deactivated = browser.patch(
                "/api/broker/admin/policy-categories",
                json={"name": "Marine", "is_active": False},
            )

        self.assertEqual(listed.status_code, 200)
        self.assertEqual(listed.json()["categories"], [{"name": "Motor vehicle", "isActive": True}])
        self.assertEqual(added.status_code, 201)
        self.assertEqual(added.json(), {"name": "Marine", "isActive": True})
        self.assertEqual(deactivated.status_code, 200)
        self.assertTrue(any("INSERT INTO dbo.RkaPolicyCategories" in query for query, _ in statements))

    def test_text_messages_notify_participants_in_app_without_email(self):
        test_cases = (
            ("client", "owner", "Broker", ["assigned-broker"]),
            ("broker", "assigned-broker", "Client", ["owner"]),
            ("insurer", "insurer-contact", "Broker", ["assigned-broker"]),
        )
        for role, username, recipient, expected_usernames in test_cases:
            with self.subTest(role=role):
                claim = {
                    "id": "CLM-MESSAGE",
                    "stage": 3,
                    "docs": [],
                    "messages": [],
                    "log": [],
                    "_clientUsername": "owner",
                    "_assignedBroker": "assigned-broker",
                    "_assignedBrokerName": "Broker",
                }
                account = SimpleNamespace(
                    role=role,
                    username=username,
                    display_name=f"{role.title()} user",
                    insurer="AXA Mansard" if role == "insurer" else None,
                )
                db_context = MagicMock()
                db_context.__enter__ = MagicMock(return_value=MagicMock())
                db_context.__exit__ = MagicMock(return_value=False)
                browser = TestClient(app, headers=HEADERS)
                with patch("backend.app.session", return_value=account), \
                        patch("backend.app.database", return_value=db_context), \
                        patch("backend.app.get_claim", return_value=claim), \
                        patch("backend.app.save_claim"), \
                        patch("backend.app.add_notifications", return_value=[
                            ("recipient@example.com", "New message", "Message body")
                        ]) as add_notifications, \
                        patch("backend.app.send_notifications") as send_notifications:
                    response = browser.post(
                        f"/api/{role}/claims/CLM-MESSAGE/actions/message",
                        json={"recipient": recipient, "text": "Please review this update."},
                    )

                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(add_notifications.call_args.args[1], expected_usernames)
                self.assertIn("Please review this update.", add_notifications.call_args.args[4])
                send_notifications.assert_not_called()
                message = response.json()["messages"][-1]
                self.assertTrue(message["canEdit"])
                self.assertNotIn("senderUsername", message)

    def test_message_can_be_edited_and_deleted_by_its_sender(self):
        claim = {
            "id": "CLM-MESSAGE-EDIT", "docs": ["Attachment.pdf"],
            "messages": [{
                "id": "message-1", "by": "Client", "text": "Original message",
                "senderUsername": "owner", "editable": True,
            }],
            "log": [], "_clientUsername": "owner",
        }
        account = SimpleNamespace(role="client", username="owner")
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=account), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim), \
                patch("backend.app.audit"), \
                patch("backend.app.save_claim"):
            edited = browser.patch(
                "/api/client/claims/CLM-MESSAGE-EDIT/messages/message-1",
                json={"text": "Updated message"},
            )
            deleted = browser.delete(
                "/api/client/claims/CLM-MESSAGE-EDIT/messages/message-1",
            )

        self.assertEqual(edited.status_code, 200, edited.text)
        self.assertEqual(edited.json()["messages"][0]["text"], "Updated message")
        self.assertTrue(edited.json()["messages"][0]["canEdit"])
        self.assertIn("editedAt", edited.json()["messages"][0])
        self.assertEqual(deleted.status_code, 200, deleted.text)
        self.assertEqual(deleted.json()["messages"], [])
        self.assertEqual(claim["docs"], ["Attachment.pdf"])

    def test_sender_can_edit_and_delete_workflow_action_message(self):
        broker = SimpleNamespace(role="broker", username="broker")
        claim = {
            "id": "CLM-WORKFLOW-MESSAGE", "stage": 0, "amount": 1000,
            "docs": [], "messages": [], "log": [],
            "_clientUsername": "owner", "_assignedBroker": "broker",
        }
        apply_action(claim, broker, "verify", {"message": "Original sympathy message"})
        message_id = claim["messages"][-1]["id"]
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=broker), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim), \
                patch("backend.app.audit"), \
                patch("backend.app.save_claim"):
            edited = browser.patch(
                f"/api/broker/claims/{claim['id']}/messages/{message_id}",
                json={"text": "Updated sympathy message"},
            )
            deleted = browser.delete(
                f"/api/broker/claims/{claim['id']}/messages/{message_id}",
            )

        self.assertEqual(edited.status_code, 200, edited.text)
        self.assertEqual(edited.json()["messages"][0]["text"], "Updated sympathy message")
        self.assertTrue(edited.json()["messages"][0]["canEdit"])
        self.assertEqual(deleted.status_code, 200, deleted.text)
        self.assertEqual(deleted.json()["messages"], [])
        self.assertEqual(claim["stage"], 1)

    def test_legacy_messages_without_sender_ownership_are_not_editable(self):
        protected_messages = (
            {"id": "other", "senderUsername": "someone-else", "editable": True},
            {"id": "workflow", "by": "System"},
            {"by": "Legacy client", "text": "Legacy message"},
        )
        account = SimpleNamespace(role="client", username="owner")
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)

        for protected_message in protected_messages:
            with self.subTest(message=protected_message), \
                    patch("backend.app.session", return_value=account), \
                    patch("backend.app.database", return_value=db_context), \
                    patch("backend.app.get_claim", return_value={
                        "id": "CLM-MESSAGE-PROTECTED",
                        "messages": [protected_message],
                        "docs": [],
                        "log": [],
                        "_clientUsername": "owner",
                    }), \
                    patch("backend.app.save_claim") as save_claim:
                message_id = protected_message.get("id", "legacy")
                response = browser.patch(
                    f"/api/client/claims/CLM-MESSAGE-PROTECTED/messages/{message_id}",
                    json={"text": "Unauthorized edit"},
                )
                deletion = browser.delete(
                    f"/api/client/claims/CLM-MESSAGE-PROTECTED/messages/{message_id}",
                )
                self.assertEqual(response.status_code, 404)
                self.assertEqual(deletion.status_code, 404)
                save_claim.assert_not_called()

    def test_insurer_cannot_message_client_directly(self):
        claim = {
            "id": "CLM-INSURER-MESSAGE", "stage": 3,
            "docs": [], "messages": [], "log": [],
            "_clientUsername": "owner", "_assignedBroker": "assigned-broker",
        }
        insurer = SimpleNamespace(
            role="insurer", username="insurer-contact", display_name="Insurer contact",
            insurer="AXA Mansard",
        )
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=insurer), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim), \
                patch("backend.app.save_claim"), \
                patch("backend.app.add_notifications") as add_notifications:
            response = browser.post(
                "/api/insurer/claims/CLM-INSURER-MESSAGE/actions/message",
                json={"recipient": "Client", "text": "Please contact the insurer."},
            )

        self.assertEqual(response.status_code, 422)
        self.assertEqual(claim["messages"], [])
        add_notifications.assert_not_called()

    def test_client_cannot_message_insurer_directly(self):
        claim = {
            "id": "CLM-CLIENT-MESSAGE", "stage": 3,
            "docs": [], "messages": [], "log": [],
            "_clientUsername": "owner", "_assignedBroker": "assigned-broker",
        }
        client = SimpleNamespace(role="client", username="owner", display_name="Client")
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=client), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim), \
                patch("backend.app.save_claim"), \
                patch("backend.app.add_notifications") as add_notifications:
            response = browser.post(
                "/api/client/claims/CLM-CLIENT-MESSAGE/actions/message",
                json={"recipient": "Insurer contact", "text": "Please review this claim."},
            )

        self.assertEqual(response.status_code, 422)
        self.assertEqual(claim["messages"], [])
        add_notifications.assert_not_called()

    def test_message_can_attach_existing_supporting_document(self):
        claim = {
            "id": "CLM-MESSAGE-FILE", "stage": 3,
            "docs": ["Signed form.pdf"], "uploaded": {"0": True},
            "messages": [], "log": [], "_clientUsername": "owner",
            "_assignedBroker": "assigned-broker",
        }
        account = SimpleNamespace(role="client", username="owner", display_name="Client")
        document = (("Signed form.pdf", b"%PDF-1.7 signed", "application/pdf"),)
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=account), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim), \
                patch("backend.app.save_claim"), \
                patch("backend.app.stored_file_attachment", return_value=document) as load_attachment, \
                patch("backend.app.add_notifications", return_value=[
                    ("broker@example.com", "New message", "Message body", document)
                ]) as add_notifications, \
                patch("backend.app.send_notifications") as send_notifications:
            response = browser.post(
                "/api/client/claims/CLM-MESSAGE-FILE/actions/message",
                json={
                    "recipient": "Broker",
                    "text": "Please review the signed form.",
                    "documentIndex": 0,
                },
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(load_attachment.call_args.args[1:], (claim, 0))
        self.assertEqual(claim["messages"][-1]["attachmentIndex"], 0)
        self.assertEqual(add_notifications.call_args.args[6], document)
        self.assertEqual(send_notifications.call_args.args[0][0][3], document)
        self.assertTrue(send_notifications.call_args.kwargs["required"])

    def test_voice_message_is_saved_without_sending_email(self):
        claim = {
            "id": "CLM-VOICE", "stage": 3, "docs": [],
            "messages": [], "log": [], "_clientUsername": "owner",
            "_assignedBroker": "assigned-broker",
        }
        account = SimpleNamespace(role="client", username="owner", display_name="Client")
        db_cursor = MagicMock()
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=db_cursor)
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)

        def store_voice(_db, target_claim, filename, _contents):
            target_claim["docs"].append(filename)
            target_claim.setdefault("uploaded", {})["0"] = True
            return 0

        with patch("backend.app.session", return_value=account), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim), \
                patch("backend.app.add_file", side_effect=store_voice), \
                patch("backend.app.save_claim"), \
                patch("backend.app.add_notifications", return_value=[
                    ("broker@example.com", "New message", "Message body")
                ]) as add_notifications, \
                patch("backend.app.send_notifications") as send_notifications:
            response = browser.post(
                "/api/client/claims/CLM-VOICE/actions/message",
                data={"recipient": "Broker", "text": "", "voiceMessage": "true"},
                files={"attachment": ("voice-message.webm", b"recorded audio", "audio/webm")},
            )

        self.assertEqual(response.status_code, 200, response.text)
        message = response.json()["messages"][-1]
        self.assertEqual(message["text"], "Voice message")
        self.assertTrue(message["voiceMessage"])
        self.assertEqual(message["attachmentIndex"], 0)
        self.assertEqual(message["audioType"], "audio/webm")
        self.assertEqual(response.json()["docs"], ["Voice message - voice-message.webm"])
        self.assertIn("Voice recording attached.", add_notifications.call_args.args[4])
        self.assertEqual(add_notifications.call_args.args[6], ())
        send_notifications.assert_not_called()

    def test_voice_message_audio_can_be_played_inline(self):
        claim = {
            "id": "CLM-VOICE", "docs": ["Voice message - voice-message.webm"],
            "uploaded": {"0": True},
            "messages": [{
                "voiceMessage": True, "attachmentIndex": 0, "audioType": "audio/webm",
            }],
        }
        row = SimpleNamespace(contents=b"recorded audio")
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock(
            execute=MagicMock(return_value=MagicMock(fetchone=lambda: row))
        ))
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=CLIENT), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim):
            response = browser.get("/api/client/claims/CLM-VOICE/files/0?preview=true")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["content-type"], "audio/webm")
        self.assertEqual(response.content, b"recorded audio")

    def test_insurer_can_upload_supporting_document_for_claim_participants(self):
        claim = {
            "id": "CLM-INSURER-UPLOAD", "stage": 4, "amount": 1000,
            "insurer": "AXA Mansard", "docs": [], "messages": [], "log": [],
            "_clientUsername": "owner", "_assignedBroker": "assigned-broker",
        }
        insurer = SimpleNamespace(
            role="insurer", username="insurer-contact", display_name="Insurer contact",
            insurer="AXA Mansard",
        )
        db_context = MagicMock()
        db_context.__enter__ = MagicMock(return_value=MagicMock())
        db_context.__exit__ = MagicMock(return_value=False)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=insurer), \
                patch("backend.app.database", return_value=db_context), \
                patch("backend.app.get_claim", return_value=claim), \
                patch("backend.app.save_claim"), \
                patch("backend.app.add_notifications", return_value=[
                    ("client@example.com", "Document uploaded", "Upload notice"),
                    ("broker@example.com", "Document uploaded", "Upload notice"),
                ]) as add_notifications, \
                patch("backend.app.send_notifications") as send_notifications:
            response = browser.post(
                "/api/insurer/claims/CLM-INSURER-UPLOAD/files",
                files={"file": ("settlement-support.pdf", b"%PDF-1.7 content", "application/pdf")},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["docs"], ["settlement-support.pdf"])
        self.assertEqual(add_notifications.call_args.args[1], ["owner", "assigned-broker"])
        self.assertEqual(send_notifications.call_args.kwargs["required"], True)

    def test_workflow_action_messages_are_notified_to_the_next_participant(self):
        test_cases = (
            ("broker", "verify",
             SimpleNamespace(role="broker", username="assigned-broker"), 0,
             {}, "Client", ["owner"]),
            ("client", "client_agree", CLIENT, 4,
             {"clientAgreed": False}, "Broker", ["assigned-broker"]),
            ("broker", "broker_agree",
             SimpleNamespace(role="broker", username="assigned-broker"), 4,
             {"brokerAgreed": False}, "Insurer contact", ["insurer-contact"]),
            ("insurer", "propose", INSURER, 3,
             {}, "Broker", ["owner", "assigned-broker"]),
            ("insurer", "request_info", INSURER, 3,
             {}, "Broker", ["assigned-broker"]),
            ("insurer", "issue", INSURER, 4,
             {"clientAgreed": True, "brokerAgreed": True},
             "Broker", ["owner", "assigned-broker"]),
            ("client", "sign", CLIENT, 5, {},
             "Broker", ["assigned-broker"]),
            ("broker", "send_voucher",
             SimpleNamespace(role="broker", username="assigned-broker"), 5,
             {"signed": True}, "Insurer contact", ["insurer-contact"]),
        )
        messages = {
            "verify": "A message customized before policy verification.",
            "client_agree": "Client approval note",
            "broker_agree": "Broker approval note",
            "propose": "Please review this settlement offer and my assessment.",
            "request_info": "Please send the requested incident documents.",
            "issue": "Insurer voucher note",
            "sign": "Client EDV note",
            "send_voucher": "Broker EDV note",
        }
        for portal, action, actor, stage, flags, recipient, expected_recipients in test_cases:
            with self.subTest(action=action):
                claim = {
                    "id": "CLM-HANDOFF", "stage": stage, "amount": 1000,
                    "insurer": "AXA Mansard",
                    "docs": [], "messages": [], "log": [], **flags,
                    "_clientUsername": "owner",
                    "_assignedBroker": "assigned-broker",
                    "_assignedBrokerName": "Assigned broker",
                }
                db_context = MagicMock()
                db_context.__enter__ = MagicMock(return_value=MagicMock())
                db_context.__exit__ = MagicMock(return_value=False)
                data = {"message": messages[action]}
                if action == "sign":
                    data.update(signature="Client", accepted=True)
                elif action == "propose":
                    data.update(amount=900, note="Assessment")
                browser = TestClient(app, headers=HEADERS)
                with patch("backend.app.session", return_value=actor), \
                        patch("backend.app.database", return_value=db_context), \
                        patch("backend.app.get_claim", return_value=claim), \
                        patch("backend.app.save_claim"), \
                        patch("backend.app.users_for_role", return_value=["insurer-contact"]), \
                        patch("backend.app.stored_file_attachment", return_value=()), \
                        patch("backend.app.add_notifications", return_value=[
                            ("recipient@example.com", "Workflow update", "Message text")
                        ]) as add_notifications, \
                        patch("backend.app.send_notifications"):
                    response = browser.post(
                        f"/api/{portal}/claims/CLM-HANDOFF/actions/{action}",
                        json=data,
                    )

                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(claim["messages"][-1]["text"], messages[action])
                self.assertEqual(claim["messages"][-1].get("recipient"), recipient)
                self.assertEqual(
                    claim["messages"][-1]["senderUsername"], actor.username
                )
                self.assertTrue(claim["messages"][-1]["editable"])
                self.assertTrue(response.json()["messages"][-1]["canEdit"])
                self.assertEqual(add_notifications.call_args.args[1], expected_recipients)
                self.assertIn(messages[action], add_notifications.call_args.args[4])

    def test_message_email_failure_is_reported_after_message_is_saved(self):
        with patch("backend.app.email_configuration", return_value={"host": "smtp.example.com"}), \
                patch("backend.app.send_notification_email", return_value=False):
            with self.assertRaises(HTTPException) as error:
                from backend.app import send_notifications
                send_notifications(
                    [("recipient@example.com", "Claim message", "Message body")],
                    required=True,
                )
        self.assertEqual(error.exception.status_code, 503)
        self.assertIn("message was saved", error.exception.detail)

    def test_settlement_proposal_upload_is_saved_and_included_in_email(self):
        statements = []

        class Cursor:
            def execute(self, query, *parameters):
                statements.append((query, parameters))
                return SimpleNamespace()

        @contextmanager
        def fake_database():
            yield Cursor()

        claim = {
            "id": "CLM-PROPOSAL", "stage": 3, "amount": 1000, "docs": [],
            "messages": [], "log": [], "_clientUsername": "owner",
            "_assignedBroker": "assigned-broker",
        }
        insurer = SimpleNamespace(
            role="insurer", username="insurer", display_name="Insurer",
            insurer="AXA Mansard",
        )
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=insurer), \
                patch("backend.app.database", fake_database), \
                patch("backend.app.get_claim", return_value=claim), \
                patch("backend.app.save_claim"), \
                patch("backend.app.add_notifications", return_value=[
                    ("client@example.com", "Settlement offer", "Offer text", (
                        ("offer.pdf", b"%PDF-1.7 offer", "application/pdf"),
                    ))
                ]) as add_notifications, \
                patch("backend.app.send_notifications") as send_notifications:
            response = browser.post(
                "/api/insurer/claims/CLM-PROPOSAL/actions/propose",
                data={"amount": "850", "note": "Approved settlement"},
                files={"attachment": ("offer.pdf", b"%PDF-1.7 offer", "application/pdf")},
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["settlementDocumentIndex"], 0)
        self.assertEqual(claim["docs"], ["Settlement proposal - offer.pdf"])
        self.assertIn(b"%PDF-1.7 offer", [parameters[2] for query, parameters in statements
                                           if "INSERT INTO dbo.RkaFiles" in query])
        self.assertEqual(add_notifications.call_args.args[-1][0][0], "offer.pdf")
        self.assertTrue(send_notifications.call_args.kwargs["required"])

    def test_notification_email_attaches_uploaded_documents(self):
        from backend.app import send_notification_email

        smtp = MagicMock()
        smtp.__enter__.return_value = smtp
        config = {
            "sender": "sender@example.com",
            "host": "smtp.example.com",
            "port": 587,
            "username": "sender@example.com",
            "password": "app-password",
            "public_url": "https://claims.example.com",
        }
        with patch("backend.app.smtplib.SMTP", return_value=smtp):
            sent = send_notification_email(
                "recipient@example.com", "Claim document",
                "Please review.\n\n<script>alert('unsafe')</script>",
                config, (("proof.png", b"\x89PNG image", "image/png"),),
            )

        self.assertTrue(sent)
        email = smtp.send_message.call_args.args[0]
        self.assertEqual(email["From"], "Risk Analyst Broker <sender@example.com>")
        self.assertIn("Risk Analyst Broker Team", email.get_body(
            preferencelist=("plain",)
        ).get_content())
        html_body = email.get_body(preferencelist=("html",)).get_content()
        self.assertIn("https://claims.example.com/assets/rka-logo.svg", html_body)
        self.assertIn("Risk Analyst Broker team", html_body)
        self.assertIn("&lt;script&gt;", html_body)
        self.assertNotIn("<script>", html_body)
        attachment = next(email.iter_attachments())
        self.assertEqual(attachment.get_filename(), "proof.png")
        self.assertEqual(attachment.get_content(), b"\x89PNG image")

    def test_invitation_email_includes_username_and_branded_setup_link(self):
        from backend.app import send_invitation

        smtp = MagicMock()
        smtp.__enter__.return_value = smtp
        config = {
            "sender": "sender@example.com",
            "host": "smtp.example.com",
            "port": 587,
            "username": "sender@example.com",
            "password": "app-password",
            "public_url": "https://claims.example.com",
        }
        with patch("backend.app.smtplib.SMTP", return_value=smtp):
            send_invitation(
                "new-insurer@example.com", "New Insurer", "insurer.sarah",
                "Insurer contact", "single-use-token", config,
            )

        email = smtp.send_message.call_args.args[0]
        plain_body = email.get_body(preferencelist=("plain",)).get_content()
        html_body = email.get_body(preferencelist=("html",)).get_content()
        self.assertIn("Username: insurer.sarah", plain_body)
        self.assertIn("Account type: Insurer contact", plain_body)
        self.assertIn("https://claims.example.com/invite/single-use-token", plain_body)
        self.assertIn("Username: insurer.sarah", html_body)
        self.assertIn("Set up your account", html_body)
        self.assertIn("Risk Analyst Broker team", html_body)

    def test_risk_analyst_logo_asset_is_available_to_email_clients(self):
        response = TestClient(app).get("/assets/rka-logo.svg")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["content-type"], "image/svg+xml")
        self.assertIn("RISK ANALYST", response.text)

    def test_placeholder_cleanup_keeps_uploaded_files_and_reindexes_reports(self):
        from backend.provision import remove_workflow_placeholder_documents

        payload = {
            "docs": [
                "photo.jpg", "Settlement proposal.pdf",
                "Approved claim report", "Evidence of payment.pdf",
            ],
            "uploaded": {"0": True},
            "reportIndex": 2,
            "eopIndex": 3,
            "messages": [],
        }
        statements = []

        class Cursor:
            def execute(self, query, *parameters):
                statements.append((query, parameters))
                if "SELECT id, payload FROM dbo.RkaClaims" in query:
                    return SimpleNamespace(fetchall=lambda: [
                        SimpleNamespace(id="CLM-CLEANUP", payload=json.dumps(payload))
                    ])
                if "SELECT document_index, contents" in query:
                    return SimpleNamespace(fetchall=lambda: [
                        SimpleNamespace(document_index=0, contents=b"real image"),
                        SimpleNamespace(document_index=5, contents=b"orphaned real document"),
                    ])
                return SimpleNamespace()

        @contextmanager
        def fake_database():
            yield Cursor()

        with patch("backend.provision.database", fake_database):
            removed = remove_workflow_placeholder_documents()

        self.assertEqual(removed, 2)
        updated_payload = json.loads(next(
            parameters[0] for query, parameters in statements
            if query.startswith("UPDATE dbo.RkaClaims SET payload")
        ))
        self.assertEqual(updated_payload["docs"], [
            "photo.jpg", "Approved claim report", "Recovered uploaded document"
        ])
        self.assertEqual(updated_payload["reportIndex"], 1)
        self.assertNotIn("eopIndex", updated_payload)
        self.assertEqual(updated_payload["uploaded"], {"0": True, "2": True})
        self.assertEqual(
            sum("INSERT INTO dbo.RkaFiles" in query for query, _ in statements), 2
        )

    def test_broker_claim_scope_and_assignment_are_single_owner(self):
        self.assertEqual(claim_scope(BROKER), (
            "(c.assigned_broker = ? OR c.assigned_broker IS NULL)", ("broker",)
        ))
        check_broker_claim_assignment(BROKER, None)
        check_broker_claim_assignment(BROKER, "broker")
        with self.assertRaises(HTTPException) as error:
            check_broker_claim_assignment(BROKER, None, require_assignment=True)
        self.assertEqual(error.exception.status_code, 409)
        with self.assertRaises(HTTPException) as error:
            check_broker_claim_assignment(BROKER, "another-broker")
        self.assertEqual(error.exception.status_code, 404)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=CLIENT):
            response = browser.post("/api/client/claims/CLM-TEST/assignment")
        self.assertEqual(response.status_code, 403)


class ClientRegistrationTests(unittest.TestCase):
    def test_client_can_open_registration_page_from_login(self):
        browser = TestClient(app, follow_redirects=False)
        login = browser.get("/client/login")
        self.assertEqual(login.status_code, 307)
        self.assertEqual(login.headers["location"], "/")
        login_page = browser.get("/").text
        self.assertIn("/client/register", login_page)
        self.assertIn('id="theme-toggle"', login_page)
        self.assertIn('class="auth-intro"', login_page)
        self.assertIn('class="auth-layout"', login_page)
        registration = browser.get("/client/register")
        self.assertEqual(registration.status_code, 200)
        self.assertIn('id="theme-toggle"', registration.text)
        self.assertIn('class="auth-intro"', registration.text)
        self.assertIn('id="register"', registration.text)
        self.assertIn('name="display_name"', registration.text)
        self.assertIn('name="email"', registration.text)
        self.assertIn('name="confirmPassword"', registration.text)
        self.assertEqual(browser.get("/broker/login").headers["location"], "/")

    def test_registration_hashes_password_and_assigns_client_role(self):
        db = MagicMock()
        db.execute.return_value.fetchone.return_value = None

        @contextmanager
        def fake_database():
            yield db

        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.database", fake_database):
            response = browser.post("/api/client/register", json={
                "username": " new-client ",
                "display_name": " New Client ",
                "email": " New.Client@example.com ",
                "password": "a secure password",
            })

        self.assertEqual(response.status_code, 201, response.text)
        self.assertEqual(response.json(), {"role": "client"})
        insert = db.execute.call_args_list[1].args
        self.assertEqual(insert[1:3], ("new-client", "New Client"))
        self.assertIn("'client', NULL", insert[0])
        self.assertEqual(insert[4], "new.client@example.com")
        self.assertNotEqual(insert[3], "a secure password")
        self.assertIn(":", insert[3])

    def test_registration_rejects_duplicate_usernames_and_bad_passwords(self):
        db = MagicMock()
        db.execute.return_value.fetchone.return_value = SimpleNamespace(username="taken")

        @contextmanager
        def fake_database():
            yield db

        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.database", fake_database):
            duplicate = browser.post("/api/client/register", json={
                "username": "taken", "display_name": "Client", "email": "client@example.com",
                "password": "a secure password",
            })
        self.assertEqual(duplicate.status_code, 409)
        self.assertEqual(db.execute.call_count, 1)

        short_password = browser.post("/api/client/register", json={
            "username": "another", "display_name": "Client", "email": "client@example.com",
            "password": "short",
        })
        self.assertEqual(short_password.status_code, 422)

        invalid_email = browser.post("/api/client/register", json={
            "username": "another", "display_name": "Client", "email": "not-an-email",
            "password": "a secure password",
        })
        self.assertEqual(invalid_email.status_code, 422)

    def test_registration_handles_concurrent_duplicate_username(self):
        db = MagicMock()
        db.execute.side_effect = [
            SimpleNamespace(fetchone=lambda: None),
            psycopg.errors.UniqueViolation("duplicate username"),
        ]

        @contextmanager
        def fake_database():
            yield db

        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.database", fake_database):
            response = browser.post("/api/client/register", json={
                "username": "racing-client",
                "display_name": "Client",
                "email": "client@example.com",
                "password": "a secure password",
            })
        self.assertEqual(response.status_code, 409)


class AccountManagementTests(unittest.TestCase):
    def test_admin_routes_require_super_admin_without_query_parameter(self):
        browser = TestClient(app, headers=HEADERS)
        db = MagicMock()
        db.execute.return_value.fetchall.return_value = []

        @contextmanager
        def fake_database():
            yield db

        super_admin = SimpleNamespace(role="broker", username="admin", is_super_admin=True)
        with patch("backend.app.session", return_value=super_admin), patch("backend.app.database", fake_database):
            response = browser.get("/api/broker/admin/accounts")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"accounts": []})

        non_admin = SimpleNamespace(role="broker", username="broker", is_super_admin=False)
        with patch("backend.app.session", return_value=non_admin):
            forbidden = browser.get("/api/broker/admin/accounts")
        self.assertEqual(forbidden.status_code, 403)

    def test_admin_account_directory_includes_inactive_client_accounts(self):
        client = SimpleNamespace(
            username="client", display_name="Client", email="client@example.com",
            role="client", insurer=None, is_active=False, is_super_admin=False,
            password_setup_required=False,
        )
        db = MagicMock()
        db.execute.return_value.fetchall.return_value = [client]

        @contextmanager
        def fake_database():
            yield db

        admin = SimpleNamespace(role="broker", username="admin", is_super_admin=True)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=admin), patch("backend.app.database", fake_database):
            response = browser.get("/api/broker/admin/accounts")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["accounts"][0]["role"], "client")
        self.assertFalse(response.json()["accounts"][0]["isActive"])
        self.assertIn("'client'", db.execute.call_args.args[0])

    def test_created_broker_and_insurer_invitations_include_login_username(self):
        admin = SimpleNamespace(role="broker", username="admin", is_super_admin=True)
        browser = TestClient(app, headers=HEADERS)
        config = {"public_url": "https://claims.example.com"}

        class Cursor:
            def __init__(self, row=None):
                self.row = row

            def fetchone(self):
                return self.row

        class Database:
            def execute(self, query, *parameters):
                if "SELECT name FROM dbo.RkaInsurers" in query:
                    return Cursor(SimpleNamespace(name=parameters[0]))
                return Cursor()

        @contextmanager
        def fake_database():
            yield Database()

        for role, username, account_type in (
            ("broker", "new-broker", "Broker"),
            ("insurer", "new-insurer", "Insurer contact"),
        ):
            with self.subTest(role=role), \
                    patch("backend.app.session", return_value=admin), \
                    patch("backend.app.email_configuration", return_value=config), \
                    patch("backend.app.database", fake_database), \
                    patch("backend.app.password_hash", return_value="stored-hash"), \
                    patch("backend.app.send_invitation") as send_invitation:
                response = browser.post("/api/broker/admin/accounts", json={
                    "username": username,
                    "display_name": f"New {role.title()}",
                    "email": f"{username}@example.com",
                    "role": role,
                    "insurer": "AXA Mansard" if role == "insurer" else None,
                })

            self.assertEqual(response.status_code, 201, response.text)
            self.assertEqual(
                send_invitation.call_args.args[:4],
                (f"{username}@example.com", f"New {role.title()}", username, account_type),
            )

    def test_super_admin_can_reactivate_any_portal_account(self):
        admin = SimpleNamespace(role="broker", username="admin", is_super_admin=True)
        browser = TestClient(app, headers=HEADERS)
        for role in ("client", "insurer", "broker"):
            with self.subTest(role=role):
                statements = []
                target = SimpleNamespace(role=role, is_active=False)

                class Database:
                    def execute(self, query, *parameters):
                        statements.append((query, parameters))
                        if "SELECT role, is_active" in query:
                            return SimpleNamespace(fetchone=lambda: target)
                        return SimpleNamespace(rowcount=1)

                @contextmanager
                def fake_database():
                    yield Database()

                with patch("backend.app.session", return_value=admin), \
                        patch("backend.app.database", fake_database):
                    response = browser.post(
                        "/api/broker/admin/accounts/activate",
                        json={"username": f"inactive-{role}"},
                    )

                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json(), {"activated": True})
                self.assertTrue(any(
                    "UPDATE dbo.RkaUsers SET is_active = TRUE" in query
                    for query, _ in statements
                ))

    def test_non_admin_cannot_reactivate_an_account(self):
        client = SimpleNamespace(role="client", username="client", is_super_admin=False)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=client):
            response = browser.post(
                "/api/broker/admin/accounts/activate", json={"username": "inactive"}
            )
        self.assertEqual(response.status_code, 403)

    def test_admin_can_deactivate_client_accounts(self):
        target = SimpleNamespace(role="client")
        account = SimpleNamespace(is_active=True, is_super_admin=False)
        statements = []

        class Database:
            def execute(self, query, *parameters):
                statements.append((query, parameters))
                if "SELECT role FROM dbo.RkaUsers" in query:
                    return SimpleNamespace(fetchone=lambda: target)
                if "SELECT is_active, is_super_admin" in query:
                    return SimpleNamespace(fetchone=lambda: account)
                return SimpleNamespace(rowcount=1)

        @contextmanager
        def fake_database():
            yield Database()

        admin = SimpleNamespace(role="broker", username="admin", is_super_admin=True)
        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=admin), patch("backend.app.database", fake_database):
            response = browser.post(
                "/api/broker/admin/accounts/deactivate", json={"username": "client"}
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"deactivated": True})
        self.assertTrue(any(
            "DELETE FROM dbo.RkaSessions" in query for query, _ in statements
        ))

    def test_login_explains_how_deactivated_clients_and_insurers_restore_access(self):
        browser = TestClient(app, headers=HEADERS)
        response = browser.get("/")
        self.assertEqual(response.status_code, 200)
        self.assertIn("contact your broker", response.text)
        self.assertIn("reactivated by an administrator", response.text)

    def test_settings_update_requires_current_password_and_preserves_session_identity(self):
        original = SimpleNamespace(
            role="broker", username="broker", display_name="Broker",
            email="old@example.com", insurer=None, is_super_admin=False,
        )
        updated = SimpleNamespace(
            username="broker-new", display_name="Updated Broker", role="broker",
            insurer=None, email="new@example.com", is_super_admin=False,
        )
        statements = []

        class Cursor:
            rowcount = 1

            def __init__(self, row=None, rows=()):
                self.row = row
                self.rows = rows

            def fetchone(self):
                return self.row

            def fetchall(self):
                return self.rows

        class Database:
            def execute(self, query, *parameters):
                statements.append((query, parameters))
                if "SELECT password_hash" in query:
                    return Cursor(SimpleNamespace(password_hash="stored-hash"))
                if "SELECT id FROM dbo.RkaClaims" in query:
                    return Cursor(rows=[SimpleNamespace(id="assigned-claim")])
                if "SELECT username, display_name, role, insurer, email" in query:
                    return Cursor(updated)
                return Cursor()

        @contextmanager
        def fake_database():
            yield Database()

        browser = TestClient(app, headers=HEADERS)
        with patch("backend.app.session", return_value=original), \
                patch("backend.app.database", fake_database), patch("backend.app.password_matches", return_value=True):
            response = browser.patch("/api/broker/settings", json={
                "username": "broker-new",
                "display_name": "Updated Broker",
                "email": "new@example.com",
                "current_password": "current password",
            })

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["user"]["username"], "broker-new")
        self.assertEqual(response.json()["user"]["email"], "new@example.com")
        self.assertTrue(any(
            "SET assigned_broker = NULL" in query and parameters == ("broker",)
            for query, parameters in statements
        ))
        self.assertTrue(any(
            "SET assigned_broker = ?" in query and parameters == ("broker-new", "assigned-claim")
            for query, parameters in statements
        ))
        self.assertTrue(any(
            "SET username = ?" in query
            and parameters == ("broker-new", "Updated Broker", "new@example.com", "stored-hash", "broker")
            for query, parameters in statements
        ))

    def test_invitation_setup_link_is_single_use(self):
        pending = {"value": True}
        statements = []

        class Cursor:
            rowcount = 1

            def __init__(self, row=None):
                self.row = row

            def fetchone(self):
                return self.row

        class Database:
            def execute(self, query, *parameters):
                statements.append((query, parameters))
                if "SELECT i.username, u.role" in query:
                    if pending["value"]:
                        return Cursor(SimpleNamespace(username="invited", role="insurer"))
                    return Cursor()
                if "UPDATE dbo.RkaInvitations" in query:
                    pending["value"] = False
                return Cursor()

        @contextmanager
        def fake_database():
            yield Database()

        browser = TestClient(app, headers=HEADERS)
        browser.cookies.set(COOKIE, "existing-broker-session")
        with patch("backend.app.database", fake_database):
            payload = {"token": "A" * 43, "password": "a secure invitation password"}
            completed = browser.post("/api/invitations/complete", json=payload)
            replayed = browser.post("/api/invitations/complete", json=payload)

        self.assertEqual(completed.status_code, 200, completed.text)
        self.assertEqual(completed.json(), {"portal": "insurer"})
        self.assertIn("Max-Age=0", completed.headers["set-cookie"])
        self.assertTrue(any("DELETE FROM dbo.RkaSessions" in query for query, _ in statements))
        self.assertEqual(replayed.status_code, 410)

    def test_last_active_super_admin_cannot_be_deactivated(self):
        db = MagicMock()
        db.execute.side_effect = [
            SimpleNamespace(fetchone=lambda: SimpleNamespace(is_active=True, is_super_admin=True)),
            SimpleNamespace(),
            SimpleNamespace(fetchone=lambda: SimpleNamespace(total=1)),
        ]
        with self.assertRaises(HTTPException) as error:
            deactivate_account(db, "last-admin")
        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(db.execute.call_count, 3)

    def test_invitation_email_configuration_normalizes_app_password_and_requires_https_remotely(self):
        settings = {
            "RKA_SMTP_USERNAME": "broker@gmail.com",
            "RKA_SMTP_PASSWORD": "abcd efgh ijkl mnop",
            "RKA_SMTP_FROM": "",
            "RKA_PUBLIC_URL": "http://127.0.0.1:8000",
        }
        with patch.dict(os.environ, settings, clear=True):
            config = email_configuration()
        self.assertEqual(config["password"], "abcdefghijklmnop")
        self.assertEqual(config["sender"], "broker@gmail.com")

        with patch.dict(os.environ, {**settings, "RKA_PUBLIC_URL": "http://example.com"}, clear=True):
            with self.assertRaises(HTTPException) as error:
                email_configuration()
        self.assertEqual(error.exception.status_code, 503)


@unittest.skipUnless(os.getenv("RKA_TEST_DATABASE_URL"), "PostgreSQL test database URL is unset")
class PostgreSQLTests(unittest.TestCase):
    def test_db_login_ownership_upload_and_logout(self):
        connection = os.environ["RKA_TEST_DATABASE_URL"]
        with patch.dict(os.environ, {"DATABASE_URL": connection, "RKA_INSECURE_HTTP": "1"}):
            self.exercise_database()

    def exercise_database(self):
        password = uuid4().hex
        identities = [f"test-{uuid4().hex}" for _ in range(4)]
        from backend.provision import initialize_schema

        with database() as db:
            initialize_schema(db)
        with database() as db:
            users = zip(identities, ("client", "client", "broker", "insurer"))
            for username, role in users:
                db.execute("""
                    INSERT INTO dbo.RkaUsers (username, display_name, role, insurer, password_hash)
                    VALUES (?, ?, ?, ?, ?)
                """,
                           username, "Shared Name", role, INSURER.insurer if role == "insurer" else None,
                           password_hash(password))

        def browser_for(username, role):
            browser = TestClient(app, follow_redirects=False, headers=HEADERS)
            credentials = {"username": username, "password": password}
            self.assertEqual(browser.post("/api/login", json=credentials).status_code, 200)
            self.assertIn(COOKIE, browser.cookies)
            return browser

        owner, other, broker, insurer = (
            browser_for(username, role)
            for username, role in zip(identities, ("client", "client", "broker", "insurer"))
        )
        created = owner.post("/api/client/claims", json={
            "insurer": INSURER.insurer, "amount": 250, "type": "Motor vehicle",
            "location": "Lagos", "claimCategory": "motor", "lossAdjusterInvolved": False,
            "policy": "T-1", "assetName": "Test vehicle", "assetIdentifier": "A-1",
            "loss": "Test damage", "name": "An impersonated name",
        })
        self.assertEqual(created.status_code, 201, created.text)
        claim_id = created.json()["id"]
        self.assertEqual(created.json()["name"], "Shared Name")
        self.assertEqual(other.get("/api/client/claims").json()["claims"], [])
        self.assertTrue(all(c["id"] != claim_id for c in insurer.get("/api/insurer/claims").json()["claims"]))
        self.assertEqual(other.get(f"/api/client/claims/{claim_id}/files/0").status_code, 404)
        client_path = f"/api/client/claims/{claim_id}"
        self.assertEqual(owner.post(client_path + "/files", files={"file": ("test.txt", b"evidence")}).status_code, 200)
        self.assertEqual(owner.get(client_path + "/files/0").content, b"evidence")
        broker_path = f"/api/broker/claims/{claim_id}/actions"
        self.assertEqual(broker.post(broker_path + "/verify", json={}).status_code, 200)
        self.assertEqual(owner.post(client_path + "/actions/submit", json={
            "documentsComplete": True,
        }).status_code, 200)
        approved = broker.post(broker_path + "/approve_suggested", json={"correction": "Edited"})
        self.assertEqual(approved.status_code, 200, approved.text)
        self.assertEqual(approved.json()["review"]["approved"], "Edited")
        self.assertTrue(any(c["id"] == claim_id for c in insurer.get("/api/insurer/claims").json()["claims"]))
        self.assertEqual(owner.post("/api/client/logout").status_code, 200)
        self.assertEqual(owner.get("/api/client/claims").status_code, 401)
