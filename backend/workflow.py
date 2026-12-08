from datetime import date, datetime, timedelta, timezone
from uuid import uuid4

from fastapi import HTTPException

INSURERS = ("AXA Mansard", "Leadway Assurance", "AIICO Insurance", "Custodian Insurance")
NIGERIAN_STATES = (
    "Abia", "Adamawa", "Akwa Ibom", "Anambra", "Bauchi", "Bayelsa", "Benue", "Borno",
    "Cross River", "Delta", "Ebonyi", "Edo", "Ekiti", "Enugu", "FCT", "Gombe", "Imo",
    "Jigawa", "Kaduna", "Kano", "Katsina", "Kebbi", "Kogi", "Kwara", "Lagos",
    "Nasarawa", "Niger", "Ogun", "Ondo", "Osun", "Oyo", "Plateau", "Rivers",
    "Sokoto", "Taraba", "Yobe", "Zamfara",
)
ORIGINAL = "All damage is covered and the insurer will pay the full repair cost."


def visible(user, owner, insurer, claim):
    return (
        user.role == "broker"
        or (user.role == "client" and owner == user.username)
        or (user.role == "insurer" and insurer == user.insurer and claim["stage"] >= 3)
    )


def audit(claim, actor, event):
    stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
    claim["log"].insert(0, f"{stamp} · {actor} · {event}")


def field(data, name, limit=5000):
    value = data.get(name)
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > limit:
        raise HTTPException(422, f"Enter {name} (up to {limit} characters).")
    return value.strip()


def amount(data):
    value = data.get("amount")
    if type(value) is not int or not 0 < value <= 999_999_999_999:
        raise HTTPException(422, "Enter a positive whole-number amount.")
    return value


RULES = {
    "verify": ("broker", 0), "submit": ("client", 1),
    "approve_original": ("broker", 2), "approve_suggested": ("broker", 2),
    "approve_manual": ("broker", 2),
    "propose": ("insurer", 3), "request_info": ("insurer", 3),
    "client_agree": ("client", 4), "broker_agree": ("broker", 4),
    "issue": ("insurer", 4), "sign": ("client", 5), "send_voucher": ("broker", 5),
    "payment": ("insurer", 6), "forward": ("broker", 7), "confirm": ("client", 7),
    "complete": ("broker", 7),
}
CLIENT_ACTIONS = {"submit", "client_agree", "sign", "confirm"}
ACTORS = {"broker": "Broker", "client": "Client", "insurer": "Insurer contact"}
LAGOS_TIMEZONE = timezone(timedelta(hours=1))


def add_message(messages, sender, text, recipient=None):
    message = {
        "id": uuid4().hex,
        "by": sender,
        "text": text,
        "sentAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "readBy": [],
    }
    if recipient is not None:
        message["recipient"] = recipient
    messages.append(message)


def settlement_window(claim):
    category = claim.get("claimCategory")
    if category == "group_life":
        return 2
    if category == "motor":
        location = claim.get("location")
        if location == "Lagos":
            return 3
        return 5 if location in NIGERIAN_STATES else None
    if category == "non_motor":
        return 7 if claim.get("lossAdjusterInvolved") else 5
    return None


def documents_submitted_at(claim):
    timestamp = claim.get("documentsSubmittedAt")
    if timestamp:
        return timestamp
    for event in claim.get("log", []):
        if " · Submit" in event:
            return event.split(" · ", 1)[0]
    return None


def settlement_deadline(claim, today=None):
    days_allowed = settlement_window(claim)
    submitted_at = documents_submitted_at(claim)
    if days_allowed is None or not submitted_at:
        return None
    try:
        submitted = datetime.fromisoformat(submitted_at.replace("Z", "+00:00"))
    except ValueError:
        return None
    if submitted.tzinfo is None:
        submitted = submitted.replace(tzinfo=timezone.utc)
    due_date = submitted.astimezone(LAGOS_TIMEZONE).date()
    counted = 0
    while counted < days_allowed:
        due_date += timedelta(days=1)
        if due_date.weekday() < 5:
            counted += 1
    today = today or datetime.now(LAGOS_TIMEZONE).date()
    completed = bool(claim.get("settlementCompletedAt"))
    remaining = 0
    overdue = 0
    cursor = today
    while cursor <= due_date:
        if cursor.weekday() < 5:
            remaining += 1
        cursor += timedelta(days=1)
    if today > due_date:
        cursor = due_date + timedelta(days=1)
        while cursor <= today:
            if cursor.weekday() < 5:
                overdue += 1
            cursor += timedelta(days=1)
    if completed:
        label = "Settlement milestone completed"
    elif today > due_date and overdue:
        label = f"Overdue by {overdue} working day{'s' if overdue != 1 else ''}"
    elif today > due_date:
        label = "Overdue; next working-day count starts Monday"
    elif today == due_date:
        label = "Due today"
    else:
        label = f"{remaining} working day{'s' if remaining != 1 else ''} remaining"
    return {
        "daysAllowed": days_allowed,
        "dueDate": due_date.isoformat(),
        "workingDaysRemaining": remaining,
        "overdueWorkingDays": overdue,
        "completed": completed,
        "label": label,
    }


def require(condition, detail):
    if not condition:
        raise HTTPException(409, detail)


def broker_client_authorized(claim, user):
    authorization = claim.get("brokerRepresentation")
    return (
        user.role == "broker"
        and isinstance(authorization, dict)
        and authorization.get("authorized") is True
        and authorization.get("method") == "broker_attestation"
        and authorization.get("brokerUsername") == user.username
        and (
            claim.get("_clientUsername") is None
            or authorization.get("clientUsername") == claim["_clientUsername"]
        )
    )


def apply_action(claim, user, action, data):
    broker_acting_for_client = user.role == "broker" and action in CLIENT_ACTIONS
    actor_name = getattr(user, "display_name", user.username)
    if action != "message":
        rule = RULES.get(action)
        if not rule:
            raise HTTPException(422, "Unknown action.")
        if user.role != rule[0] and not broker_acting_for_client:
            raise HTTPException(403, "This action belongs to another portal.")
        if broker_acting_for_client:
            require(
                broker_client_authorized(claim, user),
                "Record client authorization before completing this step on their behalf.",
            )
        require(claim["stage"] == rule[1], "The claim has changed. Refresh and try again.")
    docs, messages = claim["docs"], claim["messages"]
    message_count = len(messages)
    event = action.replace("_", " ").capitalize()
    if action == "verify":
        claim["policyVerificationStatus"] = "verified"
        claim["policyVerifiedAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        claim["policyVerifiedBy"] = user.username
        event = "Policy verified by broker"
        message = field(data, "message") if "message" in data else (
            "We are sorry to hear about your loss. Please upload photographs, "
            "an incident report, policy schedule and repair estimate."
        )
        add_message(
            messages, "Broker", message, "Client",
        )
    elif action == "submit":
        require(data.get("documentsComplete") is True,
                "Confirm that all required supporting documents have been uploaded.")
        require(bool(docs), "Upload supporting documents first.")
    elif action in ("approve_original", "approve_suggested", "approve_manual"):
        choice = action.removeprefix("approve_")
        original = claim.get("loss") or ORIGINAL
        approved = original if choice == "original" else field(data, "correction")
        suggestion = field(data, "correction") if choice == "suggested" else ""
        claim["review"] = {"choice": choice, "original": original, "suggestion": suggestion,
                           "approved": approved, "approvedBy": user.username}
        claim["reportIndex"] = len(docs)
        docs.append("Approved claim report")
        event = f"Approved {choice} wording and submitted to insurer"
    elif action == "propose":
        claim.setdefault("claimedAmount", claim["amount"])
        claim["amount"] = amount(data)
        claim["settlementNote"] = field(data, "note")
        claim["clientAgreed"] = claim["brokerAgreed"] = False
        message = field(data, "message") if "message" in data else (
            f"Proposed settlement: ₦{claim['amount']:,}. {claim['settlementNote']}"
        )
        add_message(
            messages, "Insurer contact", message, "Broker",
        )
    elif action in ("client_agree", "broker_agree"):
        key = "clientAgreed" if action == "client_agree" else "brokerAgreed"
        require(not claim.get(key), "Agreement has already been recorded.")
        recipient = (
            "Client" if broker_acting_for_client else "Broker"
        ) if action == "client_agree" else "Insurer contact"
        message = field(data, "message")
        claim[key] = True
        if action == "client_agree":
            claim["clientAgreedBy"] = user.username
            claim["clientAgreedByRole"] = user.role
            claim["clientAgreedAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        add_message(
            messages,
            ACTORS[user.role],
            f"Accepted on behalf of the client: {message}" if broker_acting_for_client else message,
            recipient,
        )
    elif action == "issue":
        require(claim.get("clientAgreed") and claim.get("brokerAgreed"), "Both parties must agree first.")
        add_message(messages, ACTORS[user.role], field(data, "message"), "Broker")
    elif action == "sign":
        require(not claim.get("signed"), "Voucher has already been signed.")
        if data.get("accepted") is not True:
            raise HTTPException(422, "Confirm that you have reviewed and agreed to the settlement.")
        message = field(data, "message")
        signature = field(data, "signature", 160)
        if broker_acting_for_client and signature.casefold() != actor_name.strip().casefold():
            raise HTTPException(422, "Use your own broker name as the authorized representative.")
        claim["signature"] = signature
        claim["signed"] = True
        claim["signedBy"] = user.username
        claim["signedByRole"] = user.role
        claim["signedOnBehalfOfClient"] = broker_acting_for_client
        add_message(
            messages,
            ACTORS[user.role],
            f"Signed by the broker as the client's authorized representative: {message}"
            if broker_acting_for_client else message,
            "Client" if broker_acting_for_client else "Broker",
        )
    elif action == "send_voucher":
        require(claim.get("signed"), "Client signature is required.")
        add_message(messages, ACTORS[user.role], field(data, "message"), "Insurer contact")
    elif action == "payment":
        payment_date = field(data, "date", 10)
        try:
            payment_date = date.fromisoformat(payment_date).isoformat()
        except ValueError as exc:
            raise HTTPException(422, "Enter a valid payment date.") from exc
        claim["payment"] = {"amount": amount(data), "reference": field(data, "reference", 160),
                            "date": payment_date}
    elif action == "forward":
        require(not claim.get("forwarded"), "Evidence has already been forwarded.")
        require(claim.get("eopIndex") is not None, "The insurer must upload evidence of payment first.")
        claim["forwarded"] = True
    elif action == "confirm":
        require(claim.get("forwarded"), "The broker must forward payment evidence first.")
        require(not claim.get("clientConfirmed"), "Payment receipt has already been confirmed.")
        claim["clientConfirmed"] = True
        claim["clientConfirmedAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        claim["clientConfirmedBy"] = user.username
        claim["clientConfirmedByRole"] = user.role
        if broker_acting_for_client:
            add_message(
                messages,
                "Broker",
                "The broker confirmed payment receipt on behalf of the client.",
                "Client",
            )
    elif action == "complete":
        require(claim.get("forwarded"), "The broker must forward payment evidence first.")
        require(claim.get("clientConfirmed"), "The client must confirm the payment before completion.")
        claim["completedAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    elif action == "request_info":
        message = field(data, "message") if "message" in data else (
            "Additional requirements: " + field(data, "requirements")
        )
        add_message(
            messages, "Insurer contact", message, "Broker",
        )
    elif action == "message":
        recipient = field(data, "recipient", 20)
        if recipient not in ACTORS.values():
            raise HTTPException(422, "Invalid recipient.")
        text = field(data, "text", 5000) if str(data.get("text", "")).strip() else ""
        if not text and data.get("voiceMessage") is not True:
            raise HTTPException(422, "Write a message or attach a voice recording.")
        add_message(messages, ACTORS[user.role], text or "Voice message", recipient)
        if data.get("voiceMessage") is True:
            messages[-1]["voiceMessage"] = True
    if action not in {
        "client_agree", "broker_agree", "sign", "forward", "confirm",
        "request_info", "message",
    }:
        claim["stage"] += 1
    if broker_acting_for_client:
        claim.setdefault("brokerClientActions", []).append({
            "action": action,
            "brokerUsername": user.username,
            "brokerName": actor_name,
            "clientUsername": claim.get("_clientUsername"),
            "performedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        })
        event = f"Broker performed {action.replace('_', ' ')} on behalf of client"
    if len(messages) > message_count:
        messages[-1]["senderUsername"] = user.username
        messages[-1]["editable"] = True
    audit(claim, user.username, event)
