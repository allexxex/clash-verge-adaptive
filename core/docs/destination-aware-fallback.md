# Destination-aware TCP fallback

`destination-aware` enables per-destination TCP selection in a `fallback`
group. The option defaults to `false`. It applies when a top-level `MATCH`
rule selects the group in Rule mode. Add explicit rules above that rule for
destinations with a required route.

```yaml
proxies:
  - name: office-connect
    type: http
    server: proxy.example.net
    port: 8080

proxy-groups:
  - name: destination-fallback
    type: fallback
    destination-aware: true
    proxies: [DIRECT, office-connect]

rules:
  - DOMAIN,internal.example.net,office-connect
  - MATCH,destination-fallback
```

Configure two distinct static candidates. The basic mode supports direct,
HTTP CONNECT and SOCKS5 outbounds. TCP Fast Open, multiplexed outbounds and
`dialer-proxy` chains are excluded. An active manual selection takes
precedence. UDP, explicit rules, nested groups, internal connections, Global
mode and Direct mode continue through the ordinary routing and dial paths.

On the first connection to a domain and port, Mihomo attempts both candidate
dials and uses the first completed TCP dial or proxy handshake. Losing
connections are canceled and closed. The selected connection alone receives
the client's bytes. Both configured candidates can see the attempted
destination. Include `DIRECT` only where direct attempts are acceptable.
This signal measures connection setup and has no application-layer health
or throughput signal.

Each group keeps up to 1,024 preferences in memory. A working choice lasts
ten minutes. A dial failure can move the preference to the other path. The
first request after expiration can compare both paths again. Adaptive
attempts share a one-second budget within the ordinary TCP dial timeout.
If adaptive selection yields no connection, Mihomo uses ordinary fallback.
At most eight cold races can be in flight per group.

Set `destination-network` on the group to retain preferences across restarts.
Use a different label in each network profile, such as `home` and `office`.
Select the profile that matches the current network. Omitting both the
label and automatic detection keeps preferences in memory. Mihomo scopes persisted choices to the label,
group and configured candidate names, types and endpoints. The local cache
holds up to 4,096 records across all profiles. Saved choices expire after
24 hours. A restored choice is used for at most ten minutes before the paths
are compared again. A record contains a destination
digest, an expiration and a candidate index. Expired records are ignored
on lookup and removed during subsequent writes. The in-memory selector
continues to work when the cache is unavailable or its write queue is full.

Set `destination-network-auto: true` to add a local network fingerprint to
both memory and disk keys. The fingerprint uses IPv4 default gateways,
their existing neighbor MAC addresses, the egress interface identity and
route priority (the selected default route on macOS).
No network request is sent to obtain it. The label in `destination-network`
becomes an additional scope. Windows uses the IP Helper API, macOS uses
local route and neighbor utilities, and Linux reads procfs.

The core starts a local query when it creates the group. Network observations
are cached for two seconds. A dial can wait up to 35 ms for a shared refresh.
If the query has not completed, or no valid identity is available, that
connection neither reads nor writes a preference. A transition can take
a few seconds to be observed.
An in-flight result always belongs to the network observed when its dial
started. IPv6-only networks and routes without a usable gateway MAC do not
persist preferences. Different logical networks with identical gateway and
interface identities need distinct labels.

The desktop adds a digest of the selected subscription, complete node
configuration and optional label to this scope. Raw destination names and
network identifiers are not stored by the destination-history bucket.
Normal shutdown can call `POST /cache/destination/sync` to wait for pending
writes. The request returns 204 on success and 503 on timeout or write
failure. Abrupt termination can lose the newest queued records.

## Local destination hints

Set `destination-locality: true` to give a 25 ms head start to the direct
candidate for mainland China addresses or to the proxy candidate for
overseas addresses. This option applies to cold destination dials in
groups with one direct and one proxy candidate. If the preferred attempt
fails before the head start elapses, the alternate starts immediately.

The hint uses recent addresses and CNAME records in Mihomo's existing DNS
cache, or the destination address already present in inbound metadata.
It reads the existing local country and ASN MMDB files. Configure
`destination-cdn-suffixes` with DNS suffixes and `destination-cdn-asns`
with numeric ASNs to keep matching CDN destinations in an unbiased race.
No extra DNS query or dataset download is performed. Mixed country or
ASN observations, private addresses, empty results and an unavailable
country database also leave the race unbiased. These hints describe the
observed network endpoints. CDN and anycast deployment can obscure a
service's location.

This mode issues no extra application-layer test requests and adds no
telemetry. The configured resolvers and proxy tunnels still handle
connection setup, and the group's ordinary health checks retain their
configured URL and schedule. The ordinary controller schema is sufficient
for clients to display the fallback group and report the winning
connection's proxy chain.

## Optional TLS probes for Hysteria2, VLESS and VMess

The additional `destination-tls-probe` switch requires the explicitly selected
static Hysteria2, VLESS or VMess outbound first and the built-in `DIRECT` second.
VLESS and VMess support TCP and WebSocket. For VMess, the client sends
its header during a normal dial. A deferred WebSocket handshake is flushed
without application bytes before the independent TLS probe. Hysteria2 uses a separate QUIC stream for each
probe and opens a fresh stream for client data if it wins. Closing a losing
probe leaves the rest of the QUIC session intact. Filters, providers, SMUX, TCP fast
open and dialer proxies are excluded. On-disk history can be enabled with the
network options above; TLS-probe records use a separate namespace. The mode is off by
default. Reloading a new selection starts with an empty in-memory history.

```yaml
proxy-groups:
  - name: Adaptive
    type: fallback
    destination-aware: true
    destination-tls-probe: true
    proxies: [MySelectedNode, DIRECT]
rules:
  - DOMAIN-SUFFIX,example.org,MySelectedNode
  - NETWORK,UDP,MySelectedNode
  - NETWORK,UDP,REJECT
  - MATCH,Adaptive
```

Use this only where both paths may see the destination and where probing
TLS on port 443 is appropriate. On a cold TCP connection to a qualified
domain on port 443, each candidate attempts a separate TLS handshake with
destination name and certificate verification. The first verified path
gets a fresh connection for the client. No client payload enters either
probe. A cached choice skips probing, so a subsequent application-level
failure cannot trigger a replay or an immediate change of route. The
signal does not establish that HTTP requests, streaming or a particular
geographic exit will work. IP literals, other ports, failed probes and
exhausted budgets use the selected exit unless manually overridden.
With no health check URL or interval, this mode skips automatic group URL
checks. Keep explicit rules above MATCH for destinations that require a
specific route.

## Controller reporting

`GET /version` advertises `destination-aware`, `destination-vless-tls`,
`destination-vmess-tls`, `destination-hysteria2-tls` and
`destination-persistence-v2` in `capabilities`. Require the first and the
corresponding transport capability before exporting a probe group.
Check for `destination-persistence-v2` before enabling network-isolated storage.
An individual TCP connection in `/connections` may include
`destinationDecision` alongside its existing `chains`, `rule` and
`rulePayload`. Values are `race`, `tls-probe`, `cache`, `disk-cache`, `correction`,
`manual` or `fallback`. A successful dial using a freshly restored record
reports `disk-cache`. Subsequent memory hits report `cache`.
Absence of this field is expected for explicit
rules, UDP and ordinary groups. Use the chain on the connection for the
actual exit, as the group's current default can be different.

## Verification

```sh
go test ./adapter/outboundgroup ./tunnel -run TestDestination -count=10
go test -race ./adapter/outboundgroup ./tunnel -run TestDestination
go test ./adapter/outboundgroup -run '^$' -bench BenchmarkDestination -benchmem
```

The benchmark compares in-process fallback dial paths using a local
connection double. It measures bookkeeping and allocations. Use real
target connections for any comparison of end-to-end routing outcomes.
