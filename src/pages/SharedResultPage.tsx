import { useEffect, useState } from "react";
import { apiFetch } from "../lib/api";

interface SharedQuestion {
  id: string;
  prompt: string;
  type: string;
  points: number;
  minimumWords?: number;
  sectionId: string;
  options: Array<{ id: string; text: string }>;
  answer: string | string[] | null;
  pointsAwarded: number | null;
  correct?: boolean;
  needsManualGrading: boolean;
}

interface SharedResult {
  id: string;
  mode: "view" | "grade";
  quizTitle: string;
  candidateName: string;
  submittedAt: string;
  sections: Array<{ id: string; title: string; text: string }>;
  questions: SharedQuestion[];
  gradeLimits: Record<string, number>;
  score: number;
  possibleScore: number;
  percentage: number;
  completionStatus: string;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(url, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || "The shared result could not be loaded.");
  }
  return response.json();
}

export default function SharedResultPage({ shareId }: { shareId: string }) {
  const [share, setShare] = useState<SharedResult | null>(null);
  const [grades, setGrades] = useState<Record<string, number>>({});
  const [gradeInputs, setGradeInputs] = useState<Record<string, string>>({});
  const [busyQuestion, setBusyQuestion] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let active = true;
    void request<{ share: SharedResult; grades: Record<string, number> }>(
      `/api/result-shares/${shareId}`,
    ).then((result) => {
      if (!active) return;
      setShare(result.share);
      setGrades(result.grades);
      setGradeInputs(Object.fromEntries(
        Object.entries(result.grades).map(([id, points]) => [id, String(points)]),
      ));
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : "The shared result could not be loaded.");
    }).finally(() => {
      if (active) setBusy(false);
    });
    return () => { active = false; };
  }, [shareId]);

  const saveGrade = async (questionId: string) => {
    const points = Number(gradeInputs[questionId]);
    setBusyQuestion(questionId);
    setError("");
    setNotice("");
    try {
      await request(`/api/result-shares/${shareId}/grades/${questionId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ points }),
      });
      setGrades((current) => ({ ...current, [questionId]: points }));
      setNotice("Mark saved.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The mark could not be saved.");
    } finally {
      setBusyQuestion("");
    }
  };

  if (busy) return <main className="schedule-status"><section><p>Loading shared result…</p></section></main>;
  if (error && !share) return (
    <main className="schedule-status"><section className="completion-card">
      <h1>Result unavailable</h1><p role="alert">{error}</p>
    </section></main>
  );
  if (!share) return null;

  const pendingQuestions = share.questions.filter((question) => question.needsManualGrading);
  const outstandingQuestions = pendingQuestions.filter((question) => grades[question.id] === undefined);
  const score = share.score + Object.values(grades).reduce((total, points) => total + points, 0);
  const percentage = share.possibleScore
    ? Math.round((score / share.possibleScore) * 10000) / 100
    : 0;
  const formatAnswer = (question: SharedQuestion) => {
    const answers = Array.isArray(question.answer)
      ? question.answer
      : question.answer === null ? [] : [question.answer];
    if (question.type === "short" || question.type === "essay")
      return String(question.answer || "No response");
    const labels = answers.map((answer) =>
      question.options.find((option) => option.id === answer)?.text || "No response",
    );
    return labels.join(", ") || "No response";
  };

  return (
    <main className="candidate-shell">
      <section className="candidate-card shared-result">
        <a className="brand-mark" href="/">ASSESSMENT PLATFORM</a>
        <p className="admin-kicker">{share.mode === "grade" ? "SHARED FOR GRADING" : "SHARED RESULT"}</p>
        <h1>{share.quizTitle}</h1>
        <p>Result for {share.candidateName}</p>
        {share.submittedAt && <p className="admin-note">Submitted {new Date(share.submittedAt).toLocaleString()}</p>}
        <div className="candidate-score">
          <strong>{percentage}%</strong>
          <span>{score} / {share.possibleScore} points</span>
          <span>{outstandingQuestions.length > 0 ? "Current score" : "Final score"}</span>
          {outstandingQuestions.length > 0 && <span>{outstandingQuestions.length} response(s) awaiting grading</span>}
        </div>
        {error && <p className="admin-error" role="alert">{error}</p>}
        {notice && <p className="admin-success" role="status">{notice}</p>}
        {share.questions.map((question, index) => {
          const section = share.sections.find((item) => item.id === question.sectionId);
          const selectedPoints = grades[question.id];
          return (
            <article className="candidate-question shared-question" key={question.id}>
              {section && <small>{section.title}</small>}
              {section?.text && <div className="comprehension-passage"><p>{section.text}</p></div>}
              <small>Question {index + 1} · {question.points} points</small>
              <h2 className="question-prompt">{question.prompt}</h2>
              <p className="shared-answer"><strong>Response</strong><span>{formatAnswer(question)}</span></p>
              {question.needsManualGrading
                ? <p className="admin-note">{selectedPoints === undefined ? "Awaiting manual grading" : `${selectedPoints} / ${question.points} points`}</p>
                : <p className="admin-note">
                  {question.correct === undefined
                    ? `${question.pointsAwarded ?? 0} / ${question.points} points`
                    : `${question.pointsAwarded ?? 0} / ${question.points} points · ${question.correct ? "correct" : "incorrect"}`}
                </p>}
              {share.mode === "grade" && question.needsManualGrading && (
                <div className="shared-grade-entry">
                  <label>
                    Award points (maximum {question.points})
                    <input
                      type="number"
                      min="0"
                      max={question.points}
                      step="any"
                      value={gradeInputs[question.id] ?? ""}
                      onChange={(event) => setGradeInputs((current) => ({
                        ...current,
                        [question.id]: event.target.value,
                      }))}
                    />
                  </label>
                  <button
                    className="admin-primary"
                    disabled={busyQuestion === question.id || gradeInputs[question.id] === undefined || gradeInputs[question.id] === ""}
                    onClick={() => void saveGrade(question.id)}
                  >
                    {busyQuestion === question.id ? "Saving…" : "Save mark"}
                  </button>
                </div>
              )}
            </article>
          );
        })}
        {share.mode === "grade" && pendingQuestions.length > 0 && outstandingQuestions.length === 0 && (
          <p className="admin-success">All manual responses have been scored. The administrator can now apply these marks to the official result.</p>
        )}
      </section>
    </main>
  );
}
