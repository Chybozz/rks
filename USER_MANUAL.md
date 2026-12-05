# Risk Analyst Broker — User Manual

This guide explains how to use the Risk Analyst Broker portal. It is written for clients, brokers, insurers, and broker administrators.

For detailed installation, database, and developer instructions, see the [README](./README.md).

## 1. What the portal does

The portal keeps claim information, supporting documents, messages, decisions, and payment evidence together. It helps the client, their broker, and the insurer follow the same claim through its stages.

The portal records and organizes claim activity. It does not decide whether a policy covers a loss, assess a claim, or make a payment. Those decisions and payment processing take place outside the app.

## 2. Sign in and choose your role

1. Open the portal address provided by your organization.
2. Sign in with your username and password. Everyone signs in from the same page; the portal opens the workspace for your account.
3. If you are a client without an account, choose **Create a client account** on the sign-in page and follow the instructions.
4. If you are a broker or insurer, your administrator must create your account or invite you.

There are no shared demo passwords. If you do not have an account or cannot sign in, contact your broker or portal administrator.

## 3. What each role can do

| Role | Main responsibilities |
| --- | --- |
| **Client** | Create or follow their own claims, provide documents, discuss the claim with their broker, review a settlement, sign a discharge voucher, and confirm payment. |
| **Broker** | Work on claims assigned to them, verify policy information, collect documents, review the claim report, coordinate with the insurer, and guide the client through settlement. |
| **Insurer** | Review claims sent to their insurer account, make and record settlement decisions, provide the discharge voucher, and upload payment evidence. |
| **Broker super admin** | Manage accounts and directories, reactivate accounts, and assign unassigned claims. This is a special broker administrator account. |

Users only see claims their role and account are allowed to access. A broker must own or be assigned a claim before working on it.

## 4. Creating and following a claim

### Create a claim

Clients and brokers can start a claim from the **New claim** button. Insurers cannot create claims.

1. Enter the policy number, insurer, estimated loss, asset details, and a clear description of what happened.
2. Check the information before submitting.
3. Open the claim from the claims list to see its current stage, messages, activity, and documents.

When a broker creates a claim for a client, the broker must confirm that the client authorized them to manage it. For a client-created claim, the assigned broker can record the client's authorization before taking actions on the client's behalf.

### Claim stages

The timeline shows where the claim is in the process:

1. **Policy verification** — The broker checks the policy details.
2. **Awaiting documents** — The client or authorized broker provides the requested supporting documents.
3. **AI review** — The broker reviews and approves the report. AI review is optional; the broker can review it manually.
4. **With insurer** — The approved report is available to the insurer.
5. **Settlement review** — The insurer's settlement proposal is reviewed. Both the client and broker must agree before the insurer issues a discharge voucher.
6. **Awaiting signature** — The client signs the voucher, or an authorized broker signs as the client's representative.
7. **EDV submitted** — The signed voucher has been sent to the insurer.
8. **Payment confirmation** — The insurer records payment and uploads evidence of payment (EOP). The broker forwards the evidence, then the client confirms receipt. An authorized broker may confirm for the client.
9. **Completed** — After payment is confirmed, the broker can mark the claim complete.

The current stage is highlighted while it is in progress. It does not receive a completion checkmark until that stage is done. Earlier stages are marked as complete.

The claim overview displays the approved report wording when the broker has approved it. The original report remains available in the claim record.

## 5. Working on a claim for a client

A client may ask their broker to manage the claim from start to finish. The broker must record the client's authorization first. When acting for the client:

- The broker uses their own account; they do not sign in as the client.
- The portal records who took each action.
- If the broker signs a voucher, the signature is recorded as the broker's authorized representative signature.
- The client can still complete steps personally.

## 6. Documents and conversations

### Supporting documents

- Open the claim and use **Supporting documents** to add files.
- The upload limit is 15 MB per file.
- Open or download available files from the claim or the **Documents** area.
- To attach an existing file to a conversation, select it from the message composer. Upload it to Supporting documents first if it is not already there.

### Private claim conversations

The conversation channels are kept separate:

- Clients can message their broker.
- Insurers can message the broker.
- Brokers can communicate in both channels.
- Clients and insurers cannot message each other directly.

Messages sent by clients are not shown to insurers, and broker–insurer messages are not shown to clients. Use the claim's **Message / follow up** button to open its conversation.

Text and voice messages remain in the portal. Email notifications are sent for messages that include an attached supporting document, when email delivery is configured. Voice recording requires microphone permission and a secure page (HTTPS or localhost); recordings can be up to two minutes.

## 7. AI and manual report review

AI review is an optional tool for brokers. Brokers can choose **Review with AI** or **Review manually**.

- AI suggestions are drafts, not decisions. The broker must check them against the policy and evidence.
- The AI does not determine coverage, liability, or settlement eligibility.
- In the default `free_test` mode, only synthetic test claims may be sent for AI review. Do not use this mode with real, personal, confidential, or sensitive claim information.
- Paid mode still sends claim information to Google Gemini. Use it for real claims only after the organization has reviewed Google's current terms and configured billing and data handling appropriately.
- If AI is unavailable, the broker can continue with manual review.

The AI key and mode are configured on the server, not in the browser. Administrators can find the technical configuration in the [README](./README.md#gemini-ai-review-configuration).

## 8. Profile, appearance, and account access

### Change your profile or password

Open **Settings** to update your username, name, email, or password. Enter your current password to save changes. A new password must be at least 12 characters.

### Change light or dark mode

Use the **Dark mode** / **Light mode** control in the portal. Your choice is saved in that browser.

### Deactivate or reactivate an account

Deactivating an account prevents sign-in and ends active sessions, but claim history is retained.

- Clients and insurers who deactivate their account must contact their broker. Only an administrator can reactivate it.
- Brokers should contact a broker super admin.
- A broker super admin can activate an inactive account again from **Administration**.

## 9. Broker super admin tasks

The **Administration** page is available only to broker super admins. It can be used to:

- Invite broker administrators and insurer contacts.
- Add or activate insurance companies and policy categories.
- Assign unassigned claims to an active broker.
- View managed accounts and activate or deactivate them.
- Resend an invitation if an account has not completed setup.

Invitation emails identify the Risk Analyst Broker team, include the account username, and provide a single-use password setup link that expires after 24 hours. Never share a password by email. An administrator can resend an invitation from the account list.

## 10. Run the app locally (Windows)

For a first-time setup, follow the prerequisites and full instructions in the [README](./README.md#local-setup). You need Python and a PostgreSQL database.

After the database is configured and the project dependencies are installed, open PowerShell in the project folder and run:

```powershell
.\.venv\Scripts\python.exe -m uvicorn backend.app:app --host 127.0.0.1 --port 8000
```

Then open `http://127.0.0.1:8000/` in your browser. The app must be running while you use it. If you use VS Code, you can also start the **Risk Analyst Broker** profile from **Run and Debug** or press **F5**.

To create or initialize the database, create accounts, or promote a broker to super admin, use the commands in the README. Do not put database passwords, email passwords, or AI keys in source files or share them publicly.

## 11. Common problems

| Problem | What to try |
| --- | --- |
| The page says it cannot connect or shows an internal server error | Check that `DATABASE_URL` is set correctly and that the PostgreSQL database is reachable. Restart the app after changing environment variables. |
| A claim is missing | Confirm you are signed into the correct account. Brokers can only work on claims assigned to them or available for them to claim. |
| A broker cannot edit a claim | The broker may need to take ownership or be assigned the claim by a super admin. |
| You cannot sign in after deactivation | Contact your broker (client/insurer) or a broker super admin (broker). |
| No invitation or email arrived | Check the email address with your administrator. Email delivery must be configured by the person hosting the app. |
| AI review fails or is unavailable | Check the server's Gemini configuration and usage limits, or continue with **Review manually**. |
| Voice recording does not start | Allow microphone access and use HTTPS or `localhost`. |

For development, database, deployment, and verification details, continue to the [project README](./README.md).
