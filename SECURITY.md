# Security Policy

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues or pull requests.

To report a suspected vulnerability in TokenRadar (`tokenradar.co`), its static export/Pages worker, or its repository automation workflows:

- **Email:** [contact@tokenradar.co](mailto:contact@tokenradar.co)
- **Canonical contact metadata:** [`https://tokenradar.co/.well-known/security.txt`](https://tokenradar.co/.well-known/security.txt)

Please include:

- Affected URL, file path, workflow, or component
- Steps to reproduce or a minimal proof of concept
- Potential security impact (for example, secret exposure, XSS, CSP bypass, or workflow privilege escalation)

You can expect an initial best-effort acknowledgment within 72 hours.

## Supported Scope

Security updates are applied to the active `main` branch and deployed production static export (`https://tokenradar.co`). Historical git commits or archived artifacts are out of scope once superseded and rotated.

## Security Controls in This Repository

- **Dependency auditing:** Automated full-lockfile audit (`npm audit --package-lock-only --audit-level=high`) via `.github/workflows/dependency-security.yml` and Dependabot security updates.
- **Secret exposure prevention:** Pre-commit/CI tracked-file and build-output scanning via `npm run security:secrets` (`.github/workflows/secret-security.yml`) plus GitHub secret scanning and push protection.
- **Static analysis:** CodeQL code scanning for JavaScript/TypeScript and GitHub Actions workflows via `.github/workflows/codeql.yml`.
- **HTTP security headers:** Strict `Content-Security-Policy`, `Strict-Transport-Security`, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Cross-Origin-Opener-Policy`, and `Permissions-Policy` in `public/_headers`.
