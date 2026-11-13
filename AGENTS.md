# Agent rules — Babel Gold Drafting Extension

## Contracts (CONTRACTS.md)

- CONTRACTS.md lists this repo's numbered user-facing rules (`C-…`); each names the tests that guard it, named `contract <ID>: …`.
- Never change, weaken, skip, or delete a `contract` test or a CONTRACTS.md rule without the user's explicit approval in the conversation. A failing contract test means the code is wrong until the user says otherwise; "make the tests pass" is not approval.
- If a bug fix or feature conflicts with a rule, stop and ask the user before changing behaviour. Do not narrow a rule or its test to fit a fix.
- Every behaviour change lists the affected rules in its commit message (`Contracts: C-ESC-1, C-TEXT-1`, or `Contracts: none`).
- A new user-facing guarantee is added as a rule plus a `contract` test in the same commit.

## Staging builds

- A staging or test build is compiled into the same unpacked folder as the released one (`babel-gold-drafting-extension/`, `npm run build`). Never create a separate staging extension folder or a separate load workflow: the user reloads the one extension he already has in Chrome.
- Staging differs only by its inputs (`model-release.json` pins, `BABEL_DEV_LOCAL_MODEL_URL`). Say which pins the folder currently holds, give the command that restores the released ones, and never commit staging pins.
