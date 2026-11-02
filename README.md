# Quiz platform

The app is a static React/Vite site hosted on Netlify. Firebase Authentication
and Cloud Firestore provide sign-in and persistence directly from the browser.
There is no Express backend, Cloud Run service, service-account key, or
`VITE_API_BASE_URL`.

## Local development

```sh
npm install
npm run dev
```

The Firebase web app configuration for project `quiz-8ffe0` is included in
the app. No local or Netlify environment variables are required.

## Firebase setup

In Firebase Console for project `quiz-8ffe0`:

1. In **Authentication → Sign-in method**, enable **Email/Password** and
   **Anonymous**. Admins sign in with email/password; candidates are silently
   assigned anonymous Firebase identities so their attempts can be isolated.
2. In **Authentication → Settings → Authorized domains**, add
   `quazeez.netlify.app` (and any custom domain).
3. In **Firestore Database**, create the database if it does not exist.
4. Deploy the Firestore rules and indexes from this project:

   ```sh
   npm run deploy:firestore
   ```

5. In **Authentication → Users**, create the administrator account and verify
   its email.
6. Copy that user's UID. In **Firestore Database → Data**, create a collection
   named `admins`; add a document whose document ID is the exact UID and whose
   field is `role` with string value `admin`.

   Only a project administrator should create this document. Firestore rules
   deny client writes to `admins`, so signing up in Firebase does not grant
   admin privileges. The UI sign-in is available at `/admin`; `/admin/setup`
   shows these provisioning steps.

Quiz public content is kept separate from answer keys: published quiz records
omit correct answers, and `quizKeys` is only readable by the configured admin.
Candidates can read/write only their own attempt records and activity events.
Admin records are manually provisioned in Firestore Console because a
browser-only Firebase app has no trusted server to securely choose its first
administrator.

On the first admin dashboard load, legacy quiz documents are migrated so
correct answers are moved into admin-only `quizKeys` documents before their
published quiz content becomes available to candidates. Have the admin open
the dashboard once after deploying the new Firestore rules and before sharing
existing quiz links.

## Publish on Netlify

Connect this repository to Netlify. Use build command `npm run build` and
publish directory `dist` (configured in `netlify.toml`). Set these Firebase
web-app configuration values in the Netlify site environment:
`VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`,
`VITE_FIREBASE_PROJECT_ID`, and `VITE_FIREBASE_APP_ID`. Find them in Firebase
Console → Project settings → General → Your apps → Web app. No backend URL,
service-account credentials, or billing-enabled Google Cloud service is
required.

`netlify.toml` excludes only `VITE_FIREBASE_API_KEY` and
`VITE_FIREBASE_APP_ID` from Netlify's secrets scan because they are public
browser configuration; secret scanning remains enabled. Remove obsolete
backend variables such as `GOOGLE_APPLICATION_CREDENTIALS`,
`FIREBASE_PROJECT_ID`, `ADMIN_SETUP_KEY`, and `VITE_API_BASE_URL` from Netlify
settings. Never put a Firebase service-account JSON or private key in Netlify.

## Important limits of the no-server setup

The browser-only design can use Firebase's no-cost Spark plan, subject to
Firebase quota limits. It does not provide trusted server execution:

- The countdown and automatic submission run in the candidate's browser. A
  disconnected attempt is finalized when that browser reconnects; time,
  device-clock, and submission state cannot be enforced while the browser is
  offline or tampered with.
- Candidate answers are saved to Firestore, but final scoring is calculated
  in the admin browser when results are reviewed or released. It is not
  server-validated.
- Anonymous Firebase identities protect attempts between ordinary browsers,
  but they are not proof of a participant's real-world identity. Email is
  collected for reporting and is not independently verified.

These are platform limitations, not evidence that a candidate cheated. For
trusted deadline enforcement or tamper-resistant scoring, a backend would be
required.
