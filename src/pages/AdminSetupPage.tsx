export default function AdminSetupPage() {
  return (
    <main className="admin-container">
      <section className="admin-card admin-login">
        <p className="admin-kicker">ADMIN ACCESS</p>
        <h1>Enable administrator access</h1>
        <p>Sign-in accounts are managed in Firebase Authentication. To grant one account administrator access:</p>
        <ol>
          <li>In Firebase Console, open Authentication → Users and copy the user's UID.</li>
          <li>Open Firestore Database and create the <code>admins</code> collection.</li>
          <li>Create a document whose ID is that exact UID, with a string field <code>role</code> set to <code>admin</code>.</li>
        </ol>
        <p>Firestore rules prevent users from granting admin access to themselves. Only a project administrator should create this document.</p>
        <a href="/admin">Back to sign in</a>
      </section>
    </main>
  );
}
