# Models and tools

The catalog, the thinking-effort variants, what Synapse remembers about a model, the
probe, and how the engine is updated. Read it before touching model selection,
`src/windows.js` or `src/modelcache.js`.

## Every role's model is the project's

Every project has `.project\roles.json`: its own Architect, Inventor, Designer, QC,
Coder 1 and Coder 2, with a model ref and thinking effort each. The config's `roles`
remain the **template** — skills, instructions, timings — and the starting point for a
project that has never written a role.

- `api.sendMessage` reads the project's Architect entry first, then the session model
  (for projects written before the file), then the config.
- `src/runs.js` merges the project's role map over the config when it chooses a
  worker; the ladder, the model marks and the attempt history all use that merged
  view.
- `web/run-view.js` `selectionFor(role)` reads the open project's `roles[role]`; with
  no chat open it reads the newest project, so a new project inherits the whole set.
- Changing a role while a project is open writes only that project's file. The
  Architect's chat is switched at once; a worker that was waiting in a backoff is
  woken; a live worker finishes on its old model and the next delegation reads the
  file.
- Changing a role with no project open writes the config template.
- The model drop-down breathes while the save is in flight and stops when it returns.
- A global role change is a template change, not a project change: projects with a
  role file keep their own choice.

## The cache share on a card

The card says `120k/262k ctx (92% cache)`. The prompt is `input + cache.read` from the
**step's own message**, and the share is `cache.read / (input + cache.read)`:

- a cloud model with prompt caching reports both numbers;
- a local server reports them when it does KV reuse (llama.cpp, LM Studio) and nothing
  when it does not — then there is no share, and none is shown;
- the share is **refused** when the sum exceeds the window, the signature of a provider
  reporting `cache.read` as a running session total (a 27B reported five million against
  a 262K window on 12 Nov). A percentage built on that would be fiction.

**The second "cache hit" on the same machine is a different cache (10 Dec).** A local
manager's own window can show a cache hit beside ours that disagrees, and both are right:
on one step, 139,160 prompt tokens with 113,814 reused is 81.8% here, while its `CACHE
HIT` read 64.7% — that is `expert_hit`, the MoE expert lookups served from the expert
store, not the prefix the prompt reused. Its own `cached / prompt_tokens` for the same
request was 81.8%, to the token, so the two figures agree as soon as they are named. Its
"context in use" also runs ahead of our `ctx`, for the same reason: it is the prompt
**plus** what has been generated since (163,748 against our 139,160), because the KV
cache holds both.

The Architect's card takes that pair from the transcript (`lastPromptOf`: the newest
assistant message's `raw.tokens`); a worker's from `promptParts()` through `run.progress`.

**The streamed usage event is not a prompt, and is never used as one (6 Dec).** The engine's
`session.usage.updated` carries the session's *running totals* — its own session record
keeps `tokens_input`, `tokens_output`, `tokens_cache_read` accumulated over every step — so
`input + cache.read` there is the tokens ever read, not the tokens in context. Read as a
prompt it climbs to the window and, worse, alternates with the truth on every transcript
reload: a 512K chat flickered 53K ↔ 230K because Glia's own `/api/metrics` said 54,576
prompt tokens while the session total already read 230K. So the rule is one line: **the
event feeds the speed** (`measureSession` subtracts one total from the next, which is
exactly what a rate needs) and **the step's message feeds the context**. Anything that
shows a prompt must read a message.

## Tools and models

- **The toolset is per-model, per-agent and even per-call.** One run reported `execute`,
  the next did not. Never hardcode an assumption about which tools exist — the probe
  asks the model and reports it. Observed: `edit, glob, grep, question, read, shell,
  skill, subagent, webfetch, websearch, write, execute`. There is no `list` and no
  `todowrite`.
- **`question` is the form mechanism, and the form is the interface.** The call blocks
  the session and the engine raises a **form**: `GET /api/session/{id}/form` lists it,
  `POST .../form/{formId}/reply` with `{answer:{<key>: value}}` settles it. Fields are
  `string` (with `options` → a choice, `custom: true` → an escape hatch),
  `multiselect`, `boolean`, `number`/`integer`, `external`, with `required`, `hidden`
  and `when` (eq/neq on another key). Missing one stalls a session forever.
  **The global form list is location-scoped and will not show a project's form**
  (`GET /api/form` lists only the engine's own location), which is why the first real
  question showed up as a raw JSON tool card while the session sat blocked. Ask the
  session, not the world: `GET /api/pending?session=<id>`.
  **Forms live in the engine's memory.** A Synapse restart restarts the engine and every
  pending form dies with it: the transcript is left with a tool part stuck at `running`
  and the turn never resumes. Interrupt the session before a restart if a question is
  open.
- **Tools are fast; models are slow.** Measured tool execution: file tools 10–130 ms,
  shell ~300 ms, `webfetch` ~180–330 ms, `execute` ~50 ms. Turn times are 3–80 s because
  of model latency. Judge tools by their own `time.completed - time.created`.
- **The free tier throttles.** "OpenCode's free tier can only be used from within
  OpenCode" is intermittent, not a ban, and **every test turn spends the operator's
  quota** — batch checks, and prefer one turn that proves several things. Evenings are
  slower; expect 10+ minute turns and rate limits up to half an hour.
  `data\provider-errors.log` is the record.

## Context windows and thinking effort

`GET /api/model` reports `limit.context`, `limit.output` and `variants`; each variant
sets a `reasoningEffort`.

- **Omitting a variant is not "no effort".** The engine stores `variant:"default"`,
  which is not an advertised variant. Measured reasoning tokens on one task: `low` 70,
  default 228, `max` 719.
- **The catalog is conservative.** DeepSeek V4.1 Flash Free advertises 200k but the
  backend serves **1,048,576** (boundary-tested: ~1.037M OK, ~1.107M 400). Others are
  genuinely 200k, so **never raise a limit without testing that model**.
- **There is no such thing as "the" context window, so nothing may assume one.** Hosted
  models here are ~1M or 200k; a local model may be 62k. Even the engine does not compact
  at the model's limit: it auto-compacted at 290k on a model advertising 1M. Compaction
  is not a schedule and not a token number.
- **A local model's window is what its server has loaded, and the load is a measurement,
  not a claim.** `probeLoadedWindows` reads LM Studio's `loaded_context_length`, a
  llama.cpp `/props` `n_ctx`, and — measured on Glia 6 Dec — the `/v1/models` row that
  says `status: "loaded"`, whose `context` is the running window (716,800 for a 700K
  model). `/props` names that model by its file alias, so the exact id from the loaded
  row is what reaches the card and the engine's `limit`. Without it the entry carried no
  limit, and the engine fell back to its own 200K/32K default — a 700K model shown as
  200K until someone typed the number in.

### No levels, one level, or a ladder

The model's server reports the levels it really has. The engine takes its own **variant
ids**, not the provider's words. A local server is asked through `fetchModelThinking`,
which says **whether it answered** (`known`) as well as what it said — an empty answer is a
fact, silence is not.

**The two vocabularies are translated, never intersected by spelling (25 Dec).** Glia
reports Qwen4's rungs as `xhigh, high, low`; the engine advertises selectors `low, medium,
high`, each carrying a `reasoningEffort` setting. `mappedThinkingLevels` walks the
provider's ladder strongest first: a rung keeps an unused selector with the same label
where there is one, otherwise it takes the strongest unused selector. The card shows the
provider's rungs; `src/effort.js` translates the chosen rung to the engine selector at
every send boundary.

| model (Glia) | provider rungs, strongest first | engine selectors, strongest first |
|---|---|---|
| Qwen4-35b-Swift-Q6-600k | `xhigh, high, low` | `high, medium, low` |
| Qwen3.8-Swift1.5-… | `xhigh, medium, low` | `high, medium, low` |

The engine's `medium` is a real selector even though Glia does not call that rung
`medium`: Basalt.Ada maps a request's `medium` to its `high` tier, and Strata maps its
engine `high` selector to the model's `xhigh` tier. Sending a raw provider word such as
`xhigh` as an engine variant fails `VariantUnavailableError` before Glia is reached.

| what the provider reports | the card | what is sent |
|---|---|---|
| no levels (`rungs: []`, `thinking: []`) | a **dot**, tooltip *"Thinking: not supported…"* or no control; not clickable | nothing |
| one level, and the engine also advertises `off` | an on/off **switch**: three chevrons = on, a dot = off, a click moves between them | `off`, or that level |
| one level with no engine `off` | fixed three chevrons, not clickable | nothing unless that level is saved |
| two or three levels | the provider's ladder, strongest last, 3/2/1 chevrons | the mapped engine selector |

**Measured 24 Dec, corrected 25 Dec.** Provider levels are not engine variant ids: a raw
`xhigh` sent as the engine id was refused with `VariantUnavailableError: Variant
unavailable for glia/Qwen4-35b-Swift-Q6-600k: xhigh`. The 24 Dec fix wrongly intersected
the words by spelling, which removed `xhigh` from the card and collapsed everything to
`high, low`. Restoring the provider ladder does **not** send its words raw: the resolver
maps `xhigh → high`, `high → medium`, `low → low` for both Qwen ladders on the engine's
three selectors. Qwen3.8's middle `medium` maps to engine `medium`; Qwen4's `high` maps
to engine `medium`. A stale rung the provider does not report falls to the default rung
(one below the top for three, otherwise the strongest), and `off` is sent only when the
engine advertises that id; without an engine variant list, an unknown provider word is
never guessed at.

**Every sender uses the same translator.** The Architect's send, direct role/model
switches, worker session creation, waking a waiting worker/Architect, and the tool probe
all call `levelForSend` from `src/effort.js`; the project/config file keeps the provider's
word so the card shows what the operator chose. Single and Multi share the mapping.

**`off` is the switch, not a rung** (Glia's own rule): it is never listed, and a
thinking-capable model takes it whatever its ladder says — llama.cpp maps it to
`enable_thinking: false`. `pickLevel` used to replace it with the strongest rung, which is
why off could never be chosen.

**A model with three or more levels starts one rung below its strongest (17 Dec), and a
model change always restarts at that default (30 Dec).** A new role or a new project
takes the default when it has no level saved. Changing a project role's model selects the
new model's default even when the old saved level is still valid on it: Qwen4's `xhigh`,
`high`, `low` ladder starts at `high` after every model change, not only the first. The
starting choice is saved in that project's role, just like the model. A shorter ladder has
no one-below-max default and saves no explicit effort when the model changes; the
one-level `off`/on switch is not counted as a rung. Choosing another effort with the
button is an explicit choice for that model and is kept until the model changes again.
The button draws this starting level and a click moves up the ladder (weakest to
strongest, then wrapping); the default is not an extra stop in the cycle.

**A dot means "nothing to set", not "this model cannot think".** Synapse does not know
that; the same dot marks a model with no reported levels (permanently) and an on/off model
in its off position (a click away from on). What separates them is whether the button can be
clicked, and the tooltip says which it is.

**Silence about a model is not an answer about it.** A server that did not answer (or a
model its list never mentioned) keeps the level the operator chose; only an answer with no
levels drops it. The catalog reads the provider's list per model first (`/api/models` on
Glia, which carries `thinking`), and the engine's `variants` for models that list never
mentioned.

### The window watchdog (`src/runs.js`)

`windowRoom({context, output})` = `context - output - max(8k, 5% of context)` — the room
left for the next turn's own output and for what it will pull in.

- It fires when *that model's* recorded window is about to be reached, once, and re-arms
  only after the transcript has fallen below 70% of the room.
- **A window nobody recorded gets no watchdog at all.** `modelCache.get(ref)` or the
  operator's `modelLimits` is the only source; guessing is how a 62k local model would be
  treated like a 1M hosted one.
- It runs inside `waitForIdle`, which already has the messages on every 1.5 s poll, so it
  costs no extra engine call.
- `POST /api/session/{id}/compact` is "durably admit a session compaction request … it
  runs at the next step boundary", so it is safe mid-run; a 409 means one is queued. The
  transcript is kept; only what the model is sent is replaced.

This is a safeguard, not a strategy. The failure it prevents — an oversized request — is
the one error a retry can never fix. Prevention is shorter tasks and batched tools.

### What the engine actually does (read out of its bundle, 2.1.2)

```
threshold = context − max(floor(context × 0.15), context ≥ 32,000 ? 16,000 : 0)
fires when   last step's (input + cache.read + cache.write + output + reasoning)
             + an estimate of the tool results that arrived since >= threshold
```

- The reserve is **15% of the context, but never less than 16,000 tokens** — on a 42,240
  window that is 16,000, and it compacts at **26,240**; on 1,048,576 it is 15% →
  891,290.
- The count is not the provider's prompt size: it adds an *estimate* of the tool results
  waiting to be sent, which is why a run can compact at 19,981 one minute and 26,812 the
  next.
- `compaction.buffer` replaces that reserve; `compaction.auto` defaults true; `keep`
  defaults to **15,000** tokens, which is why a compacted transcript comes back at ~11k
  and refills within a few turns.
- `output` plays no part: the reserve is a flat share of `context`.

**What a compaction leaves behind, measured** (one local run, 60,160): summary written =
2,552 output tokens; the first prompt after it = 10,613, so about 8,061 tokens were
conversation carried over verbatim. The summary cannot be shortened — it is a template
inside the engine's binary — but the tail can: `engine.opencode.compactionKeepTokens`
writes `compaction.keep.tokens`. Default 0 keeps the engine's 15,000; a smaller number
lowers the floor after every compaction and costs the worker that much verbatim context
when it resumes.

**The number the engine compacts on is the number the engine was told** — the
catalog/provider-config copy, not what the runtime has loaded. When the two differ the
engine wins, because it is the thing that compacts.

### Where the window comes from, and which source wins

One module owns this: `src/windows.js`. It used to be worked out in four places from
four sources that could disagree, and five rounds of fixes never ended because each fix
corrected one copy (a model loaded at 128k, the card saying 60k).

**The rule is measurement beats claim**, one function `resolveWindow()`:

| | beats | loses to |
|---|---|---|
| loaded (asked of a local server) | everything | nothing |
| operator override | refused, provider entry, catalog | loaded |
| refused (a provider said no) | a catalog larger than it | loaded, override |
| provider entry | catalog | the three above |
| catalog | nothing | all four |

- **What a local server has loaded** is asked at boot, when a role's model is chosen, and
  once per run. Three dialects, one deadline:

  | endpoint | who answers | where the window is |
  |---|---|---|
  | `/api/v0/models` | LM Studio | `loaded_context_length`, per model |
  | `/props` | llama.cpp family | `default_generation_settings.n_ctx`, for the one loaded model |
  | `/v1/models` | a wrapper's own list | `meta.n_ctx` |

  Only what is *served* counts: `max_context_length` is what the model could take and is
  skipped. A model nobody loaded has no window. Storing a maximum would be worse than
  storing nothing — the server would truncate the middle of a prompt instead of failing.
- **A provider model's `limit` is all or nothing** (measured 2.1.2): `limit: { context }`
  alone makes the engine answer `skipped malformed recognized value` and **drop the whole
  provider**. `opencode.js` therefore always writes the pair, filling an unchosen output
  with the engine's default 32,000.
- **A refusal is the cloud equivalent** of a measurement: `classifyFailure` labels it
  `kind:'context'`, `modelCache.noteContext()` records the size, and the next turn budgets
  below it. A catalog that later reports a different window clears the refusal.
- **Both spellings of the key are honoured:** the engine config takes the bare model id,
  Synapse's ref is `provider/model`, and `modelLimits` may be written either way.
- **The number is remembered** — `knownWindow()` answers from one resolved value per
  model ref, and it changes only when a measurement, an edit or a model change says so,
  never because a lookup missed. A selection is measured immediately, so the card shows
  the real window before the model is used.
- **A server that is not answering changes nothing**: the last known window stands.

The incident that proves it (22 Oct): a local model with 60,160 loaded and
`limit.context: 42240` in the engine config compacted six times in thirteen minutes at
prompt sizes of 19,981–26,812, every one `"reason":"auto"`, and the watchdog never fired
because it was waiting for 45,968. The warning that would have told us was logged at INFO
on a channel not mirrored to the console, and read like good news. It is a boot-time
measurement now. The cost of the bug is the shape: a *silently* wrong number the harness
acts on forty-nine times (Fever Tracker's t7: 86 turns, 81 minutes, 49 compactions).

The operator sees it live: the role card carries `27k/60k ctx` beside the rate, and every
compaction adds a pinned amber line to the worker's trace.

## Other model servers

`engine.opencode.providers` registers any OpenAI-compatible server — a local LLM, a
second vendor — and it appears in the model menu:

```json
"providers": [
  { "id": "bionic", "name": "Bionic",
    "baseURL": "http://localhost:1235/v1", "apiKey": "",
    "models": [{ "id": "qwen3.8-27b-ud", "name": "Qwen 3.8 27B UD" }] }
]
```

`src/engines/opencode.js` writes each into the engine's config as `provider.<id>` with
`npm: "@ai-sdk/openai-compatible"`, `options.baseURL` and a `models` map — **`provider`
singular for definitions, `providers` plural for per-provider overrides**, and swapping
those two names is silent. Nothing is contacted until a model is picked and a turn runs.

- `context`/`output` are optional per model and are the only honest source for the
  watchdog. Left out, the engine reports its own default 200,000, which is not the local
  model's real window. Measured: a 27B on `localhost:1235` answered a turn in **18 s**.
- **A local server is one of two list formats.** `format: "openai"` answers `GET /models`;
  `format: "ollama"` answers `GET /api/tags` (`{name}` rather than `{id}`). Chat goes
  through the OpenAI URL either way — Ollama serves it at `/v1` — so `format` only decides
  which list endpoint `Refresh List` asks first; the other is tried after a 404.
- **The address decides whether a provider is local, not the type it was saved as.** An
  OpenAI-Compatible row with a localhost URL is a server on this machine: the Local LLM
  row counts it, the probe asks it, the picker badges it LOCAL. Red "no answer" is only
  claimed when *no* registered local server answers.
- **The provider order is the operator's**, saved as `engine.opencode.providerOrder`; a
  role card's menu lists providers in exactly that order, and an unmentioned id keeps its
  default place at the end.
- **The engine's own two providers can be removed and put back.** The ✕ on `opencode` or
  `opencode-go` adds the id to `engine.opencode.hiddenProviders` and filters its models
  from what is offered; nothing is unregistered, and a role already pointing at one keeps
  working with a card that says "hidden in Settings". Add Provider lists them again.
- **A provider removed in Settings stops being served.** The engine's `provider` map is
  rebuilt from Synapse's config on every start; a provider with no models yet is kept in
  Synapse's config and left out of the engine's.

## A vendor's own API

**The way in is Settings → Providers**, not a hand-edited file: the tab lists the
engine's built-in catalog as its own rows and every registered provider below it, and
offers *Local Provider* and *OpenAI Compatible* (the ids differ only by where they point).
Saving writes the same `providers` array a hand-written entry would.

DeepSeek publishes an OpenAI-format endpoint, so it needs no code:

```json
{ "id": "deepseek", "name": "DeepSeek",
  "baseURL": "https://api.deepseek.com/v1",
  "apiKey": "env:DEEPSEEK_API_KEY",
  "models": [
    { "id": "deepseek-flash",  "name": "DeepSeek Flash", "context": 1048576, "output": 65536 },
    { "id": "deepseek-v4-pro", "name": "DeepSeek Pro",   "context": 1048576, "output": 65536 }
  ] }
```

**The key never goes in the config file.** It lives in `data\provider-keys.json`, which
`.gitignore` covers. `providerApiKey()` resolves in this order:

| stored in | means |
|---|---|
| `data\provider-keys.json` | what the operator typed — wins over everything |
| `"apiKey": "env:DEEPSEEK_API_KEY"` | read that variable, then restart Synapse |
| `"apiKey": ""` | the conventional `<ID>_API_KEY` if set; otherwise a keyless server, which is not an error |

A key typed in Settings is sent once over localhost and written to that file by
`reconcile()`. The browser is never *given* a key: `toClientConfig()` returns `apiKey: ""`
plus `apiKeySet`, `apiKeyMasked` (`sk-liv***7df`) and `apiKeyFrom`. **Remove Key** sends
`apiKey: null`.

The badge comes from `providerLabel()`: **Local** for anything on this machine, the
provider's name otherwise. For DeepSeek the vendor's docs (Oct 2026, not measured here)
say 1M context, 384K output, tool calls on both, thinking on by default at `high` —
`reasoning_effort` maps low/high/max, so `medium` is *not* a middle setting, it is high.
`output` is set to 65536 because it is the engine's per-turn budget, not a capability
claim.

## The model cache (`data\model-cache.json`)

Models come and go; what we learned about one should outlive it leaving the catalog. The
picker is built from the engine's **live** catalog every launch: the cache only supplies
what we learned about a model that is still there, and never adds an entry of its own.
`src/modelcache.js` is keyed by the full `provider/id` ref, because the same model can
exist in more than one category. Each record holds name, provider, context/output,
variants (`{id, label}`), capabilities, `firstSeen`/`lastSeen` and the discovered toolset.
`engine.listModels()` is recorded on every boot and every `GET /api/models`.

- **Each model is asked at most N times, ever** (default 3), and only when something
  *asks* for the check: `POST /api/models/inspect`. The server answers from cache when a
  valid tool list exists, refuses to stack a duplicate run, and serialises runs one at a
  time. A completed run counts even when the answer is empty; at the cap the model is
  `exhausted` and never asked again. Settings has **Reset Ask Counters**.
- **Nothing triggers that check on its own.** It was fired by choosing a model for a role,
  and again for every role's model at boot; both are gone (8 Dec). The check is a prompt,
  and a prompt is a **load** on a local model — Glia pulled several gigabytes onto the card
  because the operator opened a picker, which is the opposite of what a selection should
  cost. Choosing a model is a decision about a file. The learned toolset is still served
  from the cache when it is there; refreshing it is a deliberate act.
- The discovery prompt asks the model to list its tools; `parseToolNames` takes the last
  dotted segment then keeps `[a-z0-9_-]` (MCP names contain hyphens — an earlier parser
  dropped them and turned `synapse-search_websearch` into `synapsesearch_websearch`).
- When a check finishes, `model.probed` goes over SSE and the tooltips gain `· N tools`.
  The picker menu shows a source chip so two entries with the same display name cannot be
  confused.
- **A model can be marked, and only the operator unmarks it.** A provider refusal during
  a worker run writes the provider's own sentence into the record
  (`issues: [{at, kind, message}]`, newest first) and broadcasts `kind:'model'`. The row
  grows an orange **ISSUES** chip, the closed picker's border goes amber, and **clicking
  the chip clears it** — no turn, no question, nothing written to the plan: "UI-only, only
  me". The mark survives a restart, because a retired model is still advertised and the
  picker would otherwise show it as healthy (`space-bunny-free`).
  **The record does not block a selection and is never mentioned in a brief.** The one
  place it is policy: a task whose planned role is marked starts one rung lower
  (`roleMarked`), so a known-broken model costs a task its first turn, not every task.
- **The probe marks a model that cannot drive tools.** It counts *real* failures (a case
  whose tool the model was never offered does not count) and **3 or more** writes a
  `kind:'tools'` issue. Three because a probe is one turn per case against a flaky
  provider. **No probe clears a mark**: a mark clears when the model delivers a completed
  run, or when the operator clears it.
- `GET /api/models/cache` exposes the store for debugging.

## Is there a newer engine? (`src/engine-update.js`)

The catalog ships inside the engine binary, so a stale model list is nearly always a
stale *engine*. A yellow **Update** chip appears when a newer one is known, and is absent
when nothing is.

- **Two sources, because they fail differently.** OpenCode Desktop ships its own engine,
  so its `resources\opencode-cli.version` is read locally at boot — instant, offline, and
  on this machine the signal that actually arrives. npm
  (`registry.npmjs.org/@opencode/cli`) is asked **only when the dialog opens or Check
  Again is pressed**: the app is offline by rule, and a check the operator asked for is
  not the app phoning home. The answer is cached in `data\engine-update.json`.
- **The npm answer replaces the cached one** rather than raising it, or a wrong cache
  would be sticky for ever.
- **Updating is stop → `npm install -g @opencode/cli@latest` → start**, and that order is
  not a preference: a running `.exe` cannot be replaced on Windows. The engine restarts
  in-process, so the UI stays up and the tab survives (measured 9.4 s, sessions and
  transcripts intact). A failed install still restarts the engine, because being down is
  worse than being old.
- **The npm install is staging, not a second runtime.** Our npm's `-g` puts
  `@opencode/cli` in `bin\node\node_modules`, where Windows carries the same executable
  three times (about 785 MB). After copying it over `bin\opencode\opencode.exe`,
  `discardNpmStaging()` removes only that package and its generated `opencode*` wrappers;
  a machine-wide npm install is left alone. `writeVendorVersion()` refreshes
  `bin\opencode\VERSION.txt` so the notice names the binary now on disk.
- **The release owns its tested engine.** `package.json`'s `runtime.engine` must name
  the version `make-release.ps1` actually bundles; the release preflight refuses a
  mismatch. A program-only update leaves an older engine for the boot repair to replace
  from the full asset, while an engine newer than the named version stays the operator's
  deliberate choice.
- **It refuses while work is in flight** — a live delegation, or any session
  `/api/session/active` reports, which includes one blocked on a question — and it
  refuses an engine Synapse did not install with npm (`packageRoot()`), rather than
  installing a second engine somewhere else.
- **`npm` cannot be run with `execFile` on Windows**; it goes through `cmd.exe /d /s /c
  npm …` with array arguments.
- The dialog is honest about what it does not know: npm publishes no release notes for
  this package, and it says so instead of inventing a changelog.

## The probe (`Run Tool Probe`)

One turn per tool in a disposable scratch session (`<projects root>\_probe`), recording
the tool's own execution time, and labelling a failure "not offered by this model" when
the tool was never in its list.

- It **interrupts a timed-out case** before starting the next, or the wedge is inherited
  and every later case fails too.
- **The scratch session is invisible.** Probe and model-check sessions live in `_probe`;
  the API filters that directory out of project and session lists, and `probe.sweep()`
  deletes leftovers at boot.
- Results persist to `data\probe.json`. The panel does not print the model name or the
  toolset: a probe is a question about the *tools*, and per-case results are the view.
  The ref stays in the file for a result that looks impossible.

## The tool census

Every finished turn is scanned once and its calls recorded (by part id, so re-reading a
transcript never double-counts) into `data\tool-stats.json`: per tool and per model —
calls, failures, exit codes, average execution time, and the last 20 error signatures.
`GET /api/tools/stats` serves it; the rail's **Tools in use** panel shows the live
summary.

It describes *now*, not history, so it **clears on every boot** (`tools.resetOnBoot`, on
by default; Settings can keep it), and Settings has **Clear Tool Census**. Left to
accumulate it stops describing the environment: after a few days it read 184 calls from
sessions that no longer existed.

## Numbers that were not what they said

Measured 23–24 Oct against a provider whose own server log prints its speed per step.

**"0% thinking" was a claim we could not make.** The run line takes the thinking share
from `tokens.reasoning`, and this provider reports `reasoning: 0` while putting the
thinking inside `output` (43,526 characters of reasoning, 14,875 output tokens, no
split). The line now says *thinking included, not counted separately*
(`contextStats().thinkUnsplit`).

**The card's speed was the whole step, not the writing.** Usage arrives once per step, so
dividing written tokens by the gap between two usage events also divides by the tool that
ran and the round trip. The provider's own log is the measurement: 60 tokens in 8 s is
93.4 tok/s by its clock and 7.5 by ours, because it divides by the time between the first
token and the last. The page keeps the first and last of each step's deltas
(`deltaWindow`) and divides the step's tokens by that span.

Two later corrections to the same window:

- **the window was missing the tool call** (13 Nov): a tool call's arguments are
  `tokens.output` — a `write` of a whole HTML file is thousands — but they arrive as
  `session.tool.input.started`/`.ended`, not deltas. A step that wrote a file divided the
  file's tokens by the seconds it spent thinking around the write, so the card read 2–4×
  the provider's figure (279 vs a true 161). The window now opens on the first delta *or*
  `tool.input.started` and closes on the last delta *or* `tool.input.ended`;
  `tool.called`/`tool.success` are excluded, because the tool's own running time is not
  the model writing.
- **an event lost with the stream was a second step divided by one step's time.**
  `forgetUsageSamples()` re-baselines on reconnect: the next usage event becomes the
  baseline and no sample is taken across the gap.
- **a buffered step is not a fast one** (26 Nov). A local server can release a whole
  step's stream at the end: a 1,083-second step showed 139 seconds of deltas, so 32,000
  output tokens read 230 tok/s while the server's own pace was about 35. The step's
  own clock is now the denominator when the delta window is less than half of it and
  no tool ran; a tool step keeps the shorter window because the tool's execution is
  not model writing. `writingWindowMs` in `web/rate-view.js` owns the rule.

## A provider's error wears its own clothes

A turn failed with `'charmap' codec can't encode character '\u2713'` and it looked like
Python inside Synapse. Nothing here runs Python: the **model server** had raised a
`UnicodeEncodeError` inside itself and handed the text back as an error object in a 200
response. The engine labelled it `provider.internal`.

- **Read the engine's raw message before believing a stack trace's owner.**
  `GET /api/session/{id}/message` on 8720 (Basic auth
  `opencode:<data\engine\opencode\password.txt>`) carries the `error.type`, the status and
  the provider's body. `provider.internal` means the provider, whoever wrote it.
- **`PYTHONIOENCODING=utf-8` in the engine's environment reaches the engine's children,
  not the provider.** The model server is launched by the operator and needs it at its own
  start.

**A provider error inside a 200 is a failed turn, not an outage.** An SSE response sends
its status before the first token, so a failure after that can only arrive as an error
frame or as a 200 whose body is `{"error": …}`. The runner read only the sentence,
classified it "unknown" and retried, so one provider bug became ten identical failures.
Now `providerErrorFrame()` parses `error.response.body`, `normalizeMessage` marks the
message `errorKind: 'provider-frame'`, `turnErrorOf` reports it as "the provider returned
an error inside its response: <their sentence>", and `classifyFailure` maps it to
**terminal** / `provider-frame`. Everything else on the ladder is untouched — a rate limit
is still transient.

## The model list, asked once at boot

A provider's list in Settings is a snapshot from the last Refresh, and on 17 Nov OpenCode
Go's was months old: models it had added were missing and models it had dropped were
still offered. The engine reads its provider definitions once, at start, so a list learned
after that start cannot run until the next restart — which is why this is a boot step.

- `syncProviderModels()` asks every provider in parallel under **one three-second
  deadline**, before the engine is configured.
- **An answer is authoritative for ids.** A model the provider no longer lists is
  removed, because a role pointing at it could not run and the operator needs to see that
  now. New ids are added.
- **The operator's entry survives** for a model still listed — its name, window, output.
  A `/models` listing is not a measurement of anything.
- **No answer changes nothing.** Timeout, 401, an empty list, HTML: the saved list stands.
  The page says it once — a line per provider that changed (`(+added, -removed)`), then
  one sentence for the providers that did not answer.
- A role whose saved ref is no longer in the catalog shows an **empty model field with a
  red border**, and sending is refused with the reason, in both modes.

## A provider is the authority about its own models

Measured on 5 Dec while building the thinking-effort button. Synapse could read a local
server's thinking levels per model, but the engine had no way to be told them, and the plan
was to write that list into the engine's own configuration. That is not Synapse's to write.

The levels are a fact about a model that whoever runs it reports. An entry invented here is
wrong in a way only its owner can explain — and the engine's provider schema accepts a
per-level on/off switch there, not a list of words, so a well-meant entry is at best ignored
and at worst drops the whole provider ("skipped malformed recognized value" is how a bad
`limit` already failed once).

- **Read what is reported, and only offer what the engine can carry**: `thinking` on a
  `/api/models` row, `rungs` from a local `/api/thinking`, or the catalog's `variants` for a
  hosted model. Synapse never declares, guesses or invents a level, context window or
  variant; it intersects the provider's levels with the engine's advertised variant ids.
- **A local engine, the models it serves and their own project are a different chat's
  code.** Not edited, configured, restarted or tuned from here. If a fix belongs there, name
  it and stop — even when the operator's words sound like a request to do it.

## The engine is ready before its catalog is

Measured 6 Dec, after the engine moved to 2.4.5: on three restarts out of five the page
showed two models instead of 172, every configured provider missing, and role cards said
their model "is no longer offered". The engine answers `GET /api/model` as soon as its API is
up and registers the providers from its config afterwards — the boot console printed
`catalog: 0 model(s) from engine 2.4.5` four times on the day of the update, one second after
"engine ready".

- **The catalog is not ready until the providers this config declares are in it.** `/api/models`
  polls for them (400 ms, up to 8 s) and names any that never arrive; the boot read does the
  same. An empty list is not the only unfinished state — a list with the built-in pair is
  just as incomplete.
- **The page refills once, three seconds after load**, in case a provider registered late.
- A test that pins a retry's *shape* is pinning the wrong thing: the first version of this
  waited for "non-empty", which the built-in models satisfy. Wait for the expected providers.

## When a turn gets no answer

The operator's rule (6 Dec): send the request, say what is known while waiting, and
when nothing arrives for long enough, say so once in the chat and stop trying. The
provider is not Synapse's to repair.

- **Two windows, in `src/model-wait.js`.** A local model gets **360 s** to load; a
  cloud provider gets **600 s of silence**, counted from the last engine event. A
  `session.retry.scheduled` or a `session.step.started` is work, so the cloud clock
  starts again from it — the guard reads it through `lastEventAt` in `src/api.js`,
  not from the transcript. Six minutes, not three (14 Dec): the local window is also
  the one that *ends the turn*, and it fired on models that were still loading.
- **The turn guard is the one place** (`src/turn-guard.js`): no words, no reasoning,
  no tool and no error for the window → the turn is interrupted, one `[harness]`
  line is posted, and the watcher stops. A turn that answered is never touched,
  however late; a call in the transcript is an answer, not silence.
- **The line says what was stopped, and what was not** (14 Dec). It stops waiting on
  *this chat's turn* — the one session the guard watches — so a delegated run, a session
  of its own, keeps working, and the runner wakes this chat when the worker reports. The
  old wording, "The turn has been stopped", read as the whole project stopping while the
  project visibly went on working; the note now ends "Only this chat's turn is affected:
  a run that is going carries on." What is honestly unknown — whether the engine took the
  interrupt at all — is not claimed: the note says the harness stopped waiting.
- **The line repeats what the server said, and names the model** (`src/provider-live.js`
  → `web/waiting.js`): `Waiting for Qwen4-35B to load…`, `No model loaded (Qwen4) —
  waiting for it to start…`, `Qwen4 — server error: cannot be loaded`, `Queued…`,
  `Reading prompt N/N…`. The name is the config's own entry for the model, with its id
  as the fallback — never invented. An unknown word is `reported`, never `connected`;
  "cannot be loaded" is an error before it is a `load`. `/metrics` and `/slots` are the
  dialects; a local manager's own `/api/health` is asked last, for the line only, never
  as a gate.
- **The manager's own vocabulary, as its manual states it (7 Dec).** Glia answers
  `service: "glia"` and a `state` on `/api/health`: `idle` (Glia up, **no engine at all** —
  the old word `stopped` is gone), `unloaded` (engine up, no model), `loading`, `ready`
  (model loaded), `working` (generating), `error`. Its `/v1/models` rows say
  `status.value: loaded | loading | unloaded` and carry the running `context` only on the
  loaded row. **Only `ready` is liveness**: `idle` and `unloaded` both answer on the port
  and both load on the next request, so neither is drawn as a connected engine — they are
  `reported`, which the page shows as `No model loaded (X) — waiting for it to start…`.
  `working` is generating, and a health row that says `idle` *while naming a model* is a
  loaded server between turns, so it stays connected. `service` is what makes those words
  mean what the manager's manual says; without it, a state of `idle`/`unloaded` with no
  model named reads the same way (nothing loaded is nothing loaded).
- **A slow probe is not a missing route.** The page keeps polling on a timeout,
  backing off to 5 s; only a definitive answer (an HTTP response) ends the feed.
- **A worker gets the same local window** (`src/runs.js`, `waitForIdle`): 360 s with
  no assistant message is reported as "the model did not load", not nudged and not
  walked down the coder ladder. Cloud workers keep the stall-and-resume path, which
  is what a flaky provider needs.
- **A timer's wake is a turn nobody typed** (`src/timers.js`), so it gets the same
  watcher a send does. The Architect's wake has its own bounded wait in the runner.
- **"Cannot load" is terminal** (`src/provider-errors.js`, `model-load`): retrying
  the same prompt cannot make the weights fit, so the run stops and says why.
- **The red block keeps the engine's words; a plain sentence goes under it**
  (`web/provider-error.js`): which server, whether it restarted, what to do. One
  caption per distinct failure in a post, and nothing invented for a sentence
  nobody has seen yet. The engine's text stays above it as the evidence.

## The speed in a card's corner

One number, from the best source that has one (6 Dec). The ladder is in
`web/rate-view.js` and `src/provider-live.js`:

1. the provider's live decode rate, while it is generating (`live.tok_s`);
2. the last finished request's own rate (`/api/metrics` → `decode_tps`) — survives idle;
3. the median of the server's recent one-second samples (`history.tok_s`);
4. the engine's own usage-derived rate (tokens over the step's streaming window);
5. the last reading the role was measured at (localStorage, per project/role/model).

Null is "no turn", never 0: a local manager reports a null rate when idle, and a zero
would read as a model that stalled. A poll never clears a reading it has nothing newer
to say about; only a new model forgets one. The tooltip says which rung the number came
from — "live, thinking" or "from the last finished request".

**A cloud model has no endpoint, so its rung is the engine's own record** (6 Dec). Each
assistant step carries `tokens` and `firstToken`/`streamed`; the rate is the step's own
tokens over that window, read from the transcript for the Architect and sent by the
runner as `run.rate` for a worker. The old usage-event path believed `tokens.output` was
a session total - it is per step (measured: 861, then 328, then 270) - so every step
looked like a new baseline and no cloud rate was ever taken.

**The card shows a recent average of those steps, never the newest alone** (15 Dec).
One cloud step swings 151-330 tok/s (measured on oc-go/deepseek-v4.1-flash: median 166,
p10-p90 103-281), so showing a single step read as noise. The card now keeps the newest
10 finished steps per role and shows their weighted sum - tokens over time. Steps under
a second or under the tally's 40-token floor are skipped, a repeated step id (a
transcript re-read after a reload, a replayed event) is ignored, and the stored window
is what a reload reads back. For a cloud model `session.usage.updated` is ignored for
speed: its tokens are per step, so subtracting one event from the next invents a rate
and overwrote the good one. The runner sends the step sample (`written`, `ms`,
`stepId`) in `run.rate`; the page keeps the same window for a worker. A single-step
`tps` event from an older server is still accepted until the server is restarted. Local
servers keep the ladder above, untouched.

**Trimmed transcript pages must keep `firstToken` and `streamed` (28 Dec).** The page
gets a trimmed copy of each engine message (`src/transcript-page.js`) so huge tool
output and content parts do not cross HTTP. That trim kept `time.created` and
`time.completed` only, so every cloud step arrived with no writing window and
`stepRateOf` returned nothing; the Architect card showed context and cache but no
tok/s. The engine still sent both fields — the trim dropped them. Keep them beside
`created`/`completed`, and test the trimmed message through `stepRateOf`, not only
the full engine record.
