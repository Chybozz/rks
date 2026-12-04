import argparse
import json
from getpass import getpass

import psycopg

from .app import BACKEND_DIR, PORTALS, database, is_unique_violation, password_hash


WORKFLOW_PLACEHOLDER_DOCS = {
    "Settlement proposal.pdf",
    "Discharge voucher.pdf",
    "Executed discharge voucher.pdf",
    "Evidence of payment.pdf",
}


def remove_workflow_placeholder_documents():
    removed_count = 0
    with database() as db:
        claims = db.execute("SELECT id, payload FROM dbo.RkaClaims").fetchall()
        for row in claims:
            claim = json.loads(row.payload)
            docs = claim.get("docs", [])
            if not isinstance(docs, list) or not docs:
                continue
            file_rows = db.execute("""
                SELECT document_index, contents
                FROM dbo.RkaFiles WHERE claim_id = ?
            """, row.id).fetchall()
            stored_files = {file.document_index: bytes(file.contents) for file in file_rows}
            uploaded = claim.get("uploaded", {})
            keep = [
                index for index, name in enumerate(docs)
                if not (
                    name in WORKFLOW_PLACEHOLDER_DOCS
                    and index not in stored_files
                    and str(index) not in uploaded
                )
            ]
            if len(keep) == len(docs):
                continue

            orphan_file_indices = [
                index for index in sorted(stored_files) if index not in keep
            ]
            retained_indices = keep + orphan_file_indices
            index_map = {
                old_index: new_index
                for new_index, old_index in enumerate(retained_indices)
            }
            claim["docs"] = [docs[index] for index in keep] + [
                "Recovered uploaded document" for _ in orphan_file_indices
            ]
            claim["uploaded"] = {
                str(index_map[int(old_index)]): value
                for old_index, value in uploaded.items()
                if old_index.isdigit() and int(old_index) in index_map
            }
            for old_index in orphan_file_indices:
                claim["uploaded"][str(index_map[old_index])] = True
            for key, value in list(claim.items()):
                if key.endswith("Index") and isinstance(value, int):
                    if value in index_map:
                        claim[key] = index_map[value]
                    else:
                        del claim[key]
            for message in claim.get("messages", []):
                if not isinstance(message, dict) or "attachmentIndex" not in message:
                    continue
                old_index = message["attachmentIndex"]
                if old_index in index_map:
                    message["attachmentIndex"] = index_map[old_index]
                else:
                    message.pop("attachmentIndex", None)

            db.execute("DELETE FROM dbo.RkaFiles WHERE claim_id = ?", row.id)
            for old_index, new_index in index_map.items():
                if old_index in stored_files:
                    db.execute("""
                        INSERT INTO dbo.RkaFiles (claim_id, document_index, contents)
                        VALUES (?, ?, ?)
                    """, row.id, new_index, stored_files[old_index])
            db.execute(
                "UPDATE dbo.RkaClaims SET payload = ? WHERE id = ?",
                json.dumps(claim), row.id,
            )
            removed_count += len(docs) - len(keep)
    return removed_count


def initialize_schema(db):
    schema = (BACKEND_DIR / "schema.sql").read_text(encoding="utf-8")
    for statement in schema.split(";"):
        if statement.strip():
            db.execute(statement)


def main():
    parser = argparse.ArgumentParser(description="Manage Risk Analyst Broker database setup.")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("init-db", help="Apply the PostgreSQL schema.")
    commands.add_parser(
        "remove-placeholder-documents",
        help="Remove old generated workflow PDF placeholders while preserving uploaded files.",
    )
    promote = commands.add_parser("promote-super-admin", help="Grant super-admin privileges to an active broker.")
    promote.add_argument("username")
    account = commands.add_parser("add-user", help="Create a single-role account.")
    account.add_argument("role", choices=PORTALS)
    account.add_argument("username")
    account.add_argument("display_name")
    account.add_argument("--insurer")
    args = parser.parse_args()
    if args.command == "init-db":
        with database() as db:
            initialize_schema(db)
        print("Schema ready.")
        return

    if args.command == "remove-placeholder-documents":
        removed = remove_workflow_placeholder_documents()
        print(f"Removed {removed} generated workflow placeholder document(s).")
        return

    if args.command == "promote-super-admin":
        username = args.username.strip()
        with database() as db:
            result = db.execute("""
                UPDATE dbo.RkaUsers SET is_super_admin = TRUE
                WHERE username = ? AND role = 'broker' AND is_active
            """, username)
            if result.rowcount != 1:
                parser.exit(1, "Could not promote the account. Confirm it is an active broker account.\n")
        print(f"Promoted broker account {username} to super admin.")
        return

    if (args.role == "insurer") != bool(args.insurer):
        parser.error("Set --insurer for insurer accounts only.")
    if args.role == "insurer":
        with database() as db:
            insurer = db.execute("""
                SELECT name FROM dbo.RkaInsurers WHERE name = ? AND is_active
            """, args.insurer).fetchone()
        if insurer is None:
            parser.error("Choose an active insurer from dbo.RkaInsurers.")
    username, display_name = args.username.strip(), args.display_name.strip()
    if not 1 <= len(username) <= 128 or not 1 <= len(display_name) <= 160:
        parser.error("Enter a username up to 128 characters and display name up to 160 characters.")
    password = getpass("Password (12–256 characters): ")
    if not 12 <= len(password) <= 256 or password != getpass("Confirm password: "):
        parser.error("Passwords must match and be 12–256 characters.")
    try:
        with database() as db:
            db.execute("""
                INSERT INTO dbo.RkaUsers (username, display_name, role, insurer, password_hash)
                VALUES (?, ?, ?, ?, ?)
            """, username, display_name, args.role, args.insurer, password_hash(password))
    except psycopg.Error as exc:
        state = exc.sqlstate or "unknown"
        if is_unique_violation(exc):
            parser.exit(1, "Could not create the account. The username may already be in use.\n")
        parser.exit(1, f"Could not create the account (SQLSTATE {state}). Check the database connection and setup.\n")
    print(f"Created {args.role} account {username}.")


if __name__ == "__main__":
    main()
