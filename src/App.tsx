import AdminPage from "./pages/AdminPage";
import CandidateTest from "./pages/CandidateTest";
import "./App.css";

function App() {
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  if (path === "/admin") return <AdminPage />;

  const match = path.match(/^\/quiz\/([A-Za-z0-9_-]+)$/);
  if (match) return <CandidateTest quizId={match[1]} />;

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
