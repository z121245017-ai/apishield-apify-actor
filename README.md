# ApiShield — OpenAPI 3.0/3.1, Swagger 2.0 & JSON Breaking-Change Contract Auditor

Apify Pay-Per-Event Actor for catching **API breaking changes before production deploys**. Evaluates **request contravariance** (newly required fields, tightened enums/types) and **response covariance** (removed fields, nullable widenings, type shifts), outputs a SemVer gate verdict, and writes an **RFC 8594 Sunset + BFF migration guide** to Key-Value Store.

## Supported Inputs

- **Remote Spec URLs (`baseSpecUrl` / `headSpecUrl`)**: Compare any two OpenAPI JSON/YAML URLs (including raw GitHub commits/branches).
- **Batch Pairs (`contractPairs`)**: Audit multiple microservices in a single Actor run.
- **Inline Specs (`baseSpec` / `headSpec`)**: Paste OpenAPI, Swagger 2.0, or raw JSON response samples directly.

## Pay-Per-Event (PPE) Billing Events

| Event Name | Trigger | Recommended Price |
| :--- | :--- | :---: |
| `contract-diff-audited` | 1 contract pair diffed and pushed to Dataset | `$0.05` |
| `migration-guide-generated` | 1 Markdown changelog & BFF migration guide written to Key-Value Store | `$0.03` |

Runs on lightweight `256 MB` Node.js 20 containers with zero browser overhead.

## Local Verification

```bash
npm test
```

## License

MIT — built by NovaCraft Studio (`https://github.com/z121245017-ai`).
