<!-- PRs need a linked issue a maintainer has /approved, or they are closed. See CONTRIBUTING.md. -->

## Summary

<!-- Two or three nonempty lines, at most 400 characters in all. Everything else goes in the block below. -->

<details>
<summary>Implementation details</summary>

<!-- Door and Cleanup are quick signals for reviewers. Keep both lines. -->

**Door:** `two-way` | `one-way`
<!--
two-way: cheap to reverse, ship and change later if it is wrong.
one-way: expensive to undo, so spend the review here. A stored Kuzu shape, a
serialized format, a public error code or API field, or anything frozen into the
conformance snapshot is one-way.
-->

**Cleanup:** `none` | `needed` | `done`
<!--
none: no old path left behind.
needed: something is left to delete later; name it below.
done: the old path is already removed in this PR.
Greenfield: do not keep a backward-compat path (see AGENTS.md).
-->

**What to delete:** <!-- only when Cleanup is needed -->

### Decisions

None.

### Validation

<!--
What you ran and what it proves. For any behaviour change, confirm parity across
both SDKs: Python and TypeScript, the mirrored conformance fixtures, and
docs/errors.md for any new or changed error. Name each new long-lived test and
say why the existing tests do not already cover it.
-->

### Limits

None.

### Linked issue

Closes #

### AI Assistance

<!--
List any AI tools used to prepare this PR (model and reasoning effort), or write "None". Keep this section.

| Model | Effort |
|-------|--------|
| GPT-6 Astra | High |
-->

### Checklist

- [ ] Implements an issue a maintainer has `/approved`.
- [ ] Small and scoped to that issue.
- [ ] New errors have a code and hint, the same on API, CLI, and MCP in both SDKs (see `AGENTS.md`).
- [ ] Breaking changes described below, or none.

### Breaking changes

None.

</details>
