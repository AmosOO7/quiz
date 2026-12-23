import { useEffect, useRef, useState } from "react";
import { onAuthStateChanged, sendEmailVerification, signInWithEmailAndPassword, signOut } from "firebase/auth";
import { apiFetch } from "../lib/api";
import { auth } from "../lib/firebase";

type QuestionType = "single" | "multiple" | "boolean" | "short" | "essay";
interface Option { id: string; text: string }
interface QuizSection { id: string; title: string; text: string }
interface Question {
  id: string; type: QuestionType; prompt: string; options: Option[];
  correctOptionIds: string[]; correctAnswer: string; points: number;
  minimumWords?: number;
  sectionId?: string;
}
interface Quiz {
  id: string; title: string; description: string; instructions: string;
  durationSeconds: number; questions: Question[]; sections?: QuizSection[]; status: string;
  participantCount?: number; completedCount?: number; settings: {
    randomizeQuestions: boolean; randomizeOptions: boolean;
    allowBackNavigation: boolean; releaseResults: boolean;
    allowMultipleAttempts: boolean; access: "public" | "restricted";
    approvedEmails: string[]; startAt: string | null; deadline: string | null;
    submissionGraceMinutes?: number;
    showQuestionNumbers: boolean;
  };
}
interface Result {
  id: string; candidateName: string; candidateEmail: string; status: string;
  completionStatus?: string;
  createdAt?: string;
  score?: number; possibleScore?: number; percentage?: number;
  submissionType?: string; startAt?: string; submittedAt?: string;
  answers?: Record<string, string | string[]>;
  sectionsSnapshot?: QuizSection[];
  gradedAnswers?: Record<string, { answer: string | string[]; correct?: boolean; points: number | null; status?: string }>;
  questionsSnapshot?: Array<{ id: string; prompt: string; type: QuestionType; points: number; minimumWords?: number; options: Option[]; correctOptionIds?: string[]; sectionId?: string }>;
  activityCounts?: Record<string, number>;
}

const blankQuestion = (type: QuestionType = "single", sectionId?: string): Question => ({
  id: crypto.randomUUID(), type, prompt: "", points: 1, ...(sectionId ? { sectionId } : {}),
  ...(type === "essay" ? { minimumWords: 250 } : {}),
  options: type === "short" || type === "essay" ? [] : type === "boolean"
    ? [{ id: crypto.randomUUID(), text: "True" }, { id: crypto.randomUUID(), text: "False" }]
    : [{ id: crypto.randomUUID(), text: "" }, { id: crypto.randomUUID(), text: "" }],
  correctOptionIds: [], correctAnswer: "",
});
const countWords = (value: unknown) =>
  String(value || "").trim().split(/\s+/u).filter(Boolean).length;
const questionCountLabel = (count: number) =>
  `${count} ${count === 1 ? "question" : "questions"}`;
const blankSection = (index: number): QuizSection => ({
  id: crypto.randomUUID(), title: `Section ${index + 1}`, text: "",
});
const localInput = (iso: string | null) => {
  if (!iso) return "";
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const inputISO = (value: string) => value ? new Date(value).toISOString() : null;
const isCompletedQuiz = (quiz: Quiz, now: number) =>
  quiz.status === "published" &&
  ((Boolean(quiz.settings.deadline) && Date.parse(quiz.settings.deadline!) <= now) ||
    (Boolean(quiz.participantCount) && quiz.completedCount === quiz.participantCount));

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || "Request failed. Please try again.");
  }
  if (response.status === 204) return undefined as T;
  return response.json();
}

export default function AdminPage() {
  const [now, setNow] = useState(0);
  const loginInProgress = useRef(false);
  const validatedAdminUid = useRef<string | null>(null);
  const [authenticated, setAuthenticated] = useState(false);
  const [authReady, setAuthReady] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [quizzes, setQuizzes] = useState<Quiz[]>([]);
  const [selected, setSelected] = useState<Quiz | null>(null);
  const [resultsFor, setResultsFor] = useState<string | null>(null);
  const [exportingQuizId, setExportingQuizId] = useState<string | null>(null);
  const [deletingAttemptsQuizId, setDeletingAttemptsQuizId] = useState<string | null>(null);
  const [results, setResults] = useState<Result[]>([]);
  const [shareLinks, setShareLinks] = useState<Record<string, {
    url: string;
    candidateName: string;
    mode: "view" | "grade";
  }>>({});
  const [selectedAttemptIds, setSelectedAttemptIds] = useState<string[]>([]);
  const [bulkAction, setBulkAction] = useState("");
  const [resultsPage, setResultsPage] = useState(1);
  const [resultsCursors, setResultsCursors] = useState<Array<string | null>>([null]);
  const [resultsTotal, setResultsTotal] = useState(0);
  const [resultsSearch, setResultsSearch] = useState("");
  const [resultsStatus, setResultsStatus] = useState("all");
  const [resultsSort, setResultsSort] = useState("date");
  const [detailFor, setDetailFor] = useState<string | null>(null);
  const [activityEvents, setActivityEvents] = useState<Record<string, Array<{ id: string; type: string; at: string }>>>({});
  const [manualGrades, setManualGrades] = useState<Record<string, Record<string, string>>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState(false);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const loadQuizzes = async () => {
    const data = await request<Quiz[]>("/api/admin/quizzes");
    setQuizzes(data);
  };
  useEffect(() => {
    return onAuthStateChanged(auth, (user) => {
      void (async () => {
        if (!user) {
          validatedAdminUid.current = null;
          setAuthenticated(false);
          setAuthReady(true);
          return;
        }
        if (loginInProgress.current || validatedAdminUid.current === user.uid) {
          setAuthReady(true);
          return;
        }
        try {
          await request<{ authenticated: boolean }>("/api/admin/session");
          setError("");
          validatedAdminUid.current = user.uid;
          setAuthenticated(true);
          await loadQuizzes();
        } catch (reason) {
          setAuthenticated(false);
          setError(reason instanceof Error ? reason.message : "Admin account could not be verified");
        } finally {
          setAuthReady(true);
        }
      })();
    }, (reason) => {
      setError(reason.message);
      setAuthReady(true);
    });
  }, []);

  const login = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy(true); setError("");
    loginInProgress.current = true;
    try {
      await auth.authStateReady();
      const credential = await signInWithEmailAndPassword(auth, email.trim(), password);
      if (!credential.user.emailVerified) {
        await sendEmailVerification(credential.user);
        await signOut(auth);
        throw new Error("Verify your admin email using the link we sent, then sign in again.");
      }
      await credential.user.getIdToken(true);
      await request<{ authenticated: boolean }>("/api/admin/session");
      await loadQuizzes();
      validatedAdminUid.current = credential.user.uid;
      setAuthenticated(true);
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Sign in failed");
    } finally {
      loginInProgress.current = false;
      setAuthReady(true);
      setBusy(false);
    }
  };

  const logout = async () => {
    setBusy(true);
    try {
      await signOut(auth);
      validatedAdminUid.current = null;
      setAuthenticated(false);
      setSelected(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Sign out failed");
    } finally {
      setBusy(false);
    }
  };

  const createQuiz = async () => {
    setBusy(true); setError("");
    try {
      const { quiz } = await request<{ quiz: Quiz }>("/api/admin/quizzes", {
        method: "POST",
        body: JSON.stringify({ title: "Untitled quiz", durationSeconds: 1800 }),
      });
      setSelected(quiz);
      setNotice("Draft created. Add questions, then save and publish.");
      await loadQuizzes();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Quiz could not be created"); }
    finally { setBusy(false); }
  };

  const saveQuiz = async (publish?: boolean) => {
    if (!selected) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const payload = {
        ...selected,
        settings: {
          ...selected.settings,
          approvedEmails: selected.settings.approvedEmails.map((email) => email.trim().toLowerCase()).filter(Boolean),
        },
      };
      await request(`/api/admin/quizzes/${selected.id}`, { method: "PUT", body: JSON.stringify(payload) });
      if (publish !== undefined) {
        await request(`/api/admin/quizzes/${selected.id}/publish`, {
          method: "POST", body: JSON.stringify({ publish }),
        });
        setNotice(publish ? "Quiz published. Share the participant link below." : "Quiz unpublished.");
      } else setNotice("Draft saved.");
      await loadQuizzes();
      if (publish) {
        setSelected(null);
        return;
      }
      const refreshed = await request<{ quiz: Quiz }>(`/api/admin/quizzes/${selected.id}`);
      setSelected(refreshed.quiz);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Quiz could not be saved"); }
    finally { setBusy(false); }
  };

  const duplicateQuiz = async (id: string) => {
    try {
      await request(`/api/admin/quizzes/${id}/duplicate`, { method: "POST" });
      await loadQuizzes();
      setNotice("Quiz duplicated as a draft.");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Duplicate failed"); }
  };
  const unpublishQuiz = async (id: string) => {
    try {
      await request(`/api/admin/quizzes/${id}/publish`, {
        method: "POST",
        body: JSON.stringify({ publish: false }),
      });
      await loadQuizzes();
      setNotice("Quiz unpublished.");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Quiz could not be unpublished"); }
  };
  const copyText = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setNotice(`${label} copied.`);
    } catch { setError("Clipboard access was denied. Select and copy the link manually."); }
  };
  const exportResults = async (quizId: string) => {
    if (exportingQuizId) return;
    setExportingQuizId(quizId);
    setError("");
    try {
      const response = await apiFetch(`/api/admin/quizzes/${quizId}/export.csv`);
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || "CSV export failed");
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `quiz-${quizId}-results.csv`;
      link.click();
      URL.revokeObjectURL(url);
      setNotice("All quiz attempts were exported.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "CSV export failed");
    } finally {
      setExportingQuizId(null);
    }
  };
  const deleteQuiz = async (id: string) => {
    if (!window.confirm("Delete this draft quiz? Completed participant attempts are preserved.")) return;
    try {
      await request(`/api/admin/quizzes/${id}`, { method: "DELETE" });
      if (selected?.id === id) setSelected(null);
      await loadQuizzes();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Delete failed"); }
  };
  const showResults = async (id: string) => {
    setError("");
    setShareLinks({});
    setSelectedAttemptIds([]);
    try {
      setResultsFor(id);
      setResultsSearch("");
      setResultsStatus("all");
      setResultsCursors([null]);
      await loadResults(id, null, 1);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Results could not be loaded"); }
  };
  const loadResults = async (id: string, cursor: string | null, page: number) => {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    const data = await request<{ attempts: Result[]; nextCursor: string | null; total: number }>(`/api/admin/quizzes/${id}/results${query}`);
    setResults(data.attempts);
    setSelectedAttemptIds([]);
    setResultsTotal(data.total);
    setResultsPage(page);
    setResultsCursors((previous) => {
      const next = previous.slice(0, page);
      next[page] = data.nextCursor;
      return next;
    });
  };
  const deleteAllAttempts = async (id: string) => {
    const quiz = quizzes.find((item) => item.id === id);
    const title = quiz?.title || "this quiz";
    if (!window.confirm(
      `Permanently delete all ${resultsTotal} stored attempts for "${title}", including answers and monitoring records? Candidates currently taking the quiz may still submit later.`,
    )) return;
    if (window.prompt(`Type DELETE to permanently remove these attempts for "${title}".`)?.trim().toUpperCase() !== "DELETE") return;

    setDeletingAttemptsQuizId(id);
    setError("");
    try {
      const result = await request<{ deletedAttempts: number }>(`/api/admin/quizzes/${id}/attempts`, { method: "DELETE" });
      setDetailFor(null);
      setActivityEvents({});
      setResults([]);
      setResultsTotal(0);
      setResultsCursors([null]);
      setResultsPage(1);
      await Promise.all([loadResults(id, null, 1), loadQuizzes()]);
      setNotice(`${result.deletedAttempts} stored attempt${result.deletedAttempts === 1 ? "" : "s"} deleted.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Attempts could not be deleted");
    } finally {
      setDeletingAttemptsQuizId(null);
    }
  };
  const visibleResults = results
    .filter((result) => resultsStatus === "all" || result.status === resultsStatus)
    .filter((result) => `${result.candidateName} ${result.candidateEmail}`.toLowerCase().includes(resultsSearch.toLowerCase()))
    .sort((a, b) => resultsSort === "score"
      ? (b.percentage ?? -1) - (a.percentage ?? -1)
      : String(b.startAt || b.createdAt || "").localeCompare(String(a.startAt || a.createdAt || "")));
  const selectedResults = results.filter((result) => selectedAttemptIds.includes(result.id));
  const submittedSelection = selectedResults.filter((result) => result.status === "submitted");
  const gradingSelection = submittedSelection.filter((result) => result.completionStatus === "awaiting_grading");
  const toggleVisibleSelection = () => {
    const visibleIds = visibleResults.map((result) => result.id);
    const allVisibleSelected = visibleIds.length > 0 &&
      visibleIds.every((id) => selectedAttemptIds.includes(id));
    setSelectedAttemptIds((current) => allVisibleSelected
      ? current.filter((id) => !visibleIds.includes(id))
      : [...new Set([...current, ...visibleIds])]);
  };
  const bulkCreateResultShares = async (mode: "view" | "grade") => {
    const targets = mode === "grade" ? gradingSelection : submittedSelection;
    if (!targets.length || bulkAction) return;
    setBulkAction(mode);
    setError("");
    setNotice("");
    const outcomes = await Promise.allSettled(targets.map(async (attempt) => {
      const { token } = await request<{ token: string }>(`/api/admin/attempts/${attempt.id}/share`, {
        method: "POST",
        body: JSON.stringify({ mode }),
      });
      return {
        id: attempt.id,
        url: `${window.location.origin}/result/${token}`,
        candidateName: attempt.candidateName || "Candidate",
        mode,
      };
    }));
    const links = outcomes.flatMap((outcome) => outcome.status === "fulfilled" ? [outcome.value] : []);
    let clipboardCopied = false;
    if (links.length) {
      setShareLinks((current) => ({
        ...current,
        ...Object.fromEntries(links.map(({ id, ...share }) => [`${id}:${mode}`, share])),
      }));
      try {
        await navigator.clipboard.writeText(
          links.map(({ candidateName, url }) => `${candidateName}: ${url}`).join("\n"),
        );
        clipboardCopied = true;
      } catch {
        setError("Links were created, but clipboard access was denied. Copy them from the links list below.");
      }
    }
    const failures = outcomes.length - links.length;
    setNotice(`${links.length} ${mode === "grade" ? "grading" : "view-only"} link${links.length === 1 ? "" : "s"} created${failures ? `; ${failures} failed` : ""}.${clipboardCopied ? " Links copied to clipboard." : ""}`);
    if (failures) {
      const reasons = outcomes
        .filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected")
        .map((outcome) => outcome.reason instanceof Error ? outcome.reason.message : "Request failed");
      setError(`Some links could not be created: ${[...new Set(reasons)].join("; ")}`);
    }
    setBulkAction("");
  };
  const bulkApplySharedGrades = async () => {
    if (!gradingSelection.length || bulkAction) return;
    setBulkAction("apply");
    setError("");
    setNotice("");
    const outcomes = await Promise.allSettled(gradingSelection.map((attempt) =>
      request<{ applied: number }>(`/api/admin/attempts/${attempt.id}/apply-shared-grades`, {
        method: "POST",
      }),
    ));
    const appliedCount = outcomes
      .filter((outcome): outcome is PromiseFulfilledResult<{ applied: number }> => outcome.status === "fulfilled")
      .reduce((total, outcome) => total + outcome.value.applied, 0);
    const failures = outcomes.length - outcomes.filter((outcome) => outcome.status === "fulfilled").length;
    if (resultsFor) {
      try {
        await loadResults(resultsFor, resultsCursors[resultsPage - 1] || null, resultsPage);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : "Results could not be refreshed");
      }
    }
    setNotice(`${appliedCount} shared mark${appliedCount === 1 ? "" : "s"} applied across selected results${failures ? `; ${failures} result${failures === 1 ? "" : "s"} had no applicable marks or failed` : ""}.`);
    if (failures) {
      const reasons = outcomes
        .filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected")
        .map((outcome) => outcome.reason instanceof Error ? outcome.reason.message : "Request failed");
      if (reasons.length) setError(`Some selected results could not be updated: ${[...new Set(reasons)].join("; ")}`);
    }
    setBulkAction("");
  };
  const showAttempt = async (attempt: Result) => {
    setDetailFor(detailFor === attempt.id ? null : attempt.id);
    if (activityEvents[attempt.id]) return;
    try {
      const events = await request<Array<{ id: string; type: string; at: string }>>(`/api/admin/attempts/${attempt.id}/events`);
      setActivityEvents((previous) => ({ ...previous, [attempt.id]: events }));
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Activity could not be loaded"); }
  };
  const gradeShortAnswers = async (attemptId: string) => {
    try {
      const rawGrades = manualGrades[attemptId] || {};
      await request(`/api/admin/attempts/${attemptId}/grade`, {
        method: "POST",
        body: JSON.stringify({ grades: Object.fromEntries(Object.entries(rawGrades).map(([id, points]) => [id, Number(points)])) }),
      });
      if (resultsFor) await showResults(resultsFor);
      setNotice("Manual grades saved.");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Grades could not be saved"); }
  };
  const releaseResults = async (quizId: string) => {
    if (!window.confirm("Release completed scores to participants for this quiz?")) return;
    try {
      const result = await request<{ released: number }>(`/api/admin/quizzes/${quizId}/release-results`, { method: "POST" });
      setNotice(`Scores released to ${result.released} submitted participant(s).`);
      await loadResults(quizId, resultsCursors[resultsPage - 1] || null, resultsPage);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Scores could not be released"); }
  };

  if (!authReady) return <main className="admin-container"><section className="admin-card admin-login"><p>Checking administrator session…</p></section></main>;
  if (!authenticated) return (
    <main className="admin-container"><section className="admin-card admin-login">
      <p className="admin-kicker">ASSESSMENT WORKSPACE</p><h1>Administrator sign in</h1>
      <p>Manage quizzes, candidates, and results in one place.</p>
      <form className="admin-form" onSubmit={(event) => void login(event)}>
        <label>Admin email<input type="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} required /></label>
        <label>Password<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label>
        {error && <p className="admin-error" role="alert">{error}</p>}
        <button className="admin-primary" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
      <a href="/admin/setup">How to enable admin access</a>
    </section></main>
  );

  if (selected) {
    const update = <K extends keyof Quiz>(key: K, value: Quiz[K]) => setSelected({ ...selected, [key]: value });
    const sections = selected.sections || [];
    const updateQuestion = (index: number, patch: Partial<Question>) => {
      const questions = [...selected.questions];
      questions[index] = { ...questions[index], ...patch };
      update("questions", questions);
    };
    const link = `${window.location.origin}/quiz/${selected.id}`;
    return (
      <main className="admin-container admin-wide"><section className="admin-card quiz-editor">
        <header className="admin-heading"><div><p className="admin-kicker">QUIZ BUILDER</p><h1>{selected.title}</h1></div><button className="admin-secondary" onClick={() => { setSelected(null); void loadQuizzes(); }}>Back to dashboard</button></header>
        {error && <p className="admin-error" role="alert">{error}</p>}{notice && <p className="admin-success">{notice}</p>}
        {exportingQuizId && <p className="admin-note" role="status">Preparing the full CSV export for this quiz. This may take a little while for large candidate lists.</p>}
        <div className="editor-grid">
          <label>Quiz title<input value={selected.title} onChange={(e) => update("title", e.target.value)} /></label>
          <label>Duration (minutes)<input type="number" min="1" value={selected.durationSeconds / 60} onChange={(e) => update("durationSeconds", Math.max(60, Number(e.target.value) * 60))} /></label>
          <label className="editor-span">Description<textarea rows={2} value={selected.description} onChange={(e) => update("description", e.target.value)} /></label>
          <label className="editor-span">Candidate instructions<textarea rows={3} value={selected.instructions} onChange={(e) => update("instructions", e.target.value)} /></label>
          <label>Opens at<input type="datetime-local" value={localInput(selected.settings.startAt)} onChange={(e) => update("settings", { ...selected.settings, startAt: inputISO(e.target.value) })} /></label>
          <label>Deadline<input type="datetime-local" value={localInput(selected.settings.deadline)} onChange={(e) => update("settings", { ...selected.settings, deadline: inputISO(e.target.value) })} /></label>
          <label>Submission window after deadline (minutes)<input type="number" min="0" max="1440" step="1" value={selected.settings.submissionGraceMinutes ?? 0} onChange={(e) => update("settings", { ...selected.settings, submissionGraceMinutes: Number(e.target.value) })} /><small>This does not extend the candidate timer. It only allows a delayed submission to reach the server after the deadline.</small></label>
          <label>Access<select value={selected.settings.access} onChange={(e) => update("settings", { ...selected.settings, access: e.target.value as "public" | "restricted" })}><option value="public">Anyone with link</option><option value="restricted">Approved emails only</option></select></label>
          <label className="editor-span">Approved emails (comma or newline separated)<textarea rows={2} value={selected.settings.approvedEmails.join(", ")} onChange={(e) => update("settings", { ...selected.settings, approvedEmails: e.target.value.split(/[,\n]/) })} /></label>
        </div>
        <div className="settings-list">
          {([
            ["randomizeQuestions", "Randomize question order within each section"],
            ["randomizeOptions", "Randomize answer options"],
            ["allowBackNavigation", "Allow revisiting previous questions"],
            ["showQuestionNumbers", "Show generated question numbering to candidates"],
            ["releaseResults", "Release scores after submission"],
            ["allowMultipleAttempts", "Allow multiple attempts"],
          ] as const).map(([key, label]) => (
            <label key={key}><input type="checkbox" checked={selected.settings[key]} onChange={(e) => update("settings", { ...selected.settings, [key]: e.target.checked })} />{label}</label>
          ))}
        </div>
        <section className="section-editor">
          <div className="section-title"><div><p className="admin-kicker">QUIZ SECTIONS</p><h2>Sections ({sections.length})</h2></div><button className="admin-secondary" onClick={() => update("sections", [...sections, blankSection(sections.length)])}>＋ Add section</button></div>
          <p className="admin-note">Use a section for a comprehension passage or a topic such as General Knowledge, Logic, or Law. Questions stay together in their section.</p>
          {sections.map((section, index) => (
            <article className="section-card" key={section.id}>
              <div className="question-top"><strong>{section.title || `Section ${index + 1}`}</strong><button className="text-button danger-text" onClick={() => {
                setSelected({
                  ...selected,
                  sections: sections.filter((item) => item.id !== section.id),
                  questions: selected.questions.map((question) => question.sectionId === section.id
                    ? { ...question, sectionId: undefined }
                    : question),
                });
              }}>Delete section</button></div>
              <label>Section title<input value={section.title} onChange={(event) => update("sections", sections.map((item) => item.id === section.id ? { ...item, title: event.target.value } : item))} placeholder="e.g. General Knowledge" /></label>
              <label>Reading passage (optional)<textarea rows={6} value={section.text} onChange={(event) => update("sections", sections.map((item) => item.id === section.id ? { ...item, text: event.target.value } : item))} placeholder="For a comprehension section, enter the passage here. Leave blank for a topic section." /></label>
              <button className="admin-secondary" onClick={() => update("questions", [...selected.questions, blankQuestion("single", section.id)])}>＋ Add multiple-choice question to this section</button>
            </article>
          ))}
        </section>
        <div className="section-title"><div><p className="admin-kicker">QUESTION BANK</p><h2>{questionCountLabel(selected.questions.length)}</h2></div><div><button className="admin-secondary" onClick={() => setPreview(!preview)}>{preview ? "Close preview" : "Preview quiz"}</button> <button className="admin-primary" onClick={() => update("questions", [...selected.questions, blankQuestion()])}>＋ Add question</button></div></div>
        {preview && <section className="candidate-preview"><p className="admin-kicker">CANDIDATE PREVIEW</p><h2>{selected.title}</h2><p>{selected.description}</p><p>{Math.ceil(selected.durationSeconds / 60)} minutes · {questionCountLabel(selected.questions.length)}</p>{sections.map((section) => {
          const sectionQuestions = selected.questions.filter((question) => question.sectionId === section.id);
          return <div key={section.id}><h3>{section.title}</h3>{section.text && <div className="comprehension-passage"><p>{section.text || "Reading passage will appear here."}</p></div>}{sectionQuestions.map((question, index) => <article className="candidate-question" key={question.id}><small>{selected.settings.showQuestionNumbers && `${section.title} · Question ${index + 1} of ${sectionQuestions.length} · `}{question.points} points</small><h3 className="question-prompt">{question.prompt || "Question text will appear here"}</h3>{question.type === "short" || question.type === "essay" ? <><textarea disabled placeholder={question.type === "essay" ? "Write your essay here" : "Candidate answer"} />{question.type === "essay" && <small>Minimum: {question.minimumWords || 250} words</small>}</> : question.options.map((option) => <label className="candidate-option" key={option.id}><input disabled type={question.type === "multiple" ? "checkbox" : "radio"} /><span>{option.text || "Answer option"}</span></label>)}</article>)}</div>;
        })}{selected.questions.filter((question) => !question.sectionId).map((question, index, looseQuestions) => <article className="candidate-question" key={question.id}><small>{selected.settings.showQuestionNumbers && `${looseQuestions.length === 1 ? "General question" : "General questions"} · Question ${index + 1} of ${looseQuestions.length} · `}{question.points} points</small><h3 className="question-prompt">{question.prompt || "Question text will appear here"}</h3>{question.type === "short" || question.type === "essay" ? <><textarea disabled placeholder={question.type === "essay" ? "Write your essay here" : "Candidate answer"} />{question.type === "essay" && <small>Minimum: {question.minimumWords || 250} words</small>}</> : question.options.map((option) => <label className="candidate-option" key={option.id}><input disabled type={question.type === "multiple" ? "checkbox" : "radio"} /><span>{option.text || "Answer option"}</span></label>)}</article>)}</section>}
        {selected.questions.map((question, index) => (
          <article className="question-editor" key={question.id}>
            <div className="question-top"><strong>Question {index + 1}{question.sectionId && ` · ${sections.find((item) => item.id === question.sectionId)?.title || "Section"}`}</strong><div><button className="text-button" disabled={index === 0} onClick={() => { const q = [...selected.questions]; [q[index - 1], q[index]] = [q[index], q[index - 1]]; update("questions", q); }}>Move up</button><button className="text-button" disabled={index === selected.questions.length - 1} onClick={() => { const q = [...selected.questions]; [q[index + 1], q[index]] = [q[index], q[index + 1]]; update("questions", q); }}>Move down</button><button className="text-button" onClick={() => update("questions", [...selected.questions.slice(0, index + 1), { ...question, id: crypto.randomUUID(), options: question.options.map((o) => ({ ...o, id: crypto.randomUUID() })) }, ...selected.questions.slice(index + 1)])}>Duplicate</button><button className="text-button danger-text" onClick={() => update("questions", selected.questions.filter((q) => q.id !== question.id))}>Delete</button></div></div>
            <label>Question text<textarea value={question.prompt} onChange={(e) => updateQuestion(index, { prompt: e.target.value })} rows={2} /></label>
            <div className="editor-grid"><label>Question type<select value={question.type} onChange={(e) => { const replacement = blankQuestion(e.target.value as QuestionType, question.sectionId); updateQuestion(index, { type: replacement.type, options: replacement.options, correctOptionIds: [], correctAnswer: "", minimumWords: replacement.minimumWords }); }}><option value="single">Multiple choice</option><option value="multiple">Multiple select</option><option value="boolean">True or false</option><option value="short">Short answer (manual grading)</option><option value="essay">Essay (manual grading)</option></select></label><label>Points<input type="number" min="0" value={question.points} onChange={(e) => updateQuestion(index, { points: Number(e.target.value) })} /></label><label className="editor-span">Section<select value={question.sectionId || ""} onChange={(e) => updateQuestion(index, { sectionId: e.target.value || undefined })}><option value="">No section</option>{sections.map((item) => <option value={item.id} key={item.id}>{item.title || "Untitled section"}</option>)}</select></label></div>
            {question.type === "essay" && <label>Minimum words<input type="number" min="1" max="100000" step="1" value={question.minimumWords ?? 250} onChange={(e) => updateQuestion(index, { minimumWords: Number(e.target.value) })} /><small>Candidates must meet this minimum to submit manually. Essays are graded manually.</small></label>}
            {question.type !== "short" && question.type !== "essay" && <div className="option-list"><strong>Answer options — mark correct answer(s)</strong>{question.options.map((option, optionIndex) => <div className="option-row" key={option.id}><input aria-label={`Correct option ${optionIndex + 1}`} type={question.type === "multiple" ? "checkbox" : "radio"} name={`correct-${question.id}`} checked={question.correctOptionIds.includes(option.id)} onChange={(e) => updateQuestion(index, { correctOptionIds: question.type === "multiple" ? (e.target.checked ? [...question.correctOptionIds, option.id] : question.correctOptionIds.filter((id) => id !== option.id)) : [option.id] })} /><input value={option.text} placeholder={`Option ${optionIndex + 1}`} onChange={(e) => updateQuestion(index, { options: question.options.map((o) => o.id === option.id ? { ...o, text: e.target.value } : o) })} /><button className="text-button danger-text" onClick={() => updateQuestion(index, { options: question.options.filter((o) => o.id !== option.id), correctOptionIds: question.correctOptionIds.filter((id) => id !== option.id) })}>Remove</button></div>)}{question.type !== "boolean" && <button className="text-button" onClick={() => updateQuestion(index, { options: [...question.options, { id: crypto.randomUUID(), text: "" }] })}>＋ Add option</button>}</div>}
            {question.type === "short" && <p className="admin-note">Responses to this question will be flagged for manual grading.</p>}
            {question.type === "essay" && <p className="admin-note">Essay responses will be flagged for manual grading. Candidates must write at least {question.minimumWords ?? 250} words.</p>}
          </article>
        ))}
        <footer className="editor-actions"><button className="admin-secondary" disabled={busy} onClick={() => void saveQuiz()}>Save draft</button><button className="admin-primary" disabled={busy} onClick={() => void saveQuiz(true)}>Publish quiz</button></footer>
        {selected.status === "published" && <div className="generated-link"><strong>Shareable participant link</strong><input readOnly value={link} /><button className="admin-secondary" onClick={() => void navigator.clipboard.writeText(link)}>Copy link</button></div>}
      </section></main>
    );
  }

  return (
    <main className="admin-container admin-wide"><section className="admin-card dashboard">
      <header className="admin-heading"><div><p className="admin-kicker">ASSESSMENT WORKSPACE</p><h1>Quiz dashboard</h1><p>Create, publish, and review assessments.</p></div><button className="admin-secondary" onClick={() => void logout()}>Sign out</button></header>
      {error && <p className="admin-error" role="alert">{error}</p>}{notice && <p className="admin-success">{notice}</p>}
      <div className="dashboard-stats"><div><span>Total quizzes</span><strong>{quizzes.length}</strong></div><div><span>Published</span><strong>{quizzes.filter((q) => q.status === "published" && !isCompletedQuiz(q, now)).length}</strong></div><div><span>Completed</span><strong>{quizzes.filter((q) => isCompletedQuiz(q, now)).length}</strong></div><div><span>Candidate attempts</span><strong>{quizzes.reduce((sum, quiz) => sum + (quiz.participantCount || 0), 0)}</strong></div></div>
      <div className="section-title"><div><h2>Your quizzes</h2><p>Draft, published, and completed assessments</p></div><button className="admin-primary" onClick={() => void createQuiz()} disabled={busy}>＋ Create quiz</button></div>
      {quizzes.length === 0 ? <div className="empty-state"><h3>Your quiz library starts here</h3><p>Create your first assessment and add questions without changing code.</p><button className="admin-primary" onClick={() => void createQuiz()}>Create your first quiz</button></div> : <div className="quiz-list">{quizzes.map((quiz) => <article className="quiz-card" key={quiz.id}><div className="quiz-card-main"><span className={`status-pill status-${quiz.status}`}>{quiz.status}</span><h3>{quiz.title}</h3><p>{quiz.description || "No description yet"}</p><small>{questionCountLabel(quiz.questions.length)} · {Math.round(quiz.durationSeconds / 60)} min · {quiz.participantCount || 0} attempts</small></div>                                    <div className="quiz-card-actions">{quiz.status !== "published" && <button className="admin-secondary" onClick={() => setSelected(quiz)}>Edit</button>}{quiz.status === "published" && <span className={`status-pill ${isCompletedQuiz(quiz, now) ? "status-draft" : "status-published"}`}>{isCompletedQuiz(quiz, now) ? "completed" : "published"}</span>}{quiz.status === "published" && <button className="admin-secondary" onClick={() => void unpublishQuiz(quiz.id)}>Unpublish</button>}{quiz.status === "published" && <button className="admin-secondary" onClick={() => void copyText(`${window.location.origin}/quiz/${quiz.id}`, "Participant link")}>Copy participant link</button>}<button className="admin-secondary" onClick={() => void duplicateQuiz(quiz.id)}>Duplicate</button><button className="admin-secondary" onClick={() => void showResults(quiz.id)}>Results</button>{quiz.status !== "published" && <button className="text-button danger-text" onClick={() => void deleteQuiz(quiz.id)}>Delete</button>}</div></article>)}</div>}
      {resultsFor && <section className="results-panel">
        <div className="section-title">
          <h2>Participant results · {resultsTotal}</h2>
          <div className="result-actions">
            <button className="admin-secondary" onClick={() => void releaseResults(resultsFor)}>Release scores</button>
            <button className="admin-secondary" onClick={() => void exportResults(resultsFor)}>Export CSV</button>
            <button className="text-button danger-text" disabled={resultsTotal === 0 || deletingAttemptsQuizId === resultsFor} onClick={() => void deleteAllAttempts(resultsFor)}>{deletingAttemptsQuizId === resultsFor ? "Deleting…" : "Delete all attempts"}</button>
            <button className="text-button" onClick={() => setResultsFor(null)}>Close</button>
          </div>
        </div>
        <div className="result-filters">
          <input placeholder="Filter this page by name or email" value={resultsSearch} onChange={(e) => setResultsSearch(e.target.value)} />
          <select value={resultsStatus} onChange={(e) => setResultsStatus(e.target.value)}><option value="all">All statuses</option><option value="in_progress">In progress</option><option value="submitted">Submitted</option></select>
          <select value={resultsSort} onChange={(e) => setResultsSort(e.target.value)}><option value="date">Newest first</option><option value="score">Highest score first</option></select>
          <button className="admin-secondary" disabled={resultsPage <= 1} onClick={() => void loadResults(resultsFor, resultsCursors[resultsPage - 2] || null, resultsPage - 1)}>Previous</button>
          <span>Page {resultsPage} of {Math.max(1, Math.ceil(resultsTotal / 50))}</span>
          <button className="admin-secondary" disabled={!resultsCursors[resultsPage]} onClick={() => void loadResults(resultsFor, resultsCursors[resultsPage] || null, resultsPage + 1)}>Next</button>
        </div>
        <div className="bulk-result-actions">
          <label className="bulk-select-all">
            <input
              type="checkbox"
              checked={visibleResults.length > 0 && visibleResults.every((result) => selectedAttemptIds.includes(result.id))}
              onChange={toggleVisibleSelection}
            />
            Select all visible
          </label>
          <span>{selectedResults.length} selected</span>
          <button className="admin-secondary" disabled={!submittedSelection.length || Boolean(bulkAction)} onClick={() => void bulkCreateResultShares("view")}>
            {bulkAction === "view" ? "Creating links…" : `Create view-only links (${submittedSelection.length})`}
          </button>
          <button className="admin-secondary" disabled={!gradingSelection.length || Boolean(bulkAction)} onClick={() => void bulkCreateResultShares("grade")}>
            {bulkAction === "grade" ? "Creating links…" : `Create grading links (${gradingSelection.length})`}
          </button>
          <button className="admin-primary" disabled={!gradingSelection.length || Boolean(bulkAction)} onClick={() => void bulkApplySharedGrades()}>
            {bulkAction === "apply" ? "Applying marks…" : `Apply shared marks (${gradingSelection.length})`}
          </button>
        </div>
        {results.length ? <div className="results-table-wrap"><table>
          <thead><tr><th>Select</th><th>Candidate</th><th>Status</th><th>Score</th><th>Started</th><th>Submitted</th><th>Submission</th><th>Review</th></tr></thead>
          <tbody>{visibleResults.map((result) => <tr key={result.id}>
            <td><input
              type="checkbox"
              aria-label={`Select ${result.candidateName}'s result`}
              checked={selectedAttemptIds.includes(result.id)}
              onChange={(event) => setSelectedAttemptIds((current) => event.target.checked
                ? [...new Set([...current, result.id])]
                : current.filter((id) => id !== result.id))}
            /></td>
            <td>{result.candidateName}<small>{result.candidateEmail}</small></td>
            <td>{result.completionStatus || result.status}</td>
            <td>{result.score ?? "Needs grading"}{result.percentage !== undefined ? ` (${result.percentage}%)` : ""}</td>
            <td>{result.startAt ? new Date(result.startAt).toLocaleString() : "—"}</td>
            <td>{result.submittedAt ? new Date(result.submittedAt).toLocaleString() : "—"}</td>
            <td>{result.submissionType === "automatic" ? "Auto (time expired)" : result.submissionType || "—"}</td>
            <td><button className="text-button" onClick={() => void showAttempt(result)}>Review answers & activity</button></td>
          </tr>)}</tbody>
        </table>
        {Object.keys(shareLinks).length > 0 && <section className="created-share-links">
          <h3>Created share links</h3>
          {Object.entries(shareLinks).map(([key, share]) => {
            return <p key={key}><strong>{share.candidateName} · {share.mode === "grade" ? "Grading" : "View-only"}</strong> <a href={share.url} target="_blank" rel="noreferrer">{share.url}</a></p>;
          })}
        </section>}
        {results.filter((result) => result.id === detailFor).map((result) => (
          <article className="attempt-review" key={result.id}>
            <div className="section-title">
              <h3>{result.candidateName} · {result.candidateEmail}</h3>
              <span>{result.activityCounts ? Object.entries(result.activityCounts).map(([type, count]) => `${type.replaceAll("_", " ")} ${count}`).join(" · ") : ""}</span>
            </div>
            <h4>Answers</h4>
            {result.questionsSnapshot?.map((question, index, allQuestions) => {
              const grade = result.gradedAnswers?.[question.id];
              const section = result.sectionsSnapshot?.find((item) => item.id === question.sectionId);
              const sectionQuestions = allQuestions.filter((item) => item.sectionId === question.sectionId);
              const sectionIndex = sectionQuestions.findIndex((item) => item.id === question.id);
              const answer = grade?.answer;
              const displayAnswer = Array.isArray(answer)
                ? answer.map((id) => question.options.find((option) => option.id === id)?.text || id).join(", ")
                : question.type === "short" || question.type === "essay"
                  ? answer || "No answer"
                  : question.options.find((option) => option.id === answer)?.text || answer || "No answer";
              const correctAnswer = question.options.filter((option) => question.correctOptionIds?.includes(option.id)).map((option) => option.text).join(", ");
              return (
                <div className="review-answer" key={question.id}>
                  <small>{section ? `${section.title} · Question ${sectionIndex + 1} of ${sectionQuestions.length}` : `General questions · Question ${sectionIndex + 1}`} · Overall question {index + 1}</small>
                  <strong className="question-prompt">{question.prompt} ({question.points} pts)</strong>
                  {question.type === "essay" && <small>{countWords(answer)} words · minimum {question.minimumWords ?? 250}</small>}
                  <p className={question.type === "essay" ? "essay-response" : undefined}>Answer: {displayAnswer}</p>
                  {question.type !== "short" && question.type !== "essay" && <p>Correct answer: {correctAnswer}</p>}
                  {grade?.status === "needs_manual_grading" && <label>Manual points (max {question.points})<input type="number" min="0" max={question.points} value={manualGrades[result.id]?.[question.id] || ""} onChange={(e) => setManualGrades((previous) => ({ ...previous, [result.id]: { ...previous[result.id], [question.id]: e.target.value } }))} /></label>}
                  <small>{grade?.status === "needs_manual_grading" ? "Needs manual grading" : `${grade?.points ?? 0} / ${question.points} points${grade?.correct === undefined ? "" : grade.correct ? " · correct" : " · incorrect"}`}</small>
                </div>
              );
            })}
            <button className="admin-primary" onClick={() => void gradeShortAnswers(result.id)}>Save manual grades</button>
            <h4>Activity timeline</h4>
            <ol>{(activityEvents[result.id] || []).map((event) => <li key={event.id}>{event.type.replaceAll("_", " ")} · {new Date(event.at).toLocaleString()}</li>)}</ol>
          </article>
        ))}
      </div> : <p>No candidate attempts yet.</p>}</section>}
    </section></main>
  );
}
