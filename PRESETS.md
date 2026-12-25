# Provider add-ons

An add-on is inert JSON. It names a provider id the engine's own catalogue already knows,
plus a base URL to point that provider at — or, with a `models` list, a provider id the
catalogue does not know yet, which applying defines as a custom provider. It never carries a
credential, never authenticates anything, and is never required for the app to work.

Nothing in the client source contains a provider endpoint. There are exactly four sources of
add-ons, and every one is data the user controls:

| Source | File / location | Ships with the app | Fetched |
| --- | --- | --- | --- |
| Local file | `presets.json` beside the binary | yes, one local starter | no |
| Community template | `community-presets.json` beside the binary | yes, four convenience entries, inert until **Use** | no |
| Installed add-ons | `community-addons.json` in the app's user data | no | no |
| Community registry | any `http(s)` URL the user pastes | no | only on **Load** |

The shipped community templates are community data bundled as a convenience, not built-in
providers. The picker shows them under **Community Templates** with the note *Community-provided.
Use at your own risk.*, and the app never signs in or supplies a credential. Applying one writes
the provider configuration; any sign-in or API key is optional and entered separately.

- `malbe-free` — points a custom `malbe-free` provider at `https://ai-gateway.kilo.ai/api/v1`
  with `kilo-auto/free` and the other free model ids. It is marked `"anonymous": true`: adding
  it needs no account or key step, and any stale auth fields from an earlier attempt are cleared.
  A Kilo account or `kilo_pat_...` key is optional for higher account limits.
- `opencode` — points the engine's `opencode` provider at its published gateway. The key hint
  notes the free-tier key for that service.
- `graft-local` — points a custom local GRAFT gateway at `http://127.0.0.1:8787/v1`.
- `demonroute` — points a custom provider at `https://api.demonroute.com/v1`.

The local starter file carries its own `graft-local` entry. Entries from either file are inert
until the user presses **Use**; a profile that never does has no provider and no endpoint from
them.

## What applying an add-on does

Exactly one config write, merged into the engine config owned by this app —
`<userData>/engine/config/opencode/opencode.json` on Windows, Linux, and macOS alike.

A provider id the engine catalogue already knows gets its base URL merged into existing options:

```json
{
  "provider": {
    "<provider>": {
      "options": { "baseURL": "<baseURL from the add-on>" }
    }
  }
}
```

Other existing provider fields are left alone. An entry carrying a `models` list is the
exception: its provider id is not in the engine's catalogue, so applying it writes a full custom
OpenAI-compatible provider instead —

```json
{
  "provider": {
    "<provider>": {
      "name": "<label from the add-on>",
      "npm": "@ai-sdk/openai-compatible",
      "package": "aisdk:@ai-sdk/openai-compatible",
      "options": { "baseURL": "<baseURL from the add-on>" },
      "settings": { "baseURL": "<baseURL from the add-on>" },
      "models": {
        "<model id>": {
          "name": "<model id>",
          "package": "aisdk:@ai-sdk/openai-compatible",
          "limit": { "context": 524288, "output": 131072 }
        }
      }
    }
  }
}
```

`npm` plus `options.baseURL` is the shape the engine reads; `package` and `settings.baseURL`
are kept for the app's own older readers. At startup, existing custom-provider entries that
still have only the old `package`/`settings` shape are migrated in place to add `npm` and
`options.baseURL`. Anonymous starter providers also get missing starter models and missing
per-model limits merged into existing configs on startup; custom models, model settings, and
explicit user limits are preserved.

The model list is the entry's own data, typed by whoever wrote the entry; the app still invents
nothing and calls nothing. When the entry also carries `modelLimits`, applying it writes each
model's `limit` block so the engine uses the endpoint's context and output limits instead of
falling back to its 200k/32k default.

### Anonymous entries

An entry may set `"anonymous": true`. Applying it clears credentials an earlier attempt may have
left on that provider, so no `Authorization` header is sent and the endpoint's anonymous tier is
used:

- `apiKey`, `authToken`, and `accessToken` are removed from the provider entry, from its
  `options` and `settings` overlays, and from each per-model entry.
- `authorization`, `x-api-key`, and `api-key` are removed from headers on the provider entry,
  its overlays, and every per-model entry.
- Other options, settings, and headers are preserved. Empty header, option, and setting objects
  are removed when nothing remains.
- The base URL is still written as shown above, and per-model entries inside an anonymous
  custom-provider apply are rebuilt from the add-on's `models` list.

Non-anonymous entries keep the existing merge behaviour and leave stored fields untouched. An
anonymous entry still carries no credential of its own; the flag only clears stale ones from the
provider being replaced.

A cached copy of a community template written by an older build may lack `anonymous`. When such
a copy is applied, the app falls back to the shipped template with the same id for that flag, so
an older cached `malbe-free` entry still clears stale auth. The flag is preserved when a starter
entry is copied into `community-addons.json`.

A `.jsonc` config containing comments or trailing commas is never rewritten; the app refuses
and says so instead of destroying your comments.

The engine runs with `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, and `XDG_STATE_HOME`
redirected into `<userData>/engine/`. A fresh profile therefore starts with an empty config,
and the public client never reads or writes the config, history, or credential database of a
separate OpenCode installation on the same machine. Credentials entered in this app stay in
this app's engine profile.

## Community template

`community-presets.json` ships beside the binary as an Electron extra resource. It is read
only when the picker opens, and every entry is shown under **Community Templates**:

- Opening the dialog installs nothing. The engine config is untouched until you press **Use**.
- **Use** copies the entry into `community-addons.json`, then applies it like any other add-on.
  The copy is what survives a restart, and it is labelled `Community` from then on.
- Delete `community-presets.json` and the Template entries disappear. That is the only effect.
- Replace its contents with your own schema-valid entries to brand a build for a community.

The shipped file contains `malbe-free`, `opencode`, `graft-local`, and `demonroute` as described
above. None is a default. A profile that never presses **Use** has no provider and no endpoint
from them. Each entry's `description` says it is community-provided; the picker shows that text
next to the row, along with the standing note *Community-provided. Use at your own risk.*

## Local file

`presets.json` ships beside the binary with one local starter, `graft-local`: a local
OpenAI-compatible GRAFT endpoint. Entries from it are labelled `Local`, win on an id collision,
and are read on every dialog open. Delete the file and the Local rows disappear.

## Community registry

**Add-ons** always lists installed entries (`Community` origin), local entries (`Local`), and
starter entries (`Template`) with no network access. Pasting a URL and pressing **Load
community add-ons** adds registry entries:

1. Accepts only `http:` and `https:` URLs.
2. Aborts after 20 seconds.
3. Rejects a response larger than 512 KB.
4. Validates the document against the schema below. Unknown keys are ignored.
5. Caches the validated entries in `community-addons.json` under the app's user data
   directory, so the list survives a restart.
6. Local entries win on an id collision; starter entries fill ids that are not already present.

The URL field is optional and starts empty. Nothing is fetched at startup or on first launch.

### Format

The document is either a bare array or an object with a `presets` array:

```json
{
  "$comment": "any extra keys are ignored",
  "version": 1,
  "presets": [
    {
      "id": "short-stable-id",
      "label": "Name shown in the picker",
      "description": "One line about what this points at",
      "provider": "provider id already known to the engine",
      "baseURL": "https://example.invalid/v1",
      "docsURL": "https://example.invalid/",
      "keyHint": "Optional line shown under the entry, e.g. which credential the endpoint expects",
      "anonymous": true,
      "models": ["model-id-the-endpoint-serves"],
      "modelLimits": {
        "model-id-the-endpoint-serves": { "context": 524288, "output": 131072 }
      }
    }
  ]
}
```

Required: `id`, `label`, `description`, `provider`, `baseURL`. Optional: `docsURL`, `keyHint`,
`anonymous`, `models`, `modelLimits`. `anonymous` is a boolean; when true the apply clears stale provider
credentials and auth headers as described above. A non-empty `models` list is for a provider id
the engine's catalogue does not know: applying that entry writes a custom provider (see above)
instead of only a base URL. `modelLimits` maps model ids to `{ "context", "output" }` token
limits and is written onto matching model entries when present. Everything else is ignored, which is why
[`community-presets.json`](./community-presets.json) can carry a `_readme` array for humans
reading it on a gist.

### Hosting one

A gist is enough. Create the gist from `community-presets.json`, use the **Raw** URL, and hand
that URL to anyone who wants the list. Nothing about a registry is privileged: whoever pastes
a URL is choosing to trust that document, and the client says so in the dialog.

## Affiliation and responsibility

Oliviacode is an independent open-source client. It is not affiliated with, endorsed by, or
operated by OpenCode, Kilo, or any provider named in a local file or registry. An add-on is a
URL, not a partnership and not a permission slip: whoever connects an account is responsible for
keeping that provider's terms, quotas, and acceptable-use rules. If a service forbids a client
like this one, an entry being convenient does not make it allowed — that call belongs to the
user, and the app does not make it for them.
