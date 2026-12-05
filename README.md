# Risk Analyst Broker

For an easy guide to signing in, using each role, and following claims, see the [User Manual](./USER_MANUAL.md).

FastAPI serves the shared dashboard at three separate portal URLs. Each account has one role. The server checks that role on every portal and API request and checks claim ownership before returning records or accepting changes. Each claim has one responsible broker: claims opened by a broker are assigned to that broker immediately; client-created and older unassigned claims can be assigned by the super-admin or claimed by a broker. Unassigned claims are read-only for brokers until ownership is taken, including for broker administrators; the responsible broker must own the claim before working on it or sending messages. Other brokers cannot access or change a claim after it is assigned.

| Portal | Workspace | Claim access |
| --- | --- | --- |
| Broker | `/broker` | Claims assigned to that broker plus unassigned claims available to claim (read-only until claimed) |
| Client | `/client` | Claims linked to that client username |
| Insurer | `/insurer` | Claims submitted to the insurer assigned to that account |

All users sign in from the single page at `/`. The app checks the username and password, then redirects each account to its broker, client, or insurer workspace. Legacy role-specific sign-in URLs redirect to the shared sign-in page.

## Project layout

- `backend/` contains the FastAPI app, claim workflow logic, database schema, and provisioning commands.
- `frontend/` contains the HTML, CSS, and JavaScript served by the backend, plus the archived previous HTML page.
- `tests/` contains the Python and Node verification suites.

In the broker's report review, the broker can choose **Review with AI** or **Review manually**. AI review uses Google Gemini to return an editable refinement, concise review notes, and details the client may need to clarify; its animated status stays visible while it runs, and the broker can switch to manual review without waiting. The AI does not determine coverage, liability, or settlement eligibility. **Approve original**, **Approve refined report**, and **Approve manual review** preserve the original and approved wording and advance the claim to the insurer portal. If Gemini is unavailable or times out, the original report remains available to approve or edit manually.

### Gemini AI review configuration

AI review calls Gemini from the backend; the API key is never sent to the browser. Copy `.env.example` to the ignored local `.env`, create a Gemini API key in [Google AI Studio](https://aistudio.google.com/apikey), and set:

```text
RKA_GEMINI_API_KEY=your-google-gemini-api-key
RKA_GEMINI_MODEL=gemini-3.5-flash-lite
RKA_GEMINI_MODE=free_test
```

In `free_test` mode (the default), each review requires the broker to confirm the claim contains synthetic test data only. **Do not use this mode with real claims**: Google’s unpaid-service terms say content may be used to improve services and may be human-reviewed, and prohibit submitting sensitive, confidential, or personal information. The server independently requires the synthetic-data confirmation before sending a request. Gemini free quotas and model availability are limited and can change.

For real claim reviews, use a Google Cloud project with billing enabled and current data-processing terms approved for your organization. Set `RKA_GEMINI_MODE=paid` and provide that project’s `RKA_GEMINI_API_KEY`; choose a currently available model through `RKA_GEMINI_MODEL`. Google applies the project’s quota and prices, so adding a key alone does not make usage paid or establish billing—the project’s billing configuration controls that. Paid mode still sends the report and policy, asset, and location context to Google; the UI informs brokers before each review. Configure billing limits in Google Cloud to manage spend.

The app uses a concise response budget and a 60-second timeout. There is no Ollama dependency or model process to run. AI output is a drafting aid and must be checked against the report and supporting evidence. See [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing), [rate limits](https://ai.google.dev/gemini-api/docs/rate-limits), and [terms](https://ai.google.dev/gemini-api/terms) before deployment. Current Gemini terms require paid services for API clients available to users in the EEA, Switzerland, or the UK.

## Claim notifications and settlement timelines

The claim form records the claim category and a Nigerian state (including the FCT). For non-motor claims, it also records whether a loss adjuster is involved. The client must confirm that all supporting documents are complete when submitting them for review; that confirmation starts the settlement clock.

The broker and assigned insurer see the working-day countdown on each claim. The applicable target is:

| Claim | Target |
| --- | --- |
| Motor in Lagos | 3 working days |
| Motor outside Lagos | 5 working days |
| Group life | 2 working days, ending when the insurer issues the discharge voucher |
| Non-motor without a loss adjuster | 5 working days |
| Non-motor with a loss adjuster | 7 working days |

Other settlement-offer timers end when the insurer records its offer. Working days are Monday–Friday; Nigerian public holidays are not excluded. On an always-on server, the app creates an in-app and email reminder for brokers and, once the claim is visible to the insurer, the assigned insurer contact each weekday at 9:00 a.m. Lagos time. Vercel deployments use the configured weekday Cron job at the same time. The shared portal refreshes claims and in-app notifications every 10 seconds, so new claims, workflow handoffs, and messages appear without a manual page refresh. Claim requests and workflow handoffs create persistent in-app notifications and email alerts for the relevant claim participants. Conversation messages always create in-app notifications; a separate message email is sent only when the message includes a document selected from Supporting documents. Text-only and voice messages are not emailed. Emails use the existing SMTP settings and are sent to active accounts with an email address on file; a notification remains available in-app if email delivery fails.

## Broker-managed client steps

When a broker creates a claim for a client, the broker must attest that the client authorized them to manage the claim. For a client-created claim, its assigned broker can record the same authorization from the claim workspace before acting for the client. The assigned broker can then submit completed documents, approve a settlement, sign the discharge voucher as the broker's authorized representative, and confirm payment receipt. The client can still perform these steps personally. Actions taken for the client are recorded with the broker's account identity and authorization details; a representative signature uses the broker's name, not the client's. The authorization and action history are stored with the claim, so no database migration is required.

## Settlement documents and completion

Settlement proposals can be entered as a message and optionally include an uploaded document. Insurers can upload the discharge voucher, clients can return the signed voucher, and insurers must upload the evidence of payment (EOP). Brokers forward the EOP to the client; the client reviews the document and confirms the recorded amount before the broker can mark the claim complete. Uploaded files can be previewed or downloaded from the claim and document vault, and are attached to the related workflow notification emails. The insurer's proposal, voucher, signed voucher, EOP, and documents attached to regular conversation messages are sent to the relevant claim participants.

Conversation history is role-scoped: clients see client–broker messages, insurers see broker–insurer messages, and brokers can see both channels. Direct client–insurer messages are not allowed. Workflow handoffs continue to send their configured status notifications separately from the private conversation history.

For regular claim messages, upload files once from the claim's **Supporting documents** panel. In the conversation, choose an already uploaded file from **Attach a document already in Supporting documents** to include it with a message and its email notification.

Conversation messages can also include a browser-recorded voice message. Allow microphone access, record and preview the audio, then send it with an optional text note. Voice recordings are saved to the claim and playable in the conversation; they are not sent by email. Workflow messages can be reviewed and edited before the related action is submitted. After sending, you can edit or delete your own regular or workflow messages; older messages without sender ownership remain read-only. Deleting a message does not remove its file from Supporting documents. Voice recordings are limited to two minutes and the same 15 MB file limit as other uploads. Microphone recording requires a secure browser context (localhost is supported).

The app no longer creates empty PDFs for workflow steps. Existing legacy placeholder entries can be removed while preserving stored documents and their indexes by running this targeted command with `DATABASE_URL` set to the intended database:

```powershell
.\.venv\Scripts\python.exe -m backend.provision remove-placeholder-documents
```

The command only removes the four known generated placeholder names when neither an uploaded file nor an uploaded marker exists at that document index. It keeps and reindexes real files and claim references.

## Local setup

Install Python 3.11 or later and create a PostgreSQL database named `RiskAnalystBroker` on your chosen PostgreSQL provider. Set `DATABASE_URL` in the ignored local `.env` file or in your shell to the provider's connection URL (`POSTGRES_URL` is also recognized for providers that use that variable name). Use the provider's pooled URL for serverless deployments, and keep credentials out of source control.

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
$env:DATABASE_URL = 'postgresql://USERNAME:PASSWORD@localhost:5432/RiskAnalystBroker'
$env:RKA_INSECURE_HTTP = '1'
.\.venv\Scripts\python.exe -m backend.provision init-db
.\.venv\Scripts\python.exe -m backend.provision add-user broker amara 'Amara Okafor'
.\.venv\Scripts\python.exe -m backend.provision add-user client tunde 'Tunde Adeyemi'
.\.venv\Scripts\python.exe -m backend.provision add-user insurer sarah 'Sarah Johnson' --insurer 'AXA Mansard'
.\.venv\Scripts\python.exe -m uvicorn backend.app:app --host 127.0.0.1 --port 8000
```

Open `http://127.0.0.1:8000/` and sign in with the account credentials. The app directs each user to the correct role-specific workspace. Each account command prompts for its own password. When a broker opens a claim, enter an existing client username to link the record to that account. Use separate browser profiles to test the handoff between roles, or sign out before switching accounts in one browser.

## Creating client and insurer accounts

Clients can create their own accounts at `/client/register` or from the **Create a client account** link on the shared sign-in page. Registration asks for a full name, username, email address, and password of at least 12 characters. Usernames and email addresses must be unique. The account is created with the client role and can then sign in at `/`.

Insurer accounts are intentionally created by an administrator so each one is assigned to the correct active insurer. In a PowerShell terminal with `DATABASE_URL` set, run:

```powershell
.\.venv\Scripts\python.exe -m backend.provision add-user insurer sarah "Sarah Johnson" --insurer "AXA Mansard"
```

Replace the username, display name, and insurer as needed. The command prompts for the password. Insurers are managed in the database and can be added by a broker super admin.

## Broker super admin and account management

The existing broker account must first be promoted once from the project terminal:

```powershell
$env:DATABASE_URL = 'postgresql://USERNAME:PASSWORD@localhost:5432/RiskAnalystBroker'
.\.venv\Scripts\python.exe -m backend.provision promote-super-admin YOUR_BROKER_USERNAME
```

Sign in to that account and use **Administration** in the sidebar to register broker administrators and insurer contacts, assign unassigned claims, manage insurance companies and policy categories, resend pending invitations, and activate or deactivate broker, insurer, and client accounts. Invitation emails include the account username and a single-use password setup link; passwords are never sent by email. Deactivating an account ends its active sessions but retains its claim history. An administrator can reactivate any inactive account; a reactivated account with password setup pending may need a new invitation.

In the ignored local `.env` file, set `RKA_SMTP_USERNAME` to your Gmail address, `RKA_SMTP_PASSWORD` to a Gmail App Password, `RKA_SMTP_FROM` to your sender address, and `RKA_PUBLIC_URL` to the URL invitation recipients can open. Emails use the Risk Analyst Broker display name, consistent branded layout, and the portal logo served from this public URL; recipients may need to allow remote images in their email client. The checked-in `.env.example` contains placeholders. For local testing, `http://127.0.0.1:8000` is permitted; non-local deployments must use HTTPS. Never paste an App Password into source control, chat, or a committed launch configuration. Restart the VS Code launch session after editing `.env`.

All three portals have a **Settings** page for changing username, name, email, or password. Account deactivation requires password confirmation, ends active sessions, and retains claim/audit history. Clients and insurers who deactivate their account must contact their broker; only an administrator can reactivate it. Broker account holders should contact a broker super admin. The final active broker super admin cannot deactivate their own account.

## Run from VS Code

The project includes a VS Code launch configuration in `.vscode/launch.json`. It uses the project `.venv`, reads `DATABASE_URL` and local email settings from `.env`, and opens the app in your browser.

1. Open this folder in VS Code and install the Microsoft Python extension if prompted.
2. Select `.venv` as the Python interpreter (`Ctrl+Shift+P` → **Python: Select Interpreter**).
3. If this is a fresh database, create it with your PostgreSQL provider first, then initialize the schema. The launch configuration reads `DATABASE_URL` and optional local email settings from `.env`:

   ```powershell
   $env:DATABASE_URL = 'postgresql://USERNAME:PASSWORD@localhost:5432/RiskAnalystBroker'
   .\.venv\Scripts\python.exe -m backend.provision init-db
   ```

4. Create an account (this prompts you to enter and confirm a password):

   ```powershell
   .\.venv\Scripts\python.exe -m backend.provision add-user broker myname "My Name"
   ```

   Use `client` or `insurer` instead of `broker` if appropriate. Insurer accounts also require `--insurer` followed by an insurer listed in the app.
5. Open **Run and Debug** and start **Risk Analyst Broker** (or press **F5**). Visit `http://127.0.0.1:8000/` if the browser does not open.

The included launch configuration uses loopback HTTP for local development. Set `DATABASE_URL` in `.env` or your shell; do not use `RKA_INSECURE_HTTP=1` for a public deployment.

## Run from Visual Studio

Open the project folder in Microsoft Visual Studio with the Python development workload. In Solution Explorer, right-click `backend/app.py` and select **Set as Startup Item**. Select the Python environment where you installed `requirements.txt`. Set `DATABASE_URL` to your PostgreSQL connection URL and `RKA_INSECURE_HTTP` to `1` for loopback HTTP. Press **Ctrl+F5** to start the server and open `http://127.0.0.1:8000/`. Stop any previous instance listening on port 8000 before starting another.

For an HTTPS installation, leave `RKA_INSECURE_HTTP` unset, use the PostgreSQL provider's TLS-enabled connection URL, apply login rate limits at the reverse proxy, and use a database principal with only the permissions needed by the app. Run schema setup with a principal authorized to create tables.

## Database and existing data

`backend/schema.sql` creates the PostgreSQL account, session, claim, file, invitation, insurer-directory, policy-category, and notification tables, and seeds the original insurer and category choices if missing. It is safe to apply repeatedly and does not delete records. Run `.\.venv\Scripts\python.exe -m backend.provision init-db` with `DATABASE_URL` set after creating the PostgreSQL database.

Switching database engines does not copy records from the old SQL Server database. The old database remains unchanged, but accounts, claims, uploaded files, and notifications must be migrated or recreated before users can continue with their existing records. Do not point the running app at a blank PostgreSQL database until you have a verified data-transfer plan.

## Deploying to Vercel

The project includes a Vercel FastAPI entrypoint and weekday Cron configuration. Connect a PostgreSQL provider, set `DATABASE_URL` in the Vercel project environment variables to its TLS-enabled pooled connection URL, and set a random `CRON_SECRET`; then deploy the repository. Vercel sends this secret as a bearer token to the protected deadline-reminder route at 08:00 UTC (09:00 Lagos time). Set the SMTP variables and `RKA_PUBLIC_URL` to the HTTPS deployment URL if account invitations and email notifications are needed. Leave `RKA_INSECURE_HTTP` unset. Initialize the database once with `python -m backend.provision init-db` using the same `DATABASE_URL` before opening the app. On always-on hosts, the in-process reminder scheduler continues to run unless `RKA_DISABLE_DEADLINE_REMINDERS=1` is set.

## Verification

```powershell
node tests/verify.cjs
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
```

To also run the PostgreSQL integration test, set `RKA_TEST_DATABASE_URL` to an isolated, disposable PostgreSQL database before running the Python tests. The test creates uniquely named accounts and leaves the test records in that database.
