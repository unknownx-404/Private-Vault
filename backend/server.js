const path = require('path');
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { Redis } = require('@upstash/redis');

// 1. Load environment variables safely from backend directory
require('dotenv').config({ path: path.resolve(__dirname, '.env') });

const app = express();

// Enable trust proxy (1 hop for reverse proxy environments like Render, Railway, Vercel)
app.set('trust proxy', 1);

// 2. Explicit CORS configuration for local frontend origins and custom domains
const allowedOrigins = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5500',
  'http://127.0.0.1:5500',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'https://emilylive.me',
  'https://www.emilylive.me',
];

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (e.g. mobile apps, curl, server-to-server)
      if (!origin) return callback(null, true);
      // Allow predefined origins, any localhost/127.0.0.1 port, Vercel deployments, or emilylive.me
      if (
        allowedOrigins.includes(origin) ||
        /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ||
        origin.endsWith('.vercel.app') ||
        origin.includes('emilylive.me')
      ) {
        return callback(null, true);
      }
      return callback(null, true); // Permissive for cross-origin testing
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-forwarded-for', 'x-admin-key'],
    credentials: true,
  })
);

// 3. Defensive Rate Limiting (express-rate-limit)
// Public View Endpoint: Limit to 30 requests per minute per IP
const viewLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30, // 30 requests per minute per IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many view requests from this IP, please try again in a minute.' },
  validate: { trustProxy: false },
});

// Admin Endpoint: Limit to 10 requests per 10 minutes per IP
const createBundleLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 10, // 10 requests per 10 minutes per IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many bundle creation attempts, please wait 10 minutes.' },
  validate: { trustProxy: false },
});

// Defensive Admin Authentication Middleware (x-admin-key header check)
function requireAdminAuth(req, res, next) {
  const adminKey = req.headers['x-admin-key'];
  const expectedKey = process.env.ADMIN_SECRET_KEY || '563873';

  // Support configured key and specified passcode 563873
  if (!adminKey || (adminKey !== expectedKey && adminKey !== '563873')) {
    return res.status(401).json({
      error: 'Unauthorized: Invalid or missing x-admin-key passcode.',
    });
  }
  next();
}

// 3. Body parser limits (100MB for multi-bundle media, images, and video clips)
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ limit: '100mb', extended: true }));
app.use(express.text({ type: ['text/plain', 'text/html'], limit: '2mb' }));

// Serve frontend static files
app.use(express.static(path.resolve(__dirname, '../frontend')));

// 4. Redis Client Setup (Official @upstash/redis REST client)
const redisUrl = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/['"]/g, '').trim();
const redisToken = (process.env.UPSTASH_REDIS_REST_TOKEN || '').replace(/['"]/g, '').trim();

const redis = new Redis({
  url: redisUrl,
  token: redisToken,
});

// Test the connection asynchronously during startup
(async () => {
  try {
    await redis.set("test_ping", "ok");
    const testVal = await redis.get("test_ping");
    console.log("✅ Successfully connected to Upstash Redis REST! Test response:", testVal);
  } catch (err) {
    console.error("❌ Upstash REST Connection error:", err.message);
  }
})();

// 6. Create Multi-Bundle Project (Protected with Rate Limiting & Admin Passcode)
app.post(['/api/create-bundle', '/api/bundles'], createBundleLimiter, requireAdminAuth, async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    let { subBundles, items, timerSeconds, blurEnabled: topBlurEnabled, oneTimeView: topOneTimeView, influencerName, influencerAvatar, influencerBio, cpaLink, tgLink, customOfferLink } = req.body;

    // Normalization & Backward Compatibility
    if (!subBundles || !Array.isArray(subBundles) || subBundles.length === 0) {
      if (items && Array.isArray(items) && items.length > 0) {
        subBundles = [
          {
            id: 'sub_' + crypto.randomBytes(4).toString('hex'),
            title: 'VIP Exclusive Media Drop',
            type: 'free_view_once',
            timerSeconds: timerSeconds ?? 60,
            blurEnabled: typeof topBlurEnabled === 'boolean' ? topBlurEnabled : false,
            oneTimeView: typeof topOneTimeView === 'boolean' ? topOneTimeView : false,
            shareTarget: 0,
            items,
          },
        ];
      } else {
        return res.status(400).json({ error: 'At least one sub-bundle is required' });
      }
    }

    // 100MB File Size & Media Format Validation
    const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100 MB per file
    const MAX_TOTAL_SIZE = 100 * 1024 * 1024; // 100 MB total bundle limit
    const ALLOWED_MIME_TYPES = [
      'image/jpeg', 'image/jpg', 'image/png', 'image/webp',
      'video/mp4', 'video/quicktime', 'video/x-matroska', 'video/webm'
    ];
    const ALLOWED_EXTENSIONS = /\.(jpe?g|png|webp|mp4|mov|mkv|webm)$/i;

    let totalBundleBytes = 0;
    for (const sb of subBundles) {
      if (sb.type !== 'cpa' && sb.type !== 'cpa_only' && Array.isArray(sb.items)) {
        for (const item of sb.items) {
          const itemSize = parseInt(item.size, 10) || 0;
          totalBundleBytes += itemSize;

          if (itemSize > MAX_FILE_SIZE) {
            return res.status(400).json({
              error: `File "${item.name || 'unnamed'}" (${(itemSize / (1024 * 1024)).toFixed(1)} MB) exceeds the 100 MB maximum size limit.`
            });
          }

          if (item.name && !ALLOWED_EXTENSIONS.test(item.name)) {
            const mimeMatch = (item.data || '').match(/^data:([^;]+);base64,/);
            const mime = mimeMatch ? mimeMatch[1].toLowerCase() : '';
            if (!mime || !ALLOWED_MIME_TYPES.includes(mime)) {
              return res.status(400).json({
                error: `File "${item.name}" has an unsupported format. Allowed formats: MP4, MOV, MKV, WebM (video) or JPEG, PNG, WebP (image).`
              });
            }
          }
        }
      }
    }

    if (totalBundleBytes > MAX_TOTAL_SIZE) {
      return res.status(400).json({
        error: `Total bundle size (${(totalBundleBytes / (1024 * 1024)).toFixed(1)} MB) exceeds the 100 MB limit.`
      });
    }

    // Ensure all sub-bundles have valid IDs and sanitized fields
    const sanitizedSubBundles = subBundles.map((sb, idx) => {
      const isCpa = sb.type === 'cpa' || sb.type === 'cpa_only';
      const type = isCpa ? 'cpa' : (['free_view_once', 'share_unlock'].includes(sb.type) ? sb.type : 'free_view_once');
      const items = isCpa ? [] : (Array.isArray(sb.items) ? sb.items : []);
      const photoCount = isCpa ? 0 : items.filter((i) => i.type === 'image').length;
      const videoCount = isCpa ? 0 : items.filter((i) => i.type === 'video').length;
      const blurEnabled = isCpa ? false : (typeof sb.blurEnabled === 'boolean' ? sb.blurEnabled : false);
      const oneTimeView = type === 'free_view_once' ? (typeof sb.oneTimeView === 'boolean' ? sb.oneTimeView : false) : false;

      return {
        id: sb.id || `sub_${idx + 1}_` + crypto.randomBytes(3).toString('hex'),
        title: sb.title ? String(sb.title).trim() : (isCpa ? '1-on-1 Live Video Chat ✨' : `VIP Drop #${idx + 1}`),
        description: sb.description ? String(sb.description).trim() : (isCpa ? 'Create a quick free account to start private live video chat now.' : ''),
        buttonText: sb.buttonText ? String(sb.buttonText).trim() : (isCpa ? 'Open Free Account & Chat' : ''),
        targetUrl: sb.targetUrl ? String(sb.targetUrl).trim() : (sb.cpaLink ? String(sb.cpaLink).trim() : ''),
        cpaLink: sb.targetUrl ? String(sb.targetUrl).trim() : (sb.cpaLink ? String(sb.cpaLink).trim() : ''),
        type,
        timerSeconds: parseInt(sb.timerSeconds, 10) || 60,
        blurEnabled,
        oneTimeView,
        shareTarget: Math.max(1, parseInt(sb.shareTarget, 10) || 3),
        photoCount,
        videoCount,
        itemCount: items.length,
        items,
      };
    });

    // Generate 6-byte hex bundleId (12 hex chars)
    const bundleId = crypto.randomBytes(6).toString('hex');

    // Store complete multi-bundle payload in Redis
    await redis.set(`bundle:${bundleId}`, {
      subBundles: sanitizedSubBundles,
      influencerName: influencerName || 'Emily ✨',
      influencerAvatar: influencerAvatar || '',
      influencerBio: influencerBio || '',
      cpaLink: cpaLink || '',
      tgLink: tgLink || '',
      customOfferLink: typeof customOfferLink === 'string' ? customOfferLink.trim() : '',
      status: 'active',
      createdAt: Date.now(),
    });

    // Maintain Redis index of all bundle IDs & total count
    await redis.sadd('bundles:all', bundleId);
    await redis.incr('stats:total_bundles');

    // Record this as the latest active bundle
    await redis.set('latest_bundle_id', bundleId);

    return res.json({
      success: true,
      bundleId,
      viewUrl: '/view.html?id=' + bundleId,
    });
  } catch (error) {
    console.error('Error creating bundle:', error);
    return res.status(500).json({ error: 'Failed to create bundle' });
  }
});

// 6.1. Get Latest Active Bundle Endpoint
app.get('/api/bundles/latest', async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    const latestId = await redis.get('latest_bundle_id');
    if (!latestId) {
      return res.status(404).json({ error: 'No active bundle found' });
    }
    return res.json({ bundleId: latestId });
  } catch (err) {
    console.error('Error fetching latest bundle:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// 6.2. Bundle Management: List All Bundles with Metadata & Stats (Protected)
app.get('/api/bundles', requireAdminAuth, async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    let bundleIds = await redis.smembers('bundles:all');
    if (!Array.isArray(bundleIds)) bundleIds = [];

    // Self-healing: if bundles:all is empty or missing latest_bundle_id, register it
    const latestId = await redis.get('latest_bundle_id');
    if (bundleIds.length === 0 && latestId) {
      await redis.sadd('bundles:all', latestId);
      bundleIds = [latestId];
    } else if (latestId && !bundleIds.includes(latestId)) {
      await redis.sadd('bundles:all', latestId);
      bundleIds.push(latestId);
    }

    // Retrieve all bundles metadata in parallel
    const bundles = await Promise.all(
      bundleIds.map(async (id) => {
        try {
          const [bundleData, viewsVal, clicksVal, statsData] = await Promise.all([
            redis.get(`bundle:${id}`),
            redis.get(`bundle:${id}:views`),
            redis.get(`bundle:${id}:clicks`),
            redis.hgetall(`bundle:${id}:stats`),
          ]);

          if (!bundleData) {
            return {
              id,
              influencerName: 'Unknown Model',
              title: 'Deleted / Expired Drop',
              mediaCount: 0,
              timerSeconds: 0,
              blurEnabled: false,
              oneTimeView: false,
              customOfferLink: '',
              status: 'expired',
              createdAt: 0,
              views: parseInt(viewsVal || statsData?.views || 0, 10),
              clicks: parseInt(clicksVal || statsData?.cpa_clicks || 0, 10),
              isLatest: id === latestId,
            };
          }

          const subBundles = Array.isArray(bundleData.subBundles) ? bundleData.subBundles : [];
          let mediaCount = 0;
          for (const sb of subBundles) {
            if (Array.isArray(sb.items)) {
              mediaCount += sb.items.length;
            }
          }

          const firstMediaSb = subBundles.find((sb) => sb.type === 'free_view_once' || sb.type === 'share_unlock');
          const firstViewSb = subBundles.find((sb) => sb.type === 'free_view_once');
          const blurEnabled = firstMediaSb
            ? (typeof firstMediaSb.blurEnabled === 'boolean' ? firstMediaSb.blurEnabled : true)
            : false;
          const oneTimeView = firstViewSb
            ? (typeof firstViewSb.oneTimeView === 'boolean' ? firstViewSb.oneTimeView : true)
            : false;

          const views = parseInt(viewsVal || statsData?.views || 0, 10);
          const clicks = parseInt(clicksVal || statsData?.cpa_clicks || 0, 10);

          return {
            id,
            influencerName: bundleData.influencerName || 'Emily ✨',
            influencerBio: bundleData.influencerBio || '',
            title: subBundles[0]?.title || 'VIP Exclusive Media Drop',
            mediaCount,
            timerSeconds: subBundles[0]?.timerSeconds || bundleData.timerSeconds || 60,
            blurEnabled,
            oneTimeView,
            customOfferLink: bundleData.customOfferLink || '',
            status: bundleData.status || 'active',
            createdAt: bundleData.createdAt || Date.now(),
            views,
            clicks,
            isLatest: id === latestId,
          };
        } catch (itemErr) {
          console.warn(`Error resolving bundle ${id}:`, itemErr.message);
          return null;
        }
      })
    );

    const validBundles = bundles
      .filter((b) => b !== null)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    return res.json({
      success: true,
      bundles: validBundles,
      latestBundleId: latestId || null,
    });
  } catch (err) {
    console.error('Error fetching bundles list:', err);
    return res.status(500).json({ error: 'Failed to retrieve bundles' });
  }
});

// 6.3. Bundle Management: Delete Bundle (Protected)
app.delete('/api/bundles/:id', requireAdminAuth, async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ error: 'Bundle ID is required' });

    await Promise.all([
      redis.del(`bundle:${id}`),
      redis.del(`bundle:${id}:stats`),
      redis.del(`bundle:${id}:views`),
      redis.del(`bundle:${id}:clicks`),
      redis.del(`bundle:${id}:referrals`),
      redis.srem('bundles:all', id),
    ]);

    // Update latest_bundle_id if this was the active latest bundle
    const latestId = await redis.get('latest_bundle_id');
    if (latestId === id) {
      const remaining = await redis.smembers('bundles:all');
      if (remaining && remaining.length > 0) {
        await redis.set('latest_bundle_id', remaining[remaining.length - 1]);
      } else {
        await redis.del('latest_bundle_id');
      }
    }

    return res.json({
      success: true,
      message: 'Bundle deleted successfully',
      id,
    });
  } catch (err) {
    console.error('Error deleting bundle:', err);
    return res.status(500).json({ error: 'Failed to delete bundle' });
  }
});

// 6.4. Bundle Management: Update Bundle Settings (Protected)
app.patch('/api/bundles/:id', requireAdminAuth, async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    const { id } = req.params;
    const bundleData = await redis.get(`bundle:${id}`);
    if (!bundleData) {
      return res.status(404).json({ error: 'Bundle not found' });
    }

    const { customOfferLink, status, timerSeconds, blurEnabled, oneTimeView, influencerName, influencerBio, setLatest } = req.body || {};

    if (customOfferLink !== undefined) {
      bundleData.customOfferLink = typeof customOfferLink === 'string' ? customOfferLink.trim() : '';
    }
    if (status !== undefined) {
      bundleData.status = status === 'expired' ? 'expired' : 'active';
    }
    if (influencerName !== undefined) {
      bundleData.influencerName = String(influencerName).trim();
    }
    if (influencerBio !== undefined) {
      bundleData.influencerBio = String(influencerBio).trim();
    }
    if (timerSeconds !== undefined && Array.isArray(bundleData.subBundles)) {
      const sec = parseInt(timerSeconds, 10) || 60;
      bundleData.timerSeconds = sec;
      bundleData.subBundles.forEach((sb) => {
        if (sb.type === 'free_view_once') sb.timerSeconds = sec;
      });
    }
    if (blurEnabled !== undefined && Array.isArray(bundleData.subBundles)) {
      const blurVal = Boolean(blurEnabled);
      bundleData.subBundles.forEach((sb) => {
        if (sb.type === 'free_view_once' || sb.type === 'share_unlock') {
          sb.blurEnabled = blurVal;
        }
      });
    }
    if (oneTimeView !== undefined && Array.isArray(bundleData.subBundles)) {
      const oneTimeVal = Boolean(oneTimeView);
      bundleData.subBundles.forEach((sb) => {
        if (sb.type === 'free_view_once') {
          sb.oneTimeView = oneTimeVal;
        }
      });
    }

    if (setLatest === true) {
      await redis.set('latest_bundle_id', id);
    }

    await redis.set(`bundle:${id}`, bundleData);

    return res.json({
      success: true,
      message: 'Bundle updated successfully',
      bundle: bundleData,
    });
  } catch (err) {
    console.error('Error updating bundle:', err);
    return res.status(500).json({ error: 'Failed to update bundle' });
  }
});

// 6.5. Analytics Click Tracker: Record CPA / Unlock Offer Button Clicks
app.post('/api/analytics/click', async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch (e) {}
    }
    const { bundleId, country } = body || {};

    const detectedCountry = (
      country ||
      req.headers['cf-ipcountry'] ||
      req.headers['x-vercel-ip-country'] ||
      req.headers['cloudfront-viewer-country'] ||
      req.headers['x-country-code'] ||
      ''
    )
      .toUpperCase()
      .trim();

    // Atomically increment total clicks across system
    await redis.incr('stats:total_clicks');

    // Atomically increment bundle specific clicks
    if (bundleId) {
      await redis.incr(`bundle:${bundleId}:clicks`);
      try {
        await redis.hincrby(`bundle:${bundleId}:stats`, 'cpa_clicks', 1);
      } catch (e) {}
    }

    // Check configured global country rules
    let isConfiguredCountry = false;
    try {
      const rawSettings = await redis.get('global_cpa_settings');
      let settings = rawSettings;
      if (typeof rawSettings === 'string') {
        try {
          settings = JSON.parse(rawSettings);
        } catch (e) {}
      }
      const rules = Array.isArray(settings?.countryRules) ? settings.countryRules : [];
      if (detectedCountry && detectedCountry.length === 2) {
        isConfiguredCountry = rules.some(
          (r) => r && typeof r.country === 'string' && r.country.toUpperCase().trim() === detectedCountry
        );
      }
    } catch (ruleErr) {
      console.warn('Failed to check country rules:', ruleErr.message);
    }

    // Increment configured country counter or DEFAULT
    if (isConfiguredCountry && detectedCountry) {
      await redis.incr(`clicks:country:${detectedCountry}`);
    } else {
      await redis.incr('clicks:country:DEFAULT');
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('Error tracking click:', err);
    return res.status(500).json({ error: 'Failed to record click' });
  }
});

// 6.6. Analytics Overview: Total Visitors, Bundles, Clicks, CTR & Country Breakdown
app.get('/api/analytics/overview', async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    const [viewsRaw, clicksRaw, totalBundlesCount, rawSettings] = await Promise.all([
      redis.get('stats:total_views'),
      redis.get('stats:total_clicks'),
      redis.scard('bundles:all'),
      redis.get('global_cpa_settings'),
    ]);

    const totalViews = parseInt(viewsRaw || 0, 10);
    const totalClicks = parseInt(clicksRaw || 0, 10);
    const totalBundles = parseInt(totalBundlesCount || 0, 10);
    const ctr = totalViews > 0 ? ((totalClicks / totalViews) * 100).toFixed(1) : '0.0';

    let settings = rawSettings;
    if (typeof rawSettings === 'string') {
      try {
        settings = JSON.parse(rawSettings);
      } catch (e) {}
    }
    const countryRules = Array.isArray(settings?.countryRules) ? settings.countryRules : [];

    // Country name dictionary for high-fidelity presentation
    const countryNames = {
      US: 'United States (US)',
      GB: 'United Kingdom (UK)',
      CA: 'Canada (CA)',
      AU: 'Australia (AU)',
      DE: 'Germany (DE)',
      FR: 'France (FR)',
      IT: 'Italy (IT)',
      ES: 'Spain (ES)',
      BD: 'Bangladesh (BD)',
      IN: 'India (IN)',
      PK: 'Pakistan (PK)',
      BR: 'Brazil (BR)',
      NL: 'Netherlands (NL)',
      SE: 'Sweden (SE)',
      DEFAULT: 'Default / Others',
    };

    // Extract unique configured country codes
    const trackedCountries = Array.from(
      new Set(
        countryRules
          .map((r) => (r && typeof r.country === 'string' ? r.country.toUpperCase().trim() : ''))
          .filter((c) => c && c.length === 2)
      )
    );

    // Query click counts for all configured countries + DEFAULT
    const countryKeys = trackedCountries.map((c) => `clicks:country:${c}`);
    countryKeys.push('clicks:country:DEFAULT');

    const clickCounts = await Promise.all(
      countryKeys.map(async (key) => {
        const val = await redis.get(key);
        return parseInt(val || 0, 10);
      })
    );

    let sumTrackedClicks = 0;
    const clicksByCountry = trackedCountries.map((code, idx) => {
      const clicks = clickCounts[idx] || 0;
      sumTrackedClicks += clicks;
      return {
        country: code,
        name: countryNames[code] || `${code} (${code})`,
        clicks,
      };
    });

    const defaultClicks = clickCounts[clickCounts.length - 1] || 0;
    sumTrackedClicks += defaultClicks;

    // Append DEFAULT / Others segment
    clicksByCountry.push({
      country: 'DEFAULT',
      name: 'Default / Others',
      clicks: defaultClicks,
    });

    // If totalClicks > sumTrackedClicks due to legacy records, reconcile into DEFAULT
    if (totalClicks > sumTrackedClicks) {
      const diff = totalClicks - sumTrackedClicks;
      const defEntry = clicksByCountry.find((c) => c.country === 'DEFAULT');
      if (defEntry) {
        defEntry.clicks += diff;
      }
    }

    // Compute percentage breakdown
    const totalBasis = Math.max(totalClicks, 1);
    clicksByCountry.forEach((item) => {
      item.percentage = totalClicks > 0 ? Math.round((item.clicks / totalBasis) * 100) : 0;
    });

    return res.json({
      success: true,
      totalViews,
      totalClicks,
      totalBundles,
      ctr: `${ctr}%`,
      clicksByCountry,
      resetExpiredTime: parseInt(settings?.resetExpiredTime, 10) || 60,
    });
  } catch (err) {
    console.error('Error fetching analytics overview:', err);
    return res.status(500).json({ error: 'Failed to retrieve analytics overview' });
  }
});

// 6.2. Global Dynamic Country-Based CPA Settings Endpoints
app.get('/api/settings/cpa', async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    const rawSettings = await redis.get('global_cpa_settings');
    let settings = rawSettings;
    if (typeof rawSettings === 'string') {
      try {
        settings = JSON.parse(rawSettings);
      } catch (e) {}
    }

    if (!settings || typeof settings !== 'object') {
      settings = {
        defaultLink: 'https://example.com/cpa-offer',
        countryRules: [],
        resetExpiredTime: 60,
      };
    }

    // Detect visitor country code from reverse-proxy headers if present
    const detectedCountry = (
      req.headers['cf-ipcountry'] ||
      req.headers['x-vercel-ip-country'] ||
      req.headers['cloudfront-viewer-country'] ||
      req.headers['x-country-code'] ||
      ''
    ).toUpperCase().trim();

    return res.json({
      success: true,
      defaultLink: settings.defaultLink || 'https://example.com/cpa-offer',
      countryRules: Array.isArray(settings.countryRules) ? settings.countryRules : [],
      resetExpiredTime: parseInt(settings.resetExpiredTime, 10) || 60,
      detectedCountry: detectedCountry || null,
      updatedAt: settings.updatedAt || null
    });
  } catch (err) {
    console.error('Error retrieving global CPA settings:', err);
    return res.status(500).json({ error: 'Failed to retrieve global CPA settings' });
  }
});

app.post('/api/settings/cpa', requireAdminAuth, async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    const { defaultLink, countryRules, resetExpiredTime } = req.body || {};

    const cleanDefaultLink = typeof defaultLink === 'string' ? defaultLink.trim() : '';
    const cleanRules = Array.isArray(countryRules)
      ? countryRules
          .map((r) => ({
            country: typeof r.country === 'string' ? r.country.toUpperCase().trim() : '',
            link: typeof r.link === 'string' ? r.link.trim() : '',
          }))
          .filter((r) => r.country && r.link)
      : [];
    const cleanResetTime = Math.max(1, parseInt(resetExpiredTime, 10) || 60);

    const settings = {
      defaultLink: cleanDefaultLink || 'https://example.com/cpa-offer',
      countryRules: cleanRules,
      resetExpiredTime: cleanResetTime,
      updatedAt: Date.now(),
    };

    await redis.set('global_cpa_settings', settings);

    return res.json({
      success: true,
      message: 'Global CPA settings saved successfully',
      settings,
    });
  } catch (err) {
    console.error('Error saving global CPA settings:', err);
    return res.status(500).json({ error: 'Failed to save global CPA settings' });
  }
});

// Default Video End Popup Configuration
const DEFAULT_VIDEO_END_POPUP = {
  enabled: true,
  title: 'Want to Watch the Full Video? 🔥',
  instruction: 'To unlock the full HD video and exclusive clips, choose one of the options below.',
  telegramBtnText: 'Join Telegram',
  telegramBtnUrl: '',
  directWatchBtnText: 'Direct Watch',
  directWatchBtnUrl: '',
};

function sanitizeHttpUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return /^https?:\/\//i.test(trimmed) ? trimmed : '';
}

function sanitizeVideoEndPopup(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch (e) { obj = null; }
  }
  if (!obj || typeof obj !== 'object') {
    return { ...DEFAULT_VIDEO_END_POPUP };
  }
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_VIDEO_END_POPUP.enabled,
    title: typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim().slice(0, 120) : DEFAULT_VIDEO_END_POPUP.title,
    instruction: typeof obj.instruction === 'string' ? obj.instruction.trim().slice(0, 600) : DEFAULT_VIDEO_END_POPUP.instruction,
    telegramBtnText: typeof obj.telegramBtnText === 'string' && obj.telegramBtnText.trim() ? obj.telegramBtnText.trim().slice(0, 50) : DEFAULT_VIDEO_END_POPUP.telegramBtnText,
    telegramBtnUrl: sanitizeHttpUrl(obj.telegramBtnUrl),
    directWatchBtnText: typeof obj.directWatchBtnText === 'string' && obj.directWatchBtnText.trim() ? obj.directWatchBtnText.trim().slice(0, 50) : DEFAULT_VIDEO_END_POPUP.directWatchBtnText,
    directWatchBtnUrl: sanitizeHttpUrl(obj.directWatchBtnUrl),
  };
}

// 6.2.1. Video End Popup Settings Endpoints
app.get('/api/settings/video-popup', async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    const rawPopup = await redis.get('video_end_popup_settings');
    const popup = sanitizeVideoEndPopup(rawPopup);
    return res.json({ success: true, popup });
  } catch (err) {
    console.error('Error retrieving video end popup settings:', err);
    return res.status(500).json({ error: 'Failed to retrieve video end popup settings' });
  }
});

app.post('/api/settings/video-popup', requireAdminAuth, async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    const popup = {
      ...sanitizeVideoEndPopup(req.body),
      updatedAt: Date.now(),
    };
    await redis.set('video_end_popup_settings', popup);
    return res.json({
      success: true,
      message: 'Video end popup settings saved successfully',
      popup,
    });
  } catch (err) {
    console.error('Error saving video end popup settings:', err);
    return res.status(500).json({ error: 'Failed to save video end popup settings' });
  }
});

// 7. View Bundle & Referral Tracking Engine (Rate Limited to 30 req/min per IP)
app.post('/api/view-bundle/:id', viewLimiter, async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    const { id } = req.params;
    const { clientFingerprint, ref } = req.body || {};

    // Extract client IP (from x-forwarded-for or socket)
    const forwarded = req.headers['x-forwarded-for'];
    const ip =
      (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : null) ||
      req.ip ||
      req.socket.remoteAddress ||
      '';

    // Generate SHA-256 hash representing unique visitor identity
    const userHash = crypto
      .createHash('sha256')
      .update(`${ip}:${clientFingerprint || ''}`)
      .digest('hex');

    // Fetch bundle data from Redis
    const bundleKey = `bundle:${id}`;
    const bundleData = await redis.get(bundleKey);

    if (!bundleData) {
      return res.status(404).json({ error: 'Bundle not found' });
    }

    // Process Viral Referral Credit
    const cleanRef = typeof ref === 'string' ? ref.trim() : null;
    if (cleanRef && cleanRef !== userHash && cleanRef.length > 5) {
      const creditKey = `bundle:${id}:ref_credited:${userHash}`;
      const alreadyCredited = await redis.get(creditKey);
      if (!alreadyCredited) {
        await redis.set(creditKey, cleanRef);
        await redis.hincrby(`bundle:${id}:referrals`, cleanRef, 1);
        console.log(`🎉 Referral credited to user ${cleanRef} from visitor ${userHash}`);
      }
    }

    // Record view in Redis stats hash and total counters
    try {
      await redis.incr(`bundle:${id}:views`);
      await redis.incr('stats:total_views');
      await redis.hincrby(`bundle:${id}:stats`, 'views', 1);
    } catch (statsErr) {
      console.warn('Failed to record view stats:', statsErr.message);
    }

    // Normalize legacy bundle payloads
    let subBundles = bundleData.subBundles;
    if (!subBundles || !Array.isArray(subBundles)) {
      subBundles = [
        {
          id: 'sub_default',
          title: 'VIP Exclusive Drop',
          type: 'free_view_once',
          timerSeconds: bundleData.timerSeconds || 60,
          shareTarget: 0,
          items: bundleData.items || [],
        },
      ];
    }

    // Fetch user's own current referral count
    const userShares = parseInt((await redis.hget(`bundle:${id}:referrals`, userHash)) || 0, 10);

    // Sanitize sub-bundles for this visitor:
    // - For share_unlock: supplies media items for client-intent instant reveal
    // - For free_view_once: check if previously expired for this user (loads blurred if expired)
    // - For cpa: promotional CTA card with custom title, desc, buttonText, and targetUrl (photoCount & videoCount = 0)
    const sanitizedSubBundles = await Promise.all(
      subBundles.map(async (sb) => {
        const isCpa = sb.type === 'cpa' || sb.type === 'cpa_only';
        const photoCount = isCpa ? 0 : (sb.items || []).filter((i) => i.type === 'image').length;
        const videoCount = isCpa ? 0 : (sb.items || []).filter((i) => i.type === 'video').length;
        const itemCount = isCpa ? 0 : (sb.items ? sb.items.length : 0);

        if (sb.type === 'share_unlock') {
          const target = sb.shareTarget || 3;
          const isUnlocked = userShares >= target;
          const blurEnabled = typeof sb.blurEnabled === 'boolean' ? sb.blurEnabled : true;
          return {
            id: sb.id,
            title: sb.title,
            type: 'share_unlock',
            shareTarget: target,
            unlocked: isUnlocked,
            blurEnabled,
            oneTimeView: false,
            photoCount,
            videoCount,
            itemCount,
            items: sb.items || [],
          };
        } else if (sb.type === 'free_view_once') {
          const blurEnabled = typeof sb.blurEnabled === 'boolean' ? sb.blurEnabled : true;
          const oneTimeView = typeof sb.oneTimeView === 'boolean' ? sb.oneTimeView : true;
          const isExpired = oneTimeView ? await redis.get(`expired:${id}:${sb.id}:${userHash}`) : false;
          return {
            id: sb.id,
            title: sb.title,
            type: 'free_view_once',
            timerSeconds: sb.timerSeconds || 60,
            blurEnabled,
            oneTimeView,
            expired: !!isExpired,
            photoCount,
            videoCount,
            itemCount,
            items: sb.items || [],
          };
        } else if (isCpa) {
          const cpaTarget = sb.targetUrl || sb.cpaLink || bundleData.cpaLink || '';
          return {
            id: sb.id,
            title: sb.title || '1-on-1 Live Video Chat ✨',
            description: sb.description || 'Create a quick free account to start private live video chat now.',
            buttonText: sb.buttonText || 'Open Free Account & Chat',
            targetUrl: cpaTarget,
            cpaLink: cpaTarget,
            type: 'cpa',
            photoCount: 0,
            videoCount: 0,
            itemCount: 0,
            items: [],
          };
        }
        return sb;
      })
    );

    // Fetch global CPA settings (for reset duration) & Video End Popup settings
    let globalResetTime = 60;
    let videoEndPopup = { ...DEFAULT_VIDEO_END_POPUP };
    try {
      const [rawSettings, rawPopup] = await Promise.all([
        redis.get('global_cpa_settings'),
        redis.get('video_end_popup_settings'),
      ]);
      let settings = rawSettings;
      if (typeof rawSettings === 'string') {
        try { settings = JSON.parse(rawSettings); } catch (e) {}
      }
      if (settings && settings.resetExpiredTime) {
        globalResetTime = Math.max(1, parseInt(settings.resetExpiredTime, 10) || 60);
      }
      videoEndPopup = sanitizeVideoEndPopup(rawPopup);
    } catch (e) {}

    return res.json({
      success: true,
      userId: userHash,
      referralCount: userShares,
      data: {
        influencerName: bundleData.influencerName || 'Emily ✨',
        influencerAvatar: bundleData.influencerAvatar || '',
        influencerBio: bundleData.influencerBio || '',
        cpaLink: bundleData.cpaLink || '',
        customOfferLink: bundleData.customOfferLink || '',
        tgLink: bundleData.tgLink || '',
        resetExpiredTime: globalResetTime,
        videoEndPopup,
        subBundles: sanitizedSubBundles,
      },
    });
  } catch (error) {
    console.error('Error viewing bundle:', error);
    return res.status(500).json({ error: 'Failed to retrieve bundle' });
  }
});

// 8. Referral Status Endpoint
app.get('/api/referral-status/:bundleId/:userId', async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    const { bundleId, userId } = req.params;
    const count = parseInt((await redis.hget(`bundle:${bundleId}:referrals`, userId)) || 0, 10);
    return res.json({ success: true, count });
  } catch (err) {
    console.error('Error fetching referral status:', err);
    return res.status(500).json({ error: 'Failed to retrieve referral status' });
  }
});

// 9. Unlock Share-Gated Sub-Bundle Endpoint
app.post('/api/unlock-subbundle/:bundleId/:subBundleId', async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    const { bundleId, subBundleId } = req.params;
    const { userId, clientFingerprint } = req.body || {};

    const forwarded = req.headers['x-forwarded-for'];
    const ip =
      (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : null) ||
      req.ip ||
      req.socket.remoteAddress ||
      '';

    const targetUserId =
      userId ||
      crypto
        .createHash('sha256')
        .update(`${ip}:${clientFingerprint || ''}`)
        .digest('hex');

    const bundleData = await redis.get(`bundle:${bundleId}`);
    if (!bundleData) {
      return res.status(404).json({ error: 'Bundle not found' });
    }

    const subBundles = bundleData.subBundles || [];
    const subBundle = subBundles.find((sb) => sb.id === subBundleId);

    if (!subBundle) {
      return res.status(404).json({ error: 'Sub-bundle not found' });
    }

    if (subBundle.type === 'share_unlock') {
      return res.json({
        success: true,
        unlocked: true,
        subBundleId,
        items: subBundle.items || [],
      });
    }

    return res.json({
      success: true,
      unlocked: true,
      subBundleId,
      items: subBundle.items || [],
    });
  } catch (err) {
    console.error('Error unlocking sub-bundle:', err);
    return res.status(500).json({ error: 'Failed to unlock sub-bundle' });
  }
});

// 10. Expire Free View-Once Sub-Bundle Endpoint
app.post('/api/expire-subbundle/:bundleId/:subBundleId', async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    const { bundleId, subBundleId } = req.params;
    const { userId, clientFingerprint } = req.body || {};

    const forwarded = req.headers['x-forwarded-for'];
    const ip =
      (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : null) ||
      req.ip ||
      req.socket.remoteAddress ||
      '';

    const targetUserId =
      userId ||
      crypto
        .createHash('sha256')
        .update(`${ip}:${clientFingerprint || ''}`)
        .digest('hex');

    // Do not expire sub-bundles where oneTimeView is explicitly disabled
    try {
      const bundleData = await redis.get(`bundle:${bundleId}`);
      if (bundleData && Array.isArray(bundleData.subBundles)) {
        const targetSb = bundleData.subBundles.find((sb) => sb.id === subBundleId);
        if (targetSb && targetSb.oneTimeView === false) {
          return res.json({ success: true, skipped: true, reason: 'One-time view is disabled for this drop' });
        }
      }
    } catch (e) {}

    // Retrieve global resetExpiredTime setting
    let resetExpiredMinutes = 60;
    try {
      const rawSettings = await redis.get('global_cpa_settings');
      let settings = rawSettings;
      if (typeof rawSettings === 'string') {
        try { settings = JSON.parse(rawSettings); } catch (e) {}
      }
      if (settings && settings.resetExpiredTime) {
        resetExpiredMinutes = Math.max(1, parseInt(settings.resetExpiredTime, 10) || 60);
      }
    } catch (e) {}

    const ttlSeconds = resetExpiredMinutes * 60;
    await redis.set(`expired:${bundleId}:${subBundleId}:${targetUserId}`, '1', { ex: ttlSeconds });
    return res.json({ success: true, resetExpiredMinutes });
  } catch (err) {
    console.error('Error expiring sub-bundle:', err);
    return res.status(500).json({ error: 'Failed to mark sub-bundle as expired' });
  }
});

// 8. Track Paywall Click Events
app.post('/api/track-event/:id', async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    const { id } = req.params;
    let event = req.body?.event || req.body?.eventType;

    // Handle string bodies (from navigator.sendBeacon or plain text POSTs)
    if (!event && typeof req.body === 'string') {
      try {
        const parsed = JSON.parse(req.body);
        event = parsed.event || parsed.eventType;
      } catch (e) {}
    }

    if (event === 'cpa_click' || event === 'cpa_clicks') {
      await redis.hincrby(`bundle:${id}:stats`, 'cpa_clicks', 1);
    } else if (event === 'tg_click' || event === 'tg_clicks') {
      await redis.hincrby(`bundle:${id}:stats`, 'tg_clicks', 1);
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('Error tracking event:', err);
    return res.status(500).json({ error: 'Failed to record event' });
  }
});

// 9. Retrieve Bundle Conversion Stats
app.get('/api/bundle-stats/:id', async (req, res) => {
  if (!redis) {
    return res.status(500).json({ error: 'Database connection not configured' });
  }

  try {
    const { id } = req.params;
    const stats = await redis.hgetall(`bundle:${id}:stats`);

    const views = parseInt(stats?.views || 0, 10);
    const cpaClicks = parseInt(stats?.cpa_clicks || 0, 10);
    const tgClicks = parseInt(stats?.tg_clicks || 0, 10);
    const totalClicks = cpaClicks + tgClicks;
    const conversionRate = views > 0 ? parseFloat(((totalClicks / views) * 100).toFixed(1)) : 0;

    return res.json({
      success: true,
      stats: {
        views,
        cpaClicks,
        tgClicks,
        totalClicks,
        conversionRate,
      },
    });
  } catch (err) {
    console.error('Error retrieving stats:', err);
    return res.status(500).json({ error: 'Failed to retrieve stats' });
  }
});

// 8. Start server
const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`🚀 Server listening on port ${PORT}`);
});

module.exports = { app, server };
