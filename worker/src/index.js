/**
 * BestDeal 352 Standalone Cloudflare Worker (`best-deal-352-worker`)
 *
 * Endpoints:
 *   GET  /deals.json   - Public CORS-enabled live deals feed (60s edge cache)
 *   POST /sms-webhook  - Twilio inbound SMS webhook for partner deal submission,
 *                        Gemini JSON parsing + AI photo generation -> R2,
 *                        MMS approval preview, APPROVED publishing, and SOLD OUT
 *   GET  /health       - Lightweight readiness check (no secrets exposed)
 *
 * Cron Trigger:
 *   0 14 * * 1-5       - 9:00 AM EST weekdays: resets Active rows & texts partners
 */

const SITE_CATEGORIES = [
  'Pizza & Italian',
  'American Diner',
  'Tacos & Coastal',
  'Hamburgers & Fries',
  'Asian & Sushi',
  'Indian Food',
  'BBQ',
  'Golf',
  'Clothes',
  'Real Estate',
  'Electronics',
  'Experiences',
  'Tours',
  'Boat Experiences',
  'Scalloping',
  'Snorkelling',
  'Paddleboarding',
  'Fishing',
];

const FOOD_CATEGORIES = new Set([
  'Pizza & Italian',
  'American Diner',
  'Tacos & Coastal',
  'Hamburgers & Fries',
  'Asian & Sushi',
  'Indian Food',
  'BBQ',
]);

const RESTAURANTS_TAB = 'Restaurants';
const SMS_LOG_TAB = 'SMS_Ingestion_Log';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

// Fixed column fallbacks (0-indexed) per BestDeal 352 Google Sheet layout
const FIXED_COL_FALLBACKS = {
  approvalStatus: 16, // Col Q
  pendingDealJson: 17, // Col R
  pendingImageUrl: 18, // Col S
  imageUrl: 19, // Col T
};

// Module-scoped OAuth token cache for Google Sheets API
let cachedGoogleToken = {
  accessToken: null,
  expiresAtMs: 0,
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method === 'GET' && (path === '/deals.json' || path === '/deals')) {
      return handleGetDeals(request, env, ctx);
    }

    if (request.method === 'POST' && path === '/sms-webhook') {
      return handleSmsWebhook(request, env, ctx);
    }

    if (request.method === 'GET' && (path === '/health' || path === '/')) {
      return jsonResponse({
        ok: true,
        worker: 'best-deal-352-worker',
        endpoints: ['/deals.json', '/sms-webhook', '/health'],
        r2PublicUrl: env.R2_PUBLIC_URL || null,
        sheetId: env.GOOGLE_SHEET_ID || null,
        twilioNumber: env.TWILIO_PHONE_NUMBER || null,
        secretsConfigured: {
          TWILIO_ACCOUNT_SID: Boolean(env.TWILIO_ACCOUNT_SID),
          TWILIO_AUTH_TOKEN: Boolean(env.TWILIO_AUTH_TOKEN),
          GEMINI_API_KEY: Boolean(env.GEMINI_API_KEY),
          GOOGLE_SERVICE_ACCOUNT_JSON: Boolean(env.GOOGLE_SERVICE_ACCOUNT_JSON),
        },
        r2Bound: Boolean(env.DEAL_IMAGES),
      });
    }

    return jsonResponse({ error: 'Not Found' }, 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runWeekdayMorningPrompt(env));
  },
};

/* ============================================================================
 * 1. PUBLIC LIVE DEALS FEED — GET /deals.json (CORS + 60s edge cache)
 * ========================================================================== */

async function handleGetDeals(request, env, ctx) {
  const cache = caches.default;
  const cacheKeyUrl = new URL('/deals.json', request.url);
  const cacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });

  const url = new URL(request.url);
  const bypassCache = url.searchParams.get('fresh') === '1';

  if (!bypassCache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return cached;
    }
  }

  try {
    const accessToken = await getGoogleAccessToken(env);
    const sheet = await readRestaurantsSheet(accessToken, env.GOOGLE_SHEET_ID);
    const todayET = getTodayDateET();

    const deals = [];
    for (const row of sheet.rows) {
      if (!isRowActive(row)) continue;

      const approvalStatus = (row.approvalStatus || '').trim().toLowerCase();
      const hasSpecial = Boolean((row.todaySpecial || '').trim());
      const updatedDate = (row.updatedDate || '').trim();

      const isPublished = approvalStatus === 'published';
      const isPopulatedForToday =
        hasSpecial && (!updatedDate || updatedDate.startsWith(todayET));

      if (!isPublished && !isPopulatedForToday) continue;
      if (!hasSpecial) continue;

      const category = normalizeCategory(row.category);
      const restaurant = row.restaurant || 'Local Citrus County Partner';
      const price = parseNumber(row.price);
      const regularPrice = parseNumber(row.regularPrice);
      const imageUrl = (row.imageUrl || '').trim();
      const dealId = row.id || slugify(`${restaurant}-${row.town || '352'}`);
      const defaultHoursLabel = FOOD_CATEGORIES.has(category) ? 'Lunch' : 'Valid';

      deals.push({
        id: dealId,
        restaurant,
        category,
        town: row.town || 'Citrus County',
        address: row.address || '',
        specialTitle: row.todaySpecial.trim(),
        description: (row.description || '').trim(),
        imageUrl,
        image: imageUrl,
        imageAlt: `${row.todaySpecial.trim()} at ${restaurant}`,
        isRealPhoto: false,
        price,
        regularPrice: regularPrice > price ? regularPrice : 0,
        validHours: (row.validHours || 'Today while supplies last').trim(),
        hoursLabel: (row.hoursLabel || defaultHoursLabel).trim(),
        featured: parseBool(row.featured),
        soldOut: parseBool(row.soldOut),
        badge: (row.badge || "Today's Special").trim(),
        updatedDate: updatedDate || todayET,
      });
    }

    const payload = {
      updatedAt: new Date().toISOString(),
      deals,
    };

    const response = new Response(JSON.stringify(payload, null, 2), {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=60, s-maxage=60',
      },
    });

    if (!bypassCache) {
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
    }
    return response;
  } catch (err) {
    console.error('Error building /deals.json:', err);
    return jsonResponse(
      {
        error: 'Failed to load live deals feed',
        detail: err instanceof Error ? err.message : String(err),
      },
      502
    );
  }
}

async function purgeDealsCache(requestUrl) {
  try {
    const cache = caches.default;
    const cacheKeyUrl = new URL('/deals.json', requestUrl);
    await cache.delete(new Request(cacheKeyUrl.toString(), { method: 'GET' }));
  } catch (err) {
    console.warn('Cache purge skipped:', err);
  }
}

/* ============================================================================
 * 2. WEEKDAY 9:00 AM EST CRON TRIGGER (`0 14 * * 1-5`)
 * ========================================================================== */

async function runWeekdayMorningPrompt(env) {
  const accessToken = await getGoogleAccessToken(env);
  const sheet = await readRestaurantsSheet(accessToken, env.GOOGLE_SHEET_ID);

  const activeRows = sheet.rows.filter(isRowActive);
  if (activeRows.length === 0) {
    console.log('Cron: No Active rows found in Restaurants tab.');
    return;
  }

  // Batch reset all Active rows in Google Sheets
  const cellUpdates = [];
  for (const row of activeRows) {
    pushCellUpdate(cellUpdates, sheet.cols, row.rowNumber, 'soldOut', 'FALSE');
    pushCellUpdate(cellUpdates, sheet.cols, row.rowNumber, 'todaySpecial', '');
    pushCellUpdate(cellUpdates, sheet.cols, row.rowNumber, 'pendingDealJson', '');
    pushCellUpdate(cellUpdates, sheet.cols, row.rowNumber, 'pendingImageUrl', '');
    pushCellUpdate(cellUpdates, sheet.cols, row.rowNumber, 'approvalStatus', 'Idle');
  }

  if (cellUpdates.length > 0) {
    await batchUpdateSheetCells(accessToken, env.GOOGLE_SHEET_ID, cellUpdates);
  }

  // Text each active restaurant's Authorized_Phone asking for today's deal(s)
  for (const row of activeRows) {
    const phones = extractAuthorizedPhones(row.authorizedPhone);
    const primaryPhone = phones[0];
    if (!primaryPhone) continue;

    const msg =
      `Good morning from BestDeal 352! Reply with today's special for ${row.restaurant || 'your business'} ` +
      `(item/offer, deal price, regular price, and hours) to get a preview photo to approve. ` +
      `Reply SOLD OUT anytime to pause today's deal.`;

    try {
      await sendTwilioMessage(env, {
        to: primaryPhone,
        body: msg,
      });
    } catch (err) {
      console.error(`Cron SMS failed for ${row.restaurant} (${primaryPhone}):`, err);
    }
  }
}

/* ============================================================================
 * 3. TWILIO INBOUND SMS WEBHOOK — POST /sms-webhook
 * ========================================================================== */

async function handleSmsWebhook(request, env, ctx) {
  let form;
  try {
    const text = await request.text();
    form = new URLSearchParams(text);
  } catch {
    return twimlResponse('');
  }

  const fromRaw = (form.get('From') || '').trim();
  const bodyRaw = (form.get('Body') || '').trim();
  const messageSid = (form.get('MessageSid') || '').trim();

  if (!fromRaw) {
    return twimlResponse('');
  }

  const accessToken = await getGoogleAccessToken(env);
  const sheet = await readRestaurantsSheet(accessToken, env.GOOGLE_SHEET_ID);
  const fromNorm = normalizePhone(fromRaw);

  // Match inbound phone against Authorized_Phone in Restaurants tab
  const matchedRow = sheet.rows.find((row) => {
    const phones = extractAuthorizedPhones(row.authorizedPhone);
    return phones.some((p) => normalizePhone(p) === fromNorm);
  });

  if (!matchedRow) {
    ctx.waitUntil(
      appendSmsLog(accessToken, env.GOOGLE_SHEET_ID, {
        from: fromRaw,
        restaurant: 'UNAUTHORIZED',
        action: 'IGNORED_UNAUTHORIZED',
        status: 'Ignored',
        inboundBody: bodyRaw,
        outboundSummary: 'Ignored unauthorized number',
        messageSid,
      })
    );
    return twimlResponse('');
  }

  const restaurantName = matchedRow.restaurant || 'Your Business';

  // (b) Immediate SOLD OUT / OFF handling
  if (/^(sold\s*out|off|stop\s*deal|out\s*of\s*stock)\b[!.\s]*$/i.test(bodyRaw)) {
    const updates = [];
    pushCellUpdate(updates, sheet.cols, matchedRow.rowNumber, 'soldOut', 'TRUE');
    await batchUpdateSheetCells(accessToken, env.GOOGLE_SHEET_ID, updates);
    ctx.waitUntil(purgeDealsCache(request.url));

    const confirmText = `Got it! ${restaurantName} is now marked SOLD OUT on BestDeal 352 for today.`;
    ctx.waitUntil(
      appendSmsLog(accessToken, env.GOOGLE_SHEET_ID, {
        from: fromRaw,
        restaurant: restaurantName,
        action: 'SOLD_OUT',
        status: matchedRow.approvalStatus || 'Published',
        inboundBody: bodyRaw,
        outboundSummary: confirmText,
        messageSid,
      })
    );
    return twimlResponse(confirmText);
  }

  // (c) Approval publishing flow when Approval_Status (Col Q) is Awaiting_Approval
  const currentApproval = (matchedRow.approvalStatus || '').trim().toLowerCase();
  const isApprovalReply =
    /^(approved|approve|yes|looks\s*good)\b[!.\s]*$/i.test(bodyRaw);

  if (currentApproval === 'awaiting_approval' && isApprovalReply) {
    let pendingDeal = null;
    try {
      pendingDeal = JSON.parse(matchedRow.pendingDealJson || '{}');
    } catch {
      pendingDeal = null;
    }

    if (!pendingDeal || !pendingDeal.today_special) {
      const retryText =
        `We couldn't find a pending draft for ${restaurantName}. ` +
        `Please text your special again (dish/offer, price, regular price, and hours) and we'll generate a fresh preview.`;
      ctx.waitUntil(
        appendSmsLog(accessToken, env.GOOGLE_SHEET_ID, {
          from: fromRaw,
          restaurant: restaurantName,
          action: 'APPROVE_MISSING_DRAFT',
          status: matchedRow.approvalStatus,
          inboundBody: bodyRaw,
          outboundSummary: retryText,
          messageSid,
        })
      );
      return twimlResponse(retryText);
    }

    const todayET = getTodayDateET();
    const publishedCategory = normalizeCategory(
      pendingDeal.category || matchedRow.category
    );
    const pendingImageUrl = (matchedRow.pendingImageUrl || '').trim();

    const updates = [];
    pushCellUpdate(updates, sheet.cols, matchedRow.rowNumber, 'todaySpecial', pendingDeal.today_special);
    pushCellUpdate(updates, sheet.cols, matchedRow.rowNumber, 'description', pendingDeal.description || '');
    pushCellUpdate(updates, sheet.cols, matchedRow.rowNumber, 'price', formatSheetPrice(pendingDeal.price));
    pushCellUpdate(
      updates,
      sheet.cols,
      matchedRow.rowNumber,
      'regularPrice',
      pendingDeal.regular_price ? formatSheetPrice(pendingDeal.regular_price) : ''
    );
    pushCellUpdate(updates, sheet.cols, matchedRow.rowNumber, 'validHours', pendingDeal.valid_hours || '');
    pushCellUpdate(updates, sheet.cols, matchedRow.rowNumber, 'category', publishedCategory);
    if (pendingImageUrl) {
      pushCellUpdate(updates, sheet.cols, matchedRow.rowNumber, 'imageUrl', pendingImageUrl);
    }
    pushCellUpdate(updates, sheet.cols, matchedRow.rowNumber, 'soldOut', 'FALSE');
    pushCellUpdate(updates, sheet.cols, matchedRow.rowNumber, 'approvalStatus', 'Published');
    pushCellUpdate(updates, sheet.cols, matchedRow.rowNumber, 'updatedDate', todayET);
    pushCellUpdate(updates, sheet.cols, matchedRow.rowNumber, 'pendingDealJson', '');
    pushCellUpdate(updates, sheet.cols, matchedRow.rowNumber, 'pendingImageUrl', '');

    await batchUpdateSheetCells(accessToken, env.GOOGLE_SHEET_ID, updates);
    ctx.waitUntil(purgeDealsCache(request.url));

    const confirmText =
      `Published! ${restaurantName}'s deal ("${pendingDeal.today_special}" — ${formatDisplayPrice(pendingDeal.price)}) ` +
      `and photo are now LIVE under ${publishedCategory} on bestdeal352.com. ` +
      `Reply SOLD OUT anytime to pause today's special.`;

    ctx.waitUntil(
      appendSmsLog(accessToken, env.GOOGLE_SHEET_ID, {
        from: fromRaw,
        restaurant: restaurantName,
        action: 'PUBLISHED',
        status: 'Published',
        inboundBody: bodyRaw,
        outboundSummary: confirmText,
        mediaUrl: pendingImageUrl,
        messageSid,
      })
    );

    return twimlResponse(confirmText);
  }

  // (d) New deal submission or edit feedback:
  // Run Gemini JSON parse + AI photo gen + R2 upload + Sheet draft save + Twilio MMS
  // inside ctx.waitUntil so Twilio's 15-second webhook timeout is never exceeded.
  ctx.waitUntil(
    processDraftSubmission(env, accessToken, sheet, matchedRow, {
      fromRaw,
      bodyRaw,
      messageSid,
    })
  );

  return twimlResponse('');
}

async function processDraftSubmission(env, accessToken, sheet, matchedRow, inbound) {
  const restaurantName = matchedRow.restaurant || 'Your Business';
  const isEditing =
    (matchedRow.approvalStatus || '').trim().toLowerCase() === 'awaiting_approval' &&
    Boolean((matchedRow.pendingDealJson || '').trim());

  let existingDraft = null;
  if (isEditing) {
    try {
      existingDraft = JSON.parse(matchedRow.pendingDealJson);
    } catch {
      existingDraft = null;
    }
  }

  try {
    // 1. Parse raw SMS (or edit feedback) into strict deal JSON using Gemini
    const parsed = await parseDealWithGemini(env, {
      restaurantName,
      defaultCategory: matchedRow.category || '',
      town: matchedRow.town || 'Citrus County',
      rawSms: inbound.bodyRaw,
      existingDraft,
    });

    // 2. Generate realistic photo via Gemini/Imagen
    const generatedImage = await generateDealPhoto(env, {
      restaurantName,
      category: parsed.category,
      todaySpecial: parsed.today_special,
      description: parsed.description,
      photoPrompt: parsed.photo_prompt,
    });

    // 3. Upload photo to Cloudflare R2 (`DEAL_IMAGES`)
    const ext = generatedImage.mimeType === 'image/png' ? 'png' : 'jpg';
    const slug = slugify(matchedRow.id || restaurantName || 'deal');
    const filename = `deals/${slug}-${Date.now()}.${ext}`;

    await env.DEAL_IMAGES.put(filename, generatedImage.bytes, {
      httpMetadata: {
        contentType: generatedImage.mimeType,
        cacheControl: 'public, max-age=31536000, immutable',
      },
    });

    const publicBase = (env.R2_PUBLIC_URL || '').replace(/\/+$/, '');
    const publicImageUrl = `${publicBase}/${filename}`;

    // 4. Save draft into Pending_Deal_JSON (Col R), Pending_Image_URL (Col S),
    //    and set Approval_Status = Awaiting_Approval (Col Q)
    const draftPayload = {
      today_special: parsed.today_special,
      description: parsed.description,
      price: parsed.price,
      regular_price: parsed.regular_price,
      valid_hours: parsed.valid_hours,
      category: parsed.category,
    };

    const updates = [];
    pushCellUpdate(updates, sheet.cols, matchedRow.rowNumber, 'pendingDealJson', JSON.stringify(draftPayload));
    pushCellUpdate(updates, sheet.cols, matchedRow.rowNumber, 'pendingImageUrl', publicImageUrl);
    pushCellUpdate(updates, sheet.cols, matchedRow.rowNumber, 'approvalStatus', 'Awaiting_Approval');
    await batchUpdateSheetCells(accessToken, env.GOOGLE_SHEET_ID, updates);

    // 5. Send Twilio MMS preview back to owner
    const regPart =
      parsed.regular_price > parsed.price
        ? ` (reg. ${formatDisplayPrice(parsed.regular_price)})`
        : '';

    const previewBody =
      `BestDeal 352 Preview — ${restaurantName} (${parsed.category}):\n` +
      `${parsed.today_special} — ${formatDisplayPrice(parsed.price)}${regPart}\n` +
      `${parsed.description}\n` +
      `Valid: ${parsed.valid_hours}\n\n` +
      `Reply APPROVED to publish live on bestdeal352.com, or text any changes!`;

    await sendTwilioMessage(env, {
      to: inbound.fromRaw,
      body: previewBody,
      mediaUrl: publicImageUrl,
    });

    await appendSmsLog(accessToken, env.GOOGLE_SHEET_ID, {
      from: inbound.fromRaw,
      restaurant: restaurantName,
      action: isEditing ? 'DRAFT_UPDATED' : 'DRAFT_CREATED',
      status: 'Awaiting_Approval',
      inboundBody: inbound.bodyRaw,
      outboundSummary: previewBody,
      mediaUrl: publicImageUrl,
      messageSid: inbound.messageSid,
    });
  } catch (err) {
    console.error('Error processing draft submission:', err);
    const errText =
      `Sorry, we hit a snag generating the preview for ${restaurantName}. ` +
      `Please try texting your special again in a moment.`;
    try {
      await sendTwilioMessage(env, { to: inbound.fromRaw, body: errText });
    } catch (smsErr) {
      console.error('Failed to send error SMS:', smsErr);
    }
    await appendSmsLog(accessToken, env.GOOGLE_SHEET_ID, {
      from: inbound.fromRaw,
      restaurant: restaurantName,
      action: 'DRAFT_ERROR',
      status: matchedRow.approvalStatus || 'Error',
      inboundBody: inbound.bodyRaw,
      outboundSummary: err instanceof Error ? err.message : String(err),
      messageSid: inbound.messageSid,
    });
  }
}

/* ============================================================================
 * 4. GEMINI PARSING & IMAGE GENERATION
 * ========================================================================== */

async function parseDealWithGemini(
  env,
  { restaurantName, defaultCategory, town, rawSms, existingDraft }
) {
  if (!env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY secret is not configured');
  }

  const editContext = existingDraft
    ? `\nThe owner previously submitted this draft and is now texting edit feedback—merge their requested changes into the draft:\n${JSON.stringify(existingDraft)}\n`
    : '';

  const prompt = `You are a local deals copywriter for BestDeal 352 in Citrus County, Florida.
Parse the business owner's SMS into clean, appetizing, accurate deal fields.

Business Name: ${restaurantName}
Town: ${town}
Default Category: ${defaultCategory || 'Auto-detect from offer'}
Allowed Categories (MUST pick the closest exact match from this list):
${SITE_CATEGORIES.map((c) => `- ${c}`).join('\n')}
${editContext}
Owner SMS:
"""
${rawSms}
"""

Rules:
- "today_special": concise punchy headline (max 90 chars).
- "description": 1-2 crisp, inviting sentences (max 210 chars) without making up items not implied by the SMS.
- "price": numeric deal price (e.g. 11.5). If not specified, estimate a reasonable number or 0.
- "regular_price": numeric regular price if mentioned (must be > price, else 0).
- "valid_hours": clean human-readable hours like "11:00 AM – 2:30 PM" (default "11:00 AM – 2:30 PM" for lunch food deals or "Today during business hours" for non-food if omitted).
- "category": MUST be one of the exact Allowed Categories listed above.
- "photo_prompt": vivid editorial 16:9 realistic photography prompt showcasing the deal (appetizing natural daylight, centered wide horizontal framing, NO text, NO logos, NO watermarks).`;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(
    env.GEMINI_API_KEY
  )}`;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.25,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            today_special: { type: 'STRING' },
            description: { type: 'STRING' },
            price: { type: 'NUMBER' },
            regular_price: { type: 'NUMBER' },
            valid_hours: { type: 'STRING' },
            category: { type: 'STRING', enum: SITE_CATEGORIES },
            photo_prompt: { type: 'STRING' },
          },
          required: [
            'today_special',
            'description',
            'price',
            'regular_price',
            'valid_hours',
            'category',
            'photo_prompt',
          ],
        },
      },
    }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Gemini parse failed (${res.status}): ${errBody.slice(0, 300)}`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const parsed = JSON.parse(rawText);

  return {
    today_special: String(parsed.today_special || rawSms).trim(),
    description: String(parsed.description || '').trim(),
    price: parseNumber(parsed.price),
    regular_price: parseNumber(parsed.regular_price),
    valid_hours: String(parsed.valid_hours || '11:00 AM – 2:30 PM').trim(),
    category: normalizeCategory(parsed.category || defaultCategory),
    photo_prompt: String(parsed.photo_prompt || '').trim(),
  };
}

async function generateDealPhoto(
  env,
  { restaurantName, category, todaySpecial, description, photoPrompt }
) {
  const prompt =
    photoPrompt ||
    `Realistic appetizing editorial photography of ${todaySpecial} (${description}) for a local Citrus County Florida ${category} business (${restaurantName}). Warm natural daylight, shallow depth of field, centered wide 16:9 horizontal composition, no text, no watermarks, no logos.`;

  // Attempt 1: Imagen 4 (`imagen-4.0-generate-001`)
  try {
    const imagenUrl = `https://generativelanguage.googleapis.com/v1beta/models/imagen-4.0-generate-001:predict?key=${encodeURIComponent(
      env.GEMINI_API_KEY
    )}`;
    const imagenRes = await fetch(imagenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instances: [{ prompt }],
        parameters: {
          sampleCount: 1,
          aspectRatio: '16:9',
          outputMimeType: 'image/jpeg',
        },
      }),
    });

    if (imagenRes.ok) {
      const json = await imagenRes.json();
      const pred = json?.predictions?.[0];
      if (pred?.bytesBase64Encoded) {
        return {
          bytes: base64ToBytes(pred.bytesBase64Encoded),
          mimeType: pred.mimeType || 'image/jpeg',
        };
      }
    } else {
      console.warn('Imagen 4 unavailable, falling back to Gemini image model:', imagenRes.status);
    }
  } catch (err) {
    console.warn('Imagen 4 error, falling back to Gemini image model:', err);
  }

  // Attempt 2: Gemini 2.5 Flash Image (`gemini-2.5-flash-image`)
  const geminiImgUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent?key=${encodeURIComponent(
    env.GEMINI_API_KEY
  )}`;
  const geminiImgRes = await fetch(geminiImgUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        responseModalities: ['IMAGE'],
      },
    }),
  });

  if (!geminiImgRes.ok) {
    const errText = await geminiImgRes.text();
    throw new Error(`Image generation failed (${geminiImgRes.status}): ${errText.slice(0, 300)}`);
  }

  const imgJson = await geminiImgRes.json();
  const parts = imgJson?.candidates?.[0]?.content?.parts || [];
  const inlinePart = parts.find((p) => p?.inlineData?.data);
  if (!inlinePart) {
    throw new Error('Image model returned no image bytes');
  }

  return {
    bytes: base64ToBytes(inlinePart.inlineData.data),
    mimeType: inlinePart.inlineData.mimeType || 'image/png',
  };
}

/* ============================================================================
 * 5. TWILIO REST API & TWIML HELPERS
 * ========================================================================== */

async function sendTwilioMessage(env, { to, body, mediaUrl }) {
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) {
    throw new Error('TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN secrets are not configured');
  }

  const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(
    env.TWILIO_ACCOUNT_SID
  )}/Messages.json`;

  const params = new URLSearchParams();
  params.set('From', env.TWILIO_PHONE_NUMBER);
  params.set('To', to);
  params.set('Body', body);
  if (mediaUrl) {
    params.set('MediaUrl', mediaUrl);
  }

  const basicAuth = btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basicAuth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Twilio send failed (${res.status}): ${errBody.slice(0, 300)}`);
  }
  return res.json();
}

function twimlResponse(messageText) {
  const xml = messageText
    ? `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeXml(messageText)}</Message></Response>`
    : `<?xml version="1.0" encoding="UTF-8"?><Response></Response>`;
  return new Response(xml, {
    status: 200,
    headers: { 'Content-Type': 'text/xml; charset=utf-8' },
  });
}

/* ============================================================================
 * 6. GOOGLE SHEETS API (PURE WEB CRYPTO SERVICE ACCOUNT AUTH)
 * ========================================================================== */

async function getGoogleAccessToken(env) {
  if (cachedGoogleToken.accessToken && Date.now() < cachedGoogleToken.expiresAtMs) {
    return cachedGoogleToken.accessToken;
  }

  if (!env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON secret is not configured');
  }

  const sa =
    typeof env.GOOGLE_SERVICE_ACCOUNT_JSON === 'string'
      ? JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON)
      : env.GOOGLE_SERVICE_ACCOUNT_JSON;

  if (!sa.client_email || !sa.private_key) {
    throw new Error('Invalid GOOGLE_SERVICE_ACCOUNT_JSON: missing client_email or private_key');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const headerB64 = base64UrlEncodeString(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimB64 = base64UrlEncodeString(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: 'https://oauth2.googleapis.com/token',
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );
  const signingInput = `${headerB64}.${claimB64}`;

  const privateKey = await importPkcs8PrivateKey(sa.private_key);
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    privateKey,
    new TextEncoder().encode(signingInput)
  );
  const jwt = `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(signature))}`;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }).toString(),
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text();
    throw new Error(`Google OAuth token exchange failed (${tokenRes.status}): ${errText.slice(0, 300)}`);
  }

  const tokenJson = await tokenRes.json();
  cachedGoogleToken = {
    accessToken: tokenJson.access_token,
    expiresAtMs: Date.now() + Math.max(60, (tokenJson.expires_in || 3600) - 90) * 1000,
  };
  return cachedGoogleToken.accessToken;
}

async function readRestaurantsSheet(accessToken, sheetId) {
  const range = encodeURIComponent(`${RESTAURANTS_TAB}!A1:Z`);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
    sheetId
  )}/values/${range}`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google Sheets read failed (${res.status}): ${errText.slice(0, 300)}`);
  }

  const data = await res.json();
  const values = Array.isArray(data.values) ? data.values : [];
  const headerRow = values[0] || [];
  const cols = resolveRestaurantColumns(headerRow);

  const rows = [];
  for (let i = 1; i < values.length; i += 1) {
    const raw = values[i] || [];
    const hasAnyValue = raw.some((cell) => String(cell || '').trim() !== '');
    if (!hasAnyValue) continue;

    const getVal = (field) => {
      const idx = cols[field];
      return idx !== undefined && idx >= 0 && idx < raw.length
        ? String(raw[idx] ?? '').trim()
        : '';
    };

    rows.push({
      rowNumber: i + 1,
      id: getVal('id'),
      restaurant: getVal('restaurant'),
      active: getVal('active'),
      authorizedPhone: getVal('authorizedPhone'),
      category: getVal('category'),
      town: getVal('town'),
      address: getVal('address'),
      todaySpecial: getVal('todaySpecial'),
      description: getVal('description'),
      price: getVal('price'),
      regularPrice: getVal('regularPrice'),
      validHours: getVal('validHours'),
      hoursLabel: getVal('hoursLabel'),
      badge: getVal('badge'),
      featured: getVal('featured'),
      soldOut: getVal('soldOut'),
      updatedDate: getVal('updatedDate'),
      approvalStatus: getVal('approvalStatus'),
      pendingDealJson: getVal('pendingDealJson'),
      pendingImageUrl: getVal('pendingImageUrl'),
      imageUrl: getVal('imageUrl'),
    });
  }

  return { cols, rows };
}

function resolveRestaurantColumns(headerRow) {
  const normToIdx = new Map();
  headerRow.forEach((h, idx) => {
    const key = String(h || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (key && !normToIdx.has(key)) {
      normToIdx.set(key, idx);
    }
  });

  const findCol = (aliases, fallbackIdx = -1) => {
    for (const alias of aliases) {
      if (normToIdx.has(alias)) return normToIdx.get(alias);
    }
    return fallbackIdx;
  };

  return {
    id: findCol(['id', 'deal_id', 'restaurant_id', 'slug']),
    restaurant: findCol(['restaurant', 'restaurant_name', 'business_name', 'business', 'name']),
    active: findCol(['active', 'status', 'is_active', 'account_status']),
    authorizedPhone: findCol(['authorized_phone', 'phone', 'owner_phone', 'mobile_phone', 'sms_phone']),
    category: findCol(['category', 'cuisine', 'cuisine_category', 'section']),
    town: findCol(['town', 'city']),
    address: findCol(['address', 'street_address', 'location']),
    todaySpecial: findCol(['today_special', 'special_title', 'special', 'deal_title', 'title']),
    description: findCol(['description', 'details', 'special_description']),
    price: findCol(['price', 'deal_price', 'special_price']),
    regularPrice: findCol(['regular_price', 'reg_price', 'original_price']),
    validHours: findCol(['valid_hours', 'hours', 'lunch_hours']),
    hoursLabel: findCol(['hours_label']),
    badge: findCol(['badge', 'tag']),
    featured: findCol(['featured', 'pinned']),
    soldOut: findCol(['sold_out', 'is_sold_out']),
    updatedDate: findCol(['updated_date', 'last_updated', 'updated_at', 'date']),
    approvalStatus: findCol(['approval_status'], FIXED_COL_FALLBACKS.approvalStatus),
    pendingDealJson: findCol(['pending_deal_json'], FIXED_COL_FALLBACKS.pendingDealJson),
    pendingImageUrl: findCol(['pending_image_url'], FIXED_COL_FALLBACKS.pendingImageUrl),
    imageUrl: findCol(['image_url', 'photo_url', 'image'], FIXED_COL_FALLBACKS.imageUrl),
  };
}

function pushCellUpdate(updates, cols, rowNumber, field, value) {
  const colIdx = cols[field];
  if (colIdx === undefined || colIdx < 0) return;
  const colLetter = colIndexToLetter(colIdx);
  updates.push({
    range: `${RESTAURANTS_TAB}!${colLetter}${rowNumber}`,
    values: [[value]],
  });
}

async function batchUpdateSheetCells(accessToken, sheetId, dataUpdates) {
  if (!dataUpdates.length) return;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
    sheetId
  )}/values:batchUpdate`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      valueInputOption: 'USER_ENTERED',
      data: dataUpdates,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google Sheets batchUpdate failed (${res.status}): ${errText.slice(0, 300)}`);
  }
}

async function appendSmsLog(
  accessToken,
  sheetId,
  { from, restaurant, action, status, inboundBody, outboundSummary, mediaUrl = '', messageSid = '' }
) {
  try {
    const range = encodeURIComponent(`${SMS_LOG_TAB}!A:I`);
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      sheetId
    )}/values/${range}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;

    const timestampET = new Date().toLocaleString('en-US', {
      timeZone: 'America/New_York',
      hour12: true,
    });

    await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        values: [
          [
            timestampET,
            from || '',
            restaurant || '',
            action || '',
            status || '',
            inboundBody || '',
            outboundSummary || '',
            mediaUrl || '',
            messageSid || '',
          ],
        ],
      }),
    });
  } catch (err) {
    console.warn('SMS_Ingestion_Log append failed (non-fatal):', err);
  }
}

/* ============================================================================
 * 7. UTILITY HELPERS
 * ========================================================================== */

function isRowActive(row) {
  const val = String(row.active || '').trim().toLowerCase();
  return val === 'active' || val === 'true' || val === 'yes' || val === '1';
}

function parseBool(val) {
  const s = String(val ?? '').trim().toLowerCase();
  return s === 'true' || s === 'yes' || s === '1';
}

function parseNumber(val) {
  if (typeof val === 'number' && !Number.isNaN(val)) return val;
  const cleaned = String(val ?? '').replace(/[^0-9.]/g, '');
  const parsed = parseFloat(cleaned);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function formatSheetPrice(val) {
  const num = parseNumber(val);
  return num > 0 ? num.toFixed(2) : '';
}

function formatDisplayPrice(val) {
  const num = parseNumber(val);
  if (num >= 20 && Number.isInteger(num)) {
    return `$${num.toLocaleString('en-US')}`;
  }
  return `$${num.toFixed(2)}`;
}

function normalizeCategory(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return 'American Diner';
  const exact = SITE_CATEGORIES.find(
    (c) => c.toLowerCase() === trimmed.toLowerCase()
  );
  if (exact) return exact;

  const lower = trimmed.toLowerCase();
  if (lower.includes('bbq') || lower.includes('smoke')) return 'BBQ';
  if (lower.includes('pizza') || lower.includes('italian')) return 'Pizza & Italian';
  if (lower.includes('taco') || lower.includes('mex') || lower.includes('coastal')) return 'Tacos & Coastal';
  if (lower.includes('burger') || lower.includes('fries')) return 'Hamburgers & Fries';
  if (lower.includes('sushi') || lower.includes('asian') || lower.includes('thai') || lower.includes('chinese')) return 'Asian & Sushi';
  if (lower.includes('indian') || lower.includes('curry')) return 'Indian Food';
  if (lower.includes('golf')) return 'Golf';
  if (lower.includes('cloth') || lower.includes('apparel') || lower.includes('boutique')) return 'Clothes';
  if (lower.includes('real estate') || lower.includes('home') || lower.includes('staging')) return 'Real Estate';
  if (lower.includes('electron') || lower.includes('tech') || lower.includes('phone')) return 'Electronics';
  if (lower.includes('scallop')) return 'Scalloping';
  if (lower.includes('snorkel')) return 'Snorkelling';
  if (lower.includes('paddle')) return 'Paddleboarding';
  if (lower.includes('fish') || lower.includes('charter')) return 'Fishing';
  if (lower.includes('boat') || lower.includes('pontoon')) return 'Boat Experiences';
  if (lower.includes('tour')) return 'Tours';
  if (lower.includes('experience') || lower.includes('airboat')) return 'Experiences';
  return 'American Diner';
}

function extractAuthorizedPhones(raw) {
  return String(raw || '')
    .split(/[,;/|]+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function normalizePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    return digits.slice(1);
  }
  return digits.slice(-10);
}

function getTodayDateET() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const d = parts.find((p) => p.type === 'day')?.value;
  return `${y}-${m}-${d}`;
}

function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'deal';
}

function colIndexToLetter(index) {
  let n = index + 1;
  let result = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

function base64UrlEncodeString(str) {
  return base64UrlEncodeBytes(new TextEncoder().encode(str));
}

function base64UrlEncodeBytes(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function importPkcs8PrivateKey(pem) {
  const normalizedPem = pem.replace(/\\n/g, '\n');
  const b64 = normalizedPem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  const der = base64ToBytes(b64);
  return crypto.subtle.importKey(
    'pkcs8',
    der.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
}
