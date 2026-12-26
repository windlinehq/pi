# @windline/pi

`windline-pi` provides Windline's `inference@1` scope using Pi's agent loop and model catalog. It runs inside Windline with `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`. No Pi CLI installation is required.

## Configure a model

Run `windline plugin pi setup` from a local terminal to select a bundled provider, point it at an environment variable or Windline secret, and choose which models it exposes. Setup asks before saving. Run it again to update the configuration or check if a credential is available locally. Use `windline plugin pi models --json` to verify the catalog.

Saving from setup requires Core with local setup config support. If another provider still uses a literal key, edit the new reference directly in `config.toml` or switch the other provider to a reference first. Set custom endpoints in `config.toml`.

Add a provider to `$WINDLINE_HOME/config.toml` and make the named environment variable available to the process running Core.

```toml
[windline-pi.providers.openai]
apiKeyEnv = "OPENAI_API_KEY"
models = ["gpt-5.4-mini"]
```

Use Pi's built-in provider ID for each table. Select exactly one credential source per provider.

- `apiKeyEnv` reads a named environment variable.
- `apiKeySecret` reads a Windline secret using `secret:<id>` or `secret:<id>:<secret-provider>`. Grant the Pi plugin access to that secret.
- `apiKey` stores a literal key in plaintext in the config file.

Only configured providers appear. Omit `models` to expose the provider's full bundled chat catalog. Set it to an array of upstream model IDs to restrict both discovery and execution. A custom `baseURL` must use HTTPS or loopback HTTP. Choose a trusted endpoint that implements the selected model's API because it receives the configured key and conversation.

Pi reads its provider settings from a fresh config snapshot for each model listing and inference run. The `providers` field is live, so committed changes apply to model discovery and new runs; a run keeps the snapshot it started with. Pi does not mark provider settings editable, so the client config API does not return the provider map, including its credentials, endpoint settings, or model restrictions.

Check the catalog with `windline plugin pi models --json`. Listing models works offline and does not verify credentials. Select provider `windline-pi` and model `openai/gpt-5.4-mini` for the example above. This plugin supports API-key authentication. It does not import personal Pi profiles, OAuth logins, extensions, or custom model files.

## Use with Agent

For an existing local UI account, run `windline plugin ui setup <user-id> windline-pi`. For manual provisioning, grant the caller and Agent service account `inference.models.read`, `inference.run`, and `inference.providers.windline-pi.run` alongside their Agent permissions.

```sh
windline plugin agent project create --name demo --workspace "$PWD" \
  --provider windline-pi --model openai/gpt-5.4-mini --json
windline plugin agent session create --project PROJECT_ID --title "Pi demo" --json
windline plugin agent session send SESSION_ID "Reply with ACK"
```

- Pi runs only the tools supplied by the Windline bridge. Agent owns permissions, approvals, and compaction. No native-tool permission is needed.
- Each turn rebuilds structured history from the Windline handoff, including readable summaries and tool results. Earlier attachments become labels. Current images require a vision model. Text files must be UTF-8. Prior reasoning is omitted.
- Text, reasoning, tool activity, and token counts stream to the caller. Usage accumulates across tool rounds. Core hooks receive redacted metadata.
- Requested reasoning effort rounds up to a supported level, capped at the model maximum. Fast mode is unsupported.
- Structured output uses a schema instruction and local JSON Schema validation of the final reply. Invalid output returns a provider error.

## Local development

Use Bun with the sibling `../core` and `../agent` checkouts. From this directory, run the following commands.

Pi uses the published `@windline/sdk` package at version 0.6.0.

```sh
(cd ../core && bun install && bun run build:sdk)
(cd ../agent && bun install)
bun install --frozen-lockfile
bun run typecheck
bun test
```

Tests use Pi's faux provider and a loopback Responses endpoint. The integration test starts Core and runs Agent in separate CLI processes, approves a Windline tool, and checks the follow-up transcript. No upstream account is required.

To install this checkout into a local development home, set `WINDLINE_HOME` and run the following commands. Install Windline Agent separately if needed.

```sh
dest="${WINDLINE_HOME:?Set WINDLINE_HOME}/plugins/windline-pi"
mkdir -p "$dest"
cp -R windline.json src "$dest/"
ln -s "$PWD/node_modules" "$dest/node_modules"
bun ../core/bin/windline.ts config validate
bun ../core/bin/windline.ts plugin pi models --json
```
