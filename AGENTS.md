# Agent Guide — ep_comments_page

Adds comments on sidebar and link it to the text.  For no-skin use ep_page_view.

<!-- BEGIN etherpad-shared-rules -->
## Shared Etherpad rules

This plugin follows Etherpad core's agent rules: https://github.com/ether/etherpad/blob/develop/AGENTS.md (section "Rules for plugin repositories"). The most important ones are copied below for agents that can't follow links. Don't edit this block here: change it in core (`bin/plugins/lib/agents-shared-rules.md`). CI fails when this copy differs from core's.

- **Name:** the project is "Etherpad". Never call it "etherpad-lite" in new text.
- **i18n:** every user-facing string (text, `title`, `aria-label`, `placeholder`, alt text, error messages) goes through i18n, e.g. `data-l10n-id` with the key in `locales/en.json`. Only edit `en.json`; other languages come from translatewiki. Don't put a hardcoded English `aria-label` next to a `data-l10n-id`.
- **Tests:** every bug fix ships with a regression test in the same commit. Never edit an existing test just to make it pass; fix the code instead.
- **UI changes:** a human clicks through the change on a running instance before the PR is opened, and the PR includes screenshots of the changed element.
- **Branches:** work on a feature branch and open a PR. Never push to the default branch.
- **PRs:** conventional title (`fix: …`, `feat: …`, `docs: …`) and a short, plain description. Say which AI tool wrote the code, and add its Co-Authored-By trailer to commits.
- **Node:** `engines.node` is `>=22`.
- **Compatibility:** don't break existing pads, export formats or settings. New features are off by default.
<!-- END etherpad-shared-rules -->

## Tech stack

* Etherpad plugin framework (hooks declared in `ep.json`)
* EJS templates rendered server-side via `eejsBlock_*` hooks
* html10n for i18n (`locales/<lang>.json`, `data-l10n-id` in templates)
* `ep_plugin_helpers` for shared boilerplate

## Project structure

```
ep_comments_page/
├── AGENTS.md
├── CONTRIBUTING.md
├── apiUtils.js
├── commentManager.js
├── ep.json
├── exportHTML.js
├── index.js
├── locales/
│   ├── ar.json
│   ├── be-tarask.json
│   ├── bn.json
│   ├── cs.json
│   ├── da.json
│   ├── de.json
│   └── ...
├── package.json
├── static/
│   ├── css/
│   ├── js/
│   ├── tests/
├── templates/
│   ├── commentBarButtons.ejs
│   ├── commentIcons.html
│   ├── comments.html
│   ├── layout.ejs
│   ├── menuButtons.ejs
│   ├── styles.html
```

## Helpers used

* `padToggle` (client sub-path) from `ep_plugin_helpers`
* `padToggle` (server) from `ep_plugin_helpers`


## Helpers NOT used

_To be audited in the helpers-adoption sweep (Phase 4)._


## Running tests locally

`ep_comments_page` runs inside Etherpad's test harness. From an etherpad checkout that has installed this plugin via `pnpm run plugins i --path ../ep_comments_page`:

```bash
# Backend (Mocha) — harness boots its own server
pnpm --filter ep_etherpad-lite run test

# Playwright — needs `pnpm run dev` in a second terminal
pnpm --filter ep_etherpad-lite run test-ui
```

## Standing rules for agent edits

* PRs target `main`. Linear commits, no merge commits.
* No nested interactive elements (no `<button>` inside `<a>`).

## Quick reference: hooks declared in `ep.json`

* Server: `padInitToolbar`, `padRemove`, `padCopy`, `socketio`, `expressCreateServer`, `collectContentPre`, `eejsBlock_editbarMenuLeft`, `eejsBlock_scripts`, `eejsBlock_mySettings`, `eejsBlock_padSettings`, `eejsBlock_styles`, `loadSettings`, `clientVars`, `exportHtmlAdditionalTagsWithData`, `getLineHTMLForExport`, `exportEtherpadAdditionalContent`, `exportHTMLAdditionalContent`, `handleMessageSecurity`
* Client: `postToolbarInit`, `postAceInit`, `collectContentPre`, `aceAttribsToClasses`, `aceEditorCSS`, `aceEditEvent`, `aceInitialized`, `handleClientMessage_CLIENT_MESSAGE`

When adding a hook, register it in both `ep.json` *and* the matching `exports.<hook> = ...` in the JS file.
