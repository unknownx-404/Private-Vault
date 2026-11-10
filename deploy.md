# Production Deployment Guide: One-Time Media Bundle System

This guide walks you through deploying the complete one-time media bundle application to production:
- **Backend:** Node.js Express server on [Render.com](https://render.com)
- **Database:** Serverless Redis on [Upstash.com](https://upstash.com)
- **Frontend:** Static web app on [Vercel](https://vercel.com)

---

## Architecture Overview

```
                      ┌──────────────────────┐
                      │    Upstash Redis     │
                      │  (Bundles & Viewed)  │
                      └──────────▲───────────┘
                                 │ REST API
                                 │
┌──────────────────┐  Create/View API  ┌──────────────────────┐
│  Vercel Frontend ├──────────────────►│    Render Backend    │
│ (admin / view)   │                   │ (Node.js/Express.js) │
└──────────────────┘                   └──────────────────────┘
```

---

## Prerequisites

1. **GitHub Repository:** Push this project (`backend/`, `frontend/`, etc.) to a GitHub repository.
2. **Upstash Account:** Create a free Redis database at [console.upstash.com](https://console.upstash.com).
3. **Render Account:** Sign up at [render.com](https://render.com).
4. **Vercel Account:** Sign up at [vercel.com](https://vercel.com).

---

## Step 1: Obtain Upstash Redis Credentials

1. Go to your [Upstash Console](https://console.upstash.com).
2. Click **Create Database** (choose Regional or Global).
3. Scroll down to the **REST API** section and select the **.env** tab.
4. Copy the two credentials:
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`

---

## Step 2: Deploy Backend to Render.com

1. Log into your [Render Dashboard](https://dashboard.render.com).
2. Click **New +** in the top navigation and select **Web Service**.
3. Connect your GitHub repository containing the project.
4. Configure the Web Service settings:
   - **Name:** `media-bundle-backend` (or your preferred name)
   - **Region:** Choose the region closest to your target audience (e.g., *Oregon*, *Frankfurt*, *Singapore*)
   - **Branch:** `main` (or your active branch)
   - **Root Directory:** `backend` *(Critical: specifies the subfolder)*
   - **Runtime:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `node server.js`
   - **Instance Type:** `Free` (or `Starter` for production traffic with no cold starts)

5. **Set Environment Variables:**
   - Scroll down to the **Environment Variables** section.
   - Click **Add Environment Variable** and enter:
     | Key | Value |
     |---|---|
     | `UPSTASH_REDIS_REST_URL` | *Paste your Upstash URL (`https://...`)* |
     | `UPSTASH_REDIS_REST_TOKEN` | *Paste your Upstash REST token* |
     | `PORT` | `3000` *(Render also injects its own PORT automatically)* |

6. Click **Create Web Service**.
7. Wait 1–2 minutes for the build and deployment to complete.
8. Once deployed, copy your public service URL from the top of the Render dashboard:
   - Example: `https://media-bundle-backend.onrender.com`

---

## Step 3: Update `BACKEND_URL` in Frontend Files

Before deploying the frontend, update the hardcoded `BACKEND_URL` constant with your Render URL from Step 2.

### 1. Update `frontend/admin.html`
Open [`frontend/admin.html`](frontend/admin.html) and locate line 612:
```javascript
// =========================================================================
// PRODUCTION CONFIGURATION
// Set this to your deployed Render backend URL (e.g. 'https://your-api.onrender.com')
// =========================================================================
const BACKEND_URL = 'https://media-bundle-backend.onrender.com'; // <-- REPLACE HERE
```

### 2. Update `frontend/view.html`
Open [`frontend/view.html`](frontend/view.html) and locate line 475:
```javascript
// =========================================================================
// PRODUCTION CONFIGURATION
// Set this to your deployed Render backend URL (e.g. 'https://your-api.onrender.com')
// Leave empty ('') to use relative path or local development fallback.
// =========================================================================
const BACKEND_URL = 'https://media-bundle-backend.onrender.com'; // <-- REPLACE HERE
```

### 3. Dynamic Paywall Links & Live Drop Analytics
You no longer need to edit URLs manually in code:
- **Dynamic Links:** Enter your **CPA Offer Link** and **Telegram VIP Channel Link** directly inside the Admin Portal when creating a drop. Each bundle securely stores its own links in Redis and dynamically applies them to the paywall buttons in `view.html`.
- **Client-Side Compression:** Images (JPEG, PNG, WebP) are automatically downscaled to 1280px at 0.72 JPEG quality via HTML5 Canvas before uploading, reducing file sizes by up to 80-90% and ensuring instant mobile loads. Media files (videos and images) have an automated 100MB limit check. Supports standard video formats (MP4, MOV, MKV, WebM) and image formats (JPEG, PNG, WebP).
- **Real-Time Analytics:** Track drop performance (unique views, CPA clicks, Telegram clicks, and conversion rate %) directly from the **Live Drop Analytics** card in `admin.html` or via `GET /api/bundle-stats/:id`.

### 4. Commit and Push
```bash
git add frontend/admin.html frontend/view.html
git commit -m "Configure production backend URL for Vercel deployment"
git push origin main
```

---

## Step 4: Deploy Frontend to Vercel

1. Log into your [Vercel Dashboard](https://vercel.com/dashboard).
2. Click **Add New...** > **Project**.
3. Import your GitHub repository.
4. In the **Configure Project** screen:
   - **Project Name:** `media-bundle-frontend` (or your choice)
   - **Framework Preset:** `Other`
   - **Root Directory:** Click **Edit** and select `frontend` *(Do not leave at root)*.
   - **Build and Output Settings:** Leave default (static HTML).
5. Click **Deploy**.
6. Deployment will complete in ~15 seconds. Vercel will provide your production URL:
   - Example: `https://media-bundle-frontend.vercel.app`

### Routing Verification (`vercel.json`)
The included [`frontend/vercel.json`](frontend/vercel.json) handles clean static routing automatically:
- `/admin` or `/admin.html` -> Serves the creator portal
- `/view?id=...` or `/view.html?id=...` -> Serves the single-view media display
- `/` -> Defaults to `/admin.html`

---

## Step 5: End-to-End Verification

1. **Open Admin Portal:**
   Visit `https://your-app.vercel.app/admin`.
   - The **Backend API URL** field will automatically populate with your Render URL.
   - The **Frontend Base URL** field will automatically populate with your Vercel domain.

2. **Generate a Bundle:**
   - Select 1–3 images or a short MP4 clip.
   - Set the countdown timer (e.g., `15` seconds for testing).
   - Click **Generate Shareable Link**.
   - Copy the generated link (e.g., `https://your-app.vercel.app/view.html?id=a1b2c3d4e5f6`).

3. **Test Single-View & Auto-Destruct:**
   - Open the link in a private/incognito window or mobile browser.
   - Verify the media displays and the countdown timer ticks down in the navbar.
   - When the timer reaches `00:00`:
     - Media blurs out (`blur(35px)`).
     - RAM Blob URLs are immediately revoked.
     - The bottom Paywall overlay slides into view with the CPA and Telegram buttons.

4. **Verify Anti-Replay Lock:**
   - Refresh the page or try visiting the link again.
   - Verify that the server returns HTTP `403 ALREADY_VIEWED`.
   - The recipient sees the "Access Terminated" card and the paywall immediately triggers.

---

## Important Production Notes

> [!NOTE]
> **Render Free Tier Cold Starts:** Free instances on Render spin down after 15 minutes of inactivity. The first request after a sleep period can take ~30–50 seconds to boot up. For live high-converting marketing funnels, upgrade the Web Service to Render's **Starter** tier ($7/mo) to keep it awake 24/7.

> [!TIP]
> **Payload Size & Reverse Proxy Configuration:** `backend/server.js` is configured with a `100mb` body limit (`express.json({ limit: '100mb' })` and `express.urlencoded({ limit: '100mb', extended: true })`).
> - **Render / Railway / Direct Node:** No additional configuration is required; the 100MB body limit is active out-of-the-box.
> - **Nginx Reverse Proxy:** If deploying behind Nginx, ensure `client_max_body_size 100M;` is configured inside your `server` or `location` block in `nginx.conf`:
>   ```nginx
>   client_max_body_size 100M;
>   ```
> - **Vercel Frontend:** The frontend is statically hosted on Vercel; media bundles are uploaded directly to your Render backend API, bypassing Vercel's serverless function payload limit.

