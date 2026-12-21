# Wiki tools

`@deepseek-ai/dsh-tool-wiki-tools` registers `wiki_read` and `wiki_write` for a Markdown knowledge directory inside the current workspace. The default directory is `.wiki`.

## Read a page

Read `.wiki/_index.md` first, then pass an indexed relative path to `wiki_read`. The tool rejects paths outside the configured Wiki directory and reports a missing page without hiding other filesystem errors.

## Write a page

`wiki_write` requires an active Session and the current sandbox policy must allow the write. New files use an atomic create-if-absent operation. Use `overwrite: true` only when the caller has a reviewed replacement. Update page frontmatter, the index and `log.md` together when adding durable knowledge.

See [the design document](../../../docs/design/wiki-tools.md) for the file protocol, access rules and acceptance cases.
