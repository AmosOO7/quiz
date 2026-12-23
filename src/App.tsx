import { lazy, Suspense } from "react";
import "./App.css";

const AdminPage = lazy(() => import("./pages/AdminPage"));
const AdminSetupPage = lazy(() => import("./pages/AdminSetupPage"));
const CandidateTest = lazy(() => import("./pages/CandidateTest"));
const SharedResultPage = lazy(() => import("./pages/SharedResultPage"));

function App() {
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  const loading = <main className="schedule-status"><section><p>Loading assessment platform…</p></section></main>;
  if (path === "/admin") return <Suspense fallback={loading}><AdminPage /></Suspense>;
  if (path === "/admin/setup") return <Suspense fallback={loading}><AdminSetupPage /></Suspense>;

  const match = path.match(/^\/quiz\/([A-Za-z0-9_-]+)$/);
  if (match) return <Suspense fallback={loading}><CandidateTest quizId={match[1]} /></Suspense>;

  const resultMatch = path.match(/^\/result\/([A-Za-z0-9_-]+)$/);
  if (resultMatch) return <Suspense fallback={loading}><SharedResultPage shareId={resultMatch[1]} /></Suspense>;

  return (
    <main className="landing-shell">
      <section className="landing-card">
        <a className="brand-mark" href="/">ASSESSMENT PLATFORM</a>
        <p className="admin-kicker">QUIZ AND ASSESSMENT MANAGEMENT</p>
        <h1>Assessments, made clear.</h1>
        <p>Create a focused quiz experience, share a secure participant link, and review results from one workspace.</p>
        <a className="admin-primary landing-link" href="/admin">Open administrator dashboard</a>
      </section>
    </main>
  );
}

export default App;
