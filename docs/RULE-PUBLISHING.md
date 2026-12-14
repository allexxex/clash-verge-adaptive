# Adaptive routing rule publishing

This opt-in bridge mirrors committed Adaptive TCP MATCH decisions into a private rule origin. The client keeps its nodes, credentials and choice of exit. A consuming client applies a remote snapshot. Only the learning core measures paths.

## Runtime contract

1. Open **Adaptive → Local rule publisher** and enable the service. Use **Open management page** for a short-lived loopback handoff. The desktop keeps publisher data in the current user’s data directory. Earlier Windows portable installations retain their marker and local directory. The console and test origin listen on loopback ports 18769 and 18770. Keep the login handoff and browser profile private. Enabling the service alone authorizes no cloud upload. Disabling the service stops the current schedule. Withdrawing a remote snapshot requires its own action.
2. Approve the current scope. The client combines the selected profile, node definition and active network. No publishing identity is exposed without persistent destination history. Older verified decisions become exportable on the next successful cache hit. Previous opaque cache keys cannot be reversed into a domain inventory. No log reader or periodic destination crawler is involved.
3. A feed observation must still match a committed in-memory preference. Ordinary retries, unsuccessful comparisons and unverified legacy DIRECT rows do not create rules. The existing forwarding gate still handles proxy failure. The bridge reports transport preferences and does not verify application semantics after TCP establishment. Exact manual rules precede adaptive decisions for eligible traffic. Existing non-MATCH rules take precedence. Withdrawn learned rules use the selected proxy until restored. Edits take effect on future dials after successful storage.
4. Enabling scheduled publishing starts a separate, configurable timer (default 5 minutes, range 1–10080). With the publisher running and its scope authorized, this includes the first upload once shareable rules exist. The browser and companion manager can be closed. Manual publishing is optional. Learning retest remains disabled by default, with optional per-target retests on the next connection. The merge fragment specifies a consumer interval (default 60 minutes, range 1–43200), in seconds on the wire. Updating the example requires merging the new value again. Phone updates are controlled by the phone.
5. Only the bound scope can produce a new normal publication. An explicit revocation stops the timer and sends an empty exception set retaining fixed protections. A pending revocation is retried even after restart and does not depend on the old network being present. A scope change pauses sharing. Consumers retain the last snapshot until updated. No automatic inference that a phone is on the same network is possible with a static URL. Disable these exceptions outside trusted equivalent networks.

## Delivery

The multi-account [adaptive subscription website](https://github.com/allexxex/adaptive-subscription) is deployed separately. An administrator creates an account for each publisher. Sign in, reveal that account's keys with its password, and enter the website origin plus its write and read keys into the local publisher. Bind the active scope before enabling uploads. Each account has independent rules and versions. A read URL authorizes downloads; keep it private.

Rules and subscription keys do not expire automatically. Website login sessions and unused activation codes have their own expiry for account security. The website stores the preferred upload interval as a setting: apply that value in the desktop publisher as well. Upload scheduling runs on the desktop; consuming clients independently poll their subscriptions. The website cannot upload new learned rules while the desktop is off. Download or merge the Mihomo example after changing the consumer interval; set Shadowrocket's refresh interval on the phone.

The following Go origin is the legacy single-publisher hosting option. It does not provide the website's account system.

Run `rule-site -init https://rules.example.org` once in a private service directory and `rule-site` to serve the saved configuration. Route HTTPS traffic to 127.0.0.1:18687. Preserve Authorization, ETag, X-Read-Hash, X-CVA-Sync-User and X-CVA-Synced-At. Allow POST on the confirmation route. Disable path logging, analytics and intermediate caching. Protect the plaintext configuration. Use a single writer per deployment. Non-Windows state is private to the owner by permissions and is unencrypted. Windows state requires the same DPAPI identity.

The publisher reads `GET /v1/rules` and conditionally writes `PUT /v1/rules` using a distinct write token. A canonical snapshot contains a salted scope identifier, version, sorted exact host/port/path decisions, count and SHA-256 integrity digest. This digest detects incomplete data. Authentication relies on TLS and the write credential. Reordered, conflicting and invalid snapshots fail closed. A complete render plus durable replacement precedes the in-memory swap. Replays are idempotent. A lost acknowledgement is reconciled against the next GET. On failure the client reports an error and scheduled operation retries at the configured interval. Manual mode permits explicit retry.

The private URLs `/s/<readToken>/direct.yaml` and `/s/<readToken>/proxy.yaml` serve [Mihomo classical rule providers](https://wiki.metacubex.one/config/rule-providers/). Merge the downloaded example, replace the placeholder with an existing manually selected exit and keep explicit user rules first. Use the proxy provider before the direct provider, followed by a single final MATCH to that exit. Provider pulls are independent and can briefly reflect different versions. Refresh both after a withdrawal. TCP, exact name and port use [logical rules](https://wiki.metacubex.one/config/rules/). A loopback origin always downloads through DIRECT.

`/s/<readToken>/shadow.conf` is a remote Shadowrocket routing configuration using the current selection for PROXY. It includes update-url, fixed suffix guards, compound TCP rules and FINAL,PROXY. Back up local edits before choosing a new remote configuration. The [community manual](https://github.com/LOWERTOP/Shadowrocket) describes the syntax and remote refresh workflow. No iPhone import or background update was measured. Other clients require equivalent semantics and independent validation.

The server receives routing domains and cannot hide them from its operator. URLs convey read access. Avoid logging these paths on both client and server. Neither a node list, original subscription URL, traffic trace nor account information belongs in a snapshot. The export library retains at most 20,000 destinations across up to 512 scopes with an 8 MiB serialized state limit. No TTL eviction is applied. Coalesced local observations may be lost on abrupt termination. A new admin edit is staged before it changes active routing.

The separately distributed [Windows rule manager](https://github.com/allexxex/adaptive-rule-manager/releases) connects through the current user's private Adaptive pipe. Use the rules.3 or later core and enable the local publisher to share exact permanent TCP domain and port overrides. Edits, deletion and undo affect later snapshots. Process-specific, suffix, any-port, IP and expiring rules stay on the computer. The manager cannot override explicit non-MATCH rules, fixed proxy protections or UDP traffic.

## Importing an existing provider subscription

**Hosted feed (website 0.4 or later).** Open **我的订阅**, enter the original HTTPS subscription link and select **生成订阅**. The site stores the address encrypted and fetches the provider's nodes when a client refreshes. Use a trusted deployment and keep the link and QR code private. Before the first desktop upload the feed contains the provider's nodes and built-in protections. Select Clash or sing-box for a remote profile. Shadowrocket needs both **1 节点订阅** and **2 远程规则**. Keep the original provider subscription on the learning desktop.

**Local export.** To keep the provider address on the receiving device, open **我的订阅 → 本地导出、单独规则与桌面密钥**. Enter the provider's HTTPS URL in the local export section, select the node refresh period and download the complete Mihomo YAML file. The browser constructs this file locally. It contains the provider address and private read links. Use it after the first successful rule upload.

On the consuming device, import the file as a new local profile, use rule mode and select a node in **手选代理组**. The client refreshes the original node list and two rule providers on their respective schedules. The first choice is REJECT so a missing selection does not silently choose the first provider node. The generated file imports nodes and supplies a new routing policy. To retain an existing profile's DNS, scripts and routing policies, use the merge fragment instead. Keep the original learning profile on the publishing computer.

With local export, Shadowrocket uses separate entries for the original node subscription and remote rules. The website offers both import actions. Select a node and set the remote configuration update interval in Shadowrocket. Device-specific import and background polling still require an iOS test.

## Display-only sync status (0.1.1)

An authenticated GET (including an initial 404) advertises support with `X-CVA-Sync-User`. This is a 12-character uppercase hexadecimal display ID. The local single-publisher site generates a random ID independent of the read and write secrets. Back up the private `site.bin.sync` or `<config>.state.sync` metadata file together with the snapshot. Missing metadata produces a new local ID and an unknown time until a successful sync. An invalid metadata file stops startup. Each saved timestamp is bound to the canonical snapshot digest. The server still returns the original snapshot bytes. A successful commit returns the UTC RFC 3339 time in `X-CVA-Synced-At`. Idempotent PUTs and reads leave it unchanged.

If the current snapshot already matches, a manual or scheduled sync sends exactly one authenticated `POST /v1/rules/confirm` with `Content-Type: application/json`. The body has two strings, `version` in canonical unsigned decimal and `digest` in lowercase SHA-256 hex. The server checks both against the current commit under the write lock. A 204 acknowledges the new time without changing the version or rule ETags. A conflict or failed request preserves the previous receipt. A site without the capability header keeps the original GET/PUT behavior. The desktop saves successful receipts and clears them when the site or either token changes. Manager protocol 2 adds only the optional strings `publisher.syncUserId` and `publisher.syncedAt`.

The private endpoints below support GET and HEAD even before the first publish. Their labels show Beijing time (UTC+8), version and display ID. A successful sync confirms the origin state only. Clients refresh status and routing rules independently.

- `/s/<readToken>/sync.yaml` returns one reject entry without a host or port. The merge example binds the `cva-sync-status` provider only to the display selector, disables health checks and uses the rule refresh interval. Keep all other groups on explicit node providers. Third-party catch-all groups can collect the display provider.
- `/s/<readToken>/sync.txt` is a separate Shadowrocket subscription containing a single Base64-wrapped SIP002 placeholder at `sync.invalid:1` with fixed dummy credentials. Keep the original node subscription and remote routing configuration. Never select this placeholder or include it in automatic groups.

## Reproduction

Use the pinned Go toolchain and Node 26. Run from the checkout root. Set CVA_PUBLISH_INTERVAL_TEST=1 for the two real timer waits. The final optional argument to the origin fixture is a stock Mihomo executable. Fixtures use isolated temporary directories and loopback endpoints with TUN disabled.

```sh
go -C core test -race ./component/subbridge
go -C core build -trimpath -tags with_gvisor -o ../adaptive-core .
go -C core build -trimpath -o ../rule-site ./cmd/rule-site
node scripts/adaptive-smoke-publisher.mjs ./adaptive-core
node scripts/adaptive-smoke-origin.mjs ./adaptive-core ./rule-site ./stock-mihomo
```

CVA_RULE_DIR (absolute private directory), CVA_RULE_PORT and CVA_SITE_PORT are local fixture overrides. An installation with no saved opt-in starts with publishing disabled. See [the user guide](USAGE.md) for full setup and recovery.
