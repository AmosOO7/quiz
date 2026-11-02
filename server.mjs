import express from "express";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FieldValue } from "firebase-admin/firestore";
import { firestore } from "./firebase-admin.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number(process.env.PORT || 4173);
if (!process.env.ADMIN_PASSWORD) {
  throw new Error("Set ADMIN_PASSWORD before starting the quiz platform");
}
const adminPassword = process.env.ADMIN_PASSWORD;
const adminSessionSeconds = 8 * 60 * 60;
const quizzes = firestore.collection("quizzes");
const attempts = firestore.collection("quizAttempts");
const loginFailures = new Map();
const loginWindowMs = 15 * 60_000;
const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const normalizeEmail = (email) => String(email || "").trim().toLowerCase();
const idFor = (...parts) =>
  crypto.createHash("sha256").update(parts.join(":")).digest("hex");
const publicQuiz = (snapshot) => {
  const data = snapshot.data();
  const { approvedEmails: _approvedEmails, ...publicSettings } = data.settings;
  return {
    id: snapshot.id,
    ...data,
    settings: publicSettings,
    questions: data.questions.map(({ correctOptionIds: _correctOptionIds, correctAnswer: _correctAnswer, ...q }) => q),
  };
};

app.use(express.json({ limit: "500kb" }));

const cookies = (request) =>
  Object.fromEntries(
    String(request.headers.cookie || "")
      .split(";")
      .map((part) => part.trim().split("="))
      .filter((part) => part.length === 2)
      .map(([key, value]) => [key, decodeURIComponent(value)]),
  );
const requireAdmin = (request, response, next) => {
  const token = cookies(request).admin_session;
  const [expires, signature] = String(token || "").split(".");
  const validUntil = Number(expires);
  const expected = crypto
    .createHmac("sha256", adminPassword)
    .update(String(validUntil))
    .digest("hex");
  const validSignature = signature && signature.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  if (!validSignature || validUntil <= Math.floor(Date.now() / 1000))
    return response.status(401).json({ error: "Unauthorized" });
  next();
};
const handleError = (response, error, message) => {
  console.error(message, error);
  if (!response.headersSent) response.status(500).json({ error: message });
};
const safeAttempt = (snapshot) => {
  const attempt = { id: snapshot.id, ...snapshot.data() };
  delete attempt.resumeTokenHash;
  return attempt;
};
const candidateSubmission = (attempt, id) => {
  const result = { ...attempt, id };
  delete result.questionsSnapshot;
  delete result.answers;
  delete result.manualGrades;
  delete result.gradedAnswers;
  delete result.resumeTokenHash;
  if (!result.releaseResults || result.completionStatus === "awaiting_grading") {
    delete result.score;
    delete result.possibleScore;
    delete result.percentage;
  }
  return result;
};
const tokenDigest = (token) => crypto.createHash("sha256").update(String(token || "")).digest("hex");
const authorizeAttempt = async (request, response, next) => {
  try {
    const ref = attempts.doc(request.params.id);
    const snapshot = await ref.get();
    if (!snapshot.exists) return response.status(404).json({ error: "Attempt not found" });
    const token = request.get("Authorization")?.replace(/^Bearer\s+/i, "");
    if (!token || tokenDigest(token) !== snapshot.data().resumeTokenHash)
      return response.status(401).json({ error: "Candidate session expired; reopen the quiz link and enter your details" });
    request.attemptRef = ref;
    request.attemptData = snapshot.data();
    next();
  } catch (error) {
    handleError(response, error, "Candidate session could not be verified");
  }
};

function calculateScore(questions, answers, manualGrades = {}) {
  let score = 0;
  let possibleScore = 0;
  let needsManualGrading = false;
  const gradedAnswers = {};
  for (const question of questions) {
    const points = Number(question.points) || 0;
    possibleScore += points;
    if (question.type === "short") {
      const manualGrade = manualGrades[question.id];
      if (Number.isFinite(manualGrade)) score += Math.min(points, Math.max(0, manualGrade));
      else needsManualGrading = true;
      gradedAnswers[question.id] = {
        answer: answers[question.id] ?? "",
        points: Number.isFinite(manualGrade) ? Math.min(points, Math.max(0, manualGrade)) : null,
        status: Number.isFinite(manualGrade) ? "graded" : "needs_manual_grading",
      };
      continue;
    }
    const response = answers[question.id];
    const selected = Array.isArray(response) ? [...response].sort() : [response].filter(Boolean);
    const correct = [...(question.correctOptionIds || [])].sort();
    const isCorrect = selected.length === correct.length && selected.every((value, i) => value === correct[i]);
    if (isCorrect) score += points;
    gradedAnswers[question.id] = {
      answer: response ?? null,
      correct: isCorrect,
      points: isCorrect ? points : 0,
    };
  }
  return {
    score,
    possibleScore,
    percentage: possibleScore ? Math.round((score / possibleScore) * 10000) / 100 : 0,
    needsManualGrading,
    gradedAnswers,
  };
}

async function finalizeAttempt(ref, type) {
  return firestore.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return null;
    const attempt = snapshot.data();
    if (attempt.status === "submitted") return attempt;
    const submittedAt = new Date().toISOString();
    const submissionType =
      attempt.endAt && Date.now() >= Date.parse(attempt.endAt)
        ? "automatic"
        : type;
    const result = calculateScore(attempt.questionsSnapshot, attempt.answers || {}, attempt.manualGrades || {});
    const update = {
      ...result,
      submittedAt,
      submissionType,
      status: "submitted",
      completionStatus: result.needsManualGrading ? "awaiting_grading" : "graded",
    };
    transaction.update(ref, update);
    return { ...attempt, ...update };
  });
}

async function enforceDeadline(ref, attempt) {
  if (
    attempt.status === "in_progress" &&
    attempt.endAt &&
    Date.now() >= Date.parse(attempt.endAt)
  ) {
    return finalizeAttempt(ref, "automatic");
  }
  return attempt;
}

app.post("/api/admin/login", (request, response) => {
  const ip = request.ip || request.socket.remoteAddress || "unknown";
  const current = loginFailures.get(ip);
  if (current && Date.now() - current.startedAt < loginWindowMs && current.count >= 10)
    return response.status(429).json({ error: "Too many sign-in attempts. Try again later." });
  if (request.body.password !== adminPassword) {
    const active = current && Date.now() - current.startedAt < loginWindowMs;
    loginFailures.set(ip, {
      startedAt: active ? current.startedAt : Date.now(),
      count: active ? current.count + 1 : 1,
    });
    return response.status(401).json({ error: "Incorrect password" });
  }
  loginFailures.delete(ip);
  const expires = Math.floor(Date.now() / 1000) + adminSessionSeconds;
  const signature = crypto.createHmac("sha256", adminPassword).update(String(expires)).digest("hex");
  const token = `${expires}.${signature}`;
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  response.setHeader(
    "Set-Cookie",
    `admin_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${adminSessionSeconds}${secure}`,
  );
  response.json({ ok: true });
});
app.get("/api/admin/session", requireAdmin, (_request, response) => response.json({ authenticated: true }));
app.post("/api/admin/logout", requireAdmin, (_request, response) => {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  response.setHeader(
    "Set-Cookie",
    `admin_session=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0${secure}`,
  );
  response.json({ ok: true });
});

app.get("/api/admin/quizzes", requireAdmin, async (_request, response) => {
  try {
    const snapshot = await quizzes.orderBy("updatedAt", "desc").get();
    const records = await Promise.all(snapshot.docs.map(async (quiz) => {
      const base = attempts.where("quizId", "==", quiz.id);
      const [count, complete] = await Promise.all([
        base.count().get(),
        base.where("status", "==", "submitted").count().get(),
      ]);
      return {
        id: quiz.id,
        ...quiz.data(),
        participantCount: count.data().count,
        completedCount: complete.data().count,
      };
    }));
    response.json(records);
  } catch (error) {
    handleError(response, error, "Quizzes could not be loaded");
  }
});

app.post("/api/admin/quizzes", requireAdmin, async (request, response) => {
  try {
    const { title, description = "", instructions = "", durationSeconds = 1800 } = request.body;
    if (!String(title || "").trim() || String(title).trim().length > 160 || !Number.isInteger(durationSeconds) || durationSeconds < 60)
      return response.status(400).json({ error: "Enter a title and valid time limit" });
    const now = new Date().toISOString();
    const ref = quizzes.doc();
    const quiz = {
      title: String(title).trim(),
      description: String(description).trim(),
      instructions: String(instructions).trim(),
      durationSeconds,
      questions: [],
      settings: {
        randomizeQuestions: false,
        randomizeOptions: false,
        allowBackNavigation: true,
        releaseResults: false,
        allowMultipleAttempts: false,
        access: "public",
        approvedEmails: [],
        startAt: null,
        deadline: null,
      },
      status: "draft",
      createdAt: now,
      updatedAt: now,
      publishedAt: null,
    };
    await ref.create(quiz);
    response.status(201).json({ quiz: { id: ref.id, ...quiz } });
  } catch (error) {
    handleError(response, error, "Quiz could not be created");
  }
});

app.get("/api/admin/quizzes/:id", requireAdmin, async (request, response) => {
  try {
    const snapshot = await quizzes.doc(request.params.id).get();
    if (!snapshot.exists) return response.status(404).json({ error: "Quiz not found" });
    response.json({ quiz: { id: snapshot.id, ...snapshot.data() } });
  } catch (error) {
    handleError(response, error, "Quiz could not be loaded");
  }
});

app.put("/api/admin/quizzes/:id", requireAdmin, async (request, response) => {
  try {
    const ref = quizzes.doc(request.params.id);
    const snapshot = await ref.get();
    if (!snapshot.exists) return response.status(404).json({ error: "Quiz not found" });
    if (snapshot.data().status === "published")
      return response.status(409).json({ error: "Unpublish the quiz before editing it" });
    const { title, description, instructions, durationSeconds, questions, settings } = request.body;
    if (!String(title || "").trim() || String(title).trim().length > 160 || !Number.isInteger(durationSeconds) || durationSeconds < 60 || !Array.isArray(questions))
      return response.status(400).json({ error: "Invalid quiz data" });
    if (
      !settings ||
      !["public", "restricted"].includes(settings.access) ||
      !Array.isArray(settings.approvedEmails) ||
      settings.approvedEmails.some((email) => !validEmail.test(normalizeEmail(email))) ||
      (settings.startAt && !Number.isFinite(Date.parse(settings.startAt))) ||
      (settings.deadline && !Number.isFinite(Date.parse(settings.deadline))) ||
      (settings.startAt && settings.deadline && Date.parse(settings.deadline) <= Date.parse(settings.startAt))
    ) return response.status(400).json({ error: "Quiz access settings or dates are invalid" });
    const sourceQuestions = questions;
    if (sourceQuestions.some((question) =>
      !["single", "multiple", "boolean", "short"].includes(question.type) ||
      !String(question.prompt || "").trim() ||
      String(question.prompt).length > 4000 ||
      !Number.isFinite(Number(question.points)) ||
      Number(question.points) < 0 ||
      (Array.isArray(question.options) && (
        question.options.length > 50 ||
        question.options.some((option) => String(option.text || "").length > 500)
      ))
    )) return response.status(400).json({ error: "One or more questions are invalid" });
    const updated = {
      title: String(title).trim(),
      description: String(description || "").trim(),
      instructions: String(instructions || "").trim(),
      durationSeconds,
      questions: questions.map((question) => ({
        id: String(question.id || crypto.randomUUID()),
        type: question.type,
        prompt: String(question.prompt || "").trim(),
        options: Array.isArray(question.options) ? question.options.map((o) => ({ id: String(o.id), text: String(o.text || "") })) : [],
        correctOptionIds: Array.isArray(question.correctOptionIds) ? question.correctOptionIds : [],
        correctAnswer: question.type === "short" ? String(question.correctAnswer || "") : "",
        points: Math.max(0, Number(question.points) || 0),
      })),
      settings,
      updatedAt: new Date().toISOString(),
    };
    if (updated.questions.length < 1 || updated.questions.some((q) =>
      !q.prompt ||
      !["single", "multiple", "boolean", "short"].includes(q.type) ||
      (q.type !== "short" && (
        q.options.length < 2 ||
        q.options.some((option) => !option.text.trim()) ||
        q.correctOptionIds.length < 1 ||
        q.correctOptionIds.some((id) => !q.options.some((option) => option.id === id))
      ))
    ))
      return response.status(400).json({ error: "Add at least one valid question" });
    await ref.update(updated);
    response.json({ quiz: { id: ref.id, ...snapshot.data(), ...updated } });
  } catch (error) {
    handleError(response, error, "Quiz could not be saved");
  }
});

app.post("/api/admin/quizzes/:id/publish", requireAdmin, async (request, response) => {
  try {
    const ref = quizzes.doc(request.params.id);
    const snapshot = await ref.get();
    if (!snapshot.exists) return response.status(404).json({ error: "Quiz not found" });
    const quiz = snapshot.data();
    if (!quiz.questions.length) return response.status(400).json({ error: "Add questions before publishing" });
    const status = request.body.publish ? "published" : "draft";
    await ref.update({
      status,
      publishedAt: status === "published" ? new Date().toISOString() : null,
      updatedAt: new Date().toISOString(),
    });
    response.json({ ok: true, status });
  } catch (error) {
    handleError(response, error, "Quiz publishing failed");
  }
});

app.post("/api/admin/quizzes/:id/duplicate", requireAdmin, async (request, response) => {
  try {
    const snapshot = await quizzes.doc(request.params.id).get();
    if (!snapshot.exists) return response.status(404).json({ error: "Quiz not found" });
    const source = snapshot.data();
    const now = new Date().toISOString();
    const ref = quizzes.doc();
    const duplicate = {
      ...source,
      title: `${source.title} (copy)`,
      questions: source.questions.map((q) => ({ ...q, id: crypto.randomUUID(), options: q.options.map((o) => ({ ...o, id: crypto.randomUUID() })) })),
      settings: { ...source.settings, startAt: null, deadline: null },
      status: "draft",
      publishedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await ref.create(duplicate);
    response.status(201).json({ quiz: { id: ref.id, ...duplicate } });
  } catch (error) {
    handleError(response, error, "Quiz could not be duplicated");
  }
});

app.post("/api/admin/quizzes/:id/release-results", requireAdmin, async (request, response) => {
  try {
    const ref = quizzes.doc(request.params.id);
    const snapshot = await ref.get();
    if (!snapshot.exists) return response.status(404).json({ error: "Quiz not found" });
    await ref.update({
      "settings.releaseResults": true,
      updatedAt: new Date().toISOString(),
    });
    const submitted = await attempts.where("quizId", "==", ref.id).where("status", "==", "submitted").get();
    const batches = [];
    for (let index = 0; index < submitted.docs.length; index += 400) {
      const batch = firestore.batch();
      submitted.docs.slice(index, index + 400).forEach((attempt) => {
        batch.update(attempt.ref, { releaseResults: true });
      });
      batches.push(batch.commit());
    }
    await Promise.all(batches);
    response.json({ ok: true, released: submitted.size });
  } catch (error) {
    handleError(response, error, "Quiz results could not be released");
  }
});

app.delete("/api/admin/quizzes/:id", requireAdmin, async (request, response) => {
  try {
    const ref = quizzes.doc(request.params.id);
    const snapshot = await ref.get();
    if (!snapshot.exists) return response.status(404).json({ error: "Quiz not found" });
    if (snapshot.data().status === "published")
      return response.status(409).json({ error: "Unpublish before deleting" });
    const attemptCount = await attempts.where("quizId", "==", ref.id).count().get();
    if (attemptCount.data().count > 0)
      return response.status(409).json({ error: "This quiz has participant records. Unpublish it to stop access; existing results are preserved." });
    await ref.delete();
    response.json({ ok: true });
  } catch (error) {
    handleError(response, error, "Quiz could not be deleted");
  }
});

app.get("/api/quizzes/:id", async (request, response) => {
  try {
    const snapshot = await quizzes.doc(request.params.id).get();
    if (!snapshot.exists || snapshot.data().status !== "published")
      return response.status(404).json({ error: "Quiz link is invalid or unavailable" });
    const quiz = snapshot.data();
    const now = Date.now();
    if (quiz.settings.startAt && now < Date.parse(quiz.settings.startAt))
      return response.status(403).json({ error: "This quiz has not opened yet" });
    response.json({ quiz: publicQuiz(snapshot) });
  } catch (error) {
    handleError(response, error, "Quiz could not be loaded");
  }
});

app.get("/api/quizzes/:id/attempts", async (request, response) => {
  try {
    const email = normalizeEmail(request.query.email);
    if (!validEmail.test(email)) return response.status(400).json({ error: "Enter a valid email address" });
    const token = String(request.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!token) return response.json({ attempt: null });
    const snapshot = await attempts.where("quizId", "==", request.params.id)
      .where("candidateEmail", "==", email).where("resumeTokenHash", "==", tokenDigest(token)).limit(1).get();
    if (snapshot.empty) return response.json({ attempt: null });
    const attemptSnapshot = snapshot.docs[0];
    const attempt = await enforceDeadline(attemptSnapshot.ref, attemptSnapshot.data());
    const output = { ...attempt };
    delete output.questionsSnapshot;
    delete output.resumeTokenHash;
    if (!attempt.releaseResults || attempt.completionStatus === "awaiting_grading") {
      delete output.score;
      delete output.possibleScore;
      delete output.percentage;
      delete output.gradedAnswers;
      delete output.manualGrades;
    }
    response.json({
      attempt: { id: attemptSnapshot.id, ...output },
      answers: attempt.answers || {},
      questions: attempt.questionsSnapshot.map(({ correctOptionIds, correctAnswer, ...q }) => q),
    });
  } catch (error) {
    handleError(response, error, "Participant attempt could not be loaded");
  }
});

app.post("/api/quizzes/:id/attempts", async (request, response) => {
  try {
    const quizRef = quizzes.doc(request.params.id);
    const quizSnapshot = await quizRef.get();
    if (!quizSnapshot.exists || quizSnapshot.data().status !== "published")
      return response.status(404).json({ error: "Quiz is unavailable" });
    const quiz = quizSnapshot.data();
    const email = normalizeEmail(request.body.email);
    const name = String(request.body.fullName || "").trim();
    const resumeToken = String(request.body.resumeToken || "");
    if (!validEmail.test(email) || email.length > 254 || !name || name.length > 120 || request.body.consent !== true)
      return response.status(400).json({ error: "Enter a name, valid email, and acknowledge the data notice" });
    if (resumeToken.length < 32 || resumeToken.length > 128)
      return response.status(400).json({ error: "Candidate session token is invalid" });
    const approved = quiz.settings.access !== "restricted" ||
      quiz.settings.approvedEmails.includes(email);
    if (!approved) return response.status(403).json({ error: "This email is not approved for this quiz" });
    const now = Date.now();
    if (quiz.settings.startAt && now < Date.parse(quiz.settings.startAt)) return response.status(403).json({ error: "This quiz has not opened yet" });
    if (quiz.settings.deadline && now >= Date.parse(quiz.settings.deadline)) return response.status(410).json({ error: "This quiz deadline has passed" });

    const attemptId = quiz.settings.allowMultipleAttempts
      ? tokenDigest(resumeToken)
      : idFor(request.params.id, email);
    const ref = attempts.doc(attemptId);
    let result = await firestore.runTransaction(async (transaction) => {
      const existing = await transaction.get(ref);
      if (existing.exists) {
        const current = existing.data();
        if (current.resumeTokenHash !== tokenDigest(resumeToken))
          throw new Error("You already have an attempt. Reopen using the same browser and email.");
        return { id: ref.id, ...current };
      }
      const orderedQuestions = quiz.questions.map((q) => ({ ...q, ...(quiz.settings.randomizeOptions ? { options: [...q.options].sort(() => Math.random() - 0.5) } : {}) }));
      if (quiz.settings.randomizeQuestions) orderedQuestions.sort(() => Math.random() - 0.5);
      const startMillis = Date.now();
      const nowISO = new Date(startMillis).toISOString();
      const attempt = {
        quizId: request.params.id,
        quizTitle: quiz.title,
        candidateName: name,
        candidateEmail: email,
        consentedAt: nowISO,
        resumeTokenHash: tokenDigest(resumeToken),
        status: "in_progress",
        createdAt: nowISO,
        startAt: nowISO,
        endAt: new Date(Math.min(
          startMillis + quiz.durationSeconds * 1000,
          quiz.settings.deadline ? Date.parse(quiz.settings.deadline) : Infinity,
        )).toISOString(),
        submittedAt: null,
        submissionType: null,
        durationSeconds: quiz.durationSeconds,
        releaseResults: quiz.settings.releaseResults,
        questionsSnapshot: orderedQuestions,
        answers: {},
        activityCounts: { tab_switch: 0, focus_loss: 0, fullscreen_exit: 0, refresh: 0, online: 0, offline: 0 },
      };
      transaction.create(ref, attempt);
      return { id: ref.id, ...attempt };
    });
    result = { id: ref.id, ...(await enforceDeadline(ref, result)) };
    const sanitized = { ...result };
    delete sanitized.questionsSnapshot;
    delete sanitized.answers;
    delete sanitized.resumeTokenHash;
    response.status(201).json({ attempt: sanitized, resumeToken, questions: result.questionsSnapshot.map(({ correctOptionIds, correctAnswer, ...q }) => q) });
  } catch (error) {
    if (error.message.startsWith("You already have an attempt"))
      return response.status(409).json({ error: error.message });
    handleError(response, error, "Quiz attempt could not be started");
  }
});

app.get("/api/attempts/:id", authorizeAttempt, async (request, response) => {
  try {
    const ref = request.attemptRef;
    let attempt = await enforceDeadline(ref, request.attemptData);
    const candidateRecord = { ...attempt };
    delete candidateRecord.questionsSnapshot;
    delete candidateRecord.answers;
    delete candidateRecord.resumeTokenHash;
    if (!attempt.releaseResults || attempt.completionStatus === "awaiting_grading") {
      delete candidateRecord.score;
      delete candidateRecord.possibleScore;
      delete candidateRecord.percentage;
      delete candidateRecord.gradedAnswers;
    }
    const questions = attempt.status === "submitted"
      ? []
      : attempt.questionsSnapshot.map(({ correctOptionIds, correctAnswer, ...q }) => q);
    response.json({ attempt: { id: request.params.id, ...candidateRecord }, questions, answers: attempt.answers || {} });
  } catch (error) {
    handleError(response, error, "Attempt could not be loaded");
  }
});

app.put("/api/attempts/:id/answers", authorizeAttempt, async (request, response) => {
  try {
    if (!request.body.answers || typeof request.body.answers !== "object")
      return response.status(400).json({ error: "Invalid answers" });
    const ref = request.attemptRef;
    const attempt = await enforceDeadline(ref, request.attemptData);
    if (attempt.status !== "in_progress") return response.status(409).json({ error: "Attempt is closed" });
    const allowed = new Set(attempt.questionsSnapshot.map((question) => question.id));
    const answers = {};
    for (const [id, value] of Object.entries(request.body.answers)) {
      if (!allowed.has(id)) continue;
      const question = attempt.questionsSnapshot.find((item) => item.id === id);
      if (question.type === "short") {
        answers[id] = String(value ?? "").slice(0, 5000);
      } else {
        const validOptions = new Set(question.options.map((option) => option.id));
        if (question.type === "multiple") {
          answers[id] = [...new Set(Array.isArray(value) ? value.filter((optionId) => validOptions.has(optionId)) : [])];
        } else {
          answers[id] = typeof value === "string" && validOptions.has(value) ? value : "";
        }
      }
    }
    const result = await firestore.runTransaction(async (transaction) => {
      const currentSnapshot = await transaction.get(ref);
      if (!currentSnapshot.exists) return "missing";
      const current = currentSnapshot.data();
      if (current.status !== "in_progress") return "closed";
      if (Date.now() >= Date.parse(current.endAt)) {
        const score = calculateScore(current.questionsSnapshot, current.answers || {}, current.manualGrades || {});
        transaction.update(ref, {
          ...score,
          submittedAt: new Date().toISOString(),
          submissionType: "automatic",
          status: "submitted",
          completionStatus: score.needsManualGrading ? "awaiting_grading" : "graded",
        });
        return "closed";
      }
      transaction.update(ref, { answers, lastSavedAt: new Date().toISOString() });
      return "saved";
    });
    if (result !== "saved") return response.status(result === "missing" ? 404 : 409).json({ error: "Attempt is closed" });
    response.json({ saved: true });
  } catch (error) {
    handleError(response, error, "Answers could not be saved");
  }
});

app.post("/api/attempts/:id/events", authorizeAttempt, async (request, response) => {
  try {
    const allowedTypes = new Set(["tab_switch", "focus_loss", "fullscreen_exit", "refresh", "online", "offline"]);
    const { type } = request.body;
    if (!allowedTypes.has(type)) return response.status(400).json({ error: "Invalid activity event" });
    const ref = request.attemptRef;
    const snapshot = await ref.get();
    if (!snapshot.exists || snapshot.data().status !== "in_progress")
      return response.status(404).json({ error: "Attempt is not active" });
    await firestore.runTransaction(async (transaction) => {
      const current = await transaction.get(ref);
      if (!current.exists || current.data().status !== "in_progress")
        throw new Error("Attempt is not active");
      transaction.create(ref.collection("events").doc(), {
        type,
        at: new Date().toISOString(),
      });
      transaction.update(ref, {
        [`activityCounts.${type}`]: FieldValue.increment(1),
      });
    });
    response.json({ ok: true });
  } catch (error) {
    if (error.message === "Attempt is not active")
      return response.status(404).json({ error: error.message });
    handleError(response, error, "Activity event could not be recorded");
  }
});

app.post("/api/attempts/:id/submit", authorizeAttempt, async (request, response) => {
  try {
    const ref = request.attemptRef;
    const current = await enforceDeadline(ref, request.attemptData);
    if (current.status === "submitted") return response.json({ attempt: current });
    const type = request.body.type === "automatic" ? "automatic" : "manual";
    const attempt = await finalizeAttempt(ref, type);
    response.json({ attempt: candidateSubmission(attempt, ref.id) });
  } catch (error) {
    handleError(response, error, "Attempt submission failed");
  }
});

app.post("/api/admin/attempts/:id/grade", requireAdmin, async (request, response) => {
  try {
    const ref = attempts.doc(request.params.id);
    const snapshot = await ref.get();
    if (!snapshot.exists || snapshot.data().status !== "submitted")
      return response.status(404).json({ error: "Submitted attempt not found" });
    const attempt = snapshot.data();
    const shortQuestionIds = new Set(
      attempt.questionsSnapshot.filter((question) => question.type === "short").map((question) => question.id),
    );
    const grades = request.body.grades;
    if (!grades || typeof grades !== "object" || Object.keys(grades).some((id) => !shortQuestionIds.has(id)))
      return response.status(400).json({ error: "Invalid manual grades" });
    const questionsById = new Map(attempt.questionsSnapshot.map((question) => [question.id, question]));
    const manualGrades = { ...(attempt.manualGrades || {}) };
    for (const [id, rawPoints] of Object.entries(grades)) {
      const points = Number(rawPoints);
      if (!Number.isFinite(points) || points < 0 || points > questionsById.get(id).points)
        return response.status(400).json({ error: "Grade must be between zero and the question maximum" });
      manualGrades[id] = points;
    }
    const result = calculateScore(attempt.questionsSnapshot, attempt.answers || {}, manualGrades);
    await ref.update({
      manualGrades,
      ...result,
      completionStatus: result.needsManualGrading ? "awaiting_grading" : "graded",
      gradedAt: new Date().toISOString(),
    });
    response.json({ ok: true, score: result.score, possibleScore: result.possibleScore, percentage: result.percentage });
  } catch (error) {
    handleError(response, error, "Manual grading could not be saved");
  }
});

app.get("/api/admin/quizzes/:id/results", requireAdmin, async (request, response) => {
  try {
    const pageSize = 50;
    let query = attempts.where("quizId", "==", request.params.id).orderBy("createdAt", "desc");
    if (typeof request.query.cursor === "string" && request.query.cursor) {
      const cursor = await attempts.doc(request.query.cursor).get();
      if (!cursor.exists || cursor.data().quizId !== request.params.id)
        return response.status(400).json({ error: "Invalid results cursor" });
      query = query.startAfter(cursor);
    }
    const [page, total] = await Promise.all([
      query.limit(pageSize + 1).get(),
      attempts.where("quizId", "==", request.params.id).count().get(),
    ]);
    const hasMore = page.docs.length > pageSize;
    const docs = page.docs.slice(0, pageSize);
    response.json({
      attempts: docs.map(safeAttempt),
      nextCursor: hasMore ? docs.at(-1).id : null,
      pageSize,
      total: total.data().count,
    });
  } catch (error) {
    handleError(response, error, "Quiz results could not be loaded");
  }
});

app.get("/api/admin/quizzes/:id/export.csv", requireAdmin, async (request, response) => {
  try {
    const snapshot = await attempts.where("quizId", "==", request.params.id).orderBy("createdAt", "desc").get();
    const quote = (value) => {
      const text = String(value ?? "");
      const safe = /^[\t\r ]*[=+\-@]/.test(text) ? `'${text}` : text;
      return `"${safe.replaceAll('"', '""')}"`;
    };
    const rows = [["Name", "Email", "Status", "Score", "Possible", "Percentage", "Started", "Submitted", "Time taken (seconds)", "Submission type", "Answers"],
      ...snapshot.docs.map((doc) => {
        const item = doc.data();
        const answerSummary = Object.fromEntries((item.questionsSnapshot || []).map((question) => {
          const answer = item.answers?.[question.id];
          const label = Array.isArray(answer)
            ? answer.map((id) => question.options.find((option) => option.id === id)?.text || id).join(", ")
            : question.options.find((option) => option.id === answer)?.text || answer || "";
          return [question.prompt, label];
        }));
        const timeTaken = item.startAt && item.submittedAt
          ? Math.max(0, Math.round((Date.parse(item.submittedAt) - Date.parse(item.startAt)) / 1000))
          : "";
        return [item.candidateName, item.candidateEmail, item.completionStatus || item.status, item.score, item.possibleScore, item.percentage, item.startAt, item.submittedAt, timeTaken, item.submissionType, JSON.stringify(answerSummary)];
      })];
    response.type("text/csv").attachment("quiz-results.csv").send(rows.map((row) => row.map(quote).join(",")).join("\n"));
  } catch (error) {
    handleError(response, error, "Results export failed");
  }
});

app.get("/api/admin/attempts/:id/events", requireAdmin, async (request, response) => {
  try {
    const snapshot = await attempts.doc(request.params.id).collection("events").orderBy("at", "asc").get();
    response.json(snapshot.docs.map((event) => ({ id: event.id, ...event.data() })));
  } catch (error) {
    handleError(response, error, "Attempt activity could not be loaded");
  }
});

app.use(express.static(path.join(root, "dist")));
app.get("/{*splat}", (_request, response) =>
  response.sendFile(path.join(root, "dist", "index.html")),
);

setInterval(async () => {
  try {
    const expired = await attempts.where("status", "==", "in_progress").where("endAt", "<=", new Date().toISOString()).limit(100).get();
    await Promise.all(expired.docs.map((doc) => finalizeAttempt(doc.ref, "automatic")));
  } catch (error) {
    console.error("Could not finalize expired quiz attempts", error);
  }
}, 15_000).unref();

app.listen(port, () =>
  console.log(`Quiz platform connected to Firestore project ${process.env.FIREBASE_PROJECT_ID || "quiz-8ffe0"} at http://localhost:${port}`),
);
