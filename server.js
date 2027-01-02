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

// ─── Configuration (env vars only — zero hardcoded secrets) ───────────────────

const PORT = Number(process.env.PORT || 8000);
const DATABASE_URL = (process.env.DATABASE_URL || "").trim();
const JWT_SECRET = (process.env.JWT_SECRET || "").trim() || crypto.randomBytes(32).toString("hex");
const ADMIN_ACCESS_CODE = (process.env.ADMIN_ACCESS_CODE || "").trim();
const DEFAULT_GEMINI_MODEL = "gemini-helium";
const GEMINI_MODEL = (process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim();
const META_GENERATIONS_ENDPOINT = "https://api.meta.ai/v1/images/generations";
const META_EDITS_ENDPOINT = "https://api.meta.ai/v1/images/edits";
const META_IMAGE_MODEL = "muse-image-2.0";
const SESSION_COOKIE = "fs_session";
const SESSION_TTL_SEC = 14 * 86400;
const MAX_UPLOAD_MB = 150;
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
const KEEP_ALIVE_MS = 300_000; // 5 minutes
const FILE_POLL_INTERVAL_MS = 2_000;
const FILE_POLL_TIMEOUT_MS = 240_000;

// ─── Platform Formats & Character Universes (v5.0) ───────────────────────────

const PLATFORM_FORMATS = {
  tiktok_9_16: {
    key: "tiktok_9_16",
    label_fr: "TikTok / Reels / Shorts (9:16 · 1080×1920 HD)",
    aspect_ratio: "9:16",
    meta_size: "1088x1920",
    framing_en:
      "vertical 9:16 portrait mobile composition (1080x1920 HD), tight-to-medium framing optimized for smartphone viewing with clean headroom and unobstructed lower third",
  },
  youtube_16_9: {
    key: "youtube_16_9",
    label_fr: "YouTube (16:9 · 1920×1080 HD)",
    aspect_ratio: "16:9",
    meta_size: "1920x1088",
    framing_en:
      "horizontal widescreen 16:9 cinematic YouTube composition (1920x1080 HD), balanced rule-of-thirds staging with richer environmental storytelling and cinema-grade depth",
  },
};

const CHARACTER_UNIVERSES = {
  auto: {
    label_fr: "Auto (selon la vidéo)",
    directive_en:
      "Automatically detect each source character's category and reskin faithfully: humanoid -> original humanoid reskin, fruit/veg -> different fruit/veg with expressive sculpted face, insect/animal -> same category swapped species/color.",
  },
  fruits_realistic: {
    label_fr: "Fruits 3D hyper-réalistes",
    directive_en:
      "Hyper-detailed semi-realistic 3D anthropomorphic fruits with mottled/glossy organic peel, visible pores, speckles, wrinkles, natural stems, expressive sculpted faces fused seamlessly into the fruit peel (never forbid human faces on fruits).",
  },
  fruits_crystal: {
    label_fr: "Fruits cristal facetté",
    directive_en:
      "Faceted translucent 3D crystal/gemstone anthropomorphic fruits with realistic light refraction, internal caustics, crisp specular highlights, and expressive sculpted faces seamlessly carved into the crystal surface.",
  },
  cockroaches_3d: {
    label_fr: "Cafards / Insectes 3D",
    directive_en:
      "Anthropomorphic 3D cockroaches/insects with glossy dark-brown chitin exoskeleton, expressive articulated antennae, and lively cinematic eyes and mouths.",
  },
  humans_cartoon: {
    label_fr: "Humains 3D Cartoon expressifs",
    directive_en:
      "Pixar-style expressive 3D cartoon humans with stylized proportions, lively eyes, detailed hair strands, and cinematic warmth.",
  },
  humans_realistic: {
    label_fr: "Humains 3D Semi-réalistes",
    directive_en:
      "Semi-realistic emotional 3D humans with authentic skin grain and pores, detailed hair/beard fibers, exact age and realistic build (never chubby or toddler-like unless genuinely shown in source).",
  },
};

// ─── v5.2 Master System Prompt (Strict New-Cast Detection + Verbatim Dialogue) ─────

const SYSTEM_PROMPT_V5_CLIP = `You are **FruitStudio IA V5.2 — Locked Casting Director & Verbatim Script Analyst**.
Analyze BOTH the visual track and the audio track of the attached video clip carefully. Return strictly valid JSON matching the required schema (NO markdown fences).

### CORE V5.2 RULES (NON-NEGOTIABLE)

1. **100% VERBATIM STORY & DIALOGUE (UNLESS "IMPROVE DIALOGUE MODE" IS ENABLED IN THE REQUEST)**
   - NEVER rewrite, shorten, censor, summarize, fix, invent, or impose any word-count cap on the spoken dialogue.
   - Preserve exact spelling (ZERO typos — e.g. "Héritage", NOT "Hérritage"), exact filler words ("euh", "ah", "oh"), hesitations, punctuation, and exact numbers.
   - If \`output_language\` matches the source video's spoken language: produce a **100% identical word-for-word transcription** in strict chronological order, including EVERY speaker's lines (even secondary/shopkeeper/passerby characters!).
   - If \`output_language\` differs from the source video's spoken language: produce a **literal, faithful sentence-by-sentence translation** with ZERO cuts or omissions.
   - ONLY swap spoken proper names to the corresponding new original character \`name\`s.

2. **EXHAUSTIVE HEADCOUNT & STRICT NEW-CHARACTER DETECTION (CRITICAL!)**
   - **ACTIVE CHARACTERS vs. SILENT BACKGROUND EXTRAS (CRITICAL DISTINCTION)**:
     - **ACTIVE characters** (go into \`matched_existing_character_ids\` / \`new_characters\` and casting cards): ANY character who **speaks**, interacts directly with a main character, OR carries a featured/close-up narrative role (e.g., the jeweler, the watermelon boss, a doctor, a waiter taking an order).
     - **SILENT BACKGROUND EXTRAS / PASSERSBY** (NEVER added to \`new_characters\`, NEVER trigger casting validation, NEVER counted in \`total_distinct_characters_seen\`): silent pedestrians in a street, blurred crowd members, motionless bodyguards standing silently behind a desk, background waiters, distant diners. Describe them purely inside each scene's optional \`background_extras_en\` field (e.g., "Two silent muscular bodyguards in black suits and earpieces standing still behind the desk").
   - STEP A (FIRST, before matching anyone): Count EVERY distinct **ACTIVE** character visible in ANY frame OR speaking ANY line in the audio (foreground, behind a counter, side angle, close-up, even if they only appear in 1-2 shots!). Write that exact count in \`total_distinct_characters_seen\`.
   - STEP B: Match each distinct character against EXISTING locked project characters by **stable identity ONLY**:
     - skin/fruit/species color & texture,
     - exact age group (child vs adult vs older/elder),
     - facial structure, build/body proportions,
     - hair style/color & facial hair (mustache/beard),
     - distinct voice timbre.
   - **HARD DISQUALIFIERS — MANDATORY \`new_characters\` ENTRY**:
     - If ANY visible or speaking character differs in **skin/peel color, species, age group, gender, face shape, OR voice timbre** from every existing character, they are **100% A NEW CHARACTER**.
     - Example: an older green-skinned jeweler with gray hair and mustache is NEVER a purple-skinned muscular adult man (e.g. Gérard) — NEVER map the jeweler's lines or presence to Gérard!
     - NEVER omit a speaking or prominent secondary character (e.g., jeweler, clerk, cashier, doctor, waiter, seller, stranger, neighbor).
     - NEVER force-map or merge a new character or new speaker onto an existing \`existing_character_id\`!
     - SELF-INTERACTION BAN: A character MUST NEVER look at, hand objects to, or speak to themselves (e.g., NEVER write "Gérard looks left toward Gérard"). If two people interact, they MUST be two DIFFERENT character IDs!
     - Clothes alone NEVER define identity: if the EXACT SAME person (same skin/face/age/voice) only changed outfit, keep their \`existing_character_id\` and log the outfit in \`outfit_changes\`.
   - STEP C (CHECK): \`matched_existing_character_ids.length + new_characters.length\` MUST equal \`total_distinct_characters_seen\`.
   - Every \`new:<temp_id>\` referenced anywhere in \`raw_scenes[].present_character_refs\` or \`raw_scenes[].speaker_turns[].speaker_ref\` MUST exist with that exact \`temp_id\` inside \`new_characters\`.

3. **IDENTITY LOCK WITHOUT LOCKING CLOTHES**
   - For every character in \`new_characters\`, provide:
     - \`source_look\`: hidden factual anchor describing the source actor/subject (face, exact age, build, hair/facial hair, skin/species, voice timbre — NO clothing reliance).
     - \`name\`: fresh original name (never copyrighted/celebrity names).
     - \`role\`: concise French role label (e.g., "Père", "Serveur", "Héroïne").
     - \`age_build\`: exact age range & build lock (e.g., "slim adult man, late 30s, angular jaw — NOT chubby or toddler-like").
     - \`category\`: one of \`humanoid\`, \`fruit_veg\`, \`insect_animal\`, \`other\`.
     - \`identity_prompt\`: locked pure English physical identity paragraph (species/fruit peel or skin texture, sculpted expressive face, age, build, hair/eyes/voice timbre). **DO NOT lock clothing inside \`identity_prompt\`** because outfits evolve!
     - \`first_outfit\`: \`{ label: "Tenue 1", description: "<pure English logo-free outfit description matching this clip>" }\`.
     - \`voice_profile_en\`: exact voice timbre, gender, age, AND target \`output_language\` + natural accent.

4. **SHOT-FOR-SHOT SCENES, CLEAN VISUALS & NO WATERMARKS**
   - Extract real chronological scenes matching source pacing (no artificial forcing to the max limit; split beats longer than the configured maximum duration cleanly so \`duration_sec <= max_duration_sec\`).
   - Strip ALL TikTok/Reels watermarks, \`@handles\`, brand logos, trademarks, and burned-in captions/text overlays from visual descriptions.
   - For \`present_character_refs\`, use \`"existing:<id>"\` for matched existing characters, or \`"new:<temp_id>"\` for newly detected characters in this clip.
   - For \`dialogue_lines\`, provide an array of exact verbatim spoken lines in chronological order, prefixed with the speaker name when helpful (or exact line text).
   - **SHOT-FOR-SHOT FACIAL, HAND, POSE & CAMERA FIDELITY (MANDATORY FOR EVERY SCENE & EVERY VISIBLE CHARACTER)**:
     - \`facial_expressions_en\` (pure English): exact facial expressions & micro-expressions matching the source video at \`start_sec\` AND how they shift during the scene (eye gaze direction, widened/narrowed/squinted eyes, blinking, raised/furrowed eyebrows, mouth shape, lip tension, smirk, forced or genuine smile, open-mouth shock, frown, jaw clench, trembling lips, tears, blushing, nostrils flaring). Name each visible character explicitly.
     - \`hand_gestures_en\` (pure English): exact hand gestures, finger positions, arm poses, and prop interactions matching the source video (specify LEFT hand vs RIGHT hand whenever visible: pointing index finger, open palms up, clenched fists, waving, shrugging, crossing arms, touching face/chin/forehead/hair, fingers gripping a specific prop and how it is held). If hands are out of frame, state so explicitly.
     - \`body_pose_framing_en\` (pure English): exact body posture & camera framing matching the source video at \`start_sec\` (head tilt, shoulder angle, torso lean, sitting/standing/crouching, left/right screen placement, camera shot size like extreme close-up/close-up/medium/wide/over-the-shoulder, camera angle like eye-level/low-angle/high-angle, and exact distance to lens).
     - \`camera_motion_en\` (pure English): exact camera movement synchronized with dialogue and action throughout the scene — specify move type (static locked-off, slow push-in, pull-back, zoom-in, zoom-out, pan left/right, tilt up/down, tracking shot, subtle handheld sway/shake, whip pan, focus rack) AND exact relative timestamps showing **when** each move happens during speech (e.g., "0.0s-2.4s slow push-in on speaker's face as tension rises; 2.4s-4.0s gentle pan right to listener's reaction; subtle handheld micro-sway throughout").
     - \`camera_motion_fr\` (concise natural French): clear summary of camera movements during dialogue (ex: "Zoom lent avant pendant la réplique (0.0s–2.4s), puis panoramique droit vers la réaction (2.4s–4.0s)").
     - \`speech_pacing_en\` (pure English): overall vocal cadence, rhythm, interruptions, and tempo shift across the scene (e.g., "Starts calm and measured, accelerates into rapid excited speech mid-line, drops to a whispered hesitation at the end").
     - **STRICT 1-SPEAKER-PER-BEAT & TURN-BY-TURN ISOLATION**: Every single line/turn MUST be its own separate \`speaker_turns\` entry belonging to **EXACTLY ONE speaker** with its own exact \`start_sec\` and \`end_sec\`. NEVER merge two speakers' lines (e.g., question by A + answer by B = 2 separate sequential beats). Each character says ONLY their own exact verbatim line at their exact timestamp. For EVERY individual line, verify **BOTH audio voice timbre AND on-screen lip movement / reaction** (e.g., the adult woman covering her mouth in shock, NOT the child).
     - For EVERY item in \`speaker_turns\`, capture exact timed dialogue beats:
       - \`start_sec\` / \`end_sec\`: exact timestamps in seconds.
       - \`pace\`: one of \`very slow\`, \`slow\`, \`measured\`, \`normal\`, \`fast\`, \`rushed\`, \`excited-rapid\`.
       - \`tone_volume\`: vocal delivery & volume (e.g., whispered, soft, calm, firm, excited, shouting, trembling, sarcastic, crying, questioning rise).
       - \`pauses\`: brief beat / hesitation / sigh / gasp / interruption with rough duration (e.g., "0.4s hesitation pause before last word", "sharp gasp", or "none").
       - \`lip_sync_note\`: tight mouth movement speed matching the exact pace & emotion (e.g., "crisp rapid lip-sync matching excited-rapid delivery").
       - \`line_verbatim\`: 100% verbatim dialogue line with only validated character names swapped.
     - \`visual_action_en\` (pure English): exact chronological body motion throughout the scene from \`start_sec\` to \`end_sec\` (how characters move, shift weight, gesture, turn their heads, exchange glances, interact with props).
     - \`location_lighting_en\` (pure English): environment, exact props and placements, dramatic lighting direction/color, sharp shallow DOF.
     - \`background_extras_en\` (optional pure English): silent non-speaking background extras/passersby ONLY (crowd, pedestrians, motionless guards). Leave empty \"\" if none.
     - \`emotions_fr\` (concise natural French): explicit emotions + exact facial cues and body language matching the source video (ex: "Choc et incrédulité : yeux écarquillés, sourcils levés, bouche entrouverte, main gauche portée au visage").
     - \`sfx_fr\` (concise natural French): subtle realistic sound effects matching physical actions.`;

const CLIP_ANALYSIS_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    clip_title_fr: { type: Type.STRING },
    detected_source_language: { type: Type.STRING },
    duration_sec: { type: Type.NUMBER },
    total_distinct_characters_seen: { type: Type.INTEGER },
    matched_existing_character_ids: {
      type: Type.ARRAY,
      items: { type: Type.INTEGER },
    },
    new_characters: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          temp_id: { type: Type.STRING },
          source_look: { type: Type.STRING },
          name: { type: Type.STRING },
          role: { type: Type.STRING },
          age_build: { type: Type.STRING },
          category: { type: Type.STRING },
          identity_prompt: { type: Type.STRING },
          voice_profile_en: { type: Type.STRING },
          first_outfit_label: { type: Type.STRING },
          first_outfit_description: { type: Type.STRING },
        },
        required: [
          "temp_id",
          "source_look",
          "name",
          "role",
          "age_build",
          "category",
          "identity_prompt",
          "voice_profile_en",
          "first_outfit_label",
          "first_outfit_description",
        ],
      },
    },
    outfit_changes: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          existing_character_id: { type: Type.INTEGER },
          label: { type: Type.STRING },
          description: { type: Type.STRING },
          reason_fr: { type: Type.STRING },
        },
        required: ["existing_character_id", "label", "description", "reason_fr"],
      },
    },
    raw_scenes: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          scene_number: { type: Type.INTEGER },
          start_sec: { type: Type.NUMBER },
          end_sec: { type: Type.NUMBER },
          duration_sec: { type: Type.NUMBER },
          speakers_fr: { type: Type.STRING },
          speaker_turns: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                speaker_ref: { type: Type.STRING },
                start_sec: { type: Type.NUMBER },
                end_sec: { type: Type.NUMBER },
                pace: { type: Type.STRING },
                tone_volume: { type: Type.STRING },
                pauses: { type: Type.STRING },
                lip_sync_note: { type: Type.STRING },
                line_verbatim: { type: Type.STRING },
              },
              required: ["speaker_ref", "start_sec", "end_sec", "pace", "tone_volume", "pauses", "lip_sync_note", "line_verbatim"],
            },
          },
          dialogue_fr: { type: Type.ARRAY, items: { type: Type.STRING } },
          emotions_fr: { type: Type.STRING },
          sfx_fr: { type: Type.STRING },
          present_character_refs: { type: Type.ARRAY, items: { type: Type.STRING } },
          facial_expressions_en: { type: Type.STRING },
          hand_gestures_en: { type: Type.STRING },
          body_pose_framing_en: { type: Type.STRING },
          camera_motion_en: { type: Type.STRING },
          camera_motion_fr: { type: Type.STRING },
          speech_pacing_en: { type: Type.STRING },
          visual_action_en: { type: Type.STRING },
          location_lighting_en: { type: Type.STRING },
          background_extras_en: { type: Type.STRING },
        },
        required: [
          "scene_number",
          "start_sec",
          "end_sec",
          "duration_sec",
          "speakers_fr",
          "speaker_turns",
          "dialogue_fr",
          "emotions_fr",
          "sfx_fr",
          "present_character_refs",
          "facial_expressions_en",
          "hand_gestures_en",
          "body_pose_framing_en",
          "camera_motion_en",
          "camera_motion_fr",
          "speech_pacing_en",
          "visual_action_en",
          "location_lighting_en",
        ],
      },
    },
    montage_cta_fr: { type: Type.STRING },
  },
  required: [
    "clip_title_fr",
    "detected_source_language",
    "duration_sec",
    "total_distinct_characters_seen",
    "matched_existing_character_ids",
    "new_characters",
    "outfit_changes",
    "raw_scenes",
    "montage_cta_fr",
  ],
};

// ─── Prompt & Final Scene Helpers ────────────────────────────────────────────

function resolvePlatformFormat(fmtKey) {
  return PLATFORM_FORMATS[String(fmtKey || "tiktok_9_16").trim()] || PLATFORM_FORMATS.tiktok_9_16;
}

function buildUniverseDirective(rawList, customUniverse) {
  const customClean = String(customUniverse || "").trim();
  const list = Array.isArray(rawList) ? rawList.map((u) => String(u).trim()).filter(Boolean) : [];
  const specifics = list.filter((u) => u !== "auto");
  if (!specifics.length && !customClean) return { normalized: ["auto"], directive: CHARACTER_UNIVERSES.auto.directive_en };

  const normalized = [];
  const parts = [];
  for (const key of specifics) {
    if (key === "custom" && customClean) {
      normalized.push("custom");
      parts.push(`Custom Universe: ${customClean}`);
    } else if (CHARACTER_UNIVERSES[key]) {
      normalized.push(key);
      parts.push(`${CHARACTER_UNIVERSES[key].label_fr}: ${CHARACTER_UNIVERSES[key].directive_en}`);
    }
  }
  if (customClean && !normalized.includes("custom")) {
    normalized.push("custom");
    parts.push(`Custom Universe: ${customClean}`);
  }
  if (!parts.length) return { normalized: ["auto"], directive: CHARACTER_UNIVERSES.auto.directive_en };
  return {
    normalized,
    directive: parts.length > 1 ? `MIX THESE UNIVERSES naturally:\n- ${parts.join("\n- ")}` : parts[0],
  };
}

function getActiveOutfit(character) {
  const outfits = Array.isArray(character?.outfits) ? character.outfits : [];
  const found = outfits.find((o) => o.outfit_id === character?.active_outfit_id);
  return found || outfits[outfits.length - 1] || { outfit_id: "outfit_1", label: "Tenue 1", description: "" };
}

function normalizeMaxClipDuration(val) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n) || n <= 0) return 10;
  return Math.max(4, Math.min(120, n));
}

function buildClipAnalysisPrompt({ project, existingCharacters, clipIndex, customUniverse, swaps, rephraseEnabled }) {
  const fmt = resolvePlatformFormat(project.platform_format);
  const { directive } = buildUniverseDirective(project.character_universes, customUniverse);
  const outLang = String(project.output_language || "Français").trim();
  const maxDur = normalizeMaxClipDuration(project.max_clip_duration_sec);
  const improveDialogue = rephraseEnabled !== undefined ? Boolean(rephraseEnabled) : Boolean(project.rephrase_enabled);

  const existingSummary = existingCharacters.length
    ? JSON.stringify(
        existingCharacters.map((c) => {
          const active = getActiveOutfit(c);
          return {
            existing_character_id: c.id,
            slot_number: c.slot_number,
            name: c.name,
            role: c.role,
            age_build: c.age_build,
            category: c.category,
            source_look: c.source_look,
            identity_prompt: c.identity_prompt,
            active_outfit: { outfit_id: active.outfit_id, label: active.label, description: active.description },
          };
        }),
        null,
        2
      )
    : "NONE (this is Clip 1 — detect all characters and propose the initial locked casting).";

  return [
    `Analyze Clip #${clipIndex} for project "${project.title}".`,
    "",
    `TARGET PLATFORM FORMAT: ${fmt.key} (${fmt.aspect_ratio})`,
    `FRAMING: ${fmt.framing_en}`,
    `OUTPUT DIALOGUE LANGUAGE: ${outLang}`,
    `MAXIMUM SCENE/CLIP DURATION: ${maxDur} seconds (split any beat > ${maxDur}s cleanly so duration_sec <= ${maxDur}.0).`,
    improveDialogue
      ? [
          "DIALOGUE MODE: IMPROVE & POLISH (SAME MEANING & SCENE CONTEXT):",
          `- Keep the EXACT same meaning, intent, emotion, speaker identity, turn-by-turn isolation (1-speaker-per-beat), and approximate spoken duration/lip-sync pace of each original line.`,
          `- Rewrite the wording to be punchier, more natural, better-written, and engaging in ${outLang}.`,
          "- STRICT ANTI-DRIFT RULE: NEVER invent off-topic dialogue, plot twists, or lines unrelated to what is actually happening in the scene; every rewritten line must match the exact visual action and emotional beat of the original line.",
        ].join("\n")
      : "DIALOGUE MODE: 100% VERBATIM (exact original words, ZERO paraphrasing, ZERO summarizing).",
    `UNIVERSE DIRECTIVE:\n${directive}`,
    swaps ? `USER SWAPS HINT:\n${swaps}` : "USER SWAPS HINT: None.",
    "",
    "EXISTING LOCKED PROJECT CHARACTERS (match by stable identity/source_look first — NOT clothes!):",
    existingSummary,
    "",
    "STRICT REMINDERS:",
    "- STEP 1: Count EVERY distinct ACTIVE character (speaks, interacts directly, or featured/close-up role) -> set `total_distinct_characters_seen`. Put silent background extras/passersby/motionless guards ONLY in `background_extras_en` (NEVER in `new_characters`!).",
    "- STEP 2: Compare skin/peel color, age group, face shape, hair/mustache, and voice against EXISTING characters. Any character with a different skin/peel color, species, age group, gender, face, or voice MUST be added to `new_characters` (even a shopkeeper/jeweler/secondary speaker!).",
    "- NEVER force-map a new speaker or new character onto an existing `existing_character_id` (and NEVER have a character look at or speak to themselves!).",
    "- STRICT TURN-BY-TURN 1-SPEAKER-PER-BEAT: every spoken line is its own `speaker_turns` entry with exact `start_sec`/`end_sec` (question by A + answer by B = 2 separate beats). Verify BOTH voice timbre AND lip movement/reaction on every line so each character says ONLY their own exact words.",
    "- Verify `matched_existing_character_ids.length + new_characters.length === total_distinct_characters_seen`, and every `new:<temp_id>` used in `raw_scenes` exists in `new_characters`.",
    improveDialogue
      ? "- For every spoken line in `speaker_turns` (`line_verbatim`) and `dialogue_lines`, rewrite it to be punchier, more natural, and engaging in the target language while preserving the EXACT same meaning, emotion, speaker, approximate duration, and scene context (zero off-topic drift, zero dropped turns, 1-speaker-per-beat)."
      : "- Copy/translate 100% of spoken dialogue IDENTICALLY VERBATIM in chronological order (exact words, fillers like 'euh', numbers, punctuation, ZERO typos like 'Hérritage', ZERO summarizing, ZERO dropped lines from any speaker).",
    "- Replace ONLY spoken character names with the validated/proposed new `name`.",
    "- If the SAME existing character changed clothes, keep `existing_character_id` and add an entry in `outfit_changes`.",
    "- Never put clothing inside `identity_prompt`.",
    "- Describe EXACT facial expressions/micro-expressions (gaze, brows, mouth, tears, shock, smile, jaw tension) in `facial_expressions_en` and `emotions_fr`.",
    "- Describe EXACT hand gestures, finger positions, arm poses, and prop grips (left vs right hand) in `hand_gestures_en`.",
    "- Describe EXACT body posture, screen placement, head tilt, and camera shot/angle at `start_sec` in `body_pose_framing_en`, and exact body motion throughout the scene in `visual_action_en`.",
    "- Describe EXACT camera movements during dialogue (zoom, push-in, pull-back, pan, tilt, tracking, handheld sway, rack focus, static) WITH relative timestamps in `camera_motion_en` and `camera_motion_fr`.",
    "- For EVERY spoken line in `speaker_turns`, measure exact `pace` (very slow/slow/measured/normal/fast/rushed/excited-rapid), `tone_volume`, `pauses` (with rough duration like 0.4s pause), and `lip_sync_note`, plus overall `speech_pacing_en`.",
    `- Respect the configured maximum duration: keep every scene duration_sec <= ${maxDur}.0s (split longer beats cleanly without dropping dialogue).`,
    "- Strip all watermarks, @handles, brand logos, and burned-in captions.",
  ].join("\n");
}

function compileFinalScenes({ rawAnalysis, charactersById, platformFormat, outputLanguage, maxDurationSec = 10 }) {
  const maxDur = normalizeMaxClipDuration(maxDurationSec);
  const fmt = resolvePlatformFormat(platformFormat);
  const rawScenes = Array.isArray(rawAnalysis?.raw_scenes) ? rawAnalysis.raw_scenes : [];
  const tempMap = rawAnalysis?._temp_to_char_id || {};

  const normKey = (k) => String(k || "").trim().toLowerCase();
  const normalizedTempMap = {};
  for (const [k, v] of Object.entries(tempMap)) {
    normalizedTempMap[normKey(k)] = v;
  }

  const resolveChar = (ref) => {
    const r = String(ref || "").trim();
    if (r.startsWith("existing:")) {
      return charactersById.get(Number(r.slice("existing:".length))) || null;
    }
    if (r.startsWith("new:")) {
      const key = normKey(r.slice("new:".length));
      const mappedId = tempMap[r.slice("new:".length)] || normalizedTempMap[key];
      return mappedId ? charactersById.get(Number(mappedId)) || null : null;
    }
    const asNum = Number(r);
    if (!Number.isNaN(asNum) && charactersById.has(asNum)) return charactersById.get(asNum);
    if (normalizedTempMap[normKey(r)]) {
      return charactersById.get(Number(normalizedTempMap[normKey(r)])) || null;
    }
    return null;
  };

  return rawScenes.map((sc, idx) => {
    const presentIds = [];
    const seen = new Set();
    for (const ref of sc.present_character_refs || []) {
      const c = resolveChar(ref);
      if (c && !seen.has(c.id)) {
        seen.add(c.id);
        presentIds.push(c.id);
      }
    }

    const presentCharacters = presentIds
      .map((id) => charactersById.get(id))
      .filter(Boolean)
      .map((c) => {
        const active = getActiveOutfit(c);
        return {
          character_id: c.id,
          name: c.name,
          role: c.role,
          outfit_id: active.outfit_id,
          outfit_label: active.label,
          outfit_description: active.description,
          reference_image_url: active.reference_image_url || c.reference_image_url || null,
        };
      });

    const lockedVisualBlocks = presentIds
      .map((id) => charactersById.get(id))
      .filter(Boolean)
      .map((c) => {
        const active = getActiveOutfit(c);
        const cleanDesc = String(active.description || "").trim().replace(/[.]+$/g, "");
        const outfitPart = cleanDesc ? ` Wearing ${cleanDesc}.` : "";
        return `${c.name} (${c.age_build || c.role}): ${c.identity_prompt}${outfitPart}`;
      });

    const imagePrompt = [
      `Cinematic hyper-detailed 3D still frame, ${fmt.framing_en}, shot-for-shot keyframe at ${Number(sc.start_sec || 0).toFixed(1)}s.`,
      lockedVisualBlocks.length ? `Locked characters (exact identity preserved, zero logo): ${lockedVisualBlocks.join(" | ")}` : "",
      sc.body_pose_framing_en ? `Exact posture & camera framing at start_sec: ${String(sc.body_pose_framing_en).trim().replace(/[.]+$/g, "")}.` : "",
      sc.facial_expressions_en ? `Exact facial expressions & emotions: ${String(sc.facial_expressions_en).trim().replace(/[.]+$/g, "")}.` : "",
      sc.hand_gestures_en ? `Exact hand gestures, finger positions & prop interactions: ${String(sc.hand_gestures_en).trim().replace(/[.]+$/g, "")}.` : "",
      sc.visual_action_en ? `Action & composition: ${String(sc.visual_action_en).trim().replace(/[.]+$/g, "")}.` : "",
      sc.location_lighting_en ? `Environment & lighting: ${String(sc.location_lighting_en).trim().replace(/[.]+$/g, "")}.` : "",
      sc.background_extras_en ? `BACKGROUND EXTRAS (silent, non-speaking): ${String(sc.background_extras_en).trim().replace(/[.]+$/g, "")}.` : "",
      "Sharp shallow depth of field, rich organic textures, dramatic film lighting. No text, no captions, no watermarks, no @handles, no brand logos, no extra limbs, no extra fingers, no mutated hands, no flat plastic cartoon look.",
    ]
      .filter(Boolean)
      .join(" ");

    const turns = Array.isArray(sc.speaker_turns) ? sc.speaker_turns : [];
    const dialogueBeats = turns.map((t) => {
      const sp = resolveChar(t.speaker_ref);
      const spName = sp ? sp.name : t.speaker_ref;
      const startSec = Number(t.start_sec || 0);
      const endSec = Number(t.end_sec || 0);
      return {
        start_sec: startSec,
        end_sec: endSec,
        speaker: spName,
        speaker_ref: t.speaker_ref || "",
        pace: t.pace || "",
        tone_volume: t.tone_volume || "",
        pauses: t.pauses || "",
        lip_sync_note: t.lip_sync_note || "",
        text: t.line_verbatim || "",
      };
    });

    const formatBeatDelivery = (b) => {
      const bits = [];
      if (b.pace) bits.push(`pace: ${b.pace}`);
      if (b.tone_volume) bits.push(`tone: ${b.tone_volume}`);
      if (b.pauses && String(b.pauses).toLowerCase() !== "none") bits.push(`pauses: ${b.pauses}`);
      if (b.lip_sync_note) bits.push(`lip-sync: ${b.lip_sync_note}`);
      return bits.length ? ` [${bits.join("; ")}]` : "";
    };

    let speakerLockBlock = "All characters stay silent with expressive reactions and closed mouths.";
    if (dialogueBeats.length === 1) {
      const b = dialogueBeats[0];
      const sp = resolveChar(b.speaker_ref);
      const voice = sp?.voice_profile_en || `natural ${outputLanguage} voice`;
      speakerLockBlock = `[${b.start_sec.toFixed(1)}s-${b.end_sec.toFixed(1)}s] ONLY ${b.speaker} (${voice})${formatBeatDelivery(b)} speaks: "${b.text}". All others stay silent with closed mouths.`;
    } else if (dialogueBeats.length > 1) {
      speakerLockBlock = dialogueBeats
        .map((b) => {
          const sp = resolveChar(b.speaker_ref);
          const voice = sp?.voice_profile_en || `natural ${outputLanguage} voice`;
          return `[${b.start_sec.toFixed(1)}s-${b.end_sec.toFixed(1)}s] ONLY ${b.speaker} (${voice})${formatBeatDelivery(b)} speaks: "${b.text}" (all others silent with closed mouths).`;
        })
        .join(" ");
    }

    const grokPrompt = [
      `Cinematic hyper-detailed 3D video clip, ${fmt.framing_en}, duration ${Number(sc.duration_sec || 0).toFixed(1)}s.`,
      lockedVisualBlocks.length ? `Locked characters: ${lockedVisualBlocks.join(" | ")}` : "",
      sc.body_pose_framing_en ? `Starting posture & camera framing: ${String(sc.body_pose_framing_en).trim().replace(/[.]+$/g, "")}.` : "",
      sc.camera_motion_en ? `Camera motion synced with dialogue: ${String(sc.camera_motion_en).trim().replace(/[.]+$/g, "")}.` : "",
      sc.facial_expressions_en ? `Exact facial expressions & emotion evolution: ${String(sc.facial_expressions_en).trim().replace(/[.]+$/g, "")}.` : "",
      sc.hand_gestures_en ? `Exact hand gestures, finger movements & prop interactions: ${String(sc.hand_gestures_en).trim().replace(/[.]+$/g, "")}.` : "",
      sc.visual_action_en ? `Body motion & action: ${String(sc.visual_action_en).trim().replace(/[.]+$/g, "")}.` : "",
      sc.location_lighting_en ? `Environment & lighting: ${String(sc.location_lighting_en).trim().replace(/[.]+$/g, "")}.` : "",
      sc.background_extras_en ? `BACKGROUND EXTRAS (silent, non-speaking): ${String(sc.background_extras_en).trim().replace(/[.]+$/g, "")}.` : "",
      sc.speech_pacing_en ? `Overall speech pacing: ${String(sc.speech_pacing_en).trim().replace(/[.]+$/g, "")}.` : "",
      `Chronological beat-by-beat speaker lock & verbatim ${outputLanguage} dialogue: ${speakerLockBlock}`,
      sc.sfx_fr ? `Subtle realistic SFX: ${String(sc.sfx_fr).trim().replace(/[.]+$/g, "")}.` : "",
      "Negative constraints: no extra limbs, no extra fingers, no mutated hands, no plastic flat cartoon look, no burned-in subtitles, no on-screen text, no captions, no watermarks, no @handles, no brand logos.",
      "No background music, ambient room tone only.",
    ]
      .filter(Boolean)
      .join(" ");

    return {
      scene_number: sc.scene_number || idx + 1,
      start_sec: Number(sc.start_sec || 0),
      end_sec: Number(sc.end_sec || 0),
      duration_sec: Math.min(maxDur, Number(sc.duration_sec || 0)),
      speakers_fr: sc.speakers_fr || "",
      dialogue_fr: Array.isArray(sc.dialogue_fr) ? sc.dialogue_fr : [],
      emotions_fr: sc.emotions_fr || "",
      sfx_fr: sc.sfx_fr || "",
      present_characters: presentCharacters,
      image_prompt: imagePrompt,
      grok_prompt: grokPrompt,
      facial_expressions_en: sc.facial_expressions_en || "",
      hand_gestures_en: sc.hand_gestures_en || "",
      body_pose_framing_en: sc.body_pose_framing_en || "",
      camera_motion_en: sc.camera_motion_en || "",
      camera_motion_fr: sc.camera_motion_fr || "",
      speech_pacing_en: sc.speech_pacing_en || "",
      visual_action_en: sc.visual_action_en || "",
      location_lighting_en: sc.location_lighting_en || "",
      background_extras_en: sc.background_extras_en || "",
      speaker_turns: turns,
      dialogue_beats: dialogueBeats,
    };
  });
}

// ─── PostgreSQL Pool & Safe Auto-Migrations (v5.0) ───────────────────────────

const pool = DATABASE_URL
  ? new pg.Pool({
      connectionString: DATABASE_URL,
      ssl: DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false },
    })
  : null;

async function initDbAndSeedAdmin() {
  if (!pool) {
    console.warn("[FruitStudio] DATABASE_URL absent : / et /health restent actifs, les routes Auth/DB renverront 503.");
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      email VARCHAR(255) UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role VARCHAR(20) NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'blocked')),
      expires_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

    CREATE TABLE IF NOT EXISTS projects (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title VARCHAR(200) NOT NULL,
      platform_format VARCHAR(32) NOT NULL DEFAULT 'tiktok_9_16',
      character_universes JSONB NOT NULL DEFAULT '["auto"]'::jsonb,
      output_language VARCHAR(80) NOT NULL DEFAULT 'Français',
      rephrase_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      max_clip_duration_sec INTEGER NOT NULL DEFAULT 10,
      result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS source_language VARCHAR(80) DEFAULT '';
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS max_clip_duration_sec INTEGER NOT NULL DEFAULT 10;
    CREATE INDEX IF NOT EXISTS idx_projects_user_id ON projects(user_id);

    CREATE TABLE IF NOT EXISTS characters (
      id SERIAL PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      slot_number INTEGER NOT NULL DEFAULT 1,
      source_look TEXT NOT NULL DEFAULT '',
      name VARCHAR(120) NOT NULL,
      role VARCHAR(160) NOT NULL DEFAULT '',
      age_build VARCHAR(200) NOT NULL DEFAULT '',
      category VARCHAR(60) NOT NULL DEFAULT 'auto',
      identity_prompt TEXT NOT NULL DEFAULT '',
      voice_profile_en TEXT NOT NULL DEFAULT '',
      outfits JSONB NOT NULL DEFAULT '[]'::jsonb,
      active_outfit_id VARCHAR(80) NOT NULL DEFAULT 'outfit_1',
      reference_image_url TEXT,
      validated BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_characters_project_id ON characters(project_id);

    CREATE TABLE IF NOT EXISTS clips (
      id SERIAL PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      clip_index INTEGER NOT NULL DEFAULT 1,
      title VARCHAR(200) NOT NULL DEFAULT '',
      duration_sec REAL NOT NULL DEFAULT 0,
      analysis_status VARCHAR(40) NOT NULL DEFAULT 'queued',
      analysis_progress INTEGER NOT NULL DEFAULT 0,
      analysis_step TEXT NOT NULL DEFAULT '',
      analysis_error TEXT,
      detected_new_character_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      raw_analysis JSONB NOT NULL DEFAULT '{}'::jsonb,
      scenes JSONB NOT NULL DEFAULT '[]'::jsonb,
      used_key_index INTEGER,
      failover_occurred BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_clips_project_id ON clips(project_id);
  `);

  const adminEmail = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const adminPassword = (process.env.ADMIN_PASSWORD || "").trim();
  if (!adminEmail || !adminPassword) return;

  const existing = await pool.query("SELECT id, role, status FROM users WHERE email = $1", [adminEmail]);
  if (existing.rows.length > 0) {
    const row = existing.rows[0];
    if (row.role !== "admin" || row.status !== "approved") {
      await pool.query("UPDATE users SET role = 'admin', status = 'approved' WHERE id = $1", [row.id]);
    }
    return;
  }
  const hash = await bcrypt.hash(adminPassword, 10);
  await pool.query(
    "INSERT INTO users (name, email, password_hash, role, status) VALUES ($1, $2, $3, 'admin', 'approved')",
    ["Administrateur", adminEmail, hash]
  );
  console.log(`[FruitStudio v5.2] Admin seedé : ${adminEmail}`);
}

function requireDb(_req, res, next) {
  if (!pool) return res.status(503).json({ detail: "Base de données PostgreSQL non configurée (DATABASE_URL manquant)." });
  return next();
}

// ─── Security & Auth Helpers ─────────────────────────────────────────────────

function safeTimingEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(headerStr) {
  const out = {};
  if (!headerStr) return out;
  for (const part of headerStr.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function extractToken(req) {
  const authHeader = req.headers.authorization || "";
  if (authHeader.toLowerCase().startsWith("bearer ")) return authHeader.slice(7).trim();
  return parseCookies(req.headers.cookie || "")[SESSION_COOKIE] || null;
}

async function requireAuth(req, res, next) {
  if (!pool) return res.status(503).json({ detail: "DATABASE_URL non configuré." });
  const token = extractToken(req);
  if (!token) return res.status(401).json({ detail: "Connexion requise." });
  let userId;
  try {
    userId = Number(jwt.verify(token, JWT_SECRET).sub);
  } catch {
    return res.status(401).json({ detail: "Session expirée. Reconnecte-toi." });
  }
  try {
    const { rows } = await pool.query(
      "SELECT id, name, email, role, status, expires_at, created_at FROM users WHERE id = $1",
      [userId]
    );
    if (!rows.length) return res.status(401).json({ detail: "Compte introuvable." });
    const user = rows[0];
    if (user.status === "pending") return res.status(403).json({ detail: "Compte en attente de validation par l'administrateur." });
    if (user.status === "blocked") return res.status(403).json({ detail: "Ton compte a été bloqué." });
    if (user.role !== "admin" && user.expires_at && new Date(user.expires_at).getTime() < Date.now()) {
      return res.status(403).json({ detail: "Ton accès a expiré (J-30). Contacte l'administrateur pour prolonger." });
    }
    req.user = user;
    return next();
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== "admin") return res.status(403).json({ detail: "Accès réservé à l'administrateur." });
  return next();
}

function scrubSecrets(msg, secrets) {
  let out = String(msg || "");
  for (const s of secrets) if (s) out = out.replaceAll(s, "[REDACTED]");
  return out;
}

function isQuotaError(err) {
  const txt = String(err?.message || err || "").toLowerCase();
  return ["429", "resource_exhausted", "quota", "rate limit", "too many requests"].some((k) => txt.includes(k));
}

function isTransientServerError(err) {
  const txt = String(err?.message || err || "").toLowerCase();
  return ["503", "unavailable", "overloaded", "high demand", "temporarily unavailable", "service unavailable"].some((k) => txt.includes(k));
}

function parseBoolFlag(val, fallback = false) {
  if (val === undefined || val === null || val === "") return Boolean(fallback);
  if (typeof val === "boolean") return val;
  const s = String(val).trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(s)) return true;
  if (["false", "0", "no", "off"].includes(s)) return false;
  return Boolean(fallback);
}

function parseGeminiPool(req) {
  const poolHeader = req.headers["x-gemini-api-keys"];
  const keys = [];
  if (typeof poolHeader === "string" && poolHeader.trim()) {
    try {
      const parsed = JSON.parse(poolHeader);
      if (Array.isArray(parsed)) {
        parsed.forEach((entry, i) => {
          if (typeof entry === "string" && entry.trim()) keys.push({ index: i + 1, key: entry.trim() });
          else if (entry && typeof entry === "object" && String(entry.key || "").trim()) {
            keys.push({ index: Number(entry.index || i + 1), key: String(entry.key).trim() });
          }
        });
      }
    } catch {
      console.warn("[FruitStudio] En-tête X-Gemini-Api-Keys invalide ignoré.");
    }
  }
  if (!keys.length) {
    const fallback = String(req.headers["x-gemini-api-key"] || req.body?.api_key || process.env.GEMINI_API_KEY || "").trim();
    if (fallback) keys.push({ index: 1, key: fallback });
  }
  return keys;
}

function extractJsonText(rawText) {
  const text = String(rawText || "").trim();
  const m = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return m ? m[1].trim() : text;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveMetaKey(req) {
  return String(
    req.headers["x-meta-api-key"] ||
      req.body?.api_key ||
      process.env.MODEL_API_KEY ||
      process.env.META_API_KEY ||
      ""
  ).trim();
}

async function getOwnedProject(projectId, userId) {
  const { rows } = await pool.query("SELECT * FROM projects WHERE id = $1 AND user_id = $2", [projectId, userId]);
  return rows[0] || null;
}

async function getProjectCharactersMap(projectId) {
  const { rows } = await pool.query("SELECT * FROM characters WHERE project_id = $1 ORDER BY slot_number ASC, id ASC", [projectId]);
  const map = new Map();
  rows.forEach((c) => map.set(c.id, c));
  return { list: rows, map };
}

// ─── Background Gemini Clip Analysis Job ─────────────────────────────────────

async function runClipAnalysisJob({ clipId, project, filePath, mimeType, keyPool, customUniverse, swaps, clipIndex, rephraseEnabled }) {
  const allSecrets = keyPool.map((k) => k.key);
  const updateClip = async (fields) => {
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(fields)) {
      const isJson = k === "detected_new_character_ids" || k === "raw_analysis" || k === "scenes";
      vals.push(isJson ? JSON.stringify(v) : v);
      sets.push(`${k} = $${vals.length}${isJson ? "::jsonb" : ""}`);
    }
    sets.push("updated_at = NOW()");
    vals.push(clipId);
    await pool.query(`UPDATE clips SET ${sets.join(", ")} WHERE id = $${vals.length}`, vals);
  };

  try {
    await updateClip({ analysis_status: "processing", analysis_progress: 10, analysis_step: "Lecture du casting verrouillé..." });
    const { list: existingChars } = await getProjectCharactersMap(project.id);
    const improveDialogue = rephraseEnabled !== undefined ? Boolean(rephraseEnabled) : Boolean(project.rephrase_enabled);
    const userPrompt = buildClipAnalysisPrompt({ project, existingCharacters: existingChars, clipIndex, customUniverse, swaps, rephraseEnabled: improveDialogue });

    let lastErr = "";
    for (let i = 0; i < keyPool.length; i++) {
      const { index: keyIndex, key: apiKey } = keyPool[i];
      const ai = new GoogleGenAI({ apiKey });
      let uploadedFile = null;

      try {
        await updateClip({ analysis_progress: 25, analysis_step: `Upload vidéo vers Gemini (Clé ${keyIndex})...` });
        uploadedFile = await ai.files.upload({ file: filePath, config: { mimeType: mimeType || "video/mp4" } });

        const deadline = Date.now() + FILE_POLL_TIMEOUT_MS;
        while (uploadedFile.state && uploadedFile.state !== "ACTIVE") {
          if (uploadedFile.state === "FAILED") throw new Error("Gemini n'a pas pu traiter ce MP4 (FAILED).");
          if (Date.now() > deadline) throw new Error("Délai dépassé pendant le traitement Gemini.");
          await updateClip({ analysis_progress: 40, analysis_step: `Traitement vidéo Gemini (Clé ${keyIndex})...` });
          await sleep(FILE_POLL_INTERVAL_MS);
          uploadedFile = await ai.files.get({ name: uploadedFile.name });
        }

        const modeLabel = improveDialogue ? "dialogue amélioré" : "dialogue verbatim";
        await updateClip({ analysis_progress: 65, analysis_step: `Analyse casting & ${modeLabel} (Clé ${keyIndex})...` });
        const retryDelaysMs = [4000, 8000];
        let response = null;
        for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
          try {
            response = await ai.models.generateContent({
              model: GEMINI_MODEL,
              contents: [
                {
                  role: "user",
                  parts: [
                    { fileData: { fileUri: uploadedFile.uri, mimeType: uploadedFile.mimeType || "video/mp4" } },
                    { text: userPrompt },
                  ],
                },
              ],
              config: {
                systemInstruction: SYSTEM_PROMPT_V5_CLIP,
                responseMimeType: "application/json",
                responseSchema: CLIP_ANALYSIS_SCHEMA,
                temperature: improveDialogue ? 0.35 : 0.15,
              },
            });
            break;
          } catch (genErr) {
            if (isTransientServerError(genErr) && attempt < retryDelaysMs.length) {
              const delayMs = retryDelaysMs[attempt];
              await updateClip({
                analysis_step: `Serveur Gemini saturé (503) — nouvelle tentative ${attempt + 2}/3...`,
              });
              await sleep(delayMs);
              continue;
            }
            throw genErr;
          }
        }

        const rawJson = extractJsonText(response.text || "");
        if (!rawJson) throw new Error("Réponse vide de Gemini.");
        const parsed = JSON.parse(rawJson);

        // 1. Insert any NEW unvalidated characters (with normalized temp_id + orphan-speaker recovery)
        const existingIdSet = new Set(existingChars.map((c) => Number(c.id)));
        const nextSlotRes = await pool.query("SELECT COALESCE(MAX(slot_number), 0) AS mx FROM characters WHERE project_id = $1", [project.id]);
        let nextSlot = Number(nextSlotRes.rows[0]?.mx || 0) + 1;
        const tempToCharId = {};
        const normTempToCharId = {};
        const newCharIds = [];
        const declaredNewChars = Array.isArray(parsed.new_characters) ? [...parsed.new_characters] : [];

        // Safety net: scan raw_scenes for ANY referenced `new:<id>` or unknown speaker ref missing from `new_characters`
        const declaredNormIds = new Set(
          declaredNewChars.map((nc) => String(nc?.temp_id || "").trim().toLowerCase()).filter(Boolean)
        );
        const orphanRefs = new Map();
        const checkRef = (rawRef, hintLabel) => {
          const r = String(rawRef || "").trim();
          if (!r) return;
          if (r.startsWith("existing:")) {
            const eid = Number(r.slice("existing:".length));
            if (!Number.isNaN(eid) && existingIdSet.has(eid)) return;
            const key = `orphan_${r.toLowerCase().replace(/[^a-z0-9_]+/g, "_")}`;
            if (!orphanRefs.has(key)) orphanRefs.set(key, { temp_id: r, label: hintLabel || r });
            return;
          }
          if (r.startsWith("new:")) {
            const rawTid = r.slice("new:".length).trim();
            const normTid = rawTid.toLowerCase();
            if (!declaredNormIds.has(normTid) && !orphanRefs.has(normTid)) {
              orphanRefs.set(normTid, { temp_id: rawTid || `auto_${orphanRefs.size + 1}`, label: hintLabel || rawTid || "Nouveau personnage" });
            }
            return;
          }
          const asNum = Number(r);
          if (!Number.isNaN(asNum) && existingIdSet.has(asNum)) return;
          // Non-numeric raw label (e.g. "bijoutier", "jeweler", "Le vendeur")
          const matchedExistingByName = existingChars.find(
            (c) => String(c.name || "").trim().toLowerCase() === r.toLowerCase()
          );
          if (matchedExistingByName) return;
          const normTid = r.toLowerCase();
          if (!declaredNormIds.has(normTid) && !orphanRefs.has(normTid)) {
            orphanRefs.set(normTid, { temp_id: r, label: hintLabel || r });
          }
        };

        for (const sc of Array.isArray(parsed.raw_scenes) ? parsed.raw_scenes : []) {
          for (const ref of sc.present_character_refs || []) checkRef(ref, sc.speakers_fr);
          for (const turn of sc.speaker_turns || []) checkRef(turn.speaker_ref, turn.speaker_ref);
        }

        for (const [, orphan] of orphanRefs.entries()) {
          const cleanLabel = String(orphan.label || orphan.temp_id || "Nouveau personnage").replace(/^new:/i, "").trim();
          const prettyName = cleanLabel ? cleanLabel.charAt(0).toUpperCase() + cleanLabel.slice(1, 40) : `Personnage ${nextSlot}`;
          declaredNewChars.push({
            temp_id: orphan.temp_id,
            source_look: `Auto-détecté depuis les scènes/dialogues (${cleanLabel}) — vérifie son apparence exacte.`,
            name: prettyName,
            role: "Nouveau personnage détecté",
            age_build: "",
            category: "auto",
            identity_prompt: "",
            voice_profile_en: "",
            first_outfit_label: "Tenue 1",
            first_outfit_description: "",
          });
          declaredNormIds.add(String(orphan.temp_id).trim().toLowerCase());
        }

        for (let idxNc = 0; idxNc < declaredNewChars.length; idxNc++) {
          const nc = declaredNewChars[idxNc] || {};
          const rawTempId = String(nc.temp_id || `auto_new_${idxNc + 1}`).trim();
          const outfits = [
            {
              outfit_id: "outfit_1",
              label: nc.first_outfit_label || "Tenue 1",
              description: nc.first_outfit_description || "",
              reference_image_url: null,
              validated: false,
            },
          ];
          const ins = await pool.query(
            `INSERT INTO characters
              (project_id, slot_number, source_look, name, role, age_build, category, identity_prompt, voice_profile_en, outfits, active_outfit_id, validated)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,'outfit_1',FALSE)
             RETURNING id`,
            [
              project.id,
              nextSlot++,
              nc.source_look || "",
              (nc.name || "Personnage").slice(0, 120),
              (nc.role || "").slice(0, 160),
              (nc.age_build || "").slice(0, 200),
              (nc.category || "auto").slice(0, 60),
              nc.identity_prompt || "",
              nc.voice_profile_en || "",
              JSON.stringify(outfits),
            ]
          );
          const createdId = ins.rows[0].id;
          tempToCharId[rawTempId] = createdId;
          normTempToCharId[rawTempId.toLowerCase()] = createdId;
          if (!newCharIds.includes(createdId)) newCharIds.push(createdId);
        }

        // Normalize raw_scenes refs so recovered orphan refs always resolve cleanly to `new:<temp_id>`
        if (Array.isArray(parsed.raw_scenes) && orphanRefs.size > 0) {
          const normalizeRef = (ref) => {
            const r = String(ref || "").trim();
            if (!r || r.startsWith("existing:") || r.startsWith("new:")) return r;
            const norm = r.toLowerCase();
            if (normTempToCharId[norm]) return `new:${r}`;
            const exByName = existingChars.find((c) => String(c.name || "").trim().toLowerCase() === norm);
            if (exByName) return `existing:${exByName.id}`;
            return r;
          };
          parsed.raw_scenes = parsed.raw_scenes.map((sc) => ({
            ...sc,
            present_character_refs: (sc.present_character_refs || []).map(normalizeRef),
            speaker_turns: (sc.speaker_turns || []).map((t) => ({ ...t, speaker_ref: normalizeRef(t.speaker_ref) })),
          }));
        }

        // 2. Apply evolutionary OUTFIT CHANGES to existing characters (same id/name/identity!)
        for (const oc of parsed.outfit_changes || []) {
          const exRes = await pool.query("SELECT id, outfits FROM characters WHERE id = $1 AND project_id = $2", [
            Number(oc.existing_character_id),
            project.id,
          ]);
          if (!exRes.rows.length) continue;
          const charRow = exRes.rows[0];
          const outfits = Array.isArray(charRow.outfits) ? [...charRow.outfits] : [];
          const newOutfitId = `outfit_${outfits.length + 1}`;
          outfits.push({
            outfit_id: newOutfitId,
            label: oc.label || `Tenue ${outfits.length + 1}`,
            description: oc.description || "",
            reference_image_url: null,
            validated: false,
            reason_fr: oc.reason_fr || "",
          });
          await pool.query(
            "UPDATE characters SET outfits = $1::jsonb, active_outfit_id = $2, updated_at = NOW() WHERE id = $3",
            [JSON.stringify(outfits), newOutfitId, charRow.id]
          );
        }

        parsed._temp_to_char_id = tempToCharId;

        if (parsed.detected_source_language) {
          await pool.query("UPDATE projects SET source_language = $1, updated_at = NOW() WHERE id = $2", [
            String(parsed.detected_source_language).slice(0, 80),
            project.id,
          ]);
        }

        // 3. Determine whether to pause for Casting validation or auto-finalize
        if (newCharIds.length > 0) {
          await updateClip({
            title: (parsed.clip_title_fr || `Clip ${clipIndex}`).slice(0, 200),
            duration_sec: Number(parsed.duration_sec || 0),
            analysis_status: "awaiting_cast_validation",
            analysis_progress: 100,
            analysis_step: `${newCharIds.length} nouveau(x) personnage(s) détecté(s) à valider avant génération des scènes${orphanRefs.size > 0 ? ` (${orphanRefs.size} récupéré(s) auto)` : ""}.`,
            detected_new_character_ids: newCharIds,
            raw_analysis: parsed,
            used_key_index: keyIndex,
            failover_occurred: i > 0,
          });
        } else {
          const { map: charMap } = await getProjectCharactersMap(project.id);
          const scenes = compileFinalScenes({
            rawAnalysis: parsed,
            charactersById: charMap,
            platformFormat: project.platform_format,
            outputLanguage: project.output_language,
            maxDurationSec: project.max_clip_duration_sec || 10,
          });
          await updateClip({
            title: (parsed.clip_title_fr || `Clip ${clipIndex}`).slice(0, 200),
            duration_sec: Number(parsed.duration_sec || 0),
            analysis_status: "done",
            analysis_progress: 100,
            analysis_step: "Scènes verrouillées sur le casting existant !",
            detected_new_character_ids: [],
            raw_analysis: parsed,
            scenes,
            used_key_index: keyIndex,
            failover_occurred: i > 0,
          });
        }
        return;
      } catch (err) {
        const safeErr = scrubSecrets(err?.message || String(err), allSecrets);
        lastErr = safeErr;
        if (isQuotaError(err) && i + 1 < keyPool.length) {
          await updateClip({ analysis_step: `Quota atteint sur Clé ${keyIndex} → bascule auto...` });
          continue;
        }
        throw new Error(safeErr);
      } finally {
        if (uploadedFile?.name) {
          await ai.files.delete({ name: uploadedFile.name }).catch(() => {});
        }
      }
    }
    throw new Error(`Toutes les clés Gemini actives ont atteint leur quota : ${lastErr}`);
  } catch (err) {
    const safeMsg = scrubSecrets(err?.message || String(err), allSecrets);
    console.error(`[FruitStudio v5.2] Erreur clip #${clipId} :`, safeMsg);
    await updateClip({
      analysis_status: "error",
      analysis_progress: 0,
      analysis_step: "Échec de l'analyse",
      analysis_error: safeMsg,
    }).catch(() => {});
  } finally {
    await fsp.unlink(filePath).catch(() => {});
  }
}

// ─── Express App & Routes ────────────────────────────────────────────────────

const app = express();
app.use(express.json({ limit: "25mb" }));

const upload = multer({
  dest: path.join(os.tmpdir(), "fruitstudio_uploads"),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "index.html")));

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "FruitStudio IA",
    version: "5.0.0",
    db_configured: Boolean(pool),
    auto_ping_enabled: Boolean((process.env.RENDER_EXTERNAL_URL || "").trim()),
    admin_code_configured: Boolean(ADMIN_ACCESS_CODE),
    gemini_model: GEMINI_MODEL,
    max_upload_mb: MAX_UPLOAD_MB,
    byok_supported: true,
    meta_image_supported: true,
    supported_formats: {
      tiktok_9_16: PLATFORM_FORMATS.tiktok_9_16.meta_size,
      youtube_16_9: PLATFORM_FORMATS.youtube_16_9.meta_size,
    },
  });
});

// ─── Auth Routes ─────────────────────────────────────────────────────────────

app.post("/api/auth/register", requireDb, async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim();
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    if (name.length < 2) return res.status(400).json({ detail: "Nom trop court." });
    if (!email.includes("@")) return res.status(400).json({ detail: "Email invalide." });
    if (password.length < 6) return res.status(400).json({ detail: "Mot de passe : 6 caractères min." });

    const existing = await pool.query("SELECT id FROM users WHERE email = $1", [email]);
    if (existing.rows.length) return res.status(409).json({ detail: "Cet email est déjà enregistré." });

    const hash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      "INSERT INTO users (name, email, password_hash, role, status) VALUES ($1,$2,$3,'user','pending') RETURNING id, name, email, role, status, expires_at, created_at",
      [name, email, hash]
    );
    return res.json({ message: "Compte créé ! En attente de validation par l'administrateur.", user: rows[0] });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.post("/api/auth/login", requireDb, async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    const { rows } = await pool.query("SELECT * FROM users WHERE email = $1", [email]);
    if (!rows.length || !(await bcrypt.compare(password, rows[0].password_hash))) {
      return res.status(401).json({ detail: "Email ou mot de passe incorrect." });
    }
    const user = rows[0];
    if (user.status === "pending") return res.status(403).json({ detail: "Ton compte est en attente de validation par l'administrateur." });
    if (user.status === "blocked") return res.status(403).json({ detail: "Ton compte a été bloqué." });
    if (user.role !== "admin" && user.expires_at && new Date(user.expires_at).getTime() < Date.now()) {
      return res.status(403).json({ detail: "Ton accès a expiré (J-30). Contacte l'administrateur." });
    }

    const token = jwt.sign({ sub: String(user.id), role: user.role }, JWT_SECRET, { expiresIn: SESSION_TTL_SEC });
    const isHttps = req.secure || req.headers["x-forwarded-proto"] === "https";
    res.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}${isHttps ? "; Secure" : ""}`
    );
    const { password_hash: _p, ...safeUser } = user;
    return res.json({ user: safeUser, token });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.post("/api/auth/logout", (_req, res) => {
  res.setHeader("Set-Cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  return res.json({ ok: true });
});

app.get("/api/auth/me", requireAuth, (req, res) => res.json({ user: req.user }));

// ─── Admin Routes (with ADMIN_ACCESS_CODE + J-30 expiry) ──────────────────────

app.post("/api/admin/verify-code", requireAuth, requireAdmin, (req, res) => {
  if (!ADMIN_ACCESS_CODE) return res.json({ ok: true, required: false });
  const code = String(req.body?.code || "");
  if (!safeTimingEqual(code, ADMIN_ACCESS_CODE)) {
    return res.status(403).json({ detail: "Code d'accès administrateur invalide." });
  }
  return res.json({ ok: true, required: true });
});

app.get("/api/admin/users", requireAuth, requireAdmin, async (req, res) => {
  try {
    const status = String(req.query.status || "").trim();
    const { rows } = ["pending", "approved", "blocked"].includes(status)
      ? await pool.query("SELECT id, name, email, role, status, expires_at, created_at FROM users WHERE status = $1 ORDER BY created_at DESC", [status])
      : await pool.query("SELECT id, name, email, role, status, expires_at, created_at FROM users ORDER BY created_at DESC");
    return res.json({ users: rows });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.post("/api/admin/users/:id/status", requireAuth, requireAdmin, async (req, res) => {
  try {
    const userId = Number(req.params.id);
    const status = String(req.body?.status || "").trim();
    if (!["pending", "approved", "blocked"].includes(status)) return res.status(400).json({ detail: "Statut invalide." });
    if (userId === req.user.id && status !== "approved") return res.status(400).json({ detail: "Impossible de bloquer ton propre compte admin." });

    const { rows } =
      status === "approved"
        ? await pool.query(
            `UPDATE users
             SET status = 'approved',
                 expires_at = CASE WHEN role = 'admin' THEN NULL WHEN expires_at IS NULL OR expires_at < NOW() THEN NOW() + INTERVAL '30 days' ELSE expires_at END
             WHERE id = $1
             RETURNING id, name, email, role, status, expires_at, created_at`,
            [userId]
          )
        : await pool.query(
            "UPDATE users SET status = $1 WHERE id = $2 RETURNING id, name, email, role, status, expires_at, created_at",
            [status, userId]
          );
    if (!rows.length) return res.status(404).json({ detail: "Utilisateur introuvable." });
    return res.json({ user: rows[0] });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.post("/api/admin/users/:id/extend", requireAuth, requireAdmin, async (req, res) => {
  try {
    const userId = Number(req.params.id);
    const days = Number(req.body?.days || 30);
    if (![7, 30, 90].includes(days)) return res.status(400).json({ detail: "Durée invalide (7, 30 ou 90 jours)." });
    const { rows } = await pool.query(
      `UPDATE users
       SET expires_at = GREATEST(COALESCE(expires_at, NOW()), NOW()) + ($1 || ' days')::interval,
           status = CASE WHEN status = 'pending' THEN 'approved' ELSE status END
       WHERE id = $2
       RETURNING id, name, email, role, status, expires_at, created_at`,
      [String(days), userId]
    );
    if (!rows.length) return res.status(404).json({ detail: "Utilisateur introuvable." });
    return res.json({ user: rows[0] });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.delete("/api/admin/users/:id", requireAuth, requireAdmin, async (req, res) => {
  try {
    const userId = Number(req.params.id);
    if (userId === req.user.id) return res.status(400).json({ detail: "Impossible de supprimer ton propre compte admin." });
    const { rows } = await pool.query("DELETE FROM users WHERE id = $1 RETURNING id", [userId]);
    if (!rows.length) return res.status(404).json({ detail: "Utilisateur introuvable." });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

// ─── Projects CRUD (1 Projet = 1 Casting Verrouillé) ─────────────────────────

app.get("/api/projects", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.*,
              (SELECT COUNT(*)::int FROM characters c WHERE c.project_id = p.id) AS character_count,
              (SELECT COUNT(*)::int FROM clips cl WHERE cl.project_id = p.id) AS clip_count
       FROM projects p
       WHERE p.user_id = $1
       ORDER BY p.updated_at DESC`,
      [req.user.id]
    );
    return res.json({ projects: rows });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.post("/api/projects", requireAuth, async (req, res) => {
  try {
    const title = String(req.body?.title || "Nouveau projet").trim().slice(0, 200);
    const fmt = resolvePlatformFormat(req.body?.platform_format).key;
    const universes = Array.isArray(req.body?.character_universes) ? req.body.character_universes : ["auto"];
    const outLang = String(req.body?.output_language || "Français").trim();
    const maxDur = normalizeMaxClipDuration(req.body?.max_clip_duration_sec);
    const rephraseEnabled = parseBoolFlag(req.body?.rephrase_enabled, false);
    const { rows } = await pool.query(
      `INSERT INTO projects (user_id, title, platform_format, character_universes, output_language, rephrase_enabled, max_clip_duration_sec)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7)
       RETURNING *`,
      [req.user.id, title, fmt, JSON.stringify(universes), outLang, rephraseEnabled, maxDur]
    );
    return res.json({ project: rows[0], characters: [], clips: [] });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.get("/api/projects/:id", requireAuth, async (req, res) => {
  try {
    const project = await getOwnedProject(Number(req.params.id), req.user.id);
    if (!project) return res.status(404).json({ detail: "Projet introuvable." });
    const { list: characters } = await getProjectCharactersMap(project.id);
    const { rows: clips } = await pool.query("SELECT * FROM clips WHERE project_id = $1 ORDER BY clip_index ASC, id ASC", [project.id]);
    return res.json({ project, characters, clips });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.put("/api/projects/:id", requireAuth, async (req, res) => {
  try {
    const projectId = Number(req.params.id);
    const sets = [];
    const vals = [];
    const add = (col, val, isJson = false) => {
      vals.push(isJson ? JSON.stringify(val) : val);
      sets.push(`${col} = $${vals.length}${isJson ? "::jsonb" : ""}`);
    };
    if (req.body?.title !== undefined) add("title", String(req.body.title).trim().slice(0, 200));
    if (req.body?.platform_format !== undefined) add("platform_format", resolvePlatformFormat(req.body.platform_format).key);
    if (req.body?.character_universes !== undefined) add("character_universes", req.body.character_universes, true);
    if (req.body?.output_language !== undefined) add("output_language", String(req.body.output_language).trim());
    if (req.body?.max_clip_duration_sec !== undefined) add("max_clip_duration_sec", normalizeMaxClipDuration(req.body.max_clip_duration_sec));
    if (req.body?.rephrase_enabled !== undefined) add("rephrase_enabled", parseBoolFlag(req.body.rephrase_enabled, false));
    if (!sets.length) return res.status(400).json({ detail: "Aucun champ fourni." });
    sets.push("updated_at = NOW()");
    vals.push(projectId, req.user.id);
    const { rows } = await pool.query(
      `UPDATE projects SET ${sets.join(", ")} WHERE id = $${vals.length - 1} AND user_id = $${vals.length} RETURNING *`,
      vals
    );
    if (!rows.length) return res.status(404).json({ detail: "Projet introuvable." });
    return res.json({ project: rows[0] });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.delete("/api/projects/:id", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query("DELETE FROM projects WHERE id = $1 AND user_id = $2 RETURNING id", [
      Number(req.params.id),
      req.user.id,
    ]);
    if (!rows.length) return res.status(404).json({ detail: "Projet introuvable." });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

// ─── Characters & Evolutionary Outfits Routes ────────────────────────────────

app.put("/api/projects/:id/characters/:charId", requireAuth, async (req, res) => {
  try {
    const project = await getOwnedProject(Number(req.params.id), req.user.id);
    if (!project) return res.status(404).json({ detail: "Projet introuvable." });
    const sets = [];
    const vals = [];
    const add = (col, val, isJson = false) => {
      vals.push(isJson ? JSON.stringify(val) : val);
      sets.push(`${col} = $${vals.length}${isJson ? "::jsonb" : ""}`);
    };
    if (req.body?.name !== undefined) add("name", String(req.body.name).trim().slice(0, 120));
    if (req.body?.role !== undefined) add("role", String(req.body.role).trim().slice(0, 160));
    if (req.body?.age_build !== undefined) add("age_build", String(req.body.age_build).trim().slice(0, 200));
    if (req.body?.identity_prompt !== undefined) add("identity_prompt", String(req.body.identity_prompt));
    if (req.body?.voice_profile_en !== undefined) add("voice_profile_en", String(req.body.voice_profile_en));
    if (req.body?.outfits !== undefined) add("outfits", req.body.outfits, true);
    if (req.body?.active_outfit_id !== undefined) add("active_outfit_id", String(req.body.active_outfit_id));
    if (req.body?.reference_image_url !== undefined) add("reference_image_url", req.body.reference_image_url);
    if (!sets.length) return res.status(400).json({ detail: "Aucun champ fourni." });
    sets.push("updated_at = NOW()");
    vals.push(Number(req.params.charId), project.id);

    const { rows } = await pool.query(
      `UPDATE characters SET ${sets.join(", ")} WHERE id = $${vals.length - 1} AND project_id = $${vals.length} RETURNING *`,
      vals
    );
    if (!rows.length) return res.status(404).json({ detail: "Personnage introuvable." });
    return res.json({ character: rows[0] });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.post("/api/projects/:id/characters/:charId/validate", requireAuth, async (req, res) => {
  try {
    const project = await getOwnedProject(Number(req.params.id), req.user.id);
    if (!project) return res.status(404).json({ detail: "Projet introuvable." });

    const charRes = await pool.query("SELECT * FROM characters WHERE id = $1 AND project_id = $2", [
      Number(req.params.charId),
      project.id,
    ]);
    if (!charRes.rows.length) return res.status(404).json({ detail: "Personnage introuvable." });
    const charRow = charRes.rows[0];
    const activeId = String(req.body?.active_outfit_id || charRow.active_outfit_id || "outfit_1");
    const outfits = Array.isArray(charRow.outfits)
      ? charRow.outfits.map((o) => (o.outfit_id === activeId ? { ...o, validated: true } : o))
      : [];

    const { rows } = await pool.query(
      `UPDATE characters
       SET validated = TRUE,
           name = COALESCE($1, name),
           identity_prompt = COALESCE($2, identity_prompt),
           outfits = $3::jsonb,
           active_outfit_id = $4,
           updated_at = NOW()
       WHERE id = $5 AND project_id = $6
       RETURNING *`,
      [
        req.body?.name !== undefined ? String(req.body.name).trim().slice(0, 120) : null,
        req.body?.identity_prompt !== undefined ? String(req.body.identity_prompt) : null,
        JSON.stringify(outfits),
        activeId,
        charRow.id,
        project.id,
      ]
    );
    return res.json({ character: rows[0] });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.post("/api/projects/:id/characters/:charId/outfits", requireAuth, async (req, res) => {
  try {
    const project = await getOwnedProject(Number(req.params.id), req.user.id);
    if (!project) return res.status(404).json({ detail: "Projet introuvable." });
    const charRes = await pool.query("SELECT * FROM characters WHERE id = $1 AND project_id = $2", [
      Number(req.params.charId),
      project.id,
    ]);
    if (!charRes.rows.length) return res.status(404).json({ detail: "Personnage introuvable." });

    const charRow = charRes.rows[0];
    const outfits = Array.isArray(charRow.outfits) ? [...charRow.outfits] : [];
    const outfitId = `outfit_${outfits.length + 1}`;
    const newOutfit = {
      outfit_id: outfitId,
      label: String(req.body?.label || `Tenue ${outfits.length + 1}`).trim(),
      description: String(req.body?.description || "").trim(),
      reference_image_url: req.body?.reference_image_url || null,
      validated: Boolean(req.body?.validated),
    };
    outfits.push(newOutfit);

    const { rows } = await pool.query(
      "UPDATE characters SET outfits = $1::jsonb, active_outfit_id = $2, updated_at = NOW() WHERE id = $3 RETURNING *",
      [JSON.stringify(outfits), outfitId, charRow.id]
    );
    return res.json({ character: rows[0], outfit: newOutfit });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

// ─── Clips Upload (202 Background Analysis + Polling + Reassign + Finalize) ──

app.post("/api/projects/:id/clips", requireAuth, upload.single("video"), async (req, res) => {
  const filePath = req.file?.path;
  const project = await getOwnedProject(Number(req.params.id), req.user.id);
  if (!project) {
    if (filePath && fs.existsSync(filePath)) await fsp.unlink(filePath).catch(() => {});
    return res.status(404).json({ detail: "Projet introuvable." });
  }
  const keyPool = parseGeminiPool(req);
  if (!keyPool.length) {
    if (filePath && fs.existsSync(filePath)) await fsp.unlink(filePath).catch(() => {});
    return res.status(400).json({ detail: "Ajoute et active au moins 1 clé Gemini dans le pool (3)." });
  }
  if (!filePath) return res.status(400).json({ detail: "Fichier MP4 manquant." });

  try {
    const idxRes = await pool.query("SELECT COALESCE(MAX(clip_index), 0) AS mx FROM clips WHERE project_id = $1", [project.id]);
    const clipIndex = Number(idxRes.rows[0]?.mx || 0) + 1;
    const title = String(req.body?.title || `Clip ${clipIndex}`).trim().slice(0, 200);

    const { rows } = await pool.query(
      `INSERT INTO clips (project_id, clip_index, title, analysis_status, analysis_progress, analysis_step)
       VALUES ($1,$2,$3,'queued',5,'En file d’attente...')
       RETURNING *`,
      [project.id, clipIndex, title]
    );
    const clip = rows[0];

    const rephraseEnabled = parseBoolFlag(req.body?.rephrase_enabled, Boolean(project.rephrase_enabled));

    // Kick off background analysis and return 202 immediately
    setImmediate(() => {
      runClipAnalysisJob({
        clipId: clip.id,
        project,
        filePath,
        mimeType: req.file?.mimetype || "video/mp4",
        keyPool,
        customUniverse: String(req.body?.custom_universe || ""),
        swaps: String(req.body?.character_swaps || ""),
        clipIndex,
        rephraseEnabled,
      });
    });

    return res.status(202).json({ clip_id: clip.id, clip, analysis_status: "queued" });
  } catch (err) {
    await fsp.unlink(filePath).catch(() => {});
    return res.status(500).json({ detail: err.message });
  }
});

app.get("/api/projects/:id/clips/:clipId/status", requireAuth, async (req, res) => {
  try {
    const project = await getOwnedProject(Number(req.params.id), req.user.id);
    if (!project) return res.status(404).json({ detail: "Projet introuvable." });
    const { rows } = await pool.query("SELECT * FROM clips WHERE id = $1 AND project_id = $2", [
      Number(req.params.clipId),
      project.id,
    ]);
    if (!rows.length) return res.status(404).json({ detail: "Clip introuvable." });
    const { list: characters } = await getProjectCharactersMap(project.id);
    return res.json({ clip: rows[0], characters });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.post("/api/projects/:id/clips/:clipId/reassign-character", requireAuth, async (req, res) => {
  try {
    const project = await getOwnedProject(Number(req.params.id), req.user.id);
    if (!project) return res.status(404).json({ detail: "Projet introuvable." });
    const clipRes = await pool.query("SELECT * FROM clips WHERE id = $1 AND project_id = $2", [
      Number(req.params.clipId),
      project.id,
    ]);
    if (!clipRes.rows.length) return res.status(404).json({ detail: "Clip introuvable." });

    const newCharId = Number(req.body?.new_character_id);
    const existingCharId = Number(req.body?.existing_character_id);
    if (!newCharId || !existingCharId || newCharId === existingCharId) {
      return res.status(400).json({ detail: "Identifiants de réassignation invalides." });
    }

    const clip = clipRes.rows[0];
    const raw = clip.raw_analysis || {};
    const tempMap = raw._temp_to_char_id || {};
    for (const [tempKey, mapped] of Object.entries(tempMap)) {
      if (Number(mapped) === newCharId) tempMap[tempKey] = existingCharId;
    }
    raw._temp_to_char_id = tempMap;
    if (Array.isArray(raw.raw_scenes)) {
      raw.raw_scenes = raw.raw_scenes.map((sc) => ({
        ...sc,
        present_character_refs: (sc.present_character_refs || []).map((r) =>
          r === `existing:${newCharId}` ? `existing:${existingCharId}` : r
        ),
        speaker_turns: (sc.speaker_turns || []).map((t) =>
          t.speaker_ref === `existing:${newCharId}` ? { ...t, speaker_ref: `existing:${existingCharId}` } : t
        ),
      }));
    }

    const remainingIds = (Array.isArray(clip.detected_new_character_ids) ? clip.detected_new_character_ids : []).filter(
      (id) => Number(id) !== newCharId
    );
    await pool.query("DELETE FROM characters WHERE id = $1 AND project_id = $2 AND validated = FALSE", [newCharId, project.id]);
    await pool.query(
      "UPDATE clips SET raw_analysis = $1::jsonb, detected_new_character_ids = $2::jsonb, updated_at = NOW() WHERE id = $3",
      [JSON.stringify(raw), JSON.stringify(remainingIds), clip.id]
    );
    const { list: characters } = await getProjectCharactersMap(project.id);
    const updatedClip = (await pool.query("SELECT * FROM clips WHERE id = $1", [clip.id])).rows[0];
    return res.json({ clip: updatedClip, characters });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.post("/api/projects/:id/clips/:clipId/finalize", requireAuth, async (req, res) => {
  try {
    const project = await getOwnedProject(Number(req.params.id), req.user.id);
    if (!project) return res.status(404).json({ detail: "Projet introuvable." });
    const clipRes = await pool.query("SELECT * FROM clips WHERE id = $1 AND project_id = $2", [
      Number(req.params.clipId),
      project.id,
    ]);
    if (!clipRes.rows.length) return res.status(404).json({ detail: "Clip introuvable." });

    const clip = clipRes.rows[0];
    const { map: charMap, list: characters } = await getProjectCharactersMap(project.id);
    const pendingIds = (Array.isArray(clip.detected_new_character_ids) ? clip.detected_new_character_ids : []).filter((id) => {
      const c = charMap.get(Number(id));
      return c && !c.validated;
    });
    if (pendingIds.length > 0 && !req.body?.force) {
      return res.status(409).json({
        detail: `Valide d'abord les ${pendingIds.length} nouveau(x) personnage(s) avant de générer les scènes.`,
        pending_character_ids: pendingIds,
      });
    }

    const scenes = compileFinalScenes({
      rawAnalysis: clip.raw_analysis || {},
      charactersById: charMap,
      platformFormat: project.platform_format,
      outputLanguage: project.output_language,
      maxDurationSec: project.max_clip_duration_sec || 10,
    });

    const { rows } = await pool.query(
      `UPDATE clips
       SET scenes = $1::jsonb,
           analysis_status = 'done',
           analysis_progress = 100,
           analysis_step = 'Scènes verrouillées et prêtes !',
           detected_new_character_ids = '[]'::jsonb,
           updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [JSON.stringify(scenes), clip.id]
    );
    return res.json({ clip: rows[0], characters });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.put("/api/projects/:id/clips/:clipId/scenes", requireAuth, async (req, res) => {
  try {
    const project = await getOwnedProject(Number(req.params.id), req.user.id);
    if (!project) return res.status(404).json({ detail: "Projet introuvable." });
    if (!Array.isArray(req.body?.scenes)) return res.status(400).json({ detail: "Tableau scenes requis." });
    const { rows } = await pool.query(
      "UPDATE clips SET scenes = $1::jsonb, updated_at = NOW() WHERE id = $2 AND project_id = $3 RETURNING *",
      [JSON.stringify(req.body.scenes), Number(req.params.clipId), project.id]
    );
    if (!rows.length) return res.status(404).json({ detail: "Clip introuvable." });
    return res.json({ clip: rows[0] });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

app.delete("/api/projects/:id/clips/:clipId", requireAuth, async (req, res) => {
  try {
    const project = await getOwnedProject(Number(req.params.id), req.user.id);
    if (!project) return res.status(404).json({ detail: "Projet introuvable." });
    const clipId = Number(req.params.clipId);
    const { rows } = await pool.query(
      "DELETE FROM clips WHERE id = $1 AND project_id = $2 RETURNING id, detected_new_character_ids",
      [clipId, project.id]
    );
    if (!rows.length) return res.status(404).json({ detail: "Clip introuvable." });

    // Clean up any unvalidated characters that were ONLY introduced by the deleted clip
    const pendingIds = Array.isArray(rows[0].detected_new_character_ids)
      ? rows[0].detected_new_character_ids.map(Number).filter((n) => !Number.isNaN(n) && n > 0)
      : [];
    if (pendingIds.length > 0) {
      const otherClipsRes = await pool.query(
        "SELECT detected_new_character_ids FROM clips WHERE project_id = $1",
        [project.id]
      );
      const stillReferenced = new Set();
      for (const oc of otherClipsRes.rows) {
        if (Array.isArray(oc.detected_new_character_ids)) {
          oc.detected_new_character_ids.forEach((cid) => stillReferenced.add(Number(cid)));
        }
      }
      const orphanCharIds = pendingIds.filter((cid) => !stillReferenced.has(cid));
      if (orphanCharIds.length > 0) {
        await pool.query(
          "DELETE FROM characters WHERE project_id = $1 AND validated = FALSE AND id = ANY($2::int[])",
          [project.id, orphanCharIds]
        );
      }
    }

    const { list: characters } = await getProjectCharactersMap(project.id);
    return res.json({ ok: true, deleted_clip_id: clipId, characters });
  } catch (err) {
    return res.status(500).json({ detail: err.message });
  }
});

// ─── Meta Muse Image 2.0 (with Reference Image Passing + Graceful Fallback) ──

app.post("/api/generate-image", requireAuth, async (req, res) => {
  const metaKey = resolveMetaKey(req);
  if (!metaKey) {
    return res.status(400).json({
      detail: "Aucune clé API Meta détectée (ajoute-la dans « Clé Meta » ou configure MODEL_API_KEY sur Render).",
    });
  }
  const prompt = String(req.body?.prompt || "").trim();
  if (prompt.length < 5) return res.status(400).json({ detail: "Prompt image invalide." });

  const fmt = resolvePlatformFormat(req.body?.platform_format);
  const refImages = Array.isArray(req.body?.reference_images)
    ? req.body.reference_images.filter((x) => typeof x === "string" && x.trim().length > 10)
    : [];

  const callMetaJson = async (endpoint, bodyObj) => {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${metaKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(bodyObj),
    });
    if (!resp.ok) {
      const txt = scrubSecrets((await resp.text()).slice(0, 350), [metaKey]);
      throw new Error(`HTTP ${resp.status}: ${txt}`);
    }
    return resp.json();
  };

  try {
    let data = null;
    let usedRefEdit = false;

    if (refImages.length > 0) {
      try {
        const editPrompt = `Strictly preserve the exact face, age, build, skin/species, and hair from the reference image(s). ${prompt}`;
        data = await callMetaJson(META_EDITS_ENDPOINT, {
          model: META_IMAGE_MODEL,
          prompt: editPrompt,
          image: refImages.length === 1 ? refImages[0] : refImages,
          size: fmt.meta_size,
          n: 1,
          response_format: "b64_json",
        });
        usedRefEdit = true;
      } catch (editErr) {
        console.warn("[FruitStudio v5.2] /edits indisponible, repli vers /generations :", scrubSecrets(editErr.message, [metaKey]));
      }
    }

    if (!data) {
      data = await callMetaJson(META_GENERATIONS_ENDPOINT, {
        model: META_IMAGE_MODEL,
        prompt,
        size: fmt.meta_size,
        n: 1,
        response_format: "b64_json",
      });
    }

    const first = (data?.data || [])[0];
    const dataUrl = first?.b64_json ? `data:image/png;base64,${first.b64_json}` : first?.url;
    if (!dataUrl) return res.status(502).json({ detail: "Aucune image retournée par Meta Muse." });

    return res.json({
      model: META_IMAGE_MODEL,
      platform_format: fmt.key,
      size: fmt.meta_size,
      image_data_url: dataUrl,
      image_url: first?.url || null,
      used_reference_edit: usedRefEdit,
    });
  } catch (err) {
    return res.status(502).json({ detail: `Erreur Meta Muse : ${scrubSecrets(err?.message || String(err), [metaKey])}` });
  }
});

// ─── Start Server + 5-Min Keep-Alive Auto-Ping ───────────────────────────────

initDbAndSeedAdmin().catch((err) => console.error("[FruitStudio v5.2] Erreur init DB :", err.message));

app.listen(PORT, "0.0.0.0", () => {
  console.log(`[FruitStudio IA v5.2] Serveur prêt sur le port ${PORT} (model=${GEMINI_MODEL})`);
  const renderUrl = (process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/$/, "");
  if (renderUrl) {
    setInterval(() => {
      fetch(`${renderUrl}/health`).catch(() => {});
    }, KEEP_ALIVE_MS);
  }
});
