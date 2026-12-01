import dotenv from 'dotenv';
import express, { NextFunction, Request, Response } from 'express';
import axios, { AxiosError } from 'axios';
import cors from 'cors';

dotenv.config();

const app = express();
const PORT: string | number = process.env.PORT || 5001; // Use the port provided by the host or default to 5001

// ---------------------------------------------------------------------------
// eBay API payload shapes (Browse API + OAuth). Only the fields this service
// actually reads are modelled; search/item responses are passed through to
// the client unchanged, so their interfaces describe the documented shape
// without pretending to be exhaustive.
// ---------------------------------------------------------------------------
interface EbayTokenResponse {
  access_token: string;
  expires_in: number;
  token_type?: string;
}

interface EbayErrorDetail {
  errorId?: number;
  domain?: string;
  category?: string;
  message?: string;
  longMessage?: string;
}

interface EbayErrorResponse {
  errors?: EbayErrorDetail[];
}

interface EbayMoney {
  value: string;
  currency: string;
}

interface EbayItemSummary {
  itemId: string;
  title: string;
  price?: EbayMoney;
  image?: { imageUrl: string };
  itemHref?: string;
  condition?: string;
  [key: string]: unknown; // summaries carry many more fields; we pass them through
}

interface EbaySearchResponse {
  total: number;
  limit: number;
  offset: number;
  itemSummaries?: EbayItemSummary[];
  [key: string]: unknown;
}

interface EbayItemResponse {
  itemId: string;
  title: string;
  price?: EbayMoney;
  [key: string]: unknown; // full item payload is passed through untouched
}

/** Query parameters accepted by GET /api/ebay/search. */
interface EbaySearchQuery {
  query?: string;
  limit?: string;
  offset?: string;
}

/** Parameters forwarded to the eBay item_summary/search endpoint. */
interface EbaySearchParams {
  q: string;
  category_ids: string;
  limit?: string;
  offset?: string;
}

// ---------------------------------------------------------------------------
// eBay environment: EBAY_ENV=sandbox|production (default: sandbox).
// Both the OAuth token endpoint and the Browse API live on the same host.
// ---------------------------------------------------------------------------
type EbayEnv = 'sandbox' | 'production';

const EBAY_ENV: EbayEnv =
  (process.env.EBAY_ENV || 'sandbox').toLowerCase() === 'production'
    ? 'production'
    : 'sandbox';
const EBAY_API_HOST =
  EBAY_ENV === 'production'
    ? 'https://api.ebay.com'
    : 'https://api.sandbox.ebay.com';

const HTTP_TIMEOUT_MS = 10000; // 10s on every upstream eBay call

// ---------------------------------------------------------------------------
// CORS: ALLOWED_ORIGINS is a comma-separated list of origins
// (default: http://localhost:5173 for local front-end development).
// ---------------------------------------------------------------------------
const allowedOrigins: string[] = (
  process.env.ALLOWED_ORIGINS || 'http://localhost:5173'
)
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: allowedOrigins,
    methods: ['GET', 'POST'],
    credentials: true, // Allow cookies and credentials
  })
);

// ---------------------------------------------------------------------------
// Credential check: endpoints fail fast with a clean 503 naming the missing
// configuration instead of surfacing a generic 500 from a doomed token call.
// ---------------------------------------------------------------------------
const missingConfig = (): string[] => {
  const missing: string[] = [];
  if (!process.env.EBAY_CLIENT_ID) missing.push('EBAY_CLIENT_ID');
  if (!process.env.EBAY_CLIENT_SECRET) missing.push('EBAY_CLIENT_SECRET');
  return missing;
};

const requireEbayConfig = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const missing = missingConfig();
  if (missing.length > 0) {
    res.status(503).json({
      error: `eBay backend is not configured: missing ${missing.join(', ')}`,
      missing,
    });
    return;
  }
  next();
};

// ---------------------------------------------------------------------------
// Token caching (with a 60-second safety margin before the stated expiry)
// ---------------------------------------------------------------------------
let ebayToken: string | null = null;
let tokenExpiry = 0;

const getEbayToken = async (): Promise<string> => {
  if (ebayToken && tokenExpiry > Date.now()) {
    return ebayToken; // Return cached token if it's still valid
  }

  const response = await axios.post<EbayTokenResponse>(
    `${EBAY_API_HOST}/identity/v1/oauth2/token`,
    new URLSearchParams({
      grant_type: 'client_credentials',
      scope: 'https://api.ebay.com/oauth/api_scope',
    }),
    {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      auth: {
        username: process.env.EBAY_CLIENT_ID ?? '',
        password: process.env.EBAY_CLIENT_SECRET ?? '',
      },
      timeout: HTTP_TIMEOUT_MS,
    }
  );

  // Cache the token, expiring it slightly early as a safety margin
  ebayToken = response.data.access_token;
  const ttlMs = (response.data.expires_in || 7200) * 1000;
  tokenExpiry = Date.now() + Math.max(ttlMs - 60000, 0);

  return ebayToken;
};

// ---------------------------------------------------------------------------
// Upstream error handling: pass eBay's HTTP status through with a clean
// message (eBay's first error message when present); timeouts → 504,
// unreachable upstream → 502. Never dumps raw upstream payloads/headers.
// ---------------------------------------------------------------------------
const handleEbayError = (
  res: Response,
  error: unknown,
  fallbackMessage: string
): void => {
  if (axios.isAxiosError(error)) {
    const axiosError = error as AxiosError<EbayErrorResponse>;
    if (axiosError.response) {
      const status = axiosError.response.status;
      const upstreamErrors = axiosError.response.data?.errors;
      const detail =
        Array.isArray(upstreamErrors) && upstreamErrors[0]?.message
          ? upstreamErrors[0].message
          : fallbackMessage;
      console.error(`eBay upstream error (${status}):`, detail);
      res.status(status).json({ error: detail });
      return;
    }
    if (axiosError.code === 'ECONNABORTED') {
      console.error('eBay request timed out');
      res.status(504).json({ error: 'eBay request timed out' });
      return;
    }
  }
  console.error(
    'eBay request failed:',
    error instanceof Error ? error.message : error
  );
  res.status(502).json({ error: fallbackMessage });
};

// Health check
app.get('/health', (req: Request, res: Response) => {
  res.json({
    ok: true,
    ebayConfigured: missingConfig().length === 0,
    env: EBAY_ENV,
  });
});

// Endpoint to fetch a single item by ID
app.get(
  '/api/ebay/item/:itemId',
  requireEbayConfig,
  async (req: Request, res: Response) => {
    const { itemId } = req.params;

    if (!itemId) {
      res.status(400).json({ error: 'Item ID is required' });
      return;
    }

    try {
      // Get eBay token (cached or new)
      const token = await getEbayToken();
      // Make a request to the eBay API
      const response = await axios.get<EbayItemResponse>(
        `${EBAY_API_HOST}/buy/browse/v1/item/${encodeURIComponent(itemId)}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
          },
          timeout: HTTP_TIMEOUT_MS,
        }
      );

      // Return the item data
      res.json(response.data);
    } catch (error) {
      handleEbayError(res, error, 'Failed to fetch item from eBay');
    }
  }
);

// Proxy endpoint for eBay search
app.get(
  '/api/ebay/search',
  requireEbayConfig,
  async (req: Request, res: Response) => {
    const { query, limit, offset } = req.query as EbaySearchQuery;

    if (!query) {
      res.status(400).json({ error: 'Query parameter is required' });
      return;
    }

    try {
      // Get eBay token (cached or new)
      const token = await getEbayToken();

      // Search eBay (limit/offset are omitted entirely when not provided —
      // the previous version interpolated them as "limit=undefined")
      const params: EbaySearchParams = { q: query, category_ids: '267' }; // 267 = Books category
      if (limit !== undefined) params.limit = limit;
      if (offset !== undefined) params.offset = offset;

      const searchResponse = await axios.get<EbaySearchResponse>(
        `${EBAY_API_HOST}/buy/browse/v1/item_summary/search`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
          },
          params,
          timeout: HTTP_TIMEOUT_MS,
        }
      );

      res.json(searchResponse.data);
    } catch (error) {
      handleEbayError(res, error, 'Failed to search eBay');
    }
  }
);

// Export the app so a serverless runtime (Vercel's @vercel/node builder)
// can import it and serve it as a function without it listening on a port.
export = app;

// Start the server only when run directly (`npm start` / `node dist/server.js`)
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(
      `Backend server running on http://localhost:${PORT} (eBay env: ${EBAY_ENV}, configured: ${
        missingConfig().length === 0
      })`
    );
  });
}
