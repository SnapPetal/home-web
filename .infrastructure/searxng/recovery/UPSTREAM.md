# Official Secrets Manager resolver pin

`asm-exec` is copied verbatim from AWS's merged fix:

- Repository: https://github.com/aws/agent-toolkit-for-aws
- Commit: `6d1de54ace0ba876d8c1d099fe5d7d8a7e8d384c` (PR #296).
- File: `plugins/aws-core/skills/aws-secrets-manager/references/asm-exec`.
- Git blob: `cabd8886fa35e0ee9004e1b449124c4eb1691712`.
- SHA-256: `05a9f8164b63b286bcf88bf4223c95b799e0ecaada45ddcd805567f57b20299f`.

The old `aws___call_aws` tool was removed. This official version uses
`aws___run_script` with its `code` argument, handles the `return_value` envelope,
and defaults to a 30-second MCP transport timeout. It also resolves environment
references. See the [merged fix](https://github.com/aws/agent-toolkit-for-aws/commit/6d1de54ace0ba876d8c1d099fe5d7d8a7e8d384c)
and [AWS's current tool documentation](https://docs.aws.amazon.com/agent-toolkit/latest/userguide/understanding-mcp-server-tools.html).

The production launcher still discards the resolver's stderr. Upstream can print
server error text there; do not expose that stream as diagnostics. Our separate
preflight reports fixed stage/category labels and numeric HTTP status only.
The launcher rejects inherited dynamic references, allowing only its two explicit
approved credential references. No service, version, permission or image guard
is relaxed.

Preflight validates the advertised `aws___run_script` input schema, then runs a
literal-only public marker script. The marker's synthetic `SecretString` field
checks compatibility with the unchanged official parser; it is not a secret.
The probe performs no AWS API call, reads no environment and prints nothing.
The result must have the exact expected return value, no task ID or error/output
streams, and be understood by the official parser. Only fixed success/failure
diagnostics are emitted. Unexpected or asynchronous responses remain blocked.

Synthetic tests never contact AWS or retrieve secrets. Passing the probe verifies
the tool/schema/parser contract, not permission to resolve the real credentials.
Actual credential resolution still happens only through `asm-exec` after all
existing execution gates pass. No custom direct secret-read fallback is added.
