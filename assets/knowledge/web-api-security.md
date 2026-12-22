# Web & API Security Checklist

## Transport & Security Headers
- Enforce HTTPS with `Strict-Transport-Security: max-age=31536000; includeSubDomains`.
- Set `Content-Security-Policy` restricting `default-src`, `script-src`, and `frame-ancestors`.
- Always include `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: strict-origin-when-cross-origin`.

## CORS & Cookies
- Never combine `Access-Control-Allow-Origin: *` with `Access-Control-Allow-Credentials: true`.
- Validate `Origin` against an explicit static allowlist rather than echoing request headers.
- Mark session cookies `HttpOnly; Secure; SameSite=Lax` (or `Strict`).

## JWT & Auth
- Reject `alg: none` and enforce explicit allowed algorithms server-side.
- Require short `exp` TTLs with refresh token rotation; never store secrets or PII in JWT payload claims.

## API Exposure & Redirects
- Disable GraphQL introspection, Swagger/OpenAPI, `/actuator`, `/metrics`, and `/.env` / `/.git` on public interfaces.
- Restrict redirect parameters (`?next=`, `?redirect=`, `?url=`) to relative paths or allowlisted origins.
