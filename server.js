const express = require("express");
const cors = require("cors");

const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");

const app = express();

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);

initializeApp({
  credential: cert(serviceAccount)
});

async function requireAdmin(req, res, next) {
  try {
    const header = req.get("authorization") || "";

    if (!header.startsWith("Bearer ")) {
      return res.status(401).json({ success: false, message: "Authentication required" });
    }

    const idToken = header.slice(7).trim();

    if (!idToken || idToken.length > 10000) {
      return res.status(401).json({ success: false, message: "Invalid authentication token" });
    }

    const decoded = await getAuth().verifyIdToken(idToken);

    const adminUIDs = [
      "dGNNq3QH2QfP5fe9P5lct5gHw073",
      "Y0q7rzVUL2Xdanjpce1QqxsLf5k2"
    ];

    if (!adminUIDs.includes(decoded.uid)) {
      return res.status(403).json({ success: false, message: "Admin access required" });
    }

    req.adminUid = decoded.uid;
    return next();

  } catch (error) {
    console.error("Admin authentication failed");
    return res.status(401).json({ success: false, message: "Invalid authentication token" });
  }
}

const sendAttempts = new Map();

function rateLimitSend(ip) {
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxAttempts = 10;

  const entry = sendAttempts.get(ip) || { start: now, count: 0 };

  if (now - entry.start >= windowMs) {
    entry.start = now;
    entry.count = 0;
  }

  entry.count += 1;
  sendAttempts.set(ip, entry);

  return entry.count <= maxAttempts;
}

app.use(cors({ origin: ["https://rambantu-vayu-putrudu.web.app", "https://rambantu-vayu-putrudu.firebaseapp.com", "https://rambantu-vayu-putrudu--imagekit-test-pqmn3y4d.web.app"], methods: ["GET", "POST"], allowedHeaders: ["Content-Type", "Authorization"] }));
app.use(express.json({ limit: "20kb" }));

/* =========================================
   IMAGEKIT UPLOAD AUTHENTICATION
========================================= */
const ImageKit = require("@imagekit/nodejs").default;

app.get("/imagekit-auth", requireAdmin, (req, res) => {
  try {
    const privateKey = process.env.IMAGEKIT_PRIVATE_KEY;
    const publicKey = process.env.IMAGEKIT_PUBLIC_KEY;

    if (!privateKey || !publicKey || !process.env.IMAGEKIT_URL_ENDPOINT) {
      return res.status(503).json({
        success: false,
        message: "Image upload service is not configured"
      });
    }

    const imageKit = new ImageKit({ privateKey });
    const { token, expire, signature } =
      imageKit.helper.getAuthenticationParameters();

    return res.json({ token, expire, signature, publicKey });
  } catch (error) {
    console.error("ImageKit authentication setup failed");
    return res.status(500).json({
      success: false,
      message: "Could not authorize image upload"
    });
  }
});


/* =========================================
   ONESIGNAL
========================================= */

app.post("/send", requireAdmin, async (req, res) => {
  if (!rateLimitSend(req.ip)) {
    return res.status(429).json({
      success: false,
      message: "Too many notification requests"
    });
  }


  const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  const url = typeof req.body?.url === "string" ? req.body.url.trim() : "";

  if (!title || title.length > 200 || !message || message.length > 500) {
    return res.status(400).json({
      success: false,
      message: "Invalid notification content"
    });
  }

  const allowedUrl =
    url === "https://rambantu-vayu-putrudu.web.app" ||
    url === "https://rambantu-vayu-putrudu.web.app/";

  if (!allowedUrl) {
    return res.status(400).json({
      success: false,
      message: "Invalid notification URL"
    });
  }

  try {

    const response = await fetch(
      "https://api.onesignal.com/notifications",
      {
        method: "POST",

        headers: {
          "Content-Type": "application/json",
          "Authorization": `Key ${process.env.ONESIGNAL_API_KEY}`
        },

        body: JSON.stringify({
          app_id: "ca312fa3-511f-4b36-ab0e-8d774ab70cfc",
          target_channel: "push",
          included_segments: ["Active Subscriptions"],
          web_push_topic: `rvp-news-${Date.now()}`,

          headings: {
            en: title
          },

          contents: {
            en: message
          },

          url: url
        })
      }
    );

    const data = await response.json();

    console.log("OneSignal HTTP Status:", response.status);
    console.log("OneSignal Response:", data);

    if (!response.ok || !data.id) {
      return res.status(502).json({
        success: false,
        message: "OneSignal did not create notification",
        details: data
      });
    }

    res.json({
      success: true,
      id: data.id
    });

  } catch (err) {

    console.error("OneSignal Error:", err);

    res.status(500).json({
      success: false,
      message: "Notification send failed"
    });

  }

});

/* =========================================
   PUBLIC NEWS API
========================================= */

app.get("/public-news", async (req, res) => {
  try {
    const snapshot = await getFirestore()
      .collection("news")
      .orderBy("createdAt", "desc")
      .get();

    const publicNews = [];

    snapshot.forEach((doc) => {
      const news = doc.data();

      // Legacy news without visibility remains Public.
      if (news.visibility === "private") {
        return;
      }

      const safeNews = {
        id: doc.id,
        ...news
      };

      // Convert Firestore Timestamp to frontend-compatible JSON.
      if (
        news.createdAt &&
        typeof news.createdAt.seconds === "number"
      ) {
        safeNews.createdAt = {
          seconds: news.createdAt.seconds,
          nanoseconds: news.createdAt.nanoseconds || 0
        };
      }

      publicNews.push(safeNews);
    });

    res.set("Cache-Control", "no-store");
    return res.json({
      success: true,
      news: publicNews
    });

  } catch (error) {
    console.error("Public News API Error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to load public news"
    });
  }
});


/* =========================================
   ADMIN NEWS API - PUBLIC + PRIVATE
========================================= */

app.get("/admin-news", requireAdmin, async (req, res) => {
  try {
    const snapshot = await getFirestore()
      .collection("news")
      .orderBy("createdAt", "desc")
      .get();

    const allNews = [];

    snapshot.forEach((doc) => {
      const news = doc.data();

      const safeNews = {
        ...news,
        id: doc.id
      };

      if (
        news.createdAt &&
        typeof news.createdAt.seconds === "number"
      ) {
        safeNews.createdAt = {
          seconds: news.createdAt.seconds,
          nanoseconds: news.createdAt.nanoseconds || 0
        };
      }

      allNews.push(safeNews);
    });

    res.set("Cache-Control", "no-store");

    return res.json({
      success: true,
      news: allNews
    });

  } catch (error) {
    console.error("Admin News API Error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to load admin news"
    });
  }
});

/* =========================================
   DYNAMIC SITEMAP
========================================= */

app.get("/sitemap.xml", async (req, res) => {
  try {
    console.log("Creating dynamic sitemap...");

    const snapshot = await getFirestore()
      .collection("news")
      .orderBy("createdAt", "desc")
      .get();

    const siteURL = "https://rambantu-vayu-putrudu.web.app";

    let urls = "";

    // Homepage
    urls += `
    <url>
      <loc>${siteURL}/</loc>
      <changefreq>daily</changefreq>
      <priority>1.0</priority>
    </url>`;

    // Public News Articles
    let publicNewsCount = 0;

    snapshot.forEach((doc) => {
      const news = doc.data();

      // Exclude private news. Legacy news remains public.
      if (news.visibility === "private") return;

      const newsId = doc.id;
      if (!newsId) return;

      let lastmod = "";

      if (news.createdAt) {
        let date;

        if (typeof news.createdAt.toDate === "function") {
          date = news.createdAt.toDate();
        } else if (typeof news.createdAt.seconds === "number") {
          date = new Date(news.createdAt.seconds * 1000);
        }

        if (date && !isNaN(date.getTime())) {
          lastmod = date.toISOString().split("T")[0];
        }
      }

      urls += `
      <url>
        <loc>${siteURL}/news.html?id=${encodeURIComponent(newsId)}</loc>
        ${lastmod ? `<lastmod>${lastmod}</lastmod>` : ""}
        <changefreq>weekly</changefreq>
        <priority>0.8</priority>
      </url>`;

      publicNewsCount++;
    });

    const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>`;

    res.set("Content-Type", "application/xml");
    res.set("Cache-Control", "no-store");
    res.send(sitemap);

    console.log(
      `Sitemap created successfully. Public news count: ${publicNewsCount}`
    );

  } catch (error) {
    console.error("Sitemap Error:", error);
    res.status(500).send("Sitemap generation failed");
  }
});

/* =========================================
   ROBOTS.TXT
========================================= */

app.get("/robots.txt", (req, res) => {

  res.type("text/plain");

  res.send(
`User-agent: *
Allow: /

Sitemap: https://rambantu-vayu-putrudu-server.onrender.com/sitemap.xml`
  );

});


/* =========================================
   NEWS VIEWS
========================================= */

const viewAttempts = new Map();

function rateLimitView(ip) {
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxAttempts = 30;

  const entry = viewAttempts.get(ip) || { start: now, count: 0 };

  if (now - entry.start >= windowMs) {
    entry.start = now;
    entry.count = 0;
  }

  entry.count += 1;
  viewAttempts.set(ip, entry);

  return entry.count <= maxAttempts;
}

app.post("/view", async (req, res) => {

  if (!rateLimitView(req.ip)) {
    return res.status(429).json({
      success: false,
      message: "Too many view requests"
    });
  }

  try {

    const newsId = req.body.newsId;

    if (!newsId || typeof newsId !== "string" || newsId.length > 200 || newsId.includes("/") || newsId.includes("\\")) {
      return res.status(400).json({
        success: false,
        message: "Invalid newsId"
      });
    }

    const newsRef = getFirestore()
      .collection("news")
      .doc(newsId);

    const newsSnap = await newsRef.get();

   if (!newsSnap.exists) {
  return res.status(404).json({
    success: false,
    message: "News not found"
  });
}

if (newsSnap.data().visibility === "private") {
  return res.status(404).json({
    success: false,
    message: "News not found"
  });
}

await newsRef.update({
  views: FieldValue.increment(1)
});

    res.json({
      success: true
    });

  } catch (error) {

    console.error("View Counter Error:", error);

    res.status(500).json({
      success: false,
      message: "View count update failed"
    });

  }

});

/* =========================================
   SERVER
========================================= */

/* =========================================
   NEWS LIKES
========================================= */

const likeAttempts = new Map();

function rateLimitLike(ip) {
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxAttempts = 20;

  const entry = likeAttempts.get(ip) || { start: now, count: 0 };

  if (now - entry.start >= windowMs) {
    entry.start = now;
    entry.count = 0;
  }

  entry.count += 1;
  likeAttempts.set(ip, entry);

  return entry.count <= maxAttempts;
}

app.post("/like", async (req, res) => {

  if (!rateLimitLike(req.ip)) {
    return res.status(429).json({
      success: false,
      message: "Too many like requests"
    });
  }

  try {

    const newsId = req.body.newsId;
    const action = req.body.action;

    if (
      !newsId ||
      typeof newsId !== "string" ||
      newsId.length > 200 ||
      newsId.includes("/") ||
      newsId.includes("\\")
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid newsId"
      });
    }

    if (action !== "like" && action !== "unlike") {
      return res.status(400).json({
        success: false,
        message: "Invalid like action"
      });
    }

    const newsRef = getFirestore()
      .collection("news")
      .doc(newsId);

    const newsSnap = await newsRef.get();

    if (!newsSnap.exists) {
      return res.status(404).json({
        success: false,
        message: "News not found"
      });
    }

    if (newsSnap.data().visibility === "private") {
      return res.status(404).json({
        success: false,
        message: "News not found"
      });
    }

    const currentLikes =
      typeof newsSnap.data().likes === "number"
        ? newsSnap.data().likes
        : 0;

    const newLikes =
      action === "like"
        ? currentLikes + 1
        : Math.max(0, currentLikes - 1);

    await newsRef.update({
      likes: newLikes
    });

    res.json({
      success: true,
      likes: newLikes
    });

  } catch (error) {

    console.error("Like Counter Error:", error);

    res.status(500).json({
      success: false,
      message: "Like count update failed"
    });

  }

});



/* =========================================
   CRICKET DATABASE - YESTERDAY RESULTS
========================================= */

let cricketResultsCache = {
  data: null,
  expiresAt: 0
};

app.get("/cricket/results", async (req, res) => {
  try {
    const now = Date.now();

    if (cricketResultsCache.data && now < cricketResultsCache.expiresAt) {
      return res.json({
        success: true,
        cached: true,
        data: cricketResultsCache.data
      });
    }

    const apiKey = process.env.CRICKET_DATABASE_API_KEY;

    if (!apiKey) {
      return res.status(503).json({
        success: false,
        message: "Cricket service is not configured"
      });
    }

    const response = await fetch(
      "https://api.cricketdatabase.com/v1/results/yesterday",
      {
        method: "GET",
        headers: {
          "Authorization": `Bearer ${apiKey}`,
          "Accept": "application/json"
        },
        signal: AbortSignal.timeout(15000)
      }
    );

    if (!response.ok) {
      console.error("Cricket Results API returned status:", response.status);

      return res.status(502).json({
        success: false,
        message: "Cricket results are temporarily unavailable"
      });
    }

    const result = await response.json();

    cricketResultsCache = {
      data: result,
      expiresAt: now + (6 * 60 * 60 * 1000)
    };

    return res.json({
      success: true,
      cached: false,
      data: result
    });

  } catch (error) {
    console.error("Cricket Results request failed");

    return res.status(502).json({
      success: false,
      message: "Could not load cricket results"
    });
  }
});



/* =========================================
   CRICKET DATABASE - FULL SCORECARD
========================================= */

const cricketScorecardCache = new Map();

app.get("/cricket/scorecard/:matchId", async (req, res) => {
  try {
    const matchId = req.params.matchId;

    if (
      typeof matchId !== "string" ||
      !/^[a-zA-Z0-9-]{1,180}$/.test(matchId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid match ID"
      });
    }

    const now = Date.now();
    const cached = cricketScorecardCache.get(matchId);

    if (cached && now < cached.expiresAt) {
      return res.json({
        success: true,
        cached: true,
        data: cached.data
      });
    }

    const apiKey = process.env.CRICKET_DATABASE_API_KEY;

    if (!apiKey) {
      return res.status(503).json({
        success: false,
        message: "Cricket service is not configured"
      });
    }

    const response = await fetch(
      `https://api.cricketdatabase.com/v1/matches/${encodeURIComponent(matchId)}/scorecard`,
      {
        method: "GET",
        headers: {
          "Authorization": `Bearer ${apiKey}`,
          "Accept": "application/json"
        },
        signal: AbortSignal.timeout(15000)
      }
    );

    if (!response.ok) {
      console.error("Cricket Scorecard API returned status:", response.status);

      return res.status(502).json({
        success: false,
        message: "Scorecard is temporarily unavailable"
      });
    }

    const result = await response.json();

    cricketScorecardCache.set(matchId, {
      data: result,
      expiresAt: now + (24 * 60 * 60 * 1000)
    });

    return res.json({
      success: true,
      cached: false,
      data: result
    });

  } catch (error) {
    console.error("Cricket Scorecard request failed");

    return res.status(502).json({
      success: false,
      message: "Could not load cricket scorecard"
    });
  }
});



/* DATA SPORTS API - CRICKET LIVE SCORES */

let dataSportsLiveCache = {
  data: null,
  expiresAt: 0
};

let dataSportsLiveInFlight = null;
let dataSportsDailyUsage = {
  day: new Date().toISOString().slice(0, 10),
  calls: 0
};

app.get("/api/cricket/live", async (req, res) => {
  try {
    const now = Date.now();
    const today = new Date().toISOString().slice(0, 10);

    if (dataSportsDailyUsage.day !== today) {
      dataSportsDailyUsage = { day: today, calls: 0 };
    }

    if (dataSportsLiveCache.data && now < dataSportsLiveCache.expiresAt) {
      return res.json({
        success: true,
        cached: true,
        data: dataSportsLiveCache.data
      });
    }

    if (dataSportsLiveInFlight) {
      const result = await dataSportsLiveInFlight;
      return res.json({
        success: true,
        cached: true,
        data: result
      });
    }

    const apiKey = process.env.DATASPORTSAPI_API_KEY;

    if (!apiKey) {
      return res.status(503).json({
        success: false,
        message: "Live cricket service is not configured"
      });
    }

    const dailyLimit = Math.min(
      950,
      Math.max(1, Number(process.env.DATASPORTSAPI_DAILY_LIMIT) || 90)
    );

    if (dataSportsDailyUsage.calls >= dailyLimit) {
      if (dataSportsLiveCache.data) {
        return res.json({
          success: true,
          cached: true,
          quotaLimited: true,
          data: dataSportsLiveCache.data
        });
      }

      return res.status(429).json({
        success: false,
        message: "Daily cricket API request limit reached"
      });
    }

    dataSportsLiveInFlight = (async () => {
      const response = await fetch(
        "https://api.datasportsapi.com/v2/livescores?sport=cricket",
        {
          method: "GET",
          headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Accept": "application/json"
          },
          signal: AbortSignal.timeout(15000)
        }
      );

      if (!response.ok) {
        console.error("DataSportsAPI Live Scores status:", response.status);
        throw new Error("Live scores provider unavailable");
      }

      const result = await response.json();
      dataSportsDailyUsage.calls += 1;

      const interval = Math.max(
        60000,
        Number(process.env.DATASPORTSAPI_POLL_INTERVAL_MS) || 900000
      );

      dataSportsLiveCache = {
        data: result,
        expiresAt: Date.now() + interval
      };

      return result;
    })();

    const result = await dataSportsLiveInFlight;

    return res.json({
      success: true,
      cached: false,
      data: result
    });

  } catch (error) {
    console.error("DataSportsAPI Live Scores request failed");

    return res.status(502).json({
      success: false,
      message: "Could not load live cricket scores"
    });

  } finally {
    dataSportsLiveInFlight = null;
  }
});


/* DATA SPORTS API - CRICKET MATCH SCORECARD */

const dataSportsScorecardCache = new Map();
const dataSportsScorecardInFlight = new Map();

app.get("/api/cricket/scorecard/:matchId", async (req, res) => {
  try {
    const matchId = String(req.params.matchId || "");

    if (!/^\d{1,20}$/.test(matchId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid cricket match ID"
      });
    }

    const now = Date.now();
    const cached = dataSportsScorecardCache.get(matchId);

    if (cached && now < cached.expiresAt) {
      return res.json({
        success: true,
        cached: true,
        data: cached.data
      });
    }

    if (dataSportsScorecardInFlight.has(matchId)) {
      const result = await dataSportsScorecardInFlight.get(matchId);
      return res.json({
        success: true,
        cached: true,
        data: result
      });
    }

    const apiKey = process.env.DATASPORTSAPI_API_KEY;

    if (!apiKey) {
      return res.status(503).json({
        success: false,
        message: "Cricket service is not configured"
      });
    }

    const today = new Date().toISOString().slice(0, 10);

    if (dataSportsDailyUsage.day !== today) {
      dataSportsDailyUsage = { day: today, calls: 0 };
    }

    const dailyLimit = Math.min(
      950,
      Math.max(1, Number(process.env.DATASPORTSAPI_DAILY_LIMIT) || 90)
    );

    if (dataSportsDailyUsage.calls >= dailyLimit) {
      return res.status(429).json({
        success: false,
        message: "Daily cricket API request limit reached"
      });
    }

    const request = (async () => {
      const response = await fetch(
        `https://api.datasportsapi.com/v2/fixtures/${encodeURIComponent(matchId)}/scorecard`,
        {
          method: "GET",
          headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Accept": "application/json"
          },
          signal: AbortSignal.timeout(15000)
        }
      );

      if (!response.ok) {
        console.error("DataSportsAPI Scorecard status:", response.status);
        throw new Error("Scorecard provider unavailable");
      }

      const result = await response.json();
      dataSportsDailyUsage.calls += 1;

      dataSportsScorecardCache.set(matchId, {
        data: result,
        expiresAt: Date.now() + 120000
      });

      return result;
    })();

    dataSportsScorecardInFlight.set(matchId, request);

    const result = await request;

    return res.json({
      success: true,
      cached: false,
      data: result
    });

  } catch (error) {
    console.error("DataSportsAPI Scorecard request failed");

    return res.status(502).json({
      success: false,
      message: "Could not load cricket scorecard"
    });

  } finally {
    dataSportsScorecardInFlight.delete(String(req.params.matchId || ""));
  }
});

const PORT = process.env.PORT || 3000;

/* DATA SPORTS API - CRICKET FIXTURES */

const dataSportsFixturesCache = new Map();
const dataSportsFixturesInFlight = new Map();
const DATA_SPORTS_FIXTURES_CACHE_MS = 30 * 60 * 1000;

function getFixturesIstDate(offset = 0) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const values = {};
  parts.forEach(part => {
    values[part.type] = part.value;
  });

  return new Date(Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day) + offset
  )).toISOString().slice(0, 10);
}

async function loadDataSportsFixturesDate(date, apiKey, dailyLimit) {
  const cached = dataSportsFixturesCache.get(date);

  if (cached && Date.now() < cached.expiresAt) {
    return { fixtures: cached.fixtures, cached: true };
  }

  if (dataSportsFixturesInFlight.has(date)) {
    return dataSportsFixturesInFlight.get(date);
  }

  const requestPromise = (async () => {
    const fixtures = [];
    const seenCursors = new Set();
    let cursor = null;
    let pageCount = 0;

    do {
      pageCount += 1;

      if (pageCount > 100) {
        throw new Error("Fixtures pagination limit exceeded");
      }

      let result = null;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const today = new Date().toISOString().slice(0, 10);

        if (dataSportsDailyUsage.day !== today) {
          dataSportsDailyUsage = { day: today, calls: 0 };
        }

        if (dataSportsDailyUsage.calls >= dailyLimit) {
          const error = new Error("Daily cricket API request limit reached");
          error.code = "DAILY_LIMIT";
          throw error;
        }

        const params = new URLSearchParams({
          date,
          sport: "cricket",
          tz: "Asia/Kolkata"
        });

        if (cursor) params.set("cursor", cursor);

        const response = await fetch(
          `https://api.datasportsapi.com/v2/fixtures?${params.toString()}`,
          {
            method: "GET",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              Accept: "application/json"
            },
            signal: AbortSignal.timeout(20000)
          }
        );

        if (!response.ok) {
          console.error("DataSportsAPI Fixtures status:", response.status);
          throw new Error("Fixtures provider unavailable");
        }

        result = await response.json();
        dataSportsDailyUsage.calls += 1;

        if (result?.meta?.complete !== false) break;

        if (attempt === 1) {
          throw new Error("Fixtures provider returned incomplete league data");
        }
      }

      if (!Array.isArray(result?.data)) {
        throw new Error("Invalid Fixtures response");
      }

      fixtures.push(...result.data);

      const nextCursor = result?.meta?.nextCursor || null;

      if (result?.meta?.hasNextPage === true && !nextCursor) {
        throw new Error("Fixtures pagination cursor missing");
      }

      if (nextCursor && seenCursors.has(nextCursor)) {
        throw new Error("Repeated Fixtures pagination cursor");
      }

      if (nextCursor) seenCursors.add(nextCursor);
      cursor = nextCursor;

    } while (cursor);

    dataSportsFixturesCache.set(date, {
      fixtures,
      expiresAt: Date.now() + DATA_SPORTS_FIXTURES_CACHE_MS
    });

    return { fixtures, cached: false };
  })();

  dataSportsFixturesInFlight.set(date, requestPromise);

  try {
    return await requestPromise;
  } finally {
    dataSportsFixturesInFlight.delete(date);
  }
}

app.get("/api/cricket/fixtures", async (req, res) => {
  try {
    const apiKey = process.env.DATASPORTSAPI_API_KEY;

    if (!apiKey) {
      return res.status(503).json({
        success: false,
        message: "Cricket service is not configured"
      });
    }

    const dailyLimit = Math.min(
      950,
      Math.max(1, Number(process.env.DATASPORTSAPI_DAILY_LIMIT) || 90)
    );

    const dates = Array.from(
      { length: 7 },
      (_, index) => getFixturesIstDate(index)
    );

    const allFixtures = new Map();
    const failedDates = [];
    let allCached = true;

    for (const date of dates) {
      try {
        const result = await loadDataSportsFixturesDate(
          date,
          apiKey,
          dailyLimit
        );

        if (!result.cached) allCached = false;

        result.fixtures.forEach(fixture => {
          if (!fixture || typeof fixture !== "object") return;

          const key = fixture.id != null
            ? String(fixture.id)
            : `${fixture.startTime || ""}|${fixture.home?.name || ""}|${fixture.away?.name || ""}`;

          allFixtures.set(key, fixture);
        });

      } catch (error) {
        console.error("DataSportsAPI Fixtures date failed:", date, error.message);
        failedDates.push(date);

        if (error.code === "DAILY_LIMIT") {
          dates.slice(dates.indexOf(date) + 1).forEach(
            remainingDate => failedDates.push(remainingDate)
          );
          break;
        }
      }
    }

    const fixtures = Array.from(allFixtures.values()).sort((a, b) => {
      return new Date(a.startTime || 0) - new Date(b.startTime || 0);
    });

    const partial = failedDates.length > 0;

    return res.json({
      success: true,
      cached: allCached,
      partial,
      dates,
      failedDates,
      count: fixtures.length,
      data: fixtures
    });

  } catch (error) {
    console.error("DataSportsAPI Fixtures request failed:", error.message);

    return res.status(502).json({
      success: false,
      message: "Could not load cricket fixtures"
    });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
