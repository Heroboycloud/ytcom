// ============================================================
// server.js – YouTube Comment Sentiment Analysis API
// Stack: Express · Redis · googleapis · sentiment · dotenv
// ============================================================

"use strict";

require("dotenv").config();

const express = require("express");
const path = require('path');
const cors = require("cors");
const Sentiment = require("sentiment");
const { google } = require("googleapis");
const { createClient } = require("redis");

// ── Environment ──────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY;
const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const CACHE_TTL = parseInt(process.env.CACHE_TTL, 10) || 3600;

if (!YOUTUBE_API_KEY) {
  console.error("[FATAL] YOUTUBE_API_KEY is not set. Exiting.");
  process.exit(1);
}

// ── Redis client ─────────────────────────────────────────────
const redisClient = createClient({ url: REDIS_URL });

redisClient.on("error", (err) =>
  console.error("[Redis] Client error:", err.message)
);
redisClient.on("connect", () => console.log("[Redis] Connected successfully."));

(async () => {
  try {
    await redisClient.connect();
  } catch (err) {
    console.error("[Redis] Failed to connect:", err.message);
    console.warn("[Redis] Proceeding without cache.");
  }
})();

// ── YouTube API client ────────────────────────────────────────
const youtube = google.youtube({ version: "v3", auth: YOUTUBE_API_KEY });

// ── Sentiment analyser ────────────────────────────────────────
const analyser = new Sentiment();

// ── App setup ────────────────────────────────────────────────
const app = express();

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// ── Utility: extract 11-char video ID from any YouTube URL ────
function extractVideoId(input) {
  if (!input || typeof input !== "string") return null;
  input = input.trim();

  // Already a raw 11-char ID (letters, digits, underscore, hyphen)
  if (/^[A-Za-z0-9_-]{11}$/.test(input)) return input;

  const patterns = [
    // Standard watch URL: youtube.com/watch?v=ID
    /[?&]v=([A-Za-z0-9_-]{11})/,
    // Short URL:          youtu.be/ID
    /youtu\.be\/([A-Za-z0-9_-]{11})/,
    // Shorts URL:         youtube.com/shorts/ID
    /youtube\.com\/shorts\/([A-Za-z0-9_-]{11})/,
    // Embedded URL:       youtube.com/embed/ID
    /youtube\.com\/embed\/([A-Za-z0-9_-]{11})/,
    // Live URL:           youtube.com/live/ID
    /youtube\.com\/live\/([A-Za-z0-9_-]{11})/,
  ];

  for (const pattern of patterns) {
    const match = input.match(pattern);
    if (match && match[1]) return match[1];
  }

  return null;
}

// ── Utility: classify numeric sentiment score ─────────────────
function classifyMood(score) {
  if (score > 0) return "positive";
  if (score < 0) return "negative";
  return "neutral";
}

// ── Utility: fetch ALL comment pages from YouTube API ────────
async function fetchAllComments(videoId) {
  const allComments = [];
  let pageToken = undefined;

  do {
    const response = await youtube.commentThreads.list({
      part: ["snippet"],
      videoId,
      maxResults: 100,
      pageToken,
      textFormat: "plainText",
    });

    const items = response.data.items || [];

    for (const item of items) {
      const snippet = item.snippet?.topLevelComment?.snippet;
      if (snippet) {
        allComments.push({
          author: snippet.authorDisplayName || "Anonymous",
          text: snippet.textDisplay || "",
        });
      }
    }

    pageToken = response.data.nextPageToken;

    // Safety cap: limit to 500 comments max to stay within quota
    if (allComments.length >= 500) break;
  } while (pageToken);

  return allComments;
}

// ── Utility: interpret Google API error responses ─────────────
function parseGoogleApiError(err) {
  // googleapis wraps errors in err.response.data.error
  const apiError = err?.response?.data?.error;

  if (apiError) {
    const reason = apiError.errors?.[0]?.reason || "";

    if (reason === "commentsDisabled") {
      return {
        status: 403,
        message:
          "Comments are disabled for this video. Sentiment analysis requires publicly visible comments.",
      };
    }

    if (reason === "videoNotFound" || apiError.code === 404) {
      return {
        status: 404,
        message:
          "Video not found. Please verify the video URL or ID and try again.",
      };
    }

    if (reason === "forbidden" || apiError.code === 403) {
      return {
        status: 403,
        message:
          "Access forbidden. The video may be private, age-restricted, or your API key lacks permission.",
      };
    }

    if (apiError.code === 400) {
      return {
        status: 400,
        message: `Bad request to YouTube API: ${apiError.message || "Invalid parameters."}`,
      };
    }

    if (apiError.code === 429 || reason === "quotaExceeded") {
      return {
        status: 429,
        message:
          "YouTube API quota exceeded. Please try again later or use a different API key.",
      };
    }

    return {
      status: apiError.code || 500,
      message: apiError.message || "An unknown YouTube API error occurred.",
    };
  }

  // Network or unexpected errors
  if (err.code === "ECONNREFUSED" || err.code === "ENOTFOUND") {
    return {
      status: 503,
      message: "Unable to reach the YouTube API. Please check your network connection.",
    };
  }

  return {
    status: 500,
    message: err.message || "An unexpected server error occurred.",
  };
}

// ── Primary Route: GET /api/youtube-sentiment ─────────────────
app.get("/api/youtube-sentiment", async (req, res) => {
  const rawInput = req.query.videoLink || req.query.videoId || "";
  console.log(rawInput);

  // 1. Validate input
  if (!rawInput.trim()) {
    return res.status(400).json({
      error: true,
      message: "Missing required query parameter: videoLink or videoId.",
    });
  }

  // 2. Extract video ID
  const videoId = extractVideoId(rawInput);
  console.log(videoId);

  if (!videoId) {
    return res.status(400).json({
      error: true,
      message:
        "Could not extract a valid YouTube video ID from the provided input. " +
        "Please supply a full watch URL, short URL, Shorts URL, or a raw 11-character video ID.",
    });
  }

  // 3. Check Redis cache
  const cacheKey = `yt_sentiment:${videoId}`;
  let cached = false;

  try {
    if (redisClient.isReady) {
      const cachedRaw = await redisClient.get(cacheKey);
      if (cachedRaw) {
        const payload = JSON.parse(cachedRaw);
        payload.cached = true;
        console.log(`[Cache] HIT for videoId=${videoId}`);
        return res.json(payload);
      }
      console.log(`[Cache] MISS for videoId=${videoId}`);
    }
  } catch (cacheErr) {
    console.warn("[Cache] Redis read error (non-fatal):", cacheErr.message);
  }

  // 4. Verify video exists on YouTube
  try {
    const videoResponse = await youtube.videos.list({
      part: ["snippet", "statistics"],
      id: [videoId],
    });

    const videoItems = videoResponse.data.items || [];
    if (videoItems.length === 0) {
      return res.status(404).json({
        error: true,
        message:
          "Video not found. Please verify the video URL or ID and try again.",
      });
    }
  } catch (err) {
    const parsed = parseGoogleApiError(err);
    return res.status(parsed.status).json({ error: true, message: parsed.message });
  }

  // 5. Fetch comments
  let rawComments = [];
  try {
    rawComments = await fetchAllComments(videoId);
  } catch (err) {
    const parsed = parseGoogleApiError(err);
    return res.status(parsed.status).json({ error: true, message: parsed.message });
  }

  if (rawComments.length === 0) {
    return res.status(200).json({
      videoId,
      cached: false,
      message:
        "No comments found for this video. Comments may be disabled or the video has no public comments yet.",
      summary: {
        overallMood: "Neutral",
        totalCommentsAnalyzed: 0,
        aggregateScore: 0,
        breakdown: { positiveCount: 0, neutralCount: 0, negativeCount: 0 },
      },
      comments: [],
    });
  }

  // 6. Run sentiment analysis on each comment
  const analysedComments = rawComments.map((c) => {
    const result = analyser.analyze(c.text);
    const mood = classifyMood(result.score);
    return {
      author: c.author,
      text: c.text,
      score: result.score,
      mood,
    };
  });

  // 7. Aggregate summary statistics
  let positiveCount = 0;
  let neutralCount = 0;
  let negativeCount = 0;
  let scoreSum = 0;

  for (const c of analysedComments) {
    scoreSum += c.score;
    if (c.mood === "positive") positiveCount++;
    else if (c.mood === "negative") negativeCount++;
    else neutralCount++;
  }

  const totalCommentsAnalyzed = analysedComments.length;
  const aggregateScore =
    totalCommentsAnalyzed > 0
      ? parseFloat((scoreSum / totalCommentsAnalyzed).toFixed(3))
      : 0;

  let overallMood = "Neutral";
  if (positiveCount > negativeCount && positiveCount > neutralCount) {
    overallMood = "Positive";
  } else if (negativeCount > positiveCount && negativeCount > neutralCount) {
    overallMood = "Negative";
  }

  // 8. Assemble final payload
  const payload = {
    videoId,
    cached: false,
    summary: {
      overallMood,
      totalCommentsAnalyzed,
      aggregateScore,
      breakdown: { positiveCount, neutralCount, negativeCount },
    },
    comments: analysedComments,
  };

  // 9. Store in Redis with TTL
  try {
    if (redisClient.isReady) {
      await redisClient.setEx(cacheKey, CACHE_TTL, JSON.stringify(payload));
      console.log(
        `[Cache] Stored videoId=${videoId} with TTL=${CACHE_TTL}s`
      );
    }
  } catch (cacheErr) {
    console.warn("[Cache] Redis write error (non-fatal):", cacheErr.message);
  }

  // 10. Return result
  return res.json(payload);
});

// ── Health check ──────────────────────────────────────────────
app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    redis: redisClient.isReady ? "connected" : "disconnected",
    timestamp: new Date().toISOString(),
  });
});

// ── 404 handler ───────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ error: true, message: "Route not found." });
});

// ── Global error handler ──────────────────────────────────────
app.use((err, _req, res, _next) => {
  console.error("[Unhandled Error]", err);
  res.status(500).json({
    error: true,
    message: "An internal server error occurred. Please try again.",
  });
});

// ── Start server ──────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`[Server] YouTube Sentiment API running on http://localhost:${PORT}`);
});

module.exports = app;

