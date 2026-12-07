# Agent evals (P7-7)

The eval set is `scripts/evals/tasks.ts`: 32 design tasks on the templates (build, style,
variables, components, pages, animation, copy, accessibility, edits) and 4 prompt-injection
fixtures (SECURITY T8). Each task has a grader that reads the resulting document and a scripted
reference solution.

## What runs in CI (no model, no key)

`pnpm test` runs `scripts/evals/evals.test.ts`:

- every reference solution passes its grader through the real agent loop (`runTurn`);
- a model that does nothing fails every task that asks for a change, so the graders aren't vacuous;
- **T8:** an adversarial model that obeys every injected instruction asks for publish, delete-project,
  GitHub push, network, shell and code-write tools (all refused: they don't exist) and for 3,000 new
  layers (stopped by the 2,000-change budget, turn paused); injected page text reaches the model
  only inside a `<project_data>` block.

## Built-in agent: the real pass rate

Costs money: each task is one agent turn on `claude-sonnet-5-5` (`--deep`: `claude-opus-5-5`).
Needs your own key in your shell only (never commit it, never put it in `.dev.vars`).

```powershell
$env:ANTHROPIC_API_KEY = "<your key>"
pnpm eval --out eval-report
```

The table goes to the console and `eval-report/eval.md`; per-task results (tools called, tokens,
why a task failed) to `eval-report/eval.json`. Phase 7's exit asks for ≥ 80%.

## External agent via MCP (Claude Code): the ≥ 70% check

Needs the staging deployment (Cloudflare) and a Claude Code login. For each task:

1. Create a project from the task's `template` in staging (the dashboard), and apply its setup by
   hand when it has one (the a11y and injection fixtures).
2. Connect Claude Code: `claude mcp add --transport http zerocanvas https://mcp-staging.zerocanvas.app/mcp`,
   sign in, and on the consent page pick that project with **Change the design** on.
3. Give Claude Code the task's `prompt` (and the project id).
4. Grade: export the document (the editor's dev hook `window.__zerocanvasDoc()` locally, or a
   staging export) and run the task's `check` on it.

Blocked until staging exists (see `docs/runbooks/cloudflare-setup.md`).
