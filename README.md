# Quiz platform

This browser-based React/Vite app lets administrators create and manage quizzes,
then share participant links and review submitted results. Firebase
Authentication and Cloud Firestore provide sign-in and persistence. The
project is available under the MIT License; see [LICENSE](./LICENSE).

## Local development

```sh
npm install
npm run dev
```

Create a `.env.local` file in the project root with the Firebase web app
configuration from Firebase Console → Project settings → General → Your apps:

```dotenv
VITE_FIREBASE_API_KEY=your-web-api-key
VITE_FIREBASE_AUTH_DOMAIN=your-project.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=your-project-id
VITE_FIREBASE_APP_ID=your-web-app-id
```

These are public browser configuration values, not service-account
credentials. Do not commit the local environment file.

## Firebase setup

Before deploying, configure your Firebase project ID in `.firebaserc` and in
the `--project` option of the `deploy:firestore` script in `package.json`. The
script passes an explicit project ID, so updating `.firebaserc` alone is not
enough.

In Firebase Console for the project you configured:

1. In **Authentication → Sign-in method**, enable **Email/Password** and
   **Anonymous**. Admins sign in with email/password; candidates are silently
   assigned anonymous Firebase identities so their attempts can be isolated.
2. In **Authentication → Settings → Authorized domains**, add the Netlify
   subdomain assigned to your site and any custom domains you use.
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
Candidates keep answers and the timestamped activity log in browser storage
while taking the quiz. On submission, the candidate creates one Firestore
attempt document containing the answers, question snapshot, and activity log.
No in-progress attempt appears in the admin dashboard; there is no per-answer
or per-event Firestore write. Admin records are manually provisioned in
Firestore Console because the app has no trusted admin backend to securely
choose its first administrator.

On the first admin dashboard load, legacy quiz documents are migrated so
correct answers are moved into admin-only `quizKeys` documents before their
published quiz content becomes available to candidates. Have the admin open
the dashboard once after deploying the new Firestore rules and before sharing
existing quiz links.

Scheduled opening and closing times are also stored as Firestore timestamps
and checked against Firestore's server time in the security rules. Changing a
candidate laptop's clock does not open a scheduled quiz early. Deploy the
current Firestore rules after updating the app. For older scheduled quizzes,
unpublish, save the quiz again, and republish it so the server-checked schedule
timestamps are added.
Set **Submission window after deadline** in the quiz editor to allow late
delivery after the scheduled deadline (for example, 5 minutes). This is only a
server-time submission grace period: it does not extend the candidate's timer,
unlock answers, or allow starting a new attempt after the deadline. The app
automatically retries a failed submission while the grace window is open.
Firestore rules enforce the end of that window. If a submission arrives after
the grace period, the candidate sees that the test time has passed instead of
a permission error.
Deploy the latest rules with `npm run deploy:firestore`, then unpublish, save,
and republish an assessment after changing its submission window so its
server-side submission cutoff is updated. If a candidate sees that the window
is open but Firestore is rejecting the submission, an administrator must
complete these deployment and save steps before the grace period expires.
The quiz duration countdown is synchronized with a Netlify server-time
function and continues between syncs using a monotonic browser clock.

In the quiz editor, add sections for comprehension passages or topics such as
General Knowledge, Logic, or Law, then add questions directly to each section.
Each section can have an optional reading passage. Questions stay together
under their section, and the randomize setting shuffles questions within each
section without changing the section order. Candidates see both the overall
quiz question number and the question's number within its section.

The quiz editor also supports essay questions. Set a minimum word count for
each essay (250 words by default). Candidates see their live word count and
must meet the minimum to submit manually. Essays are flagged for administrator
grading; if the timer expires first, the work is still submitted for review.

The admin CSV export downloads every attempt for a quiz. It reads attempts in
pages, so there is no fixed 5,000-attempt export limit.

Administrators can create separate view-only and grading links from the
results table. Shared result pages show the candidate's name, responses, and
score, but not their email, activity log, or the quiz answer key. A grading
link allows its recipient to score only unanswered short-answer and essay
questions. After grading, use **Apply shared marks** in the administrator
results table to add those marks to the official attempt and CSV export.
These are bearer links: anyone who receives a link can use its permissions,
so share them privately. Deploy the current Firestore rules before using
shared links.

## Publish on Netlify

Netlify is the documented deployment target because the app uses a Netlify
Function to retrieve server time. The `vercel.json` rewrite only supports
client-side routes; it does not provide that function.

Connect this repository to Netlify. Use build command `npm run build` and
publish directory `dist` (configured in `netlify.toml`). Set these required
Firebase web-app configuration values in the Netlify site environment:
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
Firebase quota limits. With one final document per submitted participant, a
3,000-candidate sitting creates about 3,000 attempt writes rather than writes
for every answer and activity event. The client also reads the quiz and checks
for an existing attempt; security-rule lookups and admin reporting add reads.
This estimate is not a guarantee of total project usage or capacity. On Spark,
requests can fail after a quota is reached. Blaze includes no-cost quotas but
requires a billing account and can charge for usage above them.

The app does not provide trusted execution for attempt state:

- The countdown and automatic submission run in the candidate's browser. A
  draft and activity log exist only in that browser until final submission.
  Clearing site data, changing devices, or losing that local draft loses the
  unfinished attempt. A submission made while offline must be retried after
  reconnecting. Server time keeps the countdown independent of the laptop's
  wall clock, but the per-attempt duration and submission state cannot be
  enforced while offline or against a modified browser.
- Candidate answers are uploaded together at submission. Final scoring is
  calculated in the admin browser when results are reviewed or released; it is
  not server-validated.
- Anonymous Firebase identities protect attempts between ordinary browsers,
  but they are not proof of a participant's real-world identity. Email is
  collected for reporting and is not independently verified.

These are platform limitations, not evidence that a candidate cheated. For
trusted per-attempt deadline enforcement or tamper-resistant scoring, a backend
that stores attempt state and validates submissions would be required.
