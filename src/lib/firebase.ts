import { getApp, getApps, initializeApp } from "firebase/app";
import { getAuth } from "firebase/auth";

const firebaseConfig = {
  apiKey: "***REMOVED***",
  authDomain: "quiz-8ffe0.firebaseapp.com",
  projectId: "quiz-8ffe0",
  appId: "1:1085757399568:web:41d2b9db2f2f5ed9946095",
};

const app = getApps().length
  ? getApp()
  : initializeApp(firebaseConfig);

export const auth = getAuth(app);
