# Quiz Platform

The app now provides a Firestore-backed quiz builder, participant quiz flow,
server-scored attempts, activity records, admin results, and CSV export. Quiz
answers are no longer embedded Google Forms.

## Firebase setup

Create a Cloud Firestore database in project `quiz-8ffe0`, then provide the
server's service-account credentials. Do not put a private key in the browser or
commit it to this repository.

Copy `.env.example` to `.env` and set your values there. `.env` is ignored by
Git. A local `.env` has already been configured with the credential path you
provided; replace its admin password before using the app beyond local
development.

For Google Cloud hosting, use the runtime's attached service account and
Application Default Credentials instead of a downloaded key. The server uses
Firebase Admin SDK credentials to write data. Firebase Authentication and
candidate/admin login records are not used; the admin password is held by the
server environment, and participant email/name are stored with their quiz
attempt.

Deploy the Firestore rules and indexes before using the app:

```sh
npm run deploy:firestore
```

The index definitions are in `firestore.indexes.json`, and client-side direct
Firestore access is denied by `firestore.rules`. This command runs the Firebase
CLI through `npx`, so a global Firebase CLI installation is not required. The
default Firebase project is `quiz-8ffe0` in `.firebaserc`.

## Run

```sh
npm install
npm start
```

The `server` script loads `.env` automatically with Node's env-file support.
Enable Email/Password sign-in in Firebase Authentication and create a verified
Firebase user for each administrator. Set `ADMIN_EMAILS` to a comma-separated
allowlist of those verified email addresses. Set the `VITE_FIREBASE_*` values
from the Firebase web app configuration; these are public client configuration,
not service-account credentials. If an admin signs in before verifying their
email, the admin page sends a verification email and asks them to sign in again
after verification. The Firebase Admin service account remains server-only.

Open `/admin` to sign in, create and edit draft quizzes, preview questions,
configure the quiz, publish it, copy its `/quiz/{id}` link, and review results.
Candidates open the share link, provide their name and email, and complete
their own independently saved attempt.

Answers autosave to Firestore. The server calculates objective scores, flags
short-answer items for manual grading, and enforces the end time independently
of the browser clock. A server-side sweep automatically finalizes expired
attempts; if the service is temporarily unavailable at the deadline, the
attempt is finalized on the next server request after it comes back.

Monitoring records browser-observable visibility, focus, full-screen,
refresh/navigation, and connectivity events as possible interruptions, not
proof of misconduct. Candidate instructions disclose these records before the
attempt begins.

Admin API requests use Firebase ID tokens, which the server verifies and
authorizes against `ADMIN_EMAILS`. Keep the server running for the expiry
sweep, use HTTPS in production, and restrict Firestore access to the server
service account. Candidate results are paginated; CSV export is available per
quiz.

## Deploy: Netlify frontend + Cloud Run API

The browser app is static on Netlify; the Express API runs on Cloud Run. The
Firebase Admin SDK credentials stay on Cloud Run. Never upload `.env` or the
service-account JSON to Netlify or commit either one.

### 1. Create the Cloud Run service identity

Choose a Cloud Run region (for example `europe-west1`) and create a runtime
service account:

```sh
gcloud iam service-accounts create quiz-platform-runtime \
  --project quiz-8ffe0
gcloud projects add-iam-policy-binding quiz-8ffe0 \
  --member="serviceAccount:quiz-platform-runtime@quiz-8ffe0.iam.gserviceaccount.com" \
  --role="roles/datastore.user"
```

Use the Cloud Run service identity for Firestore access; do not copy the local
service-account JSON to Cloud Run.

### 2. Create the Netlify site

Connect this repository to Netlify. Set the build command to `npm run build`
and publish directory to `dist` (already configured in `netlify.toml`). Add
the production Netlify origin, for example `https://your-site.netlify.app`, to
the Cloud Run `CORS_ORIGINS` setting in the next step. Set the
`VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`,
`VITE_FIREBASE_PROJECT_ID`, and `VITE_FIREBASE_APP_ID` build variables in
Netlify from the Firebase web app configuration. These browser configuration
values are public; never put the service-account JSON or its credentials in
Netlify.

### 3. Deploy the API to Cloud Run

From the project directory, deploy the included Dockerfile. Replace the region
and Netlify origin if needed:

```sh
gcloud run deploy quiz-platform \
  --source . \
  --project quiz-8ffe0 \
  --region europe-west1 \
  --allow-unauthenticated \
  --service-account quiz-platform-runtime@quiz-8ffe0.iam.gserviceaccount.com \
  --set-env-vars FIREBASE_PROJECT_ID=quiz-8ffe0,CORS_ORIGINS=https://your-site.netlify.app,ADMIN_EMAILS=admin@example.com \
  --min 1 \
  --no-cpu-throttling
```

The public service endpoint is intentional for participants; admin routes still
require a valid Firebase ID token from an email listed in `ADMIN_EMAILS`. The
minimum instance and always-allocated CPU keep the in-process deadline
finalizer running, and may incur ongoing Cloud Run charges. The server also
finalizes overdue attempts when they reconnect.

### 4. Connect Netlify to the API

Copy the Cloud Run service URL from the deployment output. In Netlify, set
`VITE_API_BASE_URL` to that URL. Also configure the Firebase web app values
listed above in Netlify's build environment.

```text
VITE_API_BASE_URL=https://your-cloud-run-service-url
```

Do not add a trailing slash. Trigger a new Netlify deploy after setting it.
If you use a custom Netlify domain, add its exact HTTPS origin to Cloud Run's
comma-separated `CORS_ORIGINS` and redeploy the service.

Admin sessions use short-lived bearer tokens instead of cross-site cookies, so
the separate Netlify and Cloud Run origins work without third-party cookies.
The frontend sends no Firebase Admin credentials; Firestore access remains
server-side through the Cloud Run service account.
