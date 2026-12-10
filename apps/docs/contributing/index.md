# Contributing to SilentSuite

Thank you for your interest in contributing to SilentSuite. This guide will help you get set up and start contributing.

---

| Guide | Description |
|---|---|
| [Development Setup](./dev-setup.md) | Get a local dev environment running |
| [Architecture Overview](./architecture-overview.md) | How the codebase is organized |
| [Code Conventions](./code-conventions.md) | Style guide and patterns we follow |
| [Testing](./testing.md) | How to run and write tests |
| [Authenticated Restore Smoke](https://github.com/silentsuite-io/silentsuite/blob/main/docs/contributing/authenticated-restore-smoke.md) | Verify encrypted-session restore with redacted diagnostics |
| [Notes Markdown Profile](https://github.com/silentsuite-io/silentsuite/blob/main/docs/contributing/notes-markdown.md) | What a note may contain and how clients show it, with shared test vectors |
| [Pull Request Guide](./pull-request-guide.md) | How to submit changes |
| [Translation Guide](https://github.com/silentsuite-io/silentsuite/blob/main/TRANSLATING.md) | Help translate the web app safely and consistently |

---

## Before You Start

If this is your first contribution, start with an issue labeled [good first issue](https://github.com/silentsuite-io/silentsuite/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22). These are intentionally small and should have exact files and acceptance criteria. If anything is unclear, ask in the issue before opening a PR.

- Do not paste passwords, API keys, recovery phrases, `.env` values, or private calendar/contact/task content into issues, PRs, screenshots, or logs.
- Redact sensitive values before posting debug output.

1. **Read the [Development Setup](./dev-setup.md) guide** to get the project running locally.
2. **Check existing issues** on [GitHub](https://github.com/silentsuite-io/silentsuite/issues) for something to work on, or open a new issue to discuss your idea before writing code.
3. **Follow the [Pull Request Guide](./pull-request-guide.md)** when submitting changes.
4. **For translations, read the [Translation Guide](https://github.com/silentsuite-io/silentsuite/blob/main/TRANSLATING.md)** before adding or updating locale files.

## First PR Checklist

- Keep the PR focused on one issue only.
- Mention the issue number in the PR description.
- Include screenshots for visual or docs changes when helpful.
- Say what you tested, or state that the change is docs-only.

## Code of Conduct

Be respectful, constructive, and inclusive. We're building privacy tools for everyone.

## License

By contributing to SilentSuite, you agree that your contributions will be licensed under the license that applies to the component you are modifying: AGPL-3.0-only for the server, web, self-host, and documentation components; GPL-3.0-only for the Android sync adapter; and the terms in bridge/LICENSE (GNU AGPL v3 or later) for the Bridge. Check the LICENSE file in the subtree you are contributing to.
