# Local App Bundle contract

Polo installs trusted creator bundles into a device-local, versioned runtime.
Every archive must contain `polo-app.json` at its root and use one root process
and one HTTP port.

## Manifest

```json
{
  "schemaVersion": 1,
  "appId": "com.example.notes",
  "version": "1.0.0",
  "name": "Notes",
  "runtime": "static",
  "entry": ["dist"],
  "healthcheck": "/health",
  "webPath": "/",
  "permissions": [],
  "platforms": ["darwin", "win32", "linux"],
  "architectures": ["arm64", "x64"],
  "startTimeoutMs": 30000
}
```

- `runtime` is `static`, `python`, or `js`.
- `entry` is an argument array, never a shell command. Its first item is a
  bundle-relative file (or the static content directory); remaining items are
  passed as literal arguments.
- `healthcheck` and `webPath` are local HTTP paths beginning with `/`.
- Phase one accepts only an empty `permissions` array. Privileged host
  capabilities are rejected until a brokered permission API is available.
- `platforms`, `architectures`, `name`, and `startTimeoutMs` are optional.
- Bundle paths must not be absolute, contain `..`, or use archive links.

## Runtime conventions

- `static`: `entry[0]` points to a readable HTML file or a dist directory that
  contains a readable `index.html`. Polo's built-in static server owns the port
  and verifies both the declared health-check path and the actual `webPath`.
  Assets are streamed with backpressure, bounded concurrency, a 256 MiB
  per-asset ceiling, and single-range HTTP support.
- `python`: the bundle includes `pyproject.toml` and `uv.lock`; `entry[0]`
  points to the Python server file. Polo uses its bundled `uv`, creates a
  version-specific environment, and starts it offline after preparation.
- `js`: `entry[0]` points to the Bun server entry. If dependencies are not
  already prepared, include `package.json` and `bun.lock`/`bun.lockb`. Next.js
  bundles should ship a directly runnable standalone output.

Python backends serving a React UI must serve the React dist themselves so the
app still has one root process and one port.

### Health-check ownership challenge

Each start receives a new random `POLO_APP_HEALTH_TOKEN`. A `python` or `js`
runtime must copy that exact value into the
`X-Polo-App-Health-Token` response header for every response from its declared
`healthcheck` path, including non-ready responses such as HTTP 503. Polo only
accepts a 2xx/3xx health response carrying the matching token. A missing or
different token proves that another listener owns the allocated port, so start
fails with `PORT_UNAVAILABLE` and the managed process tree is stopped.

The token is an ephemeral ownership challenge, not an App credential. It must
not be hard-coded or persisted. Descendant server processes inherit it through
the managed root process environment. Example JS response:

```js
response.setHeader(
  'X-Polo-App-Health-Token',
  process.env.POLO_APP_HEALTH_TOKEN,
)
```

Example Python response:

```python
self.send_header(
    "X-Polo-App-Health-Token",
    os.environ["POLO_APP_HEALTH_TOKEN"],
)
```

`static` bundles do not implement this themselves: Polo owns their listening
socket and adds the challenge response header in its built-in static server.

## Injected environment

Dynamic runtimes receive `PORT`, `HOST=127.0.0.1`, `POLO_APP_ID`,
`POLO_APP_VERSION`, `POLO_APP_DATA_DIR`, `POLO_APP_BUNDLE_DIR`, and the
per-start `POLO_APP_HEALTH_TOKEN`.

Trusted dynamic runtimes (`python`/`js`) additionally receive two per-launch
loopback API variables, injected fresh at each process start:

- `POLO_APP_API_URL` — the local loopback URL of the app API gateway
  (`/local-app-api/v1`).
- `POLO_APP_API_TOKEN` — a generation-bound bearer token for that gateway.
  It is signed exactly once per process generation and is used by the trusted
  dynamic runtime for repeated authentication of every API request (run/start,
  ai/query, run/finish, result/report, file/report) until the token is revoked
  or reaches its fixed 24-hour expiry. It is a temporary App runtime credential,
  but not a user, account, or Polo service credential.

The API token is secret and ephemeral:

- It must never be persisted or recorded: not written to logs, snapshots,
  crash reports, exports, or any other artifact. Polo redacts the token from
  captured runtime output; Apps must not echo it into their own logs or
  responses.
- It is revoked when the runtime generation it was signed for stops — on
  stop, restart, replacement by a newer generation, capability expiry, and
  coordinator shutdown. A revoked token is rejected by the gateway.

For canonical App billing, `ai/query` admits the original run and request before
sending through Polo's configured connection and model. The supplier API key
stays in the Host process. A private, server-issued correlation header links
the original provider request to its receipt; the App does not receive it.

Query responses and `run/finish` distinguish `pending`, `confirmed`, and
`no_charge` settlement. A durably recorded pending request can return usable
output and finish execution while its charge remains unresolved. Repeating
the same business request retries its receipt without another AI call. Polo
persists bounded billing metadata under the original account and Admin origin;
recovery never reruns AI or stores prompts, output, keys, or private correlation
headers. The billing wire types and provider observation parser are generated
from Polo Admin's canonical billing sources.

Static runtimes do not receive these two variables: Polo owns their listening
socket and their static-serving boundary remains as documented below.

### SDK storage sandbox

A static App that uses `@polo-ai/sdk` 0.2.0 or later can keep UTF-8 text
through `polo.storage`. The host gives each catalog App its own sandbox under
that App's data directory:

```
<userData>/local-apps/apps/catalog-<sha256(accountId, productSpaceId, artifactInstanceId)>/data/sdk-storage/
```

The directory name is the App instance, space and account, without the
version, so the data survives App upgrades and logout/login. It sits in
`data/`, which a normal uninstall keeps. It needs no manifest declaration and
`permissions` stays empty. Static Apps do not receive `POLO_APP_DATA_DIR` and
never see this path: the App only names app-relative paths inside the sandbox.
The host validates every path, refuses anything that would leave the sandbox
(including symlinks), writes atomically, and enforces at most 32 MiB per write
and 20 GiB per App. There is no file-count quota.

Runtime cache paths are isolated by app and version. User data is stored
outside version directories and survives updates and normal uninstall. The
parent Polo environment is not inherited: only runtime essentials (`PATH`,
temporary directory variables, locale/timezone, and required Windows system
variables) plus the documented app variables are passed through. Polo
credentials, service tokens, proxy credentials, and internal configuration
are not exposed.

Runtime stdout/stderr is batched into bounded, rotating per-App logs. Log tail
queries read backward from the current/rotated files instead of loading the
whole log. When an update runs alongside an already-running version,
`getRuntimeStatus` keeps `status: "running"` and reports the update separately
through `installationStatus` and `progress`.
