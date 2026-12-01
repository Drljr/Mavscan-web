import { NextResponse } from "next/server";
import { getLeadsApiUrl } from "@/lib/api-url";
import { siteConfig } from "@/lib/site";

// Render free tier can take ~30s+ to wake from a cold start.
const BACKEND_TIMEOUT_MS = 45_000;
const MAX_BODY_BYTES = 10_000;
const REQUIRED_FIELDS = [
  ["fullName", "Full name"],
  ["email", "Email"],
  ["country", "Country"],
] as const;
const OPTIONAL_FIELDS = ["phone", "city", "_honeypot"] as const;

// Same-site requests from the waitlist form always send Origin on POST. Allow the
// deployment's own host (covers previews and local dev) and the canonical site URL.
function isAllowedOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true; // Non-browser clients; an Origin check only stops cross-site browsers.

  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }

  return originHost === new URL(request.url).host || originHost === new URL(siteConfig.url).host;
}

function getClientIp(request: Request): string | null {
  // The first x-forwarded-for entry is client-controlled. The last one was added by the
  // proxy in front of us (Vercel replaces the header with a single trusted entry).
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    return forwarded.split(",").at(-1)?.trim() || null;
  }

  return request.headers.get("x-real-ip");
}

function errorResponse(status: number, message: string) {
  return NextResponse.json({ success: false, message }, { status });
}

export async function POST(request: Request) {
  if (!isAllowedOrigin(request)) {
    return errorResponse(403, "Forbidden.");
  }

  const backendUrl = getLeadsApiUrl();
  if (!backendUrl) {
    console.error("[api/leads] API_URL is not set");
    return errorResponse(500, "Something went wrong on our end. Please try again shortly.");
  }

  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) {
    return errorResponse(413, "Request too large.");
  }

  const body = await request.text();
  if (body.length > MAX_BODY_BYTES) {
    return errorResponse(413, "Request too large.");
  }

  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return errorResponse(400, "Invalid request. Please refresh the page and try again.");
  }

  if (typeof payload !== "object" || payload === null) {
    return errorResponse(400, "Invalid request. Please refresh the page and try again.");
  }

  const fields = payload as Record<string, unknown>;
  const errors = REQUIRED_FIELDS.filter(
    ([key]) => typeof fields[key] !== "string" || !(fields[key] as string).trim(),
  ).map(([, label]) => `${label} is required.`);

  if (errors.length > 0) {
    return NextResponse.json({ success: false, message: "Invalid input", errors }, { status: 400 });
  }

  // Forward only known fields, never the raw body.
  const lead: Record<string, string> = {};
  for (const [key] of REQUIRED_FIELDS) {
    lead[key] = fields[key] as string;
  }
  for (const key of OPTIONAL_FIELDS) {
    if (typeof fields[key] === "string") lead[key] = fields[key];
  }

  const clientIp = getClientIp(request);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  if (clientIp) {
    headers["X-Forwarded-For"] = clientIp;
    headers["X-Real-IP"] = clientIp;
  }

  let backendResponse: Response;

  try {
    backendResponse = await fetch(backendUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(lead),
      signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      console.error(`[api/leads] backend timed out after ${BACKEND_TIMEOUT_MS}ms`);
      return errorResponse(504, "Our server is taking too long to respond. Please try again in a moment.");
    }

    console.error("[api/leads] backend unreachable:", err);
    return errorResponse(502, "We couldn't reach our server. Please try again shortly.");
  }

  if (backendResponse.status >= 500) {
    console.error(`[api/leads] backend returned ${backendResponse.status}`);
    return errorResponse(502, "Something went wrong on our end. Please try again shortly.");
  }

  let data: unknown;
  try {
    data = await backendResponse.json();
  } catch {
    console.error(`[api/leads] backend returned non-JSON (status ${backendResponse.status})`);
    return errorResponse(502, "Something went wrong on our end. Please try again shortly.");
  }

  const retryAfter = backendResponse.headers.get("Retry-After");

  return NextResponse.json(data, {
    status: backendResponse.status,
    headers: retryAfter ? { "Retry-After": retryAfter } : undefined,
  });
}
