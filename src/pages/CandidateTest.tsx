import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch, getServerTime } from "../lib/api";

type QuestionType = "single" | "multiple" | "boolean" | "short" | "essay";
interface Option {
  id: string;
  text: string;
}
interface QuizSection {
  id: string;
  title: string;
  text: string;
}
interface Question {
  id: string;
  type: QuestionType;
  prompt: string;
  points: number;
  options: Option[];
  minimumWords?: number;
  sectionId?: string;
}
interface Quiz {
  id: string;
  title: string;
  description: string;
  instructions: string;
  durationSeconds: number;
  questions: Question[];
  sections?: QuizSection[];
  settings: {
    allowBackNavigation: boolean;
    releaseResults: boolean;
    allowMultipleAttempts: boolean;
    showQuestionNumbers: boolean;
  };
}
interface Attempt {
  id: string;
  status: string;
  startAt: string;
  endAt: string;
  submittedAt: string | null;
  submissionType: string | null;
  quizId?: string;
  candidateEmail?: string;
  candidateName?: string;
  score?: number;
  possibleScore?: number;
  percentage?: number;
  completionStatus?: string;
}
interface Props {
  quizId: string;
}

const request = async <T,>(url: string, init?: RequestInit): Promise<T> => {
  const response = await apiFetch(url, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || "Request failed");
  }
  return response.json();
};
const json = (body: object, token?: string): RequestInit => ({
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  },
  body: JSON.stringify(body),
});
const formatTime = (seconds: number) =>
  `${Math.floor(seconds / 60)
    .toString()
    .padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const countWords = (value: unknown) =>
  String(value || "")
    .trim()
    .split(/\s+/u)
    .filter(Boolean).length;
const questionCountLabel = (count: number) =>
  `${count} ${count === 1 ? "question" : "questions"}`;
const sessionKey = (quizId: string, email: string) =>
  `quiz-session:${quizId}:${email.toLowerCase()}`;
const answersKey = (attemptId: string) => `quiz-answers:${attemptId}`;
const eventsKey = (attemptId: string) => `quiz-events:${attemptId}`;
const stableToken = async (value: string) => {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
};

export default function CandidateTest({ quizId }: Props) {
  const [quiz, setQuiz] = useState<Quiz | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [sections, setSections] = useState<QuizSection[]>([]);
  const [answers, setAnswers] = useState<Record<string, string | string[]>>({});
  const [currentIndex, setCurrentIndex] = useState(0);
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [consent, setConsent] = useState(false);
  const [resumeToken, setResumeToken] = useState("");
  const [page, setPage] = useState<"instructions" | "test" | "done">(
    "instructions",
  );
  const [busy, setBusy] = useState(true);
  const [now, setNow] = useState(0);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const [fullscreenNotice, setFullscreenNotice] = useState(false);
  const [fullscreenActive, setFullscreenActive] = useState(false);
  const [saved, setSaved] = useState(true);
  const [confirmSubmit, setConfirmSubmit] = useState(false);
  const [essayWordWarning, setEssayWordWarning] = useState<Question[]>([]);
  const submitLock = useRef(false);
  const autoSubmitRetryAt = useRef(0);
  const saveTimer = useRef<number | null>(null);
  const saveQueue = useRef<Promise<void>>(Promise.resolve());
  const saveRevision = useRef(0);
  const serverClock = useRef<{ serverTime: number; performanceTime: number } | null>(null);
  const normalizedEmail = email.trim().toLowerCase();

  const syncServerTime = useCallback(async () => {
    const requestStartedAt = performance.now();
    const serverTime = await getServerTime();
    const responseReceivedAt = performance.now();
    const synchronizedTime = serverTime + (responseReceivedAt - requestStartedAt) / 2;
    serverClock.current = {
      serverTime: synchronizedTime,
      performanceTime: responseReceivedAt,
    };
    setNow(synchronizedTime);
    setWarning((current) =>
      current.startsWith("Server time sync failed.") ? "" : current,
    );
  }, []);

  const currentServerTime = useCallback(() => {
    const clock = serverClock.current;
    return clock
      ? clock.serverTime + performance.now() - clock.performanceTime
      : null;
  }, []);

  useEffect(() => {
    let active = true;
    request<{ quiz: Quiz }>(`/api/quizzes/${quizId}`)
      .then(({ quiz: value }) => {
        if (active) {
          setQuiz(value);
          setSections(value.sections || []);
        }
      })
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : "Quiz unavailable"),
      )
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [quizId]);

  const saveAnswers = useCallback(
    async (next: Record<string, string | string[]>) => {
      if (!attempt || !resumeToken || attempt.status !== "in_progress") return;
      const revision = ++saveRevision.current;
      localStorage.setItem(answersKey(attempt.id), JSON.stringify(next));
      setSaved(false);
      saveQueue.current = saveQueue.current
        .then(async () => {
          await request(`/api/attempts/${attempt.id}/answers`, {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${resumeToken}`,
            },
            body: JSON.stringify({ answers: next }),
          });
          if (revision === saveRevision.current) setSaved(true);
        })
        .catch(() => {
          setWarning(
            "Your answers are saved on this device and will be uploaded together when you submit.",
          );
        });
      await saveQueue.current;
    },
    [attempt, resumeToken],
  );

  const submit = useCallback(
    async (automatic: boolean) => {
      if (!attempt || !resumeToken || submitLock.current) return;
      if (automatic && Date.now() < autoSubmitRetryAt.current) return;
      if (!automatic) {
        const unmetEssays = questions.filter(
          (question) =>
            question.type === "essay" &&
            countWords(answers[question.id]) <
              Number(question.minimumWords || 0),
        );
        if (unmetEssays.length > 0) {
          setEssayWordWarning(unmetEssays);
          setConfirmSubmit(false);
          return;
        }
      }
      submitLock.current = true;
      setBusy(true);
      setError("");
      try {
        await saveQueue.current;
        const localAnswers = localStorage.getItem(answersKey(attempt.id));
        const latestAnswers = localAnswers
          ? (JSON.parse(localAnswers) as Record<string, string | string[]>)
          : answers;
        await request(`/api/attempts/${attempt.id}/answers`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${resumeToken}`,
          },
          body: JSON.stringify({ answers: latestAnswers }),
        }).catch(() => undefined);
        const { attempt: result } = await request<{ attempt: Attempt }>(
          `/api/attempts/${attempt.id}/submit`,
          json(
            {
              type: automatic ? "automatic" : "manual",
              answers: latestAnswers,
            },
            resumeToken,
          ),
        );
        setAttempt(result);
        setPage("done");
        localStorage.removeItem(answersKey(attempt.id));
        if (document.fullscreenElement)
          await document.exitFullscreen().catch(() => undefined);
      } catch (reason) {
        if (automatic) autoSubmitRetryAt.current = Date.now() + 5000;
        submitLock.current = false;
        setError(
          reason instanceof Error
            ? reason.message
            : "Submission failed. Reconnect and try again.",
        );
      } finally {
        setBusy(false);
      }
    },
    [attempt, resumeToken, answers, questions],
  );

  useEffect(() => {
    if (!attempt || page !== "test" || attempt.status !== "in_progress") return;
    const tick = () => {
      const current = currentServerTime();
      if (current === null) {
        void syncServerTime().catch((reason: unknown) =>
          setError(reason instanceof Error ? reason.message : "Unable to verify server time."),
        );
        return;
      }
      setNow(current);
      if (
        current >= Date.parse(attempt.endAt) &&
        current >= autoSubmitRetryAt.current
      )
        void submit(true);
    };
    tick();
    const timer = window.setInterval(tick, 500);
    const syncTimer = window.setInterval(() => {
      void syncServerTime().catch(() =>
        setWarning("Server time sync failed. The countdown is continuing from the last verified server time."),
      );
    }, 30_000);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(syncTimer);
    };
  }, [attempt, page, submit, currentServerTime, syncServerTime]);

  useEffect(() => {
    if (!attempt || page !== "test" || !resumeToken) return;
    const record = (type: string) => {
      void request(
        `/api/attempts/${attempt.id}/events`,
        json({ type }, resumeToken),
      ).catch(() => {
        const queued = JSON.parse(
          localStorage.getItem(eventsKey(attempt.id)) || "[]",
        ) as string[];
        localStorage.setItem(
          eventsKey(attempt.id),
          JSON.stringify([...queued, type]),
        );
      });
    };
    const onVisibility = () => {
      if (document.hidden) {
        record("tab_switch");
        setWarning(
          "You left the quiz page. This activity was recorded as a possible interruption.",
        );
      }
    };
    const onBlur = () => {
      record("focus_loss");
      setWarning("The quiz window lost focus. This activity was recorded.");
    };
    const onFullscreen = () => {
      const active = Boolean(document.fullscreenElement);
      setFullscreenActive(active);
      if (!active) {
        record("fullscreen_exit");
        setFullscreenNotice(true);
        setWarning(
          "Full-screen mode was exited. Return to full screen if possible.",
        );
      }
    };
    const onOnline = () => {
      const queued = JSON.parse(
        localStorage.getItem(eventsKey(attempt.id)) || "[]",
      ) as string[];
      void (async () => {
        for (const type of queued)
          await request(
            `/api/attempts/${attempt.id}/events`,
            json({ type }, resumeToken),
          ).catch(() => undefined);
        localStorage.removeItem(eventsKey(attempt.id));
        record("online");
        const local = localStorage.getItem(answersKey(attempt.id));
        if (local) await saveAnswers(JSON.parse(local));
      })();
    };
    const onOffline = () => {
      record("offline");
      setWarning(
        "You are offline. Your answers remain saved on this device and will upload when you submit after reconnecting.",
      );
    };
    const onPageHide = () => record("refresh");
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("fullscreenchange", onFullscreen);
    window.addEventListener("blur", onBlur);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("fullscreenchange", onFullscreen);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [attempt, page, resumeToken, saveAnswers]);

  const begin = async () => {
    if (!quiz || !validEmail.test(normalizedEmail) || !fullName.trim()) return;
    setBusy(true);
    setError("");
    try {
      await syncServerTime();
      if (document.fullscreenEnabled) {
        await document.documentElement.requestFullscreen().catch(() => {
          setWarning(
            "Full-screen could not be enabled. Continue in standard window mode.",
          );
        });
        setFullscreenActive(Boolean(document.fullscreenElement));
      } else {
        setWarning(
          "Full-screen is unavailable in this browser; you can continue in this window.",
        );
      }
      const key = sessionKey(quizId, normalizedEmail);
      let token = localStorage.getItem(key) || "";
      if (!token) {
        token = quiz.settings.allowMultipleAttempts
          ? `${crypto.randomUUID()}${crypto.randomUUID()}`
          : await stableToken(`${quizId}:${normalizedEmail}`);
        localStorage.setItem(key, token);
      }
      let existing: {
        attempt: Attempt | null;
        answers?: Record<string, string | string[]>;
        questions?: Question[];
        sections?: QuizSection[];
      } = { attempt: null };
      if (token) {
        existing = await request(
          `/api/quizzes/${quizId}/attempts?email=${encodeURIComponent(normalizedEmail)}`,
          {
            headers: { Authorization: `Bearer ${token}` },
          },
        );
      }
      if (existing.attempt) {
        const {
          attempt: resumed,
          answers: savedAnswers = {},
          questions: resumedQuestions = [],
          sections: resumedSections = quiz.sections || [],
        } = existing;
        if (resumed.status === "submitted") {
          setAttempt(resumed);
          setPage("done");
          return;
        }
        const local = localStorage.getItem(answersKey(resumed.id));
        const restoredAnswers = local
          ? (JSON.parse(local) as Record<string, string | string[]>)
          : savedAnswers;
        setAttempt(resumed);
        setAnswers(restoredAnswers);
        setQuestions(resumedQuestions);
        setSections(resumedSections);
        setResumeToken(token);
        setPage("test");
        if (local) {
          await request(`/api/attempts/${resumed.id}/answers`, {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ answers: restoredAnswers }),
          }).catch(() =>
            setWarning("Some device-saved answers could not be synced yet."),
          );
        }
      } else {
        const result = await request<{
          attempt: Attempt;
          resumeToken: string;
          questions: Question[];
          sections: QuizSection[];
        }>(
          `/api/quizzes/${quizId}/attempts`,
          json({
            fullName: fullName.trim(),
            email: normalizedEmail,
            consent,
            resumeToken: token,
          }),
        );
        localStorage.setItem(key, result.resumeToken);
        setResumeToken(result.resumeToken);
        setAttempt(result.attempt);
        setQuestions(result.questions);
        setSections(result.sections);
        setAnswers({});
        setPage("test");
      }
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Could not start this quiz",
      );
    } finally {
      setBusy(false);
    }
  };

  const chooseAnswer = (
    question: Question,
    optionId: string,
    checked: boolean,
  ) => {
    const current = answers[question.id];
    let value: string | string[];
    if (question.type === "multiple") {
      const selected = Array.isArray(current) ? current : [];
      value = checked
        ? [...selected, optionId]
        : selected.filter((item) => item !== optionId);
    } else value = optionId;
    const next = { ...answers, [question.id]: value };
    setAnswers(next);
    localStorage.setItem(answersKey(attempt!.id), JSON.stringify(next));
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => void saveAnswers(next), 350);
  };

  if (busy && !quiz)
    return (
      <main className="schedule-status">
        <section>
          <p>Loading quiz…</p>
        </section>
      </main>
    );
  if (error && !quiz)
    return (
      <main className="schedule-status">
        <section>
          <h1>Quiz unavailable</h1>
          <p>{error}</p>
        </section>
      </main>
    );
  if (!quiz) return null;

  if (page === "done")
    return (
      <main className="schedule-status">
        <section className="completion-card">
          <span className="completion-icon">✓</span>
          <p className="admin-kicker">
            {attempt?.submissionType === "automatic"
              ? "TIME EXPIRED"
              : "SUBMISSION COMPLETE"}
          </p>
          <h1>
            {attempt?.submissionType === "automatic"
              ? "Your quiz was submitted automatically"
              : "Your quiz has been submitted"}
          </h1>
          <p>
            {attempt?.completionStatus === "awaiting_grading"
              ? "Your objective answers were scored. Written responses are awaiting review."
              : "Your answers and completion time have been recorded."}
          </p>
          {quiz.settings.releaseResults &&
            attempt?.completionStatus === "graded" &&
            attempt.percentage !== undefined && (
              <div className="candidate-score">
                <strong>{attempt.percentage}%</strong>
                <span>
                  {attempt.score} / {attempt.possibleScore} points
                </span>
              </div>
            )}
          {quiz.settings.allowMultipleAttempts && (
            <button
              className="admin-primary"
              onClick={() => {
                localStorage.removeItem(sessionKey(quizId, normalizedEmail));
                setAttempt(null);
                setResumeToken("");
                setAnswers({});
                setPage("instructions");
              }}
            >
              Start another attempt
            </button>
          )}
        </section>
      </main>
    );

  if (page === "instructions")
    return (
      <main className="candidate-shell">
        <section className="candidate-card">
          <a className="brand-mark" href="/">
            ASSESSMENT PLATFORM
          </a>
          <p className="admin-kicker">CANDIDATE BRIEFING</p>
          <h1>{quiz.title}</h1>
          <p className="candidate-description">{quiz.description}</p>
          <div className="quiz-meta">
            <span>◷ {Math.ceil(quiz.durationSeconds / 60)} minutes</span>
            <span>▤ {questionCountLabel(quiz.questions.length)}</span>
          </div>
          {quiz.instructions && (
            <div className="instruction-copy">{quiz.instructions}</div>
          )}
          <ul className="candidate-rules">
            <li>Use a laptop or desktop browser for the best experience.</li>
            <li>
              The timer begins when you start. Responses are saved in this
              browser and uploaded together on submission.
            </li>
            <li>
              We record your identity, Response, start/submission times, and
              browser-visible activity events for assessment review.
            </li>
          </ul>
          <p className="admin-note">
            Response and activity are saved on this device during the quiz and
            uploaded together when you submit. Keep this browser open and do not
            clear its site data before submitting. If you lose internet at
            submission, reconnect and submit again; timing and scores are not
            independently verified by a server.
          </p>
          <div className="identity-grid">
            <label>
              Full name
              <input
                autoComplete="name"
                maxLength={120}
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Your full name"
              />
            </label>
            <label>
              Email address
              <input
                type="email"
                autoComplete="email"
                maxLength={254}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
              />
            </label>
          </div>
          <p className="admin-note">
            Enter the same email used to register. Your email identifies this
            quiz attempt.
          </p>
          <label className="consent-check">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
            />
            <span>
              I understand the activity and response data described above will
              be recorded for assessment review.
            </span>
          </label>
          {error && (
            <p className="admin-error" role="alert">
              {error}
            </p>
          )}
          <button
            className="admin-primary candidate-start"
            disabled={
              busy ||
              !validEmail.test(normalizedEmail) ||
              !fullName.trim() ||
              !consent
            }
            onClick={() => void begin()}
          >
            {busy ? "Preparing quiz…" : "Agree and start quiz"}
          </button>
        </section>
      </main>
    );

  if (page === "test" && essayWordWarning.length > 0)
    return (
      <main className="schedule-status essay-word-warning-page">
        <section className="essay-word-warning-card">
          <p className="admin-kicker">ESSAY REQUIREMENT</p>
          <h1>Some essays are below the minimum word count</h1>
          <p>
            Add the required words to each essay before submitting your test.
            Your existing answers are saved on this device.
          </p>
          <ul className="essay-word-warning-list">
            {essayWordWarning.map((question) => {
              const wordCount = countWords(answers[question.id]);
              const minimumWords = question.minimumWords ?? 250;
              return (
                <li key={question.id}>
                  <div>
                    <strong>{question.prompt || "Essay question"}</strong>
                    <span>
                      {wordCount} of {minimumWords} words
                    </span>
                  </div>
                  <button
                    className="admin-primary"
                    onClick={() => {
                      setCurrentIndex(
                        questions.findIndex((item) => item.id === question.id),
                      );
                      setEssayWordWarning([]);
                    }}
                  >
                    Continue this essay
                  </button>
                </li>
              );
            })}
          </ul>
          <button
            className="admin-secondary"
            onClick={() => setEssayWordWarning([])}
          >
            Return to the test
          </button>
        </section>
      </main>
    );

  const remaining = attempt
    ? Math.max(0, Math.ceil((Date.parse(attempt.endAt) - now) / 1000))
    : 0;
  const progress = questions.length
    ? ((currentIndex + 1) / questions.length) * 100
    : 0;
  const setQuestionIndex = (index: number) => {
    if (quiz.settings.allowBackNavigation || index >= currentIndex) {
      setCurrentIndex(index);
    }
  };
  return (
    <QuizTaking
      quiz={quiz}
      questions={questions}
      sections={sections}
      answers={answers}
      currentIndex={currentIndex}
      progress={progress}
      remaining={remaining}
      warning={warning}
      error={error}
      saved={saved}
      busy={busy}
      confirmSubmit={confirmSubmit}
      fullscreenNotice={fullscreenNotice}
      fullscreenActive={fullscreenActive}
      restoreFullscreen={() => {
        void document.documentElement.requestFullscreen().catch(() => {
          setWarning(
            "Full-screen could not be restored. Use your browser's full-screen control if available.",
          );
        });
      }}
      dismissFullscreenNotice={() => {
        setFullscreenNotice(false);
        setWarning((current) =>
          current.startsWith("Full-screen mode was exited.") ? "" : current,
        );
      }}
      locked={remaining <= 0 || attempt?.status !== "in_progress"}
      setConfirmSubmit={setConfirmSubmit}
      setQuestionIndex={setQuestionIndex}
      chooseAnswer={chooseAnswer}
      submit={submit}
    />
  );
}

function QuizTaking(props: {
  quiz: Quiz;
  questions: Question[];
  sections: QuizSection[];
  answers: Record<string, string | string[]>;
  currentIndex: number;
  progress: number;
  remaining: number;
  warning: string;
  error: string;
  saved: boolean;
  busy: boolean;
  fullscreenNotice: boolean;
  fullscreenActive: boolean;
  restoreFullscreen: () => void;
  dismissFullscreenNotice: () => void;
  locked: boolean;
  confirmSubmit: boolean;
  setConfirmSubmit: (value: boolean) => void;
  setQuestionIndex: (index: number) => void;
  chooseAnswer: (
    question: Question,
    optionId: string,
    checked: boolean,
  ) => void;
  submit: (automatic: boolean) => Promise<void>;
}) {
  const {
    quiz,
    questions,
    sections,
    answers,
    currentIndex,
    progress,
    remaining,
    warning,
    error,
    saved,
    busy,
    locked,
    confirmSubmit,
    setConfirmSubmit,
    setQuestionIndex,
    chooseAnswer,
    submit,
    fullscreenNotice,
    fullscreenActive,
    restoreFullscreen,
    dismissFullscreenNotice,
  } = props;
  const question = questions[currentIndex];
  const section = sections.find((item) => item.id === question?.sectionId);
  const sectionQuestions = questions.filter(
    (item) => item.sectionId === question?.sectionId,
  );
  const sectionQuestionIndex = sectionQuestions.findIndex(
    (item) => item.id === question?.id,
  );
  return (
    <main className="taking-shell">
      <header className="taking-header">
        <a className="brand-mark" href="/">
          ASSESSMENT PLATFORM
        </a>
        <div className="timer-bar">
          <span>TIME REMAINING</span>
          <strong>{formatTime(remaining)}</strong>
        </div>
        <span className="save-state">
          {saved ? "✓ Saved on device" : "Saving…"}
        </span>
      </header>
      {warning && (
        <div className="test-warning" role="status">
          {warning}
        </div>
      )}
      {fullscreenNotice && (
        <div className="test-warning fullscreen-notice" role="status">
          <span>
            {fullscreenActive
              ? "You are back in full-screen mode. This warning was recorded."
              : "Full-screen mode was exited. This activity has been recorded."}
          </span>
          {!fullscreenActive && document.fullscreenEnabled && (
            <button onClick={restoreFullscreen}>Go back to full screen</button>
          )}
          {fullscreenActive && (
            <button onClick={dismissFullscreenNotice}>Dismiss</button>
          )}
        </div>
      )}
      {busy && (
        <div className="submission-processing" role="status" aria-live="polite">
          <strong>Processing your submission…</strong>
          <span>
            Please do not refresh, close, or leave this page until confirmation
            appears.
          </span>
        </div>
      )}
      {error && (
        <div className="admin-error" role="alert">
          {error}
          {remaining <= 0 && (
            <button
              className="text-button"
              disabled={busy}
              onClick={() => void submit(true)}
            >
              Retry submission
            </button>
          )}
        </div>
      )}
      <div className="progress-track">
        <span style={{ width: `${progress}%` }} />
      </div>
      <section className="taking-content">
        <div className="taking-title">
          <p className="admin-kicker">{quiz.title}</p>
          <h1>
            {quiz.settings.showQuestionNumbers ? (
              <>
                Question {currentIndex + 1} <span>of {questions.length}</span>
              </>
            ) : (
              "Test in progress"
            )}
          </h1>
          {quiz.settings.showQuestionNumbers && question && (
            <p className="section-question-number">
              {section?.title ||
                (sectionQuestions.length === 1
                  ? "General question"
                  : "General questions")}{" "}
              · Question {sectionQuestionIndex + 1} of {sectionQuestions.length}
            </p>
          )}
        </div>
        {question && (
          <article className="candidate-question">
            {section?.text && (
              <div className="comprehension-passage">
                <strong>{section.title}</strong>
                <p>{section.text}</p>
              </div>
            )}
            <span className="question-points">
              {question.points} {question.points === 1 ? "point" : "points"}
            </span>
            <h2 className="question-prompt">{question.prompt}</h2>
            {question.type === "short" || question.type === "essay" ? (
              <>
                <textarea
                  disabled={locked}
                  aria-label={
                    question.type === "essay" ? "Essay response" : "Your answer"
                  }
                  rows={question.type === "essay" ? 14 : 5}
                  value={String(answers[question.id] || "")}
                  onChange={(e) => chooseAnswer(question, e.target.value, true)}
                />
                {question.type === "essay" && (
                  <p className="essay-word-count">
                    {countWords(answers[question.id])} /{" "}
                    {question.minimumWords ?? 250} words minimum
                  </p>
                )}
              </>
            ) : (
              <div className="candidate-options">
                {question.options.map((option) => {
                  const current = answers[question.id];
                  const checked = Array.isArray(current)
                    ? current.includes(option.id)
                    : current === option.id;
                  return (
                    <label
                      className={`candidate-option ${checked ? "selected" : ""}`}
                      key={option.id}
                    >
                      <input
                        disabled={locked}
                        type={
                          question.type === "multiple" ? "checkbox" : "radio"
                        }
                        name={question.id}
                        checked={checked}
                        onChange={(e) =>
                          chooseAnswer(question, option.id, e.target.checked)
                        }
                      />
                      <span>{option.text}</span>
                    </label>
                  );
                })}
              </div>
            )}
          </article>
        )}
        <div className="question-nav">
          <button
            className="admin-secondary"
            disabled={
              locked || currentIndex === 0 || !quiz.settings.allowBackNavigation
            }
            onClick={() => setQuestionIndex(currentIndex - 1)}
          >
            ← Previous
          </button>
          <span>{Object.keys(answers).length} answered</span>
          {currentIndex < questions.length - 1 ? (
            <button
              className="admin-primary"
              disabled={locked}
              onClick={() => setQuestionIndex(currentIndex + 1)}
            >
              Next question →
            </button>
          ) : (
            <button
              className="admin-primary"
              disabled={locked}
              onClick={() => setConfirmSubmit(true)}
            >
              Review & submit
            </button>
          )}
        </div>
        {quiz.settings.showQuestionNumbers && (
          <nav className="question-index" aria-label="Question navigation">
            {questions.map((item, index) => (
              <button
                key={item.id}
                className={
                  index === currentIndex
                    ? "current"
                    : answers[item.id]
                      ? "answered"
                      : ""
                }
                onClick={() => setQuestionIndex(index)}
                disabled={
                  locked ||
                  (!quiz.settings.allowBackNavigation && index < currentIndex)
                }
              >
                {index + 1}
              </button>
            ))}
          </nav>
        )}
      </section>
      {confirmSubmit && (
        <div className="modal-overlay" role="dialog" aria-modal="true">
          <section className="modal">
            <h2>
              {busy ? "Processing your submission…" : "Submit your quiz?"}
            </h2>
            <p>
              {busy
                ? "Please do not refresh, close, or leave this page. Your answers are being submitted."
                : `${questions.length - Object.keys(answers).length} ${questions.length - Object.keys(answers).length === 1 ? "question may" : "questions may"} be unanswered. You cannot change answers after submission.`}
            </p>
            <div className="confirmation-actions">
              <button
                className="admin-secondary"
                disabled={busy}
                onClick={() => setConfirmSubmit(false)}
              >
                Review answers
              </button>
              <button
                className="admin-primary"
                disabled={busy}
                onClick={() => void submit(false)}
              >
                {busy ? "Submitting…" : "Confirm submission"}
              </button>
            </div>
          </section>
        </div>
      )}
    </main>
  );
}
