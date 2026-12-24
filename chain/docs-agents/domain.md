# Domain Docs

How the engineering skills consume this repo's documentation when exploring.
Edit this file to match the repo: it is a starter, and install never overwrites your edits.

## Before exploring, read these

- **`CLAUDE.md`**: the working rules for this repo.
- **`GLOSSARY.md`** at the root and **`docs/adr/`**, if they exist. If they do
  not, proceed silently; do not flag their absence or propose creating them
  upfront. `/domain-modeling` creates them lazily, when a term or a decision
  actually needs resolving.

## Use the project's vocabulary

Name things the way `CLAUDE.md` and the glossary do. A concept with no
existing term is a signal: either the language is being invented and should be
reconsidered, or there is a real gap worth noting for `/domain-modeling`.

## Flag conflicts

Where output contradicts a settled decision (an ADR, or a decisions section in
`CLAUDE.md`), surface it rather than silently overriding it.
