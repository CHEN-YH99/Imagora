import { NextRequest, NextResponse } from "next/server";

const apiBaseUrl = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://127.0.0.1:4100";
const forwardedParameters = [
  "client_id",
  "redirect_uri",
  "response_type",
  "state",
  "code_challenge",
  "code_challenge_method",
  "mode"
] as const;

export function GET(request: NextRequest) {
  let apiUrl: URL;
  try {
    apiUrl = new URL(apiBaseUrl);
  } catch {
    return fail(request);
  }
  if (
    (apiUrl.protocol !== "https:" && process.env.NODE_ENV === "production") ||
    (apiUrl.protocol !== "http:" && apiUrl.protocol !== "https:") ||
    apiUrl.username ||
    apiUrl.password
  ) {
    return fail(request);
  }

  const authorizeUrl = new URL("/api/sso/authorize", apiUrl);
  for (const name of forwardedParameters) {
    const value = request.nextUrl.searchParams.get(name);
    if (value) authorizeUrl.searchParams.set(name, value);
  }
  if (
    !authorizeUrl.searchParams.has("client_id") ||
    !authorizeUrl.searchParams.has("redirect_uri") ||
    authorizeUrl.searchParams.get("response_type") !== "code" ||
    !authorizeUrl.searchParams.has("state") ||
    !authorizeUrl.searchParams.has("code_challenge") ||
    authorizeUrl.searchParams.get("code_challenge_method") !== "S256"
  ) {
    return fail(request);
  }

  const response = NextResponse.redirect(authorizeUrl, { status: 303 });
  response.headers.set("cache-control", "no-store");
  return response;
}

function fail(request: NextRequest): NextResponse {
  const response = NextResponse.redirect(new URL("/login?error=sso_failed", request.url), { status: 303 });
  response.headers.set("cache-control", "no-store");
  return response;
}
