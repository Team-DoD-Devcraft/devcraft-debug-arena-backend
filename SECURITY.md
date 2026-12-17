# Security Policy

## Reporting a Vulnerability (Private Only)

Never open a public GitHub issue for security vulnerabilities, sandbox escapes, or credential leaks.
Report vulnerabilities privately via GitHub **Security -> Advisories -> Report a vulnerability** (Private Vulnerability Reporting) or contact the repository Owners directly.

## Security Baseline

- Asymmetric JWT verification (`jose` HTTPS JWKS + algorithm allowlist + `iss`/`aud`/`sub`/`exp`/`iat` enforcement) fails closed (`401`/`503`).
- Evaluator containers must remain isolated and non-privileged (`Dockerfile.evaluator`).
- Security CI runs secret-hygiene scanning and blocking `npm audit --omit=dev --audit-level=high`.
