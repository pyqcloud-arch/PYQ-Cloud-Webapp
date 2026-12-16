"use client";

import { createElement, Fragment, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { createClient } from "../lib/supabase/client";
import { Lottie } from "lottie-react";
import {
  createUserWithEmailAndPassword,
  GoogleAuthProvider,
  onAuthStateChanged,
  RecaptchaVerifier,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPhoneNumber,
  signInWithPopup,
  signOut as firebaseSignOut,
  updatePassword as firebaseUpdatePassword,
} from "firebase/auth";
import { getFunctions, httpsCallable } from "firebase/functions";
import { createGoogleProvider, getFirebaseApp, getFirebaseAuth } from "../lib/firebase/client";
import { getMembershipAccess } from "../lib/membership/access";
import { membershipCacheExpiry } from "../lib/membership/client-cache";
import { DEFAULT_SOCIAL_IMPACT } from "../lib/social-impact/schema";

const explanationTags = new Set([
  "p", "strong", "b", "em", "i", "ul", "ol", "li", "br",
  "table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td",
]);
const voidExplanationTags = new Set(["br"]);

function decodeExplanationEntities(value) {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (entity, code) => {
    const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
    if (code[0] !== "#") return named[code.toLowerCase()] ?? entity;
    const number = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    try { return number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : entity; } catch { return entity; }
  });
}

function parseExplanationMarkup(markup) {
  const root = { tag: null, children: [] };
  const stack = [root];
  const safeMarkup = markup.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  for (const token of safeMarkup.split(/(<\/?[a-z][^>]*>)/gi)) {
    if (!token) continue;
    const tagMatch = token.match(/^<\s*(\/?)\s*([a-z][\w-]*)\b[^>]*>$/i);
    if (!tagMatch) {
      stack[stack.length - 1].children.push(decodeExplanationEntities(token));
      continue;
    }
    const tag = tagMatch[2].toLowerCase();
    if (!explanationTags.has(tag)) continue;
    if (tagMatch[1]) {
      for (let index = stack.length - 1; index > 0; index -= 1) {
        if (stack[index].tag === tag) { stack.length = index; break; }
      }
    } else {
      const node = { tag, children: [] };
      stack[stack.length - 1].children.push(node);
      if (!voidExplanationTags.has(tag) && !/\/>$/.test(token)) stack.push(node);
    }
  }
  return root;
}

function renderExplanationNode(node, key) {
  if (typeof node === "string") return node;
  if (node.tag === "table") {
    return createElement("div", { key, className: "rich-table-scroll" },
      createElement("table", null, ...node.children.map((child, index) => renderExplanationNode(child, index))));
  }
  return createElement(node.tag, { key }, ...node.children.map((child, index) => renderExplanationNode(child, index)));
}

function RichExplanation({ content }) {
  if (typeof content !== "string" || !content.trim()) return null;
  if (!/<\s*\/?\s*[a-z][^>]*>/i.test(content)) {
    const paragraphs = content.replace(/\r\n?/g, "\n").split(/\n\s*\n/);
    return <div className="rich-explanation rich-explanation-plain">{paragraphs.map((paragraph, paragraphIndex) => <p key={paragraphIndex}>{paragraph.split("\n").map((line, lineIndex) => <Fragment key={lineIndex}>{lineIndex > 0 && <br />}{line}</Fragment>)}</p>)}</div>;
  }
  const parsed = parseExplanationMarkup(content);
  return <div className="rich-explanation">{parsed.children.map((child, index) => renderExplanationNode(child, index))}</div>;
}

function PracticeQuestionText({ content }) {
  if (typeof content !== "string" || !content.trim()) return null;
  if (/<\s*\/?\s*[a-z][^>]*>/i.test(content)) return <RichExplanation content={content} />;

  // PYQs often embed numbered assertions in one paragraph. Put each item on
  // its own line when the text contains a real numbered sequence.
  const numberedItems = [...content.matchAll(/(?:^|\s)(\d{1,2})[.)]\s/g)];
  const hasNumberedSequence = numberedItems.length > 1 && numberedItems.some((item) => item[1] === "1");
  const formatted = hasNumberedSequence
    ? content.replace(/\s+(?=\d{1,2}[.)]\s)/g, "\n").trim()
    : content;
  return <p className="practice-question-text">{formatted}</p>;
}

function questionPreviewText(content) {
  if (typeof content !== "string" || !content.trim()) return "";
  if (!/<\s*\/?\s*[a-z][^>]*>/i.test(content)) return content;
  const flatten = (node) => {
    if (typeof node === "string") return node;
    const children = node.children.map(flatten).join("");
    if (node.tag === "td" || node.tag === "th") return `${children} · `;
    if (node.tag === "tr") return `${children}\n`;
    if (node.tag === "br" || node.tag === "p" || node.tag === "li") return `${children} `;
    return children;
  };
  return flatten(parseExplanationMarkup(content)).replace(/\s*·\s*/g, " · ").replace(/\s+/g, " ").replace(/(?:\s*·\s*)+$/, "").trim();
}

function QuestionCountControl({ id, value, onChange, onDecrease, onIncrease, max = 100 }) {
  return <span className="random-count-control question-count-control">
    <button type="button" aria-label="Decrease question count" onClick={onDecrease}>−</button>
    <input id={id} type="number" min="5" max={max} value={value} onChange={onChange} />
    <button type="button" aria-label="Increase question count" onClick={onIncrease}>＋</button>
  </span>;
}

function PracticeStartButton({ onClick, disabled = false, className = "" }) {
  return <button className={`primary-button full-button practice-start-button ${className}`.trim()} disabled={disabled} onClick={onClick}>Start Practice <span>→</span></button>;
}

const navItems = ["Home", "Tests", "Bookmarks"];
const membershipProtectedScreens = new Set(["Tests", "Test Results", "Test Review", "Practice by Year", "Practice by Subject", "Subject Topics", "Year Questions", "Random Practice", "Mistake Book", "Mistake List", "Practice"]);
const DAILY_QUESTION_GOAL = 15;
const practiceSubjectCatalog = ["Polity", "Economy", "Geography", "History", "Art and Culture", "International relations", "Science and Technology", "Environment", "Current Affairs", "Miscellaneous"];
const subjectAliases = { "polity & governance": "Polity", "economy & social development": "Economy", "history & culture": "History", "environment & ecology": "Environment", "current affairs & ir": "Current Affairs", "science & technology": "Science and Technology" };
const canonicalSubject = (name) => subjectAliases[String(name || "").trim().toLowerCase()] || String(name || "").trim();
const subjectTopicCatalog = { Polity: ["Fundamental Rights (FR)", "Directive Principles of State Policy (DPSP)", "Fundamental Duties (FD)", "Union and its Territory", "Citizenship"] };
const topicAliases = { "Fundamental Rights": "Fundamental Rights (FR)", "Directive Principles of State Policy": "Directive Principles of State Policy (DPSP)", "Fundamental Duties": "Fundamental Duties (FD)" };
const displayTopic = (topic) => topicAliases[topic] || topic;
const formatIndianPhone = (value) => {
  const digits = value.replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "");
  return digits.length === 10 ? `+91 ${digits.slice(0, 5)} ${digits.slice(5)}` : value;
};
const menuItems = ["Practice by Subject", "Practice by Year", "Random Practice", "Mistake Book", "Notes", "Study Timer", "Meditation", "My Habits", "Analytics & Streak", "CSR Activity", "My Profile"];
const subjectIcons = [
  "/figma-assets/feb633d4-461c-4b36-bdbc-5ddbe4f78500-dec74.svg",
  "/figma-assets/feb633d4-461c-4b36-bdbc-5ddbe4f78500-3fc8b.svg",
  "/figma-assets/feb633d4-461c-4b36-bdbc-5ddbe4f78500-d3320.svg",
  "/figma-assets/feb633d4-461c-4b36-bdbc-5ddbe4f78500-2db2c.svg",
  "/figma-assets/feb633d4-461c-4b36-bdbc-5ddbe4f78500-42499.svg",
  "/figma-assets/feb633d4-461c-4b36-bdbc-5ddbe4f78500-667c0.svg",
  "/figma-assets/feb633d4-461c-4b36-bdbc-5ddbe4f78500-2ca6d.svg",
  "/figma-assets/feb633d4-461c-4b36-bdbc-5ddbe4f78500-31327.svg",
  "/figma-assets/feb633d4-461c-4b36-bdbc-5ddbe4f78500-3fda5.svg",
];
const icon = { Home: "⌂", Tests: "▤", Bookmarks: "♧", "Practice by Subject": "▤", "Practice by Year": "▦", "Random Practice": "⤨", "Mistake Book": "⊗", Notes: "▧", "Study Timer": "◷", Meditation: "◉", "My Habits": "☷", "Analytics & Streak": "◌", "CSR Activity": "♡", "My Profile": "♙" };

function notePlainText(value) { return String(value || "").trim(); }

function authFailureMessage(error) {
  const code = String(error?.code || "");
  if (code === "auth/unauthorized-domain") {
    const hostname = typeof window !== "undefined" ? window.location.hostname : "your production domain";
    return `Firebase has not authorized ${hostname}. In Firebase Console, open Authentication → Settings → Authorized domains and add this hostname without https://.`;
  }
  if (code === "auth/email-already-in-use") return "An account already exists with this email. Sign in instead, or reset its password.";
  if (code === "auth/weak-password") return "Choose a stronger password and try again.";
  if (code === "auth/invalid-email") return "Enter a valid email address.";
  if (code === "auth/operation-not-allowed") return "Email and password sign-in is disabled. Enable it in Firebase Authentication → Sign-in method.";
  if (code === "auth/network-request-failed") return "Firebase could not connect. Check your internet connection and try again.";
  if (code === "auth/invalid-credential" || code === "auth/user-not-found" || code === "auth/wrong-password") return "Email or password is incorrect. Check your details or reset your password.";
  if (code === "auth/too-many-requests") return "Too many attempts. Wait a little, then try again.";
  const detail = String(error?.message || "").trim();
  if (code && detail) return `Authentication failed (${code}): ${detail}`;
  if (detail) return detail;
  if (code) return `Authentication failed (${code}). Check the browser console for details.`;
  return "Authentication failed without an error code. Check the browser console and Firebase Authentication settings.";
}

function localDateKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function getTimeBasedGreeting(date = new Date()) {
  const hour = date.getHours();
  if (hour >= 5 && hour < 12) return "Good morning";
  if (hour >= 12 && hour < 17) return "Good afternoon";
  return "Good evening";
}

function qualifiesForStreak(attempts, dayKey) {
  const questions = new Set(attempts.filter((item) => {
    const timestamp = item.attempted_at ? new Date(item.attempted_at) : null;
    return timestamp && !Number.isNaN(timestamp.getTime()) && localDateKey(timestamp) === dayKey && (item.question_id || item.id);
  }).map((item) => String(item.question_id || item.id)));
  return questions.size >= 15;
}

const APP_CACHE_DB = "pyq-cloud-render-cache";
const APP_CACHE_STORE = "snapshots";
let appCacheDbPromise;
function userCacheIdentity(user) {
  if (user?.authProvider === "firebase" && user.firebase_uid) return `firebase:${user.firebase_uid}`;
  if (user?.id) return `supabase:${user.id}`;
  return "";
}
function openAppCacheDb() {
  if (typeof window === "undefined" || !window.indexedDB) return Promise.resolve(null);
  if (!appCacheDbPromise) appCacheDbPromise = new Promise((resolve) => {
    const request = window.indexedDB.open(APP_CACHE_DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(APP_CACHE_STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  });
  return appCacheDbPromise;
}
async function readAppSnapshot() {
  const db = await openAppCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    const request = db.transaction(APP_CACHE_STORE, "readonly").objectStore(APP_CACHE_STORE).get("current");
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => resolve(null);
  });
}
async function writeAppSnapshot(value) {
  const db = await openAppCacheDb();
  if (!db) return;
  await new Promise((resolve) => {
    const transaction = db.transaction(APP_CACHE_STORE, "readwrite");
    transaction.objectStore(APP_CACHE_STORE).put(value, "current");
    transaction.oncomplete = resolve;
    transaction.onerror = resolve;
    transaction.onabort = resolve;
  });
}
async function clearAppSnapshot() {
  const db = await openAppCacheDb();
  if (!db) return;
  await new Promise((resolve) => {
    const transaction = db.transaction(APP_CACHE_STORE, "readwrite");
    transaction.objectStore(APP_CACHE_STORE).delete("current");
    transaction.oncomplete = resolve;
    transaction.onerror = resolve;
    transaction.onabort = resolve;
  });
}

function summarizeAttempts(attempts) {
  const correctCount = attempts.filter((item) => item.is_correct).length;
  const today = localDateKey();
  const perDay = new Map();
  for (const item of attempts) {
    const timestamp = item.attempted_at ? new Date(item.attempted_at) : null;
    const questionId = item.question_id || item.id;
    if (!timestamp || Number.isNaN(timestamp.getTime()) || !questionId) continue;
    const day = localDateKey(timestamp);
    if (!perDay.has(day)) perDay.set(day, new Set());
    perDay.get(day).add(String(questionId));
  }
  // The product's streak rule is 15 answered questions per calendar day.
  const days = [...perDay.entries()].filter(([, questionIds]) => questionIds.size >= 15).map(([day]) => day).sort().reverse();
  const cursor = new Date();
  if (!days.includes(localDateKey(cursor))) cursor.setDate(cursor.getDate() - 1);
  let streak = 0;
  while (days.includes(localDateKey(cursor))) { streak += 1; cursor.setDate(cursor.getDate() - 1); }
  let bestStreak = 0, currentRun = 0, previousDay = null;
  for (const day of [...days].sort()) {
    const date = new Date(`${day}T12:00:00`);
    const previous = previousDay ? new Date(`${previousDay}T12:00:00`) : null;
    currentRun = previous && (date - previous) / 86400000 === 1 ? currentRun + 1 : 1;
    bestStreak = Math.max(bestStreak, currentRun);
    previousDay = day;
  }
  return { attempted: attempts.length, correctCount, correct: attempts.length ? Math.round((correctCount / attempts.length) * 100) : 0, today: perDay.get(today)?.size || 0, streak, bestStreak };
}

const supabase = createClient();
const usesFirebaseAuth = () => Boolean(process.env.NEXT_PUBLIC_FIREBASE_API_KEY);
const wait = (milliseconds) => new Promise((resolve) => window.setTimeout(resolve, milliseconds));

async function fetchAllQuestions() {
  const rows = [];
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    const { data, error } = await supabase.from("questions")
      .select("id, subject, year, topic, prompt, options, correct_option, explanation, question_number")
      .order("year", { ascending: false }).order("question_number", { ascending: true, nullsFirst: false }).order("id", { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    const page = data || [];
    if (!page.length) break;
    rows.push(...page);
    offset += page.length;
  }
  return rows.map((item) => ({ ...item, year: String(item.year), tag: item.topic, answer: item.correct_option }));
}

async function getSupabaseProfileRole(userId) {
  try {
    const { data, error } = await supabase.from("profiles").select("role").eq("id", userId).maybeSingle();
    return !error && data?.role === "admin" ? "admin" : "user";
  } catch {
    return "user";
  }
}

async function syncFirebaseProfile(firebaseUser) {
  let lastError;
  const ensureRole = httpsCallable(getFunctions(getFirebaseApp(), "us-central1"), "ensureSupabaseAuthenticatedRole");
  await ensureRole();
  await firebaseUser.getIdToken(true);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      // Callable claim setup also covers accounts created before the trigger was deployed.
      if (attempt > 0) await firebaseUser.getIdToken(true);
      const { data, error } = await supabase.rpc("ensure_firebase_profile", {
        p_full_name: firebaseUser.displayName || null,
      });
      if (error) throw error;
      const profile = Array.isArray(data) ? data[0] : data;
      if (!profile?.id) throw new Error("The Firebase profile could not be linked to the app database.");
      return {
        id: profile.id,
        firebase_uid: firebaseUser.uid,
        role: profile.role === "admin" ? "admin" : "user",
        email: firebaseUser.email || profile.email || "",
        phone: firebaseUser.phoneNumber || profile.phone || "",
        created_at: profile.created_at,
        full_name: profile.full_name || "",
        user_metadata: {
          ...(profile.user_metadata || {}),
          full_name: profile.user_metadata?.full_name || profile.full_name || firebaseUser.displayName || "",
        },
        authProvider: "firebase",
      };
    } catch (error) {
      lastError = error;
      if (attempt < 7) await wait(750);
    }
  }
  throw lastError || new Error("Could not connect the Firebase account to the app database.");
}

const unauthenticatedScreens = new Set(["Welcome", "Auth", "Phone Auth", "Verify Phone", "Auth Confirmation", "Reset Password", "Reset Email Sent"]);
function hasCompletedOnboarding(user) {
  if (!user?.id) return false;
  return Boolean(user.user_metadata?.onboarding_completed);
}
function needsAccountSettings(user) {
  const fullName = user?.user_metadata?.full_name || user?.full_name || "";
  return Boolean(user?.phone && !String(fullName).trim());
}
function authenticatedLandingScreen(user) {
  if (needsAccountSettings(user)) return "Account Settings";
  return hasCompletedOnboarding(user) ? "Home" : "About You";
}
const builtInMusicTracks = [
  { label: "Cloud Focus", url: "/audio/cloud-soft-focus.wav" },
  { label: "Evening Piano", url: "/audio/cloud-evening-piano.wav" },
  { label: "Classic Focus", url: "/audio/pyq-focus.wav" },
];

const figmaAsset = {
  avatar: "/figma-assets/s2-89e09.png", profile: "/figma-assets/s2-cf8b2.svg", mascot: "/figma-assets-oct-2026/cloudy-cloud.png",
  signal: "/figma-assets/s2-f3c9f.svg", menu: "/figma-assets/s2-0a1ea.svg",
  bell: "/figma-assets/s2-f870f.svg", close: "/figma-assets/s2-15fa7.svg",
  subject: "/figma-assets/s2-0c4b1.svg", year: "/figma-assets/s2-a7a9c.svg",
  random: "/figma-assets/s2-898dc.svg", mistake: "/figma-assets/s2-9883b.svg",
  arrow: "/figma-assets/s2-77f44.svg", resume: "/figma-assets/s2-73f23.svg",
  goal: "/figma-assets/s2-6c2ac.svg", streak: "/figma-assets/s2-cb579.svg",
  solved: "/figma-assets/s2-ac842.svg", accuracy: "/figma-assets/s2-82a0e.svg",
  home: "/figma-assets/s2-21fee.svg", tests: "/figma-assets/s2-e5443.svg",
  bookmarks: "/figma-assets/s2-83656.svg", notes: "/figma-assets/s2-88470.svg",
  timer: "/figma-assets/s2-cf9c1.svg", meditation: "/figma-assets/s2-64f8e.svg",
  habits: "/figma-assets/s2-a7a9c.svg", social: "/figma-assets/s2-4a01d.svg",
};

export default function Page() {
  const [screen, setScreen] = useState("Welcome");
  const screenRef = useRef("Welcome");
  const screenHistoryRef = useRef([]);
  const cacheWriteAllowedRef = useRef(false);
  const exitPromptTimeRef = useRef(0);
  const practiceBackApprovedRef = useRef(false);
  const testSubmitBusyRef = useRef(false);
  const [timeGreeting, setTimeGreeting] = useState("Good evening");
  const [selectedYear, setSelectedYear] = useState("");
  const [testYear, setTestYear] = useState("");
  const [testSubject, setTestSubject] = useState("");
  const [testQuestionCount, setTestQuestionCount] = useState(100);
  const [pendingTest, setPendingTest] = useState(null);
  const [showTestRules, setShowTestRules] = useState(false);
  const [testInProgress, setTestInProgress] = useState(false);
  const [testQuestions, setTestQuestions] = useState([]);
  const [testAnswers, setTestAnswers] = useState({});
  const [testReviewFlags, setTestReviewFlags] = useState([]);
  const [testHistory, setTestHistory] = useState([]);
  const [showQuestionPalette, setShowQuestionPalette] = useState(false);
  const [showSubmitTest, setShowSubmitTest] = useState(false);
  const [showEndPracticeDialog, setShowEndPracticeDialog] = useState(false);
  const [submittedTest, setSubmittedTest] = useState(null);
  const [testReviewIndex, setTestReviewIndex] = useState(0);
  const [testResultFilter, setTestResultFilter] = useState("All");
  const [showTestResultFilters, setShowTestResultFilters] = useState(false);
  const [selectedTopics, setSelectedTopics] = useState([]);
  const [topicQuestionCount, setTopicQuestionCount] = useState(10);
  const [bookmarkSearch, setBookmarkSearch] = useState("");
  const [bookmarkTopic, setBookmarkTopic] = useState("All topics");
  const [bookmarkSort, setBookmarkSort] = useState("Newest");
  const [randomCount, setRandomCount] = useState(25);
  const [includeAttempted, setIncludeAttempted] = useState(true);
  const [randomQuestionDeck, setRandomQuestionDeck] = useState([]);
  const [activeRandomQuestionIds, setActiveRandomQuestionIds] = useState([]);
  const [drawer, setDrawer] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [authReady, setAuthReady] = useState(false);
  const [installPrompt, setInstallPrompt] = useState(null);
  const [isInstalledApp, setIsInstalledApp] = useState(false);
  const [musicSettings, setMusicSettings] = useState({ enabled: false, trackUrl: "", volume: 0.35 });
  const [homeNote, setHomeNote] = useState({ heading: "A note for you", subtitle: "Today is a new day!", text: "Every question that you practice brings you one step closer to your dream." });
  const [musicPlaying, setMusicPlaying] = useState(false);
  const [showMusicPicker, setShowMusicPicker] = useState(false);
  const [showMusicControls, setShowMusicControls] = useState(false);
  const [authEmail, setAuthEmail] = useState("");
  const [phoneNumber, setPhoneNumber] = useState("");
  const [phoneCode, setPhoneCode] = useState("");
  const [phoneBusy, setPhoneBusy] = useState(false);
  const [phoneOtpError, setPhoneOtpError] = useState(false);
  const [phoneOtpErrorMessage, setPhoneOtpErrorMessage] = useState("Incorrect code. Check the code and try again.");
  const [phoneResendCountdown, setPhoneResendCountdown] = useState(30);
  const phoneConfirmationRef = useRef(null);
  const recaptchaVerifierRef = useRef(null);
  const [aboutExamCount, setAboutExamCount] = useState("0");
  const [aboutTargetYear, setAboutTargetYear] = useState("");
  const [accountEmail, setAccountEmail] = useState("");
  const [accountPhone, setAccountPhone] = useState("");
  const [accountEditing, setAccountEditing] = useState(false);
  const [membershipChoice, setMembershipChoice] = useState("Monthly");
  const [membershipPlans, setMembershipPlans] = useState([]);
  const [membershipBusy, setMembershipBusy] = useState(false);
  const [membershipHistory, setMembershipHistory] = useState([]);
  const [activeMembership, setActiveMembership] = useState(null);
  const [socialImpact, setSocialImpact] = useState(DEFAULT_SOCIAL_IMPACT);
  const [socialImpactTab, setSocialImpactTab] = useState("about");
  const [socialImpactLoading, setSocialImpactLoading] = useState(false);
  const [socialImpactError, setSocialImpactError] = useState("");
  const [expandedDonationId, setExpandedDonationId] = useState("");
  const [membershipAccess, setMembershipAccess] = useState({ eligible: false, status: "loading", plan: null, endsAt: null });
  const membershipCacheRef = useRef({ userId: null, expiresAt: 0, access: null, membership: null, promise: null });
  const [profileName, setProfileName] = useState("");
  const [avatarUrl, setAvatarUrl] = useState("");
  const [avatarBusy, setAvatarBusy] = useState(false);
  const avatarInputRef = useRef(null);
  const [editingProfile, setEditingProfile] = useState(false);
  const [authMode, setAuthMode] = useState("signin");
  const [authError, setAuthError] = useState("");
  const [authNotice, setAuthNotice] = useState("");
  const [user, setUser] = useState(null);
  const [notificationOpen, setNotificationOpen] = useState(false);
  const [notifications, setNotifications] = useState([]);
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const [notificationError, setNotificationError] = useState("");
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [notificationBusy, setNotificationBusy] = useState(false);
  const notificationApi = useCallback(async (method = "GET", body) => {
    let accessToken;
    if (usesFirebaseAuth()) accessToken = await getFirebaseAuth().currentUser?.getIdToken();
    else {
      const { data, error } = await supabase.auth.getSession();
      if (error) throw error;
      accessToken = data.session?.access_token;
    }
    if (!accessToken) throw new Error("Sign in again to view notifications.");
    const response = await fetch("/api/notifications", { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` }, body: body ? JSON.stringify(body) : undefined, cache: "no-store" });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "Could not load notifications.");
    return result;
  }, []);
  const refreshNotifications = useCallback(async () => {
    try {
      const result = await notificationApi();
      setNotifications(result.notifications || []);
      setUnreadNotifications(result.unread || 0);
      setNotificationError("");
    } catch (error) {
      if (error.message?.includes("migration")) setNotificationError("Notifications will appear after the notification database migration is applied.");
      else setNotificationError(error.message || "Could not load notifications.");
    }
  }, [notificationApi]);
  const openNotifications = async () => {
    const opening = !notificationOpen;
    setNotificationOpen(opening);
    if (!opening) return;
    setNotificationBusy(true);
    try {
      const result = await notificationApi();
      setNotifications(result.notifications || []);
      if ((result.unread || 0) > 0) {
        await notificationApi("POST", { action: "mark-read" });
        setNotifications((result.notifications || []).map((item) => ({ ...item, read: true })));
      }
      setUnreadNotifications(0);
      setNotificationError("");
      const registration = await navigator.serviceWorker?.getRegistration();
      setPushSubscribed(Boolean(await registration?.pushManager?.getSubscription()));
    } catch (error) {
      setNotificationError(error.message || "Could not load notifications.");
    } finally { setNotificationBusy(false); }
  };
  const enablePushNotifications = async () => {
    const vapidKey = process.env.NEXT_PUBLIC_WEB_PUSH_VAPID_KEY;
    if (!vapidKey) { setNotificationError("Push delivery is not configured yet. Please try again later."); return; }
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) { setNotificationError("This browser does not support push notifications."); return; }
    setPushBusy(true); setNotificationError("");
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") throw new Error(permission === "denied" ? "Notifications are blocked in browser settings." : "Allow notifications to enable push alerts.");
      const registration = await navigator.serviceWorker.ready;
      const existing = await registration.pushManager.getSubscription();
      const subscription = existing || await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(atob(vapidKey.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(vapidKey.length / 4) * 4, "=")), (char) => char.charCodeAt(0)) });
      await notificationApi("POST", { action: "subscribe", subscription: subscription.toJSON() });
      setPushSubscribed(true);
    } catch (error) { setNotificationError(error.message || "Could not enable push notifications."); }
    finally { setPushBusy(false); }
  };
  useEffect(() => {
    fetch("/api/plans", { cache: "no-store" })
      .then((response) => response.ok ? response.json() : { plans: [] })
      .then((result) => {
        const plans = result.plans || [];
        setMembershipPlans(plans);
        if (plans.length && !plans.some((plan) => plan.name.toLowerCase() === membershipChoice.toLowerCase())) {
          setMembershipChoice(plans[0].name);
        }
      })
      .catch(() => setMembershipPlans([]));
  }, []);

  const startMembershipCheckout = async () => {
    if (!user) {
      setToast("Sign in before choosing a membership.");
      go("Welcome");
      return;
    }
    if (membershipAccess.status === "loading") {
      setToast("Checking your current membership. Please wait a moment.");
      return;
    }
    if (membershipAccess.status === "unavailable") {
      setToast("Could not verify your membership. Refresh membership status before paying.");
      return;
    }
    if (membershipAccess.eligible) {
      const planName = membershipAccess.plan?.name || activeMembership?.plan?.name || activeMembership?.plan_key || "current";
      setToast(`You are already subscribed to the ${planName} plan.`);
      return;
    }
    const selectedPlan = membershipPlans.find((plan) => plan.name.toLowerCase() === membershipChoice.toLowerCase());
    if (!selectedPlan) {
      setToast("Choose an available membership plan.");
      return;
    }
    setMembershipBusy(true);
    try {
      let accessToken = null;
      if (user.authProvider === "firebase") accessToken = await getFirebaseAuth().currentUser?.getIdToken();
      else accessToken = (await supabase.auth.getSession()).data.session?.access_token;
      if (!accessToken) throw new Error("Sign in again to continue.");
      const response = await fetch("/api/payments/create-order", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ planId: selectedPlan.id }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not start checkout.");
      if (!window.Razorpay) throw new Error("Razorpay checkout could not load.");
      const checkout = new window.Razorpay({
        key: result.keyId,
        order_id: result.orderId,
        name: "PYQ Cloud",
        description: selectedPlan.name,
        prefill: result.user,
        theme: { color: "#7865f4" },
        handler: async (payment) => {
          const verifyResponse = await fetch("/api/payments/verify", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
            body: JSON.stringify({ ...payment, razorpay_order_id: result.orderId }),
          });
          const verifyResult = await verifyResponse.json();
          if (!verifyResponse.ok) {
            setToast(verifyResult.error || "Payment verification failed.");
            return;
          }
          setToast("Payment successful. Your membership is active.");
          try { await updateUserMetadata({ membership_plan: selectedPlan.name, membership_ends_at: verifyResult.endsAt }); } catch {}
          await refreshMembershipHistory({ force: true });
        },
      });
      checkout.on("payment.failed", async (failure) => {
        const failedOrderId = failure?.error?.metadata?.order_id || result.orderId;
        try {
          await fetch("/api/payments/failure", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
            body: JSON.stringify({ orderId: failedOrderId, paymentId: failure?.error?.metadata?.payment_id || null }),
          });
          await refreshMembershipHistory({ force: true });
        } catch (error) { console.error("Could not update failed payment status", error); }
        setToast(failure?.error?.description || "Payment failed. You can try again.");
      });
      checkout.open();
    } catch (error) { setToast(error.message || "Could not start payment."); }
    finally { setMembershipBusy(false); }
  };
  const refreshMembershipHistory = useCallback(async ({ force = false } = {}) => {
    if (!user?.id) {
      membershipCacheRef.current = { userId: null, expiresAt: 0, access: null, membership: null, promise: null };
      setMembershipHistory([]); setActiveMembership(null);
      setMembershipAccess({ eligible: false, status: "free", plan: null, endsAt: null });
      return;
    }
    const cache = membershipCacheRef.current;
    if (!force && cache.userId === user.id && cache.access && cache.expiresAt > Date.now()) return cache.access;
    if (!force && cache.userId === user.id && cache.promise) return cache.promise;
    setMembershipAccess((current) => current.status !== "loading" ? current : { eligible: false, status: "loading", plan: null, endsAt: null });
    const requestedUserId = user.id;
    const pending = (async () => {
    const controller = new AbortController();
    let rejectOnTimeout;
    const timedOut = new Promise((_, reject) => { rejectOnTimeout = reject; });
    const timeout = window.setTimeout(() => {
      controller.abort();
      rejectOnTimeout(new Error("Membership check timed out. Please refresh to try again."));
    }, 12000);
    const withinDeadline = (operation) => Promise.race([operation, timedOut]);
    const getAccessToken = async (forceRefresh = false) => {
      if (user.authProvider === "firebase") {
        return getFirebaseAuth().currentUser?.getIdToken(forceRefresh);
      }
      let result = forceRefresh
        ? await supabase.auth.refreshSession()
        : await supabase.auth.getSession();
      if (result.error && !forceRefresh) result = await supabase.auth.refreshSession();
      if (result.error) throw result.error;
      let session = result.data.session;
      if (!forceRefresh && session?.expires_at && session.expires_at * 1000 <= Date.now() + 30_000) {
        const refreshed = await supabase.auth.refreshSession();
        if (refreshed.error) throw refreshed.error;
        session = refreshed.data.session;
      }
      return session?.access_token;
    };
    try {
      let accessToken = await withinDeadline(getAccessToken());
      if (!accessToken) accessToken = await withinDeadline(getAccessToken(true));
      if (!accessToken) throw new Error("Sign in again to check your membership.");
      let response = await withinDeadline(fetch("/api/payments/history", { headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store", signal: controller.signal }));
      if (response.status === 401) {
        accessToken = await withinDeadline(getAccessToken(true));
        if (accessToken) response = await withinDeadline(fetch("/api/payments/history", { headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store", signal: controller.signal }));
      }
      const result = await withinDeadline(response.json());
      if (!response.ok) throw new Error(result.error || "Could not load membership and payment history.");
      if (userRef.current?.id !== requestedUserId) return null;
      const membership = result.membership || null;
      const access = getMembershipAccess(membership);
      setMembershipHistory(result.payments || []);
      setActiveMembership(access.eligible ? membership : null);
      setMembershipAccess({ ...access, plan: membership?.plan || null });
      membershipCacheRef.current = { userId: requestedUserId, expiresAt: membershipCacheExpiry(membership, access), access, membership, promise: null };
      if (access.eligible) {
        fetchAllQuestions().then((rows) => {
          if (userRef.current?.id === requestedUserId) setQuestions(rows);
        }).catch((questionError) => console.error("Could not load questions for this membership", questionError));
      }
      return access;
    } catch (error) {
      const requestError = error.name === "AbortError" ? new Error("Membership check timed out. Please refresh to try again.") : error;
      console.error("Could not refresh membership data", requestError);
      if (userRef.current?.id === requestedUserId) {
        membershipCacheRef.current = { userId: requestedUserId, expiresAt: 0, access: null, membership: null, promise: null };
        setMembershipAccess({ eligible: false, status: "unavailable", plan: null, endsAt: null });
        setActiveMembership(null);
      }
      throw requestError;
    } finally {
      window.clearTimeout(timeout);
      if (membershipCacheRef.current.userId === requestedUserId) {
        membershipCacheRef.current = { ...membershipCacheRef.current, promise: null };
      }
    }
    })();
    membershipCacheRef.current = { ...membershipCacheRef.current, userId: requestedUserId, promise: pending };
    return pending;
  }, [user?.id, user?.authProvider]);
  const userRef = useRef(user);
  userRef.current = user;
  const refreshMembershipNow = () => refreshMembershipHistory({ force: true }).catch((error) => setToast(error.message || "Could not refresh membership."));
  useEffect(() => {
    if (!user?.id) { void refreshMembershipHistory(); return; }
    const cache = membershipCacheRef.current;
    if (cache.userId !== user.id || !cache.access || cache.expiresAt <= Date.now()) {
      // Keep any restored result visible while an expired cache is refreshed.
      // This avoids a blocking "Checking Membership" state on app reopen.
      if (cache.userId !== user.id || !cache.access) {
        setMembershipAccess((current) => current.status === "loading" ? current : { eligible: false, status: "loading", plan: null, endsAt: null });
        setMembershipHistory([]);
        setActiveMembership(null);
      }
      void refreshMembershipHistory().catch(() => {});
    }
  }, [user?.id, refreshMembershipHistory]);
  useEffect(() => {
    if (!user?.id) { setNotifications([]); setUnreadNotifications(0); setNotificationOpen(false); return undefined; }
    refreshNotifications();
    const refreshOnReturn = () => { if (document.visibilityState === "visible") refreshNotifications(); };
    window.addEventListener("focus", refreshOnReturn);
    document.addEventListener("visibilitychange", refreshOnReturn);
    const timer = window.setInterval(refreshNotifications, 60000);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refreshOnReturn); document.removeEventListener("visibilitychange", refreshOnReturn); };
  }, [user?.id, refreshNotifications]);
  useEffect(() => {
    if (screen !== "CSR Activity") return undefined;
    const controller = new AbortController();
    setSocialImpactLoading(true);
    setSocialImpactError("");
    fetch("/api/social-impact", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || "Could not load Social Impact content.");
        setSocialImpact({ ...DEFAULT_SOCIAL_IMPACT, ...result });
      })
      .catch((error) => { if (error.name !== "AbortError") setSocialImpactError(error.message || "Could not load Social Impact content."); })
      .finally(() => { if (!controller.signal.aborted) setSocialImpactLoading(false); });
    return () => controller.abort();
  }, [screen]);
  const updateUserMetadata = async (patch) => {
    if (user?.authProvider === "firebase") {
      const { data, error } = await supabase.rpc("update_my_firebase_metadata", { p_patch: patch });
      if (error) throw error;
      const metadata = data || {};
      setUser((current) => current ? { ...current, user_metadata: metadata } : current);
      return { data: { user: { ...user, user_metadata: metadata } }, error: null };
    }
    const result = await supabase.auth.updateUser({ data: { ...(user?.user_metadata || {}), ...patch } });
    if (!result.error && result.data?.user) setUser(result.data.user);
    return result;
  };
  const signOutApp = async () => {
    try {
      cacheWriteAllowedRef.current = false;
      if (usesFirebaseAuth() && getFirebaseAuth().currentUser) await firebaseSignOut(getFirebaseAuth());
      if (!usesFirebaseAuth()) await supabase.auth.signOut();
      await clearAppSnapshot();
      setUser(null);
      setProfileName("");
      setAccountEmail("");
      resetNavigation("Welcome");
    } catch (error) { setToast(error.message || "Could not sign out."); }
  };
  const [authBusy, setAuthBusy] = useState(false);
  const [questions, setQuestions] = useState([]);
  const [practiceCatalog, setPracticeCatalog] = useState(null);
  const [attemptHistory, setAttemptHistory] = useState([]);
  const [questionIndex, setQuestionIndex] = useState(0);
  const [practiceElapsedSeconds, setPracticeElapsedSeconds] = useState(0);
  const [practiceReturnScreen, setPracticeReturnScreen] = useState("Practice by Subject");
  const [reviewQuestionPrompt, setReviewQuestionPrompt] = useState("");
  const [practiceFinished, setPracticeFinished] = useState(false);
  const [selected, setSelected] = useState(null);
  const [answerChecked, setAnswerChecked] = useState(false);
  const [practiceSelections, setPracticeSelections] = useState({});
  const [practiceChecks, setPracticeChecks] = useState({});
  const [eliminated, setEliminated] = useState([]);
  const [bookmarks, setBookmarks] = useState([]);
  const [mistakes, setMistakes] = useState([]);
  const [mistakeSearch, setMistakeSearch] = useState("");
  const [mistakeSort, setMistakeSort] = useState("Newest");
  const [mistakeSubjectFilter, setMistakeSubjectFilter] = useState("All subjects");
  const [mistakeSubjectSelection, setMistakeSubjectSelection] = useState("");
  const [showMistakeSubjectPicker, setShowMistakeSubjectPicker] = useState(false);
  const [showMistakeSubjectOptions, setShowMistakeSubjectOptions] = useState(false);
  const [notes, setNotes] = useState([]);
  const [noteDraft, setNoteDraft] = useState("");
  const [editingNote, setEditingNote] = useState(false);
  const [editingNoteId, setEditingNoteId] = useState(null);
  const [noteMenuId, setNoteMenuId] = useState(null);
  const [draggedNoteId, setDraggedNoteId] = useState(null);
  const noteDragRef = useRef(null);
  const [habits, setHabits] = useState([]);
  const [habitLogs, setHabitLogs] = useState([]);
  const [habitBusy, setHabitBusy] = useState(false);
  const [habitDate, setHabitDate] = useState(() => new Date());
  const [habitDraft, setHabitDraft] = useState("");
  const [habitTargetDraft, setHabitTargetDraft] = useState("1");
  const [habitUnitDraft, setHabitUnitDraft] = useState("time");
  const [editingHabit, setEditingHabit] = useState(null);
  const [habitMenuId, setHabitMenuId] = useState(null);
  const [showHabitForm, setShowHabitForm] = useState(false);
  const [consistencyHabit, setConsistencyHabit] = useState(null);
  const [habitHistory, setHabitHistory] = useState({});
  const [habitHistoryLoading, setHabitHistoryLoading] = useState(false);
  const [seconds, setSeconds] = useState(25 * 60);
  const [focusMinutes, setFocusMinutes] = useState(25);
  const [timerMinutes, setTimerMinutes] = useState(25);
  const [timerDurationDraft, setTimerDurationDraft] = useState("25");
  const [timerRunning, setTimerRunning] = useState(false);
  const [meditationMinutes, setMeditationMinutes] = useState(10);
  const [meditationSeconds, setMeditationSeconds] = useState(10 * 60);
  const [meditationRunning, setMeditationRunning] = useState(false);
  const [mode, setMode] = useState("Pomodoro");
  const [subject, setSubject] = useState("Polity");
  const [toast, setToast] = useState("");
  const [analytics, setAnalytics] = useState({ attempted: 0, correctCount: 0, streak: 0, bestStreak: 0, today: 0 });
  const [showStreakDetails, setShowStreakDetails] = useState(false);
  const savedName = String(profileName || user?.user_metadata?.full_name || "").trim();
  const displayName = savedName;
  const firstName = displayName.trim().split(/\s+/)[0] || "";
  const availableSubjects = [...new Set(questions.map((item) => item.subject).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const availableYears = Array.isArray(practiceCatalog?.years) ? practiceCatalog.years : [];
  const currentExamYear = new Date().getFullYear();
  const targetExamYearOptions = [String(currentExamYear), String(currentExamYear + 1), String(currentExamYear + 2), `After ${currentExamYear + 2}`];
  const habitDateKey = localDateKey(habitDate);
  const isHabitDateToday = habitDateKey === localDateKey();
  const habitMonthKey = `${habitDate.getFullYear()}-${String(habitDate.getMonth() + 1).padStart(2, "0")}`;
  const daysInHabitMonth = new Date(habitDate.getFullYear(), habitDate.getMonth() + 1, 0).getDate();
  const firstHabitWeekday = new Date(habitDate.getFullYear(), habitDate.getMonth(), 1).getDay();
  const attemptedIds = new Set(attemptHistory.map((item) => item.question_id).filter(Boolean));
  const matchingQuestions = questions.filter((item) => subject === "Mixed Practice" || subject === "Timed Test" || canonicalSubject(item.subject).toLowerCase() === canonicalSubject(subject).toLowerCase() || String(item.year) === subject);
  const randomPool = includeAttempted ? matchingQuestions : matchingQuestions.filter((item) => !attemptedIds.has(item.id));
  const topicQuestions = selectedTopics.length ? matchingQuestions.filter((item) => selectedTopics.includes(displayTopic(item.topic || item.tag))) : matchingQuestions;
  const reviewQuestion = reviewQuestionPrompt ? questions.find((item) => item.prompt === reviewQuestionPrompt) : null;
  const questionList = testInProgress && testQuestions.length ? testQuestions : reviewQuestion ? [reviewQuestion] : subject === "Mixed Practice" ? activeRandomQuestionIds.map((id) => randomPool.find((item) => String(item.id ?? item.prompt) === id)).filter(Boolean) : /^\d{4}$/.test(subject) ? topicQuestions : topicQuestions.slice(0, topicQuestionCount);
  const question = questionList[questionIndex % Math.max(questionList.length, 1)] ?? questions[0];
  const practiceQuestionKey = String(question?.id ?? question?.prompt ?? questionIndex);
  const currentPracticeSelection = practiceSelections[practiceQuestionKey] ?? null;
  const currentPracticeChecked = Boolean(practiceChecks[practiceQuestionKey]);
  const displaySelected = testInProgress ? (testAnswers[questionIndex] ?? null) : currentPracticeChecked ? currentPracticeSelection : null;
  const practiceScope = selectedTopics.length === 1 ? selectedTopics[0] : /^\d{4}$/.test(subject) ? `${subject} paper` : subject;
  const savedQuestions = bookmarks.map((prompt) => questions.find((item) => item.prompt === prompt)).filter(Boolean);
  const rawSubjectOptions = practiceCatalog?.subjects || [...practiceSubjectCatalog, ...availableSubjects];
  const normalizedSubjectOptions = [...new Map(rawSubjectOptions
    .map((name) => canonicalSubject(name))
    .filter(Boolean)
    .map((name) => [name.toLocaleLowerCase(), name])).values()];
  const subjectOrder = new Map(practiceSubjectCatalog.map((name, index) => [name.toLocaleLowerCase(), index]));
  const subjectPickerOptions = normalizedSubjectOptions.sort((a, b) => {
    const aOrder = subjectOrder.get(a.toLocaleLowerCase());
    const bOrder = subjectOrder.get(b.toLocaleLowerCase());
    if (aOrder === undefined && bOrder === undefined) return 0;
    if (aOrder === undefined) return 1;
    if (bOrder === undefined) return -1;
    return aOrder - bOrder;
  });
  const subjectTopics = [...new Set([...(subjectTopicCatalog[subject] || []), ...questions.filter((item) => canonicalSubject(item.subject) === canonicalSubject(subject)).map((item) => displayTopic(item.topic || item.tag)).filter(Boolean)])].filter((topic) => questions.some((item) => canonicalSubject(item.subject) === canonicalSubject(subject) && displayTopic(item.topic || item.tag) === topic));
  const bookmarkSubjects = [...new Set(["Polity", "Geography", "Economy", "Environment", "Science & Tech", "History", ...availableSubjects])];
  const bookmarkRanks = new Map(bookmarks.map((prompt, index) => [prompt, index]));
  const filteredSavedQuestions = savedQuestions.filter((item) => item.subject === subject && (bookmarkTopic === "All topics" || item.topic === bookmarkTopic || item.tag === bookmarkTopic) && item.prompt.toLowerCase().includes(bookmarkSearch.toLowerCase())).sort((left, right) => (bookmarkRanks.get(left.prompt) - bookmarkRanks.get(right.prompt)) * (bookmarkSort === "Newest" ? 1 : -1));
  const bookmarkTopics = [...new Set(savedQuestions.filter((item) => item.subject === subject).map((item) => item.topic || item.tag).filter(Boolean))];
  const completedQuestionIds = new Set(attemptHistory.map((item) => item.question_id).filter(Boolean));
  const completedQuestionCount = completedQuestionIds.size;
  const subjectPerformance = practiceSubjectCatalog.map((name) => {
    const subjectQuestions = questions.filter((item) => canonicalSubject(item.subject) === name);
    const bankCount = subjectQuestions.length;
    const subjectAttempts = attemptHistory.filter((item) => canonicalSubject(item.subject || item.questions?.subject) === name);
    const correctCount = subjectAttempts.filter((item) => item.is_correct).length;
    const completedInSubject = new Set(subjectAttempts.map((item) => item.question_id).filter(Boolean)).size;
    return { name, bankCount, attempted: subjectAttempts.length, completed: completedInSubject, correctCount, accuracy: subjectAttempts.length ? Math.round(correctCount / subjectAttempts.length * 100) : 0, completion: bankCount ? Math.min(100, Math.round(completedInSubject / bankCount * 100)) : 0 };
  }).filter((item) => item.bankCount || item.attempted);
  const strongestSubjects = [...subjectPerformance].filter((item) => item.attempted).sort((a,b) => b.accuracy-a.accuracy).slice(0,3);
  const practicedSubjects = subjectPerformance.filter((item) => item.attempted);
  const attentionSubjects = practicedSubjects.length > 1 ? [...practicedSubjects].sort((a,b) => a.accuracy-b.accuracy).slice(0,3) : [];
  const completedPercent = questions.length ? Math.min(100, Math.round(completedQuestionCount / questions.length * 100)) : 0;
  const mistakeSubjectOptions = [...new Set(mistakes.map((prompt) => questions.find((item) => item.prompt === prompt)?.subject).filter(Boolean))];
  const filteredMistakeItems = mistakes.filter((prompt) => {
    const item = questions.find((question) => question.prompt === prompt);
    return prompt.toLowerCase().includes(mistakeSearch.toLowerCase()) && (mistakeSubjectFilter === "All subjects" || item?.subject === mistakeSubjectFilter);
  });
  if (mistakeSort === "Oldest") filteredMistakeItems.reverse();

  const loadUserData = async (activeUser) => {
    if (!activeUser) {
      setBookmarks([]); setNotes([]); setMistakes([]); setHabits([]); setHabitLogs([]); setTestHistory([]); setAttemptHistory([]); setAnalytics(summarizeAttempts([]));
      return;
    }
    const bookmarkLoad = (async () => {
      try {
        let accessToken;
        if (usesFirebaseAuth()) accessToken = await getFirebaseAuth().currentUser?.getIdToken();
        else accessToken = (await supabase.auth.getSession()).data.session?.access_token;
        if (!accessToken) throw new Error("Your sign-in session is unavailable.");
        const response = await fetch("/api/bookmarks", { headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store" });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || "Could not load bookmarks.");
        setBookmarks((result.bookmarks || []).map((item) => item.questions?.prompt).filter(Boolean));
      } catch (error) {
        console.error("Could not load bookmarks", error);
      }
    })();
    const [{ data: savedNotes }, { data: attempts }, { data: habitRows }, { data: habitLogs }] = await Promise.all([
      supabase.from("notes").select("id, content, created_at").eq("user_id", activeUser.id).order("created_at", { ascending: false }),
      supabase.from("question_attempts").select("question_id, is_correct, attempted_at, questions(prompt, subject)").eq("user_id", activeUser.id),
      supabase.from("habits").select("id, name, target_amount, unit").eq("user_id", activeUser.id).eq("active", true).order("created_at"),
      supabase.from("habit_logs").select("habit_id, completed").eq("user_id", activeUser.id).eq("log_date", habitDateKey),
    ]);
    await bookmarkLoad;
    if (habitRows) { const done = new Set((habitLogs ?? []).filter((item) => item.completed).map((item) => item.habit_id)); setHabits(habitRows.map((item) => ({ ...item, done: done.has(item.id) }))); }
    if (habitLogs) setHabitLogs(habitLogs);
    if (savedNotes) {
      const noteOrder = Array.isArray(activeUser.user_metadata?.note_order) ? activeUser.user_metadata.note_order : [];
      const mappedNotes = savedNotes.map((item) => ({ id: item.id, text: item.content, date: new Date(item.created_at).toLocaleDateString("en-IN", { day: "numeric", month: "short" }) }));
      mappedNotes.sort((left, right) => {
        const leftRank = noteOrder.indexOf(left.id); const rightRank = noteOrder.indexOf(right.id);
        if (leftRank < 0 && rightRank < 0) return 0;
        if (leftRank < 0) return 1;
        if (rightRank < 0) return -1;
        return leftRank - rightRank;
      });
      setNotes(mappedNotes);
    }
    if (attempts) {
      setAttemptHistory(attempts);
      setAnalytics(summarizeAttempts(attempts));
      setMistakes([...new Set(attempts.filter((item) => !item.is_correct).map((item) => item.questions?.prompt).filter(Boolean))]);
    }
    const savedTestHistory = Array.isArray(activeUser.user_metadata?.test_history) ? activeUser.user_metadata.test_history.slice(0, 5) : [];
    const historyQuestionIds = [...new Set(savedTestHistory.flatMap((item) => Array.isArray(item.questionIds) ? item.questionIds : []))];
    if (historyQuestionIds.length) {
      const { data: historyQuestions } = await supabase.from("questions")
        .select("id, subject, year, topic, prompt, options, correct_option, explanation, question_number")
        .in("id", historyQuestionIds);
      const questionById = new Map((historyQuestions || []).map((item) => [item.id, { ...item, year: String(item.year), tag: item.topic, answer: item.correct_option }]));
      setTestHistory(savedTestHistory.map((item) => ({
        subject: item.subject, answers: item.answers || {}, reviewFlags: item.reviewFlags || [],
        answered: item.answered || 0, correct: item.correct || 0, incorrect: item.incorrect || 0,
        unanswered: item.unanswered || 0, accuracy: item.accuracy || 0, score: item.score || 0,
        completedAt: item.completedAt, questions: (item.questionIds || []).map((id) => questionById.get(id)).filter(Boolean),
      })));
    } else setTestHistory([]);
  };

  const loadAvatar = async (activeUser) => {
    const path = activeUser?.user_metadata?.avatar_path;
    if (!path) { setAvatarUrl(""); return; }
    const { data, error } = await supabase.storage.from("avatars").createSignedUrl(path, 60 * 60);
    if (!error) setAvatarUrl(data.signedUrl);
  };

  const restoreCachedApp = (cached, startAtHome = false) => {
    const identity = userCacheIdentity(cached?.user);
    if (!cached?.snapshot || !identity || cached.identity !== identity) return false;
    const snapshot = cached.snapshot;
    const savedMembership = snapshot.membershipCache;
    if (savedMembership?.userId === cached.user.id && savedMembership.access) {
      const now = Date.now();
      const cachedMembershipAccess = savedMembership.membership
        ? getMembershipAccess(savedMembership.membership, now)
        : savedMembership.access;
      membershipCacheRef.current = {
        userId: savedMembership.userId,
        expiresAt: savedMembership.expiresAt,
        access: cachedMembershipAccess,
        membership: savedMembership.membership || null,
        promise: null,
      };
      setMembershipAccess({ ...cachedMembershipAccess, plan: savedMembership.membership?.plan || cachedMembershipAccess.plan || null });
      setActiveMembership(cachedMembershipAccess.eligible ? savedMembership.membership || null : null);
      setMembershipHistory(Array.isArray(savedMembership.payments) ? savedMembership.payments : []);
    }
    const restoredScreen = startAtHome
      ? authenticatedLandingScreen(cached.user)
      : typeof snapshot.screen === "string" && !unauthenticatedScreens.has(snapshot.screen) ? snapshot.screen : authenticatedLandingScreen(cached.user);
    screenHistoryRef.current = startAtHome ? [] : Array.isArray(snapshot.screenHistory) ? snapshot.screenHistory.filter((item) => typeof item === "string").slice(-30) : [];
    screenRef.current = restoredScreen;
    setScreen(restoredScreen);
    setUser(cached.user);
    setProfileName(snapshot.profileName || cached.user.user_metadata?.full_name || "");
    setAccountEmail(snapshot.accountEmail || cached.user.email || "");
    setAccountPhone(snapshot.accountPhone || cached.user.phone || "");
    setAboutExamCount(snapshot.aboutExamCount || "0");
    setAboutTargetYear(snapshot.aboutTargetYear || "");
    setAccountEditing(Boolean(snapshot.accountEditing));
    setMembershipChoice(snapshot.membershipChoice || "Monthly");
    setAvatarUrl(snapshot.avatarUrl || "");
    setQuestions(Array.isArray(snapshot.questions) ? snapshot.questions : []);
    setPracticeCatalog(snapshot.practiceCatalog || null);
    setAttemptHistory(Array.isArray(snapshot.attemptHistory) ? snapshot.attemptHistory : []);
    setSelectedYear(snapshot.selectedYear || "");
    setTestYear(snapshot.testYear || "");
    setTestSubject(snapshot.testSubject || "");
    setTestQuestionCount(Number(snapshot.testQuestionCount) || 100);
    setPendingTest(snapshot.pendingTest || null);
    setQuestionIndex(Number(snapshot.questionIndex) || 0);
    setPracticeElapsedSeconds(Number(snapshot.practiceElapsedSeconds) || 0);
    setPracticeReturnScreen(snapshot.practiceReturnScreen || "Practice by Subject");
    setReviewQuestionPrompt(snapshot.reviewQuestionPrompt || "");
    setPracticeFinished(Boolean(snapshot.practiceFinished));
    setSelected(snapshot.selected ?? null);
    setAnswerChecked(Boolean(snapshot.answerChecked));
    setPracticeSelections(snapshot.practiceSelections || {});
    setPracticeChecks(snapshot.practiceChecks || {});
    setEliminated(Array.isArray(snapshot.eliminated) ? snapshot.eliminated : []);
    setBookmarks(Array.isArray(snapshot.bookmarks) ? snapshot.bookmarks : []);
    setMistakes(Array.isArray(snapshot.mistakes) ? snapshot.mistakes : []);
    setMistakeSearch(snapshot.mistakeSearch || "");
    setMistakeSort(snapshot.mistakeSort || "Newest");
    setMistakeSubjectFilter(snapshot.mistakeSubjectFilter || "All subjects");
    setNotes(Array.isArray(snapshot.notes) ? snapshot.notes : []);
    setHabits(Array.isArray(snapshot.habits) ? snapshot.habits : []);
    setHabitLogs(Array.isArray(snapshot.habitLogs) ? snapshot.habitLogs : []);
    setHabitDate(snapshot.habitDate ? new Date(snapshot.habitDate) : new Date());
    setHabitHistory(snapshot.habitHistory || {});
    setTestHistory(Array.isArray(snapshot.testHistory) ? snapshot.testHistory : []);
    setTestQuestions(Array.isArray(snapshot.testQuestions) ? snapshot.testQuestions : []);
    setTestAnswers(snapshot.testAnswers || {});
    setTestReviewFlags(Array.isArray(snapshot.testReviewFlags) ? snapshot.testReviewFlags : []);
    setTestInProgress(Boolean(snapshot.testInProgress));
    setSubmittedTest(snapshot.submittedTest || null);
    setTestReviewIndex(Number(snapshot.testReviewIndex) || 0);
    setTestResultFilter(snapshot.testResultFilter || "All");
    setSelectedTopics(Array.isArray(snapshot.selectedTopics) ? snapshot.selectedTopics : []);
    setTopicQuestionCount(Number(snapshot.topicQuestionCount) || 10);
    setBookmarkSearch(snapshot.bookmarkSearch || "");
    setBookmarkTopic(snapshot.bookmarkTopic || "All topics");
    setBookmarkSort(snapshot.bookmarkSort || "Newest");
    setRandomCount(Number(snapshot.randomCount) || 25);
    setIncludeAttempted(snapshot.includeAttempted !== false);
    setRandomQuestionDeck(Array.isArray(snapshot.randomQuestionDeck) ? snapshot.randomQuestionDeck : []);
    setActiveRandomQuestionIds(Array.isArray(snapshot.activeRandomQuestionIds) ? snapshot.activeRandomQuestionIds : []);
    setSeconds(Number(snapshot.seconds) || 25 * 60);
    setFocusMinutes(Number(snapshot.focusMinutes) || 25);
    setTimerMinutes(Number(snapshot.timerMinutes) || 25);
    setTimerDurationDraft(snapshot.timerDurationDraft || "25");
    setTimerRunning(Boolean(snapshot.timerRunning));
    setMeditationMinutes(Number(snapshot.meditationMinutes) || 10);
    setMeditationSeconds(Number(snapshot.meditationSeconds) || 600);
    setMeditationRunning(Boolean(snapshot.meditationRunning));
    setMode(snapshot.mode || "Pomodoro");
    setSubject(snapshot.subject || "Polity");
    setAnalytics(snapshot.analytics || summarizeAttempts(snapshot.attemptHistory || []));
    setHomeNote(snapshot.homeNote || { heading: "A note for you", subtitle: "Today is a new day!", text: "Every question that you practice brings you one step closer to your dream." });
    setMusicSettings(snapshot.musicSettings || { enabled: false, trackUrl: "", volume: 0.35 });
    setDrawer(false);
    setShowQuestionPalette(false); setShowSubmitTest(false); setShowTestRules(false); setShowEndPracticeDialog(false);
    setNoteMenuId(null); setShowMistakeSubjectPicker(false); setShowMistakeSubjectOptions(false);
    setAuthReady(true);
    return true;
  };

  useEffect(() => {
    const updateGreeting = () => setTimeGreeting(getTimeBasedGreeting());
    updateGreeting();
    const greetingInterval = window.setInterval(updateGreeting, 60_000);
    return () => window.clearInterval(greetingInterval);
  }, []);

  useEffect(() => {
    if (!showMistakeSubjectOptions) return;
    const closeOptions = (event) => {
      if (!event.target.closest(".mistake-subject-panel")) setShowMistakeSubjectOptions(false);
    };
    requestAnimationFrame(() => document.getElementById("mistake-subject-options")?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
    document.addEventListener("pointerdown", closeOptions);
    return () => document.removeEventListener("pointerdown", closeOptions);
  }, [showMistakeSubjectOptions]);

  useEffect(() => {
    const requestedScreen = new URLSearchParams(window.location.search).get("screen");
    const query = new URLSearchParams(window.location.search);
    const standalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
    const appSessionKey = "pyq-app-open-session-v1";
    let startInstalledAppAtHome = false;
    if (standalone) {
      try {
        startInstalledAppAtHome = window.sessionStorage.getItem(appSessionKey) !== "active";
        window.sessionStorage.setItem(appSessionKey, "active");
      } catch { startInstalledAppAtHome = true; }
    }
    if (query.get("reset") === "complete") {
      setAuthMode("signin");
      setAuthNotice("Your password was reset. Sign in with your new password.");
    }
    setHydrated(true);
    const appSnapshotPromise = readAppSnapshot();
    if (usesFirebaseAuth()) {
      try {
        const currentFirebaseUser = getFirebaseAuth().currentUser;
        if (currentFirebaseUser) appSnapshotPromise.then((cached) => {
          if (active && getFirebaseAuth().currentUser?.uid === currentFirebaseUser.uid) {
            cacheWriteAllowedRef.current = true;
            restoreCachedApp(cached, startInstalledAppAtHome);
          }
        });
      } catch { /* Auth listener below handles initialization when Firebase is not ready yet. */ }
    }
    fetch("/api/settings/catalog", { cache: "no-store" }).then((response) => response.ok ? response.json() : null).then((value) => {
      if (value && Array.isArray(value.subjects) && Array.isArray(value.years)) setPracticeCatalog(value);
    }).catch(() => {});
    setIsInstalledApp(standalone);
    let active = true;
    let authListener = null;
    let firebaseUnsubscribe = () => {};
    if (usesFirebaseAuth()) {
      try {
        resetNavigation(requestedScreen === "Auth" ? "Auth" : "Welcome");
        firebaseUnsubscribe = onAuthStateChanged(getFirebaseAuth(), async (firebaseUser) => {
          if (!active) return;
          if (!firebaseUser) {
            cacheWriteAllowedRef.current = false;
            void clearAppSnapshot();
            setUser(null);
            setAccountEmail("");
            setAccountPhone("");
            resetNavigation(requestedScreen === "Auth" ? "Auth" : "Welcome");
            setAuthReady(true);
            return;
          }
          const cachedApp = await appSnapshotPromise;
          if (!active) return;
          cacheWriteAllowedRef.current = true;
          const restoredFromCache = restoreCachedApp(cachedApp, startInstalledAppAtHome);
          if (firebaseUser.email && !firebaseUser.emailVerified && !firebaseUser.phoneNumber) {
            setUser(null);
            setAuthEmail(firebaseUser.email);
            setAuthReady(true);
            resetNavigation("Auth Confirmation");
            return;
          }
          try {
            const firebaseProfile = await syncFirebaseProfile(firebaseUser);
            if (!active) return;
            setUser(firebaseProfile);
            setProfileName(firebaseProfile.user_metadata.full_name || firebaseUser.displayName || "");
            setAuthEmail(firebaseProfile.email);
            setAccountEmail(firebaseProfile.email);
            setAccountPhone(firebaseProfile.phone);
            setAuthError("");
            loadAvatar(firebaseProfile);
            if (new URLSearchParams(window.location.search).get("next") === "/admin" || firebaseProfile.role === "admin") {
              window.location.replace("/admin");
              return;
            }
            const landingScreen = authenticatedLandingScreen(firebaseProfile);
            if (landingScreen === "Account Settings") {
              setAccountEditing(true);
              resetNavigation(landingScreen);
            } else if (!restoredFromCache) resetNavigation(landingScreen);
            setAuthReady(true);
            window.setTimeout(() => loadUserData(firebaseProfile), 0);
          } catch (error) {
            console.error("Firebase profile sync failed:", error);
            setAuthReady(true);
            if (!restoredFromCache) {
              setAuthError("Firebase sign-in is waiting for its Supabase profile and role setup. Try again shortly.");
              setToast("Could not connect your Firebase account to your Supabase profile.");
            }
          }
        });
      } catch (error) {
        console.error("Firebase Auth initialization failed:", error);
        setAuthReady(true);
      }
    } else {
      supabase.auth.getSession().then(async ({ data }) => {
        if (!active) return;
        const sessionUser = data.session?.user ?? null;
        cacheWriteAllowedRef.current = Boolean(sessionUser);
        const cachedApp = await appSnapshotPromise;
        if (!active) return;
        const restoredFromCache = sessionUser ? restoreCachedApp(cachedApp, startInstalledAppAtHome) : false;
        const sessionProfileRole = sessionUser ? await getSupabaseProfileRole(sessionUser.id) : "user";
        if (!active) return;
        const resolvedSessionUser = sessionUser ? { ...sessionUser, role: sessionProfileRole } : null;
        setUser(resolvedSessionUser);
        setProfileName(resolvedSessionUser?.user_metadata?.full_name ?? "");
        setAccountEmail(resolvedSessionUser?.email ?? "");
        setAccountPhone(resolvedSessionUser?.phone ?? "");
        if (resolvedSessionUser && (new URLSearchParams(window.location.search).get("next") === "/admin" || resolvedSessionUser.role === "admin")) window.location.replace("/admin");
        else if (resolvedSessionUser) {
          const landingScreen = requestedScreen === "Reset Password" ? "Reset Password" : authenticatedLandingScreen(resolvedSessionUser);
          if (landingScreen === "Account Settings") { setAccountEditing(true); resetNavigation(landingScreen); }
          else if (!restoredFromCache) resetNavigation(landingScreen);
        }
        else resetNavigation(requestedScreen === "Auth" || requestedScreen === "Reset Password" ? requestedScreen : "Welcome");
        setAuthReady(true);
        loadAvatar(resolvedSessionUser);
        loadUserData(resolvedSessionUser);
      }).catch(() => {
        if (!active) return;
        setUser(null);
        resetNavigation(requestedScreen === "Auth" || requestedScreen === "Reset Password" ? requestedScreen : "Welcome");
        setAuthReady(true);
      });
      const { data } = supabase.auth.onAuthStateChange((_event, session) => {
        const nextUser = session?.user ?? null;
        setUser(nextUser ? { ...nextUser, role: "user" } : null);
        loadAvatar(nextUser);
        if (nextUser) { setAuthEmail(nextUser.email ?? ""); setProfileName(nextUser.user_metadata?.full_name ?? ""); }
        setAccountEmail(nextUser?.email ?? "");
        if (nextUser?.phone) setAccountPhone(nextUser.phone);
        if (nextUser) window.setTimeout(async () => {
          if (!active) return;
          const role = await getSupabaseProfileRole(nextUser.id);
          if (!active) return;
          setUser((current) => current?.id === nextUser.id ? { ...current, role } : current);
          if (_event === "SIGNED_IN") {
            if (role === "admin") { window.location.replace("/admin"); return; }
            const landingScreen = authenticatedLandingScreen({ ...nextUser, role });
            if (landingScreen === "Account Settings") setAccountEditing(true);
            resetNavigation(landingScreen);
          }
        }, 0);
        if (_event === "PASSWORD_RECOVERY") resetNavigation("Reset Password");
        else if (_event === "SIGNED_IN") {
          if (new URLSearchParams(window.location.search).get("next") === "/admin") { window.location.replace("/admin"); return; }
        }
        else if (_event === "SIGNED_OUT") { membershipCacheRef.current = { userId: null, expiresAt: 0, access: null, membership: null, promise: null }; setMembershipAccess({ eligible: false, status: "free", plan: null, endsAt: null }); void clearAppSnapshot(); resetNavigation("Welcome"); }
        if (_event === "SIGNED_OUT") cacheWriteAllowedRef.current = false;
        else if (_event === "SIGNED_IN") cacheWriteAllowedRef.current = true;
        if (_event === "SIGNED_IN" || _event === "SIGNED_OUT") setAuthReady(true);
        window.setTimeout(() => loadUserData(nextUser), 0);
      });
      authListener = data;
    }
    const onInstall = (event) => { event.preventDefault(); setInstallPrompt(event); };
    const onInstalled = () => { setInstallPrompt(null); setIsInstalledApp(true); setToast("PYQ Cloud was added to your home screen."); };
    fetch("/api/settings/music", { cache: "no-store" }).then((result) => result.ok ? result.json() : null).then((settings) => { if (settings) setMusicSettings(settings); }).catch(() => {});
    fetch("/api/settings/home-note", { cache: "no-store" }).then((result) => result.ok ? result.json() : null).then((settings) => { if (settings?.heading && settings?.text) setHomeNote(settings); }).catch(() => {});
    const onDisplayModeChange = (event) => setIsInstalledApp(event.matches || window.navigator.standalone === true);
    const displayMode = window.matchMedia("(display-mode: standalone)");
    displayMode.addEventListener?.("change", onDisplayModeChange);
    window.addEventListener("beforeinstallprompt", onInstall);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      active = false;
      authListener?.subscription?.unsubscribe();
      firebaseUnsubscribe();
      window.removeEventListener("beforeinstallprompt", onInstall);
      window.removeEventListener("appinstalled", onInstalled);
      displayMode.removeEventListener?.("change", onDisplayModeChange);
    };
  }, []);

  useEffect(() => {
    if (!cacheWriteAllowedRef.current || !authReady || !user || unauthenticatedScreens.has(screen)) return;
    const identity = userCacheIdentity(user);
    if (!identity) return;
    const snapshot = {
      screen, screenHistory: screenHistoryRef.current, profileName, accountEmail, accountPhone,
      aboutExamCount, aboutTargetYear, accountEditing, membershipChoice, avatarUrl, questions, practiceCatalog,
      attemptHistory, selectedYear, testYear, testSubject, testQuestionCount, pendingTest, questionIndex, practiceElapsedSeconds, practiceReturnScreen, reviewQuestionPrompt, practiceFinished,
      selected, answerChecked, practiceSelections, practiceChecks, eliminated, bookmarks, mistakes, mistakeSearch,
      mistakeSort, mistakeSubjectFilter, notes, habits, habitLogs, habitDate: habitDate.toISOString(), habitHistory,
      testHistory, testQuestions, testAnswers, testReviewFlags, testInProgress, submittedTest, testReviewIndex,
      testResultFilter, selectedTopics, topicQuestionCount, bookmarkSearch, bookmarkTopic, bookmarkSort, randomCount, includeAttempted,
      randomQuestionDeck, activeRandomQuestionIds,
      seconds, focusMinutes, timerMinutes, timerDurationDraft, timerRunning, meditationMinutes, meditationSeconds,
      meditationRunning, mode, subject, analytics, homeNote, musicSettings,
      membershipCache: membershipCacheRef.current.access ? {
        userId: membershipCacheRef.current.userId,
        expiresAt: membershipCacheRef.current.expiresAt,
        access: membershipCacheRef.current.access,
        membership: membershipCacheRef.current.membership,
        payments: membershipHistory,
      } : null,
    };
    const timeout = window.setTimeout(() => {
      void writeAppSnapshot({ identity, user, snapshot });
    }, 180);
    return () => window.clearTimeout(timeout);
  }, [authReady, user, screen, profileName, accountEmail, accountPhone, aboutExamCount, aboutTargetYear, accountEditing,
    membershipChoice, avatarUrl, questions, practiceCatalog, attemptHistory, selectedYear, testYear, testSubject, testQuestionCount, pendingTest, questionIndex, practiceElapsedSeconds,
    practiceReturnScreen, reviewQuestionPrompt, practiceFinished, selected, answerChecked, practiceSelections,
    practiceChecks, eliminated, bookmarks, mistakes, mistakeSearch, mistakeSort, mistakeSubjectFilter, notes, habits,
    habitLogs, habitDate, habitHistory, testHistory, testQuestions, testAnswers, testReviewFlags, testInProgress,
    submittedTest, testReviewIndex, testResultFilter, selectedTopics, topicQuestionCount, bookmarkSearch, bookmarkTopic, bookmarkSort, membershipHistory,
    randomCount, includeAttempted, randomQuestionDeck, activeRandomQuestionIds, seconds, focusMinutes, timerMinutes, timerDurationDraft, timerRunning,
    meditationMinutes, meditationSeconds, meditationRunning, mode, subject, analytics, homeNote, musicSettings,
    membershipAccess, activeMembership]);
  useEffect(() => {
    if (!hydrated) return undefined;
    if (!user) {
      setHabits((items) => items.length ? [] : items);
      setHabitLogs((items) => items.length ? [] : items);
      return undefined;
    }
    let active = true;
    supabase.from("habit_logs").select("habit_id, completed").eq("user_id", user.id).eq("log_date", habitDateKey).then(({ data }) => {
      if (!active || !data) return;
      const done = new Set(data.filter((item) => item.completed).map((item) => item.habit_id));
      setHabits((items) => items.map((habit) => ({ ...habit, done: done.has(habit.id) })));
    });
    return () => { active = false; };
  }, [user, habitDateKey, hydrated, habitLogs]);
  useEffect(() => {
    if (!consistencyHabit) return undefined;
    let active = true;
    setHabitHistoryLoading(true);
    const applyHistory = (rows) => {
      if (!active) return;
      setHabitHistory(Object.fromEntries(rows.map((row) => [String(row.log_date).slice(0, 10), Boolean(row.completed)])));
      setHabitHistoryLoading(false);
    };
    if (!user) { setHabitHistory({}); setHabitHistoryLoading(false); return () => { active = false; }; }
    const monthStart = `${habitMonthKey}-01`;
    const monthEnd = `${habitMonthKey}-${String(daysInHabitMonth).padStart(2, "0")}`;
    supabase.from("habit_logs").select("log_date, completed").eq("user_id", user.id).eq("habit_id", consistencyHabit.id).gte("log_date", monthStart).lte("log_date", monthEnd).then(({ data, error }) => {
      if (!active) return;
      if (error) { setHabitHistory({}); setToast("Could not load habit history"); }
      else applyHistory(data ?? []);
      setHabitHistoryLoading(false);
    });
    return () => { active = false; };
  }, [consistencyHabit, habitMonthKey, daysInHabitMonth, user, habitLogs]);
  useEffect(() => { setAnalytics(summarizeAttempts(attemptHistory)); }, [attemptHistory]);
  useEffect(() => {
    if (!timerRunning) return undefined;
    const id = window.setInterval(() => setSeconds((value) => {
      if (mode === "Stopwatch") return value + 1;
      if (value <= 1) { setTimerRunning(false); return 0; }
      return value - 1;
    }), 1000);
    return () => window.clearInterval(id);
  }, [timerRunning, mode]);
  useEffect(() => {
    if (screen !== "Practice" || testInProgress) return undefined;
    setPracticeElapsedSeconds(0);
    const id = window.setInterval(() => setPracticeElapsedSeconds((value) => value + 1), 1000);
    return () => window.clearInterval(id);
  }, [screen, testInProgress, questionIndex]);
  useEffect(() => {
    if (screen !== "Practice") return;
    const frame = window.requestAnimationFrame(() => {
      const practicePage = document.querySelector(".practice-page");
      if (practicePage) practicePage.scrollTop = 0;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [screen, questionIndex]);
  useEffect(() => {
    const savedFocusMinutes = Number(user?.user_metadata?.focus_duration_minutes || 25);
    if (Number.isInteger(savedFocusMinutes) && savedFocusMinutes >= 1 && savedFocusMinutes <= 999) { setFocusMinutes(savedFocusMinutes); setTimerMinutes(savedFocusMinutes); setTimerDurationDraft(String(savedFocusMinutes)); setSeconds(savedFocusMinutes * 60); }
  }, [user]);
  useEffect(() => {
    if (!meditationRunning) return undefined;
    const id = window.setInterval(() => setMeditationSeconds((value) => {
      if (value <= 1) { setMeditationRunning(false); setToast("Meditation complete. Take this calm with you."); return 0; }
      return value - 1;
    }), 1000);
    return () => window.clearInterval(id);
  }, [meditationRunning]);
  useEffect(() => {
    if (screen !== "Verify Phone" || phoneResendCountdown <= 0) return undefined;
    const id = window.setInterval(() => setPhoneResendCountdown((value) => Math.max(0, value - 1)), 1000);
    return () => window.clearInterval(id);
  }, [screen, phoneResendCountdown > 0]);
  useEffect(() => {
    if (!toast) return undefined;
    const id = window.setTimeout(() => setToast(""), 2600);
    return () => window.clearTimeout(id);
  }, [toast]);

  const resetNavigation = (next) => {
    screenHistoryRef.current = [];
    exitPromptTimeRef.current = 0;
    screenRef.current = next;
    setScreen(next);
  };
  useEffect(() => {
    if (authReady && !user && !unauthenticatedScreens.has(screen)) resetNavigation("Welcome");
  }, [authReady, user, screen]);
  const go = (next, { skipCurrentHistory = false } = {}) => {
    if (membershipProtectedScreens.has(next) && !membershipAccess.eligible) {
      if (membershipAccess.status === "loading" && user?.id) {
        setToast("Checking your membership…");
        refreshMembershipHistory().then((access) => {
          if (access?.eligible) go(next, { skipCurrentHistory });
          else go("Subscription", { skipCurrentHistory: true });
        }).catch(() => go("Subscription", { skipCurrentHistory: true }));
        return;
      }
      if (membershipAccess.status === "loading") setToast("Checking your membership. Please try again in a moment.");
      else if (membershipAccess.status === "unavailable") setToast("Could not verify your membership. Refresh and try again.");
      else setToast("An active membership is required. Choose a plan to continue.");
      if (screenRef.current !== "Subscription") go("Subscription", { skipCurrentHistory: true });
      return;
    }
    const current = screenRef.current;
    if (next !== current) {
      if (!skipCurrentHistory) screenHistoryRef.current.push(current);
      exitPromptTimeRef.current = 0;
      window.history.pushState({ pyqScreen: next }, "", window.location.href);
      screenRef.current = next;
      setScreen(next);
    }
    setDrawer(false); setSelected(null); setAnswerChecked(false); setEliminated([]); if (next === "Practice") setPracticeFinished(false);
  };
  useEffect(() => {
    if (!membershipProtectedScreens.has(screen) || membershipAccess.eligible || membershipAccess.status === "loading") return;
    screenHistoryRef.current = [];
    screenRef.current = "Subscription";
    setScreen("Subscription");
  }, [screen, membershipAccess.eligible, membershipAccess.status]);
  const confirmEndPractice = () => {
    setShowEndPracticeDialog(false);
    practiceBackApprovedRef.current = true;
    window.history.back();
  };
  useEffect(() => {
    const handleBack = () => {
      if (drawer || showMusicPicker || showQuestionPalette || showSubmitTest || showTestRules || (showEndPracticeDialog && !practiceBackApprovedRef.current)) {
        setDrawer(false); setShowMusicPicker(false); setShowQuestionPalette(false); setShowSubmitTest(false); setShowTestRules(false); setShowEndPracticeDialog(false);
        window.history.pushState({ pyqScreen: screenRef.current }, "", window.location.href);
        return;
      }
      if (screenRef.current === "Practice" && !practiceBackApprovedRef.current) {
        setShowEndPracticeDialog(true);
        window.history.pushState({ pyqPracticeGuard: true }, "", window.location.href);
        return;
      }
      practiceBackApprovedRef.current = false;
      const previousScreen = screenHistoryRef.current.pop();
      if (previousScreen) {
        const endingPractice = screenRef.current === "Practice";
        screenRef.current = previousScreen;
        setScreen(previousScreen);
        setSelected(null); setAnswerChecked(false); setEliminated([]);
        if (endingPractice) {
          setQuestionIndex(0); setPracticeElapsedSeconds(0); setPracticeFinished(false); setReviewQuestionPrompt("");
          setTimerRunning(false); setTestInProgress(false); setTestQuestions([]); setTestAnswers({}); setTestReviewFlags([]);
        }
        return;
      }
      if (screenRef.current !== "Home") return;
      const now = Date.now();
      if (now - exitPromptTimeRef.current < 2000) {
        exitPromptTimeRef.current = 0;
        return;
      }
      exitPromptTimeRef.current = now;
      setToast("Press back again to exit");
      window.history.pushState({ pyqBackGuard: true }, "", window.location.href);
    };
    window.addEventListener("popstate", handleBack);
    return () => window.removeEventListener("popstate", handleBack);
  }, [drawer, showMusicPicker, showQuestionPalette, showSubmitTest, showTestRules, showEndPracticeDialog]);
  useEffect(() => {
    window.history.pushState({ pyqBackGuard: true }, "", window.location.href);
  }, []);
  useEffect(() => {
    const root = document.documentElement;
    let scheduledFrame = 0;
    let delayedUpdates = [];
    const updateViewportHeight = () => {
      const height = window.visualViewport?.height || window.innerHeight;
      if (height > 0) root.style.setProperty("--app-viewport-height", `${Math.round(height)}px`);
    };
    const syncViewportHeight = () => {
      window.cancelAnimationFrame(scheduledFrame);
      delayedUpdates.forEach(window.clearTimeout);
      updateViewportHeight();
      scheduledFrame = window.requestAnimationFrame(updateViewportHeight);
      delayedUpdates = [100, 350].map((delay) => window.setTimeout(updateViewportHeight, delay));
    };
    syncViewportHeight();
    window.addEventListener("resize", syncViewportHeight);
    window.addEventListener("orientationchange", syncViewportHeight);
    window.addEventListener("pageshow", syncViewportHeight);
    window.addEventListener("popstate", syncViewportHeight);
    window.visualViewport?.addEventListener("resize", syncViewportHeight);
    return () => {
      window.cancelAnimationFrame(scheduledFrame);
      delayedUpdates.forEach(window.clearTimeout);
      window.removeEventListener("resize", syncViewportHeight);
      window.removeEventListener("orientationchange", syncViewportHeight);
      window.removeEventListener("pageshow", syncViewportHeight);
      window.removeEventListener("popstate", syncViewportHeight);
      window.visualViewport?.removeEventListener("resize", syncViewportHeight);
    };
  }, []);
  const toggleMusic = async () => {
    const audio = document.getElementById("pyq-background-music");
    if (!audio || !musicSettings.enabled) return setToast("Background music is currently turned off.");
    if (musicPlaying) { audio.pause(); setMusicPlaying(false); return; }
    try { audio.volume = Math.max(0, Math.min(1, Number(musicSettings.volume) || 0.35)); await audio.play(); setMusicPlaying(true); }
    catch { setToast("Tap again to allow background music to play."); }
  };
  const chooseMusicTrack = (track) => {
    const audio = document.getElementById("pyq-background-music");
    if (audio) { audio.pause(); audio.src = track.url; audio.load(); }
    setMusicSettings((settings) => ({ ...settings, trackUrl: track.url, enabled: true }));
    setMusicPlaying(false); setShowMusicPicker(false); setToast(`${track.label} selected. Tap Focus music to play.`);
  };
  const recordPracticeAnswer = (index) => {
    if (!user) return setToast("Sign in to save your progress.");
    if (!question.id) return setToast("This question is not available in the Supabase question bank.");
    supabase.from("question_attempts").insert({ user_id: user.id, question_id: question.id, selected_option: index, is_correct: index === question.answer }).select("question_id,is_correct,attempted_at,questions(prompt,subject)").single().then(({ data, error }) => {
      if (error) { setToast("Could not save this answer. Your stats were not updated."); return; }
      if (data) {
        setAttemptHistory((history) => [...history, data]);
        if (!data.is_correct && data.questions?.prompt) setMistakes((items) => items.includes(data.questions.prompt) ? items : [...items, data.questions.prompt]);
      }
    });
  };
  const chooseAnswer = (index) => {
    if (eliminated.includes(index)) return;
    if (testInProgress) { setTestAnswers((answers) => ({ ...answers, [questionIndex]: index })); return; }
    if (currentPracticeChecked) return;
    setSelected(index);
    setPracticeSelections((answers) => ({ ...answers, [practiceQuestionKey]: index }));
  };
  const checkPracticeAnswer = () => {
    const answer = currentPracticeSelection ?? selected;
    if (answer === null || currentPracticeChecked) return;
    setAnswerChecked(true);
    setPracticeChecks((checks) => ({ ...checks, [practiceQuestionKey]: true }));
    recordPracticeAnswer(answer);
  };
  const eliminateOption = (index) => {
    if (eliminated.includes(index)) {
      setEliminated((value) => value.filter((item) => item !== index));
      return;
    }
    if (question.options.length - eliminated.length <= 1) {
      window.alert("At least one option must remain.");
      return;
    }
    setEliminated((value) => [...value, index]);
  };
  const startConfiguredTest = (scope, count, duration) => {
    if (!membershipAccess.eligible) { go("Tests"); return; }
    testSubmitBusyRef.current = false;
    const pool = questions.filter((item) => canonicalSubject(item.subject).toLowerCase() === canonicalSubject(scope).toLowerCase() || String(item.year) === scope);
    if (!pool.length) { setToast(`No questions are available for ${scope} yet`); return; }
    const selectedQuestions = pool.slice(0, count);
    setSubject(scope); setTestQuestions(selectedQuestions); setTestAnswers({}); setTestReviewFlags([]);
    setSubmittedTest(null); setQuestionIndex(0); setSelected(null); setAnswerChecked(false); setPracticeSelections({}); setPracticeChecks({}); setEliminated([]);
    setPracticeFinished(false); setTestInProgress(true); setShowQuestionPalette(false); setShowSubmitTest(false);
    setMode("Countdown"); setSeconds(duration); setTimerRunning(true); go("Practice");
  };
  const requestTestStart = (scope, count, duration) => {
    const availableCount = questions.filter((item) => canonicalSubject(item.subject).toLowerCase() === canonicalSubject(scope).toLowerCase() || String(item.year) === scope).length;
    const actualCount = Math.min(count, availableCount);
    const actualDuration = duration === count * 60 ? actualCount * 60 : duration;
    setPendingTest({ scope, count: actualCount, duration: actualDuration });
    setShowTestRules(true);
  };
  const submitTest = async () => {
    if (!testQuestions.length || testSubmitBusyRef.current) return;
    if (!user) { setToast("Sign in to save your test results to your account."); return; }
    testSubmitBusyRef.current = true;
    const answered = Object.keys(testAnswers).length;
    const correct = testQuestions.reduce((total, item, index) => total + (testAnswers[index] === item.answer ? 1 : 0), 0);
    const incorrect = answered - correct;
    const completedAt = new Date().toISOString();
    const result = { subject, questions: testQuestions, answers: testAnswers, reviewFlags: testReviewFlags, answered, correct, incorrect, unanswered: testQuestions.length - answered, accuracy: answered ? Math.round(correct / answered * 100) : 0, score: Number((correct * 2 - incorrect * (2 / 3)).toFixed(2)), completedAt };
    let currentUser = user;
    if (user?.authProvider !== "firebase") {
      const { data: authData, error: authError } = await supabase.auth.getUser();
      if (authError || !authData.user) { testSubmitBusyRef.current = false; setToast("Your sign-in session expired. Sign in again to save this test."); return; }
      currentUser = authData.user;
    }
    if (!currentUser) { testSubmitBusyRef.current = false; setToast("Sign in again to save this test."); return; }
    const currentHistory = Array.isArray(currentUser.user_metadata?.test_history) ? currentUser.user_metadata.test_history : [];
    const savedResult = {
      subject, questionIds: testQuestions.map((item) => item.id), answers: testAnswers, reviewFlags: testReviewFlags,
      answered, correct, incorrect, unanswered: testQuestions.length - answered,
      accuracy: result.accuracy, score: result.score, completedAt,
    };
    try {
      const { error: saveError } = await updateUserMetadata({ test_history: [savedResult, ...currentHistory].slice(0, 5) });
      if (saveError) throw saveError;
    } catch { testSubmitBusyRef.current = false; setToast("Could not save this test to your account. Please try again."); return; }
    setSubmittedTest(result); setTestResultFilter("All"); setShowTestResultFilters(false); setTestHistory((history) => [result, ...history].slice(0, 5));
    screenHistoryRef.current = ["Tests"];
    setShowSubmitTest(false); setShowQuestionPalette(false); setTimerRunning(false); setTestInProgress(false); go("Test Results", { skipCurrentHistory: true });
  };
  useEffect(() => { if (testInProgress && seconds === 0) submitTest(); }, [testInProgress, seconds]);
  const nextQuestion = () => {
    if (testInProgress) {
      if (questionIndex + 1 >= questionList.length) { setShowSubmitTest(true); return; }
      setQuestionIndex((value) => value + 1); setEliminated([]); return;
    }
    if (questionIndex + 1 >= questionList.length) { setPracticeFinished(true); setTimerRunning(false); setTestInProgress(false); setSelected(null); setAnswerChecked(false); setEliminated([]); return; }
    setQuestionIndex((value) => value + 1); setSelected(null); setAnswerChecked(false); setEliminated([]);
  };
  const openHabitForm = (habit = null) => {
    setEditingHabit(habit);
    setHabitDraft(habit?.name ?? "");
    setHabitTargetDraft(String(habit?.target_amount ?? 1));
    setHabitUnitDraft(habit?.unit ?? "time");
    setHabitMenuId(null);
    setShowHabitForm(true);
  };
  const closeHabitForm = () => { setShowHabitForm(false); setEditingHabit(null); setHabitDraft(""); };
  const saveHabit = async () => {
    if (!user) return setToast("Sign in to save your habits.");
    const name = habitDraft.trim();
    const target = Math.max(1, Math.min(999, Number.parseInt(habitTargetDraft, 10) || 1));
    const unit = habitUnitDraft.trim() || "time";
    if (!name) return;
    if (habits.some((item) => item.id !== editingHabit?.id && item.name.trim().toLowerCase() === name.toLowerCase())) return setToast("That habit already exists");
    setHabitBusy(true);
    if (editingHabit) {
      const { data, error } = await supabase.from("habits").update({ name, target_amount: target, unit }).eq("id", editingHabit.id).eq("user_id", user.id).select("id, name, target_amount, unit").single();
      if (error) { setHabitBusy(false); return setToast("Could not update habit"); }
      setHabits((items) => items.map((item) => item.id === editingHabit.id ? { ...item, ...data } : item));
    } else {
      const { data, error } = await supabase.from("habits").insert({ user_id: user.id, name, target_amount: target, unit }).select("id, name, target_amount, unit").single();
      if (error) { setHabitBusy(false); return setToast(error.code === "23505" ? "That habit already exists" : "Could not save habit"); }
      setHabits((items) => [...items, { ...data, done: false }]);
    }
    setHabitBusy(false);
    closeHabitForm();
    setToast(editingHabit ? "Habit updated" : "Habit added");
  };
  const deleteHabit = async (habit) => {
    if (!user) return setToast("Sign in to update your habits.");
    setHabitMenuId(null);
    setHabitBusy(true);
    const { error } = await supabase.from("habits").update({ active: false }).eq("id", habit.id).eq("user_id", user.id);
    if (error) { setHabitBusy(false); return setToast("Could not remove habit"); }
    setHabits((items) => items.filter((item) => item.id !== habit.id));
    if (consistencyHabit?.id === habit.id) setConsistencyHabit(null);
    setHabitBusy(false);
    setToast("Habit removed");
  };
  const setHabitCompletion = async (habit, completed) => {
    if (!user) return setToast("Sign in to update your habits.");
    if (habit.done === completed || habitBusy) return;
    const previous = habit.done;
    setHabits((items) => items.map((item) => item.id === habit.id ? { ...item, done: completed } : item));
    setHabitBusy(true);
    const result = await supabase.from("habit_logs").upsert({ user_id: user.id, habit_id: habit.id, log_date: habitDateKey, completed, amount: completed ? 1 : 0 }, { onConflict: "user_id,habit_id,log_date" });
    setHabitBusy(false);
    if (result.error) { setHabits((items) => items.map((item) => item.id === habit.id ? { ...item, done: previous } : item)); setToast("Could not sync habit update"); }
  };
  const openNoteEditor = (note = null) => {
    setNoteDraft(note?.text || "");
    setEditingNoteId(note?.id ?? null);
    setNoteMenuId(null);
    setEditingNote(true);
  };
  const saveNoteOrder = async (items) => {
    if (!user) return;
    const note_order = items.map((item) => item.id);
    try { const { error } = await updateUserMetadata({ note_order }); if (error) throw error; }
    catch { setToast("Could not save note order."); }
  };
  const moveNote = (sourceId, targetId) => {
    if (sourceId === targetId) return;
    const from = notes.findIndex((item) => String(item.id) === String(sourceId));
    const to = notes.findIndex((item) => String(item.id) === String(targetId));
    if (from < 0 || to < 0 || from === to) return;
    const next = [...notes];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    setNotes(next);
    void saveNoteOrder(next);
  };
  const startNoteDrag = (event, noteId) => {
    if (event.pointerType === "mouse" || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    noteDragRef.current = { id: noteId, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, moved: false };
    setDraggedNoteId(noteId);
  };
  const moveNoteDrag = (event) => {
    const drag = noteDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 6) return;
    drag.moved = true;
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-note-id]");
    const targetId = target?.getAttribute("data-note-id");
    if (targetId !== null && targetId !== undefined) moveNote(drag.id, targetId);
  };
  const endNoteDrag = (event) => {
    if (!noteDragRef.current || noteDragRef.current.pointerId !== event.pointerId) return;
    noteDragRef.current = null;
    setDraggedNoteId(null);
  };
  const finishNativeNoteDrag = () => { noteDragRef.current = null; setDraggedNoteId(null); };
  const closeNoteEditor = () => {
    setEditingNote(false);
    setEditingNoteId(null);
    setNoteDraft("");
  };
  useEffect(() => {
    if (!editingNote) return;
    const closeOnEscape = (event) => { if (event.key === "Escape") closeNoteEditor(); };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [editingNote]);
  useEffect(() => { setShowMusicControls(false); setShowMusicPicker(false); }, [screen]);
  const saveNote = async () => {
    const content = noteDraft.trim();
    if (!content) return;
    if (!user) return setToast("Sign in to save your notes.");
    if (editingNoteId !== null) {
      const { error } = await supabase.from("notes").update({ content }).eq("id", editingNoteId).eq("user_id", user.id);
      if (error) return setToast("Could not update note. Please try again.");
      setNotes((value) => value.map((item) => item.id === editingNoteId ? { ...item, text: content } : item));
      closeNoteEditor();
      setToast("Note updated");
      return;
    }
    const { data, error } = await supabase.from("notes").insert({ user_id: user.id, content }).select("id, content, created_at").single();
    if (error) return setToast("Could not save note. Please try again.");
    const nextNotes = [{ id: data.id, text: data.content, date: new Date(data.created_at).toLocaleDateString("en-IN", { day: "numeric", month: "short" }) }, ...notes];
    setNotes(nextNotes);
    await saveNoteOrder(nextNotes);
    closeNoteEditor();
    setToast("Note synced to your account");
  };
  const deleteNote = async (note) => {
    const title = notePlainText(note.text).split("\n")[0].slice(0, 42) || "this note";
    if (!window.confirm(`Delete “${title}”?`)) { setNoteMenuId(null); return; }
    if (!user) { setNoteMenuId(null); return setToast("Sign in to delete your notes."); }
    const { error } = await supabase.from("notes").delete().eq("id", note.id).eq("user_id", user.id);
    if (error) { setNoteMenuId(null); return setToast("Could not delete note"); }
    const nextNotes = notes.filter((item) => item.id !== note.id);
    setNotes(nextNotes);
    await saveNoteOrder(nextNotes);
    setNoteMenuId(null);
    setToast("Note deleted");
  };
  const startPractice = (name, reviewPrompt = "") => {
    if (!membershipAccess.eligible) { go("Practice by Subject"); return; }
    setActiveRandomQuestionIds([]);
    setPracticeReturnScreen(screen === "Mistake List" ? "Mistake Book" : screen === "Random Practice" || screen === "Practice by Year" ? screen : "Practice by Subject");
    setReviewQuestionPrompt(reviewPrompt); setQuestionIndex(0); setSubject(name); setPracticeFinished(false);
    setPracticeElapsedSeconds(0); setTimerRunning(false); setTestInProgress(false); setTestQuestions([]); setTestAnswers({}); setTestReviewFlags([]);
    setSelected(null); setAnswerChecked(false); setPracticeSelections({}); setPracticeChecks({}); setEliminated([]); setShowQuestionPalette(false); setShowSubmitTest(false);
    go("Practice");
  };
  const startRandomPractice = () => {
    const getId = (item) => String(item.id ?? item.prompt ?? "");
    const eligible = questions.filter((item) => (includeAttempted || !attemptedIds.has(item.id)) && getId(item));
    if (!eligible.length) { setToast("No questions are available for Random Practice yet."); return; }

    const shuffle = (items) => {
      const shuffled = [...items];
      for (let index = shuffled.length - 1; index > 0; index -= 1) {
        const swapIndex = Math.floor(Math.random() * (index + 1));
        [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
      }
      return shuffled;
    };
    const eligibleIds = [...new Set(eligible.map(getId))];
    const eligibleSet = new Set(eligibleIds);
    const activeDeck = [...new Set(randomQuestionDeck)].filter((id) => eligibleSet.has(id));
    const deckSet = new Set(activeDeck);
    const newIds = shuffle(eligibleIds.filter((id) => !deckSet.has(id)));
    let deck = [...activeDeck, ...newIds];
    const setSize = Math.min(Math.max(1, randomCount), eligibleIds.length);
    const selectedIds = deck.splice(0, setSize);

    // If the remaining deck is shorter than the selected set size, top it up
    // from a newly shuffled cycle while excluding this set's questions.
    if (selectedIds.length < setSize) {
      const selected = new Set(selectedIds);
      const refillCycle = shuffle(eligibleIds);
      const refill = refillCycle.filter((id) => !selected.has(id));
      const needed = setSize - selectedIds.length;
      const refillIds = refill.slice(0, needed);
      selectedIds.push(...refillIds);
      const newlySelected = new Set(refillIds);
      deck = refillCycle.filter((id) => !newlySelected.has(id));
    }

    setRandomQuestionDeck(deck);
    setActiveRandomQuestionIds(selectedIds);
    setPracticeReturnScreen("Random Practice");
    setReviewQuestionPrompt(""); setQuestionIndex(0); setSubject("Mixed Practice"); setPracticeFinished(false);
    setPracticeElapsedSeconds(0); setTimerRunning(false); setTestInProgress(false); setTestQuestions([]); setTestAnswers({}); setTestReviewFlags([]);
    setSelected(null); setAnswerChecked(false); setPracticeSelections({}); setPracticeChecks({}); setEliminated([]); setShowQuestionPalette(false); setShowSubmitTest(false);
    go("Practice");
  };
  const toggleBookmark = async () => {
    if (!user) return setToast("Sign in to save bookmarks.");
    const saved = bookmarks.includes(question.prompt);
    if (!question.id) return setToast("This question is not available in the Supabase question bank.");
    try {
      let accessToken;
      if (usesFirebaseAuth()) accessToken = await getFirebaseAuth().currentUser?.getIdToken();
      else {
        const { data, error } = await supabase.auth.getSession();
        if (error) throw error;
        accessToken = data.session?.access_token;
      }
      if (!accessToken) throw new Error("Your sign-in session expired. Sign in and try again.");
      const response = await fetch("/api/bookmarks", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        cache: "no-store",
        body: JSON.stringify({ questionId: question.id, saved: !saved }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Bookmark sync failed. Please try again.");
      setBookmarks((value) => result.saved
        ? value.includes(question.prompt) ? value : [question.prompt, ...value]
        : value.filter((item) => item !== question.prompt));
    } catch (error) {
      console.error("Could not sync bookmark", error);
      setToast(error.message || "Bookmark sync failed. Please try again.");
    }
  };
  const reportQuestion = async (reportedQuestion) => {
    if (!user) { setToast("Sign in to report a question."); return false; }
    if (!reportedQuestion?.id) { setToast("This question is not linked to the question bank and cannot be reported."); return false; }
    try {
      let accessToken;
      if (usesFirebaseAuth()) accessToken = await getFirebaseAuth().currentUser?.getIdToken();
      else {
        const { data, error } = await supabase.auth.getSession();
        if (error) throw error;
        accessToken = data.session?.access_token;
      }
      if (!accessToken) throw new Error("Sign in again to report this question.");
      const response = await fetch("/api/question-reports", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        cache: "no-store",
        body: JSON.stringify({ questionId: reportedQuestion.id }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Could not send this report.");
      setToast(result.alreadyReported ? "You already reported this question." : "Question reported for admin review.");
      return true;
    } catch (error) {
      setToast(error.message || "Could not send this report.");
      return false;
    }
  };
  const submitAuth = async (event) => {
    event.preventDefault();
    setAuthError("");
    setAuthNotice("");
    setAuthBusy(true);
    const formData = new FormData(event.currentTarget);
    const email = String(formData.get("email") ?? "").trim().toLowerCase();
    const password = String(formData.get("password") ?? "");
    if (authMode === "signup" && password !== String(formData.get("confirmPassword") ?? "")) {
      setAuthBusy(false);
      return setAuthError("The passwords don’t match. Check both fields and try again.");
    }
    try {
      if (usesFirebaseAuth()) {
        const credential = authMode === "signup"
          ? await createUserWithEmailAndPassword(getFirebaseAuth(), email, password)
          : await signInWithEmailAndPassword(getFirebaseAuth(), email, password);
        if (authMode === "signup") {
          const continueUrl = new URL("/", window.location.origin);
          continueUrl.searchParams.set("screen", "Auth Confirmation");
          try {
            await sendEmailVerification(credential.user, { url: continueUrl.toString(), handleCodeInApp: false });
          } catch (verificationError) {
            console.error("[auth] Account created, but verification email failed", { code: verificationError?.code, message: verificationError?.message });
            setAuthBusy(false);
            setAuthEmail(email);
            setAuthNotice(`Your account was created, but Firebase could not send the verification email. ${authFailureMessage(verificationError)} You can try “Resend confirmation email” below.`);
            go("Auth Confirmation");
            return;
          }
          setAuthNotice(`We sent a verification link to ${email}. Verify your address, then return here to continue.`);
          setAuthBusy(false);
          setAuthEmail(email);
          go("Auth Confirmation");
          return;
        }
        setAuthBusy(false);
        setAuthEmail(email);
        setToast("You’re signed in");
        return;
      }

      const result = authMode === "signup"
        ? await supabase.auth.signUp({ email, password, options: { emailRedirectTo: `${window.location.origin}/` } })
        : await supabase.auth.signInWithPassword({ email, password });
      if (result.error) { setAuthBusy(false); return setAuthError(result.error.message); }
      if (authMode === "signup" && !result.data.session) {
        setAuthBusy(false);
        setAuthNotice(`We sent a confirmation link to ${email}. Open it to activate your account, then come back here to sign in.`);
        go("Auth Confirmation");
        return;
      }
      const signedInUser = result.data.user;
      const role = signedInUser ? await getSupabaseProfileRole(signedInUser.id) : "user";
      const resolvedUser = signedInUser ? { ...signedInUser, role } : null;
      if (resolvedUser) setUser(resolvedUser);
      setAuthEmail(email);
      setAuthBusy(false);
      setToast(authMode === "signup" ? "Account created" : "You’re signed in");
      if (new URLSearchParams(window.location.search).get("next") === "/admin" || role === "admin") { window.location.replace("/admin"); return; }
      const landingScreen = authenticatedLandingScreen(resolvedUser);
      if (landingScreen === "Account Settings") setAccountEditing(true);
      resetNavigation(landingScreen);
    } catch (error) {
      console.error("[auth] Authentication failed", { code: error?.code, message: error?.message });
      setAuthBusy(false);
      return setAuthError(authFailureMessage(error));
    }
  };
  const resendSignupConfirmation = async () => {
    setAuthBusy(true);
    setAuthError("");
    try {
      if (usesFirebaseAuth()) {
        const firebaseUser = getFirebaseAuth().currentUser;
        if (!firebaseUser) throw new Error("Sign in again to request a verification email.");
        await sendEmailVerification(firebaseUser);
        setAuthNotice(`A new verification link was sent to ${authEmail.trim().toLowerCase()}.`);
        return;
      }
      const { error } = await supabase.auth.resend({ type: "signup", email: authEmail.trim().toLowerCase() });
      if (error) throw error;
      setAuthNotice(`A new confirmation link was sent to ${authEmail.trim().toLowerCase()}.`);
    } catch (error) { setAuthError(error.message || "Could not resend the confirmation email. Try again shortly."); }
    finally { setAuthBusy(false); }
  };
  const confirmFirebaseEmail = async () => {
    if (!usesFirebaseAuth()) {
      setAuthMode("signin");
      setAuthError("");
      setAuthNotice("");
      go("Auth");
      return;
    }
    setAuthBusy(true);
    setAuthError("");
    try {
      const firebaseUser = getFirebaseAuth().currentUser;
      if (!firebaseUser) throw new Error("Sign in again with your email and password, then verify your address.");
      await firebaseUser.reload();
      if (!firebaseUser.emailVerified) throw new Error("Your email is not verified yet. Open the confirmation link, then try again.");
      await firebaseUser.getIdToken(true);
      const firebaseProfile = await syncFirebaseProfile(firebaseUser);
      setUser(firebaseProfile);
      setProfileName(firebaseProfile.user_metadata.full_name || firebaseUser.displayName || "");
      setAuthEmail(firebaseProfile.email);
      setAccountEmail(firebaseProfile.email);
      setAccountPhone(firebaseProfile.phone);
      loadAvatar(firebaseProfile);
      await loadUserData(firebaseProfile);
      go("About You");
    } catch (error) {
      setAuthError(error.message || "Could not verify your email yet. Try again shortly.");
    } finally {
      setAuthBusy(false);
    }
  };
  const sendPasswordReset = async (event) => {
    event.preventDefault();
    setAuthBusy(true);
    setAuthError("");
    setAuthNotice("");
    const email = authEmail.trim().toLowerCase();
    try {
      const redirectUrl = new URL("/", window.location.origin);
      redirectUrl.searchParams.set("screen", "Auth");
      redirectUrl.searchParams.set("reset", "complete");
      if (usesFirebaseAuth()) await sendPasswordResetEmail(getFirebaseAuth(), email, { url: redirectUrl.toString(), handleCodeInApp: false });
      else {
        const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: redirectUrl.toString() });
        if (error) throw error;
      }
      setAuthEmail(email);
      setAuthNotice(`If an account exists for ${email}, we sent a password reset link.`);
      go("Reset Email Sent");
    } catch (error) { setAuthError(error.message || "Could not send a reset link. Check your connection and try again."); }
    finally { setAuthBusy(false); }
  };
  const updatePassword = async (event) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const password = String(formData.get("newPassword") ?? "");
    if (password !== String(formData.get("confirmPassword") ?? "")) return setAuthError("The passwords don’t match. Check both fields and try again.");
    setAuthBusy(true);
    setAuthError("");
    try {
      if (usesFirebaseAuth()) {
        const firebaseUser = getFirebaseAuth().currentUser;
        if (!firebaseUser) throw new Error("Open the password reset link again to continue.");
        await firebaseUpdatePassword(firebaseUser, password);
      } else {
        const { error } = await supabase.auth.updateUser({ password });
        if (error) throw error;
      }
      setAuthBusy(false);
      setAuthError("");
      setToast("Password updated. You’re signed in.");
      go(user?.user_metadata?.full_name ? "Home" : "About You");
    } catch (error) { setAuthError(error.message || "Could not update your password. Request a fresh reset link and try again."); setAuthBusy(false); }
  };
  const signInWithGoogle = async () => {
    try {
      const next = new URLSearchParams(window.location.search).get("next");
      const redirectTo = new URL("/", window.location.origin);
      if (next === "/admin") redirectTo.searchParams.set("next", "/admin");
      if (usesFirebaseAuth()) await signInWithPopup(getFirebaseAuth(), createGoogleProvider());
      else {
        const { error } = await supabase.auth.signInWithOAuth({ provider: "google", options: { redirectTo: redirectTo.toString() } });
        if (error) throw error;
      }
    } catch (error) { setToast(error?.message || "Google sign-in could not be completed."); }
  };
  const sendPhoneCode = async (event) => {
    event?.preventDefault?.();
    const phone = phoneNumber.trim().replace(/[\s()-]/g, "");
    if (!/^\+91\d{10}$/.test(phone)) return setToast("Enter a valid 10-digit Indian mobile number.");
    setPhoneBusy(true);
    try {
      if (usesFirebaseAuth()) {
        const firebaseAuth = getFirebaseAuth();
        recaptchaVerifierRef.current?.clear();
        recaptchaVerifierRef.current = new RecaptchaVerifier(firebaseAuth, "recaptcha-container", { size: "invisible" });
        phoneConfirmationRef.current = await signInWithPhoneNumber(firebaseAuth, phone, recaptchaVerifierRef.current);
        setPhoneNumber(phone);
        setPhoneCode("");
        setPhoneOtpError(false);
        setPhoneOtpErrorMessage("Incorrect code. Check the code and try again.");
        setPhoneResendCountdown(30);
        go("Verify Phone");
        return;
      }
      const { error } = await supabase.auth.signInWithOtp({ phone, options: { shouldCreateUser: true } });
      if (error) throw error;
      setPhoneNumber(phone);
      setPhoneCode("");
      setPhoneOtpError(false);
      setPhoneOtpErrorMessage("Incorrect code. Check the code and try again.");
      setPhoneResendCountdown(30);
      go("Verify Phone");
    } catch (error) {
      const message = String(error?.message || "");
      if (/unsupported phone provider|phone provider.*disabled/i.test(message)) {
        setToast("Phone sign-in is disabled in Supabase Auth. Enable the Phone provider and configure SMS or test phone numbers.");
      } else if (/sms provider.*(not configured|missing)|no sms provider/i.test(message)) {
        setToast("Supabase has no SMS provider configured. Add an SMS provider, or add this number to Supabase Auth test phone numbers.");
      } else setToast(message || "Could not send a code. Check the phone provider setup.");
    }
    finally { setPhoneBusy(false); }
  };
  const verifyPhoneCode = async (event) => {
    event.preventDefault();
    if (!/^\d{6}$/.test(phoneCode.trim())) {
      setPhoneOtpErrorMessage("Enter the 6-digit code to continue.");
      return setPhoneOtpError(true);
    }
    setPhoneBusy(true);
    setPhoneOtpError(false);
    try {
      if (usesFirebaseAuth()) {
        if (!phoneConfirmationRef.current) throw new Error("Request a new verification code first.");
        const { user: firebaseUser } = await phoneConfirmationRef.current.confirm(phoneCode.trim());
        await firebaseUser.getIdToken(true);
        phoneConfirmationRef.current = null;
        const firebaseProfile = await syncFirebaseProfile(firebaseUser);
        setUser(firebaseProfile);
        setProfileName(firebaseProfile.user_metadata.full_name || firebaseUser.displayName || "");
        setAccountEmail(firebaseProfile.email || "");
        setAccountPhone(firebaseProfile.phone || phoneNumber);
        setAccountEditing(needsAccountSettings(firebaseProfile));
        setPhoneOtpErrorMessage("Incorrect code. Check the code and try again.");
        go("Phone Verified");
        return;
      }
      const { data, error } = await supabase.auth.verifyOtp({ phone: phoneNumber, token: phoneCode.trim(), type: "sms" });
      if (error) throw error;
      setUser(data.user ?? null);
      setAccountPhone(data.user?.phone ?? phoneNumber);
      setPhoneOtpErrorMessage("Incorrect code. Check the code and try again.");
      go("Phone Verified");
    } catch (error) {
      const transientFailure = !error?.status || Number(error.status) >= 500 || error.name === "TypeError";
      setPhoneOtpErrorMessage(transientFailure ? "We couldn’t verify the code right now. Check your connection and try again." : "Incorrect code. Check the code and try again.");
      setPhoneOtpError(true);
    }
    finally { setPhoneBusy(false); }
  };
  const resendPhoneCode = async () => {
    if (phoneResendCountdown > 0 || phoneBusy) return;
    setPhoneBusy(true);
    setPhoneOtpError(false);
    try {
      if (usesFirebaseAuth()) {
        const firebaseAuth = getFirebaseAuth();
        recaptchaVerifierRef.current?.clear();
        recaptchaVerifierRef.current = new RecaptchaVerifier(firebaseAuth, "recaptcha-container", { size: "invisible" });
        phoneConfirmationRef.current = await signInWithPhoneNumber(firebaseAuth, phoneNumber, recaptchaVerifierRef.current);
        setPhoneResendCountdown(30);
        setToast("A new verification code was sent");
        return;
      }
      const { error } = await supabase.auth.resend({ type: "sms", phone: phoneNumber });
      if (error) throw error;
      setPhoneResendCountdown(30);
      setToast("A new verification code was sent");
    } catch (error) { setToast(error.message || "Could not resend the code. Try again."); }
    finally { setPhoneBusy(false); }
  };
  const saveAboutYou = async (event) => {
    event.preventDefault();
    if (!user) return setToast("Sign in to save your profile.");
    const fullName = profileName.trim();
    if (!fullName) return setToast("Enter your name to continue.");
    const answers = { full_name: fullName, exam_attempts: aboutExamCount, target_year: aboutTargetYear, onboarding_completed: true };
    try {
      const { error } = await updateUserMetadata(answers);
      if (error) return setToast(error.message);
    } catch (error) { return setToast(error.message || "Could not save your profile."); }
    setToast("Your profile is ready");
    go("Home");
  };
  const saveAccountSettings = async (event) => {
    event.preventDefault();
    if (!user) return setToast("Sign in to update your account settings.");
    const fullName = profileName.trim();
    const finishingInitialSetup = needsAccountSettings(user);
    const targetYear = aboutTargetYear || user.user_metadata?.target_year || "";
    if (finishingInitialSetup && !fullName) return setToast("Enter your name to finish setting up your account.");
    try {
      if (user.authProvider === "firebase") {
        if (accountEmail.trim() && accountEmail.trim() !== user.email) throw new Error("To change the sign-in email, use the Firebase account verification flow.");
        if (accountPhone.trim() && accountPhone.trim() !== user.phone) throw new Error("To change the sign-in phone, verify it again through Continue with Phone.");
        if (fullName || targetYear || finishingInitialSetup) {
          const { error } = await updateUserMetadata({ ...(fullName ? { full_name: fullName } : {}), ...(targetYear ? { target_year: targetYear } : {}), ...(finishingInitialSetup ? { onboarding_completed: true } : {}) });
          if (error) throw error;
        }
      } else {
        const changes = { data: { ...user.user_metadata, ...(fullName ? { full_name: fullName } : {}), ...(targetYear ? { target_year: targetYear } : {}), ...(finishingInitialSetup ? { onboarding_completed: true } : {}) } };
        if (accountEmail.trim() && accountEmail.trim() !== user.email) changes.email = accountEmail.trim();
        if (accountPhone.trim() && accountPhone.trim() !== user.phone) changes.phone = accountPhone.trim();
        const { error } = await supabase.auth.updateUser(changes);
        if (error) throw error;
      }
      if (fullName) {
        const { error: profileError } = await supabase.from("profiles").update({ full_name: fullName, updated_at: new Date().toISOString() }).eq("id", user.id);
        if (profileError) throw profileError;
      }
      if (fullName || targetYear) setUser((current) => current ? { ...current, ...(fullName ? { full_name: fullName } : {}), user_metadata: { ...(current.user_metadata || {}), ...(fullName ? { full_name: fullName } : {}), ...(targetYear ? { target_year: targetYear } : {}) } } : current);
      if (targetYear) setAboutTargetYear(targetYear);
      setAccountEditing(false);
      setToast(finishingInitialSetup ? "Account setup complete." : accountEmail.trim() !== user.email ? "Check your email to confirm the new address." : accountPhone.trim() !== user.phone ? "A code was sent to verify your new phone number." : "Account settings updated.");
      if (finishingInitialSetup) go("Home");
    } catch (error) { setToast(error.message || "Could not update account settings."); }
  };
  const copyReferralCode = async () => {
    try { await navigator.clipboard.writeText(referralCode); setToast("Referral code copied"); }
    catch { setToast(`Your referral code is ${referralCode}`); }
  };
  const shareReferral = async () => {
    const url = `${window.location.origin}/?ref=${encodeURIComponent(referralCode)}`;
    const shareData = { title: "Join me on PYQ Cloud", text: `Practice UPSC PYQs with me. Use my code ${referralCode}.`, url };
    if (navigator.share) { try { await navigator.share(shareData); } catch (error) { if (error.name !== "AbortError") setToast("Could not open sharing options"); } }
    else { try { await navigator.clipboard.writeText(`${shareData.text} ${url}`); setToast("Invite link copied"); } catch { setToast(url); } }
  };
  const installApp = async () => {
    if (isInstalledApp) return setToast("PYQ Cloud is already installed.");
    if (!installPrompt) {
      const isIOS = /iphone|ipad|ipod/i.test(window.navigator.userAgent);
      return setToast(isIOS ? "Tap Share, then choose Add to Home Screen." : "Open your browser menu and choose Install app or Add to Home screen.");
    }
    try {
      await installPrompt.prompt();
      const choice = await installPrompt.userChoice;
      if (choice?.outcome === "accepted") setToast("PYQ Cloud is being installed.");
      setInstallPrompt(null);
    } catch { setToast("Use your browser menu to install PYQ Cloud."); }
  };
  const saveProfile = async (event) => {
    event.preventDefault();
    if (!user) return go("Auth");
    const fullName = profileName.trim();
    if (!fullName) return setToast("Enter your name to save your profile");
    try {
      const { error: authError } = await updateUserMetadata({ full_name: fullName });
      if (authError) return setToast(authError.message);
    } catch (error) { return setToast(error.message || "Could not update your name."); }
    const { error: profileError } = await supabase.from("profiles").update({ full_name: fullName, updated_at: new Date().toISOString() }).eq("id", user.id);
    if (profileError) return setToast("Name updated, but profile sync failed. Please try again.");
    setEditingProfile(false);
    setToast("Profile updated");
  };
  const uploadAvatar = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!user) return setToast("Sign in to upload a profile photo.");
    if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(file.type)) return setToast("Choose a JPG, PNG, WebP or GIF image");
    if (file.size > 5 * 1024 * 1024) return setToast("Choose an image smaller than 5 MB");
    setAvatarBusy(true);
    try {
      const extension = file.name.split(".").pop()?.toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
      const path = `${user.id}/${crypto.randomUUID()}.${extension}`;
      const { error: uploadError } = await supabase.storage.from("avatars").upload(path, file, { contentType: file.type, cacheControl: "3600", upsert: false });
      if (uploadError) throw uploadError;
      const { error: profileError } = await updateUserMetadata({ avatar_path: path });
      if (profileError) throw profileError;
      const { data: signedPhoto, error: urlError } = await supabase.storage.from("avatars").createSignedUrl(path, 60 * 60);
      if (urlError) throw urlError;
      setAvatarUrl(signedPhoto.signedUrl);
      setToast("Profile photo updated");
    } catch (error) {
      console.error("Profile photo upload failed:", error);
      setToast(error.message?.includes("Bucket not found") ? 'Avatar storage is not set up yet. Apply the avatars storage migration first.' : "Could not update your photo. Check storage permissions and try again.");
    } finally {
      setAvatarBusy(false);
    }
  };
  const formatTime = (value) => `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
  const setTimerDuration = (value) => {
    const next = Math.min(999, Math.max(1, Math.round(Number(value) || 1)));
    setTimerMinutes(next); setTimerDurationDraft(String(next)); setSeconds(next * 60);
    if (mode === "Pomodoro") {
      setFocusMinutes(next);
      if (user) updateUserMetadata({ focus_duration_minutes: next }).then(({ error }) => { if (error) setToast("Could not save timer settings to your account."); }).catch(() => setToast("Could not save timer settings to your account."));
      else setToast("Sign in to save timer settings across devices.");
    }
  };
  const timerProgress = mode === "Stopwatch" ? 100 : Math.min(100, Math.max(0, (seconds / Math.max(1, timerMinutes * 60)) * 100));
  const meditationProgress = Math.min(100, Math.max(0, (meditationSeconds / Math.max(1, meditationMinutes * 60)) * 100));
  const referralCode = user?.user_metadata?.referral_code || (user?.id ? `PYQ${user.id.replace(/-/g, "").slice(0, 6).toUpperCase()}` : "PYQCLOUD");

  if (!authReady || (!user && !unauthenticatedScreens.has(screen))) return <main className="app-shell"><div className="phone-screen auth-pending" aria-hidden="true" />{/** Keep session recovery quiet; don't replace app transitions with a visible loader. */}</main>;
  if (membershipProtectedScreens.has(screen) && !membershipAccess.eligible) {
    return <main className="app-shell"><div className="phone-screen auth-pending" role="status">{membershipAccess.status === "loading" ? "Checking your membership…" : "An active membership is required to access this section."}</div></main>;
  }

  return <main className="app-shell">
    <audio id="pyq-background-music" src={musicSettings.trackUrl || "/audio/pyq-focus.wav"} loop preload="none" onEnded={() => setMusicPlaying(false)} />
    {screen === "Meditation" && musicSettings.enabled && showMusicControls && <div className="music-player-controls meditation-music-controls"><button className="music-track-button" aria-label="Choose a music track" aria-expanded={showMusicPicker} onClick={() => setShowMusicPicker((visible) => !visible)}>♫</button><button className={`music-toggle ${musicPlaying ? "playing" : ""}`} aria-label={musicPlaying ? "Pause background music" : "Play background music"} onClick={toggleMusic}><span>{musicPlaying ? "Ⅱ" : "♫"}</span><small>{musicPlaying ? "Music on" : "Focus music"}</small></button>{showMusicPicker && <div className="music-track-menu" role="menu" aria-label="Music tracks">{builtInMusicTracks.map((track) => <button role="menuitem" className={musicSettings.trackUrl === track.url ? "selected" : ""} key={track.url} onClick={() => chooseMusicTrack(track)}><span>♫</span>{track.label}<small>{musicSettings.trackUrl === track.url ? "Selected" : "Play this track"}</small></button>)}</div>}</div>}
    <div className="phone-screen">
      {user && <aside className="desktop-sidebar" aria-label="Main menu">
        <div className="desktop-brand"><span className="desktop-brand-mark"><img src="/brand/cloud-ai-logo.png" alt="" /></span><span><b><span>PYQ</span> <em>Cloud</em></b><small>Keep learning. Keep growing.</small></span></div>
        <nav className="desktop-side-nav">
          {[
            ["LEARN", [["Home", figmaAsset.home], ["Practice by Subject", figmaAsset.subject], ["Practice by Year", figmaAsset.year], ["Random Practice", figmaAsset.random], ["Mistake Book", figmaAsset.mistake], ["Tests", figmaAsset.tests], ["Bookmarks", figmaAsset.bookmarks]]],
            ["YOUR SPACE", [["Notes", figmaAsset.notes], ["Study Timer", figmaAsset.timer], ["Meditation", figmaAsset.meditation]]],
            ["YOUR GROWTH", [["My Habits", figmaAsset.habits], ["Analytics & Streak", figmaAsset.goal], ["CSR Activity", figmaAsset.social], ["My Profile", figmaAsset.profile]]],
          ].map(([group, items]) => <div className="desktop-nav-group" key={group}><small>{group}</small>{items.map(([item, asset]) => <button key={item} className={`desktop-nav-item ${screen === item || (screen === "Practice" && item === "Home") || (screen === "Mistake List" && item === "Mistake Book") ? "active" : ""}`} onClick={() => go(item)}><img src={asset} alt="" /><span>{item}</span></button>)}</div>)}
          {user?.role === "admin" && <button className="desktop-nav-item desktop-admin-link" onClick={() => window.location.assign("/admin")}><span className="desktop-admin-icon" aria-hidden="true">⚙</span><span>Admin panel</span></button>}
        </nav>
       <button type="button" className="desktop-sidebar-bottom" onClick={() => go("Subscription")}><span className="desktop-plan-icon">✦</span><span><b>{membershipAccess.eligible ? `${membershipAccess.plan?.name || "Premium"} plan` : membershipAccess.status === "loading" ? "Checking membership…" : "Free plan"}</b><small>{membershipAccess.eligible ? "Active membership" : membershipAccess.status === "expired" ? "Membership expired" : "View membership plans"}</small></span><i>›</i></button>
      </aside>}
      {user && <header className="desktop-header">
        <div className="desktop-breadcrumb"><span>PYQ CLOUD</span><b>{screen === "Home" ? "Overview" : screen}</b></div>
        <div className="desktop-header-actions"><span className="desktop-today">{timeGreeting}{displayName ? `, ${displayName}` : ""}</span><button className="desktop-notice" aria-label="Notifications" aria-expanded={notificationOpen} onClick={openNotifications}><img src={figmaAsset.bell} alt="" />{unreadNotifications > 0 && <i className="notification-unread-dot" aria-label={`${unreadNotifications} unread notifications`} />}</button><button className="desktop-user" onClick={() => go("My Profile")}>{avatarUrl ? <img src={avatarUrl} alt={`${displayName || "Your"} profile photo`} /> : <span className="desktop-user-avatar-placeholder" aria-hidden="true"><img src={figmaAsset.profile} alt="" /></span>}<span>{displayName || "Enter your name"}</span><i>⌄</i></button></div>
      </header>}
      <div className="status-bar"><span>9:41</span><img src={figmaAsset.signal} alt="" /></div>
      {screen === "Welcome" && <section className="welcome-flow">
        <div className="welcome-brand"><img className="welcome-mascot" src="/figma-assets-oct-2026/cloud-logo-transparent.png" alt="" /><div className="welcome-logotype">PYQ <span>Cloud</span></div></div>
        <div className="welcome-copy"><h1>Your UPSC<br /><em>mini-ecosystem.</em></h1><strong>Master UPSC Previous Year Questions.</strong><p>Build better habits, save notes, and find your focus with meditation.</p></div>
        <div className="welcome-feature-row">{[[figmaAsset.subject, "PYQs"], [figmaAsset.habits, "Habits"], [figmaAsset.notes, "Notes"], [figmaAsset.meditation, "Meditation"]].map(([asset, label], index) => <Fragment key={label}>{index === 1 && <i aria-hidden="true">+</i>}<span className={index === 0 ? "featured" : ""}><img src={asset} alt="" />{label}</span></Fragment>)}</div>
        <div className="welcome-actions"><strong>Get started</strong><button className="google-auth-button" onClick={signInWithGoogle}><span className="google-g" aria-hidden="true"><svg viewBox="0 0 48 48"><path fill="#4285F4" d="M43.6 24.5c0-1.4-.1-2.8-.4-4.1H24v7.8h11c-.5 2.6-2 4.9-4.3 6.4v5.3h7c4.1-3.8 6.5-9.3 6.5-15.4z"/><path fill="#34A853" d="M24 44c5.9 0 10.8-2 14.4-5.4l-7-5.3c-1.9 1.3-4.4 2-7.4 2-5.7 0-10.5-3.8-12.2-9H4.6v5.5C8.2 39.3 15.5 44 24 44z"/><path fill="#FBBC05" d="M11.8 26.3c-.4-1.3-.7-2.7-.7-4.3s.2-3 .7-4.3v-5.5H4.6C3.1 15.2 2.2 18.4 2.2 22s.9 6.8 2.4 9.8l7.2-5.5z"/><path fill="#EA4335" d="M24 10.7c3.2 0 6 1.1 8.2 3.2l6.1-6.1C34.8 4.4 29.9 2 24 2 15.5 2 8.2 6.7 4.6 13.8l7.2 5.5c1.7-5.2 6.5-8.6 12.2-8.6z"/></svg></span>Continue with Google</button><button className="phone-auth-button" onClick={() => go("Phone Auth")}><span aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M6.6 10.8c1.4 2.8 3.8 5.2 6.6 6.6l2.2-2.2c.3-.3.7-.4 1.1-.3 1.2.4 2.5.6 3.8.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1C10 21 3 14 3 5c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.6.6 3.8.1.4 0 .8-.3 1.1z"/></svg></span>Continue with Phone</button><button className="welcome-email-link" onClick={() => { setAuthMode("signin"); setAuthError(""); setAuthNotice(""); go("Auth"); }}>Sign in or create an account with email</button><small>By continuing, you agree to our <button onClick={() => setToast("Terms and privacy details will be added by the client.")}>Terms &amp; Privacy Policy.</button></small></div>
      </section>}
      {screen === "Phone Auth" && <Content className="phone-auth-page" title="Continue with phone" subtitle="We’ll text you a one-time verification code." back={() => go("Welcome")} character="happy"><form className="phone-auth-form" onSubmit={sendPhoneCode}><label htmlFor="phone-number">Phone number</label><div className={`phone-number-field ${phoneNumber.replace(/^\+91/, "").length === 10 ? "valid" : ""}`}><span>+91</span><input id="phone-number" type="tel" inputMode="numeric" autoComplete="tel-national" value={phoneNumber.replace(/^\+91/, "").replace(/^(\d{5})(\d{5})$/, "$1 $2")} onChange={(event) => { let digits = event.target.value.replace(/\D/g, ""); if (digits.startsWith("0091") && digits.length > 10) digits = digits.slice(4); else if (digits.startsWith("91") && digits.length > 10) digits = digits.slice(2); else if (digits.startsWith("0") && digits.length === 11) digits = digits.slice(1); setPhoneNumber(`+91${digits.slice(0, 10)}`); }} placeholder="Enter 10-digit phone number" required /></div><div id="recaptcha-container" /><small>Firebase will text a verification code. Test numbers work only when configured in Firebase Authentication.</small><button className="primary-button full-button" type="submit" disabled={phoneBusy || phoneNumber.replace(/^\+91/, "").length !== 10}>{phoneBusy ? "Sending code…" : "Send verification code"}</button><small className="phone-security-note"><span aria-hidden="true">♢</span> Your number is used to secure your account.</small></form></Content>}
      {screen === "Verify Phone" && <Content className="phone-auth-page verify-phone-page" title={phoneBusy ? "Verifying your number" : "Verify your number"} subtitle={phoneBusy ? "Securely checking your one-time code." : `Enter the 6-digit code sent to ${formatIndianPhone(phoneNumber)}.`} back={() => go("Phone Auth")}><form className="phone-auth-form verify-phone-form" onSubmit={verifyPhoneCode}><label htmlFor="phone-code">Verification code</label><div className={`otp-code-boxes ${phoneOtpError ? "error" : ""}`} onClick={() => document.getElementById("phone-code")?.focus()}><input id="phone-code" type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={phoneCode} onChange={(event) => { setPhoneCode(event.target.value.replace(/\D/g, "").slice(0, 6)); setPhoneOtpError(false); }} aria-label="Six-digit verification code" disabled={phoneBusy} /><div aria-hidden="true">{Array.from({length:6},(_,index)=><span key={index} className={index === phoneCode.length && !phoneOtpError ? "active" : ""}>{phoneCode[index] || ""}</span>)}</div></div>{phoneOtpError && <small className="otp-error" role="alert">{phoneOtpErrorMessage}</small>}<button className="primary-button full-button" type="submit" disabled={phoneBusy || phoneCode.length !== 6}>{phoneBusy && <span className="auth-spinner" aria-hidden="true" />}{phoneBusy ? "Verifying…" : "Verify & Continue"}</button></form><button className="wrong-number-link" onClick={() => { setPhoneCode(""); setPhoneOtpError(false); setPhoneOtpErrorMessage("Incorrect code. Check the code and try again."); go("Phone Auth"); }}>Wrong number? <span>Change phone number</span></button><button className="resend-code-link" onClick={resendPhoneCode} disabled={phoneResendCountdown > 0 || phoneBusy}>{phoneResendCountdown > 0 ? `Resend code in ${formatTime(phoneResendCountdown)}` : "Didn’t get the code? Resend OTP"}</button></Content>}
      {screen === "Phone Verified" && <section className="phone-verified-page"><div className="phone-verified-content"><div className="phone-verified-mascot" aria-hidden="true"><Lottie src="/mascot-lottie/cloudy-happy-jump.json" autoplay loop /></div><h1>Phone verified!</h1><p>Your phone number has been verified successfully.</p></div><button className="primary-button full-button" onClick={() => { const landingScreen = authenticatedLandingScreen(user); if (landingScreen === "Account Settings") setAccountEditing(true); go(landingScreen); }}>Continue</button></section>}
      {screen === "Home" && <header className="topbar">
        <button className="icon-button" aria-label="Open menu" onClick={() => setDrawer(true)}><img src={figmaAsset.menu} alt="" /></button>
        <div className="brand-word"><img src="/brand/cloud-ai-logo.png" alt="" /><span className="brand-title"><span>PYQ</span> <em>Cloud</em></span></div>
      <button className="icon-button notification" aria-label="Notifications" aria-expanded={notificationOpen} onClick={openNotifications}><img src={figmaAsset.bell} alt="" />{unreadNotifications > 0 && <i className="notification-unread-dot" aria-label={`${unreadNotifications} unread notifications`} />}</button>
      </header>}

      {user && notificationOpen && <div className="notification-panel" role="dialog" aria-label="Notifications"><div className="notification-panel-heading"><div><b>Notifications</b><small>{unreadNotifications ? `${unreadNotifications} unread` : "You’re all caught up"}</small></div><button aria-label="Close notifications" onClick={() => setNotificationOpen(false)}>×</button></div><div className="notification-panel-list">{notificationBusy ? <p className="notification-empty">Loading notifications…</p> : notificationError && !notifications.length ? <p className="notification-empty">{notificationError}</p> : notifications.length ? notifications.map((item) => <button type="button" className={`notification-item${item.read ? " read" : ""}`} key={item.id} onClick={() => { setNotificationOpen(false); if (item.target_url && item.target_url !== "/") window.location.assign(item.target_url); }}><b>{item.title}</b><span>{item.body}</span><time>{new Date(item.created_at).toLocaleString()}</time></button>) : <p className="notification-empty">No notifications yet. New question sets and admin updates will appear here.</p>}</div>{notificationError && notifications.length > 0 && <p className="notification-inline-error">{notificationError}</p>}{!pushSubscribed && <button className="notification-enable-push" type="button" onClick={enablePushNotifications} disabled={pushBusy}>{pushBusy ? "Enabling…" : "Enable push alerts on this device"}</button>}{pushSubscribed && <p className="notification-push-enabled">Push alerts are enabled on this device.</p>}</div>}

      {screen === "Home" && <section className="home-page">
        <div className="greeting-row"><div><p className="eyebrow">{timeGreeting}{firstName ? <>, <b>{firstName} 👋</b></> : ""}</p><h1>PYQs (2013-2026) are<br />ready for you.</h1></div><div className="cloud-mascot" role="img" aria-label="PYQ Cloud animated mascot"><Lottie className="home-mascot-animation" src="/mascot-lottie/cloudy-idle.json?v=figma-home-20261028" autoplay loop /></div></div>
        <div className="practice-grid">
          <ActionCard title="Practice by Subject" body="Choose a subject and practice PYQs" asset={figmaAsset.subject} tone="violet" onClick={() => go("Practice by Subject")} />
          <ActionCard title="Practice by Year" body="Select a year and practice PYQs" asset={figmaAsset.year} tone="teal" onClick={() => go("Practice by Year")} />
          <ActionCard title="Random Practice" body="Mixed PYQs from all subjects" asset={figmaAsset.random} tone="orange" onClick={() => go("Random Practice")} />
          <ActionCard title="Mistake Book" body="Practice PYQs you got wrong" asset={figmaAsset.mistake} tone="pink" onClick={() => go("Mistake Book")} />
        </div>
        <aside className="home-note-card" aria-label="A note for you">
          <span className="home-note-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M9 18h6m-5 3h4m-2-20a7 7 0 0 0-4.7 12.2c.9.8 1.4 1.5 1.6 2.8h6.2c.2-1.3.7-2 1.6-2.8A7 7 0 0 0 12 1Z" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg></span>
          <span className="home-note-copy"><strong className="home-note-title">{homeNote.heading}{firstName ? <>, <em>{firstName}</em></> : ""}</strong><small>{homeNote.subtitle}</small><small className="home-note-message">{homeNote.text}</small></span>
        </aside>
        <button className="goal-card" onClick={(event) => go(event.target.closest(".goal-stats > span:first-child") ? "Streaks with Cloudy" : "Analytics & Streak")}>
          <div className="goal-title"><span className="goal-icon"><img src={figmaAsset.goal} alt="" /></span><span>Daily Goal</span><b>{Math.min(analytics.today, DAILY_QUESTION_GOAL)}/{DAILY_QUESTION_GOAL} <small>Questions</small></b><span className="progress-ring" style={{ "--goal-progress": `${Math.min(100, Math.round(analytics.today / DAILY_QUESTION_GOAL * 100))}%` }}><strong>{Math.min(100, Math.round(analytics.today / DAILY_QUESTION_GOAL * 100))}%</strong></span></div>
          <div className="goal-stats"><span><b className="hot"><img src={figmaAsset.streak} alt="" /> {analytics.streak}</b><small>Day Streak</small></span><span><b className="mint"><img src={figmaAsset.solved} alt="" /> {completedQuestionCount.toLocaleString()}</b><small>Questions Solved</small></span><span><b className="rose"><img src={figmaAsset.accuracy} alt="" /> {analytics.correct}%</b><small>Accuracy</small></span></div>
        </button>
      </section>}

      {screen === "Practice by Subject" && <Content title="Practice by Subject" subtitle="Master one subject at a time." back={() => go("Home")} character="reading"><div className="choice-list">{subjectPickerOptions.map((item, i) => <button key={item} className="choice-row subject-topic-row" onClick={() => { setSubject(item); setSelectedTopics([]); setTopicQuestionCount(10); go("Subject Topics"); }}><span className={`subject-glyph hue-${i % subjectIcons.length}`}><img src={subjectIcons[i % subjectIcons.length]} alt="" /></span><span><b>{item}</b><small>{questions.filter((question) => canonicalSubject(question.subject) === canonicalSubject(item)).length} Questions</small></span><span className="chevron">›</span></button>)}</div></Content>}

      {screen === "Subject Topics" && <Content title={subject} subtitle="Choose the topics you want to focus on." back={() => go("Practice by Subject")} character="reading"><label className="topic-option topic-select-all"><input type="checkbox" checked={subjectTopics.length > 0 && selectedTopics.length === subjectTopics.length} onChange={(event) => setSelectedTopics(event.target.checked ? subjectTopics : [])} /><span>Select all</span></label><div className="topic-list">{subjectTopics.map((topic) => { const topicQuestions = questions.filter((item) => canonicalSubject(item.subject) === canonicalSubject(subject) && displayTopic(item.topic || item.tag) === topic); const attempted = topicQuestions.filter((item) => attemptedIds.has(item.id)).length; return <label className="topic-option" key={topic}><input type="checkbox" checked={selectedTopics.includes(topic)} onChange={() => setSelectedTopics((items) => items.includes(topic) ? items.filter((item) => item !== topic) : [...items, topic])} /><span><b>{topic}</b><small>{attempted} of {topicQuestions.length} attempted</small></span></label>; })}{!subjectTopics.length && <Empty icon="▤" title="No topics available" text="Topics will appear after questions are added for this subject." />}</div><div className="topic-test-options"><label>Number of questions <QuestionCountControl id="topic-question-count" value={topicQuestionCount} onChange={(event) => setTopicQuestionCount(Math.max(5, Math.min(Math.max(5, matchingQuestions.length), Number(event.target.value) || 5)))} onDecrease={() => setTopicQuestionCount((count) => Math.max(5, count - 5))} onIncrease={() => setTopicQuestionCount((count) => Math.min(Math.max(5, matchingQuestions.length), count + 5))} max={Math.max(5, matchingQuestions.length)} /></label><label className="topic-attempted">Include questions that I have already attempted.<input type="checkbox" checked={includeAttempted} onChange={(event) => setIncludeAttempted(event.target.checked)} /></label></div><button className="primary-button topic-continue" disabled={!selectedTopics.length} onClick={() => startPractice(subject)}>Continue <span>→</span></button></Content>}

      {screen === "Practice by Year" && <Content title="Practice by Year" subtitle="Practice a complete year’s paper." back={() => go("Home")} character="reading"><div className="year-section-label">Select by year</div><div className="year-grid">{availableYears.map((year) => <button className={`year-chip ${selectedYear === year ? "selected" : ""}`} key={year} onClick={() => setSelectedYear(year)}>{year}</button>)}</div><PracticeStartButton className="year-start-button" disabled={!selectedYear} onClick={() => startPractice(selectedYear)} /></Content>}

      {screen === "Random Practice" && <Content className="random-practice-page" title="Random Practice" subtitle="Challenge yourself with PYQs from all UPSC subjects." back={() => go("Home")} character="reading"><div className="random-intro">Use this mode if you are super confident about PYQs!</div><label className="random-field-label" htmlFor="random-count">Number of questions</label><QuestionCountControl id="random-count" value={randomCount} onChange={(event) => setRandomCount(Math.min(100, Math.max(5, Number(event.target.value) || 5)))} onDecrease={() => setRandomCount((value) => Math.max(5, value - 5))} onIncrease={() => setRandomCount((value) => Math.min(100, value + 5))} /><label className="attempted-toggle"><input type="checkbox" checked={includeAttempted} onChange={(event) => setIncludeAttempted(event.target.checked)} /><span>Include questions that I have already attempted.</span></label><PracticeStartButton onClick={startRandomPractice} /></Content>}

      {screen === "Practice" && !questionList.length && <Content title={`${subject} Practice`} subtitle="Questions are being added" back={() => setShowEndPracticeDialog(true)}><Empty icon="▤" title="No questions in this set yet" text="Try another subject or year. The PYQ Cloud question bank will appear here as the client content is loaded." /></Content>}
      {screen === "Practice" && practiceFinished && <Content title="Practice set complete" subtitle="You have reached the end of this set." back={() => setShowEndPracticeDialog(true)}><div className="question-card practice-complete-card"><h2>Practice complete</h2><p>{questionList.length} {questionList.length === 1 ? "question was" : "questions were"} in this set. Choose another set to continue practicing.</p></div><button className="primary-button full-button" onClick={() => go(practiceReturnScreen)}>Choose another practice set <span>→</span></button></Content>}
      {screen === "Practice" && !practiceFinished && questionList.length > 0 && <PracticeQuestionScreen
        question={question}
        questionIndex={questionIndex}
        questionCount={questionList.length}
        subject={subject}
        testInProgress={testInProgress}
        seconds={seconds}
        formatTime={formatTime}
        practiceElapsedSeconds={practiceElapsedSeconds}
        bookmarks={bookmarks}
        selected={currentPracticeSelection}
        displaySelected={displaySelected}
        answerChecked={currentPracticeChecked}
        eliminated={eliminated}
        toggleBookmark={toggleBookmark}
        chooseAnswer={chooseAnswer}
        eliminateOption={eliminateOption}
        checkAnswer={checkPracticeAnswer}
        nextQuestion={nextQuestion}
        previousQuestion={() => { if (questionIndex === 0) return; setQuestionIndex((index) => Math.max(0, index - 1)); setSelected(null); setAnswerChecked(false); setEliminated([]); }}
        openQuestionPalette={() => setShowQuestionPalette(true)}
        copyQuestion={async () => { const optionText = (question.options || []).map((option, index) => `${String.fromCharCode(65 + index)}. ${option}`).join("\n"); await navigator.clipboard?.writeText(`${question.prompt}${optionText ? `\n\n${optionText}` : ""}`); setToast("Question and options copied"); }}
        reportQuestion={reportQuestion}
        testReviewFlags={testReviewFlags}
        toggleReviewFlag={(index) => setTestReviewFlags((flags) => flags.includes(index) ? flags.filter((item) => item !== index) : [...flags, index])}
        setToast={setToast}
        setTimerRunning={setTimerRunning}
        setTestInProgress={setTestInProgress}
        go={go}
        requestEndPractice={() => setShowEndPracticeDialog(true)}
      />
      }

      {screen === "Test Results" && submittedTest && (() => {
        const total = submittedTest.questions.length;
        const score = Math.max(0, Math.min(total, Math.round((submittedTest.score / Math.max(1, total * 2)) * total)));
        const resultRows = submittedTest.questions.map((item, index) => ({ item, index, status: submittedTest.answers[index] === undefined ? "unanswered" : submittedTest.answers[index] === item.answer ? "right" : "wrong" }));
        const visibleRows = testResultFilter === "All" ? resultRows : resultRows.filter((row) => row.status === ({ Correct: "right", Incorrect: "wrong", "Not Answered": "unanswered" }[testResultFilter]));
        return <Content className="test-results-page" title="Test Results" subtitle="" back={() => resetNavigation("Tests")}>
          <section className="results-overview-card" aria-label="Test score summary">
            <div className="results-score-metric"><small>Score</small><div><strong>{score}</strong><span>/{total}</span></div><small className="results-encouragement">Good job! 👋</small></div>
            <div className="results-accuracy-metric"><small>Accuracy</small><div className="results-accuracy-ring" style={{ "--accuracy": `${submittedTest.accuracy}%` }}><span>{submittedTest.accuracy}%</span></div></div>
            <div className="results-count-metric correct"><span className="results-status-icon">✓</span><b>{submittedTest.correct}</b><small>Correct</small></div>
            <div className="results-count-metric incorrect"><span className="results-status-icon">×</span><b>{submittedTest.incorrect}</b><small>Incorrect</small></div>
            <div className="results-count-metric unanswered"><span className="results-status-icon">−</span><b>{submittedTest.unanswered}</b><small>Not Answered</small></div>
          </section>
          <div className="test-review-heading"><div><h2>Question Review</h2><p>Review your performance question by question.</p></div><button className="results-filter-button" aria-label="Filter questions" aria-expanded={showTestResultFilters} onClick={() => setShowTestResultFilters((open) => !open)}><img src="/figma-assets/test-results-filter.png" alt="" /> Filter</button></div>
          {showTestResultFilters && <div className="results-filter-options" role="group" aria-label="Filter question results">{["All", "Correct", "Incorrect", "Not Answered"].map((filter) => <button key={filter} className={testResultFilter === filter ? "active" : ""} onClick={() => { setTestResultFilter(filter); setShowTestResultFilters(false); }}>{filter}</button>)}</div>}
          <div className="test-results-list">{visibleRows.length ? visibleRows.map(({ item, index, status }) => <button key={item.id || index} className="test-result-question" onClick={() => { setTestReviewIndex(index); go("Test Review"); }}><span className="test-result-number">{index + 1}</span><span className="test-result-copy"><b>{item.prompt}</b></span><span className={`test-result-mark ${status}`} aria-label={status === "right" ? "Correct" : status === "wrong" ? "Incorrect" : "Not answered"}>{status === "right" ? "✓" : status === "wrong" ? "×" : "−"}</span><i aria-hidden="true">›</i></button>) : <p className="results-empty-state">No questions match this filter.</p>}</div>
          <button className="primary-button results-close-button" onClick={() => resetNavigation("Tests")}>Close Test</button>
        </Content>;
      })()}
      {screen === "Test Review" && submittedTest && submittedTest.questions[testReviewIndex] && (() => {
        const reviewQuestion = submittedTest.questions[testReviewIndex];
        const selectedAnswer = submittedTest.answers[testReviewIndex];
        const reviewStatus = selectedAnswer === undefined ? "unanswered" : selectedAnswer === reviewQuestion.answer ? "right" : "wrong";
        const statusLabel = reviewStatus === "right" ? "Correct" : reviewStatus === "wrong" ? "Incorrect" : "Not answered";
        const letterFor = (optionIndex) => String.fromCharCode(65 + optionIndex);
        const moveReview = (direction) => {
          const nextIndex = testReviewIndex + direction;
          if (nextIndex < 0) return;
          if (nextIndex >= submittedTest.questions.length) { window.history.back(); return; }
          setTestReviewIndex(nextIndex);
        };
        return <Content className="test-review-page" title="Review Question" subtitle={`Question ${testReviewIndex + 1} of ${submittedTest.questions.length}`} back={() => window.history.back()}>
          <div className="test-review-progress" role="progressbar" aria-label="Question review progress" aria-valuemin={0} aria-valuemax={submittedTest.questions.length} aria-valuenow={testReviewIndex + 1}><span style={{ width: `${((testReviewIndex + 1) / submittedTest.questions.length) * 100}%` }} /></div>
          <section className="review-answer-summary" aria-label="Your answer compared with the correct answer">
            <div><small>Your Answer</small><span className={reviewStatus}><b>{selectedAnswer === undefined ? "–" : letterFor(selectedAnswer)}</b>{statusLabel}</span></div>
            <div><small>Correct Answer</small><span className="right"><b>{letterFor(reviewQuestion.answer)}</b>Correct</span></div>
          </section>
          <div className="review-question-meta"><span>Year: {reviewQuestion.year || "—"}</span><i /><span>Subject: {reviewQuestion.subject || submittedTest.subject}</span><i /><span>Topic: {reviewQuestion.topic || reviewQuestion.tag || "General"}</span></div>
          <section className="review-question-card">
            <div className="review-question-prompt"><span className="practice-question-badge">Q.</span><PracticeQuestionText content={reviewQuestion.prompt} /></div>
            <div className="review-answer-options">{reviewQuestion.options.map((option, index) => {
              const isCorrect = index === reviewQuestion.answer;
              const isSelectedWrong = index === selectedAnswer && !isCorrect;
              return <div key={`${reviewQuestion.id || testReviewIndex}-${index}`} className={`review-answer-option ${isCorrect ? "correct" : isSelectedWrong ? "incorrect" : ""}`}><span className="answer-letter">{letterFor(index)}</span><span>{option}</span>{isCorrect ? <b>✓</b> : isSelectedWrong ? <b>×</b> : <i />}</div>;
            })}</div>
            {reviewQuestion.explanation && <section className="review-explanation"><h3><span aria-hidden="true">▤</span> Explanation</h3><div><RichExplanation content={reviewQuestion.explanation} /></div></section>}
          </section>
          <div className="review-question-navigation"><button className="review-previous" disabled={testReviewIndex === 0} onClick={() => moveReview(-1)}><span>‹</span> Previous</button><button className="review-next" onClick={() => moveReview(1)}>{testReviewIndex + 1 >= submittedTest.questions.length ? "Results" : "Next"}<span>›</span></button></div>
        </Content>;
      })()}

      {showQuestionPalette && testInProgress && <div className="test-overlay" role="presentation" onClick={() => setShowQuestionPalette(false)}><section className="test-dialog question-palette" role="dialog" aria-modal="true" aria-labelledby="question-palette-title" onClick={(event) => event.stopPropagation()}><header><div><h2 id="question-palette-title">Question Palette</h2><p>Jump to any question in this test.</p></div><button aria-label="Close question palette" onClick={() => setShowQuestionPalette(false)}>×</button></header><div className="palette-grid">{testQuestions.map((_, index) => <button key={index} className={`${index === questionIndex ? "current" : ""} ${testAnswers[index] !== undefined ? "answered" : ""} ${testReviewFlags.includes(index) ? "review" : ""}`} onClick={() => { setQuestionIndex(index); setShowQuestionPalette(false); }}>{index + 1}</button>)}</div><div className="palette-legend"><span><i className="current" />Current</span><span><i className="answered" />Answered</span><span><i className="review" />Review</span><span><i />Unanswered</span></div><div className="palette-totals"><span>Answered <b>{Object.keys(testAnswers).length}</b></span><span>For review <b>{testReviewFlags.length}</b></span><span>Unanswered <b>{testQuestions.length - Object.keys(testAnswers).length}</b></span></div><button className="primary-button full-button" onClick={() => setShowQuestionPalette(false)}>Return to Question <span>→</span></button></section></div>}
      {showSubmitTest && testInProgress && <div className="test-overlay" role="presentation" onClick={() => setShowSubmitTest(false)}><section className="test-dialog submit-test-dialog" role="dialog" aria-modal="true" aria-labelledby="submit-test-title" onClick={(event) => event.stopPropagation()}><div className="submit-test-icon">?</div><h2 id="submit-test-title">Submit Test?</h2><p>You’ve answered {Object.keys(testAnswers).length} of {testQuestions.length} questions.</p><p>{testQuestions.length - Object.keys(testAnswers).length} questions will be submitted as unanswered. You can still go back and review them.</p><div className="submit-test-actions"><button className="ghost-button" onClick={() => setShowSubmitTest(false)}>Continue Test</button><button className="primary-button" onClick={submitTest}>Submit &amp; View Results</button></div></section></div>}

      {screen === "Tests" && <Content className="tests-page" title="Test Mode" subtitle="Simulate real-life exam experience." back={() => go("Home")}><section className="test-config-card test-year-card"><div className="test-config-heading"><span className="test-config-icon">▣</span><div><b>Test by Year</b><small>Solve a complete UPSC paper from a selected year</small></div></div><div className="test-mode-tags"><span>◉ Full length test</span><span>2 hours</span></div><label className="test-select-label" htmlFor="test-year">Select Year</label><select id="test-year" className="test-select" value={testYear} onChange={(event) => setTestYear(event.target.value)}><option value="">Select Year</option>{availableYears.map((year) => <option key={year} value={year}>{year}</option>)}</select><button className="primary-button test-start" onClick={() => { if (!testYear) { setToast("Select a year to start a test"); return; } requestTestStart(testYear, 100, 7200); }}>Start Test <span>→</span></button></section><section className="test-config-card test-subject-card"><div className="test-config-heading"><span className="test-config-icon">♧</span><div><b>Test by Subject</b><small>Choose a subject and solve a set of PYQs</small></div></div><label className="test-select-label" htmlFor="test-subject">Select Subject</label><select id="test-subject" className="test-select" value={testSubject} onChange={(event) => setTestSubject(event.target.value)}><option value="">Select Subject</option>{subjectPickerOptions.map((item) => <option key={item} value={item}>{item}</option>)}</select><label className="test-select-label question-count-label">Number of Questions</label><div className="test-count-options">{[10,20,25,50,100].map((count) => <button key={count} className={testQuestionCount === count ? "selected" : ""} onClick={() => setTestQuestionCount(count)}>{count}</button>)}</div><p className="test-time-note">ⓘ {testSubject && questions.filter((item) => canonicalSubject(item.subject).toLowerCase() === canonicalSubject(testSubject).toLowerCase()).length < testQuestionCount ? `Only ${questions.filter((item) => canonicalSubject(item.subject).toLowerCase() === canonicalSubject(testSubject).toLowerCase()).length} questions are currently available for this subject.` : "You’ll get one minute per question."}</p><button className="primary-button test-start outline-test-start" onClick={() => { if (!testSubject) { setToast("Select a subject to start a test"); return; } requestTestStart(testSubject, testQuestionCount, testQuestionCount * 60); }}>Start Test <span>→</span></button></section><div className="test-history-heading"><h2>Test History</h2><button onClick={() => setToast("Your completed tests will appear here")}>View all ›</button></div>{testHistory.length ? <div className="test-history-list">{testHistory.map((item, index) => <button className="test-history-item" key={`${item.completedAt}-${index}`} onClick={() => { setSubmittedTest(item); setSubject(item.subject); go("Test Results"); }}><span><b>{item.subject} Test</b><small>{new Date(item.completedAt).toLocaleDateString()} · {item.questions.length} questions · {item.correct} correct</small></span><strong>{item.score} pts</strong><i>›</i></button>)}</div> : <div className="test-history-empty">Your completed tests will appear here.</div>}{showTestRules && <div className="test-rules-backdrop" role="presentation" onClick={() => { setShowTestRules(false); setPendingTest(null); }}><section className="test-rules-modal" role="dialog" aria-modal="true" aria-labelledby="test-rules-title" onClick={(event) => event.stopPropagation()}><button className="test-rules-close" aria-label="Close test rules" onClick={() => { setShowTestRules(false); setPendingTest(null); }}>×</button><h2 id="test-rules-title">Test Rules</h2><div className="test-rules-section"><b>ⓘ Information</b><span>Total Questions <strong>{pendingTest ? Math.min(pendingTest.count, questions.filter((item) => canonicalSubject(item.subject).toLowerCase() === canonicalSubject(pendingTest.scope).toLowerCase() || String(item.year) === pendingTest.scope).length) : 0}</strong></span><span>Duration <strong>{pendingTest?.duration >= 3600 ? `${pendingTest.duration / 3600} hours` : `${Math.ceil((pendingTest?.duration || 0) / 60)} minutes`}</strong></span></div><div className="test-rules-section"><b>▣ Marking Scheme (UPSC Pattern)</b><span>🟢 Correct Answer <strong>+2 marks</strong></span><span>🔴 Wrong Answer <strong>-0.67 marks</strong></span></div><p>Please note: Test will auto-submit when time is up. Make sure you have a stable internet connection.</p><button className="primary-button" onClick={() => { if (!pendingTest) return; const { scope, count, duration } = pendingTest; setShowTestRules(false); setPendingTest(null); startConfiguredTest(scope, count, duration); }}>Start Test <span>→</span></button></section></div>}</Content>}

      {screen === "Bookmarks" && <Content title="Bookmarks" subtitle="Your saved PYQs for quick revision." showBack={false} back={() => go("Home")} character="reading"><div className="bookmark-total"><span className="subject-glyph hue-0"><img src={figmaAsset.bookmarks} alt="" /></span><span><small>Total Bookmarks</small><strong>{bookmarks.length}</strong></span></div><div className="section-heading bookmark-heading"><h3>Browse by subject</h3></div><div className="choice-list bookmark-subject-list">{bookmarkSubjects.map((item, i) => { const count = savedQuestions.filter((question) => question.subject === item).length; return <button key={item} className="bookmark-subject" onClick={() => { setSubject(item); setBookmarkTopic("All topics"); setBookmarkSearch(""); go("Bookmark Subject"); }}><span className={`subject-glyph hue-${i % subjectIcons.length}`}><img src={subjectIcons[i % subjectIcons.length]} alt="" /></span><span><b>{item}</b></span><strong>{count}</strong><span className="bookmark-chevron">›</span></button>; })}</div></Content>}
      {screen === "Bookmark Subject" && <Content title={`${subject} Bookmarks`} subtitle={`${savedQuestions.filter((item) => item.subject === subject).length} saved PYQs.`} back={() => go("Bookmarks")} character="reading"><div className="bookmark-filters"><select aria-label="Filter bookmarks by topic" value={bookmarkTopic} onChange={(event) => setBookmarkTopic(event.target.value)}><option>All topics</option>{bookmarkTopics.map((topic) => <option key={topic}>{topic}</option>)}</select><select aria-label="Sort bookmarks" value={bookmarkSort} onChange={(event) => setBookmarkSort(event.target.value)}><option value="Newest">Newest</option><option value="Oldest">Oldest</option></select></div><label className="bookmark-search"><span>⌕</span><input aria-label="Search saved PYQs" value={bookmarkSearch} onChange={(event) => setBookmarkSearch(event.target.value)} placeholder="Search saved PYQs" /></label>{filteredSavedQuestions.length ? filteredSavedQuestions.map((item, i) => <article className="bookmark-question" key={item.id || item.prompt}><div className="bookmark-question-mark">▮</div><div className="bookmark-question-copy"><small>Q{i + 1}</small><p>{item.prompt}</p><span>{item.topic || item.tag || item.subject}</span></div><button aria-label="Practice this saved question" onClick={() => { startPractice(subject); }}><img src={figmaAsset.arrow} alt="" /></button></article>) : <Empty icon="♧" title={bookmarkSearch ? "No matching bookmarks" : "No saved questions yet"} text={bookmarkSearch ? "Try another search or topic." : "Save a question while you practice and it will appear here."} />}</Content>}

      {screen === "Mistake Book" && <Content className="mistake-page" title="Mistake Book" subtitle="Practice PYQs you got wrong and improve your accuracy." back={() => go("Home")} character="reading"><div className="mistake-summary"><strong>{mistakes.length}</strong><span><b>Total Mistakes</b><small>across all subjects</small></span></div><button className="choice-row mistake-action" onClick={() => { setMistakeSubjectFilter("All subjects"); setMistakeSort("Newest"); setMistakeSearch(""); go("Mistake List"); }}><span className="subject-glyph hue-1"><MistakeChartIcon /></span><span><b>View all mistakes</b><small>Review all incorrect PYQs in one place.</small></span><span className="mistake-action-chevron" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m8 4 8 8-8 8" /></svg></span></button><section className={`mistake-subject-group${showMistakeSubjectPicker ? " is-open" : ""}`}><button className="choice-row mistake-action" aria-expanded={showMistakeSubjectPicker} onClick={() => setShowMistakeSubjectPicker((value) => !value)}><span className="subject-glyph hue-1"><MistakeChartIcon /></span><span><b>View by subject</b><small>Focus on mistakes subject-wise.</small></span><span className="chevron"><svg viewBox="0 0 24 24" aria-hidden="true"><path d={showMistakeSubjectPicker ? "m5 16 7-8 7 8" : "m8 4 8 8-8 8"} /></svg></span></button>{showMistakeSubjectPicker && <div className="mistake-subject-panel"><label id="mistake-subject-label">Select Subject</label><div className={`mistake-subject-select-wrap${showMistakeSubjectOptions ? " options-open" : ""}`}><svg className="mistake-select-subject-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m3 10 9-7 9 7M4 10h16M5 10v9m5-9v9m4-9v9m5-9v9M3 19h18M2 22h20" /></svg><button type="button" id="mistake-subject-select" className="mistake-subject-select-trigger" role="combobox" aria-labelledby="mistake-subject-label" aria-haspopup="listbox" aria-expanded={showMistakeSubjectOptions} aria-controls="mistake-subject-options" onClick={() => setShowMistakeSubjectOptions((value) => !value)} onKeyDown={(event) => { if (event.key === "Escape") setShowMistakeSubjectOptions(false); if (event.key === "ArrowDown" && !showMistakeSubjectOptions) { event.preventDefault(); setShowMistakeSubjectOptions(true); requestAnimationFrame(() => document.querySelector("#mistake-subject-options [role=option]")?.focus()); } }}>{mistakeSubjectSelection || "Choose a subject"}</button><svg className="mistake-select-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m4 8 8 8 8-8" /></svg></div>{showMistakeSubjectOptions && <div className="mistake-subject-options" id="mistake-subject-options" role="listbox" aria-labelledby="mistake-subject-label"><button type="button" id="mistake-subject-first-option" role="option" aria-selected={!mistakeSubjectSelection} className={!mistakeSubjectSelection ? "selected" : ""} onClick={() => { setMistakeSubjectSelection(""); setShowMistakeSubjectOptions(false); }} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); setShowMistakeSubjectOptions(false); document.getElementById("mistake-subject-select")?.focus(); } else if (event.key === "ArrowDown") { event.preventDefault(); event.currentTarget.nextElementSibling?.focus(); } }}>Choose a subject</button>{mistakeSubjectOptions.map((item) => <button type="button" key={item} role="option" aria-selected={mistakeSubjectSelection === item} className={mistakeSubjectSelection === item ? "selected" : ""} onClick={() => { setMistakeSubjectSelection(item); setShowMistakeSubjectOptions(false); }} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); setShowMistakeSubjectOptions(false); document.getElementById("mistake-subject-select")?.focus(); } else if (event.key === "ArrowDown") { event.preventDefault(); event.currentTarget.nextElementSibling?.focus(); } else if (event.key === "ArrowUp") { event.preventDefault(); event.currentTarget.previousElementSibling?.focus(); } }}>{item}{mistakeSubjectSelection === item && <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6" /></svg>}</button>)}</div>}<button className="primary-button" disabled={!mistakeSubjectSelection} onClick={() => { setMistakeSubjectFilter(mistakeSubjectSelection); setMistakeSort("Newest"); setMistakeSearch(""); go("Mistake List"); }}>View Mistakes <span>→</span></button></div>}</section></Content>}
      {screen === "Mistake List" && <Content className="mistake-list-page" title={mistakeSubjectFilter === "All subjects" ? "All Mistakes" : `${mistakeSubjectFilter} Mistakes`} subtitle={`${filteredMistakeItems.length} ${filteredMistakeItems.length === 1 ? "mistake" : "mistakes"}${mistakeSubjectFilter === "All subjects" ? " across all subjects" : ` in ${mistakeSubjectFilter}`}.`} back={() => go("Mistake Book")} character="reading"><div className="mistake-list-toolbar"><label><span>⌕</span><input aria-label="Search mistakes" placeholder="Search question or topic" value={mistakeSearch} onChange={(event) => setMistakeSearch(event.target.value)} /></label><select aria-label="Sort mistakes" value={mistakeSort} onChange={(event) => setMistakeSort(event.target.value)}><option value="Newest">Newest</option><option value="Oldest">Oldest</option></select></div>{filteredMistakeItems.length ? filteredMistakeItems.map((prompt,index)=>{const item=questions.find((question)=>question.prompt===prompt);return <article className="mistake-list-item" key={`${prompt}-${index}`}><span className="mistake-list-number">{index+1}</span><div><p>{questionPreviewText(prompt)}</p><small>{item?.subject || "PYQ"}</small></div><button aria-label="Review mistake" onClick={() => startPractice(item?.subject || "Polity", prompt)}>›</button></article>;}) : <Empty icon="✓" title={mistakeSearch ? "No matching mistakes" : "No mistakes to review"} text={mistakeSearch ? "Try another search or topic." : "Questions you answer incorrectly will appear here."} />}</Content>}

      {screen === "Notes" && <Content className="notes-page" title="My Notes" subtitle="Jot down what matters." back={() => go("Home")} character="reading"><div className="notes-toolbar"><div><b>My Notes ({notes.length})</b><small>{notes.length ? "Tap a note to open and edit it." : "Your saved notes"}</small></div>{notes.length > 1 && <button className="text-action" onClick={() => setToast("Notes are in their saved order")}>↻ Reset Order</button>}</div>{notes.length > 0 && <div className="notes-list">{notes.map((note) => { const plainText = notePlainText(note.text); const words = plainText.split(/\s+/).filter(Boolean).length; const title = plainText.split(/\n/)[0].slice(0, 42) || "Untitled note"; return <article className={`note-card${draggedNoteId === note.id ? " dragging" : ""}`} data-note-id={note.id} key={note.id} role="button" tabIndex={0} onDragOver={(event) => { if (noteDragRef.current) { event.preventDefault(); moveNote(noteDragRef.current.id, note.id); } }} onDrop={(event) => { event.preventDefault(); finishNativeNoteDrag(); }} onClick={() => openNoteEditor(note)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openNoteEditor(note); } }}><button type="button" draggable className="note-drag-handle" aria-label={`Reorder ${title}`} onClick={(event) => event.stopPropagation()} onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; noteDragRef.current = { id: note.id, moved: true }; setDraggedNoteId(note.id); }} onDragEnd={finishNativeNoteDrag} onKeyDown={(event) => { event.stopPropagation(); if (event.key === "ArrowUp" && notes.findIndex((item) => item.id === note.id) > 0) moveNote(note.id, notes[notes.findIndex((item) => item.id === note.id) - 1].id); if (event.key === "ArrowDown" && notes.findIndex((item) => item.id === note.id) < notes.length - 1) moveNote(note.id, notes[notes.findIndex((item) => item.id === note.id) + 1].id); }} onPointerDown={(event) => startNoteDrag(event, note.id)} onPointerMove={moveNoteDrag} onPointerUp={endNoteDrag} onPointerCancel={endNoteDrag}>⠿</button><div className="note-card-copy"><b>{title}</b><small>{words} words · {note.date || "Saved note"}</small></div><button aria-label={`More options for ${title}`} aria-haspopup="menu" aria-expanded={noteMenuId === note.id} onClick={(event) => { event.stopPropagation(); setNoteMenuId((id) => id === note.id ? null : note.id); }}>⋮</button>{noteMenuId === note.id && <div className="note-actions-menu" role="menu" onClick={(event) => event.stopPropagation()}><button role="menuitem" onClick={() => openNoteEditor(note)}>Edit note</button><button role="menuitem" className="delete" onClick={() => deleteNote(note)}>Delete note</button></div>}</article>; })}</div>}{!editingNote && <div className="note-create-dock"><p>Start writing your ideas.</p><button className="primary-button" onClick={() => openNoteEditor()}>Create new note <span>＋</span></button></div>}{editingNote && <div className="note-editor-backdrop" role="presentation" onClick={closeNoteEditor}><section className="note-editor-dialog" role="dialog" aria-modal="true" aria-labelledby="note-editor-title" onClick={(event) => event.stopPropagation()}><header><div><h2 id="note-editor-title">{editingNoteId !== null ? "Edit note" : "New note"}</h2><p>Write down what you want to remember.</p></div><button className="note-editor-close" aria-label="Close note editor" onClick={closeNoteEditor}>×</button></header><textarea className="note-input" aria-label="Note text" value={noteDraft} onChange={(event) => setNoteDraft(event.target.value)} placeholder="Write a quick note…" rows={5} /><div className="note-editor-actions"><button className="ghost-button" onClick={closeNoteEditor}>Cancel</button><button className="primary-button" onClick={saveNote} disabled={!noteDraft.trim()}>{editingNoteId !== null ? "Update note" : <>Save note <span>＋</span></>}</button></div></section></div>}</Content>}

      {screen === "Study Timer" && <Content className="timer-page" title="Study Timer" subtitle="" back={() => go("Home")}><div className="timer-modes">{["Stopwatch", "Countdown", "Pomodoro"].map((item) => <button className={mode === item ? "selected" : ""} key={item} onClick={() => { setMode(item); setTimerRunning(false); const minutes = item === "Pomodoro" ? focusMinutes : item === "Countdown" ? 10 : 0; setTimerMinutes(minutes); setTimerDurationDraft(String(minutes)); setSeconds(minutes * 60); }}><span>{item === "Stopwatch" ? "◷" : item === "Countdown" ? "⌛" : "◉"}</span>{item}</button>)}</div>{mode !== "Stopwatch" && <div className="timer-duration-setting"><label htmlFor="timer-duration">Duration</label><div className="timer-duration-input"><button type="button" aria-label="Decrease duration by one minute" disabled={timerRunning || timerMinutes <= 1} onClick={() => setTimerDuration(timerMinutes - 1)}>−</button><input id="timer-duration" type="text" inputMode="numeric" pattern="[0-9]*" value={timerDurationDraft} disabled={timerRunning} onChange={(event) => { const value = event.target.value; if (/^\d*$/.test(value)) setTimerDurationDraft(value); }} onBlur={() => { if (!timerDurationDraft) setTimerDurationDraft(String(timerMinutes)); else setTimerDuration(timerDurationDraft); }} /><span>min</span><button type="button" aria-label="Increase duration by one minute" disabled={timerRunning || timerMinutes >= 999} onClick={() => setTimerDuration(timerMinutes + 1)}>+</button></div></div>}<div className="timer-face"><div className="timer-progress" style={{ "--progress-angle": `${timerProgress * 3.6}deg` }}><span className="timer-plant" aria-hidden="true"><svg viewBox="0 0 36 36" fill="none"><circle cx="18" cy="18" r="17" stroke="currentColor" strokeOpacity=".45"/><path d="M18 25v-9m0 4c-5.4 0-8-2.6-8-7 5.4 0 8 2.6 8 7Zm0-2c0-5 2.5-7.5 7.5-7.5 0 5-2.5 7.5-7.5 7.5Z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg></span><span className="timer-caption">{mode === "Pomodoro" ? "Focus Time" : `${mode} session`}</span><strong>{formatTime(seconds)}</strong><small>Do it for your dream &lt;3</small></div></div><div className="timer-actions"><button className="timer-play" aria-label={timerRunning ? "Pause timer" : "Start timer"} onClick={() => setTimerRunning((value) => !value)}>{timerRunning ? "Ⅱ" : "▶"}</button><button className="timer-stop" aria-label="Reset timer" onClick={() => { setTimerRunning(false); setSeconds(mode === "Stopwatch" ? 0 : timerMinutes * 60); }}>■</button></div>{mode === "Pomodoro" && <div className="timer-presets"><h3>Session Presets</h3>{[["Focus Time", focusMinutes * 60, `${focusMinutes} min`, "violet"], ["Short Break", 300, "5 min", "teal"], ["Long Break", 900, "15 min", "blue"]].map(([label, value, duration, tone]) => <button className="timer-preset" key={label} onClick={() => { const minutes = label === "Focus Time" ? focusMinutes : value / 60; setMode("Pomodoro"); setTimerMinutes(minutes); setTimerDurationDraft(String(minutes)); setSeconds(minutes * 60); setTimerRunning(false); }}><span className={`timer-preset-icon ${tone}`}>{label === "Focus Time" ? "♧" : label === "Short Break" ? "◉" : "✦"}</span><b>{label}</b><small>{duration}</small><span className="chevron">›</span></button>)}</div>}</Content>}

      {screen === "Meditation" && <Content className="meditation-page" title="" subtitle="" back={() => { setMeditationRunning(false); go("Home"); }}><button className={`meditation-sound${showMusicControls ? " controls-open" : ""}`} aria-label={showMusicControls ? "Close music controls" : "Open music controls"} aria-expanded={showMusicControls} onClick={() => setShowMusicControls((visible) => !visible)}>{showMusicControls ? "×" : "♫"}</button><div className="meditation-intro"><div><p>Take a deep breath, let’s <b>clear your mind.</b></p><small>Meditation helps you relax, reduce stress and improve focus.</small></div><MeditationMascot /></div><section className="meditation-card"><div className="meditation-time-label"><span />Meditation Time<span /></div><div className="meditation-ring" style={{ "--progress-angle": `${meditationProgress * 3.6}deg` }}><div className="meditation-scene"><strong>{formatTime(meditationSeconds)}</strong><small>♧ Meditation</small></div></div><div className="meditation-presets">{[5,10,15].map((minutes) => <button key={minutes} className={meditationMinutes === minutes ? "selected" : ""} onClick={() => { setMeditationMinutes(minutes); setMeditationSeconds(minutes * 60); setMeditationRunning(false); }}><b>{minutes}</b><small>min</small></button>)}</div></section><div className="meditation-tip"><span>♧</span><p>Tip: Close your eyes. Focus on a white dot with a black background in your mind.</p></div><button className="primary-button meditation-start" onClick={() => { if (meditationSeconds === 0) setMeditationSeconds(meditationMinutes * 60); setMeditationRunning((value) => !value); }}>{meditationRunning ? "Ⅱ  Pause Meditation" : "▶  Start Meditation"}</button></Content>}

      {screen === "My Habits" && <Content className="habits-page" title="My Habits" subtitle="Build habits. Stay consistent." back={() => go("Home")}>
        <button className="habit-add-top" aria-label="Add new habit" onClick={() => openHabitForm()}>＋</button>
        <div className="habits-date">
          <button aria-label="Previous day" onClick={() => setHabitDate((value) => new Date(value.getFullYear(), value.getMonth(), value.getDate() - 1))}>‹</button>
          <div><small>{isHabitDateToday ? "Today" : habitDate.toLocaleDateString("en-IN", { weekday: "long" })}</small><b>{habitDate.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })}</b><span>{habitDate.toLocaleDateString("en-IN", { weekday: "long" })}</span></div>
          <button aria-label="Next day" disabled={isHabitDateToday} onClick={() => setHabitDate((value) => new Date(value.getFullYear(), value.getMonth(), value.getDate() + 1))}>›</button>
        </div>
        <div className="habit-summary"><div><small>{habits.length} {habits.length === 1 ? "habit" : "habits"}</small><h2>{habits.filter((habit) => habit.done).length} completed {isHabitDateToday ? "today" : "this day"}</h2></div><span className="habit-summary-icon">▥</span></div>
        <div className="section-heading"><h3>{isHabitDateToday ? "Today’s Habits" : "Habits for this day"}</h3><span>{habitBusy ? "Saving…" : ""}</span></div>
        {habits.length ? habits.map((habit) => <article className={`habit-row ${habit.done ? "done" : ""}`} key={habit.id}>
          <span className="habit-symbol">▥</span><span className="habit-copy"><b>{habit.name}</b><small>{habit.target_amount || 1} {habit.unit || "time"} · Daily goal</small></span>
          <button className="habit-consistency" onClick={() => { setHabitDate(new Date()); setConsistencyHabit(habit); }}>▦ Check consistency</button>
          <button className={`habit-status complete ${habit.done ? "is-done" : ""}`} onClick={() => setHabitCompletion(habit, true)} disabled={habitBusy}>{habit.done ? "✓ Completed" : "✓ Complete"}</button>
          <button className={`habit-status not-done ${!habit.done ? "selected" : ""}`} onClick={() => setHabitCompletion(habit, false)} disabled={habitBusy}>Not done</button>
          <div className="habit-actions"><button className="habit-more" aria-label={`More options for ${habit.name}`} aria-expanded={habitMenuId === habit.id} onClick={() => setHabitMenuId((id) => id === habit.id ? null : habit.id)}>⋮</button>
            {habitMenuId === habit.id && <div className="habit-action-menu"><button onClick={() => openHabitForm(habit)}>Edit habit</button><button className="danger" onClick={() => deleteHabit(habit)}>Remove habit</button></div>}
          </div>
        </article>) : <Empty icon="✓" title="No habits yet" text="Add a habit to start tracking your daily routine." />}
        <button className="primary-button habit-add-bottom" onClick={() => openHabitForm()}>＋ Add New Habit</button>
        {showHabitForm && <div className="habit-modal-backdrop" onClick={closeHabitForm}><form className="habit-modal" onSubmit={(event) => { event.preventDefault(); saveHabit(); }} onClick={(event) => event.stopPropagation()}>
          <button type="button" className="habit-modal-close" aria-label="Close" onClick={closeHabitForm}>×</button><h2>{editingHabit ? "Edit Habit" : "Add New Habit"}</h2>
          <label htmlFor="habit-name">Habit name</label><input id="habit-name" autoFocus value={habitDraft} onChange={(event) => setHabitDraft(event.target.value)} placeholder="e.g. Read a chapter" maxLength={80} required />
          <button className="primary-button" type="submit" disabled={habitBusy}>{habitBusy ? "Saving…" : editingHabit ? "Save Changes" : "Create Habit"} <span>→</span></button>
        </form></div>}
        {consistencyHabit && <div className="habit-modal-backdrop" onClick={() => setConsistencyHabit(null)}><section className="habit-calendar-modal" onClick={(event) => event.stopPropagation()}>
          <button className="habit-modal-close" aria-label="Close calendar" onClick={() => setConsistencyHabit(null)}>×</button><div className="habit-calendar-heading"><span>▥</span><h2>Habit Consistency</h2><small>{consistencyHabit.name}</small></div>
          <div className="habit-calendar-month"><button aria-label="Previous month" onClick={() => setHabitDate((value) => new Date(value.getFullYear(), value.getMonth() - 1, 1))}>‹</button><b>{habitDate.toLocaleDateString("en-US", { month: "long", year: "numeric" })}</b><button aria-label="Next month" disabled={habitDate.getFullYear() === new Date().getFullYear() && habitDate.getMonth() >= new Date().getMonth()} onClick={() => setHabitDate((value) => new Date(value.getFullYear(), value.getMonth() + 1, 1))}>›</button></div>
          <div className="habit-calendar-grid">{["S","M","T","W","T","F","S"].map((day, index) => <span key={`${day}-${index}`}>{day}</span>)}{Array.from({ length:firstHabitWeekday },(_,i)=><i key={`blank-${i}`} />)}{Array.from({ length:daysInHabitMonth },(_,i)=>{ const dayDate = new Date(habitDate.getFullYear(), habitDate.getMonth(), i + 1); const key = localDateKey(dayDate); const future = key > localDateKey(); const classes = [habitHistory[key] === true ? "completed" : "", habitHistory[key] === false ? "missed" : "", key === habitDateKey ? "selected" : ""].filter(Boolean).join(" "); return <button key={key} className={classes} disabled={future} aria-label={`${key}${habitHistory[key] === true ? ", completed" : habitHistory[key] === false ? ", not completed" : ""}`} onClick={() => setHabitDate(dayDate)}>{i + 1}</button>;})}</div>
          <div className="habit-calendar-legend"><span>● Completed</span><span>● Not done</span></div>
          {(() => { const now = new Date(); const trackedDays = habitDate.getFullYear() < now.getFullYear() || (habitDate.getFullYear() === now.getFullYear() && habitDate.getMonth() < now.getMonth()) ? daysInHabitMonth : habitDate.getFullYear() === now.getFullYear() && habitDate.getMonth() === now.getMonth() ? now.getDate() : 0; const completedDays = Object.values(habitHistory).filter(Boolean).length; const percent = trackedDays ? Math.round(completedDays / trackedDays * 100) : 0; return <div className="habit-calendar-stats"><div><b>{habitHistoryLoading ? "…" : completedDays}</b><small>days completed</small></div><div><b>{habitHistoryLoading ? "…" : trackedDays}</b><small>days elapsed</small></div><div><b>{habitHistoryLoading ? "…" : `${percent}%`}</b><small>consistency</small></div></div>;})()}
          <div className="habit-calendar-tip">{habitHistoryLoading ? "Loading your saved activity…" : "Tip: Keep consistency above 80%"}</div>
        </section></div>}
      </Content>}

      {screen === "Analytics & Streak" && <Content className="analytics-page" title="Analytics" subtitle="Track your learning journey." back={() => go("Home")}><div className="analytics-completed-card"><div><small>PYQs Completed</small><strong>{completedQuestionCount.toLocaleString()} <span>/ {questions.length.toLocaleString()}</span></strong></div><b>{completedPercent}%</b><div className="analytics-progress"><span style={{width:`${completedPercent}%`}} /></div></div><div className="analytics-summary-grid"><div className="analytics-stat-card"><span>▥</span><small>Incorrect Answers</small><b>{Math.max(0,analytics.attempted-analytics.correctCount).toLocaleString()}</b><em>Keep reviewing to improve!</em><i className="pink-progress" /></div><div className="analytics-stat-card"><span>◌</span><small>Overall Accuracy</small><b>{analytics.correct}%</b><em>{analytics.attempted ? "Good job! Keep it up!" : "Start a practice session"}</em><i className="green-progress" /></div></div><div className="analytics-strength-grid"><section><h3><span>♧</span> Strongest</h3>{strongestSubjects.length ? strongestSubjects.map((item) => <div key={item.name}><span>{item.name}</span><b>{item.accuracy}%</b></div>) : <p>Your strongest subjects will appear after practice.</p>}</section><section><h3><span>✦</span> Needs Attention</h3>{attentionSubjects.length ? attentionSubjects.map((item) => <div key={item.name}><span>{item.name}</span><b>{item.accuracy}%</b></div>) : <p>Practice another subject to compare your results.</p>}</section></div><section className="subject-performance"><div className="subject-performance-heading"><h3>Subject Performance</h3><button onClick={() => setToast("Showing all available subjects")}>View all ›</button></div><div className="subject-performance-columns"><span>SUBJECT</span><span>COMPLETION</span><span>ACCURACY</span></div>{subjectPerformance.length ? subjectPerformance.map((item) => <div className="subject-performance-row" key={item.name}><span><i>♧</i>{item.name}</span><div><small>{item.completion}%</small><b><i style={{width:`${item.completion}%`}} /></b></div><strong>{item.attempted ? `${item.accuracy}%` : "—"}</strong></div>) : <p className="subject-performance-empty">Questions and results will appear here after your first practice session.</p>}</section>{showStreakDetails && <div className="analytics-modal-backdrop" onClick={() => setShowStreakDetails(false)}><section className="streak-details-modal" onClick={(event) => event.stopPropagation()}><button className="analytics-close" aria-label="Close streak details" onClick={() => setShowStreakDetails(false)}>×</button><div className="streak-modal-heading"><span className="streak-cloud">☁</span><div><h2>Streaks with Cloudy</h2><p>Keep your streak alive!</p></div></div><div className="streak-current-card"><div><small>Current Streak</small><strong>{analytics.streak} <span>days</span></strong><p>Keep it going{displayName ? `, ${displayName}` : ""}! 👋</p></div><div><small>Best streak</small><b>{analytics.bestStreak} days</b></div><div className="streak-week">{Array.from({length:7},(_,index)=>{const date=new Date();date.setDate(date.getDate()-(6-index));const dayKey=date.toLocaleDateString("en-CA");const completed=qualifiesForStreak(attemptHistory, dayKey);return <span key={dayKey} className={completed?"done":""}><i>{completed?"✓":"○"}</i><small>{index===6?"Today":date.toLocaleDateString("en-US",{weekday:"short"})}</small></span>;})}</div></div><div className="streak-how-card"><b>♧ &nbsp; How streak works</b><p>Your streak counts days when you practice 15 questions or more every day.</p><small>• Complete 15 or more questions in a day to keep your streak alive.</small><small>• If you miss a day, your streak resets to 0.</small></div></section></div>}</Content>}

      {screen === "Streaks with Cloudy" && <Content className="streak-page" title="Streak" subtitle="Track your learning journey." back={() => go("Home")} character="happy"><button className="streak-info-button" aria-label="How streaks work" onClick={() => setToast("Practice 15 or more questions each day to keep your streak")}>ⓘ</button><section className="streak-current-card"><div className="streak-card-top"><div><small><img className="streak-metric-icon" src="/streak-assets/flame.png" alt="" />Current Streak</small><strong>{analytics.streak} <span>days</span></strong><p>Keep it going{displayName ? `, ${displayName}` : ""}! ✨</p></div><div><small><img className="streak-metric-icon" src="/streak-assets/flame.png" alt="" />{analytics.bestStreak} days</small><b>Best Streak</b></div></div><div className="streak-week">{Array.from({length:7},(_,index)=>{const date=new Date();date.setDate(date.getDate()-(6-index));const dayKey=date.toLocaleDateString("en-CA");const completed=qualifiesForStreak(attemptHistory, dayKey);return <span key={dayKey} className={completed?"done":""}><i>✓</i><small>{index===6?"Today":date.toLocaleDateString("en-US",{weekday:"short"})}</small></span>;})}</div></section><section className="streak-how-card"><span className="streak-how-icon" aria-hidden="true"><img src="/streak-assets/chart.png" alt="" /></span><div className="streak-how-copy"><b>How streak works</b><p>Your streak is counted as valid when you practice <strong>15 questions or more everyday.</strong></p><hr aria-hidden="true" /><small>Complete 15 or more questions in a day to keep your streak alive.</small><small>If you miss a day, your streak resets to 0.</small></div><img className="streak-how-illustration" src="/streak-assets/clipboard.png" alt="" /></section></Content>}
      {screen === "CSR Activity" && <Content className="impact-page" title="" subtitle="" back={() => go("Home")}>
        <header className="impact-title"><span aria-hidden="true">♡</span><h1>Social Impact</h1></header>
        <div className="impact-tabs" role="tablist" aria-label="Social Impact">
          <button type="button" role="tab" aria-selected={socialImpactTab === "about"} className={socialImpactTab === "about" ? "active" : ""} onClick={() => setSocialImpactTab("about")}>What is it?</button>
          <button type="button" role="tab" aria-selected={socialImpactTab === "details"} className={socialImpactTab === "details" ? "active" : ""} onClick={() => setSocialImpactTab("details")}>View in Detail</button>
        </div>
        {socialImpactLoading && <p className="impact-status" role="status">Loading Social Impact information…</p>}
        {socialImpactError && <p className="impact-status error" role="alert">{socialImpactError} <button type="button" onClick={() => setScreen("Home")}>Back</button></p>}
        {!socialImpactError && socialImpactTab === "about" && <>
          <section className="impact-info-card" aria-label="How Social Impact works">
            {[["♧", socialImpact.sections?.howItWorks], ["♧", socialImpact.sections?.transparency], ["♧", socialImpact.sections?.partners]].map(([glyph, section]) => <article className="impact-info-row" key={section?.title}><span aria-hidden="true">{glyph}</span><div><b>{section?.title}</b><p>{section?.body}</p></div></article>)}
          </section>
          <section className="impact-founder-card"><span className="impact-quote-mark" aria-hidden="true">“</span><h2>{socialImpact.founder?.title}</h2><p>{socialImpact.founder?.body}</p><div><span aria-hidden="true">♡</span><small>{socialImpact.founder?.signoff}<b>{socialImpact.founder?.name}</b></small></div></section>
          {socialImpact.instagramUrl && <a className="impact-website-button" href={socialImpact.instagramUrl} target="_blank" rel="noopener noreferrer">Explore Impact on Instagram <span aria-hidden="true">↗</span></a>}
        </>}
        {!socialImpactError && socialImpactTab === "details" && <>
          <section className="impact-gallery-banner"><div className="impact-gallery-icon" aria-hidden="true">▧</div><div><b>See the impact beyond the numbers</b><small>Photos, activities and stories from our initiatives.</small></div>{socialImpact.instagramUrl ? <a href={socialImpact.instagramUrl} target="_blank" rel="noopener noreferrer">Explore Impact Gallery <span aria-hidden="true">↗</span></a> : <button type="button" disabled title="The Instagram profile has not been configured by an admin.">Explore Impact Gallery <span aria-hidden="true">↗</span></button>}</section>
          <section className="impact-donations" aria-label="Monthly donation records">
            {socialImpact.donations?.length ? socialImpact.donations.map((record) => {
              const expanded = expandedDonationId === record.id;
              const donationMonth = new Date(Number(record.year), Number(record.month) - 1, 1);
              const recordsUrl = record.googleDriveUrl || record.receipts?.find((receipt) => receipt.url)?.url;
              return <article className={`impact-donation${expanded ? " expanded" : ""}`} key={record.id}>
                <div className="impact-donation-heading"><button className="impact-donation-toggle" type="button" aria-expanded={expanded} onClick={() => setExpandedDonationId(expanded ? "" : record.id)}><span><b>{donationMonth.toLocaleDateString("en-IN", { month: "long", year: "numeric" })}</b><small>{record.purpose}</small></span></button><strong className="impact-donation-amount">₹{(record.amountPaise / 100).toLocaleString("en-IN")}</strong>{recordsUrl ? <a className="impact-records-button" href={recordsUrl} target="_blank" rel="noopener noreferrer" aria-label={`Open donation records for ${record.purpose}`}><span className="impact-records-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M3.5 6.5h6l2 2h9v10h-17zM3.5 8.5v10" /></svg></span><span>View Records</span><span aria-hidden="true">↗</span></a> : <span className="impact-records-placeholder">No link</span>}<button className="impact-chevron" type="button" aria-label={expanded ? "Collapse donation" : "Expand donation"} aria-expanded={expanded} onClick={() => setExpandedDonationId(expanded ? "" : record.id)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 15 6-6 6 6" /></svg></button></div>
                {expanded && <div className="impact-donation-details">{record.description && <p>{record.description}</p>}{record.founderComment && <blockquote><b>Founder’s Comment</b><p>{record.founderComment}</p></blockquote>}<div className="impact-receipts">{record.receipts?.filter((receipt) => receipt.url).length ? record.receipts.filter((receipt) => receipt.url).map((receipt) => <a key={`${record.id}-${receipt.name}`} href={receipt.url} target="_blank" rel="noopener noreferrer">View PDF receipt: {receipt.name} ↗</a>) : !recordsUrl && <small>No receipt has been published for this donation yet.</small>}</div></div>}
              </article>;
            }) : <p className="impact-empty">Monthly donation records will appear here when they have been published.</p>}
          </section>
        </>}
      </Content>}

      {screen === "About You" && <Content className="about-you-page" title="A little about you" subtitle="We’ll tailor your UPSC preparation to your goals." back={() => go("Welcome")} character><form className="about-you-form" onSubmit={saveAboutYou}><label className="about-name-field" htmlFor="about-name">Your name<span className="about-input-wrap"><img src={figmaAsset.profile} alt="" /><input id="about-name" value={profileName} onChange={(event) => setProfileName(event.target.value)} placeholder="Enter your name" maxLength={80} required /></span></label><fieldset><legend>How many attempts have you taken?</legend><div className="about-choice-row">{["0", "1", "2", "3+"].map((value) => <button type="button" key={value} className={aboutExamCount === value ? "selected" : ""} onClick={() => setAboutExamCount(value)}>{value}</button>)}</div></fieldset><label className="about-year-field">Target exam year<span className="about-input-wrap"><span aria-hidden="true">▣</span><select value={aboutTargetYear} onChange={(event) => setAboutTargetYear(event.target.value)}><option value="">Select your target year</option>{targetExamYearOptions.map((year) => <option key={year}>{year}</option>)}</select></span></label><div className="about-tip"><span>✦</span><p><b>Made for your preparation</b><small>Your selections help personalize your study recommendations and progress.</small></p></div><button className="primary-button full-button" type="submit">Start My Preparation</button></form></Content>}
      {screen === "Refer & Earn" && <Content className="referral-page" title="Refer & Earn" subtitle="Share the benefits. Earn more study time." back={() => go("My Profile")}><div className="referral-hero"><span className="referral-gift" aria-hidden="true">🎁</span><div className="referral-offers"><article><small>GIVE 20% OFF</small><b>Your friend<br /><em>20% off</em><br />their yearly plan</b></article><article><small>GET REWARDED</small><b>You receive<br /><em>1 month</em><br />per successful referral</b></article></div><p>Your reward applies after your friend subscribes.</p></div><div className="referral-code-card"><div><small>Your referral code</small><b>{referralCode}</b></div><button onClick={copyReferralCode}><span aria-hidden="true">▢</span> Copy</button></div><button className="primary-button full-button referral-share" onClick={shareReferral}><span aria-hidden="true">↗</span> Invite Friends Now</button><section className="referral-steps"><h2>How it works</h2>{[["↗", "Invite your friends", "Share your unique code via WhatsApp or any other platform."], ["♙", "Your friend subscribes", "They get 20% off on a yearly plan if eligible."], ["✦", "You get rewarded", "You receive 1 extra month for every successful referral."]].map(([symbol, title, body]) => <div key={title}><span>{symbol}</span><p><b>{title}</b><br />{body}</p></div>)}</section><div className="referral-results"><div><span>✧</span><small>Successful Referrals</small><b>0</b></div><i /><div><span>♛</span><small>Months Earned</small><b>0</b></div></div></Content>}
      {screen === "Account Settings" && <Content className="account-settings-page" title="Account Settings" subtitle="Your information and security" back={() => go("My Profile")} character><form onSubmit={saveAccountSettings}><h2 className="account-section-label">PERSONAL INFORMATION</h2><div className="account-info-card"><label><span>♙</span><small>Name<input disabled={!accountEditing} value={profileName} onChange={(event) => setProfileName(event.target.value)} /></small><button type="button" aria-label="Edit name" onClick={() => setAccountEditing(true)}>✎</button></label><label><span>✉</span><small>Email<input disabled={!accountEditing} type="email" value={accountEmail} onChange={(event) => setAccountEmail(event.target.value)} placeholder={user?.phone && !user?.email ? "Add an email address" : ""} /></small><button type="button" aria-label="Edit email" onClick={() => setAccountEditing(true)}>✎</button></label><label><span>♧</span><small>Phone<input disabled={!accountEditing} type="tel" value={accountPhone} onChange={(event) => setAccountPhone(event.target.value)} placeholder="Add a phone number" /></small><button type="button" aria-label="Edit phone number" onClick={() => setAccountEditing(true)}>✎</button></label><label><span>▣</span><small>Target exam year<select disabled={!accountEditing} value={targetExamYearOptions.includes(aboutTargetYear || user?.user_metadata?.target_year) ? (aboutTargetYear || user?.user_metadata?.target_year) : ""} onChange={(event) => setAboutTargetYear(event.target.value)}><option value="">Select target year</option>{targetExamYearOptions.map((year) => <option key={year}>{year}</option>)}</select></small><button type="button" aria-label="Edit target year" onClick={() => setAccountEditing(true)}>✎</button></label></div>{accountEditing && <button className="primary-button full-button" type="submit">Save changes</button>}</form><h2 className="account-section-label">ACCOUNT ACTIONS</h2><div className="account-action-card"><button onClick={signOutApp}><span>⇥</span><b>Sign out</b><i>›</i></button><button onClick={() => setToast("Privacy and security settings will be available here.")}><span>♢</span><b>Privacy and security</b><i>›</i></button></div><h2 className="account-section-label danger-label">DANGER ZONE</h2><button className="delete-account-card" onClick={() => setToast("Contact support to request account deletion.")}><span>♜</span><span><b>Delete account</b><small>Permanently remove your account and data</small></span><i>›</i></button></Content>}
      {screen === "My Profile" && <Content className="profile-page" title="My Profile" subtitle="Manage Profile" back={() => go("Home")}><div className="profile-card">{avatarUrl ? <img className="profile-photo" src={avatarUrl} alt={`${displayName || "Your"} profile photo`} /> : <span className="profile-photo profile-photo-placeholder" aria-hidden="true"><img src={figmaAsset.profile} alt="" /></span>}<h2>{displayName || "Enter your name"}</h2><p>{user?.email || user?.phone || "Email not added"}</p>{user?.phone && !user?.email && <button type="button" className="profile-email-action" onClick={() => { setAccountEmail(""); setAccountPhone(user.phone); setAccountEditing(true); go("Account Settings"); }}>Add email address</button>}<small className="member-since">{user?.created_at ? `Member since ${new Date(user.created_at).toLocaleDateString("en-IN", { month: "short", year: "numeric" })}` : ""}</small>{user ? <><button type="button" className="outline-button avatar-upload-button" onClick={() => avatarInputRef.current?.click()} disabled={avatarBusy}>{avatarBusy ? "Uploading photo…" : "Change profile photo"}</button><input ref={avatarInputRef} className="avatar-file-input" type="file" accept="image/jpeg,image/png,image/webp,image/gif" onChange={uploadAvatar} disabled={avatarBusy} aria-label="Choose a profile photo" /><button className="outline-button" onClick={() => setEditingProfile((value) => !value)}>{editingProfile ? "Cancel" : "Edit profile"}</button></> : <button className="outline-button" onClick={() => go("Welcome")}>Sign in to change photo</button>}{editingProfile && <form className="auth-form" onSubmit={saveProfile}><label htmlFor="profile-name">Full name</label><input id="profile-name" value={profileName} onChange={(event) => setProfileName(event.target.value)} maxLength={80} required /><button className="primary-button full-button" type="submit">Save profile <span>→</span></button></form>}</div><div className="profile-row"><span>✉</span><div><small>{user?.email ? "EMAIL" : user?.phone ? "PHONE" : "CONTACT"}</small><b>{user?.email || user?.phone || (user ? "Email not added" : "Not signed in")}</b></div>{user && <span>✓</span>}</div><div className="profile-row"><span>◷</span><div><small>MEMBERSHIP</small><b>{membershipAccess.eligible ? `${membershipAccess.plan?.name || "Premium"} membership · Active` : membershipAccess.status === "loading" ? "Checking membership…" : membershipAccess.status === "expired" ? "Membership expired" : membershipAccess.status === "cancelled" ? "Membership cancelled" : membershipAccess.status === "unavailable" ? "Status unavailable" : "Free account"}</b></div><button className="text-action" onClick={() => go("Subscription")}>View membership</button></div><div className="section-heading"><h3>Account Settings</h3></div>{[["♙", "Account Settings", "Manage your personal information"], ["♧", "Refer & Earn", "Invite your friends and earn rewards"], ["▣", "Terms & Policy", "Read our terms and privacy policy"], ["?", "Help & Support", "Get help and contact support"]].map(([glyph, item, subtitle]) => <button className="choice-row" key={item} onClick={() => item === "Account Settings" || item === "Refer & Earn" ? go(item) : setToast(`${item} will be available here.`)}><span className="profile-setting-icon">{glyph}</span><span><b>{item}</b><small>{subtitle}</small></span><span className="chevron">›</span></button>)}{user ? <button className="quiet-link" onClick={signOutApp}>Sign out</button> : <button className="quiet-link" onClick={() => go("Welcome")}>Sign in or create account</button>}</Content>}

      {screen === "Auth" && <Content title={authMode === "signup" ? "Create your account" : "Welcome to PYQ Cloud"} subtitle={authMode === "signup" ? "Sign up to save your progress and study data." : "Sign in to keep your learning in sync."} back={() => go("Welcome")}><div className="auth-card"><div className="auth-symbol">☁</div><h2>{authMode === "signup" ? "Start your preparation." : "Make every session count."}</h2><p>{authMode === "signup" ? "Create an account to keep your learning in sync." : "Save your progress and pick up wherever you left off."}</p>{authError && <p className="auth-feedback error" role="alert">{authError}</p>}{authNotice && <p className="auth-feedback" role="status">{authNotice}</p>}<form className="auth-form" onSubmit={submitAuth}><label htmlFor="email">Email address</label><input id="email" name="email" type="email" autoComplete="email" value={authEmail} onChange={(event) => setAuthEmail(event.target.value)} placeholder="you@example.com" required /><label htmlFor="password">Password</label><input id="password" name="password" type="password" autoComplete={authMode === "signup" ? "new-password" : "current-password"} minLength="8" placeholder="At least 8 characters" required />{authMode === "signup" && <><label htmlFor="confirm-password">Confirm password</label><input id="confirm-password" name="confirmPassword" type="password" autoComplete="new-password" minLength="8" placeholder="Enter your password again" required /></>}<button className="primary-button full-button" type="submit" disabled={authBusy}>{authBusy ? "Please wait…" : authMode === "signup" ? "Create account" : "Sign in"} <span>→</span></button></form>{authMode === "signin" && <button className="auth-inline-link" onClick={() => { setAuthError(""); setAuthNotice(""); go("Reset Password"); }}>Forgot password?</button>}<button className="quiet-link" onClick={() => { setAuthMode((value) => value === "signup" ? "signin" : "signup"); setAuthError(""); setAuthNotice(""); }}>{authMode === "signup" ? "Already have an account? Sign in" : "New here? Create an account"}</button><small className="auth-note">Sign-in is secured by Firebase. Your study data syncs with Supabase.</small></div></Content>}
      {screen === "Auth Confirmation" && <Content title="Check your email" subtitle="One quick step to activate your account." back={() => go("Auth")}><div className="auth-card"><div className="auth-symbol">✉</div><h2>Confirm your email</h2><p className="auth-feedback" role="status">{authNotice || `We sent a confirmation link to ${authEmail}. Open it to activate your account, then come back here.`}</p>{authError && <p className="auth-feedback error" role="alert">{authError}</p>}<button className="primary-button full-button" onClick={confirmFirebaseEmail} disabled={authBusy}>{authBusy ? "Checking…" : "I’ve verified my email"} <span>→</span></button><button className="quiet-link" onClick={resendSignupConfirmation} disabled={authBusy}>{authBusy ? "Sending…" : "Resend confirmation email"}</button><button className="quiet-link" onClick={async () => { cacheWriteAllowedRef.current = false; if (getFirebaseAuth().currentUser) await firebaseSignOut(getFirebaseAuth()); await clearAppSnapshot(); setAuthMode("signin"); setAuthError(""); setAuthNotice(""); go("Auth"); }}>Use a different account</button></div></Content>}
      {screen === "Reset Password" && <Content title="Reset your password" subtitle={user ? "Choose a new password for your account." : "Enter your account email and we’ll send a secure reset link."} back={() => go("Auth")}><div className="auth-card"><div className="auth-symbol">☁</div><h2>{user ? "Choose a new password." : "Get back into your account."}</h2>{authError && <p className="auth-feedback error" role="alert">{authError}</p>}{user ? <form className="auth-form" onSubmit={updatePassword}><label htmlFor="new-password">New password</label><input id="new-password" name="newPassword" type="password" autoComplete="new-password" minLength="8" placeholder="At least 8 characters" required /><label htmlFor="confirm-new-password">Confirm new password</label><input id="confirm-new-password" name="confirmPassword" type="password" autoComplete="new-password" minLength="8" placeholder="Enter it again" required /><button className="primary-button full-button" type="submit" disabled={authBusy}>{authBusy ? "Updating…" : "Update password"} <span>→</span></button></form> : <form className="auth-form" onSubmit={sendPasswordReset}><label htmlFor="reset-email">Email address</label><input id="reset-email" type="email" autoComplete="email" value={authEmail} onChange={(event) => setAuthEmail(event.target.value)} placeholder="you@example.com" required /><button className="primary-button full-button" type="submit" disabled={authBusy}>{authBusy ? "Sending…" : "Send reset link"} <span>→</span></button></form>}</div></Content>}
      {screen === "Reset Email Sent" && <Content title="Check your email" subtitle="Use the secure link to set a new password." back={() => go("Auth")}><div className="auth-card"><div className="auth-symbol">✉</div><h2>Reset link sent</h2><p className="auth-feedback" role="status">{authNotice}</p><button className="primary-button full-button" onClick={() => go("Auth")}>Back to sign in <span>→</span></button><button className="quiet-link" onClick={() => go("Reset Password")}>Try another email</button></div></Content>}

      {screen === "Subscription" && <Content className="membership-page" title="Manage Membership" subtitle="" back={() => { if (screenHistoryRef.current.length) window.history.back(); else go("Home", { skipCurrentHistory: true }); }}><div className="membership-active"><span aria-hidden="true">♛</span><div><small>You’re on</small><b>{activeMembership?.plan?.name ? `${activeMembership.plan.name} Plan` : membershipAccess.status === "expired" ? "Membership Expired" : membershipAccess.status === "cancelled" || membershipAccess.status === "canceled" ? "Membership Cancelled" : membershipAccess.status === "unpaid" ? "Payment Required" : membershipAccess.status === "pending" ? "Membership Pending" : "Free Plan"}</b>{activeMembership?.ends_at && <small>Your membership ends on {new Date(activeMembership.ends_at).toLocaleDateString("en-GB", {day:"numeric",month:"short",year:"numeric"})}</small>}</div>{membershipAccess.eligible && <i>Premium</i>}</div><h2 className="membership-section-label">Choose a Plan</h2><div className="membership-options">{membershipPlans.length ? membershipPlans.map((plan) => <button type="button" key={plan.id} className={`membership-option ${membershipChoice === plan.name ? "selected" : ""}`} aria-pressed={membershipChoice === plan.name} onClick={() => setMembershipChoice(plan.name)}><span className="membership-radio" /><span className="membership-plan-copy"><b>{plan.name}</b><small>{plan.description || "Full access to PYQs, notes, tests and explanations."}</small></span><strong>₹{(plan.amount_paise / 100).toLocaleString("en-IN")}<small>{plan.period === "monthly" ? "per month" : plan.period === "quarterly" ? "for 3 months" : "for 12 months"}</small></strong></button>) : <p className="subject-performance-empty">Membership plans will appear after the admin publishes them.</p>}</div><button className="primary-button full-button" type="button" onClick={startMembershipCheckout} disabled={!membershipPlans.length || membershipBusy || membershipAccess.status === "loading" || membershipAccess.status === "unavailable"}>{membershipBusy ? "Starting checkout…" : membershipAccess.status === "loading" ? "Checking membership…" : membershipAccess.status === "unavailable" ? "Refresh membership to continue" : "Subscribe with Razorpay"}</button><section className="payment-history"><div><h2>Payment History</h2><button type="button" onClick={refreshMembershipNow}>Refresh</button></div>{membershipHistory.length ? membershipHistory.map((payment) => <div className="payment-history-row" key={payment.id}><span><b>{payment.plan?.name || payment.plan_key || "Membership"}</b><small>{payment.paid_at ? new Date(payment.paid_at).toLocaleDateString("en-IN") : new Date(payment.created_at).toLocaleDateString("en-IN")} · {payment.razorpay_payment_id || "Payment pending"}</small></span><strong>₹{(payment.amount_paise / 100).toLocaleString("en-IN")}<small>{["captured", "success", "paid"].includes(String(payment.status).toLowerCase()) ? "Success" : String(payment.status).toLowerCase() === "failed" ? "Failed" : "Pending"}</small></strong></div>) : <p>{user ? "No payments yet" : "Sign in to view payment history."}</p>}</section><button className="membership-support" onClick={() => setToast("Subscription support contact will be available when the client provides the support number.")}><span aria-hidden="true">◉</span><span><b>Need help with your subscription?</b><small>Contact us on WhatsApp</small></span><i>›</i></button></Content>}

      {screen === "Admin" && user?.role === "admin" && <Content title="Admin overview" subtitle="Manage the PYQ Cloud experience" back={() => go("Home")}><Empty icon="⚙" title="Open the admin workspace" text="Question management is available in the secure web admin panel." /><button className="primary-button full-button" onClick={() => window.location.assign("/admin")}>Open admin panel <span>→</span></button></Content>}

      {(screen === "Home" || screen === "Bookmarks") && <nav className="bottom-nav" aria-label="Main navigation">{navItems.map((item) => { const active = screen === item || (screen === "Practice" && item === "Home"); return <button className={active ? "active" : ""} aria-current={active ? "page" : undefined} key={item} onClick={() => go(item)}><span className="nav-icon" style={{ "--nav-icon": `url(${figmaAsset[item.toLowerCase()]})` }} aria-hidden="true" /><small>{item}</small></button>; })}</nav>}
      {drawer && <div className="drawer-backdrop" onClick={() => setDrawer(false)}><aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <button className="drawer-close" aria-label="Close menu" onClick={() => setDrawer(false)}><img src={figmaAsset.close} alt="" /></button>
        <div className="drawer-user">{avatarUrl ? <img className="drawer-avatar" src={avatarUrl} alt={`${profileName || "Your"} profile photo`} /> : <span className="drawer-avatar drawer-avatar-placeholder" aria-hidden="true"><img src={figmaAsset.profile} alt="" /></span>}<div><b>{displayName || "Enter your name"}👋</b><small>Keep learning. Keep growing.</small></div></div>
        <div className="drawer-scroll">{[
          ["My Profile", figmaAsset.profile, "View and manage your profile."],
          ["Notes", figmaAsset.notes, "Save your thoughts. Revisit anytime."],
          ["Study Timer", figmaAsset.timer, "Set a timer and start studying."],
          ["Meditation", figmaAsset.meditation, "Breathe in and let it go :)"],
          ["My Habits", figmaAsset.habits, "Stay consistent with your goals."],
          ["Social Impact", figmaAsset.social, "Your learning makes a difference."],
        ].map(([item, asset, subtitle]) => <button className={`drawer-menu-item ${screen === item || (item === "Social Impact" && screen === "CSR Activity") ? "active" : ""}`} key={item} onClick={() => item === "Social Impact" ? go("CSR Activity") : go(item)}><span className="drawer-menu-icon"><img src={asset} alt="" /></span><span className="drawer-menu-copy"><b>{item}</b><small>{subtitle}</small></span><i>›</i></button>)}{!isInstalledApp && <button className="drawer-menu-item" onClick={() => { setDrawer(false); installApp(); }}><span className="drawer-menu-icon" aria-hidden="true">↓</span><span className="drawer-menu-copy"><b>Install app</b><small>Add PYQ Cloud to your home screen.</small></span><i>›</i></button>}{user?.role === "admin" && <button className="drawer-menu-item" onClick={() => window.location.assign("/admin")}><span className="drawer-menu-icon" aria-hidden="true">⚙</span><span className="drawer-menu-copy"><b>Admin panel</b><small>Manage the question bank.</small></span><i>›</i></button>}</div>
      </aside></div>}
      {showEndPracticeDialog && <div className="test-overlay practice-exit-overlay" role="presentation" onClick={() => setShowEndPracticeDialog(false)}><section className="test-dialog practice-exit-dialog" role="dialog" aria-modal="true" aria-labelledby="end-practice-title" onClick={(event) => event.stopPropagation()}><header><div><h2 id="end-practice-title">{testInProgress ? "End this test?" : "End this practice?"}</h2><p>{testInProgress ? "Your test session will end and you’ll return to the previous screen." : "Your current practice will end and you’ll return to the previous screen."}</p></div></header><div className="submit-test-actions"><button className="ghost-button" onClick={() => setShowEndPracticeDialog(false)}>No, continue</button><button className="primary-button" onClick={confirmEndPractice}>{testInProgress ? "Yes, end test" : "Yes, end practice"}</button></div></section></div>}
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  </main>;
}

function MeditationMascot() {
  return <div className="meditation-mascot" aria-hidden="true"><Lottie src="/mascot-lottie/cloudy-meditating.json" autoplay loop /></div>;
}

function ActionCard({ title, body, asset, tone, onClick }) { const parts = { "Practice by Subject": ["Practice by", "Subject"], "Practice by Year": ["Practice by", "Year"], "Random Practice": ["Random", "Practice"], "Mistake Book": ["Mistake", "Book"] }[title] || [title, ""]; return <button className={`action-card ${tone}`} onClick={onClick}><span className={`card-glyph ${tone}`}><img src={asset} alt="" /></span><b><span>{parts[0]}</span><em>{parts[1]}</em></b><small>{body}</small><span className="round-arrow"><img src={figmaAsset.arrow} alt="" /></span></button>; }
function Content({ title, subtitle, back, children, mascot = false, character = false, showBack = true, className = "", headingActions = null }) {
  const animationFiles = {
    idle: "cloudy-idle.json",
    happy: "cloudy-happy-jump.json",
    meditating: "cloudy-meditating.json",
    reading: "cloudy-reading.json",
    sad: "cloudy-sad.json",
  };
  const characterName = character === true ? "idle" : character;
  const animationFile = animationFiles[characterName];
  // Keep the study mascot on the same seated reading animation everywhere;
  // the version query also refreshes older cached standing-pose assets.
  const animationSrc = animationFile
    ? `/mascot-lottie/${animationFile}${characterName === "reading" ? "?v=seated-reading-20261028" : ""}`
    : null;
  return <section className={`content-page${showBack ? "" : " no-back"}${className ? ` ${className}` : ""}`}>
    {showBack && <button className="back-button" aria-label="Go back" onClick={back}>‹</button>}
    <div className="content-body"><div className="page-heading"><div><h1>{title}</h1><p>{subtitle}</p></div>{headingActions}
      {animationSrc && <div className={`content-mascot character-mascot ${characterName}-mascot`} aria-hidden="true"><Lottie src={animationSrc} autoplay loop /></div>}
      {mascot && <div className="content-mascot" aria-hidden="true"><img src={figmaAsset.mascot} alt="" /><img src="/figma-assets/s2-b34d8.png" alt="" /></div>}
    </div>{children}</div>
  </section>;
}
function PracticeQuestionScreen({ question, questionIndex, questionCount, subject, testInProgress, seconds, formatTime, practiceElapsedSeconds, bookmarks, selected, displaySelected, answerChecked, eliminated, toggleBookmark, chooseAnswer, eliminateOption, checkAnswer, nextQuestion, previousQuestion, openQuestionPalette, copyQuestion, reportQuestion, testReviewFlags, toggleReviewFlag, setToast, setTimerRunning, setTestInProgress, go, requestEndPractice }) {
  const [showQuestionMenu, setShowQuestionMenu] = useState(false);
  const [questionMenuPosition, setQuestionMenuPosition] = useState(null);
  const [reporting, setReporting] = useState(false);
  const topic = question.topic || question.tag || "General";
  const current = Math.min(questionIndex + 1, questionCount);
  const progress = questionCount ? Math.min(100, (current / questionCount) * 100) : 0;
  const bookmarked = bookmarks.includes(question.prompt);
  const headingActions = <div className="practice-heading-actions">
    <button className={`practice-icon-button ${bookmarked ? "active" : ""}`} aria-label={bookmarked ? "Remove bookmark" : "Bookmark question"} aria-pressed={bookmarked} onClick={toggleBookmark}><svg className="practice-bookmark-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 4.5h11a1 1 0 0 1 1 1v14L12 15.7l-6.5 3.8v-14a1 1 0 0 1 1-1Z" fill={bookmarked ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" /></svg></button>
    <button className="practice-icon-button" aria-label="Copy question" onClick={copyQuestion}><img className="practice-copy-icon" src="/figma-assets/copy-question.png" alt="" /></button>
    <span className="practice-clock"><img className="practice-clock-icon" src={figmaAsset.timer} alt="" />{formatTime(testInProgress ? seconds : practiceElapsedSeconds)}</span>
  </div>;
  return <Content className={`practice-page${testInProgress ? " test-practice-page" : ""}`} title={testInProgress ? "Test Mode" : "Practice"} subtitle="" headingActions={headingActions} back={requestEndPractice}>
    <button className={`practice-overflow${testInProgress ? " test-mode-options" : ""}`} aria-label={testInProgress ? "Question palette" : "Question options"} aria-expanded={showQuestionMenu} onClick={(event) => {
      if (showQuestionMenu) { setShowQuestionMenu(false); return; }
      const bounds = event.currentTarget.getBoundingClientRect();
      setQuestionMenuPosition({
        top: Math.max(8, Math.min(bounds.bottom + 8, window.innerHeight - 110)),
        right: Math.max(12, window.innerWidth - bounds.right),
      });
      setShowQuestionMenu(true);
    }}>{testInProgress ? <img src="/figma-assets/test-question-grid.png" alt="" /> : <span className="practice-overflow-dots" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="5" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="12" cy="19" r="2" /></svg></span>}</button>
    {showQuestionMenu && typeof document !== "undefined" && createPortal(
      <div className="practice-question-menu" style={questionMenuPosition || undefined}>
        <button disabled={reporting} onClick={async () => { if (reporting) return; setReporting(true); const ok = await reportQuestion(question); setReporting(false); if (ok) setShowQuestionMenu(false); }}>
          {reporting ? "Sending report…" : "Report question"}
        </button>
        {testInProgress && <button onClick={() => { openQuestionPalette(); setShowQuestionMenu(false); }}>Question palette</button>}
      </div>,
      document.body,
    )}
    <div className="practice-progress-block">
      <div className="practice-progress-row"><div className="practice-progress-track"><span style={{ width: `${progress}%` }} /></div><strong>{current}/{questionCount}</strong></div>
      <div className="practice-meta-row"><span>Year: {question.year || "—"}</span><i /><span>Subject: {question.subject || subject}</span><i /><span>Topic: {topic}</span></div>
    </div>
    <section className="practice-question-panel" aria-label="Practice question">
      <div className="practice-question-card">
        <span className="practice-question-badge">Q.</span>
        <div className="practice-question-copy"><PracticeQuestionText content={question.prompt} /></div>
      </div>
      <div className="practice-options">{question.options.map((option, index) => {
        const letter = String.fromCharCode(65 + index);
        const isEliminated = eliminated.includes(index);
        const isChecked = answerChecked && !testInProgress;
        const isSelected = testInProgress ? displaySelected === index : selected === index;
        const stateClass = isChecked && displaySelected === index ? index === question.answer ? "correct" : "incorrect" : isSelected ? "selected" : "";
        return <div className={`practice-option-wrap ${isEliminated ? "eliminated" : ""}`} key={`${question.id || question.prompt}-${index}`}>
          <button className="practice-eliminate" aria-label={`${isEliminated ? "Restore" : "Eliminate"} option ${letter}`} disabled={isChecked} onClick={() => eliminateOption(index)}><svg viewBox="0 0 24 24" aria-hidden="true">{isEliminated ? <path d="M2.5 12s3.4-6 9.5-6 9.5 6 9.5 6-3.4 6-9.5 6-9.5-6-9.5-6Z M9 12a3 3 0 1 0 6 0 3 3 0 0 0-6 0Z" /> : <path d="M2.5 12s3.4-6 9.5-6a9.5 9.5 0 0 1 5.5 1.7M21.5 12s-3.4 6-9.5 6a9.5 9.5 0 0 1-5.5-1.7M9.8 9.8a3.1 3.1 0 0 0 4.4 4.4M3 3l18 18" />}</svg></button>
          <button className={`practice-option ${stateClass}`} disabled={isEliminated || isChecked} aria-pressed={isSelected} onClick={() => chooseAnswer(index)}><span className="practice-option-letter">{letter}</span><span className="practice-option-text">{option}</span>{isChecked && displaySelected === index && index === question.answer ? <span className="practice-radio checked">✓</span> : <span className={`practice-radio${isSelected && !isChecked ? " chosen" : ""}`} />}</button>
        </div>;
      })}</div>
      {!testInProgress && <button className="primary-button practice-check-answer" disabled={selected === null || answerChecked} onClick={checkAnswer}>Check Answer</button>}
      {!testInProgress && answerChecked && <div className={`practice-explanation ${displaySelected === question.answer ? "good" : "bad"}`}><div className="practice-explanation-heading"><b>{displaySelected === question.answer ? "✓" : "!"}</b><strong>{displaySelected === question.answer ? `Correct Answer: ${String.fromCharCode(65 + question.answer)}` : "Review the correct answer"}</strong><button aria-label="Collapse explanation" onClick={(event) => event.currentTarget.closest(".practice-explanation").classList.toggle("collapsed")}>⌃</button></div><div className="practice-explanation-copy"><b>Explanation:</b><RichExplanation content={question.explanation} /></div></div>}
    </section>
    <div className="practice-navigation">
      {testInProgress ? <><button className={`practice-previous ${testReviewFlags.includes(questionIndex) ? "marked" : ""}`} onClick={() => toggleReviewFlag(questionIndex)}>{testReviewFlags.includes(questionIndex) ? "✓ Marked" : "⚑ Review"}</button><button className="practice-previous" disabled={questionIndex === 0} onClick={previousQuestion}><img src="/figma-assets/2d470055-e9cd-4959-ae21-9059d311e4d7-b4f07.svg" alt="" />Previous</button></> : <button className="practice-previous" disabled={questionIndex === 0} onClick={previousQuestion}><img src="/figma-assets/2d470055-e9cd-4959-ae21-9059d311e4d7-b4f07.svg" alt="" />Previous</button>}
      <button className="primary-button practice-next" onClick={nextQuestion}>{questionIndex + 1 >= questionCount ? testInProgress ? "Submit Test" : "Finish set" : "Next"}<img src="/figma-assets/s2-77f44.svg" alt="" /></button>
    </div>
  </Content>;
}
function Empty({ icon: glyph, title, text }) { return <div className="empty-state"><span>{glyph}</span><b>{title}</b><p>{text}</p></div>; }
function MistakeChartIcon() { return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none"><path d="M4 19V5M4 19h17M7 15l4-4 3 2 5-7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/><path d="M16 6h3v3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>; }
function Metric({ value, label, color }) { return <div className="metric-card"><small>{label}</small><strong className={color}>{value}</strong></div>; }
function MenuButton({ item, active, onClick }) { return <button className={`menu-item ${active ? "active" : ""}`} onClick={onClick}><span>{icon[item] || "⚙"}</span>{item}<b>›</b></button>; }
