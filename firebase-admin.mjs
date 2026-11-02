import { applicationDefault, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

const projectId = process.env.FIREBASE_PROJECT_ID || "quiz-8ffe0";
const app =
  getApps()[0] ||
  initializeApp({
    credential: applicationDefault(),
    projectId,
  });

export const firestore = getFirestore(app);
export const firebaseAuth = getAuth(app);
