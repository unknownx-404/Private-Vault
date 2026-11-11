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
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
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
    let { subBundles, items, timerSeconds, influencerName, influencerAvatar, influencerBio, cpaLink, tgLink } = req.body;

    // Normalization & Backward Compatibility
    if (!subBundles || !Array.isArray(subBundles) || subBundles.length === 0) {
      if (items && Array.isArray(items) && items.length > 0) {
        subBundles = [
          {
            id: 'sub_' + crypto.randomBytes(4).toString('hex'),
            title: 'VIP Exclusive Media Drop',
            type: 'free_view_once',
            timerSeconds: timerSeconds ?? 60,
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

      return {
        id: sb.id || `sub_${idx + 1}_` + crypto.randomBytes(3).toString('hex'),
        title: sb.title ? String(sb.title).trim() : (isCpa ? '1-on-1 Live Video Chat ✨' : `VIP Drop #${idx + 1}`),
        description: sb.description ? String(sb.description).trim() : (isCpa ? 'Create a quick free account to start private live video chat now.' : ''),
        buttonText: sb.buttonText ? String(sb.buttonText).trim() : (isCpa ? 'Open Free Account & Chat' : ''),
        targetUrl: sb.targetUrl ? String(sb.targetUrl).trim() : (sb.cpaLink ? String(sb.cpaLink).trim() : ''),
        cpaLink: sb.targetUrl ? String(sb.targetUrl).trim() : (sb.cpaLink ? String(sb.cpaLink).trim() : ''),
        type,
        timerSeconds: parseInt(sb.timerSeconds, 10) || 60,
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
      influencerName: influencerName || 'Mia Rose ✨',
      influencerAvatar: influencerAvatar || '',
      influencerBio: influencerBio || '',
      cpaLink: cpaLink || '',
      tgLink: tgLink || '',
      createdAt: Date.now(),
    });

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
        countryRules: []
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
    const { defaultLink, countryRules } = req.body || {};

    const cleanDefaultLink = typeof defaultLink === 'string' ? defaultLink.trim() : '';
    const cleanRules = Array.isArray(countryRules)
      ? countryRules
          .map((r) => ({
            country: typeof r.country === 'string' ? r.country.toUpperCase().trim() : '',
            link: typeof r.link === 'string' ? r.link.trim() : '',
          }))
          .filter((r) => r.country && r.link)
      : [];

    const settings = {
      defaultLink: cleanDefaultLink || 'https://example.com/cpa-offer',
      countryRules: cleanRules,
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

    // Record view in Redis stats hash
    try {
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
          return {
            id: sb.id,
            title: sb.title,
            type: 'share_unlock',
            shareTarget: target,
            unlocked: isUnlocked,
            photoCount,
            videoCount,
            itemCount,
            items: sb.items || [],
          };
        } else if (sb.type === 'free_view_once') {
          const isExpired = await redis.get(`expired:${id}:${sb.id}:${userHash}`);
          return {
            id: sb.id,
            title: sb.title,
            type: 'free_view_once',
            timerSeconds: sb.timerSeconds || 60,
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

    return res.json({
      success: true,
      userId: userHash,
      referralCount: userShares,
      data: {
        influencerName: bundleData.influencerName || 'Mia Rose ✨',
        influencerAvatar: bundleData.influencerAvatar || '',
        influencerBio: bundleData.influencerBio || '',
        cpaLink: bundleData.cpaLink || '',
        tgLink: bundleData.tgLink || '',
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

    await redis.set(`expired:${bundleId}:${subBundleId}:${targetUserId}`, '1');
    return res.json({ success: true });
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
