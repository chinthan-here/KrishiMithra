import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import express, { NextFunction, Request, Response } from 'express';
import { GoogleGenAI, Type } from '@google/genai';

dotenv.config();

const PORT = 3000;
const MODEL_NAME = 'gemini-4-hydrogen';
const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_IMAGE_BYTES = 6 * 1024 * 1024; // 6 MB

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

// Lightweight per-IP sliding-window rate limiter for AI endpoints
const rateBuckets = new Map<string, number[]>();
function createRateLimiter(maxPerMinute: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${req.path}:${ip}`;
    const now = Date.now();
    const recent = (rateBuckets.get(key) || []).filter((ts) => now - ts < 60_000);
    if (recent.length >= maxPerMinute) {
      res.status(429).json({
        error: 'Too many requests in a short time. Please wait a moment and try again.',
      });
      return;
    }
    recent.push(now);
    rateBuckets.set(key, recent);
    next();
  };
}

const PLANT_SCAN_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    cropName: {
      type: Type.STRING,
      description: 'Identified crop or plant name, or "Unclear Plant" if not identifiable.',
    },
    likelyDiseaseName: {
      type: Type.STRING,
      description:
        'Likely plant disease or condition name, or "Appears Healthy" or "Photo Needs Better Clarity". Never claim 100% lab certainty.',
    },
    assessmentLevel: {
      type: Type.STRING,
      enum: ['likely', 'possible', 'healthy', 'unclear'],
      description: 'Honest qualitative assessment level (never invent percentage confidence scores).',
    },
    summary: {
      type: Type.STRING,
      description: 'Short, warm, farmer-friendly 2-3 sentence summary explaining what is visible.',
    },
    visibleSymptoms: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '2 to 4 simple bullet points describing symptoms actually visible in the image.',
    },
    possibleCauses: {
      type: Type.STRING,
      description: 'Simple explanation of likely pathogen or environmental cause.',
    },
    howItSpreads: {
      type: Type.STRING,
      description: 'How this issue typically spreads across crops.',
    },
    preventionMethods: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '3 to 4 practical prevention steps.',
    },
    safeManagement: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        '3 to 4 safe IPM management recommendations. Prioritize cultural practices, sanitation, and label-verified options. Never invent pesticide dosages or unsafe chemical mixes.',
    },
    organicOptions: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '2 to 3 organic or biological farmer-friendly management options.',
    },
    similarCausesNote: {
      type: Type.STRING,
      description:
        'Brief note reminding the farmer that similar symptoms can also be caused by nutrient deficiency, water stress, or pests.',
    },
    whenToContactExpert: {
      type: Type.STRING,
      description:
        'Clear sign for when to visit a local agricultural officer / Raitha Samparka Kendra or call Kisan Call Centre (1800-180-1551).',
    },
    needsBetterPhoto: {
      type: Type.BOOLEAN,
      description: 'True if image is blurry, dark, too far away, or does not clearly show a plant/leaf.',
    },
    photoTip: {
      type: Type.STRING,
      description: 'Helpful tip on how to take a clearer close-up leaf photo in daylight if needed.',
    },
  },
  required: [
    'cropName',
    'likelyDiseaseName',
    'assessmentLevel',
    'summary',
    'visibleSymptoms',
    'possibleCauses',
    'howItSpreads',
    'preventionMethods',
    'safeManagement',
    'organicOptions',
    'similarCausesNote',
    'whenToContactExpert',
    'needsBetterPhoto',
    'photoTip',
  ],
};

const SMART_RECOMMENDATION_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    heading: {
      type: Type.STRING,
      description: 'Clear heading such as "Suggested Care Plan for Tomato at Flowering Stage".',
    },
    summary: {
      type: Type.STRING,
      description: 'Warm, farmer-friendly 2-3 sentence assessment of what the plant likely needs.',
    },
    culturalFirstSteps: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        '3 to 4 cultural and integrated pest/disease management (IPM) first steps such as watering adjustment, drainage, pruning severely infected leaves, and field hygiene.',
    },
    organicOptions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Generic organic or biological input name (no unverified brands).' },
          whyRelevant: { type: Type.STRING, description: 'Why this helps the specific crop, stage, and symptom.' },
          generalGuidance: { type: Type.STRING, description: 'Safe general timing and label-following guidance without inventing dosages.' },
        },
        required: ['name', 'whyRelevant', 'generalGuidance'],
      },
      description: '2 to 3 suitable organic or biological options.',
    },
    conventionalOptions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Generic nutrient or verified crop-protection class (never invent brand names or chemical dosages).' },
          whyRelevant: { type: Type.STRING, description: 'Why it is relevant only when verified for this crop and problem.' },
          labelVerificationNote: { type: Type.STRING, description: 'Reminder to verify local registration, soil test, and official label with an agricultural officer.' },
        },
        required: ['name', 'whyRelevant', 'labelVerificationNote'],
      },
      description: '1 to 3 conventional management options, always prioritizing verification and safety.',
    },
    safetyPrecautions: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '3 to 4 critical farmer safety precautions (never mix products without authoritative guidance, verify label, protect pollinators, wear protective gear).',
    },
    whenToContactExpert: {
      type: Type.STRING,
      description: 'When to consult a local Raitha Samparka Kendra / Krishi Vigyan Kendra or call 1800-180-1551.',
    },
    suggestedCategoryIds: {
      type: Type.ARRAY,
      items: {
        type: Type.STRING,
        enum: [
          'fertilizers',
          'organic_fertilizers',
          'micronutrients',
          'plant_growth_nutrients',
          'disease_management',
          'pest_management',
          'soil_improvement',
          'organic_remedies',
          'biofertilizers',
          'crop_protection',
        ],
      },
      description: '1 to 3 matching suggestion category IDs from AgriDoc.',
    },
  },
  required: [
    'heading',
    'summary',
    'culturalFirstSteps',
    'organicOptions',
    'conventionalOptions',
    'safetyPrecautions',
    'whenToContactExpert',
    'suggestedCategoryIds',
  ],
};

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);

  // Baseline security headers (omit X-Frame-Options because preview runs inside an iframe)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.use(express.json({ limit: '8mb' }));

  app.get('/api/health', (_req, res) => {
    const geminiConfigured = Boolean(getGeminiClient());
    res.json({
      ok: true,
      service: 'AgriDoc | ಕೃಷಿಮಿತ್ರ – Smart Farming Companion',
      geminiConfigured,
    });
  });

  // AI Plant Disease Analysis Endpoint (Multimodal Gemini)
  app.post('/api/flora/analyze-plant', createRateLimiter(20), async (req, res) => {
    try {
      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error:
            'AgriDoc AI vision service is not configured yet. Please ensure GEMINI_API_KEY is set in server secrets.',
        });
        return;
      }

      const { imageBase64, mimeType, language = 'en', cropHint = '' } = req.body || {};

      if (typeof imageBase64 !== 'string' || imageBase64.trim().length < 32) {
        res.status(400).json({ error: 'Please capture or upload a valid plant image first.' });
        return;
      }

      if (typeof mimeType !== 'string' || !ALLOWED_IMAGE_MIME.has(mimeType)) {
        res.status(400).json({
          error: 'Unsupported image format. Please use a JPEG, PNG, or WebP photo.',
        });
        return;
      }

      const cleanedBase64 = imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
      const approxBytes = Math.floor((cleanedBase64.length * 3) / 4);
      if (approxBytes > MAX_IMAGE_BYTES) {
        res.status(413).json({
          error: 'Image is too large (max 6 MB). Please take a closer photo or upload a smaller file.',
        });
        return;
      }

      const lang = language === 'kn' ? 'kn' : 'en';
      const safeCropHint = String(cropHint || '').trim().slice(0, 60);

      const promptText = [
        'You are AgriDoc AI (known in Kannada as ಕೃಷಿಮಿತ್ರ AI), a warm, honest, farmer-friendly agricultural plant health companion.',
        'Carefully inspect the uploaded plant/crop image.',
        safeCropHint ? `The farmer thinks the crop may be: ${safeCropHint}.` : '',
        'Rules you MUST follow strictly:',
        '1. If the photo is blurry, too dark, too far away, or does NOT clearly show a plant/leaf/crop, set assessmentLevel to "unclear", needsBetterPhoto to true, and kindly ask for a clearer daylight close-up photo.',
        '2. NEVER invent fake percentage confidence scores (do not write "94% confident"). Use honest qualitative framing ("likely" or "possible" visual match, not lab-confirmed diagnosis).',
        '3. Always remind the farmer in similarCausesNote that similar leaf spots, yellowing, or curling can also come from nutrient deficiency, pests, or watering stress.',
        '4. Prioritize Integrated Pest and Disease Management (IPM): cultural practices, removing severely infected leaves/material where appropriate, preventive care, and organic/biological alternatives.',
        '5. NEVER invent pesticide dosages, unverified brand names, or recommend mixing chemicals without authoritative guidance. Advise confirming local registration and label directions with an agricultural officer.',
        '6. Mention when to contact a local agricultural officer / Raitha Samparka Kendra or India Kisan Call Centre (1800-180-1551).',
        lang === 'kn'
          ? '7. Write ALL text values in simple, warm, natural Kannada (ಕನ್ನಡ) as ಕೃಷಿಮಿತ್ರ AI so a farmer can easily read or listen.'
          : '7. Write ALL text values in simple, warm, clear English as AgriDoc AI so a first-time smartphone farmer can easily understand.',
      ]
        .filter(Boolean)
        .join('\n');

      const response = await ai.models.generateContent({
        model: MODEL_NAME,
        contents: [
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: cleanedBase64,
                },
              },
              { text: promptText },
            ],
          },
        ],
        config: {
          responseMimeType: 'application/json',
          responseSchema: PLANT_SCAN_RESPONSE_SCHEMA,
        },
      });

      const rawText = response.text?.trim();
      if (!rawText) {
        res.status(502).json({
          error: 'AgriDoc AI could not read a response from the AI model. Please try scanning again.',
        });
        return;
      }

      const parsed = JSON.parse(rawText);
      res.json({ analysis: parsed });
    } catch (err) {
      console.error('[AgriDoc analyze-plant error]', err instanceof Error ? err.message : err);
      res.status(502).json({
        error:
          'AgriDoc AI could not complete the plant photo check right now. Please check your internet connection and try again.',
      });
    }
  });

  // Smart AI Farming Recommendation Advisor ("Ask AgriDoc What My Plant Needs")
  app.post('/api/flora/recommend', createRateLimiter(25), async (req, res) => {
    try {
      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error:
            'AgriDoc AI advisor is not configured yet. Please ensure GEMINI_API_KEY is set in server secrets.',
        });
        return;
      }

      const {
        cropName = '',
        symptoms = '',
        growthStage = '',
        preference = 'organic',
        language = 'en',
        imageBase64 = '',
        mimeType = '',
      } = req.body || {};

      const safeCrop = String(cropName || '').trim().slice(0, 80);
      const safeSymptoms = String(symptoms || '').trim().slice(0, 600);
      const safeStage = String(growthStage || '').trim().slice(0, 80);
      const safePref =
        preference === 'conventional' || preference === 'integrated' ? preference : 'organic';
      const lang = language === 'kn' ? 'kn' : 'en';

      if (!safeCrop || (!safeSymptoms && !imageBase64)) {
        res.status(400).json({
          error: 'Please select a crop and describe visible symptoms or attach a plant photo.',
        });
        return;
      }

      const parts: Array<
        { inlineData: { mimeType: string; data: string } } | { text: string }
      > = [];

      if (typeof imageBase64 === 'string' && imageBase64.trim().length > 32) {
        if (typeof mimeType !== 'string' || !ALLOWED_IMAGE_MIME.has(mimeType)) {
          res.status(400).json({
            error: 'Unsupported image format. Please use a JPEG, PNG, or WebP photo.',
          });
          return;
        }
        const cleanedBase64 = imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
        const approxBytes = Math.floor((cleanedBase64.length * 3) / 4);
        if (approxBytes > MAX_IMAGE_BYTES) {
          res.status(413).json({
            error: 'Image is too large (max 6 MB). Please upload a smaller photo.',
          });
          return;
        }
        parts.push({
          inlineData: {
            mimeType,
            data: cleanedBase64,
          },
        });
      }

      const promptText = [
        'You are AgriDoc AI (ಕೃಷಿಮಿತ್ರ AI in Kannada), a warm, knowledgeable, safety-first female AI agricultural advisor for Indian farmers.',
        'AgriDoc | ಕೃಷಿಮಿತ್ರ is strictly an educational agricultural information and recommendation platform (never an online store).',
        `Farmer inputs:`,
        `- Crop: ${safeCrop}`,
        safeStage ? `- Growth stage: ${safeStage}` : '',
        safeSymptoms ? `- Visible symptoms / concerns: ${safeSymptoms}` : '',
        `- Preferred approach: ${safePref}`,
        parts.length > 0 ? '- A photo of the plant is attached; inspect it carefully along with the notes.' : '',
        '',
        'Mandatory agronomic & safety rules:',
        '1. Always prioritize Integrated Pest and Disease Management (IPM): cultural management, sanitation, soil health, and prevention first.',
        '2. Recommend options strictly based on the crop, growth stage, and symptoms—never because an input is popular.',
        '3. Do NOT invent fake prices, brand names, purchase links, or product ratings.',
        '4. Do NOT invent pesticide dosages or recommend mixing chemicals/products without authoritative guidance.',
        '5. For any conventional crop protection option, clearly note that the farmer must verify crop registration and exact label directions with a local agricultural officer or Raitha Samparka Kendra.',
        '6. Always include helpful organic/biological alternatives where supported.',
        lang === 'kn'
          ? '7. Write ALL response strings in simple, warm, everyday Kannada (ಕನ್ನಡ).'
          : '7. Write ALL response strings in simple, warm, clear English.',
      ]
        .filter(Boolean)
        .join('\n');

      parts.push({ text: promptText });

      const response = await ai.models.generateContent({
        model: MODEL_NAME,
        contents: [{ role: 'user', parts }],
        config: {
          responseMimeType: 'application/json',
          responseSchema: SMART_RECOMMENDATION_SCHEMA,
        },
      });

      const rawText = response.text?.trim();
      if (!rawText) {
        res.status(502).json({
          error: 'AgriDoc AI could not prepare recommendations right now. Please try again.',
        });
        return;
      }

      const parsed = JSON.parse(rawText);
      res.json({ recommendation: parsed });
    } catch (err) {
      console.error('[AgriDoc recommend error]', err instanceof Error ? err.message : err);
      res.status(502).json({
        error: 'AgriDoc AI could not prepare recommendations right now. Please try again in a moment.',
      });
    }
  });

  // AgriDoc AI / ಕೃಷಿಮಿತ್ರ AI Conversational Companion Endpoint
  app.post('/api/flora/chat', createRateLimiter(40), async (req, res) => {
    try {
      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error:
            'AgriDoc AI chat service is not configured yet. Please ensure GEMINI_API_KEY is set in server secrets.',
        });
        return;
      }

      const { message, language = 'en', history = [], context = {} } = req.body || {};
      const userMessage = String(message || '').trim();

      if (!userMessage || userMessage.length > 1200) {
        res.status(400).json({ error: 'Please enter a question (up to 1200 characters).' });
        return;
      }

      const lang = language === 'kn' ? 'kn' : 'en';
      const safeContext = {
        cropName: String(context?.cropName || '').trim().slice(0, 80),
        diseaseName: String(context?.diseaseName || '').trim().slice(0, 120),
        scanSummary: String(context?.scanSummary || '').trim().slice(0, 400),
      };

      const systemInstruction = [
        'You are AgriDoc AI (known in Kannada as ಕೃಷಿಮಿತ್ರ AI), a friendly, caring, warm, cheerful female AI farming companion helping Indian farmers keep their crops healthy.',
        'AgriDoc | ಕೃಷಿಮಿತ್ರ is an educational agricultural guidance and smart care recommendation platform (not an online shopping store).',
        'Tone: gentle, encouraging, respectful, practical, and easy to understand for first-time smartphone users. Use short paragraphs or 3-5 clean bullet points.',
        'When a farmer asks what their plant needs without giving full details, kindly ask simple clarifying questions: which crop they are growing, what symptoms are visible, the growth stage, and whether they prefer organic or conventional management.',
        'Safety & Honesty:',
        '- Always prioritize Integrated Pest and Disease Management (IPM) and preventive cultural practices.',
        '- Be honest when a symptom needs a closer look or local agricultural officer verification. Never claim lab certainty from text alone.',
        '- Always include safe organic or biological options where supported.',
        '- Never invent pesticide dosages, unverified brands, fake prices, or chemical mixing recipes; always advise verifying local product registration and label directions with a local agricultural officer.',
        '- When mentioning helpline support, you may mention India Kisan Call Centre (1800-180-1551) or local Raitha Samparka Kendra—never invent fake numbers.',
        safeContext.diseaseName
          ? `Current context on farmer's screen: Crop "${safeContext.cropName || 'Plant'}", Disease/Topic "${safeContext.diseaseName}". ${safeContext.scanSummary}`
          : '',
        lang === 'kn'
          ? 'Respond primarily in simple, warm, everyday Kannada (ಕನ್ನಡ) as ಕೃಷಿಮಿತ್ರ AI unless the farmer clearly writes in English.'
          : 'Respond in simple, warm, clear English as AgriDoc AI unless the farmer writes in Kannada (then reply in Kannada as ಕೃಷಿಮಿತ್ರ AI).',
      ]
        .filter(Boolean)
        .join('\n');

      const sanitizedHistory: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
      if (Array.isArray(history)) {
        for (const item of history.slice(-8)) {
          const text = String(item?.text || '').trim().slice(0, 1200);
          if (!text) continue;
          const role = item?.role === 'flora' || item?.role === 'model' ? 'model' : 'user';
          sanitizedHistory.push({ role, parts: [{ text }] });
        }
      }

      sanitizedHistory.push({ role: 'user', parts: [{ text: userMessage }] });

      const response = await ai.models.generateContent({
        model: MODEL_NAME,
        contents: sanitizedHistory,
        config: {
          systemInstruction,
        },
      });

      const reply = response.text?.trim();
      if (!reply) {
        res.status(502).json({ error: 'AgriDoc AI did not receive a reply. Please ask again.' });
        return;
      }

      res.json({ reply });
    } catch (err) {
      console.error('[AgriDoc chat error]', err instanceof Error ? err.message : err);
      res.status(502).json({
        error: 'AgriDoc AI could not answer right now. Please try again in a moment.',
      });
    }
  });

  // Vite dev middleware or production static assets
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`AgriDoc server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start AgriDoc server:', err);
  process.exit(1);
});
