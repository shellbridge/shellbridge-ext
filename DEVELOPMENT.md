# ShellBridge extension: developer guide

For contributors and maintainers. For what the extension does and how users install and use it, see [README.md](README.md).

---

## Development

```bash
cd extension && node --test tests
```

Tests cover the protocol parser, signatures, and provider adapter configs.

| Path | Contents |
| --- | --- |
| `adapters/` | Provider selectors and shared logic |
| `icons/` | Generated extension icons |
| `images/` | README demo poster |
| `publish/` | Packaging, icon generation, store builds |
| `tests/` | Node built-in test runner suites |

---

## Provider adapters

Adapters live in `extension/adapters/`:

- `protocol.js` parses `<shell_call>` and `<shell_goal>` blocks, formats `<shell_result>` and holds the pure goal-check and panel helpers
- `base.js` holds the shared implementation
- one file per provider only declares its selectors

| Provider | Composer | Send control | Responses |
| --- | --- | --- | --- |
| ChatGPT | `#prompt-textarea`, `#mobile-composer-prompt`, `[data-composer-input]` | `button[type="submit"]` or primary-action icon | `data-turn` / `data-markdown-text-style`; logged-out fallback reads code blocks containing `<shell_call>` |
| DeepSeek | `textarea[name="search"]` | `div[role="button"].ds-button--primary` | Prompt handed off from `www.deepseek.com` through the URL fragment |
| Copilot | Lexical `contenteditable` (`data-lexical-editor="true"`) | `div[data-composer-send-slot]` on the cloud shell | `data-message-id`; user turns never executed |
| Claude | Not verified | Not verified | Stub |

> [!IMPORTANT]
> Copilot renders one code block as two sibling elements: a hidden plaintext copy and the visible block. Hidden duplicates are dropped. Two *visible* identical commands still count as two calls.

---

## Publish for the stores

`extension/publish/publish.sh` builds a store-ready package per store from one source tree, without changing it.

```bash
cd extension && bash publish/publish.sh          # both, version from manifest.json
bash publish/publish.sh --chrome                 # Chrome Web Store only
bash publish/publish.sh --firefox --keep         # AMO package, keep unpacked build
```

Output in `publish/dist/` (gitignored):

- `shellbridge-chrome-<version>.zip`: Chrome Web Store
- `shellbridge-firefox-<version>.zip`: addons.mozilla.org

Every build is validated before zipping: each manifest path must exist and each script must parse.

### Chrome vs Firefox

| | Chrome | Firefox |
| --- | --- | --- |
| Background | `service_worker` | Event page (`background.scripts`) |
| Add-on ID | Release extension ID | `shellbridge-firefox@dpax.fr` (`--firefox-id` overrides) |
| Minimum version | n/a | `strict_min_version` 142 |
| Data permissions | n/a | `data_collection_permissions` (required by AMO) |

Scripts use `browser.*` when available and fall back to `chrome.*`.

Icons are generated from `publish/icons/`: `bash publish/icons.sh`. `icons/logo.png` is source art and is excluded from packages.

See also [publish/store-listing.md](publish/store-listing.md).
