export const SOCIAL_IMPACT_RECEIPT_BUCKET = "social-impact-receipts";
export const SOCIAL_IMPACT_RECEIPT_MAX_BYTES = 4 * 1024 * 1024;
export const SOCIAL_IMPACT_RECEIPT_TYPES = ["application/pdf"];

export const DEFAULT_SOCIAL_IMPACT = {
  instagramUrl: "",
  sections: {
    howItWorks: {
      title: "How it works",
      body: "A portion of app’s revenue goes towards funding the education of underprivileged children.",
    },
    transparency: {
      title: "100% Transparent",
      body: "We are committed to publish every transaction and donation receipt on our website.",
    },
    partners: {
      title: "Partner Organizations",
      body: "We donate only to government-registered NGOs and Orphanages.",
    },
  },
  founder: {
    title: "Note from the Founder",
    body: "As UPSC aspirants, we all dream of serving the nation someday. But service doesn’t have to wait. For you, it’s simply subscribing to the app and practicing PYQs. Behind the scenes, a portion of our revenue helps fund the education of those who cannot afford it. Please visit our Instagram profile for more information.",
    signoff: "With love and care,",
    name: "Vimanyu Chaturvedi.",
  },
  donations: [],
};

const text = (value, maxLength) => typeof value === "string" ? value.trim().slice(0, maxLength) : "";
const validReceiptPath = (path) => typeof path === "string"
  && path.startsWith("social-impact/")
  && !path.includes("..")
  && !path.startsWith("/")
  && path.length <= 512;
const validGoogleDriveUrl = (value) => {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && ["drive.google.com", "docs.google.com"].includes(parsed.hostname.toLowerCase());
  } catch { return false; }
};

export function normalizeSocialImpact(value) {
  const source = value && typeof value === "object" ? value : {};
  const sections = source.sections && typeof source.sections === "object" ? source.sections : {};
  const founder = source.founder && typeof source.founder === "object" ? source.founder : {};
  const normalizeSection = (key) => ({
    title: text(sections[key]?.title, 100) || DEFAULT_SOCIAL_IMPACT.sections[key].title,
    body: text(sections[key]?.body, 1000) || DEFAULT_SOCIAL_IMPACT.sections[key].body,
  });
  const donations = Array.isArray(source.donations) ? source.donations.slice(0, 500).map((item) => ({
    id: text(item?.id, 80),
    date: text(item?.date, 10),
    month: Number(item?.month),
    year: Number(item?.year),
    amountPaise: Number(item?.amountPaise),
    purpose: text(item?.purpose, 120),
    description: text(item?.description, 1500),
    founderComment: text(item?.founderComment, 1500),
    googleDriveUrl: validGoogleDriveUrl(item?.googleDriveUrl) ? new URL(item.googleDriveUrl).href.slice(0, 1000) : "",
    receipts: Array.isArray(item?.receipts) ? item.receipts.slice(0, 8).filter((receipt) => validReceiptPath(receipt?.path) && SOCIAL_IMPACT_RECEIPT_TYPES.includes(receipt?.contentType)).map((receipt) => ({
      path: receipt.path,
      name: text(receipt.name, 180) || "Receipt",
      contentType: receipt.contentType,
      size: Number(receipt.size) || 0,
    })) : [],
  })).filter((item) => item.id && item.date && item.month >= 1 && item.month <= 12 && item.year >= 2000 && item.year <= 2100 && Number.isSafeInteger(item.amountPaise) && item.amountPaise > 0 && item.purpose) : [];
  const rawInstagramUrl = text(source.instagramUrl, 500);
  let instagramUrl = "";
  try {
    const parsed = new URL(rawInstagramUrl);
    if (parsed.protocol === "https:" && ["instagram.com", "www.instagram.com"].includes(parsed.hostname.toLowerCase())) instagramUrl = parsed.href;
  } catch { /* Empty or invalid links are not exposed to visitors. */ }
  return {
    instagramUrl,
    sections: {
      howItWorks: normalizeSection("howItWorks"),
      transparency: normalizeSection("transparency"),
      partners: normalizeSection("partners"),
    },
    founder: {
      title: text(founder.title, 100) || DEFAULT_SOCIAL_IMPACT.founder.title,
      body: text(founder.body, 2000) || DEFAULT_SOCIAL_IMPACT.founder.body,
      signoff: text(founder.signoff, 120),
      name: text(founder.name, 120),
    },
    donations: donations.sort((left, right) => right.date.localeCompare(left.date)),
  };
}

export function validateSocialImpact(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "Provide valid Social Impact content." };
  const normalized = normalizeSocialImpact(value);
  if (value.instagramUrl && !normalized.instagramUrl) return { error: "Use a valid https://www.instagram.com/ profile URL." };
  for (const key of ["howItWorks", "transparency", "partners"]) {
    const section = value.sections?.[key];
    if (!section || typeof section.title !== "string" || !section.title.trim() || section.title.length > 100 || typeof section.body !== "string" || !section.body.trim() || section.body.length > 1000) return { error: "Complete each Social Impact information section. Titles are limited to 100 characters and descriptions to 1,000." };
  }
  if (!value.founder || typeof value.founder.title !== "string" || !value.founder.title.trim() || value.founder.title.length > 100 || typeof value.founder.body !== "string" || !value.founder.body.trim() || value.founder.body.length > 2000 || String(value.founder.name || "").length > 120 || String(value.founder.signoff || "").length > 120) return { error: "Complete the founder note and keep it within the stated length limits." };
  if (!Array.isArray(value.donations) || value.donations.length > 500) return { error: "Donation records must be a list with no more than 500 entries." };
  const ids = new Set();
  const paths = new Set();
  for (const item of value.donations) {
    if (!item || typeof item !== "object" || !/^[\w-]{1,80}$/.test(String(item.id || "")) || ids.has(item.id)) return { error: "Each donation record must have a unique record ID." };
    ids.add(item.id);
    const date = String(item.date || "");
    const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00Z`) : null;
    if (!parsedDate || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date || parsedDate.getUTCMonth() + 1 !== Number(item.month) || parsedDate.getUTCFullYear() !== Number(item.year)) return { error: "Choose a donation date that matches its selected month and year." };
    if (!Number.isInteger(item.amountPaise) || item.amountPaise <= 0 || item.amountPaise > 100000000000 || !String(item.purpose || "").trim() || String(item.purpose).length > 120 || String(item.description || "").length > 1500 || String(item.founderComment || "").length > 1500) return { error: "Donation amount, purpose, description, or founder comment is invalid." };
    if (item.googleDriveUrl && !validGoogleDriveUrl(item.googleDriveUrl)) return { error: "Use a secure Google Drive or Google Docs share link." };
    if (!Array.isArray(item.receipts) || item.receipts.length > 8) return { error: "Each monthly record may have up to eight PDF receipts." };
    for (const receipt of item.receipts) {
      if (!validReceiptPath(receipt?.path) || paths.has(receipt.path) || !SOCIAL_IMPACT_RECEIPT_TYPES.includes(receipt.contentType) || !Number.isInteger(receipt.size) || receipt.size < 1 || receipt.size > SOCIAL_IMPACT_RECEIPT_MAX_BYTES) return { error: "A receipt file reference is invalid. Upload a PDF up to 4 MB." };
      paths.add(receipt.path);
    }
  }
  return { value: normalized };
}
