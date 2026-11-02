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
`ADMIN_PASSWORD` is required; the server does not fall back to a source-code
password.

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

Admin sessions are process-local and are cleared when the server restarts.
Keep the server running for the expiry sweep, use HTTPS in production, and
restrict Firestore access to the server service account. Candidate results are
paginated; CSV export is available per quiz.
