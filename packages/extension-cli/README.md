# @lumibase/extension-cli

`lumibase-ext` — sign, pack and publish LumiBase extension bundles, and hot-reload extensions while developing.

```bash
npx @lumibase/extension-cli keygen --key-id acme-1          # Ed25519 keypair
npx @lumibase/extension-cli sign --bundle ./dist/index.js --key ./keys/acme-1.key.pem --key-id acme-1
npx @lumibase/extension-cli pack                             # check manifest `entry`, print sha256
npx @lumibase/extension-cli publish --api https://cms.example.com --token "$LUMIBASE_STAFF_TOKEN" \
  --site <siteId> --bundle-url https://cdn.example.com/acme-seo/1.2.3/index.js \
  --sig ./dist/index.js.sig.json --dry-run
```

`publish` needs a **staff user token** with `extensions:configure` (API keys `lbk_…` are refused). Drop `--dry-run` to send. Publishing is idempotent, so re-running after a network error is safe. Full reference: `docs/en/contributing/extension-dev.md` in the LumiBase repository.

Requires Node 22 or newer.
