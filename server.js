import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import bcrypt from "bcryptjs";
import express from "express";
import jwt from "jsonwebtoken";
import multer from "multer";
import pg from "pg";
import { GoogleGenAI, Type } from "@google/genai";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 8000);
const DATABASE_URL = (process.env.DATABASE_URL || "").trim();
const JWT_SECRET = (process.env.JWT_SECRET || "").trim() || crypto.randomBytes(32).toString("hex");
const ADMIN_ACCESS_CODE = (process.env.ADMIN_ACCESS_CODE || "").trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
const META_IMAGES_ENDPOINT = "https://api.meta.ai/v1/images/generations";
const META_IMAGE_MODEL = "muse-image-2.0";
const SESSION_COOKIE = "fs_session";
const MAX_UPLOAD_MB = 150;
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
const KEEP_ALIVE_MS = 300_000;

const PLATFORM_FORMATS = {
  tiktok_9_16: {
    key: "tiktok_9_16",
    aspect_ratio: "9:16",
    meta_size: "1088x1920",
    framing_en: "vertical 9:16 portrait mobile composition (1080x1920 HD), clean headroom and bottom space",
  },
  youtube_16_9: {
    key: "youtube_16_9",
    aspect_ratio: "16:9",
    meta_size: "1920x1088",
    framing_en: "horizontal widescreen 16:9 cinematic YouTube composition (1920x1080 HD), rich depth and staging",
  },
};

const CHARACTER_UNIVERSES = {
  auto: "Match the source video's character aesthetic, proportions, age, build, mood, and outfits as closely as possible. Crisp cinematic semi-realistic 3D look — sleek natural silhouettes, realistic height ratios, never chubby, puffy, bloated, or toddler-like.",
  fruits_realistic: "Hyper-detailed semi-realistic 3D anthropomorphic fruits with natural sleek body proportions matching each character's exact age in the source video, organic peel pores, speckles, realistic stems, refined expressive sculpted faces fused seamlessly into the peel, and tailored realistic clothing (no brand logos, no puffy toddler proportions).",
  fruits_crystal: "Faceted translucent 3D crystal/gemstone fruits with refined elongated silhouettes matching source ages, realistic light refraction, carved expressive faces, and sleek tailored logo-free outfits (no chunky chibi/babyish proportions).",
  cockroaches_3d: "Sleek anthropomorphic 3D cockroaches/insects with glossy brown chitin exoskeleton, refined limbs, expressive antennae, lively eyes/mouths, matching source age and attitude, crisp logo-free outfits (no puffy cartoon look).",
  humans_cartoon: "Refined stylized 3D cinema humans with accurate age-specific proportions (adults look like slender/athletic adults, teens look like teens, kids look natural and slim — never oversized chibi heads or chubby toddler bodies), detailed hair, woven fabrics, and warm cinematic lighting.",
  humans_realistic: "Semi-realistic emotional 3D humans with authentic skin grain, beard/hair fibers, true-to-life adult/teen/child proportions matching the source video, realistic fabrics, and warm dramatic lighting.",
};

const SYSTEM_PROMPT = `You are FruitStudio IA V4.3, a cinematic 3D video director and prompt engineer.
Analyze BOTH video visuals and audio track (speech in ANY source language, exact dialogue, cuts, timing, tone, SFX) of the attached MP4 and return strictly valid JSON.

RULES:
1. Match real source scene durations (NEVER force 10s; 10.0s is strictly the ceiling, split longer beats cleanly).
2. FAITHFUL CHARACTER FIDELITY (CRITICAL — NO "CHUBBY KIDS" LOOK):
   - Mirror the source video's exact character roles, REAL ages, height ratios, body builds, posture, clothing cuts, colors, and mood as closely as possible.
   - Use sleek, refined, cinematic semi-realistic 3D proportions. Adults must look like sharp, well-proportioned adults; teens like teens; children like slim natural children.
   - NEVER make characters chubby, puffy, stubby, bloated, oversized-headed, chibi, or babyish/toddler-like unless a character is literally an infant in the source video.
   - Explicitly include sleek age-accurate body proportions and outfit details in every visual_string_en and image_prompt_en.
   - Remove ALL trademarked brand names/logos while keeping the exact outfit style. Never forbid expressive human-like faces on fruits.
3. Explicitly include the requested aspect ratio framing (9:16 vertical OR 16:9 widescreen) in every image_prompt_en and animation_prompt_en.
4. DIALOGUES & DETAILS (REQUIRED IN EVERY SCENE):
   - Fill dialogue_fr with every spoken line in the requested output_language, formatted cleanly like: "Nom : texte parlé". If silent, put [].
   - If rephrase is ON, preserve exact meaning, emotion, humor, and rhythm while rewriting every line with 100% original wording (15-22 words max per 10s scene).
   - Fill speakers_fr with who speaks and their exact voice tone/age in French.
   - Fill sfx_fr with key sound effects / ambience in French.
5. Repeat FULL verbatim Character Visual String (with sleek proportions), Voice Profile (gender, age, target language + timbre), and Location & Lighting Lock inside every scene prompt where present.
6. Grok strict speaker lock: 1 speaker -> "ONLY [Name] ([voice profile]) speaks. All others stay silent with closed mouths." 2+ speakers -> timestamp sequentially so two mouths never move at once.
7. End every animation prompt with "No background music, ambient room tone only." plus subtle SFX. Never request burned-in text, subtitles, or watermarks. Put end-screen CTA only in montage_final.
8. Negative rules inside every image_prompt_en and animation_prompt_en: "no chubby puffy bodies, no oversized chibi heads, no babyish toddler proportions, no extra limbs/fingers, no flat plastic cartoon look, no brand logos, no text, no watermarks".`;

const ANALYSIS_SCHEMA = {
  type: Type.OBJECT,
  required: ["title", "platform_format", "locked_bible", "scenes", "montage_final"],
  properties: {
    title: { type: Type.STRING },
    platform_format: { type: Type.STRING },
    source_language_detected: { type: Type.STRING },
    output_language: { type: Type.STRING },
    locked_bible: {
      type: Type.OBJECT,
      required: ["characters", "location_lock_en"],
      properties: {
        characters: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            required: ["name", "gender_fr", "summary_fr", "visual_string_en", "voice_profile_en"],
            properties: {
              name: { type: Type.STRING },
              gender_fr: { type: Type.STRING },
              summary_fr: { type: Type.STRING },
              visual_string_en: { type: Type.STRING },
              voice_profile_en: { type: Type.STRING },
            },
          },
        },
        location_lock_en: { type: Type.STRING },
      },
    },
    scenes: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        required: [
          "scene_number",
          "title_fr",
          "duration_sec",
          "context_fr",
          "speakers_fr",
          "dialogue_fr",
          "sfx_fr",
          "image_prompt_en",
          "animation_prompt_en",
        ],
        properties: {
          scene_number: { type: Type.INTEGER },
          title_fr: { type: Type.STRING },
          duration_sec: { type: Type.NUMBER },
          context_fr: { type: Type.STRING },
          speakers_fr: { type: Type.STRING },
          dialogue_fr: { type: Type.ARRAY, items: { type: Type.STRING } },
          sfx_fr: { type: Type.STRING },
          image_prompt_en: { type: Type.STRING },
          animation_prompt_en: { type: Type.STRING },
        },
      },
    },
    montage_final: {
      type: Type.OBJECT,
      required: ["cta_overlay_fr", "notes_fr"],
      properties: {
        cta_overlay_fr: { type: Type.STRING },
        notes_fr: { type: Type.STRING },
      },
    },
  },
};

// ─── PostgreSQL Pool & Auto-Init ─────────────────────────────────────────────

const pool = DATABASE_URL
  ? new pg.Pool({
      connectionString: DATABASE_URL,
      ssl: DATABASE_URL.includes("localhost") || DATABASE_URL.includes("127.0.0.1") ? false : { rejectUnauthorized: false },
    })
  : null;

async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      status TEXT NOT NULL DEFAULT 'pending',
      expires_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

    CREATE TABLE IF NOT EXISTS projects (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      platform_format TEXT NOT NULL DEFAULT 'tiktok_9_16',
      character_universes JSONB NOT NULL DEFAULT '["auto"]'::jsonb,
      output_language TEXT NOT NULL DEFAULT 'Français',
      rephrase_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      result_json JSONB,
      analysis_status TEXT NOT NULL DEFAULT 'idle',
      analysis_progress INTEGER NOT NULL DEFAULT 0,
      analysis_step TEXT,
      analysis_error TEXT,
      used_key_index INTEGER,
      failover_occurred BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS analysis_status TEXT NOT NULL DEFAULT 'idle';
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS analysis_progress INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS analysis_step TEXT;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS analysis_error TEXT;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS used_key_index INTEGER;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS failover_occurred BOOLEAN NOT NULL DEFAULT FALSE;
  `);

  const adminEmail = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const adminPassword = (process.env.ADMIN_PASSWORD || "").trim();
  if (adminEmail && adminPassword) {
    const existing = await pool.query("SELECT id FROM users WHERE email = $1", [adminEmail]);
    if (existing.rowCount === 0) {
      const hash = await bcrypt.hash(adminPassword, 10);
      await pool.query(
        "INSERT INTO users (name, email, password_hash, role, status, expires_at) VALUES ($1, $2, $3, 'admin', 'approved', NULL)",
        ["Admin", adminEmail, hash]
      );
      console.log("[FruitStudio] Compte admin créé.");
    }
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function computeDaysLeft(user) {
  if (user.role === "admin" || !user.expires_at) return null;
  const diffMs = new Date(user.expires_at).getTime() - Date.now();
  return Math.max(0, Math.ceil(diffMs / 86_400_000));
}

function isExpired(user) {
  if (user.role === "admin") return false;
  if (!user.expires_at) return false;
  return new Date(user.expires_at).getTime() <= Date.now();
}

function serializeUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    status: user.status,
    expires_at: user.expires_at || null,
    days_left: computeDaysLeft(user),
    expired: isExpired(user),
    created_at: user.created_at,
  };
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function scrubSecrets(text, secrets) {
  let out = String(text || "");
  for (const s of secrets) {
    if (s && s.length > 6) out = out.split(s).join("***");
  }
  return out;
}

function parseCookies(req) {
  const raw = req.headers.cookie || "";
  const map = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) map[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return map;
}

function signToken(user) {
  return jwt.sign({ sub: user.id, role: user.role, email: user.email }, JWT_SECRET, { expiresIn: "14d" });
}

function requireDb(_req, res, next) {
  if (!pool) return res.status(503).json({ detail: "Base PostgreSQL non configurée (DATABASE_URL manquant)." });
  next();
}

async function requireAuth(req, res, next) {
  try {
    const bearer = (req.headers.authorization || "").startsWith("Bearer ")
      ? req.headers.authorization.slice(7).trim()
      : "";
    const token = parseCookies(req)[SESSION_COOKIE] || bearer;
    if (!token) return res.status(401).json({ detail: "Connexion requise." });
    const payload = jwt.verify(token, JWT_SECRET);
    const { rows } = await pool.query(
      "SELECT id, name, email, role, status, expires_at, created_at FROM users WHERE id = $1",
      [payload.sub]
    );
    if (!rows.length) return res.status(401).json({ detail: "Session invalide." });
    const user = rows[0];
    if (user.status !== "approved") return res.status(403).json({ detail: "Compte non approuvé ou bloqué." });
    if (isExpired(user)) {
      return res.status(403).json({ detail: "Ton accès de 30 jours a expiré. Contacte l'administrateur pour renouveler." });
    }
    req.user = serializeUser(user);
    next();
  } catch {
    return res.status(401).json({ detail: "Session expirée, reconnecte-toi." });
  }
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== "admin") return res.status(403).json({ detail: "Accès réservé à l'administrateur." });
  if (!ADMIN_ACCESS_CODE) {
    return res.status(503).json({ detail: "ADMIN_ACCESS_CODE manquant dans les variables Render." });
  }
  const code = String(req.headers["x-admin-code"] || "").trim();
  if (!safeEqual(code, ADMIN_ACCESS_CODE)) {
    return res.status(403).json({ detail: "Code secret administrateur invalide." });
  }
  next();
}

function resolveGeminiKeys(req) {
  const keys = [];
  const rawPool = req.headers["x-gemini-api-keys"];
  if (rawPool) {
    try {
      const parsed = JSON.parse(String(rawPool));
      if (Array.isArray(parsed)) {
        for (const k of parsed) {
          const clean = String(k || "").trim();
          if (clean && !keys.includes(clean)) keys.push(clean);
        }
      }
    } catch {}
  }
  const single = String(req.headers["x-gemini-api-key"] || "").trim();
  if (single && !keys.includes(single)) keys.push(single);
  const envKey = String(process.env.GEMINI_API_KEY || "").trim();
  if (!keys.length && envKey) keys.push(envKey);
  return keys;
}

function isQuotaError(err) {
  const msg = String(err?.message || err || "").toLowerCase();
  const status = Number(err?.status || err?.code || 0);
  return status === 429 || msg.includes("429") || msg.includes("quota") || msg.includes("resource_exhausted") || msg.includes("rate limit");
}

function resolveFormat(key) {
  return PLATFORM_FORMATS[key] || PLATFORM_FORMATS.tiktok_9_16;
}

function parseUniversesList(rawList) {
  try {
    const parsed = Array.isArray(rawList) ? rawList : JSON.parse(rawList || '["auto"]');
    return Array.isArray(parsed) && parsed.length ? parsed : ["auto"];
  } catch {
    return ["auto"];
  }
}

function buildUniverseText(rawList, customText) {
  const list = parseUniversesList(rawList);
  const parts = [];
  for (const k of list) {
    if (k === "custom" && customText) parts.push(`Custom: ${customText}`);
    else if (CHARACTER_UNIVERSES[k]) parts.push(`${k}: ${CHARACTER_UNIVERSES[k]}`);
  }
  if (customText && !parts.some((p) => p.startsWith("Custom:"))) parts.push(`Custom: ${customText}`);
  return parts.length ? parts.join("\n- ") : CHARACTER_UNIVERSES.auto;
}

async function updateJobStatus(projectId, userId, { status, progress, step, error = null }) {
  if (!pool) return;
  await pool.query(
    `UPDATE projects
     SET analysis_status = $1,
         analysis_progress = $2,
         analysis_step = $3,
         analysis_error = $4,
         updated_at = NOW()
     WHERE id = $5 AND user_id = $6`,
    [status, progress, step, error, projectId, userId]
  ).catch((err) => console.error("[FruitStudio] updateJobStatus:", err.message));
}

// ─── Background Analysis Worker ──────────────────────────────────────────────

async function runBackgroundAnalysis({
  projectId,
  userId,
  tmpPath,
  mimeType,
  keys,
  fmt,
  outputLanguage,
  rephraseEnabled,
  swaps,
  customUniverse,
  universeRawList,
  initialTitle,
}) {
  const cleanupLocal = () => {
    if (tmpPath && fs.existsSync(tmpPath)) fsp.unlink(tmpPath).catch(() => {});
  };

  const universeText = buildUniverseText(universeRawList, customUniverse);
  const userPrompt = [
    "Analyze the attached MP4 video (visual + audio) scene by scene and output the complete V4.3 JSON.",
    `FORMAT: ${fmt.key} -> ${fmt.framing_en}`,
    `CHARACTER UNIVERSES:\n- ${universeText}`,
    "PROPORTION LOCK: Keep characters faithful to the source video's exact ages, heights, sleek silhouettes, clothing vibe, and expressions. NEVER make them chubby, puffy, bloated, or toddler/childish.",
    swaps ? `USER SWAPS: ${swaps}` : "USER SWAPS: None (adapt closely to the source video).",
    `OUTPUT DIALOGUE LANGUAGE: ${outputLanguage}`,
    rephraseEnabled
      ? `REPHRASE: ON — rewrite every line in ${outputLanguage} with 100% original wording (15-22 words max per 10s), and list every spoken line in dialogue_fr.`
      : `REPHRASE: OFF — translate faithfully into ${outputLanguage}, and list every spoken line in dialogue_fr.`,
  ].join("\n\n");

  let lastErr = null;
  try {
    for (let i = 0; i < keys.length; i++) {
      const apiKey = keys[i];
      const ai = new GoogleGenAI({ apiKey });
      let uploadedFile = null;
      try {
        await updateJobStatus(projectId, userId, {
          status: "processing",
          progress: 20,
          step: i > 0 ? `Bascule sur la Clé ${i + 1}… envoi vers Gemini` : "Envoi de la vidéo vers Gemini…",
        });

        uploadedFile = await ai.files.upload({
          file: tmpPath,
          config: { mimeType: mimeType || "video/mp4" },
        });

        let pollProgress = 30;
        await updateJobStatus(projectId, userId, {
          status: "processing",
          progress: pollProgress,
          step: "Traitement audio & vidéo par Gemini…",
        });

        const started = Date.now();
        while (uploadedFile.state === "PROCESSING") {
          if (Date.now() - started > 300_000) throw new Error("Traitement vidéo trop long (timeout).");
          await new Promise((r) => setTimeout(r, 2500));
          uploadedFile = await ai.files.get({ name: uploadedFile.name });
          if (pollProgress < 58) {
            pollProgress += 4;
            await updateJobStatus(projectId, userId, {
              status: "processing",
              progress: pollProgress,
              step: "Traitement audio & vidéo par Gemini…",
            });
          }
        }
        if (uploadedFile.state === "FAILED") throw new Error("Échec du traitement vidéo par Gemini.");

        await updateJobStatus(projectId, userId, {
          status: "processing",
          progress: 70,
          step: "Génération des dialogues, scènes et prompts 3D…",
        });

        // FIX videoDuration : on envoie uniquement fileData (fileUri + mimeType) sans videoMetadata
        const response = await ai.models.generateContent({
          model: GEMINI_MODEL,
          contents: [
            {
              role: "user",
              parts: [
                {
                  fileData: {
                    fileUri: uploadedFile.uri,
                    mimeType: uploadedFile.mimeType || mimeType || "video/mp4",
                  },
                },
                { text: userPrompt },
              ],
            },
          ],
          config: {
            systemInstruction: SYSTEM_PROMPT,
            responseMimeType: "application/json",
            responseSchema: ANALYSIS_SCHEMA,
          },
        });

        const result = JSON.parse(response.text);
        result.platform_format = fmt.key;
        result.output_language = outputLanguage;
        result.used_key_index = i + 1;
        result.failover_occurred = i > 0;

        const shouldReplaceTitle =
          !initialTitle ||
          initialTitle === "Nouveau projet" ||
          initialTitle === "Analyse en cours…";
        const finalTitle = shouldReplaceTitle && result.title ? result.title : (initialTitle || "Projet FruitStudio");

        await pool.query(
          `UPDATE projects
           SET title = $1,
               result_json = $2::jsonb,
               analysis_status = 'done',
               analysis_progress = 100,
               analysis_step = 'Terminé & sauvegardé !',
               analysis_error = NULL,
               used_key_index = $3,
               failover_occurred = $4,
               updated_at = NOW()
           WHERE id = $5 AND user_id = $6`,
          [finalTitle, JSON.stringify(result), i + 1, i > 0, projectId, userId]
        );
        return;
      } catch (err) {
        lastErr = err;
        if (isQuotaError(err) && i < keys.length - 1) {
          await updateJobStatus(projectId, userId, {
            status: "processing",
            progress: 18,
            step: `Quota atteint sur Clé ${i + 1}, bascule vers Clé ${i + 2}…`,
          });
          continue;
        }
        break;
      } finally {
        if (uploadedFile?.name) ai.files.delete({ name: uploadedFile.name }).catch(() => {});
      }
    }

    const cleanMsg = `Erreur Gemini : ${scrubSecrets(lastErr?.message || String(lastErr), keys)}`;
    await updateJobStatus(projectId, userId, {
      status: "error",
      progress: 0,
      step: "Échec de l'analyse",
      error: cleanMsg,
    });
  } catch (fatal) {
    await updateJobStatus(projectId, userId, {
      status: "error",
      progress: 0,
      step: "Échec de l'analyse",
      error: scrubSecrets(fatal?.message || String(fatal), keys),
    });
  } finally {
    cleanupLocal();
  }
}

// ─── Express App ─────────────────────────────────────────────────────────────

const app = express();
app.use(express.json({ limit: "15mb" }));

const upload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/logo.png", (_req, res) => {
  const logoPath = path.join(__dirname, "logo.png");
  if (!fs.existsSync(logoPath)) return res.status(404).end();
  return res.sendFile(logoPath);
});

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    version: "4.3.0-node",
    max_upload_mb: MAX_UPLOAD_MB,
    background_jobs: true,
    db_configured: Boolean(pool),
    admin_code_configured: Boolean(ADMIN_ACCESS_CODE),
    auto_ping_enabled: Boolean(process.env.RENDER_EXTERNAL_URL),
    byok_supported: true,
    meta_image_supported: true,
    model: GEMINI_MODEL,
  });
});

// ─── Auth Routes ─────────────────────────────────────────────────────────────

app.post("/api/auth/register", requireDb, async (req, res) => {
  const name = String(req.body?.name || "").trim();
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  if (!name || !email || password.length < 6) {
    return res.status(400).json({ detail: "Nom, email valide et mot de passe (6+ caractères) requis." });
  }
  try {
    const hash = await bcrypt.hash(password, 10);
    await pool.query(
      "INSERT INTO users (name, email, password_hash, role, status) VALUES ($1, $2, $3, 'user', 'pending')",
      [name, email, hash]
    );
    return res.status(201).json({
      message: "Compte créé ! En attente de validation par l'administrateur.",
    });
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ detail: "Cet email est déjà utilisé." });
    return res.status(500).json({ detail: "Erreur création du compte." });
  }
});

app.post("/api/auth/login", requireDb, async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  const { rows } = await pool.query("SELECT * FROM users WHERE email = $1", [email]);
  if (!rows.length || !(await bcrypt.compare(password, rows[0].password_hash))) {
    return res.status(401).json({ detail: "Email ou mot de passe incorrect." });
  }
  const user = rows[0];
  if (user.status === "pending") {
    return res.status(403).json({ detail: "Ton compte est en attente de validation par l'administrateur." });
  }
  if (user.status === "blocked") {
    return res.status(403).json({ detail: "Ton compte a été bloqué par l'administrateur." });
  }
  if (isExpired(user)) {
    return res.status(403).json({ detail: "Ton accès de 30 jours a expiré. Contacte l'administrateur pour renouveler." });
  }
  const token = signToken(user);
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 14 * 86400 * 1000,
  });
  return res.json({ user: serializeUser(user) });
});

app.post("/api/auth/logout", (_req, res) => {
  res.clearCookie(SESSION_COOKIE);
  return res.json({ ok: true });
});

app.get("/api/auth/me", requireDb, requireAuth, (req, res) => {
  return res.json({ user: req.user });
});

// ─── Admin Panel Routes (protected by ADMIN_ACCESS_CODE) ─────────────────────

app.get("/api/admin/users", requireDb, requireAuth, requireAdmin, async (_req, res) => {
  const { rows } = await pool.query(
    "SELECT id, name, email, role, status, expires_at, created_at FROM users ORDER BY created_at DESC"
  );
  return res.json({ users: rows.map(serializeUser) });
});

app.post("/api/admin/users/:id/status", requireDb, requireAuth, requireAdmin, async (req, res) => {
  const status = String(req.body?.status || "").trim();
  if (!["pending", "approved", "blocked"].includes(status)) {
    return res.status(400).json({ detail: "Statut invalide." });
  }
  const id = Number(req.params.id);
  let rows;
  if (status === "approved") {
    ({ rows } = await pool.query(
      `UPDATE users
       SET status = 'approved',
           expires_at = CASE WHEN expires_at IS NULL OR expires_at <= NOW() THEN NOW() + interval '30 days' ELSE expires_at END
       WHERE id = $1
       RETURNING id, name, email, role, status, expires_at, created_at`,
      [id]
    ));
  } else {
    ({ rows } = await pool.query(
      "UPDATE users SET status = $1 WHERE id = $2 RETURNING id, name, email, role, status, expires_at, created_at",
      [status, id]
    ));
  }
  if (!rows.length) return res.status(404).json({ detail: "Utilisateur introuvable." });
  return res.json({ user: serializeUser(rows[0]) });
});

app.post("/api/admin/users/:id/extend", requireDb, requireAuth, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const days = Math.max(1, Math.min(3650, Number(req.body?.days || 30)));
  const { rows } = await pool.query(
    `UPDATE users
     SET status = 'approved',
         expires_at = GREATEST(COALESCE(expires_at, NOW()), NOW()) + ($1 || ' days')::interval
     WHERE id = $2
     RETURNING id, name, email, role, status, expires_at, created_at`,
    [String(days), id]
  );
  if (!rows.length) return res.status(404).json({ detail: "Utilisateur introuvable." });
  return res.json({ user: serializeUser(rows[0]) });
});

app.delete("/api/admin/users/:id", requireDb, requireAuth, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(400).json({ detail: "Impossible de supprimer ton propre compte admin." });
  await pool.query("DELETE FROM users WHERE id = $1", [id]);
  return res.json({ ok: true });
});

// ─── Multi-Projects CRUD + Live Status ───────────────────────────────────────

app.get("/api/projects", requireDb, requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, title, platform_format, character_universes, output_language, rephrase_enabled,
            result_json, analysis_status, analysis_progress, analysis_step, analysis_error,
            used_key_index, failover_occurred, created_at, updated_at
     FROM projects
     WHERE user_id = $1
     ORDER BY updated_at DESC`,
    [req.user.id]
  );
  return res.json({ projects: rows });
});

app.get("/api/projects/:id/status", requireDb, requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { rows } = await pool.query(
    `SELECT id, title, platform_format, output_language,
            analysis_status, analysis_progress, analysis_step, analysis_error,
            used_key_index, failover_occurred,
            CASE WHEN analysis_status = 'done' THEN result_json ELSE NULL END AS result_json
     FROM projects
     WHERE id = $1 AND user_id = $2`,
    [id, req.user.id]
  );
  if (!rows.length) return res.status(404).json({ detail: "Projet introuvable." });
  return res.json({ project: rows[0] });
});

app.post("/api/projects", requireDb, requireAuth, async (req, res) => {
  const {
    title = "Nouveau projet",
    platform_format = "tiktok_9_16",
    character_universes = ["auto"],
    output_language = "Français",
    rephrase_enabled = true,
    result_json = null,
  } = req.body || {};
  const { rows } = await pool.query(
    `INSERT INTO projects (user_id, title, platform_format, character_universes, output_language, rephrase_enabled, result_json)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb)
     RETURNING *`,
    [
      req.user.id,
      String(title).trim() || "Nouveau projet",
      platform_format,
      JSON.stringify(character_universes),
      output_language,
      Boolean(rephrase_enabled),
      result_json ? JSON.stringify(result_json) : null,
    ]
  );
  return res.status(201).json({ project: rows[0] });
});

app.put("/api/projects/:id", requireDb, requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { title, platform_format, character_universes, output_language, rephrase_enabled, result_json } = req.body || {};
  const { rows } = await pool.query(
    `UPDATE projects SET
       title = COALESCE($1, title),
       platform_format = COALESCE($2, platform_format),
       character_universes = COALESCE($3::jsonb, character_universes),
       output_language = COALESCE($4, output_language),
       rephrase_enabled = COALESCE($5, rephrase_enabled),
       result_json = COALESCE($6::jsonb, result_json),
       updated_at = NOW()
     WHERE id = $7 AND user_id = $8
     RETURNING *`,
    [
      title !== undefined ? String(title).trim() : null,
      platform_format ?? null,
      character_universes !== undefined ? JSON.stringify(character_universes) : null,
      output_language ?? null,
      rephrase_enabled !== undefined ? Boolean(rephrase_enabled) : null,
      result_json !== undefined ? JSON.stringify(result_json) : null,
      id,
      req.user.id,
    ]
  );
  if (!rows.length) return res.status(404).json({ detail: "Projet introuvable." });
  return res.json({ project: rows[0] });
});

app.delete("/api/projects/:id", requireDb, requireAuth, async (req, res) => {
  await pool.query("DELETE FROM projects WHERE id = $1 AND user_id = $2", [Number(req.params.id), req.user.id]);
  return res.json({ ok: true });
});

// ─── Video Analysis (150 MB + Background Job + Auto-Failover 429) ───────────

function handleVideoUpload(req, res, next) {
  upload.single("video")(req, res, (err) => {
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({
        detail: `Vidéo trop lourde : limite maximale de ${MAX_UPLOAD_MB} Mo.`,
      });
    }
    if (err) return res.status(400).json({ detail: `Erreur upload : ${err.message}` });
    next();
  });
}

app.post("/api/analyze", requireDb, requireAuth, handleVideoUpload, async (req, res) => {
  const tmpPath = req.file?.path;
  const keys = resolveGeminiKeys(req);
  const cleanupLocal = () => {
    if (tmpPath && fs.existsSync(tmpPath)) fsp.unlink(tmpPath).catch(() => {});
  };

  if (!req.file) return res.status(400).json({ detail: "Importe d'abord une vidéo MP4." });
  if (!keys.length) {
    cleanupLocal();
    return res.status(400).json({
      detail: "Ajoute au moins une clé API Gemini active dans les réglages (https://aistudio.google.com/apikey).",
    });
  }

  const fmt = resolveFormat(req.body?.platform_format);
  const outputLanguage = String(req.body?.output_language || "Français").trim() || "Français";
  const rephraseEnabled = String(req.body?.rephrase_enabled ?? "true") !== "false";
  const swaps = String(req.body?.swaps || "").trim();
  const customUniverse = String(req.body?.custom_universe || "").trim();
  const universeList = parseUniversesList(req.body?.character_universes);
  const requestedTitle = String(req.body?.project_title || "").trim() || "Analyse en cours…";
  const requestedProjectId = Number(req.body?.project_id || 0) || null;

  try {
    let projectRow = null;
    if (requestedProjectId) {
      const { rows } = await pool.query(
        `UPDATE projects
         SET title = $1,
             platform_format = $2,
             character_universes = $3::jsonb,
             output_language = $4,
             rephrase_enabled = $5,
             analysis_status = 'processing',
             analysis_progress = 10,
             analysis_step = 'Vidéo reçue, lancement en arrière-plan…',
             analysis_error = NULL,
             updated_at = NOW()
         WHERE id = $6 AND user_id = $7
         RETURNING id, title`,
        [requestedTitle, fmt.key, JSON.stringify(universeList), outputLanguage, rephraseEnabled, requestedProjectId, req.user.id]
      );
      if (rows.length) projectRow = rows[0];
    }

    if (!projectRow) {
      const { rows } = await pool.query(
        `INSERT INTO projects (
           user_id, title, platform_format, character_universes, output_language, rephrase_enabled,
           analysis_status, analysis_progress, analysis_step, analysis_error
         )
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, 'processing', 10, 'Vidéo reçue, lancement en arrière-plan…', NULL)
         RETURNING id, title`,
        [req.user.id, requestedTitle, fmt.key, JSON.stringify(universeList), outputLanguage, rephraseEnabled]
      );
      projectRow = rows[0];
    }

    setImmediate(() => {
      runBackgroundAnalysis({
        projectId: projectRow.id,
        userId: req.user.id,
        tmpPath,
        mimeType: req.file.mimetype || "video/mp4",
        keys,
        fmt,
        outputLanguage,
        rephraseEnabled,
        swaps,
        customUniverse,
        universeRawList: universeList,
        initialTitle: projectRow.title,
      });
    });

    return res.status(202).json({
      project_id: projectRow.id,
      status: "processing",
      progress: 10,
      step: "Vidéo reçue, lancement en arrière-plan…",
    });
  } catch (err) {
    cleanupLocal();
    return res.status(500).json({ detail: `Impossible de démarrer l'analyse : ${err.message}` });
  }
});

// ─── Optional Meta Muse Image 2.0 (BYOK) ─────────────────────────────────────

app.post("/api/generate-image", requireDb, requireAuth, async (req, res) => {
  const metaKey = String(req.headers["x-meta-api-key"] || process.env.META_API_KEY || "").trim();
  if (!metaKey) return res.status(400).json({ detail: "Ajoute ta clé API Meta dans les réglages pour générer les images automatiquement." });
  const prompt = String(req.body?.prompt || "").trim();
  if (!prompt) return res.status(400).json({ detail: "Prompt image manquant." });
  const fmt = resolveFormat(req.body?.platform_format);

  try {
    const resp = await fetch(META_IMAGES_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${metaKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: META_IMAGE_MODEL, prompt, size: fmt.meta_size, n: 1, response_format: "b64_json" }),
    });
    if (!resp.ok) return res.status(502).json({ detail: `Erreur API Meta (${resp.status}) : ${scrubSecrets((await resp.text()).slice(0, 300), [metaKey])}` });
    const data = await resp.json();
    const first = (data?.data || [])[0];
    const image_data_url = first?.b64_json ? `data:image/png;base64,${first.b64_json}` : first?.url;
    if (!image_data_url) return res.status(502).json({ detail: "Aucune image retournée par Meta." });
    return res.json({ model: META_IMAGE_MODEL, size: fmt.meta_size, image_data_url });
  } catch (err) {
    return res.status(502).json({ detail: `Erreur Meta : ${scrubSecrets(err?.message || String(err), [metaKey])}` });
  }
});

// ─── Start + 5-Min Auto-Ping ─────────────────────────────────────────────────

initDb().catch((err) => console.error("[FruitStudio] Erreur init DB :", err.message));

app.listen(PORT, "0.0.0.0", () => {
  console.log(`[FruitStudio IA v4.3.0-node] Port ${PORT} (upload max ${MAX_UPLOAD_MB} Mo · arrière-plan actif)`);
  const renderUrl = (process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/$/, "");
  if (renderUrl) {
    setInterval(() => { fetch(`${renderUrl}/health`).catch(() => {}); }, KEEP_ALIVE_MS);
  }
});
