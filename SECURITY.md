# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through
[GitHub's private vulnerability reporting](https://github.com/edgetime-dev/edgetime/security/advisories/new).
Do not open a public issue.

Include the affected package and version, what an attacker can do, and the smallest request or
code that shows it. You will get an acknowledgement within three working days and an assessment
within ten. Fixes are released as a patch version and announced in a GitHub security advisory,
with credit to the reporter unless you ask otherwise.

## Supported versions

Only the latest minor release of each `@edgetime/*` package receives security fixes.

## Verifying a release

Every package is published from GitHub Actions with npm provenance. To check the packages you
installed, run:

```sh
npm audit signatures
```
