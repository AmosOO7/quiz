import { signInAnonymously } from "firebase/auth";
import {
  addDoc,
  collection,
  doc,
  getCountFromServer,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  runTransaction,
  setDoc,
  startAfter,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type QueryDocumentSnapshot,
} from "firebase/firestore";
import { auth } from "./firebase";
import { firestore } from "./firestore";

interface QuizSettings {
  [key: string]: unknown;
  startAt?: string | null;
  deadline?: string | null;
  submissionGraceMinutes?: number;
  allowMultipleAttempts?: boolean;
  access?: "public" | "restricted";
  approvedEmails?: string[];
  randomizeOptions?: boolean;
  randomizeQuestions?: boolean;
  releaseResults?: boolean;
}
interface JsonRecord {
  [key: string]: unknown;
  id?: string;
  title?: string;
  status?: string;
  endAt?: string;
  submissionClosesAt?: string;
  startAt?: string;
  durationSeconds?: number;
  type?: string;
  sectionId?: string;
  comprehensionId?: string;
  points?: number;
  minimumWords?: number;
  correctOptionIds?: string[];
  correctAnswer?: string;
  options?: JsonRecord[];
  comprehensions?: JsonRecord[];
  comprehensionsSnapshot?: JsonRecord[];
  sections?: JsonRecord[];
  sectionsSnapshot?: JsonRecord[];
  questions?: JsonRecord[];
  questionsSnapshot?: JsonRecord[];
  settings?: QuizSettings;
  answers?: Record<string, string | string[]>;
  manualGrades?: Record<string, number>;
  activityCounts?: Record<string, number>;
  ownerUid?: string;
  candidateEmail?: string;
  candidateName?: string;
  quizId?: string;
  releaseResults?: boolean;
  createdAt?: string;
}
const quizzes = collection(firestore, "quizzes");
const attempts = collection(firestore, "quizAttempts");
const resultShares = collection(firestore, "resultShares");
const adminRef = (uid: string) => doc(firestore, "admins", uid);
const quizRef = (id: string) => doc(firestore, "quizzes", id);
const keyRef = (id: string) => doc(firestore, "quizKeys", id);
const attemptRef = (id: string) => doc(firestore, "quizAttempts", id);
const resultShareRef = (id: string) => doc(firestore, "resultShares", id);
const localDraftKey = (id: string) => `quiz-draft:${id}`;
const localAnswersKey = (id: string) => `quiz-answers:${id}`;
const localEventsKey = (id: string) => `quiz-events:${id}`;
const quizCache = new Map<string, JsonRecord>();
const isRecord = (value: unknown): value is JsonRecord =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const normalizedEmail = (value: unknown) => String(value || "").trim().toLowerCase();
const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const countWords = (value: unknown) =>
  String(value || "").trim().split(/\s+/u).filter(Boolean).length;
const stableId = async (value: string) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};
const shuffled = <T,>(items: T[]) => {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [result[index], result[swapIndex]] = [result[swapIndex], result[index]];
  }
  return result;
};
const publicQuestion = (question: JsonRecord) => {
  const result = { ...question };
  if (!result.sectionId && result.comprehensionId) result.sectionId = result.comprehensionId;
  delete result.comprehensionId;
  delete result.correctOptionIds;
  delete result.correctAnswer;
  return result;
};
const quizSections = (value: JsonRecord) => {
  const sections = (value.sections || value.comprehensions || []) as JsonRecord[];
  return sections.map((section) => ({ id: section.id, title: section.title, text: section.text || "" }));
};
const sectionedQuestions = (questions: JsonRecord[] = []) => questions.map((question) => {
  const result = { ...question };
  if (!result.sectionId && result.comprehensionId) result.sectionId = result.comprehensionId;
  delete result.comprehensionId;
  return result;
});
const publicQuiz = (id: string, value: JsonRecord) => {
  const settings = { ...(value.settings || {}) };
  delete settings.approvedEmails;
  return {
    id,
    ...value,
    settings: { ...settings, showQuestionNumbers: settings.showQuestionNumbers !== false },
    sections: quizSections(value),
    questions: sectionedQuestions((value.questions || []).map(publicQuestion)),
  };
};

async function ensureSignedIn(candidate = false) {
  await auth.authStateReady();
  if (!auth.currentUser && candidate) {
    try {
      await signInAnonymously(auth);
    } catch (reason) {
      if (isRecord(reason) && reason.code === "auth/admin-restricted-operation") {
        throw new Error(
          "Candidate sign-in is disabled in Firebase. In Firebase Console, open Authentication → Sign-in method and enable Anonymous, then try again.",
          { cause: reason },
        );
      }
      throw reason;
    }
  }
  if (!auth.currentUser) throw new Error("Sign in required");
  return auth.currentUser;
}

async function isAdmin() {
  const user = await ensureSignedIn();
  await user.getIdToken(true);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const snapshot = await getDoc(adminRef(user.uid));
      return snapshot.exists() && snapshot.data().role === "admin";
    } catch (reason) {
      if (!isPermissionDenied(reason) || attempt === 3) {
        if (isPermissionDenied(reason)) {
          throw new Error(
            `Firestore denied access to admins/${user.uid} in Firebase project ${auth.app.options.projectId}. Confirm the current Firestore rules are deployed and the admin document has role set to admin.`,
            { cause: reason },
          );
        }
        throw reason;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 300 * (attempt + 1)));
    }
  }
  return false;
}

async function requireAdmin() {
  if (!(await isAdmin())) throw new Error("This Firebase account is not configured as the administrator");
}

function splitQuestions(questions: JsonRecord[] = []) {
  const publicQuestions = [];
  const answerQuestions = [];
  for (const question of questions) {
    const { correctOptionIds = [], correctAnswer = "", ...candidateQuestion } = question;
    publicQuestions.push(candidateQuestion);
    answerQuestions.push({ id: question.id, correctOptionIds, correctAnswer });
  }
  return { publicQuestions, answerQuestions };
}

async function adminQuiz(id: string): Promise<JsonRecord> {
  const [quizSnapshot, keySnapshot] = await Promise.all([getDoc(quizRef(id)), getDoc(keyRef(id))]);
  if (!quizSnapshot.exists()) throw new Error("Quiz not found");
  let value = quizSnapshot.data() as JsonRecord;
  const storedQuestions = value.questions || [];
  const hasEmbeddedKeys = storedQuestions.some((question) =>
    Object.hasOwn(question, "correctOptionIds") || Object.hasOwn(question, "correctAnswer"),
  );
  let keyQuestions = (keySnapshot.data()?.questions || []) as JsonRecord[];
  if (hasEmbeddedKeys) {
    const split = splitQuestions(storedQuestions);
    const batch = writeBatch(firestore);
    batch.update(quizRef(id), { questions: split.publicQuestions, publicData: true });
    if (!keySnapshot.exists()) batch.set(keyRef(id), { questions: split.answerQuestions });
    await batch.commit();
    value = { ...value, questions: split.publicQuestions, publicData: true };
    if (!keySnapshot.exists()) keyQuestions = split.answerQuestions;
  } else if (value.publicData !== true) {
    await updateDoc(quizRef(id), { publicData: true });
    value = { ...value, publicData: true };
  }
  const answerById = new Map(keyQuestions.map((question) => [question.id, question]));
  return {
    id: quizSnapshot.id,
    ...value,
    settings: {
      ...(value.settings || {}),
      showQuestionNumbers: (value.settings || {}).showQuestionNumbers !== false,
    },
    sections: quizSections(value),
    questions: sectionedQuestions(((value.questions || []) as JsonRecord[]).map((question) => ({
      ...question,
      ...(answerById.get(question.id) || { correctOptionIds: [], correctAnswer: "" }),
    }))),
  };
}

async function candidateQuiz(id: string): Promise<JsonRecord> {
  const cached = quizCache.get(id);
  if (cached) return cached;
  let snapshot;
  try {
    snapshot = await getDoc(quizRef(id));
  } catch (reason) {
    if (isPermissionDenied(reason)) {
      throw new Error(
        "This quiz is not available at the current scheduled time. Please check the opening time and try again.",
        { cause: reason },
      );
    }
    throw reason;
  }
  if (!snapshot.exists() || snapshot.data().status !== "published" || snapshot.data().publicData !== true)
    throw new Error("Quiz link is invalid or unavailable");
  const quiz = snapshot.data() as JsonRecord;
  if (quiz.settings?.startAt && await getServerTime() < Date.parse(quiz.settings.startAt))
    throw new Error("This quiz has not opened yet");
  const result = publicQuiz(snapshot.id, quiz);
  quizCache.set(id, result);
  return result;
}

async function scoringQuestions(quizId: string, snapshotQuestions: JsonRecord[]) {
  const [quizSnapshot, keysSnapshot] = await Promise.all([getDoc(quizRef(quizId)), getDoc(keyRef(quizId))]);
  if (!quizSnapshot.exists()) throw new Error("Quiz content is unavailable for scoring");
  const sourceQuestions = (quizSnapshot.data().questions || []) as JsonRecord[];
  const answerQuestions = (keysSnapshot.data()?.questions || []) as JsonRecord[];
  return mergeScoringQuestions(snapshotQuestions, sourceQuestions, answerQuestions);
}

function mergeScoringQuestions(
  snapshotQuestions: JsonRecord[],
  sourceQuestions: JsonRecord[],
  answerQuestions: JsonRecord[],
) {
  const sourceById = new Map(sourceQuestions.map((question) => [question.id, question]));
  const answersById = new Map(answerQuestions.map((question) => [question.id, question]));
  return snapshotQuestions.flatMap((snapshotQuestion) => {
    const source = sourceById.get(snapshotQuestion.id);
    if (!source) return [];
    const answerKey = answersById.get(snapshotQuestion.id);
    const optionIds = (snapshotQuestion.options || []).map((option) => option.id);
    const sourceOptions = source.options || [];
    const options = optionIds.length
      ? optionIds.flatMap((optionId) => sourceOptions.filter((option) => option.id === optionId))
      : sourceOptions;
    return [{ ...source, ...answerKey, options }];
  });
}

async function responseJson(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export async function getServerTime() {
  let response: Response;
  try {
    response = await fetch("/.netlify/functions/server-time", { cache: "no-store" });
  } catch (reason) {
    throw new Error("Unable to verify server time. Check your connection and try again.", {
      cause: reason,
    });
  }
  if (!response.ok) throw new Error("Unable to verify server time. Reconnect and try again.");
  const result: unknown = await response.json();
  if (!isRecord(result) || typeof result.serverTime !== "number" || !Number.isFinite(result.serverTime))
    throw new Error("The server returned an invalid time. Reload the quiz and try again.");
  return result.serverTime;
}

function quoteCsv(value: unknown) {
  return `"${String(value ?? "").replaceAll('"', '""')}"`;
}

function calculateScore(
  questions: JsonRecord[],
  answers: Record<string, string | string[]>,
  manualGrades: Record<string, number> = {},
) {
  let score = 0;
  let possibleScore = 0;
  let needsManualGrading = false;
  const gradedAnswers: JsonRecord = {};
  for (const question of questions) {
    const points = Number(question.points) || 0;
    const questionId = question.id || "";
    possibleScore += points;
    if (question.type === "short" || question.type === "essay") {
      const manualGrade = manualGrades[questionId];
      if (Number.isFinite(manualGrade)) score += Math.min(points, Math.max(0, manualGrade));
      else needsManualGrading = true;
      gradedAnswers[questionId] = {
        answer: answers[questionId] ?? "",
        points: Number.isFinite(manualGrade) ? Math.min(points, Math.max(0, manualGrade)) : null,
        status: Number.isFinite(manualGrade) ? "graded" : "needs_manual_grading",
      };
      continue;
    }
    const response = answers[questionId];
    const selected = Array.isArray(response) ? [...response].sort() : [response].filter(Boolean);
    const correct = [...(question.correctOptionIds || [])].sort();
    const isCorrect = selected.length === correct.length && selected.every((value, index) => value === correct[index]);
    if (isCorrect) score += points;
    gradedAnswers[questionId] = { answer: response ?? null, correct: isCorrect, points: isCorrect ? points : 0 };
  }
  return {
    score,
    possibleScore,
    percentage: possibleScore ? Math.round((score / possibleScore) * 10000) / 100 : 0,
    needsManualGrading,
    gradedAnswers,
  };
}

function sharedQuestions(
  questions: JsonRecord[],
  answers: Record<string, string | string[]>,
  manualGrades: Record<string, number>,
) {
  const grade = calculateScore(questions, answers, manualGrades);
  const gradeLimits: Record<string, number> = {};
  const shared = questions.map((question) => {
    const id = String(question.id || "");
    const result = grade.gradedAnswers[id] as JsonRecord;
    const pending = result.status === "needs_manual_grading";
    if (pending && ["short", "essay"].includes(String(question.type)))
      gradeLimits[id] = Number(question.points) || 0;
    return {
      id,
      prompt: String(question.prompt || ""),
      type: String(question.type || ""),
      points: Number(question.points) || 0,
      ...(Number.isFinite(Number(question.minimumWords)) && Number(question.minimumWords) > 0
        ? { minimumWords: Number(question.minimumWords) }
        : {}),
      sectionId: String(question.sectionId || ""),
      options: (question.options || []).map((option) => ({
        id: String(option.id || ""),
        text: String(option.text || ""),
      })),
      answer: result.answer ?? null,
      pointsAwarded: result.points,
      ...(typeof result.correct === "boolean" ? { correct: result.correct } : {}),
      needsManualGrading: pending,
    };
  });
  return {
    questions: shared,
    gradeLimits,
    score: grade.score,
    possibleScore: grade.possibleScore,
    percentage: grade.percentage,
    completionStatus: grade.needsManualGrading ? "awaiting_grading" : "graded",
  };
}

async function refreshResultShares(
  attemptId: string,
  questions: JsonRecord[],
  answers: Record<string, string | string[]>,
  manualGrades: Record<string, number>,
) {
  const shares = await getDocs(query(resultShares, where("attemptId", "==", attemptId)));
  const snapshot = sharedQuestions(questions, answers, manualGrades);
  for (const share of shares.docs) {
    const batch = writeBatch(firestore);
    batch.update(share.ref, snapshot);
    if (share.data().mode === "grade") {
      const grades = await getDocs(collection(share.ref, "grades"));
      grades.docs
        .filter((grade) => !Object.hasOwn(snapshot.gradeLimits, grade.id))
        .forEach((grade) => batch.delete(grade.ref));
    }
    await batch.commit();
  }
}

async function finalizeAttempt(id: string, type: string): Promise<JsonRecord> {
  const ref = attemptRef(id);
  const serverNow = await getServerTime();
  return runTransaction(firestore, async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists()) throw new Error("Attempt not found");
    const attempt = snapshot.data() as JsonRecord;
    if (attempt.status === "submitted") return { id, ...attempt };
    const automatic = serverNow >= Date.parse(attempt.endAt || "");
    const questions = attempt.questionsSnapshot || [];
    const data = {
      status: "submitted",
      submittedAt: new Date(serverNow).toISOString(),
      submissionType: automatic ? "automatic" : type,
      completionStatus: questions.some((question) => question.type === "short" || question.type === "essay")
        ? "awaiting_grading"
        : "graded",
    };
    transaction.update(ref, data);
    return { id, ...attempt, ...data };
  });
}

async function currentAttempt(snapshot: QueryDocumentSnapshot<DocumentData>): Promise<JsonRecord> {
  const attempt = { id: snapshot.id, ...snapshot.data() } as JsonRecord;
  if (attempt.status === "in_progress" && await getServerTime() >= Date.parse(attempt.endAt || ""))
    return finalizeAttempt(snapshot.id, "automatic");
  return attempt;
}

async function route(path: string, init: RequestInit): Promise<Response> {
  const method = (init.method || "GET").toUpperCase();
  const body = typeof init.body === "string" ? JSON.parse(init.body || "{}") : {};
  const url = new URL(path, window.location.origin);
  const pathname = url.pathname.replace(/\/+$/, "");
  const parts = pathname.split("/").filter(Boolean);
  const apiParts = parts[0] === "api" ? parts.slice(1) : parts;

  if (apiParts[0] === "result-shares" && apiParts[1]) {
    const token = apiParts[1];
    const ref = resultShareRef(token);
    const snapshot = await getDoc(ref);
    if (!snapshot.exists()) return responseJson({ error: "This result link is unavailable." }, 404);
    const share = snapshot.data();
    if (apiParts.length === 2 && method === "GET") {
      const grades = share.mode === "grade"
        ? await getDocs(collection(ref, "grades"))
        : null;
      return responseJson({
        share: { id: token, ...share },
        grades: Object.fromEntries((grades?.docs || []).map((grade) => [grade.id, grade.data().points])),
      });
    }
    if (apiParts[2] === "grades" && apiParts[3] && method === "PUT") {
      await ensureSignedIn(true);
      if (share.mode !== "grade")
        return responseJson({ error: "This link does not allow grading." }, 403);
      const questionId = apiParts[3];
      const gradeLimit = Number((share.gradeLimits || {})[questionId]);
      const points = Number(body.points);
      if (!Number.isFinite(gradeLimit) || !Number.isFinite(points) || points < 0 || points > gradeLimit)
        return responseJson({ error: "Enter a valid score within this question's point limit." }, 400);
      await setDoc(doc(collection(ref, "grades"), questionId), {
        points,
        updatedAt: new Date().toISOString(),
      });
      return responseJson({ ok: true });
    }
  }

  if (apiParts[0] === "admin" && apiParts[1] === "session" && method === "GET") {
    await requireAdmin();
    return responseJson({ authenticated: true });
  }
  if (apiParts[0] === "admin" && apiParts[1] === "setup-status" && method === "GET")
    return responseJson({ available: false, note: "Add the admin user's UID to Firestore's admins collection." });
  if (apiParts[0] === "admin" && apiParts[1] === "setup" && method === "POST")
    return responseJson({ error: "Admin accounts are configured in Firestore Console, not through public sign-up." }, 403);

  if (apiParts[0] === "admin" && apiParts[1] === "quizzes" && apiParts.length === 2) {
    await requireAdmin();
    if (method === "GET") {
      const snapshot = await getDocs(query(quizzes, orderBy("updatedAt", "desc"), limit(100)));
      const records = await Promise.all(snapshot.docs.map(async (quizDoc) => {
        const [count, complete] = await Promise.all([
          getCountFromServer(query(attempts, where("quizId", "==", quizDoc.id))),
          getCountFromServer(query(attempts, where("quizId", "==", quizDoc.id), where("status", "==", "submitted"))),
        ]);
        return { ...(await adminQuiz(quizDoc.id)), participantCount: count.data().count, completedCount: complete.data().count };
      }));
      return responseJson(records);
    }
    if (method === "POST") {
      const title = String(body.title || "").trim();
      const durationSeconds = Number(body.durationSeconds || 1800);
      if (!title || !Number.isInteger(durationSeconds) || durationSeconds < 60)
        return responseJson({ error: "Enter a title and valid time limit" }, 400);
      const now = new Date().toISOString();
      const ref = doc(quizzes);
      const quiz = {
        title, description: "", instructions: "", durationSeconds, questions: [], sections: [],
        accessOpensAt: null, accessClosesAt: null,
        settings: {
          randomizeQuestions: false, randomizeOptions: false, allowBackNavigation: true,
          releaseResults: false, allowMultipleAttempts: false, access: "public",
          approvedEmails: [], startAt: null, deadline: null, submissionGraceMinutes: 0,
          showQuestionNumbers: true,
        },
        status: "draft", createdAt: now, updatedAt: now, publishedAt: null, publicData: true,
      };
      const batch = writeBatch(firestore);
      batch.set(ref, quiz);
      batch.set(keyRef(ref.id), { questions: [] });
      await batch.commit();
      return responseJson({ quiz: { id: ref.id, ...quiz } }, 201);
    }
  }

  if (apiParts[0] === "admin" && apiParts[1] === "quizzes" && apiParts[2]) {
    await requireAdmin();
    const id = apiParts[2];
    const action = apiParts[3];
    const ref = quizRef(id);
    if (!action && method === "GET") return responseJson({ quiz: await adminQuiz(id) });
    if (action === "attempts" && method === "DELETE") {
      let deletedAttempts = 0;
      let batch = writeBatch(firestore);
      let pendingWrites = 0;
      let pendingAttemptDeletes = 0;

      const commitBatch = async () => {
        if (!pendingWrites) return;
        await batch.commit();
        deletedAttempts += pendingAttemptDeletes;
        batch = writeBatch(firestore);
        pendingWrites = 0;
        pendingAttemptDeletes = 0;
      };

      while (true) {
        const page = await getDocs(query(attempts, where("quizId", "==", id), limit(100)));
        if (page.empty) break;
        for (const attempt of page.docs) {
          const eventSnapshot = await getDocs(collection(attempt.ref, "events"));
          for (const event of eventSnapshot.docs) {
            batch.delete(event.ref);
            pendingWrites += 1;
            if (pendingWrites >= 450) await commitBatch();
          }
          const shares = await getDocs(query(resultShares, where("attemptId", "==", attempt.id)));
          for (const share of shares.docs) {
            const grades = await getDocs(collection(share.ref, "grades"));
            for (const grade of grades.docs) {
              batch.delete(grade.ref);
              pendingWrites += 1;
              if (pendingWrites >= 450) await commitBatch();
            }
            batch.delete(share.ref);
            pendingWrites += 1;
            if (pendingWrites >= 450) await commitBatch();
          }
          batch.delete(attempt.ref);
          pendingWrites += 1;
          pendingAttemptDeletes += 1;
          if (pendingWrites >= 450) await commitBatch();
        }
        await commitBatch();
      }
      return responseJson({ deletedAttempts });
    }
    if (!action && method === "PUT") {
      const existing = await getDoc(ref);
      if (!existing.exists()) return responseJson({ error: "Quiz not found" }, 404);
      if (existing.data().status === "published") return responseJson({ error: "Unpublish the quiz before editing it" }, 409);
      const attemptsCount = await getCountFromServer(query(attempts, where("quizId", "==", id)));
      if (attemptsCount.data().count > 0)
        return responseJson({ error: "This quiz already has participant attempts. Duplicate it to make changes without altering existing results." }, 409);
      const sourceQuestions: JsonRecord[] = Array.isArray(body.questions) ? body.questions.filter(isRecord) : [];
      const sourceSections: JsonRecord[] = Array.isArray(body.sections) ? body.sections.filter(isRecord) : [];
      const sectionIds = new Set(sourceSections.map((item) => item.id));
      const settings = isRecord(body.settings) ? body.settings : {};
      const approvedEmails: unknown[] = Array.isArray(settings.approvedEmails) ? settings.approvedEmails : [];
      if (Number(settings.submissionGraceMinutes ?? 0) > 0 && !settings.deadline)
        return responseJson({ error: "Set an assessment deadline to use a submission window." }, 400);
      if (!String(body.title || "").trim() || String(body.title).trim().length > 160 ||
          !Number.isInteger(body.durationSeconds) || body.durationSeconds < 60 ||
          !Number.isInteger(settings.submissionGraceMinutes ?? 0) ||
          Number(settings.submissionGraceMinutes ?? 0) < 0 ||
          Number(settings.submissionGraceMinutes ?? 0) > 1440 ||
          !["public", "restricted"].includes(String(settings.access)) ||
          approvedEmails.some((email: unknown) => typeof email !== "string" || !validEmail.test(normalizedEmail(email))) ||
          (settings.startAt && !Number.isFinite(Date.parse(String(settings.startAt)))) ||
          (settings.deadline && !Number.isFinite(Date.parse(String(settings.deadline)))) ||
          (settings.startAt && settings.deadline && Date.parse(String(settings.deadline)) <= Date.parse(String(settings.startAt))) ||
          sourceSections.some((item) => typeof item.id !== "string" || !item.id ||
            typeof item.title !== "string" || typeof item.text !== "string") ||
          sectionIds.size !== sourceSections.length ||
          sourceQuestions.length < 1 ||
          sourceQuestions.some((question: JsonRecord) => {
            const options = question.options || [];
            const correctIds = question.correctOptionIds || [];
            return !["single", "multiple", "boolean", "short", "essay"].includes(String(question.type)) ||
              !String(question.prompt || "").trim() ||
              !Number.isFinite(Number(question.points)) ||
              Number(question.points) < 0 ||
              (question.type === "essay" &&
                (!Number.isInteger(question.minimumWords) || Number(question.minimumWords) < 1 || Number(question.minimumWords) > 100000)) ||
              (question.sectionId !== undefined && !sectionIds.has(question.sectionId)) ||
              (question.type !== "short" && question.type !== "essay" && (
                options.length < 2 ||
                options.some((option: JsonRecord) => !String(option.text || "").trim()) ||
                correctIds.length < 1 ||
                correctIds.some((optionId: string) => !options.some((option: JsonRecord) => option.id === optionId))
              ));
          }))
        return responseJson({ error: "Check the quiz title, settings, and every question before saving." }, 400);
      const { publicQuestions, answerQuestions } = splitQuestions(sectionedQuestions(sourceQuestions));
      const quizData = { ...body };
      delete quizData.id;
      delete quizData.comprehensions;
      const batch = writeBatch(firestore);
      batch.update(ref, {
        ...quizData,
        accessOpensAt: settings.startAt ? new Date(String(settings.startAt)) : null,
        accessClosesAt: settings.deadline ? new Date(String(settings.deadline)) : null,
        submissionClosesAt: settings.deadline
          ? new Date(Date.parse(String(settings.deadline)) + Number(settings.submissionGraceMinutes ?? 0) * 60_000)
          : null,
        sections: sourceSections,
        questions: publicQuestions,
        publicData: true,
        updatedAt: new Date().toISOString(),
      });
      batch.set(keyRef(id), { questions: answerQuestions });
      await batch.commit();
      return responseJson({ ok: true });
    }
    if (!action && method === "DELETE") {
      const snap = await getDoc(ref);
      if (!snap.exists() || snap.data().status !== "draft") return responseJson({ error: "Only draft quizzes can be deleted" }, 409);
      const batch = writeBatch(firestore);
      batch.delete(ref);
      batch.delete(keyRef(id));
      await batch.commit();
      return responseJson({ ok: true });
    }
    if (action === "publish" && method === "POST") {
      const snap = await getDoc(ref);
      if (!snap.exists()) return responseJson({ error: "Quiz not found" }, 404);
      if (!(snap.data().questions || []).length) return responseJson({ error: "Add questions before publishing" }, 400);
      const status = body.publish ? "published" : "draft";
      await updateDoc(ref, { status, publishedAt: body.publish ? new Date().toISOString() : null, updatedAt: new Date().toISOString() });
      return responseJson({ ok: true, status });
    }
    if (action === "duplicate" && method === "POST") {
      const source = await adminQuiz(id);
      if (!source.questions?.length) return responseJson({ error: "There are no questions to duplicate." }, 400);
      const now = new Date().toISOString();
      const sectionIdMap = new Map((source.sections || []).map((section) => [String(section.id), crypto.randomUUID()]));
      const duplicate = {
        ...source,
        title: `${source.title || "Untitled quiz"} (copy)`,
        sections: (source.sections || []).map((section) => ({
          ...section,
          id: sectionIdMap.get(String(section.id)),
        })),
        questions: (source.questions || []).map((question) => ({
          ...question,
          id: crypto.randomUUID(),
          ...(question.sectionId ? { sectionId: sectionIdMap.get(question.sectionId) } : {}),
          options: (question.options || []).map((option) => ({ ...option, id: crypto.randomUUID() })),
        })),
        settings: { ...(source.settings || {}), startAt: null, deadline: null },
        accessOpensAt: null,
        accessClosesAt: null,
        submissionClosesAt: null,
        status: "draft", publishedAt: null, createdAt: now, updatedAt: now,
        publicData: true,
      };
      const duplicateRef = doc(quizzes);
      const { publicQuestions, answerQuestions } = splitQuestions(duplicate.questions);
      const duplicateData = { ...duplicate };
      delete duplicateData.id;
      delete duplicateData.comprehensions;
      const batch = writeBatch(firestore);
      batch.set(duplicateRef, { ...duplicateData, questions: publicQuestions });
      batch.set(keyRef(duplicateRef.id), { questions: answerQuestions });
      await batch.commit();
      return responseJson({ quiz: { id: duplicateRef.id, ...duplicate } }, 201);
    }
    if (action === "release-results" && method === "POST") {
      const resultSnapshot = await getDocs(query(attempts, where("quizId", "==", id), where("status", "==", "submitted")));
      const updates = await Promise.all(resultSnapshot.docs.map(async (item) => {
        const data = item.data();
        const questions = await scoringQuestions(id, data.questionsSnapshot || []);
        const grade = calculateScore(questions, data.answers || {}, data.manualGrades || {});
        return {
          ref: item.ref,
          data: {
            ...grade,
            completionStatus: grade.needsManualGrading ? "awaiting_grading" : "graded",
            releaseResults: true,
          },
        };
      }));
      for (let offset = 0; offset < updates.length; offset += 400) {
        const batch = writeBatch(firestore);
        updates.slice(offset, offset + 400).forEach(({ ref, data }) => batch.update(ref, data));
        await batch.commit();
      }
      return responseJson({ released: resultSnapshot.size });
    }
    if (action === "results" && method === "GET") {
      const cursor = url.searchParams.get("cursor");
      const base = [where("quizId", "==", id), orderBy("createdAt", "desc")];
      const [totalSnapshot, cursorSnapshot] = await Promise.all([
        getCountFromServer(query(attempts, where("quizId", "==", id))),
        cursor ? getDoc(attemptRef(cursor)) : Promise.resolve(null),
      ]);
      const pageQuery = cursorSnapshot?.exists()
        ? query(attempts, ...base, startAfter(cursorSnapshot), limit(50))
        : query(attempts, ...base, limit(50));
      const pageSnapshot = await getDocs(pageQuery);
      const pageDocs = pageSnapshot.docs;
      const records = await Promise.all(pageDocs.map(async (item) => {
        const attempt = item.data();
        const allQuestions = await scoringQuestions(id, attempt.questionsSnapshot || []);
        const grade = calculateScore(allQuestions, attempt.answers || {}, attempt.manualGrades || {});
        const activityCounts: Record<string, number> = {};
        (attempt.events || []).forEach((event: JsonRecord) => {
          const type = String(event.type || "");
          activityCounts[type] = (activityCounts[type] || 0) + 1;
        });
        return {
          id: item.id,
          ...attempt,
          sectionsSnapshot: quizSections({
            sections: attempt.sectionsSnapshot,
            comprehensions: attempt.comprehensionsSnapshot,
          }),
          ...grade,
          activityCounts,
          completionStatus: grade.needsManualGrading ? "awaiting_grading" : "graded",
        };
      }));
      return responseJson({
        attempts: records,
        nextCursor: pageDocs.length === 50 ? pageDocs.at(-1)?.id || null : null,
        total: totalSnapshot.data().count,
      });
    }
    if (action === "export.csv" && method === "GET") {
      const headers = [
        "name",
        "email",
        "status",
        "score",
        "possibleScore",
        "percentage",
        "startedAt",
        "submittedAt",
        "submissionType",
        "tab_switches",
        "focus_losses",
        "fullscreen_exits",
        "refreshes",
        "online_events",
        "offline_events",
        "monitoring_events",
        "activity_summary",
      ];
      const rows: string[][] = [headers];
      const [quizSnapshot, keysSnapshot] = await Promise.all([getDoc(quizRef(id)), getDoc(keyRef(id))]);
      if (!quizSnapshot.exists()) throw new Error("Quiz content is unavailable for export");
      const sourceQuestions = (quizSnapshot.data().questions || []) as JsonRecord[];
      const answerQuestions = (keysSnapshot.data()?.questions || []) as JsonRecord[];
      const pageSize = 500;
      let cursor: QueryDocumentSnapshot<DocumentData> | undefined;
      while (true) {
        const base = [where("quizId", "==", id), orderBy("createdAt", "desc")] as const;
        const pageQuery = cursor
          ? query(attempts, ...base, startAfter(cursor), limit(pageSize))
          : query(attempts, ...base, limit(pageSize));
        const page = await getDocs(pageQuery);
        const pageRows = await Promise.all(page.docs.map(async (item) => {
          const data = item.data();
          const questions = mergeScoringQuestions(
            data.questionsSnapshot || [],
            sourceQuestions,
            answerQuestions,
          );
          const grade = calculateScore(questions, data.answers || {}, data.manualGrades || {});
          const activityCounts: Record<string, number> = {};
          (data.events || []).forEach((event: JsonRecord) => {
            const type = String(event.type || "");
            activityCounts[type] = (activityCounts[type] || 0) + 1;
          });
          const eventLog = (data.events || [])
            .map((event: JsonRecord) => `${String(event.type || "unknown")}@${new Date(String(event.at || data.startAt || data.createdAt || new Date().toISOString())).toISOString()}`)
            .join("; ") || "none";
          const summary = Object.entries(activityCounts)
            .map(([key, count]) => `${key.replaceAll("_", " ")}:${count}`)
            .join("; ") || "none";
          return [
            data.candidateName,
            data.candidateEmail,
            data.status,
            grade.score,
            grade.possibleScore,
            grade.percentage,
            data.startAt,
            data.submittedAt,
            data.submissionType,
            activityCounts.tab_switch ?? 0,
            activityCounts.focus_loss ?? 0,
            activityCounts.fullscreen_exit ?? 0,
            activityCounts.refresh ?? 0,
            activityCounts.online ?? 0,
            activityCounts.offline ?? 0,
            eventLog,
            summary,
          ].map(quoteCsv);
        }));
        rows.push(...pageRows);
        if (page.docs.length < pageSize) break;
        cursor = page.docs[page.docs.length - 1];
      }
      return new Response(rows.map((row) => row.join(",")).join("\r\n"), {
        headers: { "Content-Type": "text/csv", "Content-Disposition": `attachment; filename="quiz-${id}-results.csv"` },
      });
    }
  }

  if (apiParts[0] === "admin" && apiParts[1] === "attempts" && apiParts[2]) {
    await requireAdmin();
    const id = apiParts[2];
    const action = apiParts[3];
    if (action === "events" && method === "GET") {
      const snapshot = await getDoc(attemptRef(id));
      if (!snapshot.exists()) return responseJson({ error: "Attempt not found" }, 404);
      return responseJson(snapshot.data().events || []);
    }
    if (action === "grade" && method === "POST") {
      const ref = attemptRef(id);
      const snap = await getDoc(ref);
      if (!snap.exists()) return responseJson({ error: "Attempt not found" }, 404);
      const existing = snap.data();
      const questions = await scoringQuestions(existing.quizId, existing.questionsSnapshot || []);
      const submittedGrades = isRecord(body.grades) ? body.grades : {};
      const grades: Record<string, number> = {};
      for (const [questionId, grade] of Object.entries(submittedGrades)) {
        const question = questions.find((item) => item.id === questionId);
        const points = Number(question?.points);
        const numericGrade = Number(grade);
        if (!["short", "essay"].includes(String(question?.type)) ||
            !Number.isFinite(numericGrade) || numericGrade < 0 || numericGrade > points)
          return responseJson({ error: "Each manual grade must be a valid score within that question's points." }, 400);
        grades[questionId] = numericGrade;
      }
      const combinedGrades = { ...(existing.manualGrades || {}), ...grades };
      const result = calculateScore(questions, existing.answers || {}, combinedGrades);
      await updateDoc(ref, {
        manualGrades: combinedGrades,
        ...result,
        completionStatus: result.needsManualGrading ? "awaiting_grading" : "graded",
      });
      await refreshResultShares(id, questions, existing.answers || {}, combinedGrades);
      return responseJson({ ok: true });
    }
    if (action === "share" && method === "POST") {
      const ref = attemptRef(id);
      const snapshot = await getDoc(ref);
      if (!snapshot.exists()) return responseJson({ error: "Attempt not found" }, 404);
      const attempt = snapshot.data();
      if (attempt.status !== "submitted")
        return responseJson({ error: "Only submitted attempts can be shared." }, 400);
      const mode = body.mode;
      if (mode !== "view" && mode !== "grade")
        return responseJson({ error: "Choose view-only or grading access." }, 400);
      const questions = await scoringQuestions(attempt.quizId, attempt.questionsSnapshot || []);
      const shared = sharedQuestions(questions, attempt.answers || {}, attempt.manualGrades || {});
      if (mode === "grade" && shared.completionStatus !== "awaiting_grading")
        return responseJson({ error: "This attempt has no unanswered manual-grading questions." }, 400);
      const token = crypto.randomUUID();
      const shareData = {
        mode,
        attemptId: id,
        quizTitle: String(attempt.quizTitle || "Assessment"),
        candidateName: String(attempt.candidateName || "Candidate"),
        submittedAt: String(attempt.submittedAt || ""),
        sections: quizSections({
          sections: attempt.sectionsSnapshot,
          comprehensions: attempt.comprehensionsSnapshot,
        }),
        ...shared,
      };
      if (new TextEncoder().encode(JSON.stringify(shareData)).byteLength > 900_000)
        return responseJson({ error: "This result is too large to share as a single link." }, 413);
      await setDoc(resultShareRef(token), shareData);
      return responseJson({ token, mode });
    }
    if (action === "apply-shared-grades" && method === "POST") {
      const ref = attemptRef(id);
      const snapshot = await getDoc(ref);
      if (!snapshot.exists()) return responseJson({ error: "Attempt not found" }, 404);
      const attempt = snapshot.data();
      if (attempt.status !== "submitted")
        return responseJson({ error: "Only submitted attempts can be updated." }, 400);
      const questions = await scoringQuestions(attempt.quizId, attempt.questionsSnapshot || []);
      const shares = await getDocs(query(resultShares, where("attemptId", "==", id)));
      const externalGrades: Record<string, number> = {};
      for (const share of shares.docs) {
        if (share.data().mode !== "grade") continue;
        const grades = await getDocs(collection(share.ref, "grades"));
        for (const grade of grades.docs) {
          const question = questions.find((item) => item.id === grade.id);
          const points = Number(grade.data().points);
          if (!["short", "essay"].includes(String(question?.type)) ||
              !Number.isFinite(points) || points < 0 || points > Number(question?.points))
            return responseJson({ error: "A shared mark is invalid. No grades were applied." }, 400);
          if (Object.hasOwn(externalGrades, grade.id) && externalGrades[grade.id] !== points)
            return responseJson({ error: "Shared graders submitted conflicting marks. Resolve the marks before applying them." }, 409);
          externalGrades[grade.id] = points;
        }
      }
      if (!Object.keys(externalGrades).length)
        return responseJson({ error: "No shared grades have been submitted yet." }, 400);
      const manualGrades = { ...(attempt.manualGrades || {}), ...externalGrades };
      const result = calculateScore(questions, attempt.answers || {}, manualGrades);
      await updateDoc(ref, {
        manualGrades,
        ...result,
        completionStatus: result.needsManualGrading ? "awaiting_grading" : "graded",
      });
      await refreshResultShares(id, questions, attempt.answers || {}, manualGrades);
      return responseJson({ applied: Object.keys(externalGrades).length });
    }
  }

  if (apiParts[0] === "quizzes" && apiParts[1]) {
    const id = apiParts[1];
    if (apiParts.length === 2 && method === "GET") return responseJson({ quiz: await candidateQuiz(id) });
    if (apiParts[2] === "attempts" && method === "GET") {
      const user = await ensureSignedIn(true);
      const email = normalizedEmail(url.searchParams.get("email"));
      const resumeToken = new Headers(init.headers).get("Authorization")?.replace(/^Bearer\s+/i, "") || "";
      if (resumeToken.length < 32) return responseJson({ attempt: null });
      let snapshot;
      let firestoreDenied = false;
      try {
        snapshot = await getDoc(attemptRef(resumeToken));
      } catch (reason) {
        if (!isPermissionDenied(reason)) throw reason;
        firestoreDenied = true;
      }
      if (firestoreDenied || !snapshot?.exists()) {
        const draft = localStorage.getItem(localDraftKey(resumeToken));
        if (!draft) return responseJson({ attempt: null });
        const restored = JSON.parse(draft) as JsonRecord;
        if (restored.ownerUid !== user.uid || restored.quizId !== id || restored.candidateEmail !== email)
          return responseJson({ attempt: null });
        const attempt = { ...restored };
        delete attempt.questionsSnapshot;
        delete attempt.sectionsSnapshot;
        delete attempt.comprehensionsSnapshot;
        delete attempt.ownerUid;
        return responseJson({
          attempt,
          answers: restored.answers || {},
          sections: quizSections({
            sections: restored.sectionsSnapshot,
            comprehensions: restored.comprehensionsSnapshot,
          }),
          questions: sectionedQuestions(restored.questionsSnapshot || []),
        });
      }
      if (!snapshot.exists() || snapshot.data().ownerUid !== user.uid ||
          snapshot.data().quizId !== id || snapshot.data().candidateEmail !== email)
        return responseJson({ attempt: null });
      const attempt = await currentAttempt(snapshot);
      return responseJson({
        attempt: Object.fromEntries(Object.entries(attempt).filter(([key]) =>
          !["questionsSnapshot", "sectionsSnapshot", "comprehensionsSnapshot", "answers", "ownerUid"].includes(key))),
        answers: snapshot.data().answers || {},
        questions: sectionedQuestions(attempt.questionsSnapshot || []),
        sections: quizSections({
          sections: attempt.sectionsSnapshot,
          comprehensions: attempt.comprehensionsSnapshot,
        }),
      });
    }
    if (apiParts[2] === "attempts" && method === "POST") {
      const user = await ensureSignedIn(true);
      const quiz = await candidateQuiz(id);
      const settings = quiz.settings || {};
      const quizQuestions = quiz.questions || [];
      const durationSeconds = quiz.durationSeconds || 1800;
      const email = normalizedEmail(body.email);
      const name = String(body.fullName || "").trim();
      const requestedToken = String(body.resumeToken || "");
      if (!validEmail.test(email) || !name || body.consent !== true)
        return responseJson({ error: "Enter a name, valid email, and acknowledge the data notice" }, 400);
      if (requestedToken.length < 32 || requestedToken.includes("/"))
        return responseJson({ error: "Candidate session token is invalid" }, 400);
      const resumeToken = settings.allowMultipleAttempts
        ? requestedToken
        : await stableId(`${id}:${email}`);
      const ref = attemptRef(resumeToken);
      if (settings.access === "restricted" && !(settings.approvedEmails || []).includes(email))
        return responseJson({ error: "This email is not approved for this quiz" }, 403);
      const startMs = await getServerTime();
      if (settings.deadline && startMs >= Date.parse(settings.deadline))
        return responseJson({ error: "This quiz deadline has passed" }, 410);
      const sourceQuestions = quizQuestions.map((question) => ({
        ...question,
        ...((question.sectionId || question.comprehensionId)
          ? { sectionId: question.sectionId || question.comprehensionId }
          : {}),
        ...(settings.randomizeOptions ? { options: shuffled(question.options || []) } : {}),
      }));
      const sectionList = quizSections(quiz);
      const questionGroups = [
        ...sectionList.map((section) => sourceQuestions.filter((question) => question.sectionId === section.id)),
        sourceQuestions.filter((question) => !question.sectionId),
      ];
      const orderedQuestions = questionGroups
        .filter((group) => group.length)
        .flatMap((group) => settings.randomizeQuestions ? shuffled(group) : group);
      const now = new Date(startMs).toISOString();
      const endAt = new Date(Math.min(
        startMs + durationSeconds * 1000,
        settings.deadline ? Date.parse(settings.deadline) : Infinity,
      )).toISOString();
      const attempt = {
        quizId: id,
        quizTitle: quiz.title || "",
        candidateName: name,
        candidateEmail: email,
        ownerUid: user.uid,
        consentedAt: now,
        status: "in_progress",
        createdAt: now,
        startAt: now,
        endAt,
        submissionClosesAt: settings.deadline
          ? new Date(Date.parse(settings.deadline) + Number(settings.submissionGraceMinutes || 0) * 60_000).toISOString()
          : endAt,
        submittedAt: null,
        submissionType: null,
        durationSeconds,
        releaseResults: Boolean(settings.releaseResults),
        questionsSnapshot: orderedQuestions,
        sectionsSnapshot: sectionList,
        answers: {},
        activityCounts: { tab_switch: 0, focus_loss: 0, fullscreen_exit: 0, refresh: 0, online: 0, offline: 0 },
      };
      const localAttempt = { id: ref.id, ...attempt };
      localStorage.setItem(localDraftKey(ref.id), JSON.stringify(localAttempt));
      localStorage.setItem(localAnswersKey(ref.id), JSON.stringify({}));
      localStorage.setItem(localEventsKey(ref.id), JSON.stringify([]));
      return responseJson({
        attempt: localAttempt,
        resumeToken,
        questions: orderedQuestions,
        sections: attempt.sectionsSnapshot,
      }, 201);
    }
  }

  if (apiParts[0] === "attempts" && apiParts[1]) {
    const user = await ensureSignedIn(true);
    const id = apiParts[1];
    const ref = attemptRef(id);
    const action = apiParts[2];
    if (action === "answers" && method === "PUT") {
      const draftText = localStorage.getItem(localDraftKey(id));
      if (!draftText) return responseJson({ error: "Local quiz draft is missing; return to the quiz page on this device." }, 404);
      const draft = JSON.parse(draftText) as JsonRecord;
      if (draft.ownerUid !== user.uid || draft.status !== "in_progress")
        return responseJson({ error: "This quiz draft is not active for the current candidate" }, 403);
      const answers = isRecord(body.answers) ? body.answers : {};
      draft.answers = answers;
      localStorage.setItem(localAnswersKey(id), JSON.stringify(answers));
      localStorage.setItem(localDraftKey(id), JSON.stringify(draft));
      return responseJson({ ok: true, localOnly: true });
    }
    if (action === "events" && method === "POST") {
      const draftText = localStorage.getItem(localDraftKey(id));
      if (!draftText) return responseJson({ error: "Local quiz draft is missing; return to the quiz page on this device." }, 404);
      const draft = JSON.parse(draftText) as JsonRecord;
      if (draft.ownerUid !== user.uid || draft.status !== "in_progress")
        return responseJson({ error: "This quiz draft is not active for the current candidate" }, 403);
      const type = String(body.type || "");
      if (!["tab_switch", "focus_loss", "fullscreen_exit", "refresh", "online", "offline"].includes(type))
        return responseJson({ error: "Invalid activity event" }, 400);
      const events = JSON.parse(localStorage.getItem(localEventsKey(id)) || "[]") as JsonRecord[];
      if (events.length < 1000) events.push({ type, at: new Date().toISOString() });
      localStorage.setItem(localEventsKey(id), JSON.stringify(events));
      draft.events = events;
      localStorage.setItem(localDraftKey(id), JSON.stringify(draft));
      return responseJson({ ok: true, localOnly: true });
    }
    if (action === "submit" && method === "POST") {
      let existing;
      try {
        existing = await getDoc(ref);
      } catch (reason) {
        if (!isPermissionDenied(reason)) throw reason;
      }
      if (existing?.exists()) {
        const savedAttempt = existing.data();
        if (savedAttempt.ownerUid !== user.uid)
          return responseJson({ error: "This attempt belongs to another candidate" }, 403);
        if (savedAttempt.status === "submitted")
          return responseJson({ attempt: { id, ...savedAttempt } });
        return responseJson({ error: "This attempt was started by an earlier app version; reload and resume it before submitting." }, 409);
      }
      const draftText = localStorage.getItem(localDraftKey(id));
      if (!draftText) return responseJson({ error: "Local quiz draft is missing; return to the quiz page on this device." }, 404);
      const draft = JSON.parse(draftText) as JsonRecord;
      if (draft.ownerUid !== user.uid || draft.status !== "in_progress" || draft.quizId === undefined)
        return responseJson({ error: "This quiz draft is not active for the current candidate" }, 403);
      const answers = isRecord(body.answers)
        ? body.answers
        : JSON.parse(localStorage.getItem(localAnswersKey(id)) || JSON.stringify(draft.answers || {}));
      const events = JSON.parse(localStorage.getItem(localEventsKey(id)) || JSON.stringify(draft.events || [])) as JsonRecord[];
      const serverNow = await getServerTime();
      const type = serverNow >= Date.parse(String(draft.endAt))
        ? "automatic"
        : body.type === "automatic" ? "automatic" : "manual";
      if (type === "manual") {
        const missingMinimum = ((draft.questionsSnapshot || []) as JsonRecord[]).find((question) =>
          question.type === "essay" &&
          countWords(answers[String(question.id || "")]) < Number(question.minimumWords || 0),
        );
        if (missingMinimum) {
          return responseJson({
            error: `Essay "${String(missingMinimum.prompt || "response")}" requires at least ${Number(missingMinimum.minimumWords)} words.`,
          }, 400);
        }
      }
      const submittedAt = new Date(serverNow).toISOString();
      const finalAttempt = {
        ...draft,
        comprehensionsSnapshot: draft.sectionsSnapshot || draft.comprehensionsSnapshot || [],
        status: "submitted",
        submittedAt,
        submissionType: type,
        answers,
        events,
      };
      delete finalAttempt.sectionsSnapshot;
      delete finalAttempt.submissionClosesAt;
      delete finalAttempt.id;
      if (new TextEncoder().encode(JSON.stringify(finalAttempt)).byteLength > 900_000)
        return responseJson({ error: "This attempt is too large to submit. Contact the administrator before closing this page." }, 413);
      await setDoc(ref, finalAttempt);
      localStorage.removeItem(localDraftKey(id));
      localStorage.removeItem(localAnswersKey(id));
      localStorage.removeItem(localEventsKey(id));
      const publicAttempt = { ...finalAttempt };
      delete publicAttempt.ownerUid;
      return responseJson({ attempt: { id, ...publicAttempt } });
    }
    const snapshot = await getDoc(ref);
    if (!snapshot.exists() || snapshot.data().ownerUid !== user.uid)
      return responseJson({ error: "Attempt not found" }, 404);
    const initial = snapshot.data();
    const current = initial.status === "in_progress" && await getServerTime() >= Date.parse(initial.endAt)
      ? await finalizeAttempt(id, "automatic")
      : { id, ...initial };
    if (!action && method === "GET") {
      return responseJson({
        attempt: Object.fromEntries(Object.entries(current).filter(([key]) => !["questionsSnapshot", "answers", "ownerUid"].includes(key))),
        questions: current.status === "submitted" ? [] : current.questionsSnapshot,
        answers: current.answers || {},
      });
    }
    if (action === "answers" && method === "PUT") {
      if (current.status !== "in_progress") return responseJson({ error: "Attempt is closed" }, 409);
      const answers: JsonRecord = {};
      const questions = current.questionsSnapshot as JsonRecord[];
      for (const [questionId, answer] of Object.entries(body.answers || {})) {
        const question = questions.find((item) => item.id === questionId);
        if (!question) continue;
        if (question.type === "short" || question.type === "essay")
          answers[questionId] = String(answer || "").slice(0, question.type === "essay" ? 50000 : 5000);
        else {
          const optionIds = new Set((question.options || []).map((option) => option.id));
          answers[questionId] = question.type === "multiple"
            ? [...new Set((Array.isArray(answer) ? answer : []).filter((optionId): optionId is string => typeof optionId === "string" && optionIds.has(optionId)))]
            : typeof answer === "string" && optionIds.has(answer) ? answer : "";
        }
      }
      await updateDoc(ref, { answers, lastSavedAt: new Date().toISOString() });
      return responseJson({ ok: true });
    }
    if (action === "events" && method === "POST") {
      const type = String(body.type || "");
      if (!["tab_switch", "focus_loss", "fullscreen_exit", "refresh", "online", "offline"].includes(type))
        return responseJson({ error: "Invalid activity event" }, 400);
      await addDoc(collection(ref, "events"), { type, at: new Date().toISOString() });
      return responseJson({ ok: true });
    }
    if (action === "submit" && method === "POST") {
      const result = await finalizeAttempt(id, body.type === "automatic" ? "automatic" : "manual");
      return responseJson({ attempt: Object.fromEntries(Object.entries(result).filter(([key]) => !["questionsSnapshot", "answers", "ownerUid"].includes(key))) });
    }
  }

  return responseJson({ error: "Not found" }, 404);
}

function isPermissionDenied(reason: unknown) {
  return isRecord(reason) && reason.code === "permission-denied";
}

async function submissionWindowStatus(attemptId: string): Promise<"open" | "closed" | null> {
  const draftText = localStorage.getItem(localDraftKey(attemptId));
  if (!draftText) return null;
  let draft: JsonRecord;
  try {
    draft = JSON.parse(draftText) as JsonRecord;
  } catch (reason) {
    if (reason instanceof SyntaxError) return null;
    throw reason;
  }
  const closesAt = Date.parse(String(draft.submissionClosesAt || ""));
  if (!Number.isFinite(closesAt)) return null;
  return await getServerTime() < closesAt ? "open" : "closed";
}

export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await route(path, init);
  } catch (reason) {
    const submissionMatch = /^\/api\/attempts\/([^/]+)\/submit$/.exec(path);
    const submissionWindow = isPermissionDenied(reason) && submissionMatch
      ? await submissionWindowStatus(submissionMatch[1])
      : null;
    const message = submissionWindow === "closed"
      ? "The test time has passed, so your submission could not be accepted. Contact the administrator if you believe this is an error."
      : submissionWindow === "open"
        ? "Your test time has ended and the submission window is still open, but Firestore is rejecting the submission. Keep this page open and contact the administrator to deploy the latest Firestore rules and save the assessment again. The app will keep retrying during the submission window."
      : isPermissionDenied(reason) && path.includes("/admin/")
        ? "Admin account check passed, but Firestore denied a dashboard operation. Deploy the current Firestore rules to project quiz-8ffe0, then sign out and back in."
        : reason instanceof Error ? reason.message : "The Firebase request failed";
    const status = submissionWindow === "closed"
      ? 410
      : submissionWindow === "open"
        ? 503
      : message.includes("not configured as the administrator") ? 403 : 500;
    return responseJson({ error: message }, status);
  }
}
