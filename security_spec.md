# Security Specification - Câmara GSA

## 1. Data Invariants
- A `Process` must have a valid `cliente_id` matching an existing `User`.
- A `Process` status transitions follow a specific flow: `LEAD_NOVO` -> `AGUARDANDO_TAP` -> `TRIAGEM` ...
- `AUDITORIA_RX` records are immutable after creation and must link to a valid `Process`.
- `Transaction` records must link to a valid `Process` and have a valid amount.
- `PublicTracking` records are limited to specific status updates.

## 2. The "Dirty Dozen" Payloads
1. **Identity Spoofing**: Attempt to create a process for another user.
2. **Path Poisoning**: Inject 2KB string as `processId`.
3. **Ghost Field Injection**: Add `isVerified: true` to a user profile.
4. **Illegal Transition**: Skip from `LEAD_NOVO` to `ENCERRADO` without payment.
5. **PII Breach**: Authenticated non-owner trying to read `/usuarios/{otherUserId}`.
6. **Immutable Field Attack**: Try to change `cliente_id` on an existing process.
7. **Resource Exhaustion**: Send 1MB string in `strategy` field.
8. **Admin Escalation**: Try to set `tipo_usuario: 'ADMIN'` during creation.
9. **Relational Orphan**: Create a process with a non-existent `cliente_id`.
10. **Global Overwrite**: Attempting to write to `/config/tracking` as a non-admin.
11. **Spoofed Timestamp**: Send client-side `ultima_atualizacao` in the future.
12. **Blanket Read Scam**: Trying to `list` all processes with a simple `isSignedIn()` check.

## 3. Test Runner Concept
The tests will ensure that:
- `create` fails if required fields are missing or incorrectly typed.
- `update` fails if illegal fields (like `ownerId`) are modified.
- `list` fails if query filters (like `cliente_id == auth.uid`) are not present.
